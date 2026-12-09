import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox, LANE_STEP, LANE_TURN } from '../src/inbox.js';

test('每条事件都有稳定 eventId、来源序号和接收时间', () => {
  const inbox = new Inbox({ key: 'private:demo' });
  const first = inbox.enqueue({ text: '第一句' }, { sequence: 7, receivedAt: '2026-10-29T07:00:00+08:00' });
  assert.equal(first.status, 'queued');
  assert.equal(first.event.eventId, 'private:demo#7');
  assert.equal(first.event.sequence, 7);
  assert.equal(first.event.receivedAt, new Date('2026-10-29T07:00:00+08:00').toISOString());
  assert.equal(first.event.lane, LANE_TURN);

  // 同一来源事件重复投递不会变成第二条事件
  const duplicate = inbox.enqueue({ text: '第一句' }, { sequence: 7 });
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.event.eventId, 'private:demo#7');
  assert.equal(inbox.size, 1);

  // 适配层没给序号时用内部自增序号兜底，标识依然稳定且唯一
  const fallback = inbox.enqueue({ text: '第二句' });
  assert.equal(fallback.event.sequence, 8);
  assert.equal(fallback.event.eventId, 'private:demo#8');

  // 适配层显式给出的 eventId 优先
  const explicit = inbox.enqueue({ text: '第三句' }, { eventId: 'onebot-42', sequence: 9 });
  assert.equal(explicit.event.eventId, 'onebot-42');
  assert.equal(inbox.size, 3);
});

test('同一会话连续三条消息冻结成一个批次，之后到达的消息留在下一批', () => {
  const inbox = new Inbox({ key: 'group:1' });
  ['一', '二', '三'].forEach((text, index) => {
    inbox.enqueue({ text }, { sequence: index + 1 });
  });

  const batch = inbox.freezeBatch();
  assert.deepEqual(batch.inputs.map((item) => item.text), ['一', '二', '三']);
  assert.equal(batch.events.length, 3);
  assert.equal(inbox.size, 0);
  assert.equal(inbox.inflightSize, 3);

  // 推理期间又来了两条：它们不会进入已冻结的批次
  inbox.enqueue({ text: '四' }, { sequence: 4 });
  inbox.enqueue({ text: '五' }, { sequence: 5 });
  assert.deepEqual(batch.inputs.map((item) => item.text), ['一', '二', '三']);
  assert.equal(inbox.size, 2);

  assert.equal(inbox.ackBatch(batch), 3);
  assert.equal(inbox.ackBatch(batch), 0, '提交是幂等的，重复提交不会再次消费');
  assert.equal(inbox.has('group:1#1'), true, '已提交的事件身份要记住，避免平台重复投递被再消费');
  assert.equal(inbox.enqueue({ text: '一' }, { sequence: 1 }).status, 'duplicate');

  const next = inbox.freezeBatch();
  assert.deepEqual(next.inputs.map((item) => item.text), ['四', '五']);
  assert.equal(inbox.freezeBatch(), null, '队列空了就不成批');
});

test('失败的批次可以重放，重放保留原顺序和事件身份', () => {
  const inbox = new Inbox({ key: 'k1' });
  inbox.enqueue({ text: 'a' }, { sequence: 1 });
  inbox.enqueue({ text: 'b' }, { sequence: 2 });
  const batch = inbox.freezeBatch();
  inbox.enqueue({ text: 'c' }, { sequence: 3 });

  assert.equal(inbox.requeue(batch), 2);
  assert.equal(inbox.requeue(batch), 0, '重复 requeue 不会把同一批放回两次');
  assert.deepEqual(inbox.pendingEvents().map((event) => event.payload.text), ['a', 'b', 'c']);
  assert.deepEqual(inbox.pendingEvents().map((event) => event.eventId), ['k1#1', 'k1#2', 'k1#3']);
  assert.equal(inbox.pendingEvents()[0].attempts, 1, '重放计次，用于限制自动重试');

  // 重放期间同一条平台事件不会重复入队
  assert.equal(inbox.enqueue({ text: 'a' }, { sequence: 1 }).status, 'duplicate');

  const retried = inbox.freezeBatch();
  assert.deepEqual(retried.inputs.map((item) => item.text), ['a', 'b', 'c']);
});

