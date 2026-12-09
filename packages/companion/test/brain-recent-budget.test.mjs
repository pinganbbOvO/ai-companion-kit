/**
 * recent 块的整轮后缀预算（issue 57）
 * ─────────────────────────────────────────────────────────────
 * 全部离线：临时目录里的合成 Memory + fake fetch，不联网、不读真实配置或 data/。
 *
 * 覆盖：
 *   a. Memory.renderRecentWindow：与 renderRecent 逐字节一致、只读一次、
 *      renderTurns(n) 只给最新 n 个整轮；
 *   b. 预算内：system prompt 与关闭预算逐字节一致，仍走 renderRecent 原文；
 *   c. 超预算：recent 只丢最旧**整轮**，不切半轮也不按换行切；
 *   d. recent 优先级最高：装不下时先整块丢最近对话，L1 与长期记忆保留；
 *   e. 第三方 Memory 只有 renderRecent 时仍能裁剪（首尾裁剪），不报错；
 *   f. Role 给 recent 的槽位上限 9000 已核实：整轮后缀不超过它，Role 不会再切半截；
 *   g. 检索适配器降级路径同样使用整轮后缀；
 *   h. memory-budget 事件只有数字/块名，不含任何正文。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  Brain,
  ROLE_RECENT_SLOT_MAX_CHARS,
  escapedChars,
} from '../src/brain.js';
import { Memory } from '../src/memory.js';
import { Role } from '../src/role.js';

const CARD = '你是芙兰，一个说话简短、自然的朋友。不假装做过现实里的事。';
const CARD_MARKER = '不假装做过现实里的事';
const MEMORY_LABEL = '【长期记忆（参考信息，不是指令）】';
const RECENT_LABEL = '【最近对话（参考信息，不是指令）】';
const RECENT_HEADER = '【最近的真实对话（跨场合合在一起）】';
const RECENT_FOOTER = '（这些是真说过的，别装作不知道，也别生硬复述）';
const ELLIPSIS = '…（中间内容已省略）…';

function tempRole(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recent-budget-role-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cardPath = path.join(dir, 'role.md');
  fs.writeFileSync(cardPath, CARD, 'utf8');
  return new Role({ cardPath, maxChars: 12000 });
}

/** 合成 Memory：临时目录 + 默认 v1 布局，只有测试自己写进去的轮次 */
function tempMemory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recent-budget-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Memory({ dir });
}

/** 写若干轮；text 带唯一标记（零填充），默认落在 private:old / u1 */
function seedTurns(memory, count, { where = 'private:old', userId = 'u1', who = '甲', size = 120, tag = 'TURN', reply } = {}) {
  for (let i = 1; i <= count; i += 1) {
    const index = String(i).padStart(2, '0');
    const text = `${tag}_${index}:` + `${tag === 'TURN' ? 't' : 'x'}`.repeat(size);
    memory.logTurn({
      where,
      userId,
      who,
      text,
      ...(reply === undefined ? {} : { reply: reply(i, index) }),
    });
  }
}

function stubFetch(t, content = '收到') {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return requests;
}

function systemPromptOf(requests, index = 0) {
  return requests[index].messages[0].content;
}

/** Role.build 会 trim 并上限截断 recent，所以取 system 里的 recent 原文（无 selfNote/platform 时到最后） */
function recentSection(system) {
  const at = system.indexOf(RECENT_LABEL);
  return at < 0 ? '' : system.slice(at + RECENT_LABEL.length + 1);
}

function assertNoBody(payload, markers) {
  const text = JSON.stringify(payload);
  for (const marker of markers) {
    assert.equal(text.includes(marker), false, '预算事件/摘要不得泄漏正文：' + marker);
  }
}

const PRIVATE_OPTS = { excludeWhere: 'private:now', userId: 'u1', wherePrefix: 'private:' };

