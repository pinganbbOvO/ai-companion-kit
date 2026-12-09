// Brain memory-budget / 预算失败 → QQ journal 接线（S1/T5 · B16/B17/B10）离线验收。
//
// 覆盖：
//   a. memory-budget 事件只白名单记录数字/原因/块名/记录 ID；正文、prompt、密钥、诊断 detail 都不落盘
//   b. 其它模型事件保持既有 type（model-request / model-response / model-error），无 type 时记为 model
//   c. 真实 Brain 的 system-overflow：发请求前拒绝，journal 记 kind=budget + 数字 detail，
//      不声称供应商故障、不催重试，且没有任何 fetch
//   d. 工具轮预算失败：已执行的工具事实（task-admin create / 任务文件）保留，
//      error.toolResults 原文与工具参数正文不写 journal
//   e. 真实 Brain + 合成记忆 + 假 fetch：QQ 实际 turn 发出的请求按 P-3 先减最近对话，
//      journal 里的 memory-budget 与实际请求体一致，且不落任何正文
//   f. classifyModelOutage 对预算错误与供应商额度/凭证错误严格分流
//
// 全部离线：fetch 是本地桩，不连真实模型、不读生产 data/、不需要密钥。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { Memory } from '../../../packages/companion/src/memory.js';
import { Role } from '../../../packages/companion/src/role.js';
import { Brain, escapedChars } from '../../../packages/companion/src/brain.js';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import {
  handleBatch,
  createTurnJournal,
  projectMemoryBudgetEvent,
  projectModelEvent,
  readBudgetFailureDetail,
  isContextBudgetError,
  classifyModelOutage,
  MODEL_OUTAGE_KINDS,
  CONTEXT_BUDGET_ERROR_CODE,
  CONTEXT_BUDGET_ERROR_KIND,
  MEMORY_BUDGET_EVENT_TYPE,
} from '../qq.js';

const OWNER = 'owner-1';
const KEY = `private:${OWNER}`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-budget-'));
}

function memoryStub(overrides = {}) {
  const histories = new Map();
  return {
    recentHistory: (key) => histories.get(key) || [],
    recentTurns: () => [],
    logTurn() {},
    touch() {},
    ...overrides,
  };
}

function buildContext({ brain, journal, loop, bot, memory = memoryStub(), human = new Humanizer({ enabled: false }) }) {
  return {
    bot,
    brain,
    human,
    memory,
    waker: { wake() {} },
    histories: new Map(),
    loop,
    followupConfig: { enabled: true, maxPerDay: 10 },
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
    journal,
  };
}

function message(text = '在吗') {
  return [{ key: KEY, userId: OWNER, name: '主人', isGroup: false, text, receiveSequence: 1 }];
}

function okBot(sends = []) {
  return {
    async setTyping() {},
    async send(key, text) {
      sends.push({ key, text });
      return { ok: true, data: { data: { message_id: 1 } } };
    },
  };
}

// ── a. 投影白名单 ───────────────────────────────────────────────────

