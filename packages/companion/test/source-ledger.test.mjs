import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import fs, { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SourceLedger } from '../src/learning/source-ledger.js';

const now = '2026-11-28T12:00:00.000Z';
const access = { subjectId: 'subject-a', window: { channel: 'synthetic', conversationKey: 'thread-a' }, scope: 'scope-a' };

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'f06-source-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, ledger: new SourceLedger({ directory, clock: () => now, ...options }) };
}

function event(overrides = {}) {
  return {
    ...access,
    eventId: 'event-1', eventVersion: 'event-v1', sourceId: 'source-1', sourceVersion: 'source-v1',
    materialVersion: 'material-v1', source: 'inbound', refs: ['ref-1'], derivedFrom: [],
    profiles: ['interaction', 'memory'], kind: 'message', observedAt: '2026-11-28T11:59:00.000Z',
    receivedAt: now, privacy: { level: 'normal' }, text: 'synthetic sample',
    ...overrides,
  };
}

async function append(ledger, input = event(), grant = access) {
  return ledger.append(input, grant);
}

test('append is idempotent, preserves original time, and isolates profile views', async (t) => {
  const { ledger } = await fixture(t);
  const first = await append(ledger);
  assert.equal(first.duplicate, false);
  assert.equal((await append(ledger)).duplicate, true);
  await assert.rejects(append(ledger, event({ text: 'changed payload' })), { code: 'event-id-conflict' });
  const interaction = await ledger.read({ profile: 'interaction' }, access);
  const memory = await ledger.read({ profile: 'memory' }, access);
  assert.equal(interaction[0].observedAt, '2026-11-28T11:59:00.000Z');
  assert.equal(interaction[0].sourceVersion, 'source-v1');
  assert.notEqual(interaction[0].id, memory[0].id);
  assert.deepEqual(await ledger.read({ profile: 'topic' }, access), []);
  assert.equal((await ledger.read({ profile: 'interaction', limit: 0 }, access)).length, 0);
});

test('provenance categories cannot cross into user experience profiles', async (t) => {
  const { ledger } = await fixture(t);
  await append(ledger, event({ source: 'generated-undelivered', eventId: 'generated', profiles: ['diagnostic'] }));
  await append(ledger, event({ source: 'model-hypothesis', eventId: 'hypothesis', sourceId: 'source-hypothesis', profiles: ['diagnostic'] }));
  await append(ledger, event({ source: 'synthetic-eval', eventId: 'eval', sourceId: 'source-eval', profiles: ['evaluation'] }));
  await append(ledger, event({ source: 'delivered-outbound', eventId: 'delivered', sourceId: 'source-delivered' }));
  assert.equal((await ledger.read({ profile: 'diagnostic' }, access)).length, 2);
  assert.equal((await ledger.read({ profile: 'evaluation' }, access)).length, 1);
  assert.deepEqual((await ledger.read({ profile: 'interaction' }, access)).map(({ provenance }) => provenance), [
    { source: 'delivered-outbound', refs: ['ref-1'] },
  ]);
  await assert.rejects(append(ledger, event({ source: 'generated-undelivered', profiles: ['interaction'] })), { code: 'source-profile-mismatch' });
  await assert.rejects(append(ledger, event({ source: 'delivered-outbound', profiles: ['diagnostic'] })), { code: 'source-profile-mismatch' });
});

test('ratios select per-kind quotas without rewriting the ledger or changing equivalent snapshots', async (t) => {
  const { ledger } = await fixture(t);
  for (const [eventId, kind] of [['message-a', 'message'], ['message-b', 'message'], ['message-c', 'message'], ['note-a', 'note'], ['extra-a', 'extra']]) {
    await append(ledger, event({ eventId, sourceId: eventId, kind }));
  }
  const query = { profile: 'interaction', limit: 3, ratios: { message: 1, note: 1 } };
  const before = await ledger.read({ profile: query.profile }, access);
  const snapshot = await ledger.materialize(query, access);
  const messages = before.filter(({ kind }) => kind === 'message').slice(0, 2);
  const expectedIds = new Set([...messages, before.find(({ kind }) => kind === 'note')].map(({ id }) => id));
  assert.deepEqual(await ledger.read(query, access), before.filter(({ id }) => expectedIds.has(id)));
  assert.equal((await ledger.materialize({ ...query, ratios: { note: 1, message: 1 } }, access)).snapshotId, snapshot.snapshotId);
  assert.deepEqual(await ledger.read({ profile: query.profile, kinds: ['note'] }, access), before.filter(({ kind }) => kind === 'note'));
  assert.deepEqual(await ledger.read({ profile: query.profile }, access), before);
});

