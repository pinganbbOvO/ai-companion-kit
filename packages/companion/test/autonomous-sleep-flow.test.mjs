import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentLoop } from '../src/agent-loop.js';
import { createAutonomyController } from '../src/autonomy/controller.js';
import { createDecisionProvider } from '../src/autonomy/decision-provider.js';
import { createSleepController } from '../src/autonomy/sleep-controller.js';
import { LearningDatasetProvider } from '../src/learning/dataset-provider.js';
import { LearningSnapshotStore } from '../src/learning/snapshot-store.js';
import { SourceLedger } from '../src/learning/source-ledger.js';
import { createMaintenanceJobHandler } from '../src/maintenance/job-handler.js';
import { JobInputStore } from '../src/maintenance/job-input-store.js';

const timestamp = '2026-11-29T12:00:00.000Z';
const occurredAt = '2026-11-29T11:00:00.000Z';
const clock = () => Date.parse(timestamp);
const context = { contextVersion: 'fixture-v1' };
const window = { channel: 'synthetic', conversationKey: 'fixture-a' };
const grant = { subjectId: 'fixture-subject', window, scope: 'fixture-scope' };

function message(eventId, eventWindow = window) {
  return { schemaVersion: 1, kind: 'message', eventId, window: eventWindow, subjectId: grant.subjectId,
    occurredAt, receivedAt: timestamp, payload: { text: `synthetic ${eventId}` } };
}

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), '.f13-scratch-'));
  const lifecycleFile = path.join(directory, 'lifecycle.json');
  const scheduledFile = path.join(directory, 'reminders.json');
  const loops = [];
  const gates = [];
  const turns = [];
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    try {
      await Promise.all(loops.map((loop) => loop.close()));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  return {
    directory, lifecycleFile, scheduledFile, turns,
    gate() {
      const gate = Promise.withResolvers();
      gates.push(gate);
      return gate;
    },
    read: () => JSON.parse(fs.readFileSync(lifecycleFile, 'utf8')),
    open(options = {}) {
      const loop = new AgentLoop({ lifecycleFile, scheduledFile,
        onTurn: async (inputs, info) => turns.push({ inputs, events: info.events, task: info.task }), ...options });
      loops.push(loop);
      return loop;
    },
    interruptWrites() {
      const backup = `${lifecycleFile}.saved`;
      const existed = fs.existsSync(lifecycleFile);
      if (existed) fs.renameSync(lifecycleFile, backup);
      fs.mkdirSync(lifecycleFile);
      return () => {
        fs.rmdirSync(lifecycleFile);
        if (existed) fs.renameSync(backup, lifecycleFile);
      };
    },
  };
}

async function entered(start, operation, diagnostics = []) {
  const deadline = new AbortController();
  try {
    return await Promise.race([
      start.promise,
      operation.then((result) => assert.fail(`Stopped before handler entry: ${JSON.stringify({
        ok: result.ok, reason: result.reason, status: result.status,
        outcomes: result.plan?.outcomes, jobs: result.jobs?.map(({ status, error }) => ({ status, error })), diagnostics,
      })}`)),
      delay(3000, undefined, { signal: deadline.signal }).then(() => assert.fail('Handler entry timed out')),
    ]);
  } finally {
    deadline.abort();
  }
}

function restOutput(request, jobs = [], overrides = {}) {
  const snapshot = JSON.parse(request.messages[1].content);
  return { text: JSON.stringify({ basedOnContextVersion: snapshot.contextVersion,
    decision: 'rest', reasonCode: 'fixture-rest', jobs, ...overrides }) };
}

const datasetKind = 'learning-dataset';
const topicKind = 'topic-plan';
const datasetProposal = { kind: datasetKind, input: { sourceId: 'fixture-source', sourceVersion: 'source-v1' } };

