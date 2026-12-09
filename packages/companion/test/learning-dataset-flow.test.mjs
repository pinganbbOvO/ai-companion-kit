import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LearningDatasetProvider } from '../src/learning/dataset-provider.js';
import { SourceLedger } from '../src/learning/source-ledger.js';
import { LearningSnapshotStore } from '../src/learning/snapshot-store.js';

const timestamp = '2026-11-29T12:00:00.000Z';
const grant = {
  subjectId: 'subject-a',
  window: { channel: 'synthetic', conversationKey: 'flow-a' },
  scope: 'scope-a',
};

async function fixture(t, { storeOptions } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'f11-learning-flow-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ledgerDirectory = path.join(directory, 'ledger');
  const snapshotDirectory = path.join(directory, 'snapshots');
  await mkdir(ledgerDirectory, { recursive: true });
  const ledger = new SourceLedger({ directory: ledgerDirectory, clock: () => timestamp });
  const store = new LearningSnapshotStore({ directory: snapshotDirectory, ...storeOptions });
  return { directory, ledgerDirectory, snapshotDirectory, ledger, store, provider: new LearningDatasetProvider({ ledger, store }) };
}

function material(eventId, overrides = {}) {
  return {
    ...grant,
    eventId,
    eventVersion: `${eventId}-event-v1`,
    sourceId: `source-${eventId}`,
    sourceVersion: `${eventId}-source-v1`,
    materialVersion: `${eventId}-material-v1`,
    source: 'inbound',
    refs: [`ref-${eventId}`],
    derivedFrom: [],
    profiles: ['interaction', 'memory'],
    kind: 'message',
    observedAt: timestamp,
    receivedAt: timestamp,
    privacy: { level: 'normal' },
    text: `synthetic text ${eventId}`,
    ...overrides,
  };
}

function job(overrides = {}) {
  return {
    query: { profile: 'interaction', subjectId: grant.subjectId, window: grant.window, scope: grant.scope },
    grant,
    profile: 'interaction',
    transformationVersion: 'clean-v1',
    options: { allowedKinds: ['message'] },
    createdAt: timestamp,
    ...overrides,
  };
}

test('F06 materials flow through P03 cleaning into a durable, profile-scoped snapshot', async (t) => {
  const context = await fixture(t);
  const { ledger, provider, snapshotDirectory, ledgerDirectory } = context;
  await ledger.append(material('kept'), grant);
  await assert.rejects(
    ledger.append(material('restricted', { privacy: { level: 'restricted' } }), grant),
    { code: 'restricted-material' },
  );
  await ledger.append(material('eval', {
    eventVersion: 'eval-v1', sourceId: 'eval-source', sourceVersion: 'eval-source-v1',
    source: 'synthetic-eval', profiles: ['evaluation'], text: 'synthetic evaluation contamination',
  }), grant);

  const input = await provider.loadDatasetInput(job());
  assert.equal(input.preview.mode, 'preview');
  assert.equal(input.preview.included, 1);
  assert.equal(input.records[0].sourceVersion, 'kept-source-v1');
  assert.deepEqual(input.records[0].provenance.refs, ['ref-kept']);
  const published = await Promise.all([provider.publish(job()), provider.publish(job())]);
  assert.equal(published[0].snapshotId, published[1].snapshotId);
  assert.equal(published[0].outcome, 'dataset-snapshot-only');
  assert.equal(published[0].modelTraining, 'not-run');
  const stored = await context.store.read(published[0].snapshotId);
  assert.equal(stored.samples.length, 1);
  assert.equal(JSON.stringify(stored).includes('evaluation contamination'), false);

  const reopenedLedger = new SourceLedger({ directory: ledgerDirectory, clock: () => timestamp });
  const reopenedStore = new LearningSnapshotStore({ directory: snapshotDirectory });
  const reopenedProvider = new LearningDatasetProvider({ ledger: reopenedLedger, store: reopenedStore });
  assert.equal((await reopenedProvider.loadDatasetInput(job())).records.length, 1);
  assert.equal((await reopenedStore.read(published[0].snapshotId)).snapshotId, published[0].snapshotId);
});

