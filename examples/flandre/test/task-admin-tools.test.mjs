import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentLoop, TASK_STATUSES } from '../../../packages/companion/src/agent-loop.js';
import {
  REMINDER_ADMIN_ERRORS,
  REMINDER_LIST_DEFAULT_LIMIT,
  REMINDER_LIST_MAX_LIMIT,
  REMINDER_OUTCOMES,
  REMINDER_STATUS_FILTERS,
  TASK_ADMIN_TOOL_NAMES,
  TASK_ADMIN_TOOL_SCHEMAS,
  createReminderAdmin,
} from '../task-admin-tools.js';

// 提醒管理适配器：作用域、脱敏、状态诚实性、取消幂等与持久化。
// 全部离线：真实 AgentLoop 只用临时目录，其余用桩；不发 QQ 消息、不调模型。

const SCOPE = { key: 'private:scope-user', userId: 'scope-user' };

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-task-admin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 造一个真实的 AgentLoop（临时持久化文件），用于 create/cancel/restart 的真实路径。 */
function realLoop(t, { scheduledFile, maxScheduled = 32 } = {}) {
  const dir = scheduledFile ? null : tmpDir(t);
  const file = scheduledFile || path.join(dir, 'scheduled.json');
  const loop = new AgentLoop({ key: SCOPE.key, scheduledFile: file, maxScheduled, onTurn: async () => {} });
  return { loop, file, dir };
}

function reminderInput(overrides = {}) {
  return {
    kind: 'scheduled',
    intent: 'reminder',
    proactive: false,
    key: SCOPE.key,
    userId: SCOPE.userId,
    name: '朋友',
    userName: '朋友',
    isGroup: false,
    text: '去吃饭',
    sourceText: '用户：帮我提醒吃饭',
    topic: '吃饭',
    createdAt: '2026-10-30T00:00:00.000Z',
    ...overrides,
  };
}

/** 桩 loop：只提供适配器用到的方法，便于精确控制状态与失败注入。 */
function stubLoop(records = [], { cancelTask } = {}) {
  const calls = [];
  return {
    calls,
    records,
    taskStates: () => records.map((record) => ({ ...record })),
    cancelTask: (taskId, options) => {
      calls.push({ taskId, options });
      if (typeof cancelTask === 'function') return cancelTask(taskId, options);
      return { ok: true, taskId, status: 'canceled', previous: 'queued', persisted: true, record: null };
    },
  };
}

function record(overrides = {}) {
  return {
    taskId: 'task-1',
    key: SCOPE.key,
    status: 'queued',
    dueAt: Date.parse('2026-10-30T01:00:00.000Z'),
    input: reminderInput(),
    ...overrides,
  };
}

// ── 工具定义 ────────────────────────────────────────────────────

test('暴露的工具名、schema 与边界都是稳定契约', () => {
  assert.deepEqual([...TASK_ADMIN_TOOL_NAMES], ['schedule_list', 'schedule_cancel']);
  assert.equal(TASK_ADMIN_TOOL_SCHEMAS.length, 2);
  const [listTool, cancelTool] = TASK_ADMIN_TOOL_SCHEMAS;
  assert.equal(listTool.function.name, 'schedule_list');
  assert.equal(cancelTool.function.name, 'schedule_cancel');
  for (const tool of TASK_ADMIN_TOOL_SCHEMAS) {
    assert.equal(tool.type, 'function');
    assert.equal(tool.function.parameters.type, 'object');
    assert.equal(tool.function.parameters.additionalProperties, false, '不接受未声明参数');
    assert.ok(Object.isFrozen(tool), 'schema 被冻结，运行时不会被改写');
  }
  // 取消必须带 task_id，且长度受限：不做隐式选择。
  assert.deepEqual([...cancelTool.function.parameters.required], ['task_id']);
  const taskIdSchema = cancelTool.function.parameters.properties.task_id;
  assert.equal(taskIdSchema.minLength, 1);
  assert.equal(taskIdSchema.maxLength, 128);
  // 列表的 status 枚举与适配器允许的过滤值一致；limit 有上下界。
  assert.deepEqual([...listTool.function.parameters.properties.status.enum], [...REMINDER_STATUS_FILTERS]);
  assert.equal(listTool.function.parameters.properties.limit.minimum, 1);
  assert.equal(listTool.function.parameters.properties.limit.maximum, REMINDER_LIST_MAX_LIMIT);
  assert.equal(REMINDER_LIST_DEFAULT_LIMIT, 10);
  assert.equal(REMINDER_LIST_MAX_LIMIT, 20);
  assert.ok(REMINDER_STATUS_FILTERS.includes('all'));
  assert.ok(REMINDER_STATUS_FILTERS.includes('active'));
  assert.ok(REMINDER_STATUS_FILTERS.includes('history'));
});