test('internal-life runs real F11/F12, durably defers bounded multi-window traffic and reuses completed work', async (t) => {
  const store = fixture(t);
  const ledgerDirectory = path.join(store.directory, 'ledger');
  fs.mkdirSync(ledgerDirectory);
  const ledger = new SourceLedger({ directory: ledgerDirectory, clock: () => timestamp });
  const snapshots = new LearningSnapshotStore({ directory: path.join(store.directory, 'snapshots') });
  const dataset = new LearningDatasetProvider({ ledger, store: snapshots });
  const rawStore = new JobInputStore({ directory: path.join(store.directory, 'job-inputs') });
  const diagnostics = [];
  const trace = (stage, fn) => async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      diagnostics.push({ stage, code: error?.code ?? null, syscall: error?.syscall ?? null, name: error?.name });
      throw error;
    }
  };
  await trace('append-source', ledger.append.bind(ledger))({ ...grant, eventId: 'fixture-message', eventVersion: 'event-v1',
    sourceId: 'fixture-source', sourceVersion: 'source-v1', materialVersion: 'material-v1', source: 'inbound',
    refs: ['fixture-ref'], profiles: ['interaction'], kind: 'message', observedAt: occurredAt, receivedAt: timestamp,
    privacy: { level: 'normal' }, text: '  synthetic\n dataset  ' }, grant).catch((error) => {
    throw new Error(JSON.stringify(diagnostics), { cause: error });
  });
  const inputStore = Object.fromEntries(['saveInput', 'readInput', 'readCheckpoint', 'saveCheckpoint']
    .map((method) => [method, trace(method, rawStore[method].bind(rawStore))]));
  const authorize = trace('authorize-input', async ({ kind, input, contextVersion, signal }) => {
    assert.equal(kind, datasetKind);
    assert.equal(contextVersion, context.contextVersion);
    assert.equal(signal.aborted, false);
    if (input.sourceId !== 'fixture-source' || input.sourceVersion !== 'source-v1') return null;
    const loaded = await trace('materialize-source', dataset.loadDatasetInput.bind(dataset))({
      query: { ...grant, profile: 'interaction' }, grant, transformationVersion: 'fixture-clean',
    });
    if (loaded.records.length !== 1 || loaded.records[0].sourceVersion !== input.sourceVersion) return null;
    const { records, options, lineage } = loaded;
    return { records, options, lineage, grant };
  });
  const start = store.gate();
  const release = store.gate();
  const handler = createMaintenanceJobHandler({ inputStore, sourceLedger: ledger });
  const executions = [];
  const maintenance = async (job, options) => {
    executions.push(job.jobId);
    start.resolve(job);
    await release.promise;
    return handler(job, options);
  };
  const purposes = [];
  const loop = store.open({ onMaintenanceJob: maintenance, maxPending: 3 });
  const controller = createSleepController({ loop, inputStore, authorizeInput: authorize, enabledKinds: [datasetKind],
    clock, readContextVersion: () => context.contextVersion, provider: { async complete(request) {
      purposes.push(request.purpose);
      return restOutput(request, [datasetProposal]);
    } } });
  assert.equal(loop.lifecycleSnapshot().status, 'active');
  assert.equal(loop.inject(message('stock-step')), true);
  const pending = controller.considerRest(context, { planId: 'dataset-plan' });
  try {
    const running = await entered(start, pending, diagnostics);
    assert.equal(store.read().lifecycle.status, 'deep-sleep');
    assert.deepEqual(store.read().lifecycle.jobs.map(({ jobId, status }) => [jobId, status]), [[running.jobId, 'running']]);
    assert.deepEqual(await loop.wakeForInteraction(), { ok: false, reason: 'deep-sleep' });
    assert.equal((await controller.wake({ ...message('not-chat'), kind: 'topic-ready' })).reason, 'deep-sleep');
    const first = message('first-window');
    const second = message('second-window', { ...window, conversationKey: 'fixture-b' });
    assert.equal((await controller.wake(first)).status, 'deferred');
    assert.equal(loop.steer(second), true);
    assert.equal((await controller.wake(first)).status, 'deferred', 'duplicate does not consume capacity');
    assert.equal((await controller.wake(message('overflow'))).ok, false);
    assert.deepEqual(store.read().deferredInputs.map(({ eventId, payload, meta }) =>
      [eventId, payload.window.conversationKey, payload.occurredAt, meta.receivedAt]), [
      ['stock-step', 'fixture-a', occurredAt, timestamp], ['first-window', 'fixture-a', occurredAt, timestamp],
      ['second-window', 'fixture-b', occurredAt, timestamp],
    ]);
    assert.equal(store.read().deferredInputs[0].meta.lane, 'step');
    assert.deepEqual(store.turns, []);
    assert.deepEqual(purposes, ['internal-life']);
    assert.equal((await controller.requestRest(context)).reason, 'sleep-request-running');
    assert.deepEqual(await loop.sleep([]), { ok: false, reason: 'maintenance-running' });
    const resuming = controller.resumeMaintenance();
    release.resolve();
    const [result, resumed] = await Promise.all([pending, resuming]);
    assert.equal(result.ok, true, JSON.stringify({ result, diagnostics }));
    assert.equal(result.plan.jobs.length, 1, JSON.stringify({ outcomes: result.plan.outcomes, diagnostics }));
    assert.equal(result.jobs.length, 1, JSON.stringify({ outcomes: result.plan.outcomes, diagnostics }));
    assert.equal(result.status, 'light-sleep');
    assert.deepEqual(resumed.jobs, result.jobs);
    const [job] = result.jobs;
    assert.equal(job.status, 'completed', JSON.stringify({ error: job.error, diagnostics }));
    assert.equal(job.result.preview.included, 1);
    assert.deepEqual(job.result.snapshot.samples.map(({ text }) => text), ['synthetic dataset']);
    assert.equal(job.result.snapshot.manifest.modelTraining, 'not-run');
    assert.deepEqual(await rawStore.readCheckpoint(job.jobId), job.result);
    await controller.close();
    const restarted = store.open({ onMaintenanceJob: maintenance });
    assert.equal(restarted.lifecycleSnapshot().status, 'light-sleep');
    assert.equal(restarted.lifecycleSnapshot().deferredInputs[2].payload.occurredAt, occurredAt);
    assert.deepEqual((await restarted.resumeMaintenance()).jobs, result.jobs);
    assert.deepEqual((await restarted.sleep(result.plan.jobs)).jobs, result.jobs);
    assert.deepEqual(executions, [job.jobId]);
    assert.deepEqual(diagnostics, []);
  } finally {
    release.resolve();
    await pending;
  }
});