test('tombstoned source invalidates its snapshot and rebuilding excludes the deleted body', async (t) => {
  const { ledger, provider, store } = await fixture(t);
  await ledger.append(material('old'), grant);
  const original = await provider.publish(job());
  await ledger.tombstone('old', grant);
  const invalidation = await provider.invalidate(original.snapshotId, grant);
  assert.deepEqual(invalidation, {
    snapshotId: original.snapshotId,
    status: 'invalidated',
  });
  assert.equal(JSON.stringify(invalidation).includes('synthetic text old'), false);
  const invalidatedRead = await store.read(original.snapshotId);
  assert.equal(invalidatedRead.status, 'invalidated');
  assert.equal(Object.hasOwn(invalidatedRead, 'samples'), false);
  assert.equal(JSON.stringify(invalidatedRead).includes('synthetic text old'), false);
  await ledger.append(material('new'), grant);
  const rebuilt = await provider.publish(job({ createdAt: '2026-11-29T12:01:00.000Z' }));
  assert.notEqual(rebuilt.snapshotId, original.snapshotId);
  const rebuiltSnapshot = await store.read(rebuilt.snapshotId);
  assert.deepEqual(rebuiltSnapshot.samples.map(({ sourceId }) => sourceId), [inputSourceId('new')]);
  assert.equal(JSON.stringify(await store.read(rebuilt.snapshotId)).includes('synthetic text old'), false);
});

function inputSourceId(eventId) {
  return createHash('sha256').update(JSON.stringify([eventId, 'interaction'])).digest('hex');
}

test('profile and subject boundaries remain isolated, and unknown source classes are rejected', async (t) => {
  const { ledger, provider } = await fixture(t);
  await ledger.append(material('interaction'), grant);
  await ledger.append(material('other-subject', {
    subjectId: 'subject-b', window: { channel: 'synthetic', conversationKey: 'flow-b' }, scope: 'scope-b',
  }), { subjectId: 'subject-b', window: { channel: 'synthetic', conversationKey: 'flow-b' }, scope: 'scope-b' });
  await assert.rejects(ledger.append(material('unknown', { source: 'unregistered-source' }), grant), { code: 'unknown-source' });
  const interaction = await provider.publish(job());
  const memory = await provider.publish(job({ profile: 'memory', query: { ...job().query, profile: 'memory' } }));
  assert.equal((await provider.loadDatasetInput(job({ query: { ...job().query, subjectId: 'subject-b', window: { channel: 'synthetic', conversationKey: 'flow-b' }, scope: 'scope-b' }, grant: { subjectId: 'subject-b', window: { channel: 'synthetic', conversationKey: 'flow-b' }, scope: 'scope-b' } }))).records.length, 1);
  assert.notEqual(interaction.snapshotId, memory.snapshotId);
  assert.equal(interaction.preview.profile, 'interaction');
  assert.equal(memory.preview.profile, 'memory');
  assert.equal(interaction.preview.included, 1);
});

test('onPersist failure removes the temporary file and preserves the published snapshot', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'f11-persist-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stableStore = new LearningSnapshotStore({ directory });
  const baseline = {
    mode: 'snapshot', snapshotId: 'stable-snapshot', samples: [{ sourceId: 'stable', text: 'preserved' }],
  };
  await stableStore.publish(baseline);
  let callbackArguments;
  const failingStore = new LearningSnapshotStore({
    directory,
    onPersist: async (snapshot, paths) => {
      callbackArguments = { snapshot, paths };
      throw new Error('synthetic persistence failure');
    },
  });
  await assert.rejects(failingStore.publish({
    mode: 'snapshot', snapshotId: 'stable-snapshot', samples: [{ sourceId: 'new', text: 'must not replace' }],
  }), /synthetic persistence failure/);
  assert.equal(callbackArguments.snapshot.snapshotId, 'stable-snapshot');
  assert.equal(path.dirname(callbackArguments.paths.temp), directory);
  assert.equal(path.dirname(callbackArguments.paths.target), directory);
  assert.deepEqual(await stableStore.read('stable-snapshot'), baseline);
  assert.deepEqual((await readdir(directory)).sort(), ['stable-snapshot.json']);
  await assert.rejects(failingStore.read('never-published'), { code: 'ENOENT' });
  assert.deepEqual(await readdir(directory), ['stable-snapshot.json']);
});