// ── 列表：内容、脱敏、过滤、上限、排序 ──────────────────────────

test('空会话返回空列表而不是报错', () => {
  const admin = createReminderAdmin({ loop: stubLoop([]), scope: SCOPE });
  const listed = admin.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 0);
  assert.equal(listed.total, 0);
  assert.deepEqual(listed.reminders, []);
});

test('公开的 outcome 词汇覆盖所有状态投影，不出现词汇表外的取值', () => {
  assert.ok(Object.isFrozen(REMINDER_OUTCOMES));
  assert.deepEqual([...REMINDER_OUTCOMES], [
    'pending', 'in-progress', 'unconfirmed', 'acknowledged', 'partially-acknowledged',
    'failed', 'canceled', 'expired',
  ]);
  // sent 只能对应「平台回执确认（acknowledged）」，绝不表达"对方已读"。
  assert.equal(REMINDER_OUTCOMES.includes('delivered'), false);
  assert.equal(REMINDER_OUTCOMES.includes('read'), false);
  // 每一种任务状态都要投影成词汇表里的一个 outcome。
  const statuses = [...TASK_STATUSES];
  const loop = stubLoop(statuses.map((status) => record({ taskId: `task-${status}`, status })));
  const listed = createReminderAdmin({ loop, scope: SCOPE }).list({ limit: 20 });
  assert.equal(listed.count, statuses.length);
  for (const item of listed.reminders) {
    assert.ok(REMINDER_OUTCOMES.includes(item.outcome), `未登记的 outcome：${item.outcome}`);
    assert.equal(item.acknowledged, item.status === 'sent');
    assert.equal('delivered' in item, false, '不再用 delivered 这种容易被听成"已读"的字段');
  }
  const byStatus = new Map(listed.reminders.map((item) => [item.status, item.outcome]));
  assert.equal(byStatus.get('sent'), 'acknowledged');
  assert.equal(byStatus.get('partial'), 'partially-acknowledged');
  assert.equal(byStatus.get('unknown'), 'unconfirmed');
  assert.equal(byStatus.get('delivery_pending'), 'unconfirmed');
  assert.equal(byStatus.get('processing'), 'in-progress');
  assert.equal(byStatus.get('queued'), 'pending');
});

test('状态过滤值由既有任务枚举派生：created / queued / due 可以精确查，active / history 仍保留', () => {
  for (const status of ['created', 'queued', 'due', 'processing', 'delivery_pending', 'sent', 'unknown', 'canceled', 'expired']) {
    assert.ok(REMINDER_STATUS_FILTERS.includes(status), `缺少精确状态过滤：${status}`);
  }
  assert.deepEqual([...REMINDER_STATUS_FILTERS], ['all', 'active', 'history', ...TASK_STATUSES]);

  const loop = stubLoop([
    record({ taskId: 'q', status: 'queued' }),
    record({ taskId: 'd', status: 'due' }),
    record({ taskId: 'c', status: 'created' }),
  ]);
  const admin = createReminderAdmin({ loop, scope: SCOPE });
  assert.deepEqual(admin.list({ status: 'queued' }).reminders.map((item) => item.taskId), ['q']);
  assert.deepEqual(admin.list({ status: 'due' }).reminders.map((item) => item.taskId), ['d']);
  assert.deepEqual(admin.list({ status: 'created' }).reminders.map((item) => item.taskId), ['c']);
  assert.equal(admin.list({ status: 'active' }).count, 3, 'active 分组覆盖全部待触发状态');
});

