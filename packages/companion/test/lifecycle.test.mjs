import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLifecycleState,
  LIFECYCLE_JOB_STATUSES,
  LIFECYCLE_STATES,
  transitionLifecycle,
} from '../src/lifecycle.js';

const time = '2026-11-27T10:00:00.000Z';
const job = (jobId, status, kind = 'memory-cleanup') => ({ jobId, kind, status });

test('状态和作业状态枚举稳定', () => {
  assert.deepEqual(LIFECYCLE_STATES, ['active', 'deep-sleep', 'light-sleep']);
  assert.deepEqual(LIFECYCLE_JOB_STATUSES, ['queued', 'running', 'blocked', 'failed', 'completed', 'canceled']);
});

test('进入睡眠时只要存在可执行内部作业就处于深睡眠', () => {
  const initial = createLifecycleState({ now: time });
  const { state, effects } = transitionLifecycle(initial, {
    type: 'sleep',
    jobs: [job('clean-1', 'completed'), job('organize-1', 'queued')],
  }, { now: time });

  assert.equal(state.status, 'deep-sleep');
  assert.equal(state.jobs.length, 2);
  assert.equal(state.jobs[1].createdAt, time);
  assert.deepEqual(effects, []);
  assert.equal(initial.status, 'active', 'reducer 不修改输入状态');
});

test('阻塞或尚未启用训练不阻止进入浅睡眠，也不伪称训练已完成', () => {
  const result = transitionLifecycle(createLifecycleState({ now: time }), {
    type: 'sleep',
    jobs: [job('lora-training', 'blocked', 'lora-training')],
  }, { now: time });

  assert.equal(result.state.status, 'light-sleep');
  assert.equal(result.state.jobs[0].status, 'blocked');
  assert.equal(result.state.jobs[0].kind, 'lora-training');
});

test('深睡眠作业完成后最后一个可执行任务结束即转浅睡眠', () => {
  const sleeping = transitionLifecycle(createLifecycleState({ now: time }), {
    type: 'sleep',
    jobs: [job('clean-1', 'running'), job('organize-1', 'queued')],
  }, { now: time }).state;
  const first = transitionLifecycle(sleeping, {
    type: 'job-updated',
    jobId: 'clean-1',
    status: 'completed',
    result: { records: 4 },
  }, { now: time }).state;
  assert.equal(first.status, 'deep-sleep');

  const last = transitionLifecycle(first, {
    type: 'job-updated',
    jobId: 'organize-1',
    status: 'failed',
    error: 'temporary failure',
  }, { now: time }).state;
  assert.equal(last.status, 'light-sleep');
  assert.equal(last.jobs[1].status, 'failed');
  assert.equal(last.jobs[0].result.records, 4);
});

test('浅睡眠收到消息提出唤醒并保留事件原始时间', () => {
  const sleeping = transitionLifecycle(createLifecycleState({ now: time }), {
    type: 'sleep',
    jobs: [job('clean-1', 'blocked')],
  }, { now: time }).state;
  const result = transitionLifecycle(sleeping, {
    type: 'ordinary-message',
    eventId: 'qq-event-7',
    receivedAt: '2026-11-27T09:42:00.000Z',
  }, { now: '2026-11-27T10:05:00.000Z' });

  assert.equal(result.state.status, 'active');
  assert.deepEqual(result.state.wakeRequest, {
    eventId: 'qq-event-7',
    receivedAt: '2026-11-27T09:42:00.000Z',
  });
  assert.deepEqual(result.effects, [{
    type: 'wake-requested',
    eventId: 'qq-event-7',
    receivedAt: '2026-11-27T09:42:00.000Z',
  }]);
});

test('深睡眠普通消息只生成暂存提案，不触发唤醒或模型行为', () => {
  const sleeping = transitionLifecycle(createLifecycleState({ now: time }), {
    type: 'sleep',
    jobs: [job('clean-1', 'running')],
  }, { now: time }).state;
  const result = transitionLifecycle(sleeping, {
    type: 'ordinary-message',
    eventId: 'qq-event-8',
    receivedAt: '2026-11-27T10:01:00.000Z',
  }, { now: '2026-11-27T10:02:00.000Z' });

  assert.equal(result.state.status, 'deep-sleep');
  assert.deepEqual(result.effects, [{
    type: 'defer-input',
    eventId: 'qq-event-8',
    receivedAt: '2026-11-27T10:01:00.000Z',
    reason: 'deep-sleep',
  }]);
});

test('浅睡眠期间加入可执行内部作业会重新进入深睡眠', () => {
  const sleeping = transitionLifecycle(createLifecycleState({ now: time }), {
    type: 'sleep',
    jobs: [],
  }, { now: time }).state;
  assert.equal(sleeping.status, 'light-sleep');

  const result = transitionLifecycle(sleeping, {
    type: 'jobs-replaced',
    jobs: [job('cleanup-2', 'queued')],
  }, { now: time });
  assert.equal(result.state.status, 'deep-sleep');
});

test('无效状态、重复任务 ID 和未知任务更新均明确拒绝', () => {
  assert.throws(() => transitionLifecycle({ status: 'broken', jobs: [] }, { type: 'sleep' }));
  assert.throws(() => transitionLifecycle(createLifecycleState(), {
    type: 'sleep',
    jobs: [job('same', 'queued'), job('same', 'blocked')],
  }), /重复 jobId/);
  assert.throws(() => transitionLifecycle(createLifecycleState(), {
    type: 'job-updated',
    jobId: 'missing',
    status: 'completed',
  }), /找不到 job/);
});
