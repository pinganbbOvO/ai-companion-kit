// 第一阶段范围边界（S2 · docs/flandre-target-design.md §4.1）离线验收。
//
// 覆盖：
//   a. 白名单默认等于 ownerIds，缺失/空白名单有确定结果（安全侧：全不接）
//   b. 群聊永久排除：owner 在群里说话也只留一条结构化记录
//   c. 非 owner 私聊在处理链之前被忽略
//   d. 越界事件：Brain 调用 0、记忆写入 0、任务操作 0、发送 0，people.json 不变
//   e. owner 私聊路径不变：分批、直接回复、记忆检索参数、提醒、投递回执照旧
//   f. 重复投递 / 伪造或缺失 eventId 不能绕过边界
//
// 全部离线：不连 OneBot、不调模型、不读配置、不需要密钥；只用合成假对象和临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { Memory } from '../../../packages/companion/src/memory.js';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import {
  handleBatch,
  createTurnJournal,
  createScopeGuard,
  resolveMessageScope,
  resolvePrivateAllowlist,
  readOwnerIds,
  partitionOutOfScope,
  createScopeIgnoreEvent,
  scopeEventId,
  SCOPE_IGNORE_REASONS,
  SCOPE_IGNORE_EVENT_TYPE,
} from '../qq.js';

// ── 合成入口消息 ────────────────────────────────────────────────────
// 都是假身份，不含任何真实 QQ 号或私有正文。

const OWNER = 'owner-1';
const STRANGER = 'stranger-9';
const GROUP = 'group-42';

const ownerPrivate = (text, sequence = 1, extra = {}) => ({
  key: `private:${OWNER}`, userId: OWNER, name: '主人', isGroup: false, text, receiveSequence: sequence, ...extra,
});

const strangerPrivate = (text, sequence = 1, extra = {}) => ({
  key: `private:${STRANGER}`, userId: STRANGER, name: '路人', isGroup: false, text, receiveSequence: sequence, ...extra,
});

/** 群里由 owner 本人发出的消息：owner 在场也不能改变“群聊永远不接”。 */
const groupMessage = (text, sequence = 1, extra = {}) => ({
  key: `group:${GROUP}`, groupId: GROUP, userId: OWNER, name: '主人', isGroup: true, text, receiveSequence: sequence, ...extra,
});

// ── 计数型假宿主 ────────────────────────────────────────────────────

/**
 * 造一个只会记账的 handleBatch 上下文：
 * Brain / 记忆 / 任务 / 发送全部是假的，任何一次调用都会被计数。
 * `scope` 与 main() 的接线一致（`{ ownerIds }`）。
 */
function createScopeHarness({
  ownerIds = [OWNER],
  reply = async () => ({ text: '收到。', actions: [] }),
  journal = createTurnJournal({}),
} = {}) {
  const calls = {
    brain: [],
    sends: [],
    typing: 0,
    memoryTurns: [],
    touches: [],
    remembers: [],
    schedules: [],
    cancels: [],
    wake: [],
  };
  const histories = new Map();
  const bot = {
    async setTyping() { calls.typing += 1; },
    async send(key, text) {
      calls.sends.push({ key, text });
      return { ok: true, data: { data: { message_id: 7 } } };
    },
  };
  const brain = {
    async reply(input) {
      calls.brain.push(input);
      return reply(input);
    },
    remember(id, payload) {
      calls.remembers.push({ id, payload });
    },
  };
  const memory = {
    recentHistory: (key) => histories.get(key) || [],
    recentTurns: () => [],
    logTurn: (turn) => calls.memoryTurns.push({ ...turn }),
    touch: (id, info) => calls.touches.push({ id, info }),
  };
  const loop = {
    schedule(input, delayMs) {
      calls.schedules.push({ input, delayMs });
      return () => {};
    },
    scheduledTasks: () => [],
    cancelScheduled: (predicate) => {
      calls.cancels.push(predicate);
      return 0;
    },
  };
  const ctx = {
    bot,
    brain,
    human: new Humanizer({ enabled: false }),
    memory,
    waker: { wake: (key) => calls.wake.push(key) },
    histories,
    loop,
    journal,
    followupConfig: { enabled: true, maxPerDay: 10 },
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
    scope: { ownerIds },
  };
  return { ctx, calls, journal, histories };
}