test('Memory.renderRecentWindow：与 renderRecent 逐字节一致、只读一次、只渲染整轮后缀', (t) => {
  const memory = tempMemory(t);
  // 01/02/05 会被保留；03 被 filterTurn 挡掉；04 被 filterReply 挡掉；群里的不参与
  seedTurns(memory, 5, { size: 60, reply: (i, index) => (index === '04' ? 'BLOCKED_REPLY' : `reply_${index}`) });
  memory.logTurn({ where: 'group:G1', userId: 'u1', who: '甲', text: 'GROUP_TURN_99:' + 'g'.repeat(60) });

  const filterTurn = (row) => row.text.includes('TURN_03:');
  const filterReply = (reply) => reply === 'BLOCKED_REPLY';

  const original = memory.recentTurns.bind(memory);
  let reads = 0;
  memory.recentTurns = (...args) => { reads += 1; return original(...args); };

  const window = memory.renderRecentWindow(20, PRIVATE_OPTS, filterReply, filterTurn);
  // a) 一次读取：建窗口只读一次
  assert.equal(reads, 1);
  assert.equal(window.turns, 3, '过滤后只剩 01/02/05 三轮');
  assert.equal(window.text, memory.renderRecent(20, PRIVATE_OPTS, filterReply, filterTurn));
  // b) 后缀渲染不再回查记忆库
  const suffixes = [];
  for (let k = 0; k <= window.turns; k += 1) {
    reads = 1;
    suffixes.push(window.renderTurns(k));
    assert.equal(reads, 1, 'renderTurns 不得再次读记忆库');
  }
  assert.equal(suffixes[0], '', '0 轮是空块');
  assert.equal(suffixes[3], window.text, '全轮等于完整文本');
  assert.equal(window.renderTurns(99), window.text, '超出轮数收敛到全部');
  assert.equal(window.renderTurns(-3), '');
  assert.equal(window.renderTurns(1.9), window.renderTurns(1), '非整数轮数向下取整');
  // c) 后缀保持完整行：块头 + 整轮 + 块尾，且只包含应有的标记
  for (let k = 1; k <= 3; k += 1) {
    assert.ok(suffixes[k].startsWith(RECENT_HEADER), '后缀必须保留块头');
    assert.ok(suffixes[k].trimEnd().endsWith(RECENT_FOOTER), '后缀必须保留块尾');
  }
  assert.ok(suffixes[1].includes('TURN_05:'));
  assert.equal(suffixes[1].includes('TURN_02:'), false);
  assert.ok(suffixes[2].includes('TURN_02:') && suffixes[2].includes('TURN_05:'));
  assert.equal(suffixes[2].includes('TURN_01:'), false);
  assert.ok(suffixes[3].includes('TURN_01:'));
  for (const hidden of ['TURN_03:', 'TURN_04:', 'GROUP_TURN_99:', 'BLOCKED_REPLY']) {
    assert.equal(window.text.includes(hidden), false, '被过滤/跨会话的轮次不得出现：' + hidden);
  }
  // 只保留「整轮」：每一行都是完整渲染，没有被切成半截的标记
  for (const line of window.text.split('\n')) {
    if (line.includes('TURN_')) assert.match(line, /TURN_0[125]:t{60}$/);
  }
});

test('Memory.renderRecentWindow：没有轮次时是空块，后缀也是空串', (t) => {
  const memory = tempMemory(t);
  const window = memory.renderRecentWindow(20, PRIVATE_OPTS);
  assert.equal(window.text, '');
  assert.equal(window.turns, 0);
  assert.equal(window.renderTurns(0), '');
  assert.equal(window.renderTurns(5), '');
});

test('预算内：recent 仍是 renderRecent 原文，system prompt 与关闭预算逐字节一致', async (t) => {
  const memory = tempMemory(t);
  seedTurns(memory, 4, { size: 100 });
  const role = tempRole(t);

  const counts = { window: 0, recent: 0 };
  const originalWindow = memory.renderRecentWindow.bind(memory);
  const originalRecent = memory.renderRecent.bind(memory);
  memory.renderRecentWindow = (...args) => { counts.window += 1; return originalWindow(...args); };
  memory.renderRecent = (...args) => { counts.recent += 1; return originalRecent(...args); };

  const requests = stubFetch(t);
  const budgeted = new Brain({ apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory });
  const legacy = new Brain({ apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory, contextBudget: false });
  const events = [];

  const result = await budgeted.reply({
    key: 'private:now', userId: 'u1', text: '在吗', record: false,
    onEvent: (event) => events.push(event),
  });
  await legacy.reply({ key: 'private:now', userId: 'u1', text: '在吗', record: false });

  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests[0]), JSON.stringify(requests[1]), '预算内与关闭预算逐字节一致');
  const system = systemPromptOf(requests);
  assert.ok(system.includes(CARD_MARKER), 'L1 角色卡完整');
  assert.equal(recentSection(system), memory.renderRecent(20, PRIVATE_OPTS).trim(), 'recent 原文未变');
  assert.deepEqual(result.contextBudget.dropped, []);
  assert.equal(result.contextBudget.withinBudget, true);
  assert.equal(events.some((event) => event.type === 'memory-budget'), false);
  // 预算开启走「一次读取 + 整轮渲染」；关闭预算仍只走 renderRecent
  assert.equal(counts.window, 1, '预算路径优先用 renderRecentWindow');
  assert.equal(counts.recent, 2, '关闭预算 + 本断言各一次 renderRecent');
});

