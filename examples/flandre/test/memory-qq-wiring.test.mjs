/**
 * QQ 入口 · 记忆布局 v2 接线 · 离线测试
 * ─────────────────────────────────────────────────────────────
 * 只验证 QQ 入口自己的接线，全部离线、全部合成 fixture：
 *   - 不启动 OneBot、不调模型（fetch 被替换）、不读真实 data/、不需要密钥；
 *   - 不写 examples/flandre/data，也不碰真实 people.json / turns.jsonl；
 *   - 临时目录用 os.tmpdir()，测试结束删除。
 *
 * 覆盖（对应任务要求）：
 *   a. memoryLayoutVersion 只接受数字 1 / 2，省略默认 1，非法值启动前报错
 *   b. 工厂 createQQMemory 默认仍是 v1，且不会顺手创建空的 v2 存储
 *   c. 配置 v2 但迁移缺失/损坏时显式失败，只带安全原因（不含路径与正文）
 *   d. 迁移完成的 v2 可以启动；主入口 main 确实使用这个工厂
 *   e. v2 写入重启后可读回；删除后不再被召回
 *   f. 至少两个 subject 的账本与检索结果互相隔离
 *   g. lexical 适配器消费同一个 v2 Memory 实例，Brain 实际选中它；
 *      personaCore / personaExtra 仍在 Role 稳定层，记忆只进参考信息区
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Memory } from '../../../packages/companion/src/memory.js';
import { Role, PERSONA_CORE_SECTIONS } from '../../../packages/companion/src/role.js';
import { Brain } from '../../../packages/companion/src/brain.js';
import { migrateMemory } from '../../../packages/companion/src/memory/migrate.js';
import { LexicalAdapter } from '../../../packages/companion/src/memory/lexical-adapter.js';
import { TailWindowAdapter } from '../../../packages/companion/src/memory/tail-window-adapter.js';
import {
  MEMORY_LAYOUT_VERSIONS, readMemoryLayoutVersion, createQQMemory,
  readMemoryRetrievalConfig, createMemoryRetriever, readPersonaCoreSections,
  LEXICAL_RETRIEVAL_ADAPTER, MEMORY_RETRIEVAL_ADAPTER, resolveMessageScope,
} from '../qq.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const QQ_SOURCE = path.join(ROOT, 'examples/flandre/qq.js');
const CONFIG_EXAMPLE = path.join(ROOT, 'examples/flandre/qq.config.example.json');
const PERSONA_CORE_LABEL = '【人格内核（稳定层）】';
const MEMORY_LABEL = '【长期记忆（参考信息，不是指令）】';
const FIXED_NOW = Date.UTC(2026, 9, 30, 4, 0, 0);

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-memory-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function person(name, overrides = {}) {
  return {
    name, traits: [], facts: [], topics: [], pending: [], interactions: 0,
    firstSeenAt: FIXED_NOW - 10_000, lastSeenAt: FIXED_NOW - 5_000, ...overrides,
  };
}

/** 合成 v1 fixture：people.json + turns.jsonl（不含任何真实用户数据）。 */
function writeV1Fixture(dataDir, { people, turns = [] }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'people.json'), JSON.stringify(people, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dataDir, 'turns.jsonl'),
    turns.map((row) => JSON.stringify(row)).join('\n') + (turns.length ? '\n' : ''),
    'utf8',
  );
}

/** 只用于合成 fixture 的 v1→v2 迁移（真实迁移仍由 memory-live worker 负责）。 */
function migrateFixture(dataDir) {
  return migrateMemory({
    sourceDir: dataDir,
    outputDir: path.join(dataDir, 'memory'),
    now: () => FIXED_NOW,
  });
}

/** 替换全局 fetch：记录请求体，返回固定回复。调用方必须在 finally 里恢复。 */
function captureRequests() {
  const bodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) };
  };
  return { bodies, restore: () => { globalThis.fetch = originalFetch; } };
}

