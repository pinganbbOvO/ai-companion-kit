import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { createReminderAdmin } from '../task-admin-tools.js';
import { handleBatch, createTurnJournal, createSessionAgentLoop } from '../qq.js';

// QQ 提醒管理接线：真实 handleBatch + 真实 AgentLoop（临时持久化），模型/发送全部用桩。
// 验证的是「模型调工具 → 宿主真的动到任务生命周期 → 回给模型的工具结果是真的」。

const KEY = 'private:admin-user';
const USER = 'admin-user';

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-task-admin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const loop = new AgentLoop({ key: KEY, scheduledFile, onTurn: async () => {} });
  t.after(() => loop.close());
  return { dir, scheduledFile, loop };
}

/**
 * 假模型：按脚本依次调用工具，把每次的工具结果记下来，然后给一句回复。
 * 脚本为空时直接按文本回复（用于普通对话/回归场景）。
 */
function createBrain({ calls = [], text = '好的。', throwOn, actions = [], duringReply } = {}) {
  const toolResults = [];
  const requests = [];
  return {
    toolResults,
    requests,
    remember() {},
    async reply(options) {
      requests.push(options);
      if (throwOn) throw throwOn;
      // 模拟「模型还在生成时用户又发了新消息」：这一步会把会话最新序号推到前面。
      if (typeof duringReply === 'function') await duringReply(options);
      for (const call of calls) {
        const result = await options.executeTool(call.name, call.args);
        toolResults.push({ name: call.name, args: call.args, result });
        if (call.after) await call.after(result);
      }
      return { text, actions, toolResults: toolResults.map((entry) => ({ name: entry.name, result: entry.result })) };
    },
  };
}

function createHarness({ brain, loop, latestSequence, alignment } = {}) {
  const deliveries = [];
  const memoryTurns = [];
  const histories = new Map();
  const journal = createTurnJournal({});
  const ctx = {
    bot: {
      async setTyping() {},
      async send(key, text) {
        deliveries.push({ key, text });
        return { ok: true, data: { data: { message_id: 21 } } };
      },
    },
    brain,
    human: new Humanizer({ enabled: false }),
    memory: {
      recentHistory: () => [],
      recentTurns: () => [],
      logTurn: (turn) => memoryTurns.push({ ...turn }),
      touch() {},
    },
    waker: { wake() {} },
    histories,
    loop,
    journal,
    followupConfig: { enabled: true, maxPerDay: 10 },
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
    ...(alignment ? { alignment } : {}),
  };
  if (latestSequence !== undefined) ctx.userMessageSequences.set(KEY, latestSequence);
  return { ctx, deliveries, memoryTurns, histories, journal };
}

const message = (text, sequence, overrides = {}) => ({
  key: KEY, userId: USER, name: '朋友', isGroup: false, text, receiveSequence: sequence, ...overrides,
});

const createCall = (extra = {}) => ({
  name: 'schedule_create',
  args: { after_seconds: 600, intent: 'reminder', title: '交作业', prompt: '提醒去交作业', ...extra },
});

// ── 工具表与创建 ────────────────────────────────────────────────

test('QQ 路径暴露三个工具：创建在最前，列表与取消紧随其后', async (t) => {
  const { loop } = workspace(t);
  const brain = createBrain();
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('我今天走了很多路', 1)]);

  const tools = brain.requests[0].tools;
  assert.deepEqual(tools.map((tool) => tool.function.name), ['schedule_create', 'schedule_list', 'schedule_cancel']);
  assert.equal(typeof brain.requests[0].executeTool, 'function');
  // 提示词要求「先看真实工具结果再说」，并且点名两个管理工具。
  const platform = brain.requests[0].platform;
  assert.match(platform, /schedule_list/);
  assert.match(platform, /schedule_cancel/);
  assert.match(platform, /unknown、delivery_pending 一律说「还没确认」/);
  assert.match(platform, /不要猜、不要取消全部、不要默认挑最近的一条/);
  // 既有的人格/记忆控制行说明仍在。
  assert.match(platform, /宠物名、昵称、人名本身不是敏感意图/);
  assert.match(platform, /\[\[silent\]\]/);
});