test('snapshot IDs are stable and snapshots do not disclose history after invalidation', async (t) => {
  const { directory, ledger } = await fixture(t);
  await append(ledger);
  const first = await ledger.materialize({ profile: 'interaction' }, access);
  const second = await ledger.materialize({ profile: 'interaction' }, access);
  assert.equal(first.snapshotId, second.snapshotId);
  assert.deepEqual(await ledger.readSnapshot(first.snapshotId, { ...access, window: { ...access.window, conversationKey: 'other' } }), null);
  assert.deepEqual(await ledger.readSnapshot(first.snapshotId, access), {
    snapshotId: first.snapshotId, status: 'active', profile: 'interaction',
  });
  const reopened = new SourceLedger({ directory, clock: () => now });
  assert.equal((await reopened.read({ profile: 'interaction' }, access))[0].text, 'synthetic sample');
  const retired = await reopened.tombstone('event-1', access);
  assert.ok(retired.materialIds.length);
  assert.deepEqual(retired.snapshotIds, [first.snapshotId]);
  assert.equal(await readFile(path.join(directory, 'source-ledger.json'), 'utf8').then((raw) => raw.includes('synthetic sample')), false);
  assert.equal((await reopened.readSnapshot(first.snapshotId, access)).status, 'invalidated');
  assert.deepEqual(await reopened.read({ profile: 'interaction' }, access), []);
});

test('correction replaces only the matching source version and invalidates derived lineage', async (t) => {
  const { ledger } = await fixture(t);
  await append(ledger);
  await append(ledger, event({ eventId: 'derived', sourceId: 'derived-source', derivedFrom: ['event-1'], text: 'derived synthetic' }));
  const snap = await ledger.materialize({ profile: 'memory' }, access);
  const correction = event({ eventId: 'event-2', eventVersion: 'event-v2', sourceVersion: 'source-v2', materialVersion: 'material-v2', supersedes: 'event-1', text: 'corrected synthetic' });
  const result = await append(ledger, correction);
  assert.ok(result.affected.materialIds.length);
  assert.deepEqual(result.affected.snapshotIds, [snap.snapshotId]);
  assert.deepEqual((await ledger.read({ profile: 'memory' }, access)).map((row) => row.eventId), ['event-2']);
  await assert.rejects(append(ledger, event({ eventId: 'event-3', sourceVersion: 'source-v3', materialVersion: 'material-v3' })), { code: 'source-version-conflict' });
  await assert.rejects(append(ledger, event({ eventId: 'bad-derived', sourceId: 'bad', derivedFrom: ['missing'] })), { code: 'inactive-origin' });
});

test('a derivation cannot expand its origin policy or attach to a nonexistent correction target', async (t) => {
  const { ledger } = await fixture(t);
  const grant = { ...access, allowSensitive: true };
  await append(ledger, event({ privacy: 'sensitive' }), grant);
  const derivative = event({ eventId: 'derived', sourceId: 'derived-source', derivedFrom: ['event-1'] });
  await assert.rejects(append(ledger, derivative, grant), { code: 'lineage-policy-conflict' });
  await assert.rejects(append(ledger, event({ eventId: 'correction', sourceId: 'missing-source', supersedes: 'event-1' }), grant), { code: 'invalid-correction' });
  assert.deepEqual((await ledger.read({ profile: 'memory' }, grant)).map(({ eventId }) => eventId), ['event-1']);
  assert.deepEqual(await ledger.read({ profile: 'memory' }, access), []);
});

test('scope, sensitive grants, retention, and secret classification enforce material boundaries', async (t) => {
  const { ledger } = await fixture(t);
  const sensitive = event({ privacy: { level: 'sensitive' } });
  await ledger.append(sensitive, { ...access, allowSensitive: true });
  assert.deepEqual(await ledger.read({ profile: 'interaction' }, access), []);
  assert.equal((await ledger.read({ profile: 'interaction' }, { ...access, allowSensitive: true })).length, 1);
  assert.deepEqual(await ledger.read({ profile: 'interaction' }, { ...access, subjectId: 'other' }), []);
  await assert.rejects(ledger.append(event({ eventId: 'wrong-owner', sourceId: 'wrong-owner' }), { ...access, subjectId: 'other' }), { code: 'access-denied' });
  await assert.rejects(append(ledger, event({ eventId: 'restricted', sourceId: 'r', privacy: { level: 'restricted' } })), { code: 'restricted-material' });
  await assert.rejects(append(ledger, event({ eventId: 'pii', sourceId: 'p', privacy: { pii: true } })), { code: 'restricted-material' });
  await assert.rejects(append(ledger, event({ eventId: 'secret', sourceId: 's', text: 'Bearer synthetic-token' })), { code: 'restricted-material' });
  const customCheckerLedger = new SourceLedger({ directory: (await fixture(t)).directory, clock: () => now, isSecret: () => true });
  await assert.rejects(append(customCheckerLedger, event({ eventId: 'custom-secret', sourceId: 'cs', text: 'synthetic' })), { code: 'restricted-material' });
});