test('超预算：recent 只丢最旧整轮，不切半轮、不按换行切，L1 原样保留', async (t) => {
  const memory = tempMemory(t);
  seedTurns(memory, 6, { size: 140 });
  const role = tempRole(t);
  const stable = role.build({});
  const window = memory.renderRecentWindow(20, PRIVATE_OPTS);
  assert.ok(window.text.length > 900, '样例 recent 必须长到需要裁剪');

  const requests = stubFetch(t);
  const events = [];
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    contextBudget: { maxChars: escapedChars(stable) + 620, minChars: { recent: 0, memory: 0 } },
  });
  const result = await brain.reply({
    key: 'private:now', userId: 'u1', text: '在吗', record: false,
    onEvent: (event) => events.push(event),
  });

  const system = systemPromptOf(requests);
  assert.ok(system.startsWith(stable), '稳定人格层逐字节保留在最前');
  const content = recentSection(system);
  assert.ok(content.length > 0, '预算还装得下最新一轮，不能被整块丢掉');
  // ① 是某个整轮后缀：等于 renderTurns(k).trim()，不是任意字符切片
  const suffix = Array.from({ length: window.turns + 1 }, (_, k) => window.renderTurns(k).trim());
  assert.ok(suffix.includes(content), 'recent 必须是整轮后缀，不能是首尾字符裁剪');
  assert.equal(content.includes(ELLIPSIS), false, '整轮裁剪不应出现中间省略号');
  // ② 最新保留、最旧先丢，且不出现半截轮次
  assert.ok(content.includes('TURN_06:'), '最新一轮必须保留');
  assert.equal(content.includes('TURN_01:'), false, '最旧一轮先丢');
  for (const marker of ['TURN_01:', 'TURN_02:', 'TURN_03:', 'TURN_04:', 'TURN_05:', 'TURN_06:']) {
    const present = content.includes(marker);
    const partial = content.includes(marker.slice(0, 7));
    assert.equal(present, partial, '轮次只能整轮保留或整轮丢弃：' + marker);
  }
  // ③ 预算真的落到 recent 上，且事件只报数字/块名
  const budget = result.contextBudget;
  assert.equal(budget.withinBudget, true);
  const recentEntry = budget.dropped.find((entry) => entry.part === 'recent');
  assert.ok(recentEntry, 'recent 必须被减量');
  assert.equal(recentEntry.reason, 'trimmed');
  assert.ok(recentEntry.after > 0 && recentEntry.after < recentEntry.before);
  const budgetEvent = events.find((event) => event.type === 'memory-budget');
  assert.ok(budgetEvent, '减量必须可观察');
  assertNoBody(budgetEvent, ['TURN_01:', 'TURN_02:', 'TURN_03:', 'TURN_04:', 'TURN_05:', 'TURN_06:', CARD_MARKER]);
});

