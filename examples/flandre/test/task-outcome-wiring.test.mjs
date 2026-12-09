import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import {
  handleBatch, createTurnJournal,
  readTaskMeta, readTurnTasks, resolveTurnTask, taskStatusForDelivery, taskReceiptForDelivery,
  createTaskOutcomeRecorder, TASK_OUTCOME_ACTOR, TASK_PENDING_STATUS, SEND_FAILED_KIND,
  reconcileUnknownDelivery, reconcileTaskDelivery, RECONCILIATION_EVENT_TYPE,
} from '../qq.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 让真实 Humanizer 从平台返回值推导回执：测试不手搓 outcome。 */
const say = (parts, send) => new Humanizer({ enabled: false }).say(parts, { send });

/** 定时提醒条目：AgentLoop 到期时交给 onTurn 的 payload 形状。 */
function scheduledReminder(key = 'private:task-user', overrides = {}) {
  return {
    key,
    userId: key.split(':')[1],
    name: '朋友',
    isGroup: false,
    kind: 'scheduled',
    intent: 'reminder',
    proactive: false,
    text: '交作业',
    sourceText: '提醒我交作业',
    topic: '作业',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/** 普通私聊消息条目。 */
const privateMessage = (key, text, sequence) => ({
  key, userId: key.split(':')[1], name: '朋友', isGroup: false, text, receiveSequence: sequence,
});

/** AgentLoop 交给 onTurn 的结构化任务元数据（含提示文案里绝不能出现的字段）。 */
function taskMeta(taskId = 'task-1', overrides = {}) {
  return {
    taskId,
    key: 'private:task-user',
    target: 'next-turn',
    status: 'processing',
    dueAt: 1_700_000_000_000,
    firedAt: 1_700_000_000_500,
    lateByMs: 500,
    attempt: 1,
    ...overrides,
  };
}

/** 记账用的假 loop：记录每一次 recordTaskOutcome。 */
function createRecordingLoop({ failedBatches = false } = {}) {
  const calls = [];
  const loop = {
    calls,
    scheduledTasks: () => [],
    recordTaskOutcome(taskId, outcome) {
      calls.push({ taskId, ...outcome });
      return { ok: true, taskId, status: outcome.status, previous: 'processing', persisted: true };
    },
  };
  if (failedBatches) {
    loop.failedBatches = () => [];
    loop.replayFailed = () => 0;
  }
  return loop;
}

/** 一轮的假宿主：只保留 QQ 层真正会用到的那几个接口。 */
function createHarness({
  reply = async () => ({ text: '醒醒，该交作业了。', actions: [] }),
  human,
  sendResult = () => ({ ok: true, data: { data: { message_id: 'm-1' } } }),
  loop = {},
  task = null,
  tasks,
  followupConfig = { enabled: true, maxPerDay: 10 },
  journal = createTurnJournal({}),
} = {}) {
  const deliveries = [];
  const brainInputs = [];
  const memoryTurns = [];
  const wakeCalls = [];
  const histories = new Map();
  const ctx = {
    bot: {
      async setTyping() {},
      async send(key, text) {
        deliveries.push({ key, text });
        return sendResult(key, text);
      },
    },
    brain: {
      async reply(input) {
        brainInputs.push(input);
        return reply(input);
      },
      remember() {},
    },
    human: human || new Humanizer({ enabled: false }),
    memory: {
      recentHistory: () => [],
      recentTurns: () => [],
      logTurn: (turn) => memoryTurns.push({ ...turn }),
      touch() {},
    },
    waker: { wake: (key) => wakeCalls.push(key) },
    histories,
    loop,
    journal,
    followupConfig,
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
    ...(task ? { task } : {}),
    ...(tasks ? { tasks } : {}),
  };
  return { ctx, deliveries, brainInputs, memoryTurns, wakeCalls, histories, journal };
}

/** 包一层静音：这些用例会跑真实日志，验收输出只留测试结果。 */
async function quiet(run) {
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
}

test('task metadata is normalized as structured fields and never carries prompt text', () => {
  const meta = readTaskMeta({
    ...taskMeta('task-meta'),
    text: '提醒正文不应该进元数据',
    input: { text: '同样不应该' },
  });
  assert.deepEqual(meta, taskMeta('task-meta'));
  assert.equal(readTaskMeta({ status: 'processing' }), null);
  assert.equal(readTaskMeta(null), null);
  assert.equal(readTaskMeta({ taskId: '   ' }), null);

  assert.deepEqual(readTurnTasks({ task: taskMeta('a'), tasks: [taskMeta('a'), taskMeta('b')] }).map((task) => task.taskId), ['a', 'b']);
  assert.deepEqual(readTurnTasks({ events: [{ eventId: 'task:c', task: taskMeta('c') }] }).map((task) => task.taskId), ['c']);
});

test('a task is only adopted for the scheduled segment it belongs to', () => {
  const scheduled = { key: 'private:task-user', kind: 'scheduled', items: [scheduledReminder()] };
  const user = { key: 'private:task-user', kind: 'user', items: [privateMessage('private:task-user', '在吗', 1)] };

  assert.equal(resolveTurnTask({ segment: scheduled, task: taskMeta('one') }).taskId, 'one');
  assert.equal(resolveTurnTask({ segment: user, task: taskMeta('one') }), null, '普通用户段永远不认领任务');
  assert.equal(resolveTurnTask({ segment: scheduled }), null, '没有元数据时什么都不认领');
  assert.equal(
    resolveTurnTask({ segment: scheduled, task: taskMeta('one', { key: 'private:someone-else' }) }),
    null,
    '别的会话的任务元数据不借用',
  );
  // 同一批多个任务又没有逐条身份：不猜归属，留 delivery_pending。
  assert.equal(resolveTurnTask({ segment: scheduled, tasks: [taskMeta('one'), taskMeta('two')] }), null);
  // 带上逐条 taskId / task:<id> 事件身份时可以精确认领。
  assert.equal(resolveTurnTask({
    segment: { ...scheduled, items: [scheduledReminder('private:task-user', { eventId: 'task:two' })] },
    tasks: [taskMeta('one'), taskMeta('two')],
  }).taskId, 'two');
  assert.equal(resolveTurnTask({
    segment: { ...scheduled, items: [scheduledReminder('private:task-user', { taskId: 'one' })] },
    tasks: [taskMeta('one'), taskMeta('two')],
  }).taskId, 'one');
});

test('delivery receipts map to task status without ever inventing a success', async () => {
  const confirmed = await say('回复', async () => ({ ok: true, data: { data: { message_id: 'm-1' } } }));
  assert.equal(confirmed.outcome, 'sent');
  assert.equal(taskStatusForDelivery(confirmed), 'sent');

  const acceptedDelivery = await say('回复', async () => ({ ok: true }));
  assert.equal(acceptedDelivery.outcome, 'accepted');
  assert.equal(taskStatusForDelivery(acceptedDelivery), 'sent', 'accepted 属于平台受理');

  const partial = await say(['前半句', '后半句'], async (part) => (part === '前半句' ? { ok: true } : { ok: false, error: 'offline' }));
  assert.equal(partial.outcome, 'partial');
  assert.equal(taskStatusForDelivery(partial), 'partial');

  const failed = await say('回复', async () => ({ ok: false, error: 'offline' }));
  assert.equal(failed.outcome, 'failed');
  assert.equal(taskStatusForDelivery(failed), 'failed');

  const unknown = await say('回复', async () => { throw new Error('timeout'); });
  assert.equal(unknown.outcome, 'unknown');
  assert.equal(taskStatusForDelivery(unknown), 'unknown');

  const empty = await say('', async () => ({ ok: true }));
  assert.equal(empty.outcome, 'empty');
  assert.equal(taskStatusForDelivery(empty), null, '没有可判定的投递时不猜');
  assert.equal(taskStatusForDelivery(null), null);

  const acceptedReceipt = taskReceiptForDelivery(acceptedDelivery);
  assert.equal(acceptedReceipt.outcome, 'accepted');
  assert.equal(acceptedReceipt.confirmed, 0, '受理不等于确认送达，回执保留这个区分');
  assert.equal(acceptedReceipt.accepted, 1);

  const sentDelivery = await say('别把正文写进台账', async () => ({ ok: true, data: { data: { message_id: 'm-9' } } }));
  const receipt = taskReceiptForDelivery(sentDelivery);
  assert.equal(receipt.outcome, 'sent');
  assert.equal(receipt.confirmed, 1);
  assert.deepEqual(receipt.messageIds, ['m-9']);
  assert.ok(!JSON.stringify(receipt).includes('别把正文写进台账'), '回执里不带消息正文');
});

test('confirmed delivery records the task exactly once as sent and journals only structured fields', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({ loop, task: taskMeta('task-sent') });
  const text = '醒醒，该交作业了。';

  const turn = await quiet(() => handleBatch(harness.ctx, [scheduledReminder()]));

  assert.equal(turn.decision, 'sent');
  assert.deepEqual(turn.task, { taskId: 'task-sent', status: 'sent' });
  assert.deepEqual(harness.deliveries.map((delivery) => delivery.text), [text]);

  assert.equal(loop.calls.length, 1, '一轮只回填一次');
  const [call] = loop.calls;
  assert.equal(call.taskId, 'task-sent');
  assert.equal(call.status, 'sent');
  assert.equal(call.actor, TASK_OUTCOME_ACTOR);
  assert.equal(call.reason, 'delivery-sent');
  assert.equal(call.receipt.outcome, 'sent');
  assert.equal(call.receipt.confirmed, 1);
  assert.deepEqual(call.receipt.messageIds, ['m-1']);

  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.taskId, 'task-sent');
  assert.equal(delivery.taskStatus, 'sent');
  const outcomeEvent = harness.journal.events.find((event) => event.type === 'task-outcome');
  assert.equal(outcomeEvent.taskId, 'task-sent');
  assert.equal(outcomeEvent.status, 'sent');
  assert.equal(outcomeEvent.actor, TASK_OUTCOME_ACTOR);
  assert.equal(outcomeEvent.recorded, true);
  assert.equal(outcomeEvent.recordReason, null);
  assert.ok(!JSON.stringify(outcomeEvent).includes(text), 'task-outcome 事件不带消息正文');

  // 元数据只在结构化字段里：模型输入、情境说明都不出现 taskId / dueAt / firedAt。
  assert.equal(harness.brainInputs.length, 1);
  const prompt = `${harness.brainInputs[0].text}\n${harness.brainInputs[0].situation}`;
  for (const fragment of ['task-sent', '1700000000000', '1700000000500']) {
    assert.ok(!prompt.includes(fragment), `提示里不该出现 ${fragment}`);
  }
  assert.match(harness.brainInputs[0].text, /交作业/);
});