const ignoreEvents = (journal) => journal.events.filter((event) => event.type === SCOPE_IGNORE_EVENT_TYPE);

/** 被忽略的一批事件不应该改变任何业务侧计数。 */
function assertNoSideEffects(calls) {
  assert.deepEqual(calls.brain, [], 'Brain 不得被调用');
  assert.deepEqual(calls.sends, [], '不得调用发送接口');
  assert.equal(calls.typing, 0, '不得设置“正在输入”');
  assert.deepEqual(calls.memoryTurns, [], '不得写对话记忆');
  assert.deepEqual(calls.touches, [], '不得写人物账');
  assert.deepEqual(calls.remembers, [], '不得写记忆条目');
  assert.deepEqual(calls.schedules, [], '不得创建任务');
  assert.deepEqual(calls.wake, [], '不得更新唤醒状态');
}

// ── a. 白名单归一：缺失、空白、重复、非法形状 ───────────────────────

test('owner allowlist is deterministic and defaults to fail-closed', () => {
  // 缺省/空白名单 → 空数组；不是“全放行”
  for (const empty of [undefined, null, [], 'owner-1', 42, {}, false]) {
    assert.deepEqual(resolvePrivateAllowlist(empty), [], '空白名单：' + JSON.stringify(empty ?? null));
  }
  // 去空白、去重、保留配置顺序；数字 QQ 号归一成字符串
  assert.deepEqual(resolvePrivateAllowlist([' owner-1 ', 'owner-1', 9009, 9009, null, '', {}, true]), ['owner-1', '9009']);
  // 同一份输入重复归一结果稳定（幂等）
  const once = resolvePrivateAllowlist([' owner-1 ', 9009, 'owner-2']);
  assert.deepEqual(resolvePrivateAllowlist(once), once);

  // 启动前校验：缺省和空数组合法，明显错的形状明确失败
  assert.deepEqual(readOwnerIds(undefined), []);
  assert.deepEqual(readOwnerIds(null), []);
  assert.deepEqual(readOwnerIds([]), []);
  assert.deepEqual(readOwnerIds([' owner-1 ', 'owner-1', 9009]), ['owner-1', '9009']);
  for (const bad of ['owner-1', 9009, {}, true]) {
    assert.throws(() => readOwnerIds(bad), /ownerIds 必须是 QQ 号字符串数组/, '非法形状必须报错：' + JSON.stringify(bad));
  }
  assert.throws(() => readOwnerIds(['   ']), /空白项/);
  assert.throws(() => readOwnerIds([null]), /元素必须是字符串或数字/);
  assert.throws(() => readOwnerIds([{}]), /元素必须是字符串或数字/);
});

test('an empty or missing allowlist ignores every private message instead of opening up', async () => {
  for (const ownerIds of [undefined, null, [], ['   ']]) {
    const { ctx, calls, journal } = createScopeHarness();
    // 显式覆盖：空白名单不能被 harness 的默认值顶掉
    ctx.scope = { ownerIds };
    const turn = await handleBatch(ctx, [ownerPrivate('今天有点累'), strangerPrivate('我也在')]);
    assert.equal(turn, null, '空白名单时没有任何可处理的段落：' + JSON.stringify(ownerIds ?? null));
    assertNoSideEffects(calls);
    assert.deepEqual(
      ignoreEvents(journal).map((event) => event.reason),
      [SCOPE_IGNORE_REASONS.nonOwnerPrivate, SCOPE_IGNORE_REASONS.nonOwnerPrivate],
      'owner 私聊在空白名单下同样越界，并且有记录',
    );
  }
});

// ── b/c. 判定只看 isGroup 和发送者，不看正文或唤醒配置 ───────────────