test('处理失败的批次进入失败区，只有显式重放才会重新消费', () => {
  const inbox = new Inbox({ key: 'k2' });
  inbox.enqueue({ text: 'x' }, { sequence: 1 });
  const batch = inbox.freezeBatch();

  assert.equal(inbox.failBatch(batch, { error: new Error('模型超时') }), 1);
  assert.equal(inbox.size, 0);
  assert.equal(inbox.inflightSize, 0);
  assert.equal(inbox.failedSize, 1);

  const [record] = inbox.failedBatches();
  assert.equal(record.error, '模型超时');
  assert.deepEqual(record.events.map((event) => event.eventId), ['k2#1']);
  assert.equal(inbox.freezeBatch(), null, '失败批次不会自动回到队列，避免无声重试');

  assert.equal(inbox.replayFailed(), 1);
  assert.equal(inbox.failedSize, 0);
  const retry = inbox.freezeBatch();
  assert.deepEqual(retry.inputs.map((item) => item.text), ['x']);
  assert.equal(retry.events[0].attempts, 0, '显式重放会重置自动重试计数');
});

test('lane 规则：轮次批次带上排在前面的 step 事件，没有新轮次输入时不成批', () => {
  const inbox = new Inbox({ key: 'k3' });
  inbox.enqueue({ id: 'injected' }, { sequence: 1, lane: LANE_STEP });
  assert.equal(inbox.hasLane(LANE_TURN), false);
  assert.equal(inbox.freezeBatch({ lanes: [LANE_STEP, LANE_TURN], stopAt: LANE_TURN }), null);
  assert.equal(inbox.size, 1);

  inbox.enqueue({ id: 'wake' }, { sequence: 2, lane: LANE_TURN });
  const batch = inbox.freezeBatch({ lanes: [LANE_STEP, LANE_TURN], stopAt: LANE_TURN });
  assert.deepEqual(batch.inputs.map((item) => item.id), ['injected', 'wake']);

  inbox.enqueue({ id: 'more-step' }, { sequence: 3, lane: LANE_STEP });
  inbox.enqueue({ id: 'next-turn' }, { sequence: 4, lane: LANE_TURN });
  const stepBatch = inbox.freezeBatch({ lanes: [LANE_STEP] });
  assert.deepEqual(stepBatch.inputs.map((item) => item.id), ['more-step'], 'step 批次遇到新轮次输入就停');
  const turnBatch = inbox.freezeBatch({ lanes: [LANE_STEP, LANE_TURN], stopAt: LANE_TURN });
  assert.deepEqual(turnBatch.inputs.map((item) => item.id), ['next-turn']);
});

test('队列满时明确拒绝并回报，不静默丢消息', () => {
  const overflows = [];
  const inbox = new Inbox({
    key: 'k4',
    maxPending: 2,
    onOverflow: (error, meta) => overflows.push([error.message, meta.eventId]),
  });
  inbox.enqueue({ text: '1' }, { sequence: 1 });
  inbox.enqueue({ text: '2' }, { sequence: 2 });

  const rejected = inbox.enqueue({ text: '3' }, { sequence: 3 });
  assert.equal(rejected.status, 'overflow');
  assert.equal(rejected.event, null);
  assert.match(overflows[0][0], /收件箱已满/);
  assert.equal(overflows[0][1], 'k4#3');
  assert.equal(inbox.size, 2);

  // 冻结后队列腾出空间，新事件重新可以入队
  const batch = inbox.freezeBatch();
  assert.equal(inbox.enqueue({ text: '3' }, { sequence: 3 }).status, 'queued');
  assert.equal(inbox.ackBatch(batch), 2);
});

test('清空队列不打断冻结中的批次，失败区需要显式清空', () => {
  const inbox = new Inbox({ key: 'k5' });
  inbox.enqueue({ text: 'running' }, { sequence: 1 });
  const batch = inbox.freezeBatch();
  inbox.enqueue({ text: 'waiting' }, { sequence: 2 });

  assert.equal(inbox.clear(), 1);
  assert.equal(inbox.size, 0);
  assert.equal(inbox.inflightSize, 1, '正在处理的批次不受 cancel/clear 影响');
  assert.equal(inbox.ackBatch(batch), 1);

  inbox.enqueue({ text: 'failed' }, { sequence: 3 });
  const failedBatch = inbox.freezeBatch();
  inbox.failBatch(failedBatch, { error: new Error('boom') });
  assert.equal(inbox.failedSize, 1);
  assert.equal(inbox.clear(), 0);
  assert.equal(inbox.failedSize, 1, '普通清空不动失败区，等待重放');

  inbox.enqueue({ text: 'again' }, { sequence: 4 });
  assert.equal(inbox.clear({ includeFailed: true }), 2, '显式清空会连失败批次一起丢掉');
  assert.equal(inbox.failedSize, 0);
  assert.equal(inbox.size, 0);
});
