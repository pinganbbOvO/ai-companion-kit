import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Memory } from '../src/memory.js';
import { createRuntimeProvider } from '../src/model/runtime-provider.js';
import { execute, preview, readSourceVersion } from '../src/maintenance/memory-organizer.js';

const subjectId = 'synthetic-subject';
const now = Date.UTC(2026, 4, 1);
const normal = { level: 'normal', pii: false, redacted: false, retainUntil: null };
const merge = { kind: 'merge', sourceIds: ['dup-a', 'dup-b'] };
const experience = { kind: 'experience', sourceIds: ['exp-a', 'exp-b'] };

function record(id, text, options = {}) {
  return {
    schemaVersion: 1, id, text, subjectId, scope: 'private', layer: 'user_fact', kind: 'fact',
    observedAt: '2026-01-01T00:00:00.000Z', recordedAt: '2026-01-03T00:00:00.000Z',
    lastConfirmedAt: '2026-01-04T00:00:00.000Z', confidence: 0.85, stability: 'stable',
    provenance: { source: 'user_message', refs: [{ kind: 'turn', id: `fixture-${id}` }] },
    correction: { status: 'active', supersedes: null, correctedBy: null, tombstone: null },
    privacy: normal,
    ...options,
  };
}

function fixture(context, extra = [], { deny = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f09-organizer-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const openMemory = () => new Memory({ dir, layoutVersion: 2, now: () => now });
  const memory = openMemory();
  const records = [record('dup-a', 'Likes orange tea'), record('dup-b', 'Likes orange tea', {
    observedAt: '2026-01-02T00:00:00.000Z', confidence: 0.9,
    privacy: { ...normal, retainUntil: '2026-06-01T00:00:00.000Z' },
  }), ...extra];
  memory.store.appendBatch({ records });
  const openReceipts = () => ({
    read(jobId) {
      const file = path.join(dir, `receipt-${jobId}.json`);
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    },
    write(jobId, checkpoint) {
      const file = path.join(dir, `receipt-${jobId}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(checkpoint));
      fs.renameSync(`${file}.tmp`, file);
    },
  });
  const ports = {
    memoryStore: memory.store, clock: () => now, receipts: openReceipts(),
    grant: { synthetic: true, subjectId, scope: 'private', recordIds: records.map(({ id }) => id)
      .filter((id) => !deny.includes(id)) },
  };
  function request(jobId = 'fixture-job') {
    const version = readSourceVersion({ subjectId }, ports);
    assert.equal(version.status, 'ready');
    assert.match(version.sourceVersion, /^[a-f0-9]{64}$/);
    return { jobId, subjectId, sourceVersion: version.sourceVersion };
  }
  return { memory, openMemory, openReceipts, ports, request };
}

function fakeModel(output, onRequest = () => {}) {
  return createRuntimeProvider({ baseUrl: 'https://model.example.invalid/v1', model: 'model-fixture',
    apiKey: 'fixture-only' }, { fetch: async (_url, options) => {
    onRequest(JSON.parse(options.body));
    const content = typeof output === 'string' ? output : JSON.stringify(output);
    return { ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] }) };
  } });
}

function assertOutcome(result, status, reason) {
  assert.equal(result.status, status);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.rejections, [{ reason }]);
}

test('F05 preview is read-only; execution persists sourced deduplication and grouped experiences only', async (context) => {
  const shared = { layer: 'shared_experience', kind: 'topic' };
  const guess = { provenance: { source: 'model_claim', refs: [{ kind: 'turn', id: 'fixture-guess' }] }, confidence: 0.45 };
  const { memory, ports, request } = fixture(context, [
    record('exp-a', 'Walked beside the lake', shared), record('exp-b', 'Counted red boats', shared),
    record('conf-a', 'Prefers mornings'), record('conf-b', 'Prefers evenings'),
    record('guess', 'May enjoy painting', guess),
    record('boundary-a', 'Values quiet time', { layer: 'relationship', kind: 'trait' }),
    record('boundary-b', 'Values quiet time', { layer: 'relationship', kind: 'trait' }),
  ]);
  const before = memory.listRecords();
  const original = new Map(before.map((entry) => [entry.id, entry]));
  const operations = [merge, experience,
    { kind: 'conflict', sourceIds: ['conf-a', 'conf-b'], preferredId: 'conf-b' },
    { kind: 'hypothesis', sourceIds: ['conf-a', 'guess'] },
    { kind: 'merge', sourceIds: ['boundary-a', 'boundary-b'] },
    { kind: 'merge', sourceIds: ['conf-a', 'guess'] },
    { kind: 'experience', sourceIds: ['conf-a', 'conf-b'] }, experience];
  const input = request();
  let body;
  const plan = await preview(input, { ...ports, model: fakeModel({ operations }, (call) => { body = call; }) });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.sourceVersion, input.sourceVersion);
  assert.equal(body.max_tokens, 1500);
  assert.equal(JSON.parse(body.messages.find(({ role }) => role === 'user').content).length, before.length);
  assert.deepEqual(memory.listRecords(), before);
  assert.equal(ports.receipts.read(input.jobId), null);

  const result = execute(plan, ports);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.rejections, [
    { index: 4, reason: 'not-exact-duplicates' }, { index: 5, reason: 'unconfirmed-source' },
    { index: 6, reason: 'not-shared-experience' }, { index: 7, reason: 'unavailable-destination' },
  ]);
  assert.notEqual(result.resultVersion, input.sourceVersion);
  assert.equal(result.resultVersion, request().sourceVersion);
  assert.deepEqual(result.changes.map(({ kind, sourceIds }) => ({ kind, sourceIds })), [merge, experience]);
  const after = new Map(memory.listRecords().map((entry) => [entry.id, entry]));
  const active = memory.listRecords({ includeInactive: false });
  assert.equal(before.filter(({ text }) => text === 'Likes orange tea').length, 2);
  assert.equal(active.filter(({ text }) => text === 'Likes orange tea').length, 1);
  assert.equal(after.size, before.length + 2);
  const sources = new Map(plan.sources.map((source) => [source.recordId, source]));
  for (const source of plan.sources) {
    const entry = original.get(source.recordId);
    const { observedAt, recordedAt, lastConfirmedAt, confidence, provenance } = entry;
    assert.match(source.recordVersion, /^[a-f0-9]{64}$/);
    assert.deepEqual(source, { recordId: entry.id, recordVersion: source.recordVersion,
      observedAt, recordedAt, lastConfirmedAt, confidence, source: provenance.source, refs: provenance.refs });
  }
  for (const [index, change] of result.changes.entries()) {
    const entry = after.get(change.recordId);
    assert.equal(entry.text, ['Likes orange tea', 'Walked beside the lake / Counted red boats'][index]);
    assert.equal(entry.subjectId, subjectId);
    assert.equal(entry.scope, 'private');
    assert.equal(entry.provenance.source, 'derived');
    assert.equal(entry.confidence, 0.4);
    assert.equal(entry.observedAt, original.get(change.sourceIds[0]).observedAt);
    assert.equal(entry.recordedAt, new Date(now).toISOString());
    assert.equal(entry.lastConfirmedAt, null);
    assert.deepEqual(entry.provenance.refs, change.sourceIds.map((id) => ({
      kind: 'action', line: 'memory-organize', ...sources.get(id), planId: plan.planId,
    })));
  }
  const merged = after.get(result.changes[0].recordId);
  assert.equal(merged.privacy.retainUntil, '2026-06-01T00:00:00.000Z');
  for (const [id, entry] of original) {
    assert.deepEqual(after.get(id), merge.sourceIds.includes(id) ? {
      ...entry, correction: { ...entry.correction, status: 'superseded', correctedBy: merged.id },
    } : entry);
  }
  assert.deepEqual(result.suggestions, operations.slice(2, 4).map((operation) => ({
    ...operation, sources: operation.sourceIds.map((id) => sources.get(id)),
  })));
});

test('restricted, deleted, foreign-subject, other-scope and ungranted input is neither sent nor used', async (context) => {
  const { memory, ports, request } = fixture(context, [
    record('restricted', 'Private green notebook', { privacy: { ...normal, level: 'restricted' } }),
    record('deleted', 'Forgotten blue notebook'),
    record('foreign', 'Another person owns a white notebook', { subjectId: 'synthetic-other' }),
    record('group', 'Group member owns a red notebook', { scope: 'group' }),
    record('ungranted', 'Ungranted orange notebook'),
  ], { deny: ['ungranted'] });
  assert.equal(memory.delete('deleted', { subjectId }), 1);
  const before = memory.listRecords();
  const ids = ['restricted', 'deleted', 'foreign', 'group', 'ungranted'];
  const operations = ids.map((id) => ({ kind: 'conflict', sourceIds: ['dup-a', id] }));
  let sent;
  const plan = await preview(request(), { ...ports, model: fakeModel({ operations }, ({ messages }) => {
    sent = JSON.parse(messages.find(({ role }) => role === 'user').content);
  }) });
  assert.deepEqual(sent.map(({ id, text }) => [id, text]), [['dup-a', 'Likes orange tea'], ['dup-b', 'Likes orange tea']]);
  assert.deepEqual(plan.sources.map(({ recordId }) => recordId), ['dup-a']);
  const applied = execute(plan, ports);
  assert.equal(applied.status, 'rejected');
  assert.deepEqual(applied.changes, []);
  assert.deepEqual(applied.suggestions, []);
  assert.deepEqual(applied.rejections, ['source-private', 'source-deleted', ...Array(3).fill('source-not-authorized')]
    .map((reason, index) => ({ index, reason })));
  assert.deepEqual(memory.listRecords(), before);
  assertOutcome(execute(plan, { ...ports, grant: { ...ports.grant, synthetic: false } }), 'rejected', 'invalid-plan-or-grant');
});

for (const duringModel of [false, true]) {
  test(`a tombstone ${duringModel ? 'during model completion' : 'after preview'} invalidates the source version`, async (context) => {
    const { memory, ports, request } = fixture(context);
    const input = request();
    let deleted;
    const remove = () => { deleted = memory.delete('dup-b', { subjectId }); };
    const plan = await preview(input, { ...ports, model: fakeModel({ operations: [merge] }, () => {
      if (duringModel) remove();
    }) });
    if (!duringModel) {
      assert.equal(plan.status, 'ready');
      remove();
    }
    assert.equal(deleted, 1);
    const result = duringModel ? plan : execute(plan, ports);
    assertOutcome(result, 'rejected', 'stale-source');
    assert.notEqual(result.resultVersion, input.sourceVersion);
    assert.equal(result.resultVersion, request().sourceVersion);
    assert.deepEqual(memory.listRecords({ includeInactive: false }).map(({ id }) => id), ['dup-a']);
    assert.ok(memory.store.read().tombstoneIds.has('dup-b'));
    assert.equal(ports.receipts.read(input.jobId), null);
  });
}

test('lost completion receipt recovers after reopening Memory and rejects a different plan for the same job', async (context) => {
  const { memory, openMemory, openReceipts, ports, request } = fixture(context);
  const input = request();
  const plan = await preview(input, { ...ports, model: fakeModel({ operations: [merge,
    { kind: 'merge', sourceIds: ['dup-a', 'missing'] },
  ] }) });
  const otherPlan = await preview(input, { ...ports, model: fakeModel({ operations: [] }) });
  assert.equal(otherPlan.status, 'ready');
  assertOutcome(execute(plan, { ...ports, receipts: { ...ports.receipts, write(jobId, checkpoint) {
    if (checkpoint.committed) throw new Error('fixture: completion receipt not saved');
    ports.receipts.write(jobId, checkpoint);
  } } }), 'retryable', 'storage-or-receipt-failed');
  assert.equal(ports.receipts.read(input.jobId).committed, false);
  const beforeReplay = memory.store.read();
  assert.equal(memory.listRecords({ includeInactive: false }).length, 1);

  const reopened = openMemory();
  const fresh = { ...ports, memoryStore: reopened.store, receipts: openReceipts() };
  const replay = execute(JSON.parse(JSON.stringify(plan)), fresh);
  assert.equal(replay.status, 'partial');
  assert.equal(replay.replayed, true);
  const [entry] = reopened.listRecords({ includeInactive: false });
  assert.deepEqual(replay.changes, [{ ...merge, recordId: entry.id }]);
  assert.deepEqual(replay.rejections, [{ index: 1, reason: 'source-not-authorized' }]);
  assert.equal(fresh.receipts.read(input.jobId).committed, true);
  assert.deepEqual(execute(plan, fresh), replay);
  assertOutcome(execute(otherPlan, fresh), 'rejected', 'job-conflict');
  assert.equal(reopened.store.read().checksum, beforeReplay.checksum);
});

test('model, invalid output, cancellation and failed batch write keep the original material recoverable', async (context) => {
  const { memory, ports, request } = fixture(context);
  const before = memory.listRecords();
  const input = request();
  const unavailable = createRuntimeProvider({ baseUrl: 'https://model.example.invalid/v1', model: 'model-fixture',
    apiKey: 'fixture-only' }, { fetch: async () => ({ ok: false, status: 429 }) });
  assertOutcome(await preview(input, { ...ports, model: unavailable }), 'retryable', 'rate-limited');
  for (const payload of ['not json', { operations: [{ ...merge, text: 'Invented user statement' }] },
    { operations: [{ ...merge, sourceIds: ['dup-a', 'dup-a'] }] }]) {
    assertOutcome(await preview(input, { ...ports, model: fakeModel(payload) }), 'retryable', 'invalid-output');
  }
  const controller = new AbortController();
  assertOutcome(await preview({ ...input, signal: controller.signal }, {
    ...ports, model: fakeModel({ operations: [merge] }, () => controller.abort()),
  }), 'cancelled', 'aborted');
  const plan = await preview(input, { ...ports, model: fakeModel({ operations: [merge] }) });
  assert.equal(plan.status, 'ready');
  assertOutcome(execute(plan, ports, { signal: controller.signal }), 'cancelled', 'aborted');
  assertOutcome(execute({ ...plan, operations: [] }, ports), 'rejected', 'invalid-plan');
  assert.equal(ports.receipts.read(input.jobId), null);
  const fault = { transaction: (work) => memory.store.transaction((transaction) => work({
    ...transaction, appendBatch() { throw new Error('fixture: batch write failed'); },
  })) };
  assertOutcome(execute(plan, { ...ports, memoryStore: fault }), 'retryable', 'storage-or-receipt-failed');
  assert.deepEqual(memory.listRecords(), before);
  assert.equal(ports.receipts.read(input.jobId).committed, false);
  const retried = execute(plan, ports);
  assert.equal(retried.status, 'completed');
  assert.deepEqual(memory.listRecords({ includeInactive: false }).map(({ id }) => id),
    retried.changes.map(({ recordId }) => recordId));
  assert.equal(ports.receipts.read(input.jobId).committed, true);
});

test('storage read failures and invalid plans return explicit recoverable results', async (context) => {
  const { ports, request } = fixture(context);
  const input = request();
  const throwingStore = { ...ports.memoryStore, read() { throw new Error('fixture: read failed'); } };
  assertOutcome(readSourceVersion({ subjectId }, { ...ports, memoryStore: throwingStore }),
    'retryable', 'storage-unavailable');
  assertOutcome(await preview(input, { ...ports, memoryStore: throwingStore, model: fakeModel({ operations: [] }) }),
    'retryable', 'storage-unavailable');

  let reads = 0;
  const failAfterModel = { ...ports.memoryStore, read() {
    reads += 1;
    if (reads === 2) throw new Error('fixture: source recheck failed');
    return ports.memoryStore.read();
  } };
  assertOutcome(await preview(input, { ...ports, memoryStore: failAfterModel,
    model: fakeModel({ operations: [merge] }) }), 'retryable', 'storage-unavailable');

  const malformedPlan = { status: 'ready', jobId: input.jobId, subjectId,
    sourceVersion: input.sourceVersion, operations: [{ kind: 'unknown', sourceIds: ['dup-a', 'dup-b'] }] };
  assertOutcome(execute(malformedPlan, ports), 'rejected', 'invalid-plan');
});

test('replaying a suggestion receipt filters sources deleted after its first commit', async (context) => {
  const { memory, ports, request } = fixture(context);
  const input = request();
  const plan = await preview(input, { ...ports,
    model: fakeModel({ operations: [{ kind: 'conflict', sourceIds: ['dup-a', 'dup-b'] }] }) });
  assert.equal(plan.status, 'ready');
  const first = execute(plan, ports);
  assert.equal(first.status, 'completed');
  assert.equal(first.suggestions.length, 1);
  assert.equal(memory.delete('dup-a', { subjectId }), 1);

  const replay = execute(plan, ports);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.suggestions, []);
});
