/**
 * 网页端人格内核接线 · 离线测试
 * ─────────────────────────────────────────────────────────────
 * 只验证 P0「人格核心」在 Web 运行时的接线，不联网、不调模型、不读真实用户数据：
 *   - 缺省配置默认注入四个已评审段落（identity / invariants / relationship / rhythm）；
 *   - 显式 [] 关闭，且 prompt 与改造前逐字节一致；
 *   - 非法配置在服务启动前直接报错；
 *   - 只注入 role.js 里的稳定摘录，不注入设计文档 / 来源表 / 反模式清单。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Memory } from '../../../packages/companion/src/memory.js';
import { Role, PERSONA_CORE_SECTIONS, PERSONA_CORE_ORDER, PERSONA_CORE_MAX_CHARS } from '../../../packages/companion/src/role.js';
import {
  DEFAULT_WEB_PERSONA_CORE_SECTIONS, buildWebBrain, createWebRole, loadWebConfig,
} from '../server.js';

const PERSONA_LABEL = '【人格内核（稳定层）】';

/** 临时目录 + 可写配置；测试结束清理。 */
function tempConfigDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-persona-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    file(name, value) {
      const target = path.join(dir, name);
      fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
      return target;
    },
    missing(name) { return path.join(dir, name); },
  };
}

/** 临时角色卡：只放一个稳定标记，避免依赖真实 flandre.md 的内容。 */
function tempRoleCard(t, marker = 'WEB_PERSONA_CARD_MARKER 她正在认识一个人。') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-persona-card-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cardPath = path.join(dir, 'role.md');
  fs.writeFileSync(cardPath, marker, 'utf8');
  return cardPath;
}

/** 临时 Memory：不碰 examples/flandre/data。 */
function tempMemory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-persona-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Memory({ dir });
}

/** 替换全局 fetch，记录请求体并返回固定回复；调用方必须在 finally 里恢复。 */
function captureRequests() {
  const bodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) };
  };
  return { bodies, restore: () => { globalThis.fetch = originalFetch; } };
}

/** 用生产路径（buildWebBrain + Brain.reply）取一次 system prompt。 */
async function systemPromptFor({ config, cardPath, memory }) {
  const role = createWebRole({ config, cardPath });
  const brain = buildWebBrain({ config, memory, role });
  const capture = captureRequests();
  try {
    await brain.reply({
      key: 'flandre-web', userId: 'web-user', userName: '朋友', text: '在吗', record: false,
    });
  } finally {
    capture.restore();
  }
  assert.equal(capture.bodies.length, 1);
  return { prompt: capture.bodies[0].messages[0].content, body: capture.bodies[0], role };
}

test('web config enables the four reviewed persona-core sections by default', (t) => {
  const cfgDir = tempConfigDir(t);

  // 没有配置文件：默认配置也要开启人格内核（网页预览默认体现成果）。
  const missing = loadWebConfig({ file: cfgDir.missing('config.local.json') });
  assert.deepEqual(missing.config.personaCoreSections, ['identity', 'invariants', 'relationship', 'rhythm']);
  assert.deepEqual(missing.config.personaCoreSections, [...PERSONA_CORE_ORDER]);
  assert.deepEqual(missing.config.personaCoreSections, [...DEFAULT_WEB_PERSONA_CORE_SECTIONS]);
  assert.equal(missing.configError, '尚未创建 config.local.json', '缺文件提示保持原样');

  // 配置里没有这个键：同样默认全开。
  const noKey = loadWebConfig({ file: cfgDir.file('no-key.json', { apiKey: '' }) });
  assert.deepEqual(noKey.config.personaCoreSections, [...PERSONA_CORE_ORDER]);
  assert.equal(noKey.configError, '');

  // 仓库里的示例配置显式写着四个段落（文档即默认值）。
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example.personaCoreSections, [...PERSONA_CORE_ORDER]);
});

