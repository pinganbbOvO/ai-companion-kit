import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgentLoop } from '../src/agent-loop.js';
import { TopicStore } from '../src/autonomy/topic-store.js';
import { LearningDatasetProvider } from '../src/learning/dataset-provider.js';
import { LearningSnapshotStore } from '../src/learning/snapshot-store.js';
import { SourceLedger } from '../src/learning/source-ledger.js';
import { createMaintenanceJobHandler } from '../src/maintenance/job-handler.js';
import { JobInputStore } from '../src/maintenance/job-input-store.js';
import { readSourceVersion } from '../src/maintenance/memory-organizer.js';
import { MAINTENANCE_KINDS, prepareMaintenancePlan } from '../src/maintenance/plan.js';
import { createTopicPlanner } from '../src/maintenance/topic-planner.js';
import { Memory } from '../src/memory.js';

const now = '2026-05-01T00:00:00.000Z';
const later = '2026-05-02T00:00:00.000Z';
const contextVersion = 'fixture-context';
const subjectId = 'fixture-subject';
const grant = { subjectId, scope: 'cli', window: { channel: 'cli', conversationKey: 'fixture' } };
const dataset = {
  records: [{
    id: 'fixture-turn', kind: 'turn', text: '  synthetic\n dialogue  ', profile: 'dialogue',
    provenance: { source: 'synthetic-message', refs: ['fixture-ref'] },
  }],
  options: { profile: 'dialogue', transformationVersion: 'fixture-clean' },
};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'f12-maintenance-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputDirectory = join(directory, 'inputs');
  const openInputs = () => new JobInputStore({ directory: inputDirectory });
  return { directory, inputDirectory, openInputs, inputStore: openInputs() };
}

function proposal(...kinds) {
  return { contextVersion, jobs: kinds.map((kind) => ({ kind, input: { reference: `fixture-${kind}` } })) };
}

function prepare(plan, options) {
  return prepareMaintenancePlan(plan, {
    planId: 'host-fixture-plan', contextVersion, now, enabledKinds: MAINTENANCE_KINDS,
    authorizeInput: () => dataset, ...options,
  });
}

function outcomes(plan) {
  return plan.outcomes.map(({ jobId, ...outcome }) => {
    assert.match(jobId, /^[a-f0-9]{64}$/);
    return outcome;
  });
}

function blocked(message) {
  return { code: 'MAINTENANCE_BLOCKED', message };
}

function record(id) {
  return {
    schemaVersion: 1, id, subjectId, text: 'Likes orange tea', scope: 'private', layer: 'user_fact', kind: 'fact',
    observedAt: now, recordedAt: now, lastConfirmedAt: now, confidence: 0.9, stability: 'stable',
    provenance: { source: 'user_message', refs: [{ kind: 'turn', id: `ref-${id}` }] },
    correction: { status: 'active', supersedes: null, correctedBy: null, tombstone: null },
    privacy: { level: 'normal', pii: false, redacted: false, retainUntil: null },
  };
}