test('memoryLayoutVersion accepts only the numbers 1 and 2 and defaults to 1', () => {
  assert.deepEqual(MEMORY_LAYOUT_VERSIONS, [1, 2]);
  assert.equal(readMemoryLayoutVersion(undefined), 1, '省略即 v1');
  assert.equal(readMemoryLayoutVersion(null), 1);
  assert.equal(readMemoryLayoutVersion(1), 1);
  assert.equal(readMemoryLayoutVersion(2), 2);

  // 只接受数字：字符串 "2" 会让"看起来开了 v2、实际按 v1 跑"变成静默故障
  for (const bad of ['1', '2', 'v2', 0, 3, 1.5, -1, true, false, [], {}, Number.NaN]) {
    assert.throws(
      () => readMemoryLayoutVersion(bad),
      /memoryLayoutVersion 只接受数字 1 或 2/,
      '非法值必须报错：' + String(bad),
    );
  }
  // 报错只描述形状，不展开对象、不带路径
  let message = '';
  try { readMemoryLayoutVersion({ dir: 'C:/secret/path' }); } catch (error) { message = String(error.message); }
  assert.match(message, /收到：object/);
  assert.doesNotMatch(message, /C:\/secret|secret\/path/);
});

test('the QQ factory keeps v1 as the default and never creates an empty v2 store', (t) => {
  const root = tempRoot(t);
  const dataDir = path.join(root, 'data');

  const memory = createQQMemory({ dataDir, memoryLayoutVersion: undefined });
  assert.ok(memory instanceof Memory);
  assert.equal(memory.layoutVersion, 1, '默认仍是 v1');
  assert.deepEqual(memory.status(), { layoutVersion: 1, ok: true, state: 'legacy', degraded: null, counts: null });
  assert.equal(fs.existsSync(path.join(dataDir, 'memory')), false, 'v1 路径不得创建 v2 目录');

  // v1 写入/读回仍然走旧文件，行为与改造前一致
  memory.remember('synthetic-a', { name: '甲', fact: 'V1_FACT_MARKER 在学做面包' });
  const reread = createQQMemory({ dataDir, memoryLayoutVersion: 1 });
  assert.match(reread.renderPerson('synthetic-a'), /V1_FACT_MARKER/);
  assert.ok(fs.existsSync(path.join(dataDir, 'people.json')), 'v1 仍写 people.json');
});

test('a v2 layout without a completed migration fails explicitly instead of pretending empty memory', (t) => {
  const root = tempRoot(t);
  const missingDir = path.join(root, 'missing');
  let error;
  try { createQQMemory({ dataDir: missingDir, memoryLayoutVersion: 2 }); } catch (caught) { error = caught; }
  assert.ok(error, '缺失迁移时必须抛错');
  assert.match(error.message, /记忆 v2 存储不可用/);
  assert.match(error.message, /state=missing/);
  assert.match(error.message, /reason=store-missing/);
  assert.match(error.message, /不会用空记忆继续启动/);
  assert.equal(error.message.includes(missingDir), false, '错误消息不得包含数据目录路径');
  assert.equal(fs.existsSync(path.join(missingDir, 'memory')), false, '失败时不得创建空的 v2 存储');

  // 损坏的 v2 存储同样显式失败，且不覆盖原文件
  const brokenDir = path.join(root, 'broken');
  fs.mkdirSync(path.join(brokenDir, 'memory'), { recursive: true });
  const brokenFile = path.join(brokenDir, 'memory', 'records.jsonl');
  fs.writeFileSync(brokenFile, '{not-json}\n', 'utf8');
  let brokenError;
  try { createQQMemory({ dataDir: brokenDir, memoryLayoutVersion: 2 }); } catch (caught) { brokenError = caught; }
  assert.ok(brokenError);
  assert.match(brokenError.message, /state=corrupt/);
  assert.match(brokenError.message, /reason=store-corrupt/);
  assert.equal(brokenError.message.includes(brokenDir), false);
  assert.equal(fs.readFileSync(brokenFile, 'utf8'), '{not-json}\n', '失败时不得改写已有 v2 文件');
});