test('真实 AgentLoop 创建后可以列出提醒：含 taskId、标题、到期时间、状态，且不外泄任何标识', (t) => {
  const { loop } = realLoop(t);
  const created = loop.scheduleTask(reminderInput(), 60_000);
  assert.equal(created.ok, true);
  assert.ok(created.taskId);

  const admin = createReminderAdmin({ loop, scope: SCOPE });
  const listed = admin.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 1);
  const [item] = listed.reminders;
  assert.equal(item.taskId, created.taskId);
  assert.equal(item.title, '吃饭');
  assert.equal(item.intent, 'reminder');
  assert.equal(item.status, 'queued');
  assert.equal(item.outcome, 'pending');
  assert.equal(item.stage, 'active');
  assert.equal(item.acknowledged, false);
  assert.equal(item.dueAt, new Date(created.dueAt).toISOString());

  // 白名单字段：只允许这些键，绝不带会话 key / 用户 id / 昵称 / 原文 / 回执 / 路径。
  const allowed = new Set(['taskId', 'title', 'intent', 'dueAt', 'status', 'outcome', 'acknowledged', 'stage', 'reason']);
  for (const key of Object.keys(item)) assert.ok(allowed.has(key), `不允许的字段：${key}`);
  const serialized = JSON.stringify(listed);
  for (const forbidden of [SCOPE.key, SCOPE.userId, '朋友', '帮我提醒吃饭', '去吃饭', 'scheduled.json', 'idempotencyKey', 'receipt', 'history', 'lastError']) {
    assert.equal(serialized.includes(forbidden), false, `序列化结果不应包含：${forbidden}`);
  }
  loop.close();
});

test('status / task_id 过滤与非法过滤值', (t) => {
  const { loop } = realLoop(t);
  const first = loop.scheduleTask(reminderInput({ topic: '甲' }), 60_000);
  const second = loop.scheduleTask(reminderInput({ topic: '乙' }), 120_000);
  const admin = createReminderAdmin({ loop, scope: SCOPE });

  assert.equal(admin.list({ status: 'active' }).count, 2);
  assert.equal(admin.list({ status: 'history' }).count, 0);
  assert.equal(admin.list({ status: 'sent' }).count, 0);
  const only = admin.list({ task_id: first.taskId });
  assert.equal(only.count, 1);
  assert.equal(only.reminders[0].taskId, first.taskId);
  assert.equal(admin.list({ task_id: second.taskId }).reminders[0].title, '乙');
  assert.equal(admin.list({ task_id: 'nope' }).count, 0);

  const invalid = admin.list({ status: 'whatever' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, REMINDER_ADMIN_ERRORS.invalidFilter);
  loop.close();
});

test('列表有硬上限：默认 10、最多 20，truncated 如实报告', (t) => {
  const { loop } = realLoop(t, { maxScheduled: 64 });
  for (let index = 0; index < 12; index += 1) {
    assert.equal(loop.scheduleTask(reminderInput({ topic: `事项${index + 1}` }), 60_000 + index * 1000).ok, true);
  }
  const admin = createReminderAdmin({ loop, scope: SCOPE });

  const byDefault = admin.list();
  assert.equal(byDefault.limit, REMINDER_LIST_DEFAULT_LIMIT);
  assert.equal(byDefault.count, 10);
  assert.equal(byDefault.total, 12);
  assert.equal(byDefault.truncated, true);
  assert.equal(byDefault.reminders.length, 10);

  const capped = admin.list({ limit: 999 });
  assert.equal(capped.limit, REMINDER_LIST_MAX_LIMIT);
  assert.equal(capped.reminders.length, 12, '总数不足上限时如实返回全部');

  assert.equal(admin.list({ limit: 2 }).count, 2);
  assert.equal(admin.list({ limit: 0 }).limit, REMINDER_LIST_DEFAULT_LIMIT, '非法 limit 回落到默认值');
  assert.equal(admin.list({ limit: '3' }).count, 3);
  assert.equal(admin.list({ limit: -5 }).count, 10);
  loop.close();
});

test('排序稳定：活动任务按到期时间正序，历史按到期时间倒序', () => {
  const records = [
    record({ taskId: 'task-late', dueAt: Date.parse('2026-10-30T03:00:00.000Z') }),
    record({ taskId: 'task-early', dueAt: Date.parse('2026-10-30T01:00:00.000Z') }),
    record({
      taskId: 'task-history-old',
      status: 'sent',
      dueAt: Date.parse('2026-10-29T01:00:00.000Z'),
      finishedAt: '2026-10-29T01:00:01.000Z',
    }),
    record({
      taskId: 'task-history-new',
      status: 'failed',
      dueAt: Date.parse('2026-10-30T00:00:00.000Z'),
      finishedAt: '2026-10-30T00:00:01.000Z',
    }),
  ];
  const admin = createReminderAdmin({ loop: stubLoop(records), scope: SCOPE });
  const listed = admin.list();
  assert.deepEqual(listed.reminders.map((item) => item.taskId), [
    'task-early', 'task-late', 'task-history-new', 'task-history-old',
  ]);
  assert.deepEqual(listed.reminders.map((item) => item.stage), ['active', 'active', 'history', 'history']);
});

test('落盘失败后，换一个"新一轮"的适配器重复取消，仍然如实报失败而不是已持久化', () => {
  // 模拟：cancelTask 内存里已变成 canceled，但写盘失败（persisted=false）。
  let canceledRecord = null;
  const writes = [];
  const loop = {
    taskStates: () => (canceledRecord ? [canceledRecord] : [record({ taskId: 'task-unsure' })]),
    cancelTask: (taskId) => {
      writes.push(taskId);
      canceledRecord = record({ taskId, status: 'canceled', reason: 'canceled-by-user' });
      return { ok: true, taskId, status: 'canceled', previous: 'queued', persisted: false };
    },
    scheduledDiagnostics: () => [{ code: 'record-write-failed', taskId: 'task-unsure', status: 'canceled' }],
  };

  const firstTurn = createReminderAdmin({ loop, scope: SCOPE });
  const first = firstTurn.cancel({ task_id: 'task-unsure' });
  assert.equal(first.ok, false);
  assert.equal(first.error, REMINDER_ADMIN_ERRORS.storeFailed);
  assert.equal(first.persisted, false);
  assert.equal(writes.length, 1);

  // 关键回归：适配器是每轮新建的。新一轮重复取消不能因为内存状态已是 canceled 就谎称成功。
  const secondTurn = createReminderAdmin({ loop, scope: SCOPE });
  const second = secondTurn.cancel({ task_id: 'task-unsure' });
  assert.equal(second.ok, false, '落盘没成功就不能报成功');
  assert.equal(second.error, REMINDER_ADMIN_ERRORS.storeFailed);
  assert.equal(second.persisted, false);
  assert.equal(second.status, 'canceled', '状态照实说是 canceled，但不宣称已持久化');
  assert.equal(writes.length, 1, '重复取消不再触发新的写盘/取消');
});

test('持久化成功后的重复取消仍是幂等成功（跨适配器）', (t) => {
  const { loop } = realLoop(t);
  const created = loop.scheduleTask(reminderInput(), 600_000);
  const first = createReminderAdmin({ loop, scope: SCOPE }).cancel({ task_id: created.taskId });
  assert.equal(first.ok, true);
  assert.equal(first.persisted, true);

  const second = createReminderAdmin({ loop, scope: SCOPE }).cancel({ task_id: created.taskId });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyCanceled, true);
  assert.equal(second.persisted, true);
  loop.close();
});