test('schedule_create 返回持久化的 taskId / dueAt / status，模型据此才能说记下了', async (t) => {
  const { loop } = workspace(t);
  const brain = createBrain({ calls: [createCall()], text: '记下了，十分钟后提醒你交作业。' });
  const harness = createHarness({ brain, loop });

  await handleBatch(harness.ctx, [message('十分钟后提醒我交作业', 1)]);

  const [{ result }] = brain.toolResults;
  assert.equal(result.ok, true);
  assert.equal(typeof result.taskId, 'string');
  assert.ok(result.taskId.length > 0);
  assert.equal(typeof result.dueAt, 'number');
  assert.ok(result.dueAt > Date.now());
  assert.equal(result.status, 'queued');
  assert.equal(result.intent, 'reminder');
  assert.equal(result.due_in_ms, 600_000);
  // 真的进了任务生命周期，而不是只回一句话。
  assert.equal(loop.taskRecord(result.taskId).status, 'queued');
  assert.deepEqual(harness.deliveries.map((item) => item.text), ['记下了，十分钟后提醒你交作业。']);
  // journal 里有一条不含原文的管理记录。
  const admin = harness.journal.events.find((event) => event.type === 'task-admin' && event.action === 'create');
  assert.equal(admin.ok, true);
  assert.equal(admin.taskId, result.taskId);
  assert.equal(JSON.stringify(admin).includes('交作业'), false, 'journal 不带提醒正文');
});

test('一次创建失败不会谎称成功：队列满时返回 ok:false', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-task-admin-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const loop = new AgentLoop({
    key: KEY, scheduledFile: path.join(dir, 'scheduled.json'), maxScheduled: 1, onTurn: async () => {},
  });
  t.after(() => loop.close());
  assert.equal(loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: 'x', topic: 'x' }, 600_000).ok, true);

  const brain = createBrain({ calls: [createCall()], text: '没排上。' });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('再提醒我一个', 1)]);

  const [{ result }] = brain.toolResults;
  assert.equal(result.ok, false);
  assert.match(result.error, /队列已满/);
});

// ── 列表 / 结果查询 ────────────────────────────────────────────

test('用户可以问「我有哪些提醒」：模型拿到真实列表再回答', async (t) => {
  const { loop } = workspace(t);
  const created = loop.scheduleTask({
    kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒交作业', topic: '交作业',
  }, 900_000);
  assert.equal(created.ok, true);

  const brain = createBrain({
    calls: [{ name: 'schedule_list', args: {} }],
    text: '你有一个待办提醒：交作业。',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('我有哪些提醒', 1)]);

  const [{ result }] = brain.toolResults;
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.equal(result.reminders[0].taskId, created.taskId);
  assert.equal(result.reminders[0].title, '交作业');
  assert.equal(result.reminders[0].outcome, 'pending');
  assert.equal(harness.deliveries.at(-1).text, '你有一个待办提醒：交作业。');
});

test('「那个提醒怎么样了」按真实状态回答：未确认绝不等于已发送', async (t) => {
  const { loop } = workspace(t);
  const task = loop.scheduleTask({
    kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒喝水', topic: '喝水',
  }, 900_000);
  assert.equal(loop.recordTaskOutcome(task.taskId, { status: 'unknown' }).ok, true);

  const brain = createBrain({
    calls: [{ name: 'schedule_list', args: { task_id: task.taskId } }],
    text: '那条还没确认发出去。',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('那条提醒发了吗', 1)]);

  const [{ result }] = brain.toolResults;
  assert.equal(result.count, 1);
  assert.equal(result.reminders[0].status, 'unknown');
  assert.equal(result.reminders[0].outcome, 'unconfirmed');
  assert.equal(result.reminders[0].acknowledged, false);
});

