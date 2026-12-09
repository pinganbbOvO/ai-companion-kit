// 跨重启回访状态 + A4/A5 可靠性契约（S1/T5 · C08/A4/A5/B32）离线验收。
//
// 覆盖：
//   a. buildFollowupState 从 turns.jsonl + 任务台账重建：重启后 sentFollowups / pendingFollowups /
//      lastUserMessageAt / refused 仍然一致；日上限与冷却继续生效
//   b. 不制造第二事实源：buildFollowupState 只读 Memory + AgentLoop，不新建/改写任何状态文件
//   c. A4 离线恢复：逐条恢复、保留原定 dueAt 与 lateByMs、24h 过期、主动回访过期即取消、不合并
//   d. A4 触发：离线到期任务只触发一次，task 元数据带着原 dueAt/lateByMs
//   e. A5 unknown 不自动重发；已确认/已失败/已跳过的分段不查询、不重试
//   f. A5 查询确认存在 → 记 sent 且不重试；查询确认不存在才允许一次有限重试
//   g. A5 终态取消不复活；unknown 结果不会在重启后变成自动重发
//
// 全部离线：临时目录 + 合成输入；不读生产 data/、不连 OneBot、不调模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Memory } from '../../../packages/companion/src/memory.js';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import { decideFollowup } from '../../../packages/companion/src/followup-policy.js';
import {
  buildFollowupState,
  createTurnJournal,
  reconcileUnknownDelivery,
  reconcileTaskDelivery,
  RECONCILIATION_EVENT_TYPE,
} from '../qq.js';

const OWNER = 'owner-1';
const KEY = `private:${OWNER}`;
const DAY_MS = 24 * 60 * 60 * 1000;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-followup-restart-'));
}

function createLoop(dir, { onTurn = async () => {}, expireAfterMs = DAY_MS, proactiveExpireAfterMs = 0 } = {}) {
  return new AgentLoop({
    scheduledFile: path.join(dir, 'scheduled.json'),
    key: KEY,
    onTurn,
    expireAfterMs,
    proactiveExpireAfterMs,
  });
}

/** 让恢复时挂上的 setTimeout(0) 定时器真正跑到，再等 loop 空闲。 */
async function settleLoop(loop) {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await loop.whenIdle();
}