test('provider and snapshot store reject incomplete ports', async () => {
  const validLedger = { materialize: async () => ({}), readSnapshot: async () => ({ status: 'active' }) };
  const validStore = { publish: async () => ({}), read: async () => ({}) };
  assert.throws(() => new LearningDatasetProvider(), /source ledger is required/);
  assert.throws(() => new LearningDatasetProvider({ ledger: {}, store: validStore }), /source ledger is required/);
  assert.throws(() => new LearningDatasetProvider({ ledger: validLedger }), /snapshot store is required/);
  assert.throws(() => new LearningDatasetProvider({ ledger: validLedger, store: { read() {} } }), /snapshot store is required/);
  assert.throws(() => new LearningSnapshotStore(), /directory is required/);
  assert.throws(() => new LearningSnapshotStore({ directory: '/tmp/f11-invalid-store', onPersist: true }), /onPersist must be a function/);
});

test('provider keeps a snapshot active while its source snapshot remains active', async (t) => {
  const { ledger, provider } = await fixture(t);
  await ledger.append(material('active'), grant);
  const published = await provider.publish(job());
  assert.deepEqual(await provider.invalidate(published.snapshotId, grant), {
    snapshotId: published.snapshotId,
    status: 'active',
  });
});

async function correctiveFixture(t, storeOptions = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'f11-regression-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ledgerDirectory = path.join(directory, 'ledger');
  const snapshotDirectory = path.join(directory, 'snapshots');
  await mkdir(ledgerDirectory);
  const ledger = new SourceLedger({ directory: ledgerDirectory, clock: () => timestamp });
  const store = new LearningSnapshotStore({ directory: snapshotDirectory, ...storeOptions });
  return { directory, ledgerDirectory, snapshotDirectory, ledger, store, provider: new LearningDatasetProvider({ ledger, store }) };
}

function assertCorrectiveMetadata(snapshot, original, forbiddenBodies) {
  assert.deepEqual(snapshot, {
    mode: original.mode,
    profile: original.profile,
    snapshotId: original.snapshotId,
    manifest: original.manifest,
    lineage: original.lineage,
    status: 'invalidated',
  });
  assert.equal(Object.hasOwn(snapshot, 'samples'), false);
  for (const body of forbiddenBodies) assert.equal(JSON.stringify(snapshot).includes(body), false);
}