test('authorized inputs survive normalization and replay of running jobs through real F09, F10 and F11/P03', async (t) => {
  const { directory, inputStore, openInputs } = await fixture(t);
  const lifecycleFile = join(directory, 'lifecycle.json');
  const runningFile = join(directory, 'running.json');
  const ledgerDirectory = join(directory, 'ledger');
  const topicDirectory = join(directory, 'topics');
  await Promise.all([mkdir(ledgerDirectory), mkdir(topicDirectory)]);
  const openLedger = () => new SourceLedger({ directory: ledgerDirectory, clock: () => now });
  const ledger = openLedger();
  await ledger.append({
    ...grant, eventId: 'fixture-event', eventVersion: 'event-v1', sourceId: 'fixture-source',
    sourceVersion: 'source-v3', materialVersion: 'material-v1', source: 'inbound', refs: ['fixture-ref'],
    derivedFrom: [], profiles: ['interaction', 'topic'], kind: 'message', observedAt: now, receivedAt: now,
    privacy: { level: 'normal' }, text: '  Searching\n for old photos  ',
  }, grant);
  const [topicMaterial] = await ledger.read({ profile: 'topic', limit: 64 }, grant);
  const datasetProvider = new LearningDatasetProvider({
    ledger, store: new LearningSnapshotStore({ directory: join(directory, 'snapshots') }),
  });
  const datasetInput = await datasetProvider.loadDatasetInput({
    query: { ...grant, profile: 'interaction' }, grant, transformationVersion: 'fixture-clean-v2',
  });
  const openMemory = () => new Memory({ dir: join(directory, 'memory'), layoutVersion: 2, now: () => Date.parse(now) });
  const memory = openMemory();
  const recordIds = ['tea-first', 'tea-second'];
  memory.store.appendBatch({ records: recordIds.map(record) });
  const calls = [];
  function memoryPorts(memoryStore) {
    const receiptFile = join(directory, 'memory-receipt.json');
    return {
      memoryStore, clock: () => Date.parse(now), grant: { synthetic: true, subjectId, scope: 'private', recordIds },
      model: { async complete({ purpose }) {
        calls.push(purpose);
        return { text: JSON.stringify({ operations: [
          { kind: 'merge', sourceIds: recordIds },
          { kind: 'experience', sourceIds: recordIds },
        ] }) };
      } },
      receipts: {
        read() {
          try {
            return JSON.parse(readFileSync(receiptFile, 'utf8'));
          } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
          }
        },
        write(_jobId, receipt) { writeFileSync(receiptFile, JSON.stringify(receipt)); },
      },
    };
  }
  const { status, sourceVersion } = readSourceVersion({ subjectId }, memoryPorts(memory.store));
  assert.equal(status, 'ready');
  const authorized = {
    'memory-organize': { subjectId, sourceVersion },
    'topic-plan': { subjectId, contextVersion, personaVersion: 'persona-v1', personaReference: 'Collects photos',
      sourceGrants: [grant], windows: [{ ...grant, contact: 'none' }] },
    'learning-dataset': { ...datasetInput, grant },
  };
  const requested = proposal('lora-training', ...MAINTENANCE_KINDS);
  const planned = await prepare(requested, { inputStore, authorizeInput: ({ kind, input, contextVersion: version }) => {
    assert.equal(input.reference, `fixture-${kind}`);
    assert.equal(version, contextVersion);
    return authorized[kind];
  } });
  assert.equal(planned.status, 'prepared');
  assert.deepEqual(outcomes(planned), [
    { kind: 'lora-training', status: 'blocked', reason: 'maintenance-training-not-enabled' },
    ...MAINTENANCE_KINDS.map((kind) => ({ kind, status: 'queued', duplicate: false })),
  ]);
  const [trainingJob, memoryJob, topicJob, datasetJob] = planned.jobs;
  const reopenedInputs = openInputs();
  assert.equal(await reopenedInputs.readInput(trainingJob.jobId), null);
  for (const { jobId, kind } of planned.jobs.slice(1)) {
    assert.deepEqual(await reopenedInputs.readInput(jobId), { kind, input: authorized[kind], createdAt: now });
  }

  function openHandler(sourceLedger, memoryStore) {
    const topicStore = new TopicStore({ directory: topicDirectory, sourceLedger });
    const topicPlanner = createTopicPlanner({ store: topicStore, provider: { async complete({ purpose }) {
      calls.push(purpose);
      return { text: JSON.stringify({ topics: [{ text: 'Old photo albums', materialIds: [topicMaterial.id], windowIndex: 0 }] }) };
    } } });
    return createMaintenanceJobHandler({ inputStore: openInputs(), sourceLedger, topicPlanner,
      memoryOrganizerPorts: memoryPorts(memoryStore) });
  }
  const handler = openHandler(ledger, memory.store);
  const turns = [];
  const onTurn = (batch) => turns.push(...batch);
  const first = new AgentLoop({ lifecycleFile, onTurn, onMaintenanceJob: async (job) => {
    assert.equal(Object.hasOwn(job, 'input'), false);
    const saved = JSON.parse(await readFile(lifecycleFile, 'utf8'));
    assert.equal(saved.lifecycle.jobs.find(({ jobId }) => jobId === job.jobId).status, 'running');
    const result = await handler(job);
    if (job.jobId === datasetJob.jobId) {
      await rename(lifecycleFile, runningFile);
      await mkdir(lifecycleFile);
    }
    return result;
  } });
  try {
    assert.deepEqual(await first.sleep(planned.jobs.map((job) => ({ ...job, input: { injected: true } }))),
      { ok: false, reason: 'store' });
  } finally {
    await first.close();
  }
  await rm(lifecycleFile, { recursive: true, force: true });
  await rename(runningFile, lifecycleFile);

  const persisted = JSON.parse(await readFile(lifecycleFile, 'utf8'));
  const [training, organized, topics, running] = persisted.lifecycle.jobs;
  assert.equal(training.error, 'maintenance-training-not-enabled');
  assert.equal(organized.result.status, 'partial');
  assert.equal(organized.result.changes.length, 1);
  const [merge] = organized.result.changes;
  assert.deepEqual(merge.sourceIds, recordIds);
  assert.equal(organized.result.rejections.length, 1);
  assert.equal(topics.result.code, 'saved');
  assert.equal(topics.result.topicIds.length, 1);
  assert.equal(running.status, 'running');
  assert.equal(running.result, undefined);
  const checkpoint = await reopenedInputs.readCheckpoint(datasetJob.jobId);
  assert.equal(checkpoint.preview.included, 1);
  assert.deepEqual(checkpoint.snapshot.samples.map(({ text }) => text), ['Searching for old photos']);
  assert.deepEqual(checkpoint.snapshot.lineage, datasetInput.lineage);
  assert.equal(checkpoint.snapshot.manifest.transformationVersion, 'fixture-clean-v2');
  assert.equal(checkpoint.snapshot.manifest.modelTraining, 'not-run');

  const restartedMemory = openMemory();
  const restartedLedger = openLedger();
  const restartedHandler = openHandler(restartedLedger, restartedMemory.store);
  const resumed = new AgentLoop({ lifecycleFile, onTurn, onMaintenanceJob: restartedHandler });
  try {
    assert.equal(resumed.lifecycleSnapshot().jobs.at(-1).status, 'queued');
    const result = await resumed.resumeMaintenance();
    assert.equal(result.ok, true);
    assert.equal(result.status, 'light-sleep');
    assert.deepEqual(result.jobs.map(({ status }) => status), ['blocked', 'completed', 'completed', 'completed']);
    assert.deepEqual(result.jobs.at(-1).result, checkpoint);
    assert.deepEqual(await restartedHandler(memoryJob), { ...organized.result, replayed: true });
    assert.deepEqual(await restartedHandler(topicJob), { ...topics.result, duplicate: true });
    assert.deepEqual(calls, ['memory-organize', 'topic-planning']);
    assert.deepEqual(turns, []);
    const records = restartedMemory.store.read().byId;
    assert.equal(records.get(merge.recordId).text, 'Likes orange tea');
    for (const id of recordIds) assert.equal(records.get(id).correction.correctedBy, merge.recordId);
    const savedTopics = await new TopicStore({ directory: topicDirectory, sourceLedger: restartedLedger }).readTopics(grant);
    assert.deepEqual(savedTopics.items.map(({ text }) => text), ['Old photo albums']);
    await restartedLedger.tombstone('fixture-event', grant);
    await assert.rejects(restartedHandler(datasetJob), blocked('learning-dataset-source-inactive'));
  } finally {
    await resumed.close();
  }
});

