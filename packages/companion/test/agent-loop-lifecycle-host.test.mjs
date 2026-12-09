import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgentLoop } from '../src/agent-loop.js';

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-life-host-'));
  return {
    dir,
    lifecycleFile: path.join(dir, 'lifecycle.json'),
    dispose() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('deep sleep defers ordinary input durably without calling the model, then releases it after wake', async (t) => {
  const store = makeStore();
  t.after(store.dispose);
  const turns = [];
  const loop = new AgentLoop({
    lifecycleFile: store.lifecycleFile,
    onTurn: async (batch) => turns.push(...batch),
  });
  const slept = await loop.sleep([{ jobId: 'cleanup-1', kind: 'memory-cleanup', status: 'blocked' }]);
  assert.equal(slept.status, 'light-sleep', 'blocked work does not keep deep sleep active');
  await loop.sleep([{ jobId: 'cleanup-2', kind: 'memory-cleanup', status: 'running' }]);
  assert.equal(loop.lifecycleSnapshot().status, 'deep-sleep');
  assert.equal(loop.followup({ text: '睡眠期间收到' }, {
    eventId: 'event-sleep-1', sequence: 9, receivedAt: '2026-11-27T10:00:00.000Z',
  }), true);
  assert.deepEqual(turns, []);
  assert.equal(loop.lifecycleSnapshot().deferredInputs[0].eventId, 'event-sleep-1');
  await loop.close();

  const restoredTurns = [];
  const restored = new AgentLoop({
    lifecycleFile: store.lifecycleFile,
    onTurn: async (batch, context) => restoredTurns.push({ batch, context }),
  });
  assert.equal(restored.lifecycleSnapshot().status, 'deep-sleep');
  assert.equal(restored.lifecycleSnapshot().deferredInputs[0].payload.text, '睡眠期间收到');
  await restored.sleep([]);
  assert.equal(restored.lifecycleSnapshot().status, 'light-sleep');
  const wake = restored.followup({ text: '主人回来' }, { eventId: 'event-wake-1', receivedAt: '2026-11-27T10:10:00.000Z' });
  assert.equal(wake, true);
  await restored.whenIdle();
  assert.equal(restored.lifecycleSnapshot().deferredInputs.length, 1, '暂存项在回合成功提交前仍保留');
  assert.equal(restored.releaseDeferredInputs(), 1);
  await restored.whenIdle();
  await restored.close();
  assert.deepEqual(restoredTurns.map(({ batch }) => batch.map((item) => item.text)), [
    ['主人回来'], ['睡眠期间收到'],
  ]);
  assert.equal(restoredTurns[1].context.events[0].eventId, 'event-sleep-1');
  assert.equal(restoredTurns[1].context.events[0].receivedAt, '2026-11-27T10:00:00.000Z');
});

test('maintenance jobs persist completed results and do not rerun after restart', async (t) => {
  const store = makeStore();
  t.after(store.dispose);
  let calls = 0;
  const first = new AgentLoop({
    lifecycleFile: store.lifecycleFile,
    onTurn: async () => {},
    onMaintenanceJob: async (job) => { calls += 1; return { jobId: job.jobId, count: 3 }; },
  });
  const outcome = await first.sleep([{ jobId: 'dataset-clean-1', kind: 'dataset-cleaning', status: 'queued' }]);
  assert.equal(outcome.status, 'light-sleep');
  assert.equal(first.lifecycleSnapshot().jobs[0].status, 'completed');
  await first.close();

  const second = new AgentLoop({
    lifecycleFile: store.lifecycleFile,
    onTurn: async () => {},
    onMaintenanceJob: async () => { calls += 1; },
  });
  assert.equal(calls, 1);
  assert.equal(second.lifecycleSnapshot().jobs[0].result.count, 3);
  await second.close();
});

test('maintenance handler failure is recorded and transitions into light sleep', async (t) => {
  const store = makeStore();
  t.after(store.dispose);
  const loop = new AgentLoop({
    lifecycleFile: store.lifecycleFile,
    onTurn: async () => {},
    onMaintenanceJob: async () => { throw new Error('offline'); },
  });
  await loop.sleep([{ jobId: 'cleanup-fail', kind: 'memory-cleanup', status: 'queued' }]);
  const snapshot = loop.lifecycleSnapshot();
  assert.equal(snapshot.status, 'light-sleep');
  assert.equal(snapshot.jobs[0].status, 'failed');
  assert.equal(snapshot.jobs[0].error, 'offline');
  await loop.close();
});

test('a running job interrupted by restart is queued for explicit resume with the same job id', async (t) => {
  const store = makeStore();
  t.after(store.dispose);
  fs.writeFileSync(store.lifecycleFile, JSON.stringify({
    schemaVersion: 1,
    lifecycle: {
      status: 'deep-sleep',
      changedAt: '2026-11-27T10:00:00.000Z',
      wakeRequest: null,
      jobs: [{
        jobId: 'interrupted-cleanup', kind: 'memory-cleanup', status: 'running',
        createdAt: '2026-11-27T09:00:00.000Z', updatedAt: '2026-11-27T10:00:00.000Z', attempts: 1,
      }],
    },
    deferredInputs: [],
  }));

  const seen = [];
  const loop = new AgentLoop({
    lifecycleFile: store.lifecycleFile,
    onTurn: async () => {},
    onMaintenanceJob: async (job) => { seen.push(job.jobId); return { recovered: true }; },
  });
  assert.equal(loop.lifecycleSnapshot().jobs[0].status, 'queued');
  assert.deepEqual(seen, [], 'restore does not run work in the constructor');
  await loop.resumeMaintenance();
  assert.deepEqual(seen, ['interrupted-cleanup']);
  assert.equal(loop.lifecycleSnapshot().jobs[0].status, 'completed');
  await loop.close();
});

test('deep sleep rejects overflow without dropping earlier deferred messages', async (t) => {
  const store = makeStore();
  t.after(store.dispose);
  const loop = new AgentLoop({ lifecycleFile: store.lifecycleFile, maxPending: 1, onTurn: async () => {} });
  await loop.sleep([{ jobId: 'busy', kind: 'maintenance', status: 'running' }]);
  assert.equal(loop.followup({ text: 'first' }, { eventId: 'deferred-1' }), true);
  assert.equal(loop.followup({ text: 'second' }, { eventId: 'deferred-2' }), false);
  assert.deepEqual(loop.lifecycleSnapshot().deferredInputs.map((entry) => entry.eventId), ['deferred-1']);
  await loop.close();
});

test('entering deep sleep stops draining queued ordinary messages into the model', async (t) => {
  const store = makeStore();
  t.after(store.dispose);
  let finishTurn;
  const turns = [];
  const loop = new AgentLoop({ lifecycleFile: store.lifecycleFile, onTurn: async (batch) => {
    turns.push(batch[0].text);
    if (batch[0].text === 'first') await new Promise((resolve) => { finishTurn = resolve; });
  } });
  loop.followup({ text: 'first' }, { eventId: 'turn-1' });
  await new Promise((resolve) => setImmediate(resolve));
  loop.followup({ text: 'second' }, { eventId: 'turn-2' });
  await loop.sleep([{ jobId: 'maintenance', kind: 'memory-cleanup', status: 'running' }]);
  finishTurn();
  await loop.whenIdle();
  assert.deepEqual(turns, ['first']);
  assert.equal(loop.lifecycleSnapshot().deferredInputs.length, 1);
  assert.equal(loop.lifecycleSnapshot().deferredInputs[0].payload.text, 'second');
  await loop.close();
});