test('跨会话隔离：别的私聊里的提醒在本次会话里看不见', async (t) => {
  const { loop } = workspace(t);
  loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: 'private:other', userId: 'other', text: '别人的事', topic: '别人的事' }, 900_000);
  loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '我的事', topic: '我的事' }, 900_000);

  const brain = createBrain({ calls: [{ name: 'schedule_list', args: {} }] });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('我有哪些提醒', 1)]);

  const [{ result }] = brain.toolResults;
  assert.equal(result.count, 1);
  assert.equal(result.reminders[0].title, '我的事');
  assert.equal(JSON.stringify(result).includes('别人的事'), false);
  assert.equal(JSON.stringify(result).includes('private:other'), false);
});

// ── 取消 ────────────────────────────────────────────────────────

test('用户说清是哪一条时，取消立即生效并落盘', async (t) => {
  const { loop, scheduledFile } = workspace(t);
  const task = loop.scheduleTask({
    kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒交作业', topic: '交作业',
  }, 900_000);

  const brain = createBrain({
    calls: [
      { name: 'schedule_list', args: {} },
      { name: 'schedule_cancel', args: { task_id: task.taskId } },
    ],
    text: '已经取消了。',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('把交作业那个提醒取消掉', 1)]);

  const canceled = brain.toolResults.at(-1).result;
  assert.equal(canceled.ok, true);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.persisted, true);
  assert.equal(loop.taskRecord(task.taskId).status, 'canceled');
  assert.deepEqual(AgentLoop.readScheduledFile(scheduledFile), [], '取消后不再留在活动任务文件里');
  assert.equal(harness.deliveries.at(-1).text, '已经取消了。');
});

test('重复取消同一条：幂等返回，不重复触发副作用', async (t) => {
  const { loop } = workspace(t);
  const task = loop.scheduleTask({
    kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒交作业', topic: '交作业',
  }, 900_000);

  const brain = createBrain({
    calls: [
      { name: 'schedule_cancel', args: { task_id: task.taskId } },
      { name: 'schedule_cancel', args: { task_id: task.taskId } },
    ],
    text: '那条已经取消过了。',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('取消交作业提醒', 1)]);

  const [first, second] = brain.toolResults.map((entry) => entry.result);
  assert.equal(first.ok, true);
  assert.equal(first.alreadyCanceled, false);
  assert.equal(second.ok, true);
  assert.equal(second.alreadyCanceled, true);
  assert.equal(loop.taskRecord(task.taskId).status, 'canceled');
});

test('没给 task_id 的取消会被拒绝：不猜、不批量、不默认最近一条', async (t) => {
  const { loop } = workspace(t);
  const first = loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: 'a', topic: '甲' }, 900_000);
  const second = loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: 'b', topic: '乙' }, 1_800_000);

  const brain = createBrain({
    calls: [{ name: 'schedule_cancel', args: {} }, { name: 'schedule_list', args: {} }],
    text: '你指的是哪一个？甲还是乙？',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('把提醒取消掉', 1)]);

  const [canceled, listed] = brain.toolResults.map((entry) => entry.result);
  assert.equal(canceled.ok, false);
  assert.equal(canceled.error, 'task-id-required');
  assert.equal(listed.count, 2, '拒绝后仍能列出候选，便于问一句确认');
  assert.equal(loop.taskRecord(first.taskId).status, 'queued');
  assert.equal(loop.taskRecord(second.taskId).status, 'queued');
});

test('已发出的提醒不能被取消，如实返回当前状态', async (t) => {
  const { loop } = workspace(t);
  const task = loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '已发', topic: '已发' }, 900_000);
  assert.equal(loop.recordTaskOutcome(task.taskId, { status: 'sent' }).ok, true);

  const brain = createBrain({ calls: [{ name: 'schedule_cancel', args: { task_id: task.taskId } }], text: '那条已经发出去了。' });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('把已发那个取消', 1)]);

  const [{ result }] = brain.toolResults;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'not-cancelable');
  assert.equal(result.status, 'sent');
  assert.equal(loop.taskRecord(task.taskId).status, 'sent', '状态不被改写');
});