test('invalid or unauthorized proposals cannot write jobs and individual failures leave valid work runnable', async (t) => {
  const { directory, inputStore, openInputs } = await fixture(t);
  const request = proposal('learning-dataset');
  const forbidden = () => assert.fail('invalid proposal reached host authorization');
  assert.deepEqual(await prepareMaintenancePlan(), { status: 'blocked', reason: 'maintenance-plan-unavailable', jobs: [] });
  for (const invalid of [[], { jobs: [null] }, { jobs: [{ kind: 'learning-dataset', input: [] }] },
    { jobs: [{ kind: 'learning-dataset', input: {}, jobId: 'model-controlled' }] },
    { ...request, ignored: undefined }]) {
    assert.deepEqual(await prepare(invalid, { inputStore, authorizeInput: forbidden }),
      { status: 'rejected', reason: 'invalid-maintenance-plan', jobs: [] });
  }
  assert.deepEqual(await prepare({ ...request, contextVersion: 'stale' }, { inputStore, authorizeInput: forbidden }),
    { status: 'rejected', reason: 'stale-context', jobs: [] });
  assert.deepEqual(await readdir(directory), []);

  const invalidDirectory = join(directory, 'ordinary-file');
  await writeFile(invalidDirectory, 'unchanged');
  const failed = await prepare(request, { inputStore: new JobInputStore({ directory: invalidDirectory }) });
  assert.deepEqual(outcomes(failed), [
    { kind: 'learning-dataset', status: 'failed', reason: 'maintenance-input-save-failed' },
  ]);
  assert.deepEqual(failed.jobs, []);
  assert.equal(await readFile(invalidDirectory, 'utf8'), 'unchanged');
  assert.equal(await openInputs().readInput(failed.outcomes[0].jobId), null);

  const mixed = await prepare(proposal('unknown-kind', 'memory-organize', 'topic-plan', 'learning-dataset', 'learning-dataset'), {
    inputStore, enabledKinds: ['topic-plan', 'learning-dataset'],
    authorizeInput({ kind }) {
      if (kind === 'topic-plan') return null;
      return dataset;
    },
  });
  assert.deepEqual(outcomes(mixed), [
    { kind: 'unknown-kind', status: 'rejected', reason: 'unsupported-maintenance-kind' },
    { kind: 'memory-organize', status: 'blocked', reason: 'maintenance-capability-unavailable' },
    { kind: 'topic-plan', status: 'rejected', reason: 'maintenance-input-not-authorized' },
    { kind: 'learning-dataset', status: 'queued', duplicate: false },
    { kind: 'learning-dataset', status: 'queued', duplicate: false },
  ]);
  assert.deepEqual(mixed.jobs.map(({ jobId }) => jobId), mixed.outcomes.slice(3).map(({ jobId }) => jobId));
  for (const { jobId } of mixed.outcomes.slice(0, 3)) assert.equal(await inputStore.readInput(jobId), null);
});