test('scope decision ignores groups outright and only accepts allowlisted private senders', () => {
  const ownerIds = [OWNER];

  // 群聊：owner 本人发言、点名芙兰、命中唤醒条件都一样越界
  for (const msg of [
    groupMessage('今天有点累'),
    groupMessage('芙兰在吗'),
    groupMessage('@芙兰 你好'),
    { ...groupMessage('只有 key'), isGroup: false },
  ]) {
    const decision = resolveMessageScope(msg, ownerIds);
    assert.equal(decision.inScope, false, '群聊必须越界：' + msg.key);
    assert.equal(decision.reason, SCOPE_IGNORE_REASONS.group);
    assert.equal(decision.scope, 'group');
  }

  // 私聊：owner 放行，其他人不放行
  assert.deepEqual(
    resolveMessageScope(ownerPrivate('今天有点累'), ownerIds),
    {
      inScope: true, reason: '', scope: 'private', key: `private:${OWNER}`, userId: OWNER, eventId: scopeEventId(ownerPrivate('今天有点累'), `private:${OWNER}`),
    },
  );
  const stranger = resolveMessageScope(strangerPrivate('我也在'), ownerIds);
  assert.equal(stranger.inScope, false);
  assert.equal(stranger.reason, SCOPE_IGNORE_REASONS.nonOwnerPrivate);
  assert.equal(stranger.scope, 'private');

  // 数字 QQ 号与字符串白名单等价
  assert.equal(resolveMessageScope({ key: 'private:9009', userId: 9009, isGroup: false }, ['9009']).inScope, true);
  // 缺 userId 时按 private: key 里带的 id 判定，结果确定
  assert.equal(resolveMessageScope({ key: `private:${OWNER}`, isGroup: false }, ownerIds).inScope, true);
  assert.equal(resolveMessageScope({ key: `private:${STRANGER}`, isGroup: false }, ownerIds).inScope, false);
  // 完全没有身份的消息不会因为“没信息”被放行
  const anonymous = resolveMessageScope({ text: '无来源' }, ownerIds);
  assert.equal(anonymous.inScope, false);
  assert.equal(anonymous.reason, SCOPE_IGNORE_REASONS.nonOwnerPrivate);
});

test('out-of-scope events carry a stable identity and no message text', () => {
  const withId = groupMessage('群里的私密正文', 3, { eventId: 'onebot:g-42', receivedAt: '2026-10-29T05:00:00.000Z' });
  const event = createScopeIgnoreEvent(withId, resolveMessageScope(withId, [OWNER]));
  assert.deepEqual(event, {
    type: SCOPE_IGNORE_EVENT_TYPE,
    reason: SCOPE_IGNORE_REASONS.group,
    scope: 'group',
    key: `group:${GROUP}`,
    userId: OWNER,
    eventId: 'onebot:g-42',
    receiveSequence: 3,
    receivedAt: '2026-10-29T05:00:00.000Z',
  });
  // 记录里绝不带正文或昵称
  assert.doesNotMatch(JSON.stringify(event), /群里的私密正文|主人/);

  const stranger = strangerPrivate('路人的私密正文', 4);
  const strangerEvent = createScopeIgnoreEvent(stranger, resolveMessageScope(stranger, [OWNER]));
  assert.equal(strangerEvent.reason, SCOPE_IGNORE_REASONS.nonOwnerPrivate);
  assert.doesNotMatch(JSON.stringify(strangerEvent), /路人的私密正文/);
  // 没有适配层身份时按会话 key + 平台消息 id/时间派生定值身份
  assert.match(strangerEvent.eventId, /^scope:[a-f0-9]{32}$/);
  // 同一份输入重复派生结果相同；换会话或换平台消息 id 才变
  assert.equal(scopeEventId({ key: 'group:1', messageId: 'm-1' }, 'group:1'), scopeEventId({ key: 'group:1', messageId: 'm-1' }, 'group:1'));
  assert.notEqual(scopeEventId({ key: 'group:1', messageId: 'm-1' }, 'group:1'), scopeEventId({ key: 'group:2', messageId: 'm-1' }, 'group:2'));
  assert.notEqual(scopeEventId({ key: 'group:1', messageId: 'm-1' }, 'group:1'), scopeEventId({ key: 'group:1', messageId: 'm-2' }, 'group:1'));
});