test('web prompt injects the curated persona core by default and keeps the slot order', async (t) => {
  const cfgDir = tempConfigDir(t);
  const cardPath = tempRoleCard(t);
  const memory = tempMemory(t);
  memory.remember('web-user', { name: '朋友', trait: 'WEB_TRAIT 常熬夜', fact: 'WEB_FACT 在准备面试' });
  memory.touch('web-user', { name: '朋友' });
  const { config } = loadWebConfig({ file: cfgDir.file('default.json', { apiKey: 'test', memoryRetrieval: { enabled: false } }) });

  const { prompt, role } = await systemPromptFor({ config, cardPath, memory });

  assert.match(prompt, new RegExp(PERSONA_LABEL));
  for (const id of PERSONA_CORE_ORDER) {
    assert.equal(prompt.includes(PERSONA_CORE_SECTIONS[id]), true, '缺少已评审段落：' + id);
  }
  assert.ok(role.personaCore.length > 0);
  assert.ok(role.personaCore.length <= PERSONA_CORE_MAX_CHARS, '人格内核受字符上限约束');

  // 稳定人格区顺序：基本规矩 → 人格内核 → 完整设定（角色卡）→ 参考信息。
  const base = prompt.indexOf('【基本规矩】');
  const core = prompt.indexOf(PERSONA_LABEL);
  const card = prompt.indexOf('【完整设定】');
  assert.equal(base, 0);
  assert.ok(core > base, '人格内核排在基本规矩之后');
  assert.ok(card > core, '人格内核排在角色卡之前');
  assert.ok(prompt.indexOf('WEB_PERSONA_CARD_MARKER') > card);
  assert.ok(prompt.indexOf('【关于 ') > card, '记忆槽位仍排在角色卡之后');
});

test('explicit empty personaCoreSections disables the core and keeps the old prompt byte-identical', async (t) => {
  const cfgDir = tempConfigDir(t);
  const cardPath = tempRoleCard(t);
  const memory = tempMemory(t);
  const { config } = loadWebConfig({ file: cfgDir.file('off.json', { apiKey: 'test', personaCoreSections: [] }) });
  assert.deepEqual(config.personaCoreSections, []);

  const wired = await systemPromptFor({ config, cardPath, memory });
  assert.equal(wired.prompt.includes(PERSONA_LABEL), false, '显式 [] 时不出现人格内核区块');
  assert.equal(wired.role.personaCore, '');

  // 改造前的路径：Role 不传 personaCore。
  const legacyRole = new Role({ cardPath, maxChars: 12000 });
  const legacyBrain = buildWebBrain({ config, memory, role: legacyRole });
  const capture = captureRequests();
  try {
    await legacyBrain.reply({
      key: 'flandre-web', userId: 'web-user', userName: '朋友', text: '在吗', record: false,
    });
  } finally {
    capture.restore();
  }
  assert.equal(capture.bodies.length, 1);
  assert.equal(JSON.stringify(wired.body), JSON.stringify(capture.bodies[0]), '关闭时请求体必须与改造前逐字节一致');
  assert.equal(wired.prompt, capture.bodies[0].messages[0].content);
});

test('invalid personaCoreSections fails clearly before server start', (t) => {
  const cfgDir = tempConfigDir(t);
  const cases = [
    [{ personaCoreSections: 'identity' }, /personaCoreSections 必须是段落 id 数组/],
    [{ personaCoreSections: ['identity', 'unknown-section'] }, /未知段落「unknown-section」/],
    [{ personaCoreSections: [7] }, /元素必须是字符串段落 id/],
    [{ personaCoreSections: ['identity', 'invariants', 'relationship', 'rhythm', 'identity'] }, /最多 4 项/],
  ];
  for (const [value, pattern] of cases) {
    const file = cfgDir.file('bad.json', { apiKey: '', ...value });
    assert.throws(() => loadWebConfig({ file }), pattern, '非法配置必须报错：' + JSON.stringify(value));
  }

  // 重复项会去重并按固定顺序返回，不算非法。
  const ok = loadWebConfig({ file: cfgDir.file('dup.json', { apiKey: '', personaCoreSections: ['rhythm', 'identity', 'identity'] }) });
  assert.deepEqual(ok.config.personaCoreSections, ['identity', 'rhythm'], '顺序固定为 PERSONA_CORE_ORDER');
});

test('no design document, source table or anti-pattern list reaches the prompt', async (t) => {
  const cfgDir = tempConfigDir(t);
  const cardPath = tempRoleCard(t);
  const memory = tempMemory(t);
  const { config } = loadWebConfig({ file: cfgDir.file('default.json', { apiKey: 'test' }) });
  const { prompt, role } = await systemPromptFor({ config, cardPath, memory });

  const doc = fs.readFileSync(new URL('../../../docs/flandre-persona-core.md', import.meta.url), 'utf8');
  assert.equal(prompt.includes(doc.slice(0, 120)), false, '不得注入设计文档原文');
  for (const marker of ['【源', '来源缩写', '反模式清单', '评分量表', '人格评测', '## 0.', '## 1.']) {
    assert.equal(prompt.includes(marker), false, '不得注入文档标记：' + marker);
  }
  // 只注入四个段落拼起来的稳定摘录，不含文档正文里的来源/评测表。
  assert.equal(role.personaCore, PERSONA_CORE_ORDER.map((id) => PERSONA_CORE_SECTIONS[id]).join('\n'));
  assert.ok(role.personaCore.length < doc.length / 4, '人格内核是压缩摘录，不是文档');
});