// ── 门槛：群聊 / 提醒轮次 / 过期轮次 ───────────────────────────

test('群聊里提醒管理不可用，也不会产生任何变更', async (t) => {
  const { loop } = workspace(t);
  const brain = createBrain({
    calls: [{ name: 'schedule_list', args: {} }, { name: 'schedule_cancel', args: { task_id: 'whatever' } }],
    text: '（群里不说这些）',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('提醒我一下', 1, { key: 'group:123', isGroup: true, userId: 'stranger' })]);

  for (const entry of brain.toolResults) {
    assert.equal(entry.result.ok, false);
    assert.match(entry.result.error, /群聊/);
  }
});

test('提醒自己的轮次（scheduled）里不能翻台账也不能取消', async (t) => {
  const { loop } = workspace(t);
  const task = loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒', topic: '提醒' }, 900_000);
  const brain = createBrain({
    calls: [{ name: 'schedule_list', args: {} }, { name: 'schedule_cancel', args: { task_id: task.taskId } }],
    text: '（内部提醒轮次）',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [{
    key: KEY, userId: USER, name: '朋友', isGroup: false, kind: 'scheduled', intent: 'reminder',
    text: '提醒去交作业', sourceText: '提醒我去交作业', receiveSequence: 5,
  }]);

  assert.equal(brain.toolResults.length, 2, '提醒轮次确实走到了模型，工具才被调用');
  for (const entry of brain.toolResults) {
    assert.equal(entry.result.ok, false);
    assert.match(entry.result.error, /提醒轮次/);
  }
  assert.equal(loop.taskRecord(task.taskId).status, 'queued');
});

test('模型生成期间来了更新的消息：取消被拒绝，提醒保持原状；列表仍可读', async (t) => {
  const { loop } = workspace(t);
  const task = loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒', topic: '交作业' }, 900_000);

  const brain = createBrain({
    calls: [{ name: 'schedule_cancel', args: { task_id: task.taskId } }, { name: 'schedule_list', args: {} }],
    text: '你说的是另一个？我刚那条已经过期了。',
  });
  // 批次序号 1，但会话最新序号已经是 2：这一轮被顶掉了。
  const harness = createHarness({ brain, loop, latestSequence: 2 });
  await handleBatch(harness.ctx, [message('取消交作业提醒', 1)]);

  const [canceled, listed] = brain.toolResults.map((entry) => entry.result);
  assert.equal(canceled.ok, false);
  assert.match(canceled.error, /过期/);
  assert.equal(loop.taskRecord(task.taskId).status, 'queued', '过期轮次不能产生副作用');
  assert.equal(listed.ok, true, '只读列表不受过期限制');

  const staleNote = harness.journal.events.find((event) => event.type === 'task-admin' && event.action === 'cancel');
  assert.equal(staleNote.ok, false);
  assert.equal(staleNote.reason, 'superseded');
});

test('每轮只创建一次的限制不影响读取列表', async (t) => {
  const { loop } = workspace(t);
  const brain = createBrain({
    calls: [
      createCall({ title: '一' }),
      createCall({ title: '二' }),
      { name: 'schedule_list', args: {} },
    ],
    text: '好。',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('提醒我两件事', 1)]);

  const [first, second, listed] = brain.toolResults.map((entry) => entry.result);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.match(second.error, /最多安排一个任务/);
  assert.equal(listed.ok, true, '读取不是创建，不受限制');
  assert.equal(listed.count, 1);
});

// ── 过期轮次：所有排程入口都必须一致拒绝 ────────────────────────
// 这批用例针对同一个不变量："过期的用户轮次不能创建提醒"。
// 关键在于工具被拒绝之后，还要确认它**没有**从旧动作或确定性兜底路径漏出去。

/** 会话最新序号在模型生成期间被推高：模拟用户又发了新消息。 */
const advanceDuringReply = (ctx, to) => async () => { ctx.userMessageSequences.set(KEY, to); };

const activeReminders = (loop) => loop.scheduledTasks().filter((task) => task.input?.kind === 'scheduled');

test('过期轮次：schedule_create 被拒后，确定性兜底也不能把旧提醒建出来', async (t) => {
  const { loop, scheduledFile } = workspace(t);
  const harness = createHarness({ brain: null, loop });
  const brain = createBrain({
    // 真实可解析的提醒文本：如果兜底路径没被拦住，这里会被 parseRelativeReminder 接住。
    text: '好，30 秒后提醒你喝水。',
    calls: [{ name: 'schedule_create', args: { after_seconds: 30, intent: 'reminder', title: '喝水', prompt: '提醒喝水' } }],
    duringReply: advanceDuringReply(harness.ctx, 2),
  });
  harness.ctx.brain = brain;

  await handleBatch(harness.ctx, [message('30秒后提醒我喝水', 1)]);

  const [{ result }] = brain.toolResults;
  assert.equal(result.ok, false, '过期轮次的创建必须被拒绝');
  assert.match(result.error, /过期/);
  assert.deepEqual(activeReminders(loop), [], '工具被拒后不能从兜底路径漏出一条提醒');
  assert.deepEqual(AgentLoop.readScheduledFile(scheduledFile), [], '磁盘上也不能留下这条提醒');

  const notes = harness.journal.events.filter((event) => event.type === 'task-admin' && event.action === 'create');
  assert.ok(notes.some((note) => note.ok === false && note.reason === 'superseded'), '留下可追溯的跳过原因');
});

test('过期轮次：旧版 [[schedule:…]] 动作同样不能创建提醒', async (t) => {
  const { loop, scheduledFile } = workspace(t);
  const harness = createHarness({ brain: null, loop });
  const brain = createBrain({
    text: '好。',
    duringReply: advanceDuringReply(harness.ctx, 2),
    actions: [{ type: 'schedule', intent: 'reminder', text: '提醒喝水', delayMs: 30_000 }],
  });
  harness.ctx.brain = brain;

  await handleBatch(harness.ctx, [message('30秒后提醒我喝水', 1)]);

  assert.deepEqual(activeReminders(loop), [], '旧动作分支也必须拦下');
  assert.deepEqual(AgentLoop.readScheduledFile(scheduledFile), []);
  assert.ok(harness.journal.events.some((event) => event.type === 'task-admin'
    && event.action === 'schedule' && event.reason === 'superseded'));
});

test('过期轮次：三种入口同时出现也不会漏出一条提醒', async (t) => {
  const { loop, scheduledFile } = workspace(t);
  const harness = createHarness({ brain: null, loop });
  const brain = createBrain({
    text: '好的，30 秒后提醒你喝水。',
    calls: [{ name: 'schedule_create', args: { after_seconds: 30, intent: 'reminder', title: '喝水', prompt: '提醒喝水' } }],
    duringReply: advanceDuringReply(harness.ctx, 5),
    actions: [{ type: 'schedule', intent: 'reminder', text: '提醒喝水', delayMs: 30_000 }],
  });
  harness.ctx.brain = brain;

  await handleBatch(harness.ctx, [message('30秒后提醒我喝水', 1)]);

  assert.equal(brain.toolResults[0].result.ok, false);
  assert.deepEqual(activeReminders(loop), []);
  assert.deepEqual(AgentLoop.readScheduledFile(scheduledFile), []);
});

test('当前轮没有过期时，确定性提醒照常生效（保住 happy path）', async (t) => {
  const { loop, scheduledFile } = workspace(t);
  const brain = createBrain({ text: '好，30 秒后提醒你喝水。' });
  const harness = createHarness({ brain, loop });

  await handleBatch(harness.ctx, [message('30秒后提醒我喝水', 1)]);

  const stored = AgentLoop.readScheduledFile(scheduledFile);
  assert.equal(stored.length, 1, '当前轮的提醒必须照常落地');
  assert.equal(stored[0].input.intent, 'reminder');
  assert.equal(activeReminders(loop).length, 1);
  assert.equal(harness.deliveries.at(-1).text, '好，30 秒后提醒你喝水。');
});

test('未过期时 schedule_create 正常成功，说明拦截只看过期与否', async (t) => {
  const { loop, scheduledFile } = workspace(t);
  const brain = createBrain({ calls: [createCall()], text: '记下了。' });
  const harness = createHarness({ brain, loop, latestSequence: 1 });

  await handleBatch(harness.ctx, [message('十分钟后提醒我交作业', 1)]);

  assert.equal(brain.toolResults[0].result.ok, true);
  assert.equal(AgentLoop.readScheduledFile(scheduledFile).length, 1);
  assert.equal(activeReminders(loop).length, 1);
});

// ── 回归：对齐与投递行为不变 ────────────────────────────────────

test('提醒管理不破坏既有对齐：过期轮次仍然保持沉默，不发出回复', async (t) => {
  const { loop } = workspace(t);
  const brain = createBrain({ calls: [{ name: 'schedule_list', args: {} }], text: '你有两个提醒。' });
  const harness = createHarness({ brain, loop, latestSequence: 3 });
  const turn = await handleBatch(harness.ctx, [message('我有哪些提醒', 1)]);

  assert.equal(turn.decision, 'silent');
  assert.equal(harness.deliveries.length, 0);
  const alignment = harness.journal.events.find((event) => event.type === 'alignment');
  assert.ok(alignment.reasons.includes('superseded-anchor'));
});

test('普通对话既不触发管理工具，也不额外写 journal 记录', async (t) => {
  const { loop } = workspace(t);
  const brain = createBrain({ text: '嗯，我在听。' });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('今天有点累', 1)]);

  assert.equal(brain.toolResults.length, 0);
  assert.equal(harness.journal.events.some((event) => event.type === 'task-admin'), false);
  assert.deepEqual(harness.journal.events.map((event) => event.type), ['input', 'decision', 'generated', 'delivery']);
});