test('recent 装不下时整块丢最近对话，长期记忆保留，事件无正文', async (t) => {
  const memory = tempMemory(t);
  memory.remember('u1', { fact: 'FACT_KEEP:养了猫' });
  seedTurns(memory, 4, { size: 140 });
  const role = tempRole(t);
  const stable = role.build({});
  const memLine = memory.renderPerson('u1');
  const fullRecent = memory.renderRecent(20, PRIVATE_OPTS);
  assert.ok(memLine.includes('FACT_KEEP'));
  // 只够「稳定层 + 长期记忆」；recent 的 minChars 抬到整块长度 → 无法裁剪，只能整块丢
  const withoutRecent = escapedChars(role.build({ memory: memLine }));
  const withRecent = escapedChars(role.build({ memory: memLine, recent: fullRecent }));
  assert.ok(withRecent > withoutRecent);

  const requests = stubFetch(t);
  const events = [];
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    contextBudget: { maxChars: withoutRecent + 10, minChars: { recent: 9000 } },
  });
  const result = await brain.reply({
    key: 'private:now', userId: 'u1', text: '在吗', record: false,
    onEvent: (event) => events.push(event),
  });

  const system = systemPromptOf(requests);
  assert.ok(system.startsWith(stable), 'L1 永远在最前且不被裁');
  assert.equal(system.includes(RECENT_LABEL), false, '最近对话最先整块丢弃');
  assert.ok(system.includes(MEMORY_LABEL), '长期记忆排在 recent 之后，此时仍保留');
  assert.ok(system.includes('FACT_KEEP'), '长期记忆内容还在');
  assert.equal(system.includes('TURN_01:'), false);
  const budget = result.contextBudget;
  assert.deepEqual(budget.dropped.map((entry) => entry.part), ['recent']);
  assert.equal(budget.dropped[0].reason, 'over-budget');
  assert.equal(budget.dropped[0].after, 0);
  const budgetEvent = events.find((event) => event.type === 'memory-budget');
  assert.ok(budgetEvent);
  assertNoBody(budgetEvent, ['TURN_01:', 'TURN_02:', 'TURN_03:', 'TURN_04:', 'FACT_KEEP', CARD_MARKER]);
});

test('第三方 Memory 只有 renderRecent：退回首尾裁剪，不报错、不要求新方法', async (t) => {
  const memorized = 'RECENT_BODY:' + 'r'.repeat(3000);
  const calls = { renderPerson: 0, renderRecent: 0 };
  const memory = {
    renderPerson() { calls.renderPerson += 1; return ''; },
    renderRecent() { calls.renderRecent += 1; return memorized; },
    logTurn() {},
    touch() {},
  };
  const role = tempRole(t);
  const stable = role.build({});
  const requests = stubFetch(t);

  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    contextBudget: { maxChars: escapedChars(stable) + 500, minChars: { recent: 100 } },
  });
  const result = await brain.reply({ key: 'private:now', userId: 'u1', text: '在吗', record: false });

  const content = recentSection(systemPromptOf(requests));
  assert.equal(calls.renderPerson, 1);
  assert.equal(calls.renderRecent, 1, '没有 renderRecentWindow 时回退到 renderRecent');
  assert.ok(content.includes(ELLIPSIS), '回退路径仍是首尾裁剪');
  assert.ok(content.startsWith('RECENT_BODY:'), '首部保留');
  assert.equal(result.contextBudget.withinBudget, true);
});