test('从既有台账恢复出来的 canceled 记录照旧幂等成功（不需要进程内记忆）', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'scheduled.json');
  const first = realLoop(t, { scheduledFile: file });
  const created = first.loop.scheduleTask(reminderInput(), 600_000);
  assert.equal(createReminderAdmin({ loop: first.loop, scope: SCOPE }).cancel({ task_id: created.taskId }).ok, true);
  first.loop.close();

  // 全新进程内对象：只有台账里的墓碑，没有任何进程内记忆。
  const second = realLoop(t, { scheduledFile: file });
  const again = createReminderAdmin({ loop: second.loop, scope: SCOPE }).cancel({ task_id: created.taskId });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyCanceled, true);
  assert.equal(again.persisted, true);
  second.loop.close();
});

test('诊断里没有写盘失败时才把 canceled 当已持久化；persisted 未给出不算成功', () => {
  const recordCanceled = record({ taskId: 'task-legacy', status: 'canceled' });
  const cleanLoop = {
    taskStates: () => [recordCanceled],
    cancelTask: () => { throw new Error('不应该再调用 cancelTask'); },
    scheduledDiagnostics: () => [],
  };
  const clean = createReminderAdmin({ loop: cleanLoop, scope: SCOPE }).cancel({ task_id: 'task-legacy' });
  assert.equal(clean.ok, true);
  assert.equal(clean.persisted, true);

  // cancelTask 没给 persisted（undefined）→ 不能当成"已验证持久化"。
  let state = record({ taskId: 'task-undefined' });
  const undefinedLoop = {
    taskStates: () => [state],
    cancelTask: (taskId) => {
      state = record({ taskId, status: 'canceled' });
      return { ok: true, taskId, status: 'canceled' };
    },
    scheduledDiagnostics: () => [],
  };
  const first = createReminderAdmin({ loop: undefinedLoop, scope: SCOPE }).cancel({ task_id: 'task-undefined' });
  assert.equal(first.ok, false);
  assert.equal(first.error, REMINDER_ADMIN_ERRORS.storeFailed);
  const second = createReminderAdmin({ loop: undefinedLoop, scope: SCOPE }).cancel({ task_id: 'task-undefined' });
  assert.equal(second.ok, false, 'undefined 不能被当成已验证成功');
  assert.equal(second.persisted, false);
});