// ── 入口接线回归：会话 loop 必须带可信 key，否则新建提醒查不到也取消不了 ──────────
// 背景：生产 qq.js 的 loopFor 曾经漏传 key → AgentLoop 的 record.key 落成空串，
// 而提醒管理适配器用 record.key === 会话 key 严格判作用域，于是「新建的提醒」
// 在 schedule_list 里查不到、schedule_cancel 也命中不了。这里用与生产同一个
// 构造入口 createSessionAgentLoop 建 loop（不手填 key 字段），锁定该接线。

const scheduledFileFor = (dir, key) => path.join(
  dir,
  `scheduled-${createHash('sha256').update(key).digest('hex').slice(0, 20)}.json`,
);

test('生产构造入口 createSessionAgentLoop 会带上会话 key（否则作用域失配）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-loop-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const loop = createSessionAgentLoop({ key: KEY, dataDir: dir, onTurn: async () => {} });
  t.after(() => loop.close());

  // 修复的核心不变量：loop 自身带 key，且私聊开收拢、文件名按 key 哈希。
  assert.equal(loop.key, KEY, 'loop 必须带会话 key，不能是空串');
  assert.equal(loop.coalesceTurns, true);
  assert.equal(path.basename(loop.scheduledFile), path.basename(scheduledFileFor(dir, KEY)));

  const created = loop.scheduleTask({
    kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒交作业', topic: '交作业',
  }, 900_000);
  assert.equal(created.ok, true);
  // 决定性断言：任务记录的 key 必须是真实会话 key（修复前这里是空串）。
  assert.equal(loop.taskRecord(created.taskId).key, KEY);
});