test('F11 corrective: real P03 cleaning preserves explicit parameters and isolates source classes', async (t) => {
  const { ledger, provider, store } = await correctiveFixture(t);
  await ledger.append(material('clean-first', { text: '  synthetic\n clean\t first  ' }), grant);
  await ledger.append(material('clean-second'), grant);
  await ledger.append(material('wrong-kind', { kind: 'note' }), grant);
  await ledger.append(material('memory-only', { profiles: ['memory'] }), grant);
  await ledger.append(material('evaluation-only', { source: 'synthetic-eval', profiles: ['evaluation'] }), grant);
  const otherGrant = { ...grant, subjectId: 'corrective-other-subject' };
  await ledger.append(material('other-subject', otherGrant), otherGrant);
  await assert.rejects(ledger.append(material('restricted', { privacy: { level: 'restricted' } }), grant), { code: 'restricted-material' });
  await assert.rejects(ledger.append(material('unknown-class', { source: 'corrective-unknown' }), grant), { code: 'unknown-source' });
  await assert.rejects(provider.loadDatasetInput(job({ profile: 'corrective-unknown' })), { code: 'unknown-profile' });
  const request = job({ query: { ...job().query, limit: 3, ratios: { message: 2, note: 1 } } });
  const input = await provider.loadDatasetInput(request);
  assert.deepEqual(input.records.map(({ id }) => id).sort(), ['clean-first', 'clean-second', 'wrong-kind'].map(inputSourceId).sort());
  assert.equal(input.preview.included, 2);
  assert.equal(input.preview.excluded, 1);
  assert.deepEqual(input.preview.exclusionCounts, { 'kind-not-allowed': 1 });
  assert.deepEqual(input.lineage.parameters, { profile: 'interaction', kinds: null, limit: 3, ratios: { message: 2, note: 1 } });
  assert.equal(input.options.transformationVersion, 'clean-v1');
  assert.equal(input.records.find(({ id }) => id === inputSourceId('clean-first')).sourceVersion, 'clean-first-source-v1');
  assert.deepEqual(input.records.find(({ id }) => id === inputSourceId('clean-first')).provenance.refs, ['ref-clean-first']);
  const published = await provider.publish(request);
  const snapshot = await provider.read(published.snapshotId, grant);
  assert.deepEqual(snapshot.samples.map(({ text }) => text).sort(), ['synthetic clean first', 'synthetic text clean-second']);
  assert.equal(snapshot.manifest.inputDigest, input.preview.inputDigest);
  assert.equal(snapshot.manifest.sourceDigest, input.preview.sourceDigest);
  assert.match(snapshot.manifest.artifactDigest, /^[a-f0-9]{64}$/);
  assert.equal(snapshot.manifest.transformationVersion, 'clean-v1');
  assert.equal(snapshot.manifest.outcome, 'dataset-snapshot-only');
  assert.equal(snapshot.manifest.modelTraining, 'not-run');
  assert.deepEqual(await store.read(published.snapshotId), snapshot);
  const memoryInput = await provider.loadDatasetInput(job({ profile: 'memory' }));
  assert.equal(memoryInput.records.length, 4);
  assert.equal(memoryInput.records.some(({ text }) => text === 'synthetic text memory-only'), true);
  assert.equal(memoryInput.records.every(({ profile }) => profile === 'memory'), true);
  const evaluationInput = await provider.loadDatasetInput(job({ profile: 'evaluation' }));
  assert.deepEqual(evaluationInput.records.map(({ text }) => text), ['synthetic text evaluation-only']);
  const otherInput = await provider.loadDatasetInput(job({ grant: otherGrant, query: { ...job().query, subjectId: otherGrant.subjectId } }));
  assert.deepEqual(otherInput.records.map(({ text }) => text), ['synthetic text other-subject']);
  await assert.rejects(provider.read(published.snapshotId, otherGrant), { code: 'source-snapshot-unavailable' });
});

test('F11 corrective: ordinary provider reads hide tombstoned bodies and persist invalidation across reopen', async (t) => {
  const context = await correctiveFixture(t);
  const { ledger, provider, store, ledgerDirectory, snapshotDirectory } = context;
  await ledger.append(material('deleted-after-publish'), grant);
  const published = await provider.publish(job());
  const original = await provider.read(published.snapshotId, grant);
  assert.equal(original.samples[0].text, 'synthetic text deleted-after-publish');
  await ledger.tombstone('deleted-after-publish', grant);
  const hidden = await provider.read(published.snapshotId, grant);
  assertCorrectiveMetadata(hidden, original, ['synthetic text deleted-after-publish']);
  assert.deepEqual(await store.read(published.snapshotId), hidden);
  const reopenedStore = new LearningSnapshotStore({ directory: snapshotDirectory });
  const reopenedProvider = new LearningDatasetProvider({
    ledger: new SourceLedger({ directory: ledgerDirectory, clock: () => timestamp }),
    store: reopenedStore,
  });
  assert.deepEqual(await reopenedProvider.read(published.snapshotId, grant), hidden);
  assert.deepEqual(await reopenedStore.read(published.snapshotId), hidden);
  await reopenedStore.publish(original);
  assert.deepEqual(await reopenedStore.read(published.snapshotId), hidden);
  const rebuilt = await reopenedProvider.publish(job());
  assert.notEqual(rebuilt.snapshotId, published.snapshotId);
  assert.deepEqual((await reopenedProvider.read(rebuilt.snapshotId, grant)).samples, []);
  assert.deepEqual(await reopenedProvider.invalidate(published.snapshotId, grant), { snapshotId: published.snapshotId, status: 'invalidated' });
});