test('作用域只认当前私聊的本人提醒：别人的会话、主动回访、非提醒任务都看不见', () => {
  const records = [
    record({ taskId: 'mine' }),
    record({ taskId: 'other-key', key: 'private:someone-else' }),
    record({ taskId: 'other-user', input: reminderInput({ userId: 'other-user' }) }),
    record({ taskId: 'proactive', input: reminderInput({ intent: 'follow-up', proactive: true }) }),
    record({ taskId: 'not-scheduled', input: reminderInput({ kind: 'note' }) }),
    { taskId: 'broken', key: SCOPE.key, status: 'queued', dueAt: 1 },
  ];
  const loop = stubLoop(records);
  const admin = createReminderAdmin({ loop, scope: SCOPE });
  const listed = admin.list();
  assert.deepEqual(listed.reminders.map((item) => item.taskId), ['mine']);

  // 别人的、主动回访的、不存在的 id 一律中性 not-found，且不会真的去取消。
  for (const taskId of ['other-key', 'other-user', 'proactive', 'not-scheduled', 'broken', 'nope']) {
    const result = admin.cancel({ task_id: taskId });
    assert.equal(result.ok, false);
    assert.equal(result.error, REMINDER_ADMIN_ERRORS.notFound);
    assert.equal(result.status, undefined, '不泄露别人的状态');
  }
  assert.deepEqual(loop.calls, [], '跨作用域取消不能调用 cancelTask');
});

// ── 取消：幂等、状态保护、诚实失败 ─────────────────────────────

test('取消活动提醒：真实 loop 落盘为 canceled，并出现在历史里', (t) => {
  const { loop } = realLoop(t);
  const created = loop.scheduleTask(reminderInput(), 600_000);
  const admin = createReminderAdmin({ loop, scope: SCOPE });

  const canceled = admin.cancel({ task_id: created.taskId });
  assert.equal(canceled.ok, true);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.outcome, 'canceled');
  assert.equal(canceled.alreadyCanceled, false);
  assert.equal(canceled.persisted, true);

  assert.equal(loop.taskRecord(created.taskId).status, 'canceled');
  assert.deepEqual(loop.scheduledTasks(), [], '取消后不再待触发');

  const listed = admin.list();
  assert.equal(listed.reminders[0].stage, 'history');
  assert.equal(listed.reminders[0].outcome, 'canceled');
  assert.equal(listed.reminders[0].reason, '你取消的');
  assert.equal(admin.list({ status: 'active' }).count, 0);
  loop.close();
});

test('重复取消是同一条的幂等结果，不谎称又取消了一次', (t) => {
  const { loop } = realLoop(t);
  const created = loop.scheduleTask(reminderInput(), 600_000);
  const admin = createReminderAdmin({ loop, scope: SCOPE });
  assert.equal(admin.cancel({ task_id: created.taskId }).alreadyCanceled, false);

  const again = admin.cancel({ task_id: created.taskId });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyCanceled, true);
  assert.equal(again.status, 'canceled');
  loop.close();
});

test('已经触发或已经结束的提醒不能被取消，状态原样保留', () => {
  const statuses = ['processing', 'delivery_pending', 'unknown', 'sent', 'partial', 'failed', 'expired'];
  for (const status of statuses) {
    const loop = stubLoop([record({ taskId: 'task-x', status })]);
    const admin = createReminderAdmin({ loop, scope: SCOPE });
    const result = admin.cancel({ task_id: 'task-x' });
    assert.equal(result.ok, false, `${status} 不应被取消`);
    assert.equal(result.error, REMINDER_ADMIN_ERRORS.notCancelable);
    assert.equal(result.status, status);
    assert.deepEqual(loop.calls, [], `${status} 不应调用 cancelTask`);
  }
});