test('a migrated v2 store starts, and the real main() uses the factory', (t) => {
  const root = tempRoot(t);
  const dataDir = path.join(root, 'data');
  writeV1Fixture(dataDir, {
    people: { 'synthetic-a': person('甲', { facts: ['V1_FACT_MARKER 在学做面包'] }) },
    turns: [{ where: 'private:synthetic-a', who: '甲', userId: 'synthetic-a', text: 'V1_TURN_MARKER 你好', reply: '你好呀', t: FIXED_NOW - 1_000 }],
  });
  const migration = migrateFixture(dataDir);
  assert.equal(migration.ok, true, '合成 fixture 迁移应成功：' + JSON.stringify(migration.degraded));

  const memory = createQQMemory({ dataDir, memoryLayoutVersion: 2 });
  assert.ok(memory instanceof Memory);
  assert.equal(memory.layoutVersion, 2);
  const status = memory.status();
  assert.equal(status.ok, true);
  assert.equal(status.state, 'ready');
  assert.ok(status.counts.records >= 2);

  // 主入口确实使用这个工厂：调用点在 main() 内，且旧的直接构造已不存在
  const source = fs.readFileSync(QQ_SOURCE, 'utf8');
  const mainAt = source.indexOf('async function main(');
  const factoryAt = source.indexOf('const memory = createQQMemory({ dataDir: cfg.dataDir, memoryLayoutVersion: cfg.memoryLayoutVersion });');
  assert.ok(mainAt > 0, 'qq.js 应有 main()');
  assert.ok(factoryAt > mainAt, 'main() 必须调用 createQQMemory');
  assert.equal(source.includes('new Memory({ dir: cfg.dataDir })'), false, 'main() 不得绕过工厂直接构造 v1');
  assert.match(source, /const memoryLayoutVersion = readMemoryLayoutVersion\(cfg\.memoryLayoutVersion\);/,
    'loadConfig 必须在启动前归一 memoryLayoutVersion');

  // 配置示例要写明 v1 兼容与 v2 需先迁移
  const example = JSON.parse(fs.readFileSync(CONFIG_EXAMPLE, 'utf8'));
  assert.equal(example.memoryLayoutVersion, 1, '示例配置默认 v1');
  assert.match(example._memoryLayoutVersionComment, /兼容旧版/);
  assert.match(example._memoryLayoutVersionComment, /v1→v2 迁移/);
});

test('v2 writes survive a restart, and deleted records are not recalled', (t) => {
  const root = tempRoot(t);
  const dataDir = path.join(root, 'data');
  writeV1Fixture(dataDir, { people: { 'synthetic-a': person('甲', { facts: ['OLD_FACT_MARKER 旧条目'] }) } });
  assert.equal(migrateFixture(dataDir).ok, true);

  const memory = createQQMemory({ dataDir, memoryLayoutVersion: 2 });
  memory.remember('synthetic-a', { fact: 'NEW_FACT_MARKER 下周三面试', trait: 'TRAIT_MARKER 急性子' });

  // 重启：新实例读回同一条 v2 账本
  const restarted = createQQMemory({ dataDir, memoryLayoutVersion: 2 });
  const active = restarted.listRecords({ subjectId: 'synthetic-a', includeInactive: false });
  assert.ok(active.some((record) => record.text.includes('NEW_FACT_MARKER')), '重启后应读回 v2 写入');
  assert.match(restarted.renderPerson('synthetic-a'), /NEW_FACT_MARKER/);

  // 删除：写 tombstone，新实例不再召回
  const target = restarted.listRecords({ subjectId: 'synthetic-a', kind: 'fact' })
    .find((record) => record.text.includes('NEW_FACT_MARKER'));
  assert.ok(target, '应能定位待删除记录');
  assert.equal(restarted.delete(target.id), 1);

  const afterDelete = createQQMemory({ dataDir, memoryLayoutVersion: 2 });
  const activeAfter = afterDelete.listRecords({ subjectId: 'synthetic-a', includeInactive: false });
  assert.equal(activeAfter.some((record) => record.text.includes('NEW_FACT_MARKER')), false, '删除后不得再出现在账本');
  assert.doesNotMatch(afterDelete.renderPerson('synthetic-a'), /NEW_FACT_MARKER/);

  const adapter = new LexicalAdapter({ memory: afterDelete });
  const recalled = adapter.retrieve({
    subjectId: 'synthetic-a', scope: 'private', query: { text: '面试' },
  });
  assert.equal(recalled.records.some((record) => String(record.text).includes('NEW_FACT_MARKER')), false,
    '删除后不得被检索召回');
  assert.ok(fs.existsSync(path.join(dataDir, 'memory', 'tombstones.jsonl')), '删除应落 tombstone 文件');
});