test('a partially delivered reminder is recorded as partial, not sent', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({
    loop,
    task: taskMeta('task-partial'),
    human: { async say() { return { parts: ['前半句', '后半句'], sent: 1, failed: 1 }; } },
  });

  const turn = await quiet(() => handleBatch(harness.ctx, [scheduledReminder()]));

  assert.equal(turn.decision, 'partial');
  assert.equal(loop.calls.length, 1);
  const [call] = loop.calls;
  assert.equal(call.status, 'partial');
  assert.equal(call.reason, 'delivery-partial');
  assert.equal(call.receipt.outcome, 'partial');
  assert.equal(call.receipt.sent, 1);
  assert.equal(call.receipt.failed, 1);
  assert.equal(harness.journal.events.find((event) => event.type === 'delivery').taskStatus, 'partial');
});

test('an explicitly failed delivery records failed with the structured receipt and error', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({
    loop,
    task: taskMeta('task-failed'),
    human: { async say(text) { return { receipts: [{ index: 0, text, status: 'failed', error: 'offline' }] }; } },
  });

  const turn = await quiet(() => handleBatch(harness.ctx, [scheduledReminder()]));

  assert.equal(turn.decision, 'failed');
  assert.equal(loop.calls.length, 1);
  const [call] = loop.calls;
  assert.equal(call.status, 'failed');
  assert.equal(call.reason, 'delivery-failed');
  assert.equal(call.receipt.outcome, 'failed');
  assert.equal(call.receipt.failed, 1);
  assert.equal(call.error, 'offline');
  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.status, 'failed');
  assert.equal(delivery.taskStatus, 'failed');
});