test('task_id 缺失、空串、超长或非字符串都拒绝：不做隐式最近一条选择', () => {
  const loop = stubLoop([record()]);
  const admin = createReminderAdmin({ loop, scope: SCOPE });
  // 没给 / 空串 → 需要 task_id；给了但格式非法 → 明确非法，绝不当成"没给"。
  for (const args of [{}, { task_id: '' }, { task_id: '   ' }]) {
    const result = admin.cancel(args);
    assert.equal(result.ok, false);
    assert.equal(result.error, REMINDER_ADMIN_ERRORS.taskIdRequired);
  }
  for (const args of [{ task_id: 42 }, { task_id: 'x'.repeat(200) }, { task_id: {} }]) {
    const result = admin.cancel(args);
    assert.equal(result.ok, false);
    assert.equal(result.error, REMINDER_ADMIN_ERRORS.invalidTaskId);
  }
  assert.deepEqual(loop.calls, []);
});

test('列表收到非法 task_id 时报错，绝不把查询放大成全部任务', (t) => {
  const { loop } = realLoop(t);
  assert.equal(loop.scheduleTask(reminderInput({ topic: '甲' }), 60_000).ok, true);
  assert.equal(loop.scheduleTask(reminderInput({ topic: '乙' }), 120_000).ok, true);
  const admin = createReminderAdmin({ loop, scope: SCOPE });

  for (const bad of [{ task_id: 42 }, { task_id: 'x'.repeat(200) }, { task_id: { a: 1 } }, { task_id: [] }]) {
    const listed = admin.list(bad);
    assert.equal(listed.ok, false, JSON.stringify(bad));
    assert.equal(listed.error, REMINDER_ADMIN_ERRORS.invalidTaskId);
    assert.equal(listed.reminders, undefined, '报错时不能顺手返回全部任务');
  }
  // 合法的过滤仍然照常工作。
  assert.equal(admin.list({ task_id: 'nope' }).count, 0);
  assert.equal(admin.list({}).count, 2);
  loop.close();
});

test('显式给了空/空白的 task_id 也算非法：不能悄悄退化成"列出全部"', (t) => {
  // 非空 fixture：如果发生"放大"，返回条数会立刻从 0/报错变成 2，测试就能抓到。
  const { loop } = realLoop(t);
  assert.equal(loop.scheduleTask(reminderInput({ topic: '甲' }), 60_000).ok, true);
  assert.equal(loop.scheduleTask(reminderInput({ topic: '乙' }), 120_000).ok, true);
  const admin = createReminderAdmin({ loop, scope: SCOPE });

  const suppliedInvalid = [
    { task_id: null },
    { task_id: '' },
    { task_id: '   ' },
    { task_id: '\t\n ' },
    { taskId: null },
    { taskId: '' },
    { taskId: '  ' },
    { task_id: null, taskId: null },
  ];
  for (const bad of suppliedInvalid) {
    const listed = admin.list(bad);
    assert.equal(listed.ok, false, `不该放行：${JSON.stringify(bad)}`);
    assert.equal(listed.error, REMINDER_ADMIN_ERRORS.invalidTaskId, JSON.stringify(bad));
    assert.equal(listed.reminders, undefined, '报错时不能返回任何提醒');
    assert.equal(listed.count, undefined, '报错时不能报条数');
  }

  // 省略过滤（含无参、空对象、只给别的字段）仍然列出本会话的全部提醒。
  for (const omitted of [undefined, {}, null, { status: 'all' }, { limit: 5 }]) {
    const listed = admin.list(omitted);
    assert.equal(listed.ok, true, `省略过滤应正常：${JSON.stringify(omitted)}`);
    assert.equal(listed.count, 2, JSON.stringify(omitted));
  }
  // 下划线/驼峰两种写法都支持，且都按"精确匹配"工作。
  const firstTaskId = admin.list({}).reminders[0].taskId;
  assert.equal(admin.list({ task_id: firstTaskId }).count, 1);
  assert.equal(admin.list({ taskId: firstTaskId }).count, 1);
  loop.close();
});