test('F11 corrective: correction invalidates ordinary reads and rebuild uses only current surviving and added materials', async (t) => {
  const { ledger, provider } = await correctiveFixture(t);
  for (const eventId of ['surviving', 'outdated', 'deleted']) await ledger.append(material(eventId), grant);
  const published = await provider.publish(job());
  const original = await provider.read(published.snapshotId, grant);
  await ledger.append(material('corrected', {
    sourceId: 'source-outdated', supersedes: 'outdated', sourceVersion: 'outdated-source-v2',
  }), grant);
  assertCorrectiveMetadata(await provider.read(published.snapshotId, grant), original, ['synthetic text outdated']);
  await ledger.tombstone('deleted', grant);
  await ledger.append(material('added'), grant);
  const rebuilt = await provider.publish(job());
  const snapshot = await provider.read(rebuilt.snapshotId, grant);
  assert.notEqual(snapshot.snapshotId, original.snapshotId);
  assert.deepEqual(snapshot.samples.map(({ text }) => text).sort(), ['synthetic text added', 'synthetic text corrected', 'synthetic text surviving']);
  assert.equal(JSON.stringify(snapshot).includes('synthetic text outdated'), false);
  assert.equal(JSON.stringify(snapshot).includes('synthetic text deleted'), false);
  const input = await provider.loadDatasetInput(job());
  assert.equal(input.records.find(({ sourceEventId }) => sourceEventId === 'corrected').sourceVersion, 'outdated-source-v2');
});

test('F11 corrective: concurrent idempotent publication reopens without partial snapshot files', async (t) => {
  const { ledger, provider, snapshotDirectory, ledgerDirectory } = await correctiveFixture(t);
  await ledger.append(material('concurrent'), grant);
  const results = await Promise.all(Array.from({ length: 4 }, () => provider.publish(job())));
  assert.equal(new Set(results.map(({ snapshotId }) => snapshotId)).size, 1);
  assert.deepEqual(await readdir(snapshotDirectory), [`${results[0].snapshotId}.json`]);
  const reopened = new LearningDatasetProvider({
    ledger: new SourceLedger({ directory: ledgerDirectory, clock: () => timestamp }),
    store: new LearningSnapshotStore({ directory: snapshotDirectory }),
  });
  const snapshot = await reopened.read(results[0].snapshotId, grant);
  assert.deepEqual(snapshot.samples.map(({ text }) => text), ['synthetic text concurrent']);
  assert.equal((await reopened.publish(job())).snapshotId, snapshot.snapshotId);
  assert.notEqual((await reopened.publish(job({ transformationVersion: 'clean-v2' }))).snapshotId, snapshot.snapshotId);
});

test('F11 corrective: delayed same-ID publication cannot revive a tombstoned snapshot', async (t) => {
  let releasePublication;
  let enteredPublication;
  const blocked = new Promise((resolve) => { enteredPublication = resolve; });
  const released = new Promise((resolve) => { releasePublication = resolve; });
  const { ledger, provider, store, snapshotDirectory } = await correctiveFixture(t);
  await ledger.append(material('delayed'), grant);
  const published = await provider.publish(job());
  const original = await provider.read(published.snapshotId, grant);
  const delayedStore = new LearningSnapshotStore({
    directory: snapshotDirectory,
    onPersist: async () => { enteredPublication(); await released; },
  });
  const pending = delayedStore.publish(original);
  try {
    await blocked;
    await ledger.tombstone('delayed', grant);
    assertCorrectiveMetadata(await provider.read(published.snapshotId, grant), original, ['synthetic text delayed']);
  } finally {
    releasePublication();
    await pending;
  }
  assertCorrectiveMetadata(await store.read(published.snapshotId), original, ['synthetic text delayed']);
  assertCorrectiveMetadata(await new LearningSnapshotStore({ directory: snapshotDirectory }).read(published.snapshotId), original, ['synthetic text delayed']);
  assert.deepEqual((await readdir(snapshotDirectory)).sort(), [`${published.snapshotId}.invalidated`, `${published.snapshotId}.json`].sort());
});