test('an unconfirmed delivery is recorded as unknown and never as sent', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({
    loop,
    task: taskMeta('task-unknown'),
    human: { async say() { throw new Error('transport-unknown'); } },
  });

  const turn = await quiet(() => handleBatch(harness.ctx, [scheduledReminder()]));

  assert.equal(turn.decision, 'unknown');
  assert.equal(loop.calls.length, 1);
  const [call] = loop.calls;
  assert.equal(call.status, 'unknown');
  assert.equal(call.reason, 'delivery-unknown');
  assert.equal(call.receipt.outcome, 'unknown');
  assert.match(String(call.error?.message || call.error), /transport-unknown/);
  assert.ok(!loop.calls.some((entry) => entry.status === 'sent'), '结果未知不能折算成已发送');
});

test('a silent task turn records nothing and stays delivery_pending', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({
    loop,
    task: taskMeta('task-silent'),
    reply: async () => ({ text: '', silent: true, actions: [] }),
    human: { async say() { throw new Error('沉默的一轮不应该调用发送'); } },
  });

  const turn = await quiet(() => handleBatch(harness.ctx, [scheduledReminder()]));

  assert.equal(turn.decision, 'silent');
  assert.deepEqual(turn.task, { taskId: 'task-silent', status: TASK_PENDING_STATUS });
  assert.equal(loop.calls.length, 0, '沉默不是投递结果，不猜成功');
  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.status, 'skipped');
  assert.equal(delivery.taskId, 'task-silent');
  assert.equal(delivery.taskStatus, TASK_PENDING_STATUS);
  assert.equal(harness.journal.events.some((event) => event.type === 'task-outcome'), false);
});

test('a task skipped by policy records nothing and stays delivery_pending', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({ loop, task: taskMeta('task-skip') });

  const turn = await quiet(() => handleBatch(harness.ctx, [
    scheduledReminder('private:task-user', { intent: 'check-in', proactive: true, sourceText: '之后问问', text: '问问近况' }),
  ]));

  assert.equal(turn.decision, 'skipped');
  assert.deepEqual(turn.task, { taskId: 'task-skip', status: TASK_PENDING_STATUS });
  assert.equal(loop.calls.length, 0);
  assert.equal(harness.brainInputs.length, 0, '策略跳过不调用模型也不发送');
  assert.equal(harness.deliveries.length, 0);
  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.taskStatus, TASK_PENDING_STATUS);
  assert.equal(delivery.taskId, 'task-skip');
});

test('a model failure before delivery leaves the task unconfirmed instead of sent', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({
    loop,
    task: taskMeta('task-model-failure'),
    reply: async () => { throw new Error('model request failed'); },
  });

  let caught;
  await quiet(async () => {
    try {
      await handleBatch(harness.ctx, [scheduledReminder()]);
    } catch (error) {
      caught = error;
    }
  });

  assert.ok(caught, '模型失败仍然上抛给 loop');
  assert.equal(loop.calls.length, 0);
  assert.equal(harness.deliveries.length, 0);
  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.status, 'skipped');
  assert.equal(delivery.reason, 'model-failed');
  assert.equal(delivery.taskStatus, TASK_PENDING_STATUS);
});

test('exactly one outcome is recorded per turn, even when the failed batch is rethrown for replay', async () => {
  const loop = createRecordingLoop({ failedBatches: true });
  const harness = createHarness({
    loop,
    task: taskMeta('task-replay'),
    human: { async say(text) { return { receipts: [{ index: 0, text, status: 'failed', error: 'offline' }] }; } },
  });

  let caught;
  await quiet(async () => {
    try {
      await handleBatch(harness.ctx, [scheduledReminder()]);
    } catch (error) {
      caught = error;
    }
  });

  assert.equal(caught?.kind, SEND_FAILED_KIND, '可重放宿主仍然拿到 send-failed');
  assert.equal(loop.calls.length, 1, '抛错之前已经回填过一次，不重复');
  assert.equal(loop.calls[0].status, 'failed');
  assert.equal(harness.journal.events.filter((event) => event.type === 'task-outcome').length, 1);
});

test('the recorder is idempotent and tolerates loops without recordTaskOutcome', () => {
  const calls = [];
  const loop = {
    recordTaskOutcome: (taskId, outcome) => { calls.push({ taskId, ...outcome }); return { ok: true, taskId, status: outcome.status }; },
  };
  const events = [];
  const recorder = createTaskOutcomeRecorder({ loop, task: taskMeta('task-once'), note: (event) => events.push(event) });
  assert.equal(recorder.task.taskId, 'task-once');
  assert.equal(recorder.record({ status: 'sent' }).recorded, true);
  assert.deepEqual(recorder.record({ status: 'failed' }), { recorded: false, reason: 'already-settled' });
  assert.equal(calls.length, 1);
  assert.equal(events.length, 1);

  const legacyLoop = {};
  const legacyEvents = [];
  const legacyRecorder = createTaskOutcomeRecorder({
    loop: legacyLoop, task: taskMeta('task-legacy'), note: (event) => legacyEvents.push(event),
  });
  assert.deepEqual(legacyRecorder.record({ status: 'sent' }), { recorded: false, reason: 'unsupported' });
  assert.equal(legacyEvents[0].recorded, false);
  assert.equal(legacyEvents[0].recordReason, 'unsupported');

  const explodingLoop = { recordTaskOutcome() { throw new Error('ledger down'); } };
  const explodingRecorder = createTaskOutcomeRecorder({ loop: explodingLoop, task: taskMeta('task-boom') });
  assert.deepEqual(explodingRecorder.record({ status: 'sent' }), { recorded: false, reason: 'record-failed', error: 'ledger down' });
  assert.deepEqual(createTaskOutcomeRecorder({ loop, task: null }).record({ status: 'sent' }), { recorded: false, reason: 'no-task' });
});