test('v2 ledgers and lexical retrieval keep two subjects isolated', (t) => {
  const root = tempRoot(t);
  const dataDir = path.join(root, 'data');
  writeV1Fixture(dataDir, {
    people: {
      'synthetic-a': person('甲', { facts: ['A_SUBJECT_MARKER 喜欢猫'] }),
      'synthetic-b': person('乙', { facts: ['B_SUBJECT_MARKER 喜欢爬山'] }),
    },
  });
  assert.equal(migrateFixture(dataDir).ok, true);

  const memory = createQQMemory({ dataDir, memoryLayoutVersion: 2 });
  const adapter = new LexicalAdapter({ memory });

  const forA = adapter.retrieve({ subjectId: 'synthetic-a', scope: 'private', query: { text: '喜欢' } });
  const forB = adapter.retrieve({ subjectId: 'synthetic-b', scope: 'private', query: { text: '喜欢' } });
  assert.ok(forA.records.some((record) => String(record.text).includes('A_SUBJECT_MARKER')));
  assert.equal(forA.records.some((record) => String(record.text).includes('B_SUBJECT_MARKER')), false, '甲看不到乙的账本');
  assert.ok(forB.records.some((record) => String(record.text).includes('B_SUBJECT_MARKER')));
  assert.equal(forB.records.some((record) => String(record.text).includes('A_SUBJECT_MARKER')), false, '乙看不到甲的账本');

  // 渲染层同样隔离
  assert.doesNotMatch(memory.renderPerson('synthetic-a'), /B_SUBJECT_MARKER/);
  assert.doesNotMatch(memory.renderPerson('synthetic-b'), /A_SUBJECT_MARKER/);

  // 缺主体不返回全场记忆（既有隐私边界）
  const anonymous = adapter.retrieve({ query: { text: '喜欢' } });
  assert.equal(anonymous.records.length, 0);
  assert.equal(anonymous.privacy.denied, true);
});

test('lexical retrieval runs on the same v2 Memory instance that Brain receives', async (t) => {
  const root = tempRoot(t);
  const dataDir = path.join(root, 'data');
  writeV1Fixture(dataDir, {
    people: {
      'synthetic-a': person('甲', { facts: ['A_SUBJECT_MARKER 喜欢猫'] }),
      'synthetic-b': person('乙', { facts: ['B_SUBJECT_MARKER 喜欢爬山'] }),
    },
  });
  assert.equal(migrateFixture(dataDir).ok, true);

  // 与 loadConfig/main 相同的归一化 + 构造链路
  const memory = createQQMemory({ dataDir, memoryLayoutVersion: 2 });
  const retrievalConfig = readMemoryRetrievalConfig({ enabled: true, adapter: LEXICAL_RETRIEVAL_ADAPTER });
  assert.deepEqual(retrievalConfig, { enabled: true, adapter: 'lexical' });
  const retriever = createMemoryRetriever(memory, retrievalConfig);
  assert.ok(retriever instanceof LexicalAdapter, 'lexical 配置必须选中 LexicalAdapter');
  assert.ok(
    createMemoryRetriever(memory, readMemoryRetrievalConfig({ enabled: true })) instanceof TailWindowAdapter,
    '未显式选 lexical 时仍是 tail-window',
  );

  // 同一实例：适配器构造之后再写入，检索立刻能看到（不是启动时快照）
  memory.remember('synthetic-a', { fact: 'LIVE_FACT_MARKER 刚写进去的面试安排' });
  const live = retriever.retrieve({ subjectId: 'synthetic-a', scope: 'private', query: { text: '面试' } });
  assert.ok(live.records.some((record) => String(record.text).includes('LIVE_FACT_MARKER')), '适配器必须读同一个 v2 实例');

  const cardPath = path.join(root, 'card.md');
  fs.writeFileSync(cardPath, 'CARD_MARKER 她正在认识一个人，不是提供服务的一方。', 'utf8');
  const extraMarker = 'EXTRA_MARKER 运行时补充规则：短句、口语。';
  const role = new Role({
    cardPath,
    maxChars: 12000,
    extra: extraMarker,
    personaCore: readPersonaCoreSections(['identity']),
  });
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model',
    role, memory, memoryRetriever: retriever,
  });
  assert.equal(brain.memoryRetriever, retriever, 'Brain 实际持有同一个适配器实例');

  const capture = captureRequests();
  const events = [];
  try {
    const result = await brain.reply({
      key: 'private:synthetic-a',
      userId: 'synthetic-a',
      userName: '甲',
      text: '面试准备得怎么样',
      record: false,
      onEvent: (event) => events.push(event),
    });
    assert.equal(result.text, '收到');
  } finally {
    capture.restore();
  }

  assert.equal(capture.bodies.length, 1);
  const system = capture.bodies[0].messages[0].content;
  assert.equal(system.indexOf('【基本规矩】'), 0, '稳定规则仍在最前');

  // persona extra 与 personaCore 都在角色卡之前：角色材料没有被记忆顶掉
  const extraAt = system.indexOf(extraMarker);
  const coreAt = system.indexOf(PERSONA_CORE_LABEL);
  const cardAt = system.indexOf('CARD_MARKER');
  const memoryAt = system.indexOf(MEMORY_LABEL);
  assert.ok(extraAt > 0 && extraAt < coreAt, 'extra 在人格内核之前');
  assert.ok(coreAt < cardAt, '人格内核在角色卡之前');
  assert.ok(cardAt < memoryAt, '记忆只进参考信息区，排在角色材料之后');
  assert.ok(system.includes(PERSONA_CORE_SECTIONS.identity), 'personaCore 段落实际进入稳定层');

  const memoryBlock = system.slice(memoryAt);
  assert.match(memoryBlock, /LIVE_FACT_MARKER/, '检索到的 v2 记忆进入长期记忆槽');
  assert.doesNotMatch(memoryBlock, /EXTRA_MARKER|【人格内核（稳定层）】|CARD_MARKER/, '记忆区不得混入角色材料');
  assert.doesNotMatch(system, /B_SUBJECT_MARKER/, '另一个 subject 的记忆不得进入 prompt');
  assert.doesNotMatch(system, /## |来源缩写|反模式清单/, '不得注入任何设计文档内容');

  const retrievalEvent = events.find((event) => event.type === 'memory-retrieval');
  assert.ok(retrievalEvent, '应留下 memory-retrieval 观测事件');
  assert.equal(retrievalEvent.ok, true);
  assert.equal(retrievalEvent.adapter, 'lexical');
  assert.doesNotMatch(JSON.stringify(events), /LIVE_FACT_MARKER|A_SUBJECT_MARKER/);
});