test('F11 corrective: onPersist exceptions clean real temporary files and preserve absent or existing targets', async (t) => {
  const { readFile, lstat } = await import('node:fs/promises');
  const { snapshotDirectory, store } = await correctiveFixture(t);
  const stable = { mode: 'snapshot', snapshotId: 'corrective-stable', samples: [{ text: 'synthetic preserved body' }] };
  await store.publish(stable);
  const stableBytes = await readFile(path.join(snapshotDirectory, 'corrective-stable.json'));
  const failure = new Error('synthetic onPersist failure');
  const observed = [];
  const failingStore = new LearningSnapshotStore({
    directory: snapshotDirectory,
    onPersist: async (snapshot, paths) => {
      observed.push(paths);
      assert.deepEqual(JSON.parse(await readFile(paths.temp, 'utf8')), snapshot);
      assert.equal((await lstat(paths.temp)).isFile(), true);
      throw failure;
    },
  });
  for (const snapshotId of ['corrective-new', 'corrective-stable']) {
    await assert.rejects(failingStore.publish({ mode: 'snapshot', snapshotId, samples: [{ text: 'synthetic replacement' }] }), (error) => error === failure);
    const paths = observed.at(-1);
    assert.equal(path.dirname(paths.temp), snapshotDirectory);
    await assert.rejects(lstat(paths.temp), { code: 'ENOENT' });
    assert.deepEqual(await readFile(path.join(snapshotDirectory, 'corrective-stable.json')), stableBytes);
    assert.deepEqual(await readdir(snapshotDirectory), ['corrective-stable.json']);
  }
  assert.equal(observed.length, 2);
  await assert.rejects(store.read('corrective-new'), { code: 'ENOENT' });
  assert.deepEqual(await store.read('corrective-stable'), stable);
  await assert.rejects(failingStore.invalidate('corrective-stable'), (error) => error === failure);
  assert.equal(observed.length, 3);
  await assert.rejects(lstat(observed.at(-1).temp), { code: 'ENOENT' });
  await assert.rejects(lstat(observed.at(-1).target), { code: 'ENOENT' });
  assert.deepEqual(await store.read('corrective-stable'), stable);
  assert.deepEqual(await readdir(snapshotDirectory), ['corrective-stable.json']);
});

test('F11 corrective: legacy invalidated snapshots expose only audit metadata', async (t) => {
  const { writeFile } = await import('node:fs/promises');
  const { ledger, provider, store, snapshotDirectory } = await correctiveFixture(t);
  await ledger.append(material('legacy'), grant);
  const published = await provider.publish(job());
  const original = await provider.read(published.snapshotId, grant);
  await writeFile(path.join(snapshotDirectory, `${published.snapshotId}.json`), JSON.stringify({ ...original, status: 'invalidated' }));
  assertCorrectiveMetadata(await store.read(published.snapshotId), original, ['synthetic text legacy']);
  assertCorrectiveMetadata(await provider.read(published.snapshotId, grant), original, ['synthetic text legacy']);
  assert.deepEqual(await store.invalidate(published.snapshotId), { snapshotId: published.snapshotId, status: 'invalidated' });
  await store.publish(original);
  assertCorrectiveMetadata(await store.read(published.snapshotId), original, ['synthetic text legacy']);
});

test('F11 corrective: missing source lineage fails closed and malformed jobs or snapshots are rejected', async (t) => {
  const { ledger, provider, store } = await correctiveFixture(t);
  for (const request of [undefined, {}, { query: {} }, { grant }]) {
    await assert.rejects(provider.loadDatasetInput(request), /job query and grant are required/);
  }
  for (const snapshot of [undefined, {}, { mode: 'preview', snapshotId: 'invalid' }, { mode: 'snapshot' }]) {
    await assert.rejects(store.publish(snapshot), /a dataset snapshot is required/);
  }
  await ledger.append(material('missing-lineage'), grant);
  const published = await provider.publish(job());
  const inaccessible = new LearningDatasetProvider({ ledger: { materialize: ledger.materialize.bind(ledger), readSnapshot: async () => null }, store });
  await assert.rejects(inaccessible.read(published.snapshotId, grant), { code: 'source-snapshot-unavailable' });
  const fallback = await provider.loadDatasetInput(job({ profile: undefined, transformationVersion: undefined }));
  assert.equal(fallback.options.profile, 'interaction');
  assert.equal(fallback.options.transformationVersion, '1');
});