test('a loop without recordTaskOutcome keeps the whole turn working', async () => {
  const loop = { scheduledTasks: () => [] };
  const harness = createHarness({ loop, task: taskMeta('task-compat') });

  const turn = await quiet(() => handleBatch(harness.ctx, [scheduledReminder()]));

  assert.equal(turn.decision, 'sent');
  assert.equal(harness.deliveries.length, 1);
  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.taskId, 'task-compat');
  assert.equal(delivery.taskStatus, 'sent');
  const outcomeEvent = harness.journal.events.find((event) => event.type === 'task-outcome');
  assert.equal(outcomeEvent.recorded, false);
  assert.equal(outcomeEvent.recordReason, 'unsupported');
});

test('ordinary user turns and untracked reminders keep their previous shape', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({ loop });

  const turn = await quiet(() => handleBatch(harness.ctx, [privateMessage('private:plain-user', '今天有点累', 1)]));

  assert.equal(turn.decision, 'sent');
  assert.equal(loop.calls.length, 0, '普通用户轮次不碰任务台账');
  assert.equal(turn.task, undefined);
  for (const event of harness.journal.events) {
    assert.equal(event.taskId, undefined, `${event.type} 不该带 taskId`);
    assert.equal(event.taskStatus, undefined, `${event.type} 不该带 taskStatus`);
    assert.notEqual(event.type, 'task-outcome');
  }
});

test('a real AgentLoop task ends in sent, and a silent one only reaches delivery_pending', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-task-outcome-'));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const key = 'private:loop-task-user';
  const replies = [
    { text: '醒醒，该交作业了。', actions: [] },
    { text: '', silent: true, actions: [] },
  ];
  const deliveries = [];
  const brainInputs = [];
  const histories = new Map();
  const brain = {
    async reply(input) {
      brainInputs.push(input);
      const reply = replies.shift();
      if (!reply) throw new Error('fake brain exhausted');
      return reply;
    },
    remember() {},
  };
  const bot = {
    async setTyping() {},
    async send(target, text) {
      deliveries.push({ key: target, text });
      return { ok: true, data: { data: { message_id: `m-${deliveries.length}` } } };
    },
  };
  const memory = {
    recentHistory: () => [],
    recentTurns: () => [],
    logTurn() {},
    touch() {},
  };
  const journal = createTurnJournal({});
  const loop = new AgentLoop({
    key,
    scheduledFile,
    onError: () => {},
    onTurn: async (batch, { signal, loop: activeLoop, task, tasks }) => {
      await handleBatch({
        bot, brain, human: new Humanizer({ enabled: false }), memory, waker: { wake() {} },
        histories, loop: activeLoop, journal, followupConfig: { enabled: true, maxPerDay: 10 },
        latestUserMessages: new Map(), userMessageSequences: new Map(),
        task, tasks,
      }, batch, signal);
    },
  });

  const taskInput = (text) => ({
    kind: 'scheduled',
    intent: 'reminder',
    proactive: false,
    key,
    userId: 'loop-task-user',
    name: '朋友',
    userName: '朋友',
    isGroup: false,
    text,
    sourceText: '提醒我交作业',
    topic: '作业',
    createdAt: new Date().toISOString(),
  });

  try {
    const deliveredTask = loop.scheduleTask(taskInput('交作业'), 5);
    assert.equal(deliveredTask.ok, true);
    for (let round = 0; round < 4; round += 1) {
      await sleep(15);
      await loop.whenIdle();
    }
    const sent = loop.taskRecord(deliveredTask.taskId);
    assert.equal(sent.status, 'sent', '平台回执确认后才算 sent');
    assert.equal(sent.receipt.outcome, 'sent');
    assert.deepEqual(sent.receipt.messageIds, ['m-1']);
    assert.deepEqual(sent.history.map((entry) => entry.to), ['created', 'queued', 'processing', 'sent']);
    assert.equal(loop.pendingTasks().length, 0);
    assert.deepEqual(deliveries.map((delivery) => delivery.text), ['醒醒，该交作业了。']);

    const silentTask = loop.scheduleTask(taskInput('交作业'), 5);
    for (let round = 0; round < 4; round += 1) {
      await sleep(15);
      await loop.whenIdle();
    }
    const pending = loop.taskRecord(silentTask.taskId);
    assert.equal(pending.status, 'delivery_pending', '沉默只留待决策，不冒充成功');
    assert.equal(loop.pendingTasks().map((task) => task.taskId).includes(silentTask.taskId), true);
    assert.equal(deliveries.length, 1, '沉默的那一轮没有发送');

    // 提示文案里没有任务身份；journal 里只有结构化字段。
    assert.ok(brainInputs.length >= 2);
    for (const input of brainInputs) {
      const prompt = `${input.text}\n${input.situation}`;
      for (const taskId of [deliveredTask.taskId, silentTask.taskId]) assert.ok(!prompt.includes(taskId), '提示里不该出现 taskId');
      assert.ok(!prompt.includes(String(deliveredTask.dueAt)), '提示里不该出现 dueAt');
    }
    const outcomeEvents = journal.events.filter((event) => event.type === 'task-outcome');
    assert.equal(outcomeEvents.length, 1, '只有真的拿到回执的那一轮回填了结果');
    assert.equal(outcomeEvents[0].taskId, deliveredTask.taskId);
    assert.equal(outcomeEvents[0].status, 'sent');
    assert.equal(outcomeEvents[0].recorded, true);
    assert.ok(!JSON.stringify(outcomeEvents[0]).includes('醒醒'), 'task-outcome 事件不带消息正文');
    const silentDelivery = journal.events.filter((event) => event.type === 'delivery').at(-1);
    assert.equal(silentDelivery.status, 'skipped');
    assert.equal(silentDelivery.taskStatus, TASK_PENDING_STATUS);
  } finally {
    await loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── unknown 投递的显式对账（S2 §5.3）──────────────────────────────

/** 一条 readDelivery 形状的回执；正文只用来验证输出不泄露。 */
function receipt(index, status, overrides = {}) {
  return { index, text: `第${index}段正文`, status, messageId: '', error: '', ...overrides };
}

/** 只包一层 delivery 信封，receipt 对象本身复用（幂等标记要留在上面）。 */
function deliveryOf(receipts) {
  return { outcome: 'unknown', ok: false, receipts, parts: receipts.map((item) => item.text) };
}

/** 记录每次查询的假 query。 */
function queryStub(answer) {
  const calls = [];
  const fn = async (messageId) => {
    calls.push(messageId);
    return typeof answer === 'function' ? answer(messageId) : answer;
  };
  fn.calls = calls;
  return fn;
}

/** 重试回执：用 transport 的 unknown 分类保持"仍然未知"。 */
const RETRY_UNKNOWN = { ok: false, error: 'timeout', errorCode: 'transport-timeout', category: 'transport-unknown' };

test('reconciliation never touches sent, accepted, failed or skipped parts', async () => {
  const receipts = [
    receipt(0, 'sent', { messageId: 'm-1' }),
    receipt(1, 'accepted'),
    receipt(2, 'failed', { error: 'offline' }),
    receipt(3, 'skipped'),
  ];
  const query = queryStub({ status: 'confirmed' });
  const retry = () => { throw new Error('不得重试已确认/已失败的分段'); };

  const result = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });

  assert.equal(query.calls.length, 0, '没有 unknown 就完全不查询');
  assert.equal(result.stats.queried, 0);
  assert.equal(result.stats.retried, 0);
  assert.equal(result.stats.unknownBefore, 0);
  assert.deepEqual(result.receipts.map((item) => item.status), ['sent', 'accepted', 'failed', 'skipped']);
  assert.equal(result.needsUserDecision, false);
  assert.equal(result.delivery.outcome, 'partial', '已送达 2/4，其余是明确失败与跳过');
});

