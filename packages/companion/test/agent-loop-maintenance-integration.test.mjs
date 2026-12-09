import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { AgentLoop } from '../src/agent-loop.js';

const createdAt = '2026-11-27T09:00:00.000Z';
const datasetJob = { jobId: 'dataset', kind: 'learning-dataset' };
const nextJob = { jobId: 'next-dataset', kind: 'learning-dataset' };
const busy = { ok: false, reason: 'maintenance-running' };
const storeError = { ok: false, reason: 'store' };
const digest = /^[a-f0-9]{64}$/;

function datasetInput() {
  const record = {
    id: 'included', text: '  synthetic\n dialogue  ', kind: 'turn', profile: 'dialogue',
    scope: 'fixture-window', observedAt: createdAt,
    provenance: { source: 'synthetic-message', refs: [{ kind: 'turn', id: 'fixture-turn' }] },
  };
  return {
    records: [
      record,
      { ...record, id: 'deleted-record', text: 'omit deleted text', status: 'deleted' },
      { ...record, id: 'restricted-record', text: 'omit restricted text', privacy: { level: 'restricted' } },
      { ...record, id: 'other-profile-record', text: 'omit other profile text', profile: 'style' },
    ],
    options: { profile: 'dialogue', transformationVersion: 'fixture-clean-v2', createdAt },
  };
}