test('expiry, explicit exclusion, and malformed query/input errors remain visible', async (t) => {
  let clock = now;
  const { ledger } = await fixture(t, { clock: () => clock });
  await append(ledger, event({ privacy: { retainUntil: '2026-11-28T12:01:00.000Z' } }));
  assert.equal((await ledger.read({ profile: 'interaction' }, access)).length, 1);
  clock = '2026-11-28T12:02:00.000Z';
  assert.deepEqual(await ledger.read({ profile: 'interaction' }, access), []);
  await assert.rejects(ledger.read({ profile: 'unknown' }, access), { code: 'unknown-profile' });
  await assert.rejects(ledger.read({ profile: 'interaction', limit: -1 }, access), { code: 'invalid-limit' });
  await assert.rejects(ledger.read({ profile: 'interaction', ratios: { message: -1 }, limit: 3 }, access), { code: 'invalid-ratios' });
  await assert.rejects(append(ledger, event({ eventId: 'bad-time', sourceId: 'bad-time', observedAt: 'yesterday' })), { code: 'invalid-timestamp' });
  await assert.rejects(append(ledger, event({ eventId: 'bad-time-pair', sourceId: 'bad-time-pair', occurredAt: now })), { code: 'conflicting-original-time' });
  const excluded = await fixture(t);
  await append(excluded.ledger);
  assert.equal((await excluded.ledger.exclude('event-1', access)).status, 'excluded');
  assert.deepEqual(await excluded.ledger.read({ profile: 'interaction' }, access), []);
});

test('invalid source labels, privacy flags, and classifier failures never persist material', async (t) => {
  const { directory, ledger } = await fixture(t, { isSecret: (value) => {
    if (value === 'classifier failure marker') throw new Error('synthetic classifier failure');
    return false;
  } });
  await assert.rejects(append(ledger, event({ eventId: ' padded' })), { code: 'invalid-label' });
  await assert.rejects(append(ledger, event({ privacy: { redacted: 'yes' } })), { code: 'invalid-privacy' });
  await assert.rejects(append(ledger, event({ refs: ['classifier failure marker'] })), { code: 'secret-classification-failed' });
  assert.deepEqual(await ledger.read({ profile: 'memory' }, access), []);
  assert.deepEqual(await readdir(directory), []);
});

test('concurrent writers serialize, and corrupt or invalid stores fail closed', async (t) => {
  const { directory, ledger } = await fixture(t);
  const second = new SourceLedger({ directory, clock: () => now });
  await Promise.all([
    append(ledger, event()),
    append(second, event({ eventId: 'event-2', sourceId: 'source-2', sourceVersion: 'source-v2', materialVersion: 'material-v2' })),
  ]);
  assert.equal((await ledger.read({ profile: 'interaction' }, access)).length, 2);
  await writeFile(path.join(directory, 'source-ledger.json'), '{');
  await assert.rejects(ledger.read({ profile: 'interaction' }, access), { code: 'corrupt-store' });
  await rm(path.join(directory, 'source-ledger.json'));
  await mkdir(path.join(directory, 'source-ledger.json'));
  await assert.rejects(ledger.read({ profile: 'interaction' }, access), { code: 'invalid-store-path' });
  assert.throws(() => new SourceLedger({ directory, lockWaitMs: -1 }), { code: 'invalid-store-options' });
});

test('a non-missing stat error is not interpreted as an empty ledger', async (t) => {
  const { directory, ledger } = await fixture(t);
  const file = path.join(directory, 'source-ledger.json');
  const original = fs.lstat;
  const stat = t.mock.method(fs, 'lstat', async (target, ...options) => {
    if (target === file) throw Object.assign(new Error('synthetic I/O failure'), { code: 'EIO' });
    return original(target, ...options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ledger.read({ profile: 'interaction' }, access), { code: 'store-read-failed' });
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test('failed atomic publication cleans its temporary file and releases the lock', async (t) => {
  const { directory } = await fixture(t);
  const file = path.join(directory, 'source-ledger.json');
  const ledger = new SourceLedger({ directory, clock: () => {
    mkdirSync(file);
    return now;
  } });
  await assert.rejects(append(ledger), { code: 'store-write-failed' });
  assert.deepEqual(await readdir(directory), ['source-ledger.json']);
  await rm(file, { recursive: true });
  const reopened = new SourceLedger({ directory, clock: () => now, lockWaitMs: 0 });
  assert.equal((await append(reopened)).duplicate, false);
});

test('append never creates its host-owned directory or silently cleans material', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'f06-source-ledger-parent-'));
  try {
    const absent = path.join(root, 'host-owned');
    const ledger = new SourceLedger({ directory: absent, isSecret: (value) => value === 'raw marker' });
    await assert.rejects(append(ledger, event({ text: 'raw marker' })), { code: 'restricted-material' });
    await assert.rejects(append(ledger), { code: 'store-lock-failed' });
    await assert.rejects(mkdir(path.join(absent, 'probe')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