test('a query-confirmed unknown part becomes sent and is never retried', async () => {
  const receipts = [receipt(0, 'unknown', { messageId: 'm-7', error: 'timeout' })];
  const query = queryStub({ status: 'confirmed', messageId: 'm-7' });
  const retry = () => { throw new Error('confirmed 之后不得重试'); };

  const result = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });

  assert.deepEqual(query.calls, ['m-7'], '每条 unknown 只查询一次');
  assert.equal(result.stats.queried, 1);
  assert.equal(result.stats.retried, 0);
  assert.equal(result.stats.changed, 1);
  assert.equal(result.receipts[0].status, 'sent');
  assert.equal(result.receipts[0].messageId, 'm-7');
  assert.equal(result.delivery.outcome, 'sent');
  assert.equal(result.delivery.confirmed, 1);
  assert.equal(result.needsUserDecision, false);
});

test('query not-found allows exactly one retry by default and never repeats it', async () => {
  const receipts = [receipt(0, 'unknown', { messageId: 'm-8' })];
  const query = queryStub({ status: 'not-found' });
  let retries = 0;
  const retry = async () => {
    retries += 1;
    return { ok: true, data: { data: { message_id: 'm-9' } } };
  };

  const first = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });
  assert.equal(retries, 1, 'not-found 是唯一允许自动重试的结论');
  assert.equal(first.receipts[0].status, 'sent');
  assert.equal(first.receipts[0].messageId, 'm-9', '重试拿到的新 message id 会记下来');
  assert.equal(first.receipts[0].retryCount, 1);
  assert.equal(first.delivery.outcome, 'sent');

  const second = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });
  assert.equal(query.calls.length, 1, '重复对账不重复查询');
  assert.equal(retries, 1, '默认预算 1 次，重复对账不重复重试');
  assert.equal(second.stats.queried, 0);
  assert.equal(second.stats.retried, 0);
  assert.equal(second.receipts[0].status, 'sent');
  assert.equal(second.stats.changed, 0);
});

test('query unknown, failed, invalid or throwing keeps the part unknown without retry', async () => {
  for (const answer of [
    { status: 'unknown', errorCode: 'transport-timeout' },
    { status: 'failed' },
    { status: 'invalid' },
    { status: 'nonsense' },
    null,
  ]) {
    const receipts = [receipt(0, 'unknown', { messageId: 'm-5' })];
    const query = queryStub(answer);
    const retry = () => { throw new Error('查询没有确认未发送时不得重试'); };
    const result = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });
    assert.equal(result.receipts[0].status, 'unknown', '答案：' + JSON.stringify(answer));
    assert.equal(result.stats.retried, 0);
    assert.equal(result.needsUserDecision, true);
    assert.equal(result.delivery.outcome, 'unknown');
  }

  // query 抛错同样保持 unknown，且不重试。
  const receipts = [receipt(0, 'unknown', { messageId: 'm-6' })];
  const throwing = async () => { throw new Error('query boom'); };
  const retry = () => { throw new Error('不得重试'); };
  const result = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query: throwing, retry });
  assert.equal(result.receipts[0].status, 'unknown');
  assert.equal(result.stats.queried, 1);
  assert.equal(result.stats.retried, 0);
  assert.equal(result.needsUserDecision, true);
});