test('immutable job IDs converge on one input and reject a changed job on resubmission', async (t) => {
  const { inputDirectory, inputStore, openInputs } = await fixture(t);
  const request = proposal('learning-dataset');
  const attempts = await Promise.all([prepare(request, { inputStore }), prepare(request, { inputStore: openInputs() })]);
  assert.deepEqual(attempts.map((attempt) => outcomes(attempt)[0].duplicate).sort(), [false, true]);
  assert.deepEqual(attempts[1].jobs, attempts[0].jobs);
  const [{ jobId }] = attempts[0].jobs;
  const duplicate = await prepare(request, { inputStore: openInputs(), now: later });
  assert.equal(duplicate.jobs[0].createdAt, now);
  assert.equal(duplicate.jobs[0].jobId, jobId);
  for (const conflict of [
    await prepare(request, { inputStore, authorizeInput: () => ({ ...dataset, records: [] }) }),
    await prepare(proposal('topic-plan'), { inputStore }),
  ]) {
    assert.deepEqual(conflict.jobs, []);
    assert.equal(conflict.outcomes[0].jobId, jobId);
    assert.equal(conflict.outcomes[0].status, 'rejected');
    assert.equal(conflict.outcomes[0].reason, 'maintenance-job-id-conflict');
  }
  assert.deepEqual(await openInputs().readInput(jobId), { kind: 'learning-dataset', input: dataset, createdAt: now });
  const files = await readdir(inputDirectory);
  assert.equal(files.length, 1);
  assert.match(files[0], /\.input\.json$/);
  const corruptPath = join(inputDirectory, files[0]);
  await writeFile(corruptPath, JSON.stringify({ jobId: 'wrong', stage: 'input', value: {} }));
  await assert.rejects(createMaintenanceJobHandler({ inputStore })(attempts[0].jobs[0]), blocked('maintenance-input-read-failed'));
  assert.throws(() => new JobInputStore(), /directory is required/);
  await assert.rejects(inputStore.readInput(' padded '), /invalid jobId/);
});