test('rest decisions reject invalid, stale, oversized and unauthorized proposals without sleeping', async (t) => {
  const store = fixture(t);
  const loop = store.open();
  const reasons = [];
  const inputStore = new JobInputStore({ directory: path.join(store.directory, 'inputs') });
  const start = store.gate();
  const release = store.gate();
  let current = context.contextVersion;
  let authorizeInput = async () => null;
  let output = (request) => restOutput(request, [], { decision: 'continue' });
  const provider = { async complete(request, { signal }) {
    assert.equal(request.purpose, 'internal-life');
    return output(request, signal);
  } };
  const options = { loop, provider, clock, inputStore, enabledKinds: [datasetKind],
    authorizeInput: (...args) => authorizeInput(...args), readContextVersion: () => current };
  const controller = createSleepController(options);
  assert.throws(() => createSleepController(), /sleep-loop-required/);
  assert.equal((await controller.considerRest(context)).status, 'continued');
  assert.equal((await controller.considerRest({ contextVersion: '' })).reason, 'invalid-context');
  assert.equal((await controller.considerRest({ ...context, padding: 'x'.repeat(65536) })).reason, 'over-budget');
  assert.equal((await controller.requestRest(context, { signal: AbortSignal.abort() })).reason, 'aborted');
  assert.equal((await createSleepController({ loop }).considerRest(context)).reason, 'unavailable');
  current = 'stale';
  assert.equal((await controller.considerRest(context)).reason, 'stale-context');
  current = context.contextVersion;
  for (const invalid of [null, { text: 'x'.repeat(32769) }, { text: 'null' }]) {
    output = () => invalid;
    assert.equal((await controller.considerRest(context)).reason, 'invalid-output');
  }
  output = () => ({ text: '{' });
  assert.equal((await controller.considerRest(context)).reason, 'sleep-request-failed');
  output = () => { throw Object.assign(new Error('offline'), { code: 'unavailable' }); };
  assert.equal((await controller.considerRest(context)).reason, 'unavailable');
  assert.equal((await createSleepController({ loop, clock: () => NaN }).requestRest(context)).reason, 'invalid-clock');
  const jobs = [datasetProposal];
  for (const authorization of [null, new Error('fixture failure')]) {
    authorizeInput = async () => {
      if (authorization instanceof Error) throw authorization;
      return authorization;
    };
    const result = await controller.requestRest(context, { jobs });
    assert.equal(result.reason, 'maintenance-plan-incomplete');
    assert.deepEqual(result.jobs, []);
    reasons.push(result.plan.outcomes[0].reason);
  }
  assert.deepEqual(reasons, ['maintenance-input-not-authorized', 'maintenance-input-authorization-failed']);
  const invalidDirectory = path.join(store.directory, 'not-a-directory');
  fs.writeFileSync(invalidDirectory, 'synthetic file');
  const cannotSave = createSleepController({ ...options,
    inputStore: new JobInputStore({ directory: invalidDirectory }), authorizeInput: async () => ({ synthetic: true }),
  });
  const unsaved = await cannotSave.requestRest(context, { jobs });
  assert.equal(unsaved.reason, 'maintenance-plan-incomplete');
  assert.deepEqual(unsaved.jobs, []);
  assert.deepEqual(unsaved.plan.outcomes.map(({ status, reason }) => [status, reason]),
    [['failed', 'maintenance-input-save-failed']]);
  assert.equal(fs.existsSync(store.lifecycleFile), false, 'a failed plan must not enter sleep');
  authorizeInput = async () => { current = 'edited-during-plan'; return { synthetic: true }; };
  const stale = await controller.requestRest(context, { jobs });
  assert.equal(stale.reason, 'stale-context');
  assert.equal(stale.plan.outcomes[0].status, 'queued');
  assert.deepEqual(stale.jobs, []);
  current = context.contextVersion;
  authorizeInput = async ({ signal }) => {
    start.resolve(signal);
    await release.promise;
    return { synthetic: true };
  };
  const caller = new AbortController();
  const pending = controller.requestRest(context, { jobs, signal: caller.signal });
  try {
    const signal = await entered(start, pending);
    caller.abort();
    assert.equal(signal.aborted, true);
  } finally {
    release.resolve();
    const aborted = await pending;
    assert.equal(aborted.reason, 'aborted');
    assert.equal(aborted.plan.outcomes[0].status, 'canceled');
  }
  output = async (request) => {
    controller.cancel();
    return restOutput(request);
  };
  assert.equal((await controller.considerRest(context)).reason, 'aborted');
  assert.equal(loop.lifecycleSnapshot().status, 'active');
  assert.deepEqual(loop.lifecycleSnapshot().jobs, []);
  assert.equal((await controller.requestRest(context)).status, 'light-sleep');
  assert.equal((await controller.considerRest(context)).reason, 'not-active');
  assert.equal((await controller.wake(null)).reason, 'invalid-event');
  assert.equal((await controller.wake(message('no-consumer'))).reason, 'interaction-unavailable');
  await controller.close();
  assert.equal((await controller.wake(message('closed'))).reason, 'closed');
  assert.equal((await controller.requestRest(context)).reason, 'closed');
  assert.deepEqual(loop.wakeForInteraction(), { ok: false, reason: 'closed' });
});