test('入口构造的 loop：新建提醒能被 schedule_list 查到并按 taskId 取消（端到端）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-loop-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const loop = createSessionAgentLoop({ key: KEY, dataDir: dir, onTurn: async () => {} });
  t.after(() => loop.close());

  const created = loop.scheduleTask({
    kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '提醒交作业', topic: '交作业',
  }, 900_000);
  assert.equal(created.ok, true);

  const brain = createBrain({
    calls: [
      { name: 'schedule_list', args: {} },
      { name: 'schedule_cancel', args: { task_id: created.taskId } },
    ],
    text: '帮你查到了，也取消了。',
  });
  const harness = createHarness({ brain, loop });
  await handleBatch(harness.ctx, [message('我有哪些提醒，把交作业那个取消', 1)]);

  const [listed, canceled] = brain.toolResults.map((entry) => entry.result);
  assert.equal(listed.ok, true);
  // 修复前 record.key 是空串 → 作用域失配，这里会是 0。
  assert.equal(listed.count, 1, '新建的提醒必须能在本会话查到');
  assert.equal(listed.reminders[0].taskId, created.taskId);
  assert.equal(canceled.ok, true);
  assert.equal(canceled.persisted, true);
  assert.equal(loop.taskRecord(created.taskId).status, 'canceled');
});