test('unknown parts without an id or without a query capability are never queried or retried', async () => {
  const retry = () => { throw new Error('没有 id 时不得重试'); };

  // 没有 messageId。
  const noId = [receipt(0, 'unknown', { error: 'timeout' })];
  const query = queryStub({ status: 'confirmed' });
  const withoutId = await reconcileUnknownDelivery({ delivery: deliveryOf(noId), query, retry });
  assert.equal(query.calls.length, 0);
  assert.equal(withoutId.stats.queried, 0);
  assert.equal(withoutId.stats.retried, 0);
  assert.equal(withoutId.receipts[0].status, 'unknown');
  assert.equal(withoutId.needsUserDecision, true);

  // 有 id 但没有查询能力。
  const withId = [receipt(0, 'unknown', { messageId: 'm-3' })];
  const noQuery = await reconcileUnknownDelivery({ delivery: deliveryOf(withId), retry });
  assert.equal(noQuery.stats.queried, 0);
  assert.equal(noQuery.stats.retried, 0);
  assert.equal(noQuery.receipts[0].status, 'unknown');
  assert.equal(noQuery.needsUserDecision, true);
});

test('a partial delivery only retries the unresolved part that was proven unsent', async () => {
  const receipts = [
    receipt(0, 'sent', { messageId: 'm-1' }),
    receipt(1, 'failed', { error: 'offline' }),
    receipt(2, 'unknown', { messageId: 'm-3' }),
  ];
  const query = queryStub((messageId) => (messageId === 'm-3' ? { status: 'not-found' } : { status: 'confirmed' }));
  const retriedParts = [];
  const retry = async (part) => {
    retriedParts.push(part.index);
    return { ok: true, data: { data: { message_id: 'm-3b' } } };
  };

  const result = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });

  assert.deepEqual(query.calls, ['m-3'], '只查询未知分段');
  assert.deepEqual(retriedParts, [2], '只重试被证明未发送的那一段');
  assert.deepEqual(result.receipts.map((item) => item.status), ['sent', 'failed', 'sent']);
  assert.equal(result.delivery.outcome, 'partial', '已送达 2/3，仍有一条明确失败');
  assert.equal(result.delivery.sent, 2);
  assert.equal(result.delivery.failedExplicit, 1);
  assert.equal(result.needsUserDecision, false);
});

test('the retry budget is configurable, bounded, and repeated reconciliation stays idempotent', async () => {
  const receipts = [receipt(0, 'unknown', { messageId: 'm-10' })];
  const query = queryStub({ status: 'not-found' });
  let retries = 0;
  const retry = async () => { retries += 1; return RETRY_UNKNOWN; };

  const first = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });
  assert.equal(retries, 1);
  assert.equal(first.receipts[0].status, 'unknown', '重试仍未知就保持 unknown');
  assert.equal(first.needsUserDecision, true);
  assert.equal(first.delivery.outcome, 'unknown');

  const second = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });
  assert.equal(query.calls.length, 1, '查询永远只有一次');
  assert.equal(retries, 1, '默认预算用尽后不再重试');
  assert.equal(second.stats.queried, 0);
  assert.equal(second.stats.retried, 0);
  assert.equal(second.receipts[0].status, 'unknown');

  // maxRetries: 2 时预算可以跨对账消耗，但不会超过配置。
  const budgeted = [receipt(0, 'unknown', { messageId: 'm-11' })];
  const budgetQuery = queryStub({ status: 'not-found' });
  let budgetRetries = 0;
  const budgetRetry = async () => { budgetRetries += 1; return RETRY_UNKNOWN; };
  await reconcileUnknownDelivery({ delivery: deliveryOf(budgeted), query: budgetQuery, retry: budgetRetry, maxRetries: 2 });
  await reconcileUnknownDelivery({ delivery: deliveryOf(budgeted), query: budgetQuery, retry: budgetRetry, maxRetries: 2 });
  const third = await reconcileUnknownDelivery({ delivery: deliveryOf(budgeted), query: budgetQuery, retry: budgetRetry, maxRetries: 2 });
  assert.equal(budgetRetries, 2);
  assert.equal(budgetQuery.calls.length, 1);
  assert.equal(third.stats.retried, 0);
  assert.equal(third.needsUserDecision, true);

  // 超出硬上限的配置会被夹住：每轮对账只消耗一次预算，跑 7 轮最多 5 次。
  const capped = [receipt(0, 'unknown', { messageId: 'm-12' })];
  let cappedRetries = 0;
  const cappedRetry = async () => { cappedRetries += 1; return RETRY_UNKNOWN; };
  const cappedQuery = queryStub({ status: 'not-found' });
  for (let round = 0; round < 7; round += 1) {
    await reconcileUnknownDelivery({
      delivery: deliveryOf(capped), query: cappedQuery, retry: cappedRetry, maxRetries: 99,
    });
  }
  assert.equal(cappedRetries, 5, '硬上限 5 次，配置 99 也夹到 5');
  assert.equal(cappedQuery.calls.length, 1, '查询始终只有一次');
});