test('real maintenance records LoRA disabled, missing capabilities and execution failure without staying deep asleep', async (t) => {
  const store = fixture(t);
  const inputStore = new JobInputStore({ directory: path.join(store.directory, 'inputs') });
  const loop = store.open({ maintenance: { inputStore, topicPlanner: { execute: async () => { throw new Error('fixture offline'); } } } });
  const controller = createSleepController({ loop, inputStore, enabledKinds: [topicKind, 'memory-organize'],
    authorizeInput: async () => ({ synthetic: true }), clock });
  const result = await controller.requestRest(context, { jobs: [
    { kind: 'lora-train', input: {} }, { kind: 'memory-organize', input: {} }, { kind: topicKind, input: {} },
  ] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'light-sleep');
  assert.deepEqual(store.read().lifecycle.jobs.map(({ status, error }) => [status, error]), [
    ['blocked', 'maintenance-training-not-enabled'], ['blocked', 'memory-organize-capability-unavailable'],
    ['failed', 'fixture offline'],
  ]);
  assert.equal((await controller.requestRest(context)).status, 'light-sleep');
  assert.deepEqual(store.read().lifecycle.jobs, []);
});

for (const choice of ['speak', 'wait', 'silence']) {
  test(`wake delegates ${choice} to real F08/F07 with historical timestamps and no fixed reply`, async (t) => {
    const store = fixture(t);
    const loop = store.open();
    const calls = [];
    const schedules = [];
    const events = [];
    let persisted;
    const autonomyController = createAutonomyController({ hostId: 'fixture-host', clock,
      ledger: {
        readSnapshot: async () => ({ events, contacts: [], hypotheses: [] }),
        append: async (event) => { events.push(event); },
      },
      store: { load: async () => persisted, save: async (value) => { persisted = value; } },
      decisionProvider: createDecisionProvider({ clock, provider: { async complete(request) {
        const snapshot = JSON.parse(request.messages[1].content);
        calls.push({ purpose: request.purpose, snapshot });
        return { text: JSON.stringify({ decision: choice, reasonCode: 'fixture-choice',
          triggerEventId: snapshot.triggerEvent.eventId, basedOnContextVersion: snapshot.contextVersion,
          ...(choice === 'speak' ? { topic: 'synthetic topic', draft: 'synthetic draft' } : {}),
          ...(choice === 'wait' ? { suggestedAt: '2026-11-29T12:01:00.000Z' } : {}),
        }) };
      } } }),
    });
    const controller = createSleepController({ loop, autonomyController });
    await loop.sleep([{ jobId: 'fixture-held', kind: topicKind, status: 'running' }]);
    assert.equal((await controller.wake(message('delayed-history'))).status, 'deferred');
    assert.deepEqual(calls, []);
    assert.equal((await controller.requestRest(context)).reason, 'maintenance-running');
    assert.equal((await loop.sleep([])).status, 'light-sleep');
    const ports = {
      readControlState: () => ({ version: 'fixture-control', allowed: true, budgetAvailable: true }),
      readPersonaContext: () => ({ version: 'fixture-persona', personaReference: 'synthetic persona' }),
      readWindowHistory: ({ window: currentWindow }) => ({ version: 'fixture-history', window: currentWindow,
        records: store.read().deferredInputs.map(({ payload }) => ({ id: payload.eventId, kind: 'turn',
          subjectId: payload.subjectId, observedAt: payload.occurredAt, text: payload.payload.text,
          privacy: { level: 'normal', pii: false, redacted: false }, correction: { status: 'active' },
          provenance: { source: 'host_verified', refs: [{ kind: 'turn', userId: payload.subjectId,
            where: payload.window.conversationKey }] },
        })) }),
      scheduleReconsider: (entry) => { schedules.push(entry); return true; },
    };
    const wake = { ...message('wake-signal'), occurredAt: timestamp };
    const restore = store.interruptWrites();
    try {
      assert.deepEqual(await controller.wake(wake, { ports }), { ok: false, reason: 'store' });
      assert.equal(loop.lifecycleSnapshot().status, 'light-sleep');
      assert.deepEqual(calls, []);
    } finally {
      restore();
    }
    const result = await controller.wake(wake, { ports });
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(result.proposal.decision, choice);
    assert.equal(result.eligible, choice === 'speak');
    assert.equal(result.scheduled, choice === 'wait');
    assert.equal(schedules.length, choice === 'wait' ? 1 : 0);
    assert.equal(result.proposal.draft, choice === 'speak' ? 'synthetic draft' : undefined);
    assert.equal(store.read().lifecycle.status, 'active');
    assert.deepEqual(store.read().lifecycle.wakeRequest, { eventId: wake.eventId, receivedAt: timestamp });
    assert.deepEqual(calls.map(({ purpose }) => purpose), ['interaction-decision']);
    assert.equal(calls[0].snapshot.triggerEvent.eventId, wake.eventId);
    assert.deepEqual(calls[0].snapshot.windowHistory.map(({ id, observedAt }) => [id, observedAt]),
      [['delayed-history', occurredAt]]);
    assert.deepEqual(store.turns, [], 'wake only produces a proposal, never a chat turn');
  });
}

test('sleep rejects combined in-flight stock over capacity and restores pending lanes after a write failure', async (t) => {
  const store = fixture(t);
  const release = store.gate();
  const calls = [];
  const onTurn = async (_batch, info) => {
    calls.push(...info.events.map(({ eventId, lane }) => [eventId, lane]));
    if (info.events[0].eventId === 'in-flight') await release.promise;
  };
  const loop = store.open({ maxPending: 2, onTurn });
  assert.equal(loop.followup(message('in-flight')), true);
  assert.equal(loop.inject(message('queued-step')), true);
  assert.equal(loop.followup(message('queued-turn')), true);
  const job = { jobId: 'pending', kind: topicKind, status: 'queued' };
  assert.deepEqual(await loop.sleep([job]), { ok: false, reason: 'sleep-inbox-full' });
  assert.equal(loop.lifecycleSnapshot().status, 'active');
  assert.deepEqual(loop.lifecycleSnapshot().jobs, []);
  release.resolve();
  await loop.whenIdle();
  assert.deepEqual(calls, [['in-flight', 'turn'], ['queued-step', 'step'], ['queued-turn', 'turn']]);
  assert.equal(loop.inject(message('rollback-step')), true);
  const restore = store.interruptWrites();
  try {
    const queued = loop.pendingEvents();
    assert.deepEqual(await loop.sleep([job]), { ok: false, reason: 'store' });
    assert.deepEqual(loop.pendingEvents(), queued);
    assert.deepEqual(loop.lifecycleSnapshot().deferredInputs, []);
  } finally {
    restore();
  }
  assert.equal(loop.followup(message('rollback-trigger')), true);
  await loop.whenIdle();
  assert.deepEqual(calls.slice(3), [['rollback-step', 'step'], ['rollback-trigger', 'turn']]);
});

test('deep sleep shares capacity with in-flight inbox work and stamps undated input only once', async (t) => {
  const store = fixture(t);
  const release = store.gate();
  const loop = store.open({ maxPending: 2, onTurn: async () => release.promise });
  loop.followup(message('in-flight'));
  await loop.sleep([{ jobId: 'held', kind: topicKind, status: 'running' }]);
  assert.equal(loop.inject({ eventId: 'undated', text: 'synthetic' }), true);
  const [deferred] = store.read().deferredInputs;
  assert.equal(new Date(deferred.meta.receivedAt).toISOString(), deferred.meta.receivedAt);
  assert.equal(loop.inject({ eventId: 'undated', text: 'synthetic' }), true);
  assert.deepEqual(store.read().deferredInputs, [deferred]);
  assert.equal(loop.followup(message('overflow')), false);
  release.resolve();
  await loop.whenIdle();
  assert.equal(loop.followup(message('fits-after-turn')), true);
  assert.equal(store.read().deferredInputs.length, 2);
});

for (const boundary of ['cancel', 'cancel-store-failure', 'close']) {
  test(`${boundary} preserves an auditable maintenance boundary and restart only runs pending work`, async (t) => {
    const store = fixture(t);
    const started = store.gate();
    const release = store.gate();
    const ids = [];
    const inputStore = new JobInputStore({ directory: path.join(store.directory, 'inputs') });
    const handler = createMaintenanceJobHandler({ inputStore, topicPlanner: { async execute(input, { signal }) {
      ids.push(input.jobId);
      if (input.order === 'first') {
        started.resolve({ jobId: input.jobId, signal });
        await release.promise;
        if (boundary === 'cancel') throw new Error('fixture canceled running work');
      } else if (boundary === 'cancel-store-failure' && ids.length === 2) {
        assert.equal(signal.aborted, false);
      }
      return { status: 'completed', order: input.order };
    } } });
    const loop = store.open({ onMaintenanceJob: handler });
    const controller = createSleepController({ loop, inputStore, clock, enabledKinds: [topicKind],
      authorizeInput: async ({ input }) => input });
    const caller = new AbortController();
    const pending = controller.requestRest(context, { signal: caller.signal,
      jobs: ['first', 'second'].map((order) => ({ kind: topicKind, input: { order } })) });
    let restore;
    let completedPersisted;
    try {
      const { jobId, signal } = await entered(started, pending);
      const [, second] = store.read().lifecycle.jobs;
      if (boundary === 'cancel') {
        caller.abort();
      } else if (boundary === 'close') {
        await controller.close();
      } else {
        const rename = fs.renameSync;
        t.mock.method(fs, 'renameSync', (source, destination) => {
          if (destination === store.lifecycleFile && source.includes('.tmp-')) {
            const candidate = JSON.parse(fs.readFileSync(source, 'utf8'));
            if (candidate.lifecycle.jobs.some((job) => job.error === 'maintenance-canceled')) {
              completedPersisted = store.read().lifecycle;
              throw Object.assign(new Error('fixture cannot record cancellation'), { code: 'EIO' });
            }
          }
          return rename(source, destination);
        });
        restore = () => t.mock.restoreAll();
        controller.cancel();
      }
      assert.equal(signal.aborted, true);
      release.resolve();
      const result = await pending;
      assert.deepEqual(ids, [jobId]);
      if (boundary === 'cancel') {
        assert.equal(result.status, 'light-sleep');
        assert.deepEqual(result.jobs.map(({ status, error }) => [status, error]), [
          ['canceled', 'fixture canceled running work'], ['canceled', 'maintenance-canceled'],
        ]);
      } else {
        if (boundary === 'close') {
          assert.equal(result.status, 'deep-sleep');
        } else {
          assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: false, reason: 'store' });
          assert.deepEqual(loop.lifecycleSnapshot().jobs, completedPersisted.jobs);
        }
        assert.deepEqual(store.read().lifecycle.jobs.map(({ status }) => status), ['completed', 'queued']);
      }
      restore?.();
      await loop.close();
      const restarted = store.open({ onMaintenanceJob: handler });
      const [first, parallel] = await Promise.all([restarted.resumeMaintenance(), restarted.resumeMaintenance()]);
      assert.deepEqual(first, parallel);
      assert.equal(first.status, 'light-sleep');
      if (boundary === 'cancel') {
        assert.deepEqual(first.jobs, result.jobs);
        assert.deepEqual(ids, [jobId]);
      } else {
        assert.deepEqual(first.jobs.map(({ status }) => status), ['completed', 'completed']);
        assert.deepEqual(ids, [jobId, second.jobId]);
      }
    } finally {
      restore?.();
      release.resolve();
      await pending;
    }
  });
}

