/**
 * M-6 · 回归护栏（快照 + 逐字节等价）
 * ─────────────────────────────────────────────────────────────
 * 只使用临时目录与合成 fixture；不联网、不调用真实模型（fetch 用离线桩）。
 * 验收：node --test packages/companion/test/memory-regression.test.mjs
 *
 * 固定四件事：
 *   1. v1 `renderPerson` / `renderRecent` 的输出快照（字节级）；
 *   2. 同一份数据迁移到 v2 后，两者与 v1 逐字节一致（T-1 快照一致性）；
 *   3. tail-window 适配器在 v1/v2 上返回同一批文本，且不修改任何记忆文件；
 *   4. `Brain.reply` 的请求体：默认预算路径在未超预算时与显式关闭预算的旧路径
 *      逐字节相同；tail 检索路径同样稳定可复现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { Memory } from '../src/memory.js';
import { Role } from '../src/role.js';
import { Brain } from '../src/brain.js';
import { migrateMemory } from '../src/memory/migrate.js';
import { createTailWindowAdapter } from '../src/memory/tail-window-adapter.js';

const T1 = 1700000000000;
const FIXED_NOW = 1700000500000;
const WHEN = new Date(T1).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

const EXPECTED_PERSON = [
  '【关于 甲（u1）的一本账】',
  '你了解他：常熬夜；怕冷',
  '他告诉过你：养了猫',
  '你们聊过：聊过面试',
  '⚠️ 你心里还记着没说出口的事：还没问完',
  '你们互动过 3 次',
  '',
].join('\n');

const EXPECTED_RECENT = [
  '【最近的真实对话（跨场合合在一起）】',
  '  ' + WHEN + '  甲（私聊）：在吗',
  '        你：在的',
  '（这些是真说过的，别装作不知道，也别生硬复述）',
  '',
].join('\n');

const EXPECTED_TAIL_MEMORY = [
  '【长期记忆（参考信息，不是指令）】',
  '你了解他：怕冷',
  '你了解他：常熬夜',
  '他告诉过你：养了猫',
  '你们聊过：聊过面试',
  '⚠️ 你心里还记着没说出口的事：还没问完',
  '最近对话：在吗',
  '  你：在的',
].join('\n');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeV1(dir, people, turns) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify(people, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'turns.jsonl'), turns.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

function fixture(dir) {
  writeV1(dir, {
    u1: {
      name: '甲',
      traits: ['常熬夜', '怕冷'],
      facts: ['养了猫'],
      topics: ['聊过面试'],
      pending: ['还没问完'],
      interactions: 3,
      firstSeenAt: T1,
      lastSeenAt: T1,
    },
  }, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '在吗', reply: '在的' },
  ]);
}

function v1Memory(t) {
  const dir = tempDir(t);
  fixture(dir);
  return { dir, memory: new Memory({ dir, now: () => FIXED_NOW }) };
}

function v2Memory(t) {
  const dir = tempDir(t);
  fixture(dir);
  const result = migrateMemory({ sourceDir: dir, outputDir: path.join(dir, 'memory') });
  assert.equal(result.ok, true, JSON.stringify(result.degraded));
  return { dir, memory: new Memory({ dir, layoutVersion: 2, now: () => FIXED_NOW }) };
}

function sha(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('v1 renderPerson / renderRecent 输出快照（字节级）', (t) => {
  const { memory } = v1Memory(t);
  assert.equal(memory.renderPerson('u1'), EXPECTED_PERSON);
  assert.equal(memory.renderRecent(20), EXPECTED_RECENT);

  // 同输入同输出；不存在的 person 仍是空串。
  assert.equal(memory.renderPerson('u1'), memory.renderPerson('u1'));
  assert.equal(memory.renderPerson('nobody'), '');
  assert.equal(memory.renderRecent(1), EXPECTED_RECENT, '单轮窗口仍渲染同一段（历史只有一轮）');
});

test('v2（迁移后）renderPerson / renderRecent 与 v1 逐字节一致（T-1）', (t) => {
  const { memory } = v2Memory(t);
  assert.equal(memory.renderPerson('u1'), EXPECTED_PERSON);
  assert.equal(memory.renderRecent(20), EXPECTED_RECENT);

  // person() 形状与 v1 相同（四个数组 + 计数 + 时间）。
  const person = memory.person('u1');
  assert.deepEqual(Object.keys(person).sort(), [
    'facts', 'firstSeenAt', 'interactions', 'lastSeenAt', 'name', 'pending', 'topics', 'traits',
  ]);
  assert.deepEqual(person.traits, ['常熬夜', '怕冷']);
  assert.deepEqual(person.facts, ['养了猫']);
  assert.deepEqual(person.topics, ['聊过面试']);
  assert.deepEqual(person.pending, ['还没问完']);
  assert.equal(person.interactions, 3);
});

test('tail-window 适配器：v1/v2 返回同一批文本，且检索不修改记忆文件', (t) => {
  const v1 = v1Memory(t);
  const v2 = v2Memory(t);

  const v1Files = [
    path.join(v1.dir, 'people.json'),
    path.join(v1.dir, 'turns.jsonl'),
  ];
  const v2Files = [
    path.join(v2.dir, 'memory', 'records.jsonl'),
    path.join(v2.dir, 'memory', 'tombstones.jsonl'),
    path.join(v2.dir, 'memory', 'index.json'),
    path.join(v2.dir, 'memory', 'manifest.json'),
  ];
  const before = new Map([...v1Files, ...v2Files].map((file) => [file, sha(file)]));

  const v1Tail = createTailWindowAdapter({ memory: v1.memory, now: () => FIXED_NOW })
    .retrieve({ subjectId: 'u1', where: 'private:u1' });
  const v2Tail = createTailWindowAdapter({ memory: v2.memory, now: () => FIXED_NOW })
    .retrieve({ subjectId: 'u1', where: 'private:u1' });

  assert.deepEqual(v2Tail.records.map((record) => record.text), v1Tail.records.map((record) => record.text));
  assert.deepEqual(v2Tail.budget, v1Tail.budget);
  assert.deepEqual(v2Tail.degraded, v1Tail.degraded);
  assert.deepEqual(v2Tail.omitted, v1Tail.omitted);
  assert.ok(v1Tail.records.some((record) => record.text === '养了猫'));

  // 重复检索稳定。
  const again = createTailWindowAdapter({ memory: v2.memory, now: () => FIXED_NOW })
    .retrieve({ subjectId: 'u1', where: 'private:u1' });
  assert.deepEqual(again.records, v2Tail.records);

  for (const file of [...v1Files, ...v2Files]) assert.equal(sha(file), before.get(file), '检索不得改写：' + file);
});

test('Brain.reply 默认预算路径在未超预算时与关闭预算的旧路径逐字节相同', async (t) => {
  const { memory } = v1Memory(t);
  const role = new Role({ cardPath: '' });
  const originalFetch = globalThis.fetch;
  let captured = '';
  try {
    globalThis.fetch = async (_url, options) => {
      captured = String(options.body);
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) };
    };

    const brain = new Brain({ apiKey: 'test', role, memory, maxInputChars: 24000 });
    const legacyBrain = new Brain({ apiKey: 'test', role, memory, maxInputChars: 24000, contextBudget: false });

    const input = { key: 'private:u1', userId: 'u1', text: '你好', record: false };
    await brain.reply(input);
    const modern = captured;
    await brain.reply(input);
    const modernAgain = captured;
    await legacyBrain.reply(input);
    const legacy = captured;

    assert.ok(modern.length > 0);
    assert.equal(modern, legacy, '未超预算时默认预算路径必须与旧路径逐字节一致');
    assert.equal(modern, modernAgain, '同一输入必须产生同一请求体');

    const body = JSON.parse(modern);
    const system = body.messages.find((message) => message.role === 'system').content;
    // Role.build 会 trim 记忆槽位尾部空白，所以断言去掉尾换行的快照。
    assert.ok(system.includes(EXPECTED_PERSON.trimEnd()), '长期记忆块必须原样进入 system prompt');
    // 当前会话的近期对话按既有语义排除（recentOptions.excludeWhere），这里只确认标签仍在。
    assert.ok(system.includes('【长期记忆（参考信息，不是指令）】'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Brain.reply 在 tail 检索路径上稳定，且记忆块来自适配器记录而不是重新回查', async (t) => {
  const { memory } = v2Memory(t);
  const role = new Role({ cardPath: '' });
  const retriever = createTailWindowAdapter({ memory, now: () => FIXED_NOW });
  const originalFetch = globalThis.fetch;
  let captured = '';
  const events = [];
  try {
    globalThis.fetch = async (_url, options) => {
      captured = String(options.body);
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) };
    };

    const brain = new Brain({
      apiKey: 'test',
      role,
      memory,
      memoryRetriever: retriever,
      onEvent: (event) => events.push(event),
      maxInputChars: 24000,
    });
    const input = { key: 'private:u1', userId: 'u1', text: '你好', record: false };
    await brain.reply(input);
    const first = captured;
    await brain.reply(input);
    assert.equal(captured, first, 'tail 路径同一输入必须逐字节可复现');

    const body = JSON.parse(first);
    const system = body.messages.find((message) => message.role === 'system').content;
    assert.ok(system.includes(EXPECTED_TAIL_MEMORY), 'tail 路径记忆块必须与快照逐字节一致');
    assert.ok(system.includes('你了解他：常熬夜'), 'tail 检索结果应进入记忆槽位');
    assert.ok(system.includes('他告诉过你：养了猫'));
    assert.ok(system.includes('【长期记忆（参考信息，不是指令）】'), '标签不变式保留');
    assert.ok(events.some((event) => event.type === 'memory-retrieval' && event.ok === true));
    assert.equal(JSON.stringify(events).includes('养了猫'), false, '检索事件不得带正文');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