function reminderInput(overrides = {}) {
  return {
    kind: 'scheduled',
    intent: 'reminder',
    proactive: false,
    key: KEY,
    userId: OWNER,
    name: '主人',
    text: '喝水',
    topic: '喝水',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function followupInput(overrides = {}) {
  return reminderInput({
    intent: 'follow-up',
    proactive: true,
    text: '面试',
    topic: '面试',
    sourceText: '最近有个面试还没结果',
    ...overrides,
  });
}

// ── a/b. 回访状态跨重启 ────────────────────────────────────────────

test('follow-up basis, daily cap and cooldown are rebuilt from turns + task ledger across a restart', async () => {
  const dir = tempDir();
  const memory1 = new Memory({ dir });
  // 一条用户消息（lastUserMessageAt）+ 一条已经发出的主动回访（日上限/冷却依据）。
  memory1.logTurn({ where: KEY, who: '主人', userId: OWNER, text: '最近有个面试还没结果', reply: '' });
  memory1.logTurn({
    where: KEY,
    who: '主人',
    userId: OWNER,
    text: '',
    reply: '上次那个面试有消息了吗？',
    kind: 'proactive-followup',
    intent: 'follow-up',
    topic: '面试',
  });
  const loop1 = createLoop(dir);
  const scheduled = loop1.schedule(followupInput(), 60_000);
  assert.ok(scheduled);
  const state1 = buildFollowupState(memory1, loop1, OWNER);
  assert.equal(state1.sentFollowups.length, 1);
  assert.equal(state1.sentFollowups[0].topic, '面试');
  assert.equal(state1.pendingFollowups.length, 1);
  assert.equal(state1.pendingFollowups[0].topic, '面试');
  assert.equal(Number.isFinite(state1.lastUserMessageAt), true);
  assert.equal(state1.refused, false);

  const candidate = { intent: 'follow-up', sourceText: '最近有个面试还没结果', topic: '面试', createdAt: new Date().toISOString() };
  const capped = decideFollowup({
    phase: 'send', now: new Date(), candidate, state: state1, config: { enabled: true, maxPerDay: 1, cooldownMs: 0 },
  });
  assert.equal(capped.eligible, false);
  assert.equal(capped.reason, 'daily-cap');
  const cooled = decideFollowup({
    phase: 'send', now: new Date(), candidate, state: state1, config: { enabled: true, maxPerDay: 5, cooldownMs: DAY_MS },
  });
  assert.equal(cooled.eligible, false);
  assert.equal(cooled.reason, 'cooldown');

  await loop1.close();

  // 重启：新的 Memory + 新的 AgentLoop，读同一个 dataDir / 任务文件。
  const memory2 = new Memory({ dir });
  const loop2 = createLoop(dir);
  try {
    const state2 = buildFollowupState(memory2, loop2, OWNER);
    assert.deepEqual(state2.sentFollowups, state1.sentFollowups);
    assert.deepEqual(state2.pendingFollowups, state1.pendingFollowups);
    assert.equal(state2.lastUserMessageAt, state1.lastUserMessageAt);
    assert.equal(state2.refused, false);

    const cappedAfter = decideFollowup({
      phase: 'send', now: new Date(), candidate, state: state2, config: { enabled: true, maxPerDay: 1, cooldownMs: 0 },
    });
    assert.equal(cappedAfter.reason, 'daily-cap', '日上限跨重启仍生效');
    const cooledAfter = decideFollowup({
      phase: 'send', now: new Date(), candidate, state: state2, config: { enabled: true, maxPerDay: 5, cooldownMs: DAY_MS },
    });
    assert.equal(cooledAfter.reason, 'cooldown', '冷却跨重启仍生效');

    // 明确拒绝也要跨重启保留。
    memory2.logTurn({ where: KEY, who: '主人', userId: OWNER, text: '先别找我了', reply: '', kind: 'followup-refusal' });
    const refused = buildFollowupState(memory2, loop2, OWNER);
    assert.equal(refused.refused, true);
    assert.equal(decideFollowup({
      phase: 'send', now: new Date(), candidate, state: refused, config: { enabled: true, maxPerDay: 5, cooldownMs: 0 },
    }).reason, 'user-refused');
  } finally {
    await loop2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildFollowupState is read-only and does not create a second source of truth', () => {
  const dir = tempDir();
  const memory = new Memory({ dir });
  memory.logTurn({ where: KEY, who: '主人', userId: OWNER, text: '在吗', reply: '' });
  const loop = createLoop(dir);
  try {
    const before = fs.readdirSync(dir).sort();
    const beforeTurns = fs.readFileSync(path.join(dir, 'turns.jsonl'), 'utf8');
    buildFollowupState(memory, loop, OWNER);
    buildFollowupState(memory, loop, OWNER);
    const after = fs.readdirSync(dir).sort();
    assert.deepEqual(after, before, '重建状态不写任何新文件');
    assert.equal(fs.readFileSync(path.join(dir, 'turns.jsonl'), 'utf8'), beforeTurns, '不追加/改写对话流');
    for (const forbidden of ['followup-state.json', 'presence-qq-state.json', 'followup.json']) {
      assert.equal(fs.existsSync(path.join(dir, forbidden)), false, forbidden);
    }
    assert.deepEqual(Object.keys(buildFollowupState(memory, loop, OWNER)).sort(), [
      'lastUserMessageAt', 'pendingFollowups', 'refused', 'sentFollowups',
    ]);
  } finally {
    loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── c/d. A4 离线恢复 ───────────────────────────────────────────────

test('offline recovery keeps dueAt/lateByMs, expires after 24h and never merges reminders', async () => {
  const dir = tempDir();
  const now = Date.now();
  const dueTask = {
    taskId: 'task-due',
    id: 'task-due',
    key: KEY,
    status: 'queued',
    input: reminderInput({ text: '喝水', topic: '喝水' }),
    target: 'next-turn',
    dueAt: now - 60 * 60 * 1000,
    attempt: 0,
    firedAt: null,
    lateByMs: null,
    createdAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
  };
  const expiredTask = {
    taskId: 'task-expired',
    id: 'task-expired',
    key: KEY,
    status: 'queued',
    input: reminderInput({ text: '交作业', topic: '交作业' }),
    target: 'next-turn',
    dueAt: now - 25 * 60 * 60 * 1000,
    attempt: 0,
    firedAt: null,
    lateByMs: null,
    createdAt: new Date(now - 30 * 60 * 60 * 1000).toISOString(),
  };
  const proactiveTask = {
    taskId: 'task-proactive',
    id: 'task-proactive',
    key: KEY,
    status: 'queued',
    input: followupInput(),
    target: 'next-turn',
    dueAt: now - 60 * 1000,
    attempt: 0,
    firedAt: null,
    lateByMs: null,
    createdAt: new Date(now - 10 * 60 * 1000).toISOString(),
  };
  fs.writeFileSync(path.join(dir, 'scheduled.json'), JSON.stringify([dueTask, expiredTask, proactiveTask]));

  const turns = [];
  const loop = createLoop(dir, {
    onTurn: async (batch, meta) => { turns.push({ batch, meta }); },
  });
  try {
    // 构造时同步完成恢复；先在不触发定时器之前检查分类结果。
    const due = loop.taskRecord('task-due');
    assert.equal(due.status, 'due');
    assert.equal(due.dueAt, dueTask.dueAt, '保留原定 dueAt');
    assert.equal(due.target, 'next-turn');
    assert.ok(due.lateByMs >= 60 * 60 * 1000 - 2000, 'lateByMs 按离线时长计算');
    const expired = loop.taskRecord('task-expired');
    assert.equal(expired.status, 'expired');
    assert.equal(expired.reason, 'overdue-beyond-window');
    const proactive = loop.taskRecord('task-proactive');
    assert.equal(proactive.status, 'canceled', '主动回访过期即取消');
    assert.equal(proactive.reason, 'proactive-overdue');
    // 不合并：三条任务各自保留独立记录。
    assert.equal(loop.taskStates().length, 3);
    assert.deepEqual(loop.scheduledTasks().map((task) => task.taskId), ['task-due']);

    // 离线到期任务只触发一次，并带着原定 dueAt / lateByMs 进 onTurn。
    await settleLoop(loop);
    assert.equal(turns.length, 1, '只触发一次，不重复');
    assert.equal(turns[0].meta.task.taskId, 'task-due');
    assert.equal(turns[0].meta.task.dueAt, dueTask.dueAt);
    assert.ok(turns[0].meta.task.lateByMs >= 60 * 60 * 1000 - 2000);
    assert.equal(loop.taskRecord('task-due').status, 'delivery_pending', '没拿到投递回执就停在待确认');
  } finally {
    await loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a due task is not fired twice after a restart', async () => {
  const dir = tempDir();
  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'scheduled.json'), JSON.stringify([{
    taskId: 'task-once',
    id: 'task-once',
    key: KEY,
    status: 'queued',
    input: reminderInput(),
    target: 'next-turn',
    dueAt: now - 1000,
    attempt: 0,
    firedAt: null,
    lateByMs: null,
    createdAt: new Date(now - 5000).toISOString(),
  }]));
  const turns = [];
  const first = createLoop(dir, { onTurn: async (batch, meta) => { turns.push(meta.task?.taskId); } });
  await settleLoop(first);
  await first.close();
  assert.deepEqual(turns, ['task-once']);
  // 重启：已触发的任务进台账（delivery_pending），不会被当成新任务再发一次。
  const second = createLoop(dir, { onTurn: async (batch, meta) => { turns.push(meta.task?.taskId); } });
  try {
    await settleLoop(second);
    assert.deepEqual(turns, ['task-once'], '重启不重复触发');
    assert.equal(second.scheduledTasks().length, 0);
    assert.equal(second.pendingTasks().some((task) => task.taskId === 'task-once'), true);
  } finally {
    await second.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── e/f. A5 unknown 不自动重发 / 已确认不重发 ──────────────────────

test('unknown segments are never auto-resent and confirmed segments are never re-queried', async () => {
  const journal = createTurnJournal({});
  const calls = { query: [], retry: [] };
  const receipts = [
    { index: 0, text: '已确认', status: 'sent', messageId: 'm-1' },
    { index: 1, text: '平台受理', status: 'accepted', messageId: '' },
    { index: 2, text: '明确失败', status: 'failed', messageId: 'm-2' },
    { index: 3, text: '没尝试', status: 'skipped', messageId: '' },
    { index: 4, text: '未知无 id', status: 'unknown', messageId: '' },
  ];
  const result = await reconcileTaskDelivery({
    taskId: 'task-unknown',
    receipts,
    journal,
    query: async (messageId) => { calls.query.push(messageId); return { status: 'not-found' }; },
    retry: async () => { calls.retry.push('retry'); return { ok: true, data: { data: { message_id: 'm-3' } } }; },
  });
  assert.deepEqual(calls.query, [], '没有 messageId 的 unknown 不查询');
  assert.deepEqual(calls.retry, [], '没有 messageId 的 unknown 不重试');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.needsUserDecision, true);
  assert.equal(result.receipts.find((receipt) => receipt.index === 4).status, 'unknown');
  assert.equal(result.receipts.find((receipt) => receipt.index === 0).status, 'sent');
  const event = journal.events.find((entry) => entry.type === RECONCILIATION_EVENT_TYPE);
  assert.equal(event.outcome, 'unknown');
  assert.equal(event.queried, 0);
  assert.equal(event.retried, 0);
});

test('query-confirmed unknown becomes sent without any retry; not-found allows exactly one retry', async () => {
  const confirmedReceipts = [{ index: 0, text: '未知', status: 'unknown', messageId: 'm-9' }];
  const confirmed = await reconcileUnknownDelivery({
    receipts: confirmedReceipts,
    query: async () => ({ status: 'confirmed', messageId: 'm-9' }),
    retry: async () => { throw new Error('不该重试'); },
  });
  assert.equal(confirmed.delivery.outcome, 'sent');
  assert.equal(confirmed.receipts[0].status, 'sent');
  assert.equal(confirmed.receipts[0].reason, 'confirmed');
  assert.equal(confirmed.receipts[0].retryCount, 0);
  assert.equal(confirmed.needsUserDecision, false);

  const retryReceipts = [{ index: 0, text: '未知', status: 'unknown', messageId: 'm-10' }];
  let retries = 0;
  const retried = await reconcileUnknownDelivery({
    receipts: retryReceipts,
    query: async () => ({ status: 'not-found' }),
    retry: async () => { retries += 1; return { ok: true, data: { data: { message_id: 'm-11' } } }; },
    maxRetries: 1,
  });
  assert.equal(retries, 1);
  assert.equal(retried.receipts[0].status, 'sent');
  assert.equal(retried.receipts[0].reason, 'retried');
  assert.equal(retried.receipts[0].retryCount, 1);

  // 幂等：同一批原始回执再对账一次，不重复查询/重试。
  const second = await reconcileUnknownDelivery({
    receipts: retryReceipts,
    query: async () => { throw new Error('不该再查询'); },
    retry: async () => { throw new Error('不该再重试'); },
  });
  assert.equal(retries, 1);
  assert.equal(second.receipts[0].status, 'sent');
});

test('a query that stays unknown keeps the segment unknown and never retries', async () => {
  let retries = 0;
  const result = await reconcileUnknownDelivery({
    receipts: [{ index: 0, text: '未知', status: 'unknown', messageId: 'm-12' }],
    query: async () => ({ status: 'unknown' }),
    retry: async () => { retries += 1; return { ok: true }; },
  });
  assert.equal(retries, 0);
  assert.equal(result.delivery.outcome, 'unknown');
  assert.equal(result.receipts[0].status, 'unknown');
  assert.equal(result.needsUserDecision, true);
});

// ── g. 终态不复活 / unknown 不变成自动重发 ─────────────────────────

test('a canceled task is not resurrected by a restart and cannot be silently rescheduled', async () => {
  const dir = tempDir();
  const loop = createLoop(dir);
  const cancel = loop.schedule(reminderInput(), 60_000);
  assert.ok(cancel);
  const canceled = loop.cancelTask(cancel.taskId);
  assert.equal(canceled.ok, true);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.persisted, true);
  await loop.close();

  const reopened = createLoop(dir);
  try {
    const record = reopened.taskRecord(cancel.taskId);
    assert.equal(record.status, 'canceled', '终态取消跨重启保留');
    assert.equal(reopened.scheduledTasks().length, 0, '取消的任务不会重新入队');
    const again = reopened.scheduleTask(reminderInput(), 60_000, 'next-turn', { taskId: cancel.taskId });
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'already-terminal');
  } finally {
    await reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unknown delivery outcome stays unknown after a restart and is never auto-resent', async () => {
  const dir = tempDir();
  const loop = createLoop(dir);
  const scheduled = loop.schedule(reminderInput(), 60_000);
  const recorded = loop.recordTaskOutcome(scheduled.taskId, {
    status: 'unknown', reason: 'transport-unknown', actor: 'qq-host',
  });
  assert.equal(recorded.ok, true);
  await loop.close();

  const turns = [];
  const reopened = createLoop(dir, { onTurn: async (batch, meta) => { turns.push(meta.task?.taskId); } });
  try {
    await settleLoop(reopened);
    assert.deepEqual(turns, [], 'unknown 不会被自动重发');
    const record = reopened.taskRecord(scheduled.taskId);
    assert.equal(record.status, 'unknown');
    assert.equal(reopened.scheduledTasks().length, 0);
    assert.equal(reopened.pendingTasks().some((task) => task.taskId === scheduled.taskId), true);
  } finally {
    await reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