test('createSessionAgentLoop 缺 key / 缺 onTurn 时 fail-closed，不静默造出空 key loop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-loop-guard-'));
  try {
    assert.throws(() => createSessionAgentLoop({ dataDir: dir, onTurn: async () => {} }), /key/);
    assert.throws(() => createSessionAgentLoop({ key: '   ', dataDir: dir, onTurn: async () => {} }), /key/);
    assert.throws(() => createSessionAgentLoop({ key: KEY, dataDir: dir }), /onTurn/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 历史兼容边界：旧的空 key 台账不迁移、不放宽隔离，但恢复仍会挂载（可触发）──
test('历史空 key 台账：恢复仍挂载（会触发），但当前会话查不到、取消不到，且盘上不被迁移', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-legacy-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = scheduledFileFor(dir, KEY);
  // 模拟修复前落下的记录：record.key 是空串，但 input.key 是对的（旧 loop 没把 key 传进记录）。
  const legacy = {
    id: 'legacy-task-1',
    taskId: 'legacy-task-1',
    key: '',
    status: 'queued',
    input: { kind: 'scheduled', intent: 'reminder', key: KEY, userId: USER, text: '旧提醒', topic: '旧提醒' },
    target: 'next-turn',
    dueAt: Date.now() + 600_000,
    attempt: 0,
    firedAt: null,
    history: [],
  };
  fs.writeFileSync(file, JSON.stringify([legacy]), 'utf8');

  const loop = createSessionAgentLoop({ key: KEY, dataDir: dir, onTurn: async () => {} });
  t.after(() => loop.close());

  // 1) 恢复仍然认得这条活动任务（会挂定时器、可触发），没有被丢弃或被迁移。
  assert.equal(loop.taskRecord('legacy-task-1')?.key, '', '历史空 key 不被改写');
  assert.ok(loop.scheduledTasks().some((task) => task.taskId === 'legacy-task-1'), '恢复仍挂载待触发任务');
  // 2) 提醒管理严格按 record.key 判作用域：空 key 不属于当前会话，查不到也取消不到（不放宽隔离）。
  const admin = createReminderAdmin({ loop, scope: { key: KEY, userId: USER } });
  assert.equal(admin.list().count, 0, '历史空 key 记录不应出现在当前会话列表里');
  assert.equal(admin.cancel({ task_id: 'legacy-task-1' }).error, 'not-found');
  // 3) 磁盘上仍是空 key：不读取迁移、不静默改写。
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].key, '');
});