test('reconciliation output is bounded and content-blind even when retry errors leak', async () => {
  const body = 'PRIVATE-MESSAGE-BODY';
  const token = 'SECRET-TOKEN-VALUE';
  const url = 'https://private.example.invalid/raw';
  const raw = 'PRIVATE-RAW-RESPONSE';
  const markers = [body, token, url, raw, 'token=', 'url=', 'body='];

  // 1) 重试适配器返回带 token / URL / 原始响应 / 正文的错误文案。
  const receipts = [receipt(0, 'unknown', { messageId: 'm-1', error: `timeout ${body}` })];
  const retry = async () => ({ ok: false, error: `token=${token} url=${url} raw=${raw} body=${body}` });
  const result = await reconcileUnknownDelivery({
    delivery: deliveryOf(receipts), query: queryStub({ status: 'not-found' }), retry,
  });

  const blob = JSON.stringify(result);
  for (const marker of markers) assert.equal(blob.includes(marker), false, '不得泄露 ' + marker);
  assert.equal(result.receipts[0].status, 'failed');
  assert.equal(result.receipts[0].reason, 'retried-failed', '失败原因只能是封闭词表里的固定值');
  assert.equal(result.receipts[0].errorCode, '');
  assert.equal(result.receipts[0].category, '');
  assert.deepEqual(Object.keys(result.receipts[0]).sort(), [
    'category', 'errorCode', 'index', 'messageId', 'queryStatus', 'reason', 'retryCount', 'retryStatus', 'status',
  ], '单段回执字段封闭，且不再携带原始 error 文案');
  assert.ok(blob.length < 2000, '结果必须有界');

  // 2) 重试抛错，异常里带 token / URL / 原始响应 / 正文。
  const thrownReceipts = [receipt(0, 'unknown', { messageId: 'm-2' })];
  const thrownRetry = async () => { throw new Error(`token=${token} url=${url} raw=${raw} body=${body}`); };
  const thrown = await reconcileUnknownDelivery({
    delivery: deliveryOf(thrownReceipts), query: queryStub({ status: 'not-found' }), retry: thrownRetry,
  });
  const thrownBlob = JSON.stringify(thrown);
  for (const marker of markers) assert.equal(thrownBlob.includes(marker), false, '异常也不得泄露 ' + marker);
  assert.equal(thrown.receipts[0].status, 'unknown');
  assert.equal(thrown.receipts[0].reason, 'retry-error');
  assert.equal(thrown.receipts[0].errorCode, '');
  assert.equal(thrown.receipts[0].category, '');
  assert.equal(thrown.needsUserDecision, true);

  // 3) 查询结果里塞任意 errorCode/category 也会被丢掉。
  const junk = await reconcileUnknownDelivery({
    delivery: deliveryOf([receipt(0, 'unknown', { messageId: 'm-3' })]),
    query: queryStub({ status: 'unknown', errorCode: `token=${token}`, category: url }),
  });
  assert.equal(junk.receipts[0].errorCode, '');
  assert.equal(junk.receipts[0].category, '');
  assert.equal(JSON.stringify(junk).includes(token), false);

  // 4) transport 封闭词表里的 errorCode/category 允许保留（排障用）。
  const safe = await reconcileUnknownDelivery({
    delivery: deliveryOf([receipt(0, 'unknown', { messageId: 'm-4' })]),
    query: queryStub({ status: 'unknown', errorCode: 'transport-timeout', category: 'transport-unknown' }),
  });
  assert.equal(safe.receipts[0].errorCode, 'transport-timeout');
  assert.equal(safe.receipts[0].category, 'transport-unknown');
  assert.equal(safe.receipts[0].reason, 'query-unknown');

  // 5) delivery 摘要同样不含正文/原始文案。
  assert.equal(JSON.stringify(result.delivery).includes(body), false);
  assert.equal(result.delivery.parts, 1);
  assert.equal(result.delivery.outcome, 'failed');

  // 6) 回执对象上被塞进来的任意字段也会被归一或丢弃。
  const junkReceipt = {
    index: 1e12,
    text: body,
    status: 'sent',
    messageId: `m-5 ${token}`,
    queryStatus: `token=${token}`,
    retryStatus: url,
    retryCount: 1e9,
    reconciled: raw,
    errorCode: `token=${token}`,
    category: url,
  };
  const junkResult = await reconcileUnknownDelivery({ receipts: [junkReceipt] });
  assert.equal(JSON.stringify(junkResult).includes(token), false);
  assert.equal(JSON.stringify(junkResult).includes(url), false);
  assert.equal(junkResult.receipts[0].queryStatus, '');
  assert.equal(junkResult.receipts[0].retryStatus, '');
  assert.equal(junkResult.receipts[0].reason, '');
  assert.equal(junkResult.receipts[0].retryCount, 5, '计数夹到硬上限');
  assert.equal(junkResult.receipts[0].index, 1_000_000, '序号有上限');
  assert.equal(junkResult.receipts[0].messageId, '', '带空格的 id 不合法');
  assert.equal(junkResult.receipts[0].errorCode, '');
  assert.equal(junkResult.receipts[0].category, '');
});

test('more than 32 parts are capped: only the first 32 are queried or retried', async () => {
  // 40 条 unknown：只有前 32 条会被检查。
  const receipts = Array.from({ length: 40 }, (_, index) => receipt(index, 'unknown', { messageId: `m-${index}` }));
  const query = queryStub({ status: 'confirmed' });
  const retry = () => { throw new Error('confirmed 之后不得重试'); };

  const result = await reconcileUnknownDelivery({ delivery: deliveryOf(receipts), query, retry });

  assert.equal(result.stats.total, 40);
  assert.equal(result.stats.window, 32);
  assert.equal(result.stats.omitted, 8);
  assert.equal(query.calls.length, 32, '只查询前 32 条');
  assert.equal(query.calls.includes('m-32'), false, '第 33 条起完全不查询');
  assert.equal(query.calls.includes('m-39'), false);
  assert.equal(result.stats.queried, 32);
  assert.equal(result.stats.retried, 0);
  assert.equal(result.receipts.length, 32, '输出有界');
  assert.equal(result.delivery.parts, 40);
  assert.equal(result.delivery.omitted, 8);
  assert.equal(result.delivery.truncated, true);
  assert.equal(result.delivery.outcome, 'unknown', '有未检查的分段时绝不报 sent/partial');
  assert.equal(result.delivery.ok, false);
  assert.equal(result.delivery.sent, 32);
  assert.equal(result.delivery.unknown, 8, '省略的分段计入未解决');
  assert.equal(result.needsUserDecision, true);
  assert.ok(JSON.stringify(result).length < 12000, '输出仍然有界');

  // 省略的分段没有被查询、重试或改动。
  assert.equal(receipts[32].queryCount, undefined);
  assert.equal(receipts[32].reconciled, undefined);
  assert.equal(receipts[39].queryCount, undefined);

  // 重试同样只发生在前 32 条。
  const retryReceipts = Array.from({ length: 40 }, (_, index) => receipt(index, 'unknown', { messageId: `n-${index}` }));
  const notFoundQuery = queryStub({ status: 'not-found' });
  let retried = 0;
  const okRetry = async () => {
    retried += 1;
    return { ok: true, data: { data: { message_id: `n-${retried}` } } };
  };
  const capped = await reconcileUnknownDelivery({
    delivery: deliveryOf(retryReceipts), query: notFoundQuery, retry: okRetry,
  });
  assert.equal(retried, 32, '只有前 32 条被重试');
  assert.equal(notFoundQuery.calls.length, 32);
  assert.equal(capped.delivery.omitted, 8);
  assert.equal(capped.delivery.outcome, 'unknown');
  assert.equal(capped.needsUserDecision, true);
  assert.equal(retryReceipts[32].retryCount, undefined);
  assert.equal(retryReceipts[39].retryCount, undefined);
});