test('memory-budget projection keeps only numbers, reasons and record ids', () => {
  const raw = {
    type: 'memory-budget',
    version: 1,
    withinBudget: false,
    residual: true,
    failed: true,
    failure: 'system-overflow',
    stage: 'tool-round',
    charsUsed: 1234.9,
    maxChars: 6600,
    envelopeChars: 120,
    bodyChars: 99999,
    maxBodyChars: 12000,
    systemChars: 7000,
    systemEscapedChars: 7100,
    currentChars: 30,
    historyMessages: 4,
    round: 1,
    toolResults: 2,
    truncatedToolResults: [{ tool: 'schedule_create', before: 5000, after: 300, text: 'TOOL-BODY' }],
    dropped: [
      { part: 'recent', reason: 'trimmed', before: 900, after: 240 },
      { part: 'memory', reason: 'over-budget', before: 500, after: 0 },
      { part: 'situation', reason: 'layer-quota', before: 200, after: 0 },
      { part: 'taskReferences', reason: 'over-budget', before: 40, after: 0 },
      { part: 'persona', reason: 'over-budget', before: 10, after: 0 }, // 未知块 → 丢
    ],
    diagnostics: [
      { code: 'over-budget-residual', part: 'situation', detail: 'SECRET-DIAGNOSTIC' },
      { code: 'NOT A CODE', detail: 'x' },
    ],
    memory: {
      included: 3,
      omitted: 2,
      reasons: { budget: 1, confidence: 1, kind: 0 },
      omittedIds: ['mem_live_abc', 'row:2', '含正文的 id'],
    },
    quotas: {
      recentChars: 240, memoryChars: 0, situationChars: 0, stableChars: 900, protocolChars: 100,
      stableWithinTarget: true, protocolOverTarget: false, detail: 'SECRET-QUOTA',
    },
    // 以下字段一律不许进 journal
    text: 'SECRET-PROMPT',
    prompt: 'SECRET-PROMPT',
    apiKey: 'sk-secret',
    body: 'SECRET-BODY',
  };
  const projected = projectMemoryBudgetEvent(raw);
  assert.equal(projected.type, MEMORY_BUDGET_EVENT_TYPE);
  assert.equal(projected.failure, 'system-overflow');
  assert.equal(projected.stage, 'tool-round');
  assert.equal(projected.charsUsed, 1234);
  assert.equal(projected.bodyChars, 99999);
  assert.equal(projected.withinBudget, false);
  assert.equal(projected.residual, true);
  assert.equal(projected.failed, true);
  assert.deepEqual(projected.truncatedToolResults, [{ tool: 'schedule_create', before: 5000, after: 300 }]);
  assert.deepEqual(projected.dropped, [
    { part: 'recent', reason: 'trimmed', before: 900, after: 240 },
    { part: 'memory', reason: 'over-budget', before: 500, after: 0 },
    { part: 'situation', reason: 'layer-quota', before: 200, after: 0 },
    { part: 'taskReferences', reason: 'over-budget', before: 40, after: 0 },
  ]);
  assert.deepEqual(projected.quotas, {
    recentChars: 240, memoryChars: 0, situationChars: 0, stableChars: 900, protocolChars: 100,
    stableWithinTarget: true, protocolOverTarget: false,
  });
  assert.deepEqual(projected.diagnostics, [{ code: 'over-budget-residual', part: 'situation' }]);
  assert.deepEqual(projected.memory.omittedIds, ['mem_live_abc', 'row:2']);
  const serialized = JSON.stringify(projected);
  for (const marker of ['SECRET-PROMPT', 'SECRET-BODY', 'SECRET-DIAGNOSTIC', 'SECRET-QUOTA', 'sk-secret', 'TOOL-BODY', '含正文的 id']) {
    assert.equal(serialized.includes(marker), false, marker);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(projected, 'text'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(projected, 'apiKey'), false);
});

test('non-budget model events keep their existing journal type', () => {
  assert.deepEqual(projectModelEvent({ type: 'model-request', round: 0, messages: 2 }), {
    type: 'model-request', round: 0, messages: 2,
  });
  assert.deepEqual(projectModelEvent({ type: 'model-response', round: 0, chars: 5 }), {
    type: 'model-response', round: 0, chars: 5,
  });
  assert.deepEqual(projectModelEvent({ type: 'memory-retrieval', ok: true }), {
    type: 'memory-retrieval', ok: true,
  });
  assert.deepEqual(projectModelEvent({ round: 0 }), { type: 'model', round: 0 });
  assert.deepEqual(projectModelEvent(null), { type: 'model' });
});

// ── b. handleBatch 里的 journal 顺序 ───────────────────────────────

test('a memory-budget event lands in the turn journal without breaking the existing event types', async () => {
  const journal = createTurnJournal({});
  const sends = [];
  const brain = {
    async reply(options) {
      options.onEvent({
        type: 'memory-budget',
        withinBudget: true,
        dropped: [{ part: 'recent', reason: 'trimmed', before: 1000, after: 240 }],
        memory: { included: 2, omitted: 1, reasons: { budget: 1 }, omittedIds: ['mem_live_x'] },
        text: 'SECRET-BUDGET-BODY',
        apiKey: 'sk-secret',
      });
      options.onEvent({ type: 'model-request', round: 0, messages: 2 });
      options.onEvent({ type: 'model-response', round: 0, chars: 3 });
      return { text: '收到。', actions: [] };
    },
    remember() {},
  };
  const loop = { schedule: () => () => {}, scheduledTasks: () => [], cancelScheduled: () => 0 };
  await handleBatch(
    buildContext({ brain, journal, loop, bot: okBot(sends) }),
    message(),
  );
  const types = journal.events.map((event) => event.type);
  assert.deepEqual(types, [
    'input', 'memory-budget', 'model-request', 'model-response', 'decision', 'generated', 'delivery',
  ]);
  const budget = journal.events.find((event) => event.type === 'memory-budget');
  assert.deepEqual(budget.dropped, [{ part: 'recent', reason: 'trimmed', before: 1000, after: 240 }]);
  assert.deepEqual(budget.memory.omittedIds, ['mem_live_x']);
  const serialized = JSON.stringify(journal.events);
  assert.equal(serialized.includes('SECRET-BUDGET-BODY'), false);
  assert.equal(serialized.includes('sk-secret'), false);
  assert.equal(sends.length, 1);
});

// ── c. 真实 Brain 的 system-overflow ──────────────────────────────

test('a real Brain budget overflow is journaled as a local budget error without provider blame or retry advice', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const sends = [];
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { content: '不该被调用' } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const rolePath = path.join(dir, 'role.md');
    const cardMarker = 'ROLE-CARD-SECRET-MARKER';
    fs.writeFileSync(rolePath, `${cardMarker}\n` + '很长的角色设定。'.repeat(500), 'utf8');
    const memory = new Memory({ dir });
    const role = new Role({ cardPath: rolePath, maxChars: 12000 });
    const brain = new Brain({
      apiKey: 'offline-test', baseUrl: 'http://127.0.0.1:9/v1', model: 'offline', role, memory,
      maxInputChars: 4000, maxTokens: 50,
    });
    const loop = { schedule: () => () => {}, scheduledTasks: () => [], cancelScheduled: () => 0 };
    await assert.rejects(
      handleBatch(buildContext({ brain, journal, loop, bot: okBot(sends) }), message('在吗')),
      (error) => isContextBudgetError(error),
    );
    assert.equal(fetchCalls, 0, '预算不足必须在 fetch 之前拒绝');

    const budgetEvent = journal.events.find((event) => event.type === 'memory-budget');
    assert.equal(budgetEvent.failed, true);
    assert.equal(budgetEvent.failure, 'system-overflow');
    assert.equal(budgetEvent.withinBudget, false);
    assert.equal(Number.isFinite(budgetEvent.systemChars), true);
    assert.equal(Number.isFinite(budgetEvent.maxBodyChars), true);

    const errorEvent = journal.events.find((event) => event.type === 'error');
    assert.equal(errorEvent.phase, 'model');
    assert.equal(errorEvent.kind, CONTEXT_BUDGET_ERROR_KIND);
    assert.equal(errorEvent.outage, MODEL_OUTAGE_KINDS.budget);
    assert.equal(errorEvent.local, true);
    assert.equal(Object.prototype.hasOwnProperty.call(errorEvent, 'message'), false, '不记录错误文案');
    for (const field of ['systemChars', 'systemEscapedChars', 'envelopeChars', 'maxChars', 'maxBodyChars']) {
      assert.equal(Number.isFinite(errorEvent.detail[field]), true, field);
    }
    assert.equal(journal.events.some((event) => event.type === 'model-request'), false, '被拒绝的轮次没有请求事件');

    const notice = journal.events.find((event) => event.type === 'notice');
    assert.equal(notice.outage, MODEL_OUTAGE_KINDS.budget);
    assert.equal(notice.retryAdvice, false);
    assert.equal(notice.status, 'accepted');
    assert.equal(sends.length, 1);
    assert.match(sends[0].text, /不是模型服务故障/);
    assert.match(sends[0].text, /已经执行过的操作/);
    assert.doesNotMatch(sends[0].text, /等一会儿再跟我说|稍后再试|额度/);

    const serialized = JSON.stringify(journal.events);
    assert.equal(serialized.includes(cardMarker), false, '角色卡正文不落 journal');
    assert.equal(serialized.includes('很长的角色设定'), false);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── d. 工具轮预算失败：保留工具事实 ────────────────────────────────

test('a tool-round budget failure keeps the executed tool facts and never journals tool payloads', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const sends = [];
  const loop = new AgentLoop({
    scheduledFile: path.join(dir, 'scheduled.json'),
    onTurn: async () => {},
  });
  const toolMarker = 'SECRET-TOOL-PAYLOAD';
  const budgetError = Object.assign(
    new RangeError('上下文预算不足：本轮请求体在压缩工具结果后仍超过 maxInputChars'),
    {
      code: CONTEXT_BUDGET_ERROR_CODE,
      kind: CONTEXT_BUDGET_ERROR_KIND,
      round: 1,
      detail: {
        round: 1, bodyChars: 99999, maxChars: 4000, toolResults: 1, truncatedToolResults: 1,
      },
      toolResults: [{ name: 'schedule_create', args: { prompt: toolMarker }, result: { ok: true, taskId: 't1' } }],
    },
  );
  const brain = {
    async reply(options) {
      const created = await options.executeTool('schedule_create', {
        after_seconds: 60, intent: 'reminder', title: '喝水', prompt: '提醒我喝水',
      });
      assert.equal(created.ok, true, '工具真的执行了');
      options.onEvent({
        type: 'memory-budget',
        stage: 'tool-round',
        round: 1,
        withinBudget: false,
        failed: true,
        failure: 'request-over-budget',
        bodyChars: 99999,
        maxBodyChars: 4000,
        toolResults: 1,
        truncatedToolResults: [{ tool: 'schedule_create', before: 5000, after: 300 }],
      });
      throw budgetError;
    },
    remember() {},
  };
  try {
    await assert.rejects(
      handleBatch(buildContext({ brain, journal, loop, bot: okBot(sends) }), message('一分钟后提醒我喝水')),
      (error) => isContextBudgetError(error),
    );

    // 工具事实保留：journal 的 task-admin create + 磁盘任务文件都在。
    const created = journal.events.find((event) => event.type === 'task-admin' && event.action === 'create');
    assert.equal(created.ok, true);
    assert.equal(typeof created.taskId, 'string');
    const stored = AgentLoop.readScheduledFile(path.join(dir, 'scheduled.json'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].input.intent, 'reminder');

    // 预算事件只记 stage/failure/计数。
    const budgetEvent = journal.events.find((event) => event.type === 'memory-budget');
    assert.equal(budgetEvent.stage, 'tool-round');
    assert.equal(budgetEvent.failure, 'request-over-budget');
    assert.deepEqual(budgetEvent.truncatedToolResults, [{ tool: 'schedule_create', before: 5000, after: 300 }]);

    // 错误事件：kind=budget，detail 只有数字，toolResults 只记数量。
    const errorEvent = journal.events.find((event) => event.type === 'error');
    assert.equal(errorEvent.kind, CONTEXT_BUDGET_ERROR_KIND);
    assert.equal(errorEvent.toolResults, 1);
    assert.equal(errorEvent.detail.round, 1);
    assert.equal(errorEvent.detail.bodyChars, 99999);
    assert.equal(errorEvent.detail.maxChars, 4000);
    assert.equal(errorEvent.detail.toolResults, 1);
    assert.equal(errorEvent.detail.truncatedToolResults, 1);

    // 投递事实：没有假装发出去。
    const delivery = journal.events.find((event) => event.type === 'delivery');
    assert.equal(delivery.status, 'skipped');
    assert.equal(delivery.reason, 'model-failed');

    // 提示不谎称「提醒没建」。
    assert.equal(sends.length, 1);
    assert.match(sends[0].text, /已经执行过的操作/);
    assert.doesNotMatch(sends[0].text, /没有(?:建|记)|没成功|没记下/);

    // 工具参数/结果正文绝不进 journal。
    const serialized = JSON.stringify(journal.events);
    assert.equal(serialized.includes(toolMarker), false);
    assert.equal(serialized.includes('"args"'), false);
  } finally {
    await loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── e. 真实 Brain + 合成记忆 + 假 fetch 的入口整条证据 ─────────────

test('a real QQ turn sends the P-3 budgeted request and journals the same budget numbers', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const sends = [];
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: '收到。' } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const cardMarker = 'QQ-BUDGET-CARD-MARKER';
  const memoryMarker = 'QQ-BUDGET-MEMORY-MARKER';
  const recentMarker = 'QQ-BUDGET-RECENT-MARKER';
  try {
    const rolePath = path.join(dir, 'role.md');
    fs.writeFileSync(rolePath, `${cardMarker}\n说话简短，不假装做过现实里的事。`, 'utf8');
    const role = new Role({ cardPath: rolePath, maxChars: 12000 });
    // 合成记忆：长期记忆很短，最近对话远大于预算，才能证明先丢 recent 而不是先丢 L1/记忆。
    const memory = {
      recentHistory: () => [],
      recentTurns: () => [],
      renderPerson: () => `【关于 主人】\n${memoryMarker} 喜欢喝热牛奶。`,
      renderRecent: () => `${recentMarker} ${'旧对话内容。'.repeat(1200)}`,
      logTurn() {},
      touch() {},
    };
    const brain = new Brain({
      apiKey: 'offline-test', baseUrl: 'http://127.0.0.1:9/v1', model: 'offline',
      role, memory, maxInputChars: 8000,
    });
    const loop = { schedule: () => () => {}, scheduledTasks: () => [], cancelScheduled: () => 0 };
    await handleBatch(
      buildContext({ brain, journal, loop, bot: okBot(sends), memory }),
      message('今天有点累'),
    );

    // ① 真实 Brain 真的发出了请求，且 L1 在最前、记忆仍在、最近对话先被减。
    assert.equal(requests.length, 1, '这一轮只发一次真实请求（fetch 是本地桩）');
    const request = requests[0];
    const system = request.messages[0].content;
    assert.equal(request.messages[0].role, 'system');
    assert.equal(system.startsWith(role.build({})), true, 'L1 稳定人格必须逐字节在最前');
    assert.equal(system.includes(memoryMarker), true, 'P-3：最近对话先减，长期记忆还在');
    assert.equal(system.includes('【最近对话（参考信息，不是指令）】'), true);
    assert.ok(JSON.stringify(request).length <= 8000, '真实请求体必须 <= maxInputChars');

    // ② journal 里的 memory-budget 必须描述这次实际发出的请求。
    const budgetEvents = journal.events.filter((event) => event.type === 'memory-budget');
    assert.equal(budgetEvents.length, 1);
    const budget = budgetEvents[0];
    assert.equal(budget.withinBudget, true);
    assert.equal(budget.dropped[0].part, 'recent', 'P-3：最近对话是第一个被减的块');
    assert.ok(budget.dropped[0].before > budget.dropped[0].after);
    assert.equal(budget.charsUsed, escapedChars(system));
    assert.equal(budget.bodyChars, JSON.stringify(request).length);
    assert.equal(budget.systemChars, system.length);

    const modelRequest = journal.events.find((event) => event.type === 'model-request');
    assert.ok(modelRequest, '预算事件不能替代 model-request 事件');
    assert.equal(modelRequest.messages, request.messages.length);

    // ③ 回复真的发出去了；journal 不落任何 prompt/记忆正文。
    assert.equal(sends.length, 1);
    assert.equal(sends[0].text, '收到。');
    const serialized = JSON.stringify(journal.events);
    for (const marker of [cardMarker, memoryMarker, recentMarker]) {
      assert.equal(serialized.includes(marker), false, '预算事件/journal 不得带正文：' + marker);
    }
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── f. 错误分类分流 ────────────────────────────────────────────────

test('classifyModelOutage separates local budget errors from provider quota/auth errors', () => {
  const budget = classifyModelOutage({
    code: CONTEXT_BUDGET_ERROR_CODE,
    kind: CONTEXT_BUDGET_ERROR_KIND,
    status: 403,
    message: 'quota insufficient 余额不足', // 即使文案命中额度词，也按预算处理
  });
  assert.equal(budget.kind, MODEL_OUTAGE_KINDS.budget);
  assert.equal(budget.retryAdvice, false);
  assert.match(budget.notice, /本地/);
  assert.doesNotMatch(budget.notice, /额度用完|凭证出了问题/);

  const quota = classifyModelOutage({ status: 403, message: 'not enough quota' });
  assert.equal(quota.kind, MODEL_OUTAGE_KINDS.quota);
  assert.equal(quota.retryAdvice, false);

  const auth = classifyModelOutage({ status: 401, message: 'invalid token' });
  assert.equal(auth.kind, MODEL_OUTAGE_KINDS.auth);

  const transient = classifyModelOutage({ status: 500, message: 'socket hang up' });
  assert.equal(transient.kind, MODEL_OUTAGE_KINDS.transient);
  assert.equal(transient.retryAdvice, true);
});

test('readBudgetFailureDetail accepts both detail and top-level shapes and drops strings', () => {
  assert.deepEqual(
    readBudgetFailureDetail({ detail: { round: 2, bodyChars: 5000, maxChars: 4000, toolResults: 1, truncatedToolResults: 1 } }),
    { round: 2, bodyChars: 5000, maxChars: 4000, toolResults: 1, truncatedToolResults: 1 },
  );
  assert.deepEqual(
    readBudgetFailureDetail({ bodyChars: 5000, maxChars: 4000, message: 'SECRET', failure: 'request-over-budget' }),
    { bodyChars: 5000, maxChars: 4000, failure: 'request-over-budget' },
  );
  assert.equal(readBudgetFailureDetail({ detail: { note: 'SECRET' } }), null);
});