test('F11 batch6: cross-store same-target publication obeys Windows sharing semantics', { timeout: 15000 }, async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const moduleUrl = new URL('../src/learning/snapshot-store.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import filesystem from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import os from 'node:os';
    import path from 'node:path';
    const directory = await filesystem.mkdtemp(path.join(os.tmpdir(), 'f11-batch6-sharing-'));
    const originalRename = filesystem.rename;
    const originalReadFile = filesystem.readFile;
    const activeRenames = new Set();
    const activeReaders = new Map();
    let conflicts = 0;
    let commits = 0;
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    const sharingViolation = () => Object.assign(new Error('synthetic Windows target sharing violation'), { code: 'EPERM' });
    filesystem.rename = async (source, target) => {
      if (activeRenames.has(target) || activeReaders.get(target)) {
        conflicts += 1;
        throw sharingViolation();
      }
      activeRenames.add(target);
      try {
        await pause();
        await originalRename(source, target);
        commits += 1;
      } finally {
        activeRenames.delete(target);
      }
    };
    filesystem.readFile = async (target, ...options) => {
      if (activeRenames.has(target)) {
        conflicts += 1;
        throw sharingViolation();
      }
      activeReaders.set(target, (activeReaders.get(target) ?? 0) + 1);
      try {
        await pause();
        return await originalReadFile(target, ...options);
      } finally {
        activeReaders.set(target, activeReaders.get(target) - 1);
      }
    };
    syncBuiltinESMExports();
    try {
      const { LearningSnapshotStore } = await import(${JSON.stringify(moduleUrl)});
      const snapshotId = 'batch6-shared';
      const snapshots = Array.from({ length: 8 }, (_, index) => ({
        mode: 'snapshot', profile: 'interaction', snapshotId,
        manifest: { inputFingerprint: 'synthetic-input', transformationVersion: 'synthetic-v1', writer: index },
        lineage: { refs: ['synthetic-ref'], sourceVersion: 'synthetic-source-v1' },
        samples: [{ text: 'synthetic body ' + index }],
      }));
      await new LearningSnapshotStore({ directory }).publish(snapshots[0]);
      let staged = 0;
      let release;
      const ready = new Promise((resolve) => { release = resolve; });
      const stores = snapshots.map(() => new LearningSnapshotStore({
        directory,
        onPersist: async (snapshot, paths) => {
          assert.equal(path.dirname(paths.temp), directory);
          assert.deepEqual(JSON.parse(await originalReadFile(paths.temp, 'utf8')), snapshot);
          staged += 1;
          if (staged === snapshots.length) release();
          await ready;
        },
      }));
      const publishing = stores.map((store, index) => store.publish(snapshots[index]));
      await ready;
      const reading = Array.from({ length: 16 }, (_, index) => stores[index % stores.length].read(snapshotId));
      const results = await Promise.all(publishing);
      const reads = await Promise.all(reading);
      for (const result of results) assert.deepEqual(result, { snapshotId, path: path.join(directory, snapshotId + '.json') });
      for (const snapshot of reads) assert.ok(snapshots.some((candidate) => JSON.stringify(candidate) === JSON.stringify(snapshot)));
      const finalJson = JSON.parse(await originalReadFile(path.join(directory, snapshotId + '.json'), 'utf8'));
      assert.ok(snapshots.some((snapshot) => JSON.stringify(snapshot) === JSON.stringify(finalJson)));
      assert.deepEqual(await new LearningSnapshotStore({ directory }).read(snapshotId), finalJson);
      assert.deepEqual(await filesystem.readdir(directory), [snapshotId + '.json']);
      assert.equal(conflicts, 0);
      assert.equal(commits, 9);
      assert.equal(activeRenames.size, 0);
      assert.ok([...activeReaders.values()].every((count) => count === 0));
      console.log(JSON.stringify({ writers: staged, reads: reads.length, commits, conflicts, reopened: true, leftovers: 0 }));
    } finally {
      filesystem.rename = originalRename;
      filesystem.readFile = originalReadFile;
      syncBuiltinESMExports();
      await filesystem.rm(directory, { recursive: true, force: true });
    }
  `;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 12000 });
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout), { writers: 8, reads: 16, commits: 9, conflicts: 0, reopened: true, leftovers: 0 });
});

test('F11 batch6: cross-store invalidation wins over an already staged replacement', { timeout: 10000 }, async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { ledger, provider, store, snapshotDirectory } = await correctiveFixture(t);
  await ledger.append(material('batch6-invalidation'), grant);
  const published = await provider.publish(job());
  const original = await store.read(published.snapshotId);
  const originalBytes = await readFile(published.path);
  let release;
  let signalStaged;
  let stagedPath;
  const staged = new Promise((resolve) => { signalStaged = resolve; });
  const resume = new Promise((resolve) => { release = resolve; });
  const writer = new LearningSnapshotStore({
    directory: snapshotDirectory,
    onPersist: async (snapshot, paths) => {
      stagedPath = paths.temp;
      signalStaged();
      await resume;
    },
  });
  const replacement = { ...original, samples: [{ text: 'synthetic replacement must not revive' }] };
  const pending = writer.publish(replacement);
  try {
    await staged;
    assert.deepEqual(JSON.parse(await readFile(stagedPath, 'utf8')), replacement);
    assert.deepEqual(await readFile(published.path), originalBytes);
    const invalidators = Array.from({ length: 4 }, () => new LearningSnapshotStore({ directory: snapshotDirectory }));
    const results = await Promise.all(invalidators.map((invalidator) => invalidator.invalidate(published.snapshotId)));
    for (const result of results) assert.deepEqual(result, { snapshotId: published.snapshotId, status: 'invalidated' });
    assert.deepEqual(JSON.parse(await readFile(path.join(snapshotDirectory, `${published.snapshotId}.invalidated`), 'utf8')), results[0]);
  } finally {
    release();
    await pending;
  }
  assert.deepEqual(await readFile(published.path), originalBytes);
  const reopened = new LearningSnapshotStore({ directory: snapshotDirectory });
  assertCorrectiveMetadata(await reopened.read(published.snapshotId), original, ['synthetic text batch6-invalidation', 'synthetic replacement must not revive']);
  await reopened.publish(replacement);
  assertCorrectiveMetadata(await reopened.read(published.snapshotId), original, ['synthetic replacement must not revive']);
  assert.deepEqual((await readdir(snapshotDirectory)).sort(), [`${published.snapshotId}.invalidated`, `${published.snapshotId}.json`].sort());
});

test('F11 batch6: a rejected queued read does not poison subsequent same-target operations', async (t) => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const { store, snapshotDirectory } = await correctiveFixture(t);
  await mkdir(snapshotDirectory, { recursive: true });
  const snapshotId = 'batch6-queue-recovery';
  const target = path.join(snapshotDirectory, `${snapshotId}.json`);
  await writeFile(target, '{synthetic malformed JSON');
  const other = new LearningSnapshotStore({ directory: snapshotDirectory });
  const failures = await Promise.allSettled([store.read(snapshotId), other.read(snapshotId), store.read(snapshotId)]);
  for (const failure of failures) {
    assert.equal(failure.status, 'rejected');
    assert.ok(failure.reason instanceof SyntaxError);
  }
  const snapshot = { mode: 'snapshot', snapshotId, manifest: { version: 'synthetic-v1' }, lineage: { refs: ['synthetic-ref'] }, samples: [] };
  await writeFile(target, JSON.stringify(snapshot));
  assert.deepEqual(await Promise.all([store.read(snapshotId), other.read(snapshotId)]), [snapshot, snapshot]);
  await other.publish(snapshot);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), snapshot);
  assert.deepEqual(await new LearningSnapshotStore({ directory: snapshotDirectory }).read(snapshotId), snapshot);
  assert.deepEqual(await readdir(snapshotDirectory), [`${snapshotId}.json`]);
});