// ── 入口闸门本身 ────────────────────────────────────────────────────

test('the entry guard accepts owner private messages and records every ignored event', () => {
  const journal = createTurnJournal({});
  const ignored = [];
  const guard = createScopeGuard({ ownerIds: [OWNER], journal, onIgnore: (event) => ignored.push(event) });

  assert.equal(guard.accept(ownerPrivate('今天有点累', 1)), true);
  assert.equal(journal.events.length, 0, '放行的消息不写越界记录');
  assert.deepEqual(ignored, []);

  assert.equal(guard.accept(groupMessage('芙兰在吗', 2)), false);
  assert.equal(guard.accept(strangerPrivate('我也在', 3)), false);
  assert.deepEqual(ignoreEvents(journal).map((event) => event.reason), [
    SCOPE_IGNORE_REASONS.group,
    SCOPE_IGNORE_REASONS.nonOwnerPrivate,
  ]);
  assert.deepEqual(ignored.map((event) => event.reason), [
    SCOPE_IGNORE_REASONS.group,
    SCOPE_IGNORE_REASONS.nonOwnerPrivate,
  ]);
  // journal 记录带序号与时间，且不含正文
  const [groupEvent] = ignoreEvents(journal);
  assert.equal(groupEvent.seq, 1);
  assert.equal(typeof groupEvent.at, 'string');
  assert.doesNotMatch(JSON.stringify(journal.events), /芙兰在吗|我也在/);
});

test('a failing journal or logging hook never lets an out-of-scope message through', () => {
  const guard = createScopeGuard({
    ownerIds: [OWNER],
    journal: { record() { throw new Error('journal write failed'); } },
    onIgnore() { throw new Error('console failed'); },
  });
  assert.equal(guard.accept(groupMessage('芙兰在吗')), false);
  assert.equal(guard.accept(strangerPrivate('我也在')), false);
  assert.equal(guard.accept(ownerPrivate('今天有点累')), true);
});

// ── d. 越界事件的零副作用 ────────────────────────────────────────────

test('group messages never reach Brain, memory, tasks or the send API', async (t) => {
  const { ctx, calls, journal } = createScopeHarness();
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (line) => warns.push(String(line));
  t.after(() => { console.warn = originalWarn; });

  // 群里由 owner 发、正文命中确定性短答、还带提醒句式：都不能进处理链
  const turn = await handleBatch(ctx, [
    groupMessage('你好芙兰', 1, { eventId: 'onebot:g-1' }),
    groupMessage('30秒后提醒我去洗衣服', 2, { eventId: 'onebot:g-2' }),
  ]);

  assert.equal(turn, null);
  assertNoSideEffects(calls);
  assert.deepEqual(ignoreEvents(journal).map((event) => [event.reason, event.eventId]), [
    [SCOPE_IGNORE_REASONS.group, 'onebot:g-1'],
    [SCOPE_IGNORE_REASONS.group, 'onebot:g-2'],
  ]);
  assert.ok(warns.some((line) => line.includes('[越界忽略]')), JSON.stringify(warns));
});

test('non-owner private messages never reach Brain, memory, tasks or the send API', async (t) => {
  const { ctx, calls, journal } = createScopeHarness();
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });

  const turn = await handleBatch(ctx, [
    // 确定性短答分支同样不看白名单，所以这里必须是“零发送”
    strangerPrivate('你是谁呀', 1),
    strangerPrivate('30秒后提醒我去洗衣服', 2),
    strangerPrivate('今天有点累', 3),
  ]);

  assert.equal(turn, null);
  assertNoSideEffects(calls);
  assert.equal(ignoreEvents(journal).length, 3);
  assert.deepEqual(
    [...new Set(ignoreEvents(journal).map((event) => event.reason))],
    [SCOPE_IGNORE_REASONS.nonOwnerPrivate],
  );
  assert.deepEqual(ignoreEvents(journal).map((event) => event.key), [
    `private:${STRANGER}`, `private:${STRANGER}`, `private:${STRANGER}`,
  ]);
});