test('canceling before or during plan preparation never advertises runnable work', async (t) => {
  const { inputStore, openInputs } = await fixture(t);
  const request = proposal('learning-dataset');
  const canceled = [{ kind: 'learning-dataset', status: 'canceled', reason: 'aborted' }];
  const before = await prepare(request, {
    inputStore, signal: AbortSignal.abort(), authorizeInput: () => assert.fail('aborted plan authorized input'),
  });
  const duringAuthorization = new AbortController();
  const during = await prepare(request, { inputStore, signal: duringAuthorization.signal, authorizeInput({ signal }) {
    assert.equal(signal, duringAuthorization.signal);
    duringAuthorization.abort();
    return dataset;
  } });
  for (const result of [before, during]) {
    assert.equal(result.status, 'canceled');
    assert.deepEqual(result.jobs, []);
    assert.deepEqual(outcomes(result), canceled);
    assert.equal(await openInputs().readInput(result.outcomes[0].jobId), null);
  }
  const duringSave = new AbortController();
  const afterSave = await prepare(request, { signal: duringSave.signal, inputStore: {
    async saveInput(jobId, value) {
      const saved = await inputStore.saveInput(jobId, value);
      duringSave.abort();
      return saved;
    },
  } });
  assert.equal(afterSave.status, 'canceled');
  assert.deepEqual(afterSave.jobs, []);
  assert.deepEqual(outcomes(afterSave), canceled);
  const repeated = await prepare(request, { inputStore: openInputs() });
  assert.deepEqual(outcomes(repeated), [{ kind: 'learning-dataset', status: 'queued', duplicate: true }]);
  assert.equal(repeated.jobs[0].jobId, afterSave.outcomes[0].jobId);
  const failed = await prepare(request, { inputStore, authorizeInput() { throw new Error('fixture auth outage'); } });
  assert.deepEqual(failed.jobs, []);
  assert.deepEqual(outcomes(failed), [{ kind: 'learning-dataset', status: 'failed', reason: 'maintenance-input-authorization-failed' }]);
});

test('handler blocks missing inputs, unsupported work and source failures with auditable reasons', async (t) => {
  const { inputStore } = await fixture(t);
  const handler = createMaintenanceJobHandler({ inputStore, loadDatasetInput: () => assert.fail('legacy fallback') });
  const job = { jobId: 'fixture-job', kind: 'learning-dataset' };
  await assert.rejects(handler(job), blocked('maintenance-input-missing'));
  await assert.rejects(handler({ ...job, kind: 'unknown' }), blocked('unsupported-maintenance-kind: unknown'));
  await assert.rejects(handler({ ...job, kind: 'LoRA' }), blocked('maintenance-training-not-enabled'));
  await assert.rejects(handler(job, { signal: AbortSignal.abort() }), blocked('maintenance-canceled: aborted'));
  const empty = createMaintenanceJobHandler();
  await assert.rejects(empty({ ...job, kind: 'topic-plan' }), blocked('maintenance-input-store-unavailable'));
  const ledger = { async readSnapshot() { throw new Error('fixture source outage'); } };
  await inputStore.saveInput(job.jobId, { kind: job.kind, input: { ...dataset, lineage: { sourceSnapshotId: 'fixture-source' }, grant }, createdAt: now });
  await assert.rejects(handler({ ...job, kind: 'memory-organize' }), blocked('maintenance-job-kind-conflict'));
  await assert.rejects(handler(job), blocked('learning-dataset-source-validation-unavailable'));
  await assert.rejects(createMaintenanceJobHandler({ inputStore, sourceLedger: ledger })(job), blocked('learning-dataset-source-unavailable'));
  assert.equal(await inputStore.readCheckpoint(job.jobId), null);

  const lifecycleFile = join((await fixture(t)).directory, 'lifecycle.json');
  await writeFile(lifecycleFile, JSON.stringify({
    schemaVersion: 1, deferredInputs: [],
    lifecycle: { status: 'deep-sleep', changedAt: now, wakeRequest: null, jobs: [
      { ...job, jobId: 'missing-at-restart', status: 'running' },
      { ...job, kind: 'training', status: 'queued' },
    ] },
  }));
  const loop = new AgentLoop({ lifecycleFile, onTurn: () => {}, onMaintenanceJob: handler });
  try {
    assert.equal(loop.lifecycleSnapshot().jobs[0].status, 'queued');
    const result = await loop.resumeMaintenance();
    assert.equal(result.status, 'light-sleep');
    const saved = JSON.parse(await readFile(lifecycleFile, 'utf8'));
    assert.deepEqual(saved.lifecycle.jobs.map(({ status, error, result: receipt }) => [status, error, receipt]), [
      ['blocked', 'maintenance-input-missing', undefined], ['blocked', 'maintenance-training-not-enabled', undefined],
    ]);
  } finally {
    await loop.close();
  }
});