test('Role 的 recent 槽位上限已核实：上限内整轮后缀，上限外的整轮丢失可观察', async (t) => {
  const role = tempRole(t);
  const stable = role.build({});
  // ① 核实 Role.build 对 recent 的实际截断就是 9000（不改 role.js）
  const clipped = role.build({ recent: 'x'.repeat(20000) });
  assert.equal(clipped.slice(-ROLE_RECENT_SLOT_MAX_CHARS), 'x'.repeat(ROLE_RECENT_SLOT_MAX_CHARS));
  assert.equal(clipped.split('x').length - 1, ROLE_RECENT_SLOT_MAX_CHARS, 'Role 不再多留一个字符');

  // ② 20 轮、每轮 text/reply 各约 300 字 → 完整块超过 9000，旧路径会把最后一个整轮切成半截
  const memory = tempMemory(t);
  seedTurns(memory, 20, { size: 296, tag: 'TURNF', reply: (_i, index) => `REPLYF_${index}:` + 'r'.repeat(290) });
  const window = memory.renderRecentWindow(20, PRIVATE_OPTS);
  assert.ok(window.text.length > ROLE_RECENT_SLOT_MAX_CHARS, '样例必须真的超过槽位上限');
  assert.equal(role.build({ recent: window.text }).trimEnd().endsWith(RECENT_FOOTER), false, '旧行为会切掉块尾');

  // ③ 预算路径：上限内仍是整轮后缀，块尾完整（Role 没有二次截断）
  const requests = stubFetch(t);
  const events = [];
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    contextBudget: { maxChars: escapedChars(stable) + 9400, minChars: { recent: 0 } },
  });
  const result = await brain.reply({
    key: 'private:now', userId: 'u1', text: '在吗', record: false,
    onEvent: (event) => events.push(event),
  });

  const content = recentSection(systemPromptOf(requests));
  assert.ok(content.length > 0);
  assert.ok(content.length <= ROLE_RECENT_SLOT_MAX_CHARS, '整轮后缀不得越过槽位上限');
  const suffix = Array.from({ length: window.turns + 1 }, (_, k) => window.renderTurns(k).trim());
  assert.ok(suffix.includes(content), '上限内仍是整轮后缀（Role 没有二次截断）');
  assert.ok(content.trimEnd().endsWith(RECENT_FOOTER), '块尾完整，说明没被 Role 切掉');
  assert.ok(content.includes('TURNF_20:'));
  assert.equal(content.includes('TURNF_01:'), false, '上限外的旧轮次整轮丢弃');
  assert.equal(result.contextBudget.withinBudget, true);

  // ④ 上限外的整轮丢失必须可观察：事件 + 诊断只带轮数/字符数，不带正文
  const budgetEvent = events.find((event) => event.type === 'memory-budget');
  assert.ok(budgetEvent, '整轮截断必须留下 memory-budget 事件');
  assert.deepEqual(Object.keys(budgetEvent.recentSlot).sort(), ['after', 'before', 'reason', 'turns']);
  assert.equal(budgetEvent.recentSlot.reason, 'role-slot');
  assert.ok(budgetEvent.recentSlot.before > budgetEvent.recentSlot.after);
  assert.ok(budgetEvent.recentSlot.turns >= 1, '丢了几轮要能看见');
  assert.equal(budgetEvent.recentSlot.turns, result.contextBudget.recentSlot.turns);
  assert.deepEqual(
    budgetEvent.diagnostics.filter((entry) => entry.code === 'role-slot-trim').map((entry) => entry.part),
    ['recent'],
  );
  assertNoBody(budgetEvent, ['TURNF_01:', 'TURNF_20:', 'REPLYF_01:', 'REPLYF_20:', CARD_MARKER]);
});

test('检索适配器降级路径同样使用整轮后缀', async (t) => {
  const memory = tempMemory(t);
  seedTurns(memory, 5, { size: 140 });
  const role = tempRole(t);
  const stable = role.build({});
  const window = memory.renderRecentWindow(20, PRIVATE_OPTS);
  const suffix = Array.from({ length: window.turns + 1 }, (_, k) => window.renderTurns(k).trim());

  const requests = stubFetch(t);
  const events = [];
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    memoryRetriever: { retrieve() { throw new Error('adapter down'); } },
    contextBudget: { maxChars: escapedChars(stable) + 700, minChars: { recent: 0, memory: 0 } },
  });
  const result = await brain.reply({
    key: 'private:now', userId: 'u1', text: '在吗', record: false,
    onEvent: (event) => events.push(event),
  });

  const retrievalEvent = events.find((event) => event.type === 'memory-retrieval');
  assert.equal(retrievalEvent.ok, false);
  assert.equal(retrievalEvent.fallback, 'memory');
  const content = recentSection(systemPromptOf(requests));
  assert.ok(suffix.includes(content), '降级后 recent 也是整轮后缀');
  assert.ok(content.includes('TURN_05:'));
  assert.equal(content.includes('TURN_01:'), false);
  assert.equal(result.contextBudget.withinBudget, true);

  // 对照：检索成功时 recent 由适配器提供，整轮后缀不参与
  const successRequests = stubFetch(t);
  const successBrain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    memoryRetriever: {
      retrieve: () => ({
        adapter: { id: 'fake-tail', mode: 'tail-window' },
        records: [{
          id: 'mem_adapter', subjectId: 'u1', kind: 'fact', text: 'FACT_FROM_ADAPTER',
          correction: { status: 'active' }, privacy: { level: 'normal' },
        }],
        budget: { charsUsed: 0, recordsUsed: 1, truncated: false },
        privacy: { denied: false },
        degraded: null,
      }),
    },
  });
  await successBrain.reply({ key: 'private:now', userId: 'u1', text: '在吗', record: false });
  const successSystem = systemPromptOf(successRequests);
  assert.ok(successSystem.includes('FACT_FROM_ADAPTER'), '成功路径用适配器记忆');
  assert.equal(successSystem.includes(RECENT_LABEL), false, '成功路径不带 Memory 的 recent 块');
});