test('取消的缺 id 语义保持不变：空白/缺失仍是 task-id-required，不是 invalid-task-id', (t) => {
  const { loop } = realLoop(t);
  assert.equal(loop.scheduleTask(reminderInput(), 60_000).ok, true);
  const admin = createReminderAdmin({ loop, scope: SCOPE });

  for (const args of [{}, { task_id: null }, { task_id: '' }, { task_id: '   ' }]) {
    const result = admin.cancel(args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error, REMINDER_ADMIN_ERRORS.taskIdRequired, JSON.stringify(args));
  }
  loop.close();
});

test('损坏/越界的到期时间安全降级为 null，不抛错', () => {
  const records = [
    record({ taskId: 'huge', dueAt: 1e20 }),
    record({ taskId: 'nan', dueAt: Number.NaN }),
    record({ taskId: 'text', dueAt: 'not-a-date' }),
    record({ taskId: 'null', dueAt: null }),
    record({ taskId: 'ok', dueAt: Date.parse('2026-10-30T01:00:00.000Z') }),
  ];
  const admin = createReminderAdmin({ loop: stubLoop(records), scope: SCOPE });
  const listed = admin.list({ limit: 20 });
  assert.equal(listed.ok, true, '单条坏数据不能让整个列表失败');
  const byId = new Map(listed.reminders.map((item) => [item.taskId, item]));
  for (const taskId of ['huge', 'nan', 'text', 'null']) {
    assert.equal(byId.get(taskId).dueAt, null, `${taskId} 的到期时间应降级为 null`);
  }
  assert.equal(byId.get('ok').dueAt, '2026-10-30T01:00:00.000Z');
});

test('标题只取用户给的提醒标题/主题，不再回退到原始输入正文', () => {
  const records = [
    record({ taskId: 'topic', input: reminderInput({ topic: '交作业', text: '提醒的原话正文' }) }),
    record({ taskId: 'title', input: reminderInput({ topic: undefined, title: '喝水' }) }),
    record({ taskId: 'raw-only', input: reminderInput({ topic: undefined, title: undefined }) }),
  ];
  const admin = createReminderAdmin({ loop: stubLoop(records), scope: SCOPE });
  const byId = new Map(admin.list().reminders.map((item) => [item.taskId, item]));
  assert.equal(byId.get('topic').title, '交作业');
  assert.equal(byId.get('title').title, '喝水');
  assert.equal(byId.get('raw-only').title, '', '没有主题时留空，不搬运原文');
  assert.equal(JSON.stringify(admin.list()).includes('提醒的原话正文'), false);
});

test('落盘失败时如实报告失败，不谎称永久取消成功', () => {
  const loop = stubLoop([record({ taskId: 'task-store' })], {
    cancelTask: () => ({ ok: true, taskId: 'task-store', status: 'canceled', persisted: false }),
  });
  const admin = createReminderAdmin({ loop, scope: SCOPE });
  const result = admin.cancel({ task_id: 'task-store' });
  assert.equal(result.ok, false);
  assert.equal(result.error, REMINDER_ADMIN_ERRORS.storeFailed);
  assert.equal(result.persisted, false);
  assert.equal(loop.calls.length, 1);
});

test('cancelTask 返回未知任务时按 not-found 处理，不猜原因', () => {
  const loop = stubLoop([record({ taskId: 'task-race' })], {
    cancelTask: () => ({ ok: false, reason: 'unknown-task' }),
  });
  const admin = createReminderAdmin({ loop, scope: SCOPE });
  assert.equal(admin.cancel({ task_id: 'task-race' }).error, REMINDER_ADMIN_ERRORS.notFound);
});

// ── 状态诚实性：unknown 永远不是「已发送」 ──────────────────────

test('unknown 的提醒显示为未确认；sent 只说平台回执收到，绝不表达"已读/已送达"', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'scheduled.json');
  const { loop } = realLoop(t, { scheduledFile: file });

  const sentTask = loop.scheduleTask(reminderInput({ topic: '已发' }), 600_000);
  const unknownTask = loop.scheduleTask(reminderInput({ topic: '未知' }), 600_000);
  assert.equal(loop.recordTaskOutcome(sentTask.taskId, { status: 'sent' }).ok, true);
  assert.equal(loop.recordTaskOutcome(unknownTask.taskId, { status: 'unknown' }).ok, true);

  const admin = createReminderAdmin({ loop, scope: SCOPE });
  const listed = admin.list({ status: 'history' });
  const byId = new Map(listed.reminders.map((item) => [item.taskId, item]));
  assert.equal(byId.get(sentTask.taskId).outcome, 'acknowledged');
  assert.equal(byId.get(sentTask.taskId).acknowledged, true);
  assert.equal(byId.get(unknownTask.taskId).outcome, 'unconfirmed');
  assert.equal(byId.get(unknownTask.taskId).acknowledged, false);
  assert.equal(JSON.stringify(byId.get(unknownTask.taskId)).includes('acknowledged":true'), false);
  // 公开词汇里不出现任何"已读 / 已送达"的说法。
  assert.equal(/已读|delivered/.test(JSON.stringify(listed)), false);
  loop.close();
});