test('missing processors and native non-success receipts are visible to the caller', async (t) => {
  const { inputStore } = await fixture(t);
  const [memoryJob, topicJob] = await Promise.all(['memory-organize', 'topic-plan'].map(async (kind) => {
    await inputStore.saveInput(kind, { kind, input: { subjectId }, createdAt: now });
    return { kind, jobId: kind };
  }));
  const handler = createMaintenanceJobHandler({ inputStore });
  await assert.rejects(handler(memoryJob), blocked('memory-organize-capability-unavailable'));
  await assert.rejects(handler(topicJob), blocked('topic-plan-capability-unavailable'));
  const cases = [
    [{ status: 'blocked', code: 'fixture-source-blocked' }, blocked('topic-plan: fixture-source-blocked')],
    [{ status: 'cancelled' }, blocked('maintenance-canceled: aborted')],
    [{ status: 'rejected', rejections: [{ reason: 'fixture-rejected' }] }, { message: 'topic-plan: fixture-rejected' }],
    [undefined, { message: 'topic-plan: invalid-result' }],
  ];
  for (const [receipt, error] of cases) {
    const run = createMaintenanceJobHandler({ inputStore, topicPlanner: { execute: () => receipt } });
    await assert.rejects(run(topicJob), { ...error, ...(receipt ? { result: receipt } : {}) });
  }
});

test('legacy dataset loader still works and a host callback keeps precedence without an autonomous plan', async (t) => {
  const { directory } = await fixture(t);
  const job = { jobId: 'legacy-dataset', kind: 'learning-dataset' };
  await assert.rejects(createMaintenanceJobHandler()(job), blocked('learning-dataset-input-provider-unavailable'));
  await assert.rejects(createMaintenanceJobHandler({ loadDatasetInput() { throw new Error('fixture unavailable'); } })(job),
    blocked('learning-dataset-input-unavailable: fixture unavailable'));
  await assert.rejects(createMaintenanceJobHandler({ loadDatasetInput: () => null })(job),
    blocked('learning-dataset-input-required: expected { records: Array, options: Object }'));
  const controller = new AbortController();
  await assert.rejects(createMaintenanceJobHandler({ signal: controller.signal, loadDatasetInput() {
    controller.abort();
    return dataset;
  } })(job), blocked('maintenance-canceled: aborted'));
  const loaded = [];
  const loadDatasetInput = (queued) => { loaded.push(queued.jobId); return dataset; };
  const legacy = new AgentLoop({ lifecycleFile: join(directory, 'legacy.json'), onTurn: () => {}, maintenance: { loadDatasetInput } });
  const explicit = [];
  const custom = new AgentLoop({ lifecycleFile: join(directory, 'custom.json'), onTurn: () => {},
    maintenance: { loadDatasetInput }, onMaintenanceJob(queued) {
      explicit.push(queued.jobId);
      return { fixtureReceipt: true };
    },
  });
  try {
    assert.deepEqual((await custom.sleep()).jobs, []);
    assert.deepEqual(explicit, []);
    assert.deepEqual(loaded, []);
    const legacyResult = (await legacy.sleep([job])).jobs[0].result;
    assert.equal(legacyResult.preview.included, 1);
    assert.deepEqual(legacyResult.snapshot.samples.map(({ text }) => text), ['synthetic dialogue']);
    assert.equal(legacyResult.snapshot.manifest.modelTraining, 'not-run');
    assert.deepEqual((await custom.sleep([job])).jobs[0].result, { fixtureReceipt: true });
    assert.deepEqual(loaded, [job.jobId]);
    assert.deepEqual(explicit, [job.jobId]);
  } finally {
    await Promise.all([legacy.close(), custom.close()]);
  }
});