test('reconcileTaskDelivery uses an injected OneBot capability and records one bounded outcome', async () => {
  const journal = createTurnJournal({});
  const loop = createRecordingLoop();
  const receipts = [receipt(0, 'unknown', { messageId: 'm-20' })];
  const bot = { queryMessage: async (messageId) => ({ status: 'confirmed', messageId }) };

  const result = await reconcileTaskDelivery({
    task: taskMeta('task-reconcile'), delivery: deliveryOf(receipts), bot, journal, loop,
  });

  assert.equal(result.taskId, 'task-reconcile');
  assert.equal(result.outcome, 'sent');
  assert.equal(result.taskStatus, 'sent');
  assert.equal(result.needsUserDecision, false);
  assert.equal(result.taskRecorded, true);
  assert.equal(loop.calls.length, 1);
  assert.equal(loop.calls[0].status, 'sent');
  assert.equal(loop.calls[0].reason, 'reconciled');

  const reconciliation = journal.events.find((event) => event.type === RECONCILIATION_EVENT_TYPE);
  assert.ok(reconciliation, '对账决策要留下 journal 事件');
  assert.equal(reconciliation.taskId, 'task-reconcile');
  assert.equal(reconciliation.queried, 1);
  assert.equal(reconciliation.retried, 0);
  assert.equal(reconciliation.needsUserDecision, false);
  assert.equal(reconciliation.omitted, 0);
  assert.deepEqual(Object.keys(reconciliation.parts[0]).sort(), [
    'category', 'errorCode', 'index', 'messageId', 'queryStatus', 'reason', 'retryCount', 'retryStatus', 'status',
  ]);
  const outcome = journal.events.find((event) => event.type === 'task-outcome');
  assert.equal(outcome.taskId, 'task-reconcile');
  assert.equal(outcome.status, 'sent');

  // 重复对账：不重复查询、不重复回填。
  const again = await reconcileTaskDelivery({
    task: taskMeta('task-reconcile'), delivery: deliveryOf(receipts), bot, journal, loop,
  });
  assert.equal(again.stats.queried, 0);
  assert.equal(again.stats.changed, 0);
  assert.equal(again.taskRecorded, false);
  assert.equal(again.taskRecordReason, 'no-change');
  assert.equal(loop.calls.length, 1, '重复对账不制造重复终态');
});

test('unresolved unknowns keep the task unknown and ask for a user decision', async () => {
  const events = [];
  const loop = createRecordingLoop();
  const receipts = [
    receipt(0, 'sent', { messageId: 'm-1' }),
    receipt(1, 'unknown', { messageId: 'm-2' }),
    receipt(2, 'unknown'),
  ];
  const query = queryStub({ status: 'unknown' });
  const retry = () => { throw new Error('查询未知时不得重试'); };

  const result = await reconcileTaskDelivery({
    taskId: 'task-pending', delivery: deliveryOf(receipts), query, retry, loop, note: (event) => events.push(event),
  });

  assert.deepEqual(query.calls, ['m-2'], '只查询带 id 的那一条');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.taskStatus, 'unknown');
  assert.equal(result.needsUserDecision, true);
  assert.equal(result.taskRecorded, false, '没有改变结果时不回填任务台账');
  assert.equal(result.taskRecordReason, 'no-change');
  assert.equal(loop.calls.length, 0);
  const event = events.find((item) => item.type === RECONCILIATION_EVENT_TYPE);
  assert.equal(event.needsUserDecision, true);
  assert.equal(event.unresolved, 2);
  assert.equal(event.taskId, 'task-pending');
});

test('a retry that stays unknown keeps the task unknown instead of inventing success', async () => {
  const receipts = [receipt(0, 'unknown', { messageId: 'm-30' })];
  const query = queryStub({ status: 'not-found' });
  const retry = async () => RETRY_UNKNOWN;

  const result = await reconcileTaskDelivery({ taskId: 'task-retry-unknown', delivery: deliveryOf(receipts), query, retry });

  assert.equal(result.stats.retried, 1);
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.taskStatus, 'unknown');
  assert.equal(result.needsUserDecision, true);
  assert.equal(result.taskRecorded, false);
});

test('the normal send path never queries or retries an unknown delivery', async () => {
  const loop = createRecordingLoop();
  const harness = createHarness({
    loop,
    task: taskMeta('task-no-auto'),
    human: { async say() { throw new Error('transport-unknown'); } },
  });
  const queryCalls = [];
  harness.ctx.bot.queryMessage = async (messageId) => {
    queryCalls.push(messageId);
    return { status: 'confirmed' };
  };

  const turn = await quiet(() => handleBatch(harness.ctx, [scheduledReminder()]));

  assert.equal(turn.decision, 'unknown');
  assert.deepEqual(queryCalls, [], '正常发送路径不得自动对账');
  assert.equal(loop.calls.length, 1);
  assert.equal(loop.calls[0].status, 'unknown');
  assert.equal(loop.calls[0].reason, 'delivery-unknown');
});