test('取消后的提醒不会在重启时复活，也不会重新排队', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'scheduled.json');
  const first = realLoop(t, { scheduledFile: file });
  const created = first.loop.scheduleTask(reminderInput(), 600_000);
  assert.equal(createReminderAdmin({ loop: first.loop, scope: SCOPE }).cancel({ task_id: created.taskId }).ok, true);
  first.loop.close();

  // 重启：同一个持久化文件重新构造 loop。
  const second = realLoop(t, { scheduledFile: file });
  assert.deepEqual(second.loop.scheduledTasks(), [], '取消的任务不会被普通恢复复活');
  assert.equal(second.loop.taskRecord(created.taskId).status, 'canceled');
  assert.deepEqual(AgentLoop.readScheduledFile(file), [], '活动任务文件里不再有它');

  const listed = createReminderAdmin({ loop: second.loop, scope: SCOPE }).list();
  assert.equal(listed.reminders[0].taskId, created.taskId);
  assert.equal(listed.reminders[0].outcome, 'canceled');
  // 重启后再取消一次仍然是幂等结果，不会重新触发。
  const again = createReminderAdmin({ loop: second.loop, scope: SCOPE }).cancel({ task_id: created.taskId });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyCanceled, true);
  second.loop.close();
});

// ── 可用性、原因白名单与分发 ────────────────────────────────────

test('缺少可信作用域或宿主能力不足时明确不可用，而不是瞎猜', () => {
  const noScope = createReminderAdmin({ loop: stubLoop([record()]) });
  assert.equal(noScope.available, false);
  assert.equal(noScope.list().error, REMINDER_ADMIN_ERRORS.unavailable);
  assert.equal(noScope.cancel({ task_id: 'task-1' }).error, REMINDER_ADMIN_ERRORS.unavailable);

  const noUser = createReminderAdmin({ loop: stubLoop([record()]), scope: { key: SCOPE.key } });
  assert.equal(noUser.available, false);

  const noLoopCaps = createReminderAdmin({ loop: { taskStates: () => [] }, scope: SCOPE });
  assert.equal(noLoopCaps.available, false);
  assert.equal(noLoopCaps.list().error, REMINDER_ADMIN_ERRORS.unavailable);
});

test('未知原因码不外泄，只放行白名单里的安全说明', () => {
  const records = [
    record({ taskId: 'a', status: 'canceled', reason: 'canceled-by-user' }),
    record({ taskId: 'b', status: 'failed', reason: 'internal-store-path-/tmp/x' }),
    record({ taskId: 'c', status: 'expired', reason: 'overdue-beyond-window' }),
  ];
  const admin = createReminderAdmin({ loop: stubLoop(records), scope: SCOPE });
  const byId = new Map(admin.list().reminders.map((item) => [item.taskId, item]));
  assert.equal(byId.get('a').reason, '你取消的');
  assert.equal(byId.get('b').reason, undefined);
  assert.equal(byId.get('c').reason, '超过时限没发出去');
  assert.equal(JSON.stringify(admin.list()).includes('/tmp/x'), false);
});

test('execute 分发两个工具，未知工具明确报错', () => {
  const loop = stubLoop([record({ taskId: 'task-1' })]);
  const admin = createReminderAdmin({ loop, scope: SCOPE });
  assert.equal(admin.execute('schedule_list', {}).ok, true);
  assert.equal(admin.execute('schedule_cancel', { task_id: 'task-1' }).ok, true);
  const unknown = admin.execute('schedule_create', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown-tool');
  assert.equal(admin.execute('schedule_cancel', {}).error, REMINDER_ADMIN_ERRORS.taskIdRequired);
});