test('a mixed batch keeps the owner turn and drops the out-of-scope events', async (t) => {
  const { ctx, calls, journal } = createScopeHarness();
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });

  // 用窗口形状的批次信封交给 handleBatch，确认扁平化后同样按条过滤
  const turn = await handleBatch(ctx, [{
    items: [
      ownerPrivate('今天有点累', 1, { eventId: 'onebot:owner-1' }),
      strangerPrivate('路人插话', 1, { eventId: 'onebot:stranger-1' }),
      groupMessage('群里聊天', 1, { eventId: 'onebot:group-1' }),
    ],
  }]);

  assert.equal(turn.decision, 'sent');
  assert.equal(calls.brain.length, 1, '只有 owner 那一段进模型');
  assert.equal(calls.brain[0].key, `private:${OWNER}`);
  assert.match(calls.brain[0].text, /今天有点累/);
  assert.doesNotMatch(calls.brain[0].text, /路人插话|群里聊天/);
  assert.deepEqual(calls.sends.map((send) => send.key), [`private:${OWNER}`]);
  assert.equal(calls.memoryTurns.length, 1);
  assert.equal(calls.memoryTurns[0].userId, OWNER);
  assert.deepEqual(ignoreEvents(journal).map((event) => event.reason), [
    SCOPE_IGNORE_REASONS.nonOwnerPrivate,
    SCOPE_IGNORE_REASONS.group,
  ]);
});

test('ignored events leave people.json untouched and create no turn or task records', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Memory({ dir });
  store.remember(OWNER, { name: '主人', fact: '在准备面试' });
  const peopleFile = path.join(dir, 'people.json');
  const turnsFile = path.join(dir, 'turns.jsonl');
  const before = fs.readFileSync(peopleFile, 'utf8');
  assert.equal(fs.existsSync(turnsFile), false);

  const { ctx, calls } = createScopeHarness();
  // 用真实 Memory 记账，只通过包装对象调用，越界事件不应该触发任何一次写入
  ctx.memory = {
    recentHistory: (...args) => store.recentHistory(...args),
    recentTurns: (...args) => store.recentTurns(...args),
    logTurn: (...args) => { calls.memoryTurns.push(args[0]); return store.logTurn(...args); },
    touch: (...args) => { calls.touches.push(args[0]); return store.touch(...args); },
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });

  const turn = await handleBatch(ctx, [
    groupMessage('群里的私密正文', 1),
    strangerPrivate('路人的私密正文', 2),
  ]);

  assert.equal(turn, null);
  assert.equal(fs.readFileSync(peopleFile, 'utf8'), before, 'people.json 必须逐字节不变');
  assert.equal(fs.existsSync(turnsFile), false, 'turns.jsonl 不得被创建');
  assert.deepEqual(calls.memoryTurns, []);
  assert.deepEqual(calls.touches, []);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['people.json'], '越界事件不得新增任何文件（人物账、对话流、任务文件）');
});

// ── e. owner 私聊路径不变 ───────────────────────────────────────────