test('an explicit reminder becomes due in deep sleep and survives restart without becoming a chat or duplicate delivery', async (t) => {
  const store = fixture(t);
  const reminder = { kind: 'scheduled', intent: 'reminder', proactive: false, text: 'synthetic reminder' };
  const received = store.gate();
  const loop = store.open({ maxPending: 3 });
  const planned = loop.scheduleTask(reminder, 0, 'next-turn', { taskId: 'fixture-reminder' });
  assert.equal(planned.ok, true);
  assert.equal((await loop.sleep([{ jobId: 'paused', kind: topicKind, status: 'running' }])).status, 'deep-sleep');
  assert.equal(loop.followup(message('ordinary')), true);
  await loop.close();
  const restarted = store.open({ onMaintenanceJob: async () => ({ checked: true }), onTurn: async (inputs, info) => {
    store.turns.push({ inputs, task: info.task });
    if (info.task) received.resolve(info.task);
  } });
  assert.equal(restarted.lifecycleSnapshot().status, 'deep-sleep');
  const due = AbortSignal.timeout(3000);
  while (restarted.taskRecord(planned.taskId).status !== 'processing') await delay(10, undefined, { signal: due });
  assert.deepEqual(store.turns, []);
  assert.deepEqual(store.read().deferredInputs.map(({ eventId }) => eventId), ['ordinary', `task:${planned.taskId}`]);
  assert.equal(restarted.taskRecord(planned.taskId).dueAt, planned.dueAt);
  restarted.restorePersistedTasks();
  assert.equal((await restarted.resumeMaintenance()).status, 'light-sleep');
  assert.equal(restarted.wakeForInteraction(message('wake')).status, 'active');
  assert.equal(restarted.releaseDeferredInputs(), 2);
  await restarted.whenIdle();
  assert.deepEqual(store.turns.map(({ inputs, task }) => [inputs, task?.taskId]), [
    [[message('ordinary')], undefined], [[reminder], planned.taskId],
  ]);
  assert.equal((await received.promise).dueAt, planned.dueAt);
  assert.equal(restarted.taskRecord(planned.taskId).status, 'delivery_pending');
  assert.equal(restarted.recordTaskOutcome(planned.taskId, { status: 'sent', receipt: { confirmed: true } }).ok, true);
  await restarted.close();
  const reopened = store.open();
  assert.equal(reopened.taskRecord(planned.taskId).status, 'sent');
  assert.equal(reopened.restorePersistedTasks().restored, 0);
  assert.equal(reopened.releaseDeferredInputs(), 0);
  assert.equal(store.turns.length, 2);
});