function makeStore(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-maintenance-'));
  const file = path.join(dir, 'lifecycle.json');
  const backup = path.join(dir, 'saved-ledger.json');
  const loops = [];
  const turns = [];
  context.after(async () => {
    try {
      await Promise.all(loops.map((loop) => loop.close()));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    turns,
    open(options = {}) {
      const loop = new AgentLoop({ lifecycleFile: file, onTurn: async (batch) => turns.push(...batch), ...options });
      loops.push(loop);
      return loop;
    },
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    readBackup: () => JSON.parse(fs.readFileSync(backup, 'utf8')),
    seed(jobs) {
      fs.writeFileSync(file, JSON.stringify({
        schemaVersion: 1,
        lifecycle: { status: 'active', changedAt: createdAt, wakeRequest: null, jobs },
        deferredInputs: [],
      }));
    },
    interruptWrites() {
      fs.renameSync(file, backup);
      fs.mkdirSync(file);
    },
    restoreWrites() {
      fs.rmdirSync(file);
      fs.renameSync(backup, file);
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function assertDatasetResult(result) {
  const { preview, snapshot } = result;
  assert.equal(preview.mode, 'preview');
  assert.equal(preview.profile, 'dialogue');
  assert.equal(preview.included, 1);
  assert.equal(preview.excluded, 3);
  assert.deepEqual(preview.exclusionCounts, {
    'inactive-status': 1, 'restricted-privacy': 1, 'different-profile': 1,
  });
  assert.equal(snapshot.mode, 'snapshot');
  assert.deepEqual(snapshot.samples, [{
    sourceId: 'included', text: 'synthetic dialogue', kind: 'turn',
    source: 'synthetic-message', scope: 'fixture-window', observedAt: createdAt,
  }]);
  const { manifest } = snapshot;
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.profile, 'dialogue');
  assert.equal(manifest.transformationVersion, 'fixture-clean-v2');
  assert.equal(manifest.createdAt, createdAt);
  assert.equal(manifest.snapshotId, snapshot.snapshotId);
  assert.equal(manifest.included, 1);
  assert.equal(manifest.excluded.length, 3);
  assert.deepEqual(manifest.excluded, preview.exclusions);
  for (const { sourceRef } of manifest.excluded) assert.match(sourceRef, digest);
  assert.deepEqual(manifest.sources.map((source) => source.sourceId), ['included']);
  assert.deepEqual(manifest.sources, preview.sources);
  assert.equal(manifest.inputDigest, preview.inputDigest);
  assert.equal(manifest.sourceDigest, preview.sourceDigest);
  for (const value of [manifest.snapshotId, manifest.inputDigest, manifest.sourceDigest,
    manifest.artifactDigest, manifest.sources[0].sourceFingerprint]) assert.match(value, digest);
  assert.equal(manifest.outcome, 'dataset-snapshot-only');
  assert.equal(manifest.modelTraining, 'not-run');
  assert.doesNotMatch(JSON.stringify(result), /omit (deleted|restricted|other profile) text|deleted-record|restricted-record|other-profile-record/);
}

test('sleep persists real P03 output and explicit resume after restart leaves completed work intact', async (context) => {
  const store = makeStore(context);
  const calls = [];
  const maintenance = { loadDatasetInput: (job) => {
    calls.push(job.jobId);
    return datasetInput();
  } };
  const loop = store.open({ maintenance });

  const slept = await loop.sleep([datasetJob]);
  assert.equal(slept.ok, true);
  assert.equal(slept.status, 'light-sleep');
  assert.deepEqual(calls, [datasetJob.jobId]);
  const saved = store.read();
  assert.equal(saved.lifecycle.status, 'light-sleep');
  assert.equal(saved.lifecycle.jobs[0].status, 'completed');
  assert.deepEqual(saved.lifecycle.jobs, slept.jobs);
  assertDatasetResult(saved.lifecycle.jobs[0].result);
  await loop.close();

  const restored = store.open({ maintenance });
  await setImmediate();
  assert.deepEqual(calls, [datasetJob.jobId]);
  assert.deepEqual(restored.lifecycleSnapshot().jobs, saved.lifecycle.jobs);
  assert.deepEqual(await restored.resumeMaintenance(), slept);
  assert.deepEqual(calls, [datasetJob.jobId]);
  assert.deepEqual(store.read(), saved);
  assert.deepEqual(store.turns, []);
});

test('queued and running sleep jobs defer chat and concurrent resume shares the existing execution', async (context) => {
  const store = makeStore(context);
  const started = deferred();
  const finish = deferred();
  const calls = [];
  const loop = store.open({ maintenance: { loadDatasetInput: async (job) => {
    calls.push(job.jobId);
    if (job.jobId === datasetJob.jobId) {
      started.resolve();
      await finish.promise;
    }
    return datasetInput();
  } } });
  const queuedMeta = { eventId: 'queued-chat', sequence: 1, receivedAt: createdAt };
  const runningMeta = { eventId: 'running-chat', sequence: 2, receivedAt: '2026-11-27T09:01:00.000Z' };
  const sleeping = loop.sleep([datasetJob, nextJob]);
  let resumes = [];

  try {
    assert.deepEqual(store.read().lifecycle.jobs.map((job) => job.status), ['queued', 'queued']);
    assert.equal(loop.followup({ text: 'arrived during queue' }, queuedMeta), true);
    await Promise.race([started.promise, sleeping.then(() => assert.fail('first job never started'))]);
    assert.deepEqual(store.read().lifecycle.jobs.map((job) => job.status), ['running', 'queued']);
    assert.equal(loop.followup({ text: 'arrived during execution' }, runningMeta), true);
    resumes = [loop.resumeMaintenance(), loop.resumeMaintenance()];
    assert.deepEqual(await loop.sleep([{ ...datasetJob, jobId: 'replacement' }]), busy);
    assert.deepEqual(await loop.retryMaintenance([datasetJob.jobId]), busy);
    await loop.whenIdle();
    assert.deepEqual(store.turns, []);
    assert.deepEqual(calls, [datasetJob.jobId]);
    const during = store.read();
    assert.equal(during.lifecycle.status, 'deep-sleep');
    assert.deepEqual(during.lifecycle.jobs.map(({ jobId, status }) => [jobId, status]), [
      [datasetJob.jobId, 'running'], [nextJob.jobId, 'queued'],
    ]);
    assert.deepEqual(during.deferredInputs.map((entry) => entry.meta), [queuedMeta, runningMeta]);
  } finally {
    finish.resolve();
    await Promise.allSettled([sleeping, ...resumes]);
  }

  const slept = await sleeping;
  assert.deepEqual(await Promise.all(resumes), [slept, slept]);
  assert.equal(slept.status, 'light-sleep');
  assert.deepEqual(calls, [datasetJob.jobId, nextJob.jobId]);
  assert.deepEqual(store.read().lifecycle.jobs.map((job) => job.status), ['completed', 'completed']);
  assert.deepEqual(store.turns, []);
});

test('environment and unsupported kinds record specific blocked outcomes and allow light sleep', async (context) => {
  const store = makeStore(context);
  const inputCalls = [];
  const missing = { ...datasetJob, jobId: 'missing-input' };
  const offline = { ...datasetJob, jobId: 'offline-input' };
  const loop = store.open({ maintenance: { loadDatasetInput: async (job) => {
    inputCalls.push(job.jobId);
    if (job.jobId === offline.jobId) throw new Error('synthetic fixture unavailable');
    return undefined;
  } } });

  const outcome = await loop.sleep([missing, offline, { jobId: 'unknown', kind: 'unknown' },
    { jobId: 'lora', kind: 'LoRA' }, { jobId: 'training', kind: 'train' }]);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'light-sleep');
  assert.deepEqual(inputCalls, [missing.jobId, offline.jobId]);
  const saved = store.read().lifecycle;
  assert.equal(saved.status, 'light-sleep');
  assert.deepEqual(saved.jobs.map(({ jobId, status, error, result }) => [jobId, status, error, result]), [
    [missing.jobId, 'blocked', 'learning-dataset-input-required: expected { records: Array, options: Object }', undefined],
    [offline.jobId, 'blocked', 'learning-dataset-input-unavailable: synthetic fixture unavailable', undefined],
    ['unknown', 'blocked', 'unsupported-maintenance-kind: unknown', undefined],
    ['lora', 'blocked', 'maintenance-training-not-enabled', undefined],
    ['training', 'blocked', 'maintenance-training-not-enabled', undefined],
  ]);
  assert.deepEqual(store.turns, []);
});

test('no maintenance configuration blocks the job and an explicit callback retains priority', async (context) => {
  const store = makeStore(context);
  const unconfigured = store.open();
  const blocked = await unconfigured.sleep([datasetJob]);
  assert.equal(blocked.status, 'light-sleep');
  assert.equal(blocked.jobs[0].status, 'blocked');
  assert.equal(blocked.jobs[0].error, 'maintenance-handler-unavailable');
  assert.equal(blocked.jobs[0].result, undefined);
  await unconfigured.close();

  const noProvider = store.open({ maintenance: {} });
  assert.equal((await noProvider.sleep([datasetJob])).status, 'light-sleep');
  const [unavailable] = store.read().lifecycle.jobs;
  assert.equal(unavailable.status, 'blocked');
  assert.equal(unavailable.error, 'learning-dataset-input-provider-unavailable');
  assert.equal(unavailable.result, undefined);
  await noProvider.close();

  const legacyResult = { receipt: 'synthetic legacy result' };
  const callbackCalls = [];
  let loaderCalls = 0;
  const loop = store.open({
    maintenance: { loadDatasetInput: () => { loaderCalls += 1; return datasetInput(); } },
    onMaintenanceJob: async (job) => {
      callbackCalls.push(job.jobId);
      if (job.jobId === nextJob.jobId) throw new Error('legacy callback failure');
      return legacyResult;
    },
  });
  const outcome = await loop.sleep([datasetJob, nextJob]);
  assert.equal(outcome.status, 'light-sleep');
  assert.equal(loaderCalls, 0);
  assert.deepEqual(callbackCalls, [datasetJob.jobId, nextJob.jobId]);
  assert.deepEqual(store.read().lifecycle.jobs.map(({ status, result, error }) => [status, result, error]), [
    ['completed', legacyResult, undefined], ['failed', undefined, 'legacy callback failure'],
  ]);
});

test('an explicit retry from active defers ordinary chat until the input provider recovers', async (context) => {
  const store = makeStore(context);
  const recovery = deferred();
  let attempts = 0;
  const loop = store.open({ maintenance: { loadDatasetInput: async () => {
    attempts += 1;
    if (attempts === 1) return undefined;
    await recovery.promise;
    return datasetInput();
  } } });
  const first = await loop.sleep([datasetJob]);
  assert.equal(first.jobs[0].status, 'blocked');
  assert.equal(loop.followup({ text: 'wake up' }, { eventId: 'wake' }), true);
  await loop.whenIdle();
  assert.deepEqual(store.turns, [{ text: 'wake up' }]);
  assert.deepEqual(await loop.retryMaintenance([]), { ok: true, status: 'active' });
  assert.equal(attempts, 1);

  const retrying = loop.retryMaintenance([datasetJob.jobId]);
  try {
    assert.equal(loop.lifecycleSnapshot().status, 'deep-sleep');
    assert.equal(loop.followup({ text: 'arrived during retry' }, { eventId: 'retry-chat', receivedAt: createdAt }), true);
    await loop.whenIdle();
    assert.deepEqual(store.turns, [{ text: 'wake up' }]);
    assert.equal(store.read().deferredInputs[0].meta.receivedAt, createdAt);
  } finally {
    recovery.resolve();
    await retrying;
  }

  assert.deepEqual(await retrying, { ok: true, status: 'light-sleep' });
  assert.equal(attempts, 2);
  const [job] = store.read().lifecycle.jobs;
  assert.equal(job.status, 'completed');
  assert.equal(job.error, undefined);
  assertDatasetResult(job.result);
});

test('restart restores interrupted work without starting it and defers chat until explicit resume', async (context) => {
  const store = makeStore(context);
  store.seed([{ ...datasetJob, status: 'running' }, { ...nextJob, status: 'queued' }]);
  const calls = [];
  const loop = store.open({ maintenance: { loadDatasetInput: (job) => {
    calls.push(job.jobId);
    return datasetInput();
  } } });
  await setImmediate();
  const restored = loop.lifecycleSnapshot();
  assert.equal(restored.status, 'deep-sleep');
  assert.deepEqual(restored.jobs.map(({ jobId, status }) => [jobId, status]), [
    [datasetJob.jobId, 'queued'], [nextJob.jobId, 'queued'],
  ]);
  assert.deepEqual(calls, []);
  assert.equal(loop.followup({ text: 'waiting for resume' }, { eventId: 'restored-chat', receivedAt: createdAt }), true);
  await loop.whenIdle();
  assert.deepEqual(calls, []);
  assert.deepEqual(store.turns, []);

  const [resumed, joined] = await Promise.all([loop.resumeMaintenance(), loop.resumeMaintenance()]);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.status, 'light-sleep');
  assert.deepEqual(joined, resumed);
  assert.deepEqual(calls, [datasetJob.jobId, nextJob.jobId]);
  const saved = store.read();
  assert.deepEqual(saved.lifecycle.jobs.map((job) => job.status), ['completed', 'completed']);
  assert.equal(saved.deferredInputs[0].meta.receivedAt, createdAt);
  assert.deepEqual(store.turns, []);
});

test('a failed running-state write stops retry and concurrent resume before invoking the loader', async (context) => {
  const store = makeStore(context);
  const calls = [];
  const loop = store.open({ maintenance: { loadDatasetInput: (job) => {
    calls.push(job.jobId);
    return datasetInput();
  } } });
  await loop.sleep([{ ...datasetJob, status: 'blocked', error: 'previous fixture failure' }]);

  const retrying = loop.retryMaintenance([datasetJob.jobId]);
  store.interruptWrites();
  try {
    assert.deepEqual(await Promise.all([retrying, loop.resumeMaintenance()]), [storeError, storeError]);
    assert.deepEqual(calls, []);
    assert.equal(loop.lifecycleSnapshot().jobs[0].status, 'queued');
    assert.equal(store.readBackup().lifecycle.jobs[0].status, 'queued');
    assert.ok(loop.scheduledDiagnostics().some(({ code }) => code === 'lifecycle-store-write-failed'));
  } finally {
    store.restoreWrites();
  }
  const resumed = await loop.resumeMaintenance();
  assert.deepEqual(calls, [datasetJob.jobId]);
  assert.equal(resumed.status, 'light-sleep');
  assert.equal(store.read().lifecycle.jobs[0].status, 'completed');
});

test('a failed result write leaves the job running without claiming a durable snapshot', async (context) => {
  const store = makeStore(context);
  const calls = [];
  const loop = store.open({ maintenance: { loadDatasetInput: (job) => {
    calls.push(job.jobId);
    store.interruptWrites();
    return datasetInput();
  } } });

  assert.deepEqual(await loop.sleep([datasetJob]), storeError);
  assert.deepEqual(calls, [datasetJob.jobId]);
  const saved = store.readBackup().lifecycle;
  assert.equal(saved.status, 'deep-sleep');
  assert.equal(saved.jobs[0].status, 'running');
  assert.equal(saved.jobs[0].result, undefined);
  assert.deepEqual(loop.lifecycleSnapshot().jobs, saved.jobs);
  store.restoreWrites();
});

test('closing during maintenance prevents the next queued job from starting', async (context) => {
  const store = makeStore(context);
  const started = deferred();
  const finish = deferred();
  const calls = [];
  const loop = store.open({ maintenance: { loadDatasetInput: async (job) => {
    calls.push(job.jobId);
    started.resolve();
    await finish.promise;
    return datasetInput();
  } } });
  const sleeping = loop.sleep([datasetJob, nextJob]);
  let closing;
  try {
    await Promise.race([started.promise, sleeping.then(() => assert.fail('first job never started'))]);
    closing = loop.close();
  } finally {
    finish.resolve();
    await Promise.all([sleeping, closing]);
  }
  assert.deepEqual(calls, [datasetJob.jobId]);
  assert.deepEqual(store.read().lifecycle.jobs.map((job) => job.status), ['completed', 'queued']);
});