test('owner private messages keep batching, direct replies, memory options and delivery receipts', async () => {
  const { ctx, calls, journal } = createScopeHarness();

  const turn = await handleBatch(ctx, [
    ownerPrivate('第一句', 1),
    ownerPrivate('第二句', 2),
    ownerPrivate('第三句', 3),
  ]);

  assert.equal(turn.decision, 'sent');
  assert.equal(calls.brain.length, 1, '同一批只调用一次模型');
  const options = calls.brain[0];
  for (const sentence of ['第一句', '第二句', '第三句']) {
    assert.match(options.text, new RegExp(sentence));
  }
  // 记忆检索与模型边界参数保持原样（记录由宿主写、过滤函数仍在）
  assert.equal(options.record, false);
  assert.equal(options.includeMemoryInteractions, false);
  assert.equal(typeof options.filterMemoryEntry, 'function');
  assert.equal(typeof options.filterMemoryTopic, 'function');
  assert.equal(options.tools[0].function.name, 'schedule_create');
  assert.equal(typeof options.executeTool, 'function');
  // 投递回执仍然逐段记录
  assert.deepEqual(calls.sends.map((send) => send.text), ['收到。']);
  const delivery = journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.status, 'sent');
  assert.equal(delivery.parts[0].messageId, '7');
  // 对照：同一条消息在群里/非 owner 手上是 0 次调用
  assert.deepEqual(ignoreEvents(journal), []);
});

test('owner reminders still schedule tasks and keep the deterministic reminder path', async (t) => {
  const { ctx, calls, journal } = createScopeHarness({
    reply: async () => ({ text: '好，30 秒后提醒你。', actions: [] }),
  });
  assert.equal(ignoreEvents(journal).length, 0);

  const turn = await handleBatch(ctx, [ownerPrivate('30秒后提醒我去洗衣服', 1)]);

  assert.equal(turn.decision, 'sent');
  assert.equal(calls.schedules.length, 1, 'owner 的明确提醒照旧建任务');
  assert.equal(calls.schedules[0].input.intent, 'reminder');
  assert.equal(calls.schedules[0].input.proactive, false);
  assert.equal(calls.schedules[0].input.isGroup, false);
  assert.equal(calls.schedules[0].input.key, `private:${OWNER}`);
  assert.equal(calls.schedules[0].delayMs, 30_000);

  // 对照：同样的提醒句子在群里不建任务
  const group = createScopeHarness();
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });
  await handleBatch(group.ctx, [groupMessage('30秒后提醒我去洗衣服', 1)]);
  assert.deepEqual(group.calls.schedules, []);
});

test('owner memory actions still land while a group event in the same batch is dropped', async (t) => {
  const { ctx, calls, journal } = createScopeHarness({
    reply: async () => ({ text: '好，我记住啦。', actions: [{ type: 'remember', kind: 'fact', text: '在准备面试' }] }),
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });

  await handleBatch(ctx, [ownerPrivate('我在准备面试', 1), groupMessage('群里也在聊面试', 1)]);

  assert.deepEqual(calls.remembers, [{ id: OWNER, payload: { fact: '在准备面试', name: '主人' } }]);
  assert.equal(calls.memoryTurns.length, 1);
  assert.equal(ignoreEvents(journal).length, 1);
});

// ── f. 重复投递与异常 eventId 不能绕过边界 ───────────────────────────

test('duplicate deliveries and odd event ids cannot bypass the boundary', async (t) => {
  const journal = createTurnJournal({});
  const guard = createScopeGuard({ ownerIds: [OWNER], journal });

  // 同一条群消息重复投递两次：都挡下，且两条记录身份相同（可去重）
  const group = groupMessage('芙兰在吗', 1, { eventId: 'onebot:dup-group' });
  assert.equal(guard.accept({ ...group }), false);
  assert.equal(guard.accept({ ...group }), false);
  assert.deepEqual(ignoreEvents(journal).map((event) => event.eventId), ['onebot:dup-group', 'onebot:dup-group']);

  // 非 owner 私聊伪造 owner 的事件身份：身份相同也不能放行
  const accepted = ownerPrivate('今天有点累', 1, { eventId: 'onebot:accepted-1' });
  assert.equal(guard.accept(accepted), true, 'owner 自己的事件照旧放行');
  const forged = strangerPrivate('我也在', 1, { eventId: 'onebot:accepted-1' });
  const forgedDecision = resolveMessageScope(forged, [OWNER]);
  assert.equal(forgedDecision.inScope, false);
  assert.equal(forgedDecision.eventId, 'onebot:accepted-1', '身份沿用平台的，但判定不看身份');
  assert.equal(guard.accept(forged), false);

  // 异常 eventId：数字、对象、空白、原型链名字、缺失，都仍然越界且有非空字符串身份
  const oddIds = [123, {}, [], '', '   ', '__proto__', 'constructor', undefined, null];
  for (const eventId of oddIds) {
    const msg = strangerPrivate('我也在', 1, { eventId });
    const decision = resolveMessageScope(msg, [OWNER]);
    assert.equal(decision.inScope, false, '异常 eventId 不得放行：' + String(eventId));
    assert.equal(typeof decision.eventId, 'string');
    assert.ok(decision.eventId.length > 0, '越界事件必须有稳定身份：' + String(eventId));
    const oddGroup = groupMessage('芙兰在吗', 1, { eventId });
    assert.equal(resolveMessageScope(oddGroup, [OWNER]).inScope, false, '群聊不受 eventId 影响');
  }

  // owner 自己的重复投递：身份重复也不影响放行（判定与身份无关）
  assert.equal(resolveMessageScope({ ...accepted }, [OWNER]).inScope, true);
});