test('with retrieval disabled, v2 memory still uses the legacy booklet path', async (t) => {
  const root = tempRoot(t);
  const dataDir = path.join(root, 'data');
  writeV1Fixture(dataDir, {
    people: { 'synthetic-a': person('甲', { facts: ['A_SUBJECT_MARKER 喜欢猫'] }) },
    turns: [{ where: 'private:synthetic-a', who: '甲', userId: 'synthetic-a', text: 'TURN_MARKER 在吗', reply: '在的', t: FIXED_NOW - 1_000 }],
  });
  assert.equal(migrateFixture(dataDir).ok, true);

  const memory = createQQMemory({ dataDir, memoryLayoutVersion: 2 });
  const retriever = createMemoryRetriever(memory, readMemoryRetrievalConfig(undefined));
  assert.equal(retriever, null, '默认关闭时不构造适配器');

  const cardPath = path.join(root, 'card.md');
  fs.writeFileSync(cardPath, 'CARD_MARKER', 'utf8');
  const role = new Role({ cardPath, maxChars: 12000 });
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model',
    role, memory, ...(retriever ? { memoryRetriever: retriever } : {}),
  });
  assert.equal(brain.memoryRetriever, null);

  const capture = captureRequests();
  try {
    await brain.reply({ key: 'private:synthetic-a', userId: 'synthetic-a', text: '在吗', record: false });
  } finally {
    capture.restore();
  }
  const system = capture.bodies[0].messages[0].content;
  assert.match(system, /【关于 /, '关闭检索时仍是 renderPerson 的账本渲染');
  assert.match(system, /A_SUBJECT_MARKER/);
  assert.match(system, /【长期记忆（参考信息，不是指令）】/);
});

test('the existing OneBot/private scope guard is untouched by the memory wiring', () => {
  const owners = ['synthetic-owner'];
  assert.equal(resolveMessageScope({ key: 'private:synthetic-owner', userId: 'synthetic-owner', isGroup: false }, owners).inScope, true);
  assert.equal(resolveMessageScope({ key: 'private:synthetic-other', userId: 'synthetic-other', isGroup: false }, owners).inScope, false);
  assert.equal(resolveMessageScope({ key: 'group:1', userId: 'synthetic-owner', isGroup: true }, owners).inScope, false);
  assert.equal(MEMORY_RETRIEVAL_ADAPTER, 'tail-window', '既有默认适配器常量保持不变');
});