test('the batch filter never removes internal reminders and keeps them for the owner turn', () => {
  const reminder = {
    key: `private:${OWNER}`,
    kind: 'scheduled',
    intent: 'reminder',
    userId: OWNER,
    name: '主人',
    text: '提醒你去洗衣服',
    topic: '洗衣服',
  };
  const { kept, ignored } = partitionOutOfScope([
    { items: [ownerPrivate('今天有点累', 1), reminder, groupMessage('群里聊天', 1), strangerPrivate('路人插话', 1)] },
  ], [OWNER]);

  assert.deepEqual(kept.map((item) => item.kind || 'user'), ['user', 'scheduled'], '内部提醒不是入口事件，原样保留');
  assert.deepEqual(ignored.map((event) => event.reason), [SCOPE_IGNORE_REASONS.group, SCOPE_IGNORE_REASONS.nonOwnerPrivate]);
});

test('without an explicit scope the existing callers keep the legacy behaviour', async () => {
  // 兼容性护栏：ctx.scope 是运行时（main）显式打开的边界；其它宿主不传时行为不变。
  const { ctx, calls } = createScopeHarness();
  delete ctx.scope;

  const turn = await handleBatch(ctx, [groupMessage('今天群里有点热闹', 1)]);

  assert.equal(turn.decision, 'sent');
  assert.equal(calls.brain.length, 1, '不传 scope 的调用保持旧语义（运行时总是传）');
});

// ── 运行时接线（与 main() 同一套回路，零网络） ───────────────────────

test('wiring the guard into the entry callback leaves the owner loop and blocks groups', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-scope-wiring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = createTurnJournal({});
  const guard = createScopeGuard({ ownerIds: [OWNER], journal });
  const handled = [];
  const loop = new AgentLoop({
    scheduledFile: path.join(dir, 'scheduled-wiring.json'),
    onTurn: async (batch) => { handled.push(batch); },
  });
  t.after(() => loop.close());

  // 模拟 main()：先过闸门，放行的才排队
  const onMessage = (msg) => {
    if (!guard.accept(msg)) return;
    loop.followup({ items: [msg] }, { eventId: msg.eventId });
  };

  onMessage(groupMessage('芙兰在吗', 1, { eventId: 'onebot:group-wire' }));
  onMessage(strangerPrivate('我也在', 2, { eventId: 'onebot:stranger-wire' }));
  onMessage(ownerPrivate('今天有点累', 3, { eventId: 'onebot:owner-wire' }));
  await loop.whenIdle();

  assert.equal(handled.length, 1, '只有 owner 私聊进入 loop');
  assert.deepEqual(handled[0].map((entry) => entry.items[0].text), ['今天有点累']);
  assert.deepEqual(ignoreEvents(journal).map((event) => event.eventId), ['onebot:group-wire', 'onebot:stranger-wire']);
});
