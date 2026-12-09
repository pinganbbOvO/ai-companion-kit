import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InteractionLedger } from '../src/autonomy/interaction-ledger.js';

const schemaVersion = 1;
const hostId = 'fixture-host';
const subjectId = 'fixture-subject';
const qq = { channel: 'qq', conversationKey: 'same-local-key' };
const web = { channel: 'web', conversationKey: 'same-local-key' };
const occurredAt = '2026-11-28T08:00:00.12+08:00';
const later = '2026-11-28T00:01:00Z';
const recordedAt = '2026-11-28T00:10:00Z';
const windowScope = { hostId, window: qq };
const subjectScope = { ...windowScope, subjectId };
const bodySample = 'synthetic private message';

function event(eventId, kind = 'inbound', overrides = {}) {
  return { schemaVersion, hostId, eventId, kind, occurredAt, window: qq, sourceRefs: [`source:${eventId}`], ...overrides };
}

function receipt(eventId, status = 'sent', overrides = {}) {
  return event(eventId, 'delivery-result', { status, ...overrides });
}

function invalidate(eventId, sourceRef) {
  return { schemaVersion, hostId, eventId, kind: 'invalidate-source', occurredAt: later, sourceRef };
}

function evidence(input) {
  const { eventId, window, occurredAt, sourceRefs } = input;
  return { eventId, window, occurredAt, sourceRefs };
}

async function fixture(context) {
  const root = await fs.mkdtemp(join(tmpdir(), 'interaction-ledger-test-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = join(root, 'ledger');
  const open = (clock = () => recordedAt) => new InteractionLedger({ directory, clock });
  return { directory, open };
}

async function seedCommit(directory, sequence, text) {
  const entry = join(directory, `${String(sequence).padStart(16, '0')}.entry`);
  await fs.mkdir(entry, { recursive: true });
  await fs.writeFile(join(entry, 'record.json'), text);
}

function errorCode(code) {
  return { code, message: code };
}

test('concurrent writers publish each event once and restore its original window and time', async (context) => {
  const { open } = await fixture(context);
  const ledger = open();
  assert.deepEqual(await ledger.readSnapshot(windowScope), {
    schemaVersion, version: 0, events: [], hypotheses: [], contacts: [],
  });
  const first = event('first', 'inbound', { sourceRefs: ['source:z', 'source:a', 'source:z'] });
  const replay = { ...first, subjectId: null, sourceRefs: ['source:a', 'source:z'] };
  const second = event('second');
  const results = await Promise.all([ledger.append(first), open().append(replay), open().append(second)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['appended', 'appended', 'duplicate']);
  assert.deepEqual(results.filter(({ status }) => status === 'appended').map(({ version }) => version).sort(), [1, 2]);

  const reopened = open(() => { throw new Error('replaying must not consult the clock'); });
  assert.deepEqual(await reopened.append(replay), { status: 'duplicate', version: 2 });
  await assert.rejects(reopened.append({ ...first, window: web }), errorCode('event-conflict'));
  const { version, events } = await reopened.readSnapshot(windowScope);
  assert.equal(version, 2);
  assert.deepEqual(events.sort((left, right) => left.eventId.localeCompare(right.eventId)), [
    { ...replay, recordedAt },
    { ...second, subjectId: null, recordedAt },
  ]);
});

test('only sent can be pending; proposals, generated output and other delivery results never imply read', async (context) => {
  const { open } = await fixture(context);
  const ledger = open();
  const proposal = event('proposal', 'proposal');
  const generated = event('generated', 'generated');
  await ledger.append(proposal);
  await ledger.append(generated);
  const generatedOnly = await open().readSnapshot(windowScope);
  assert.deepEqual(generatedOnly.events.map(({ kind }) => kind), ['proposal', 'generated']);
  assert.deepEqual(generatedOnly.contacts, []);

  const results = ['sent', 'accepted', 'unknown', 'failed', 'skipped'].map((status) => receipt(status, status));
  for (const result of results) await ledger.append(result);
  const [sent, accepted, unknown] = results;
  const unconfirmed = [accepted, unknown].map((result) => ({
    ...evidence(result), deliveryStatus: result.status, responseStatus: 'unconfirmed', subsequentInbound: null,
  }));
  const pending = { ...evidence(sent), deliveryStatus: 'sent', responseStatus: 'pending', subsequentInbound: null };
  const before = await open().readSnapshot(windowScope);
  assert.deepEqual(before.events.filter(({ kind }) => kind === 'delivery-result').map(({ status }) => status),
    ['sent', 'accepted', 'unknown', 'failed', 'skipped']);
  assert.deepEqual(before.contacts, [pending, ...unconfirmed]);

  const inbound = event('same-window-inbound', 'inbound', { occurredAt: later });
  await ledger.append(inbound);
  assert.deepEqual((await open().readSnapshot(windowScope)).contacts, [
    { ...pending, responseStatus: 'inbound-observed', subsequentInbound: evidence(inbound) }, ...unconfirmed,
  ]);
});

test('host, channel and explicit subject delimit which strictly later inbound updates a contact', async (context) => {
  const { open } = await fixture(context);
  const ledger = open();
  const unbound = receipt('unbound');
  const bound = receipt('bound', 'sent', { subjectId });
  await ledger.append(unbound);
  await ledger.append(bound);
  const otherHost = 'other-fixture-host';
  for (const input of [
    event('bound', 'inbound', { hostId: otherHost, window: web, subjectId, occurredAt: later }),
    event('unbound-web', 'inbound', { window: web, occurredAt: later }),
    event('other-subject', 'inbound', { subjectId: 'other-fixture-subject', occurredAt: later }),
    event('unbound-same-time', 'inbound', { occurredAt: '2026-11-28T00:00:00.120Z' }),
    event('bound-before-contact', 'inbound', { window: web, subjectId, occurredAt: '2026-11-27T23:59:59Z' }),
  ]) await ledger.append(input);
  for (const [scope, contact] of [[windowScope, unbound], [subjectScope, bound]]) {
    assert.deepEqual((await open().readSnapshot(scope)).contacts, [{
      ...evidence(contact), deliveryStatus: 'sent', responseStatus: 'pending', subsequentInbound: null,
    }]);
  }
  assert.equal((await ledger.readSnapshot({ hostId: otherHost, subjectId })).version, 1);

  await ledger.append(event('most-recent', 'inbound', { window: web, subjectId, occurredAt: '2026-11-28T00:02:00Z' }));
  const reply = event('explicit-cross-window', 'inbound', { window: web, subjectId, occurredAt: later });
  await ledger.append(reply);
  const qqSnapshot = await open().readSnapshot(subjectScope);
  assert.equal(qqSnapshot.version, 8);
  assert.deepEqual(qqSnapshot.events.map(({ eventId }) => eventId), ['bound']);
  assert.deepEqual(qqSnapshot.contacts, [{
    ...evidence(bound), deliveryStatus: 'sent', responseStatus: 'inbound-observed', subsequentInbound: evidence(reply),
  }]);
  assert.equal((await ledger.readSnapshot(windowScope)).contacts[0].responseStatus, 'pending');
  assert.deepEqual((await ledger.readSnapshot({ hostId, subjectId })).events.map(({ eventId }) => eventId),
    ['bound', 'bound-before-contact', 'most-recent', 'explicit-cross-window']);
});

test('hypotheses remain distinct from facts and only attributable corrections update them', async (context) => {
  const { open } = await fixture(context);
  const ledger = open();
  const hypothesis = event('busy-guess', 'hypothesis', { subjectId, hypothesisCode: 'possibly-busy' });
  await ledger.append(hypothesis);
  const correction = (id, overrides = {}) => event(id, 'inbound', {
    window: web, subjectId, occurredAt: later, correctsHypothesisId: hypothesis.eventId, ...overrides,
  });
  await ledger.append(correction('wrong-subject', { subjectId: 'different-subject' }));
  await ledger.append(correction('wrong-target', { correctsHypothesisId: 'different-hypothesis' }));
  await ledger.append(correction('not-later', { occurredAt }));
  assert.deepEqual((await open().readSnapshot(subjectScope)).hypotheses,
    [{ eventId: hypothesis.eventId, status: 'active', correction: null }]);

  const explanation = correction('user-explanation');
  await ledger.append(explanation);
  const corrected = await open().readSnapshot({ hostId, subjectId });
  assert.deepEqual(corrected.hypotheses, [{
    eventId: hypothesis.eventId, status: 'corrected', correction: evidence(explanation),
  }]);
  assert.deepEqual(corrected.events.find(({ eventId }) => eventId === hypothesis.eventId), { ...hypothesis, recordedAt });
  assert.deepEqual(corrected.events.find(({ eventId }) => eventId === explanation.eventId), {
    ...event('user-explanation', 'inbound', { window: web, subjectId, occurredAt: later }), recordedAt,
  });
});

test('invalidation removes derived events and evidence on reopen without affecting another host', async (context) => {
  const { open } = await fixture(context);
  const ledger = open();
  const shared = 'source:deleted';
  const hypothesis = event('hypothesis', 'hypothesis', { subjectId, hypothesisCode: 'possibly-busy' });
  const sent = receipt('sent', 'sent', { subjectId });
  const derived = receipt('derived-receipt', 'accepted', { subjectId, sourceRefs: [shared, 'source:receipt'] });
  const reply = event('reply', 'inbound', { subjectId, window: web, occurredAt: later, sourceRefs: [shared],
    correctsHypothesisId: hypothesis.eventId });
  const otherHost = { ...reply, hostId: 'separate-host' };
  for (const input of [hypothesis, sent, derived, reply, otherHost]) await ledger.append(input);
  const scope = { hostId, subjectId };
  const before = await ledger.readSnapshot(scope);
  assert.deepEqual(before.contacts.map(({ responseStatus }) => responseStatus), ['inbound-observed', 'unconfirmed']);
  assert.deepEqual(before.hypotheses[0].correction, evidence(reply));

  await ledger.append(invalidate('remove-original', shared));
  const lateDerivative = event('late-derivative', 'generated', { subjectId, sourceRefs: [shared] });
  await ledger.append(lateDerivative);
  const reopened = open();
  assert.deepEqual(await reopened.append(reply), { status: 'duplicate', version: 6 });
  assert.deepEqual(await reopened.readSnapshot(scope), {
    schemaVersion, version: 6, events: [{ ...hypothesis, recordedAt }, { ...sent, recordedAt }],
    hypotheses: [{ eventId: hypothesis.eventId, status: 'active', correction: null }],
    contacts: [{ ...evidence(sent), deliveryStatus: 'sent', responseStatus: 'pending', subsequentInbound: null }],
  });
  const isolated = await reopened.readSnapshot({ hostId: otherHost.hostId, subjectId });
  assert.equal(isolated.version, 1);
  assert.deepEqual(isolated.events[0].sourceRefs, [shared]);
});

test('torn staging and a failed publication preserve earlier commits and permit exactly one retry', async (context) => {
  const { directory, open } = await fixture(context);
  const ledger = open();
  await ledger.append(receipt('confirmed'));
  const original = await ledger.readSnapshot(windowScope);
  const torn = join(directory, '.pending-fixture-crash');
  await fs.mkdir(torn);
  await fs.writeFile(join(torn, 'record.json'), '{"event":');
  assert.deepEqual(await open().readSnapshot(windowScope), original);

  const next = event('retry-me', 'inbound', { occurredAt: later });
  const rename = fs.rename;
  let reachedPublication = 0;
  const fault = context.mock.method(fs, 'rename', async (staging, committed) => {
    if (committed !== join(directory, '0000000000000002.entry')) return rename(staging, committed);
    const written = JSON.parse(await fs.readFile(join(staging, 'record.json'), 'utf8'));
    assert.equal(written.event.eventId, next.eventId);
    reachedPublication += 1;
    throw Object.assign(new Error(bodySample), { code: 'EIO' });
  });
  try {
    await assert.rejects(ledger.append(next), errorCode('write-failed'));
    assert.equal(reachedPublication, 1);
    assert.deepEqual(await open().readSnapshot(windowScope), original);
    assert.deepEqual((await fs.readdir(directory)).sort(), ['.pending-fixture-crash', '0000000000000001.entry']);
  } finally {
    fault.mock.restore();
  }

  assert.deepEqual(await open().append(next), { status: 'appended', version: 2 });
  assert.deepEqual(await open().append(next), { status: 'duplicate', version: 2 });
  const recovered = await open().readSnapshot(windowScope);
  assert.deepEqual(recovered.events.map(({ eventId }) => eventId), ['confirmed', 'retry-me']);
  assert.deepEqual(recovered.contacts[0].subsequentInbound, evidence(next));
});

test('invalid inputs and an unusable storage directory fail without leaking body text or recording events', async (context) => {
  const { directory, open } = await fixture(context);
  const ledger = open();
  assert.throws(() => new InteractionLedger({ directory: '', clock: () => recordedAt }), errorCode('invalid-input'));
  await assert.rejects(ledger.readSnapshot({ hostId }), errorCode('invalid-input'));
  await assert.rejects(ledger.append(event('future', 'inbound', { schemaVersion: 2 })), errorCode('unknown-schema'));
  for (const input of [
    event('body', 'inbound', { text: bodySample }),
    event('draft', 'generated', { draft: bodySample }),
    event('date', 'inbound', { occurredAt: '2026-02-30T00:00:00Z' }),
    event('unattributed', 'inbound', { sourceRefs: [] }),
    event('bad-reference', 'inbound', { sourceRefs: [' '] }),
    receipt('not-supported', 'read'),
    event('bad-hypothesis', 'hypothesis', { hypothesisCode: bodySample }),
  ]) await assert.rejects(ledger.append(input), errorCode('invalid-input'));
  assert.equal((await ledger.readSnapshot(windowScope)).version, 0);

  await fs.writeFile(directory, bodySample);
  await assert.rejects(ledger.readSnapshot(windowScope), errorCode('read-failed'));
  await assert.rejects(ledger.append(event('blocked')), errorCode('write-failed'));
  assert.equal(await fs.readFile(directory, 'utf8'), bodySample);
});

test('unreadable, incompatible and corrupt committed history fails closed instead of truncating the snapshot', async (context) => {
  const valid = { event: event('original'), recordedAt };
  const cases = [
    ['future schema', JSON.stringify({ ...valid, event: { ...valid.event, schemaVersion: 2 } }), 2, 'unknown-schema'],
    ['broken commit', `{"event":"${bodySample}`, 2, 'corrupt-ledger'],
    ['sequence hole', JSON.stringify({ ...valid, event: event('after-hole') }), 3, 'corrupt-ledger'],
    ['duplicate commit', JSON.stringify(valid), 2, 'corrupt-ledger'],
    ['record path is a directory', null, 2, 'read-failed'],
  ];
  for (const [name, text, sequence, code] of cases) {
    await context.test(name, async (subtest) => {
      const { directory, open } = await fixture(subtest);
      await open().append(valid.event);
      if (text === null) await fs.mkdir(join(directory, '0000000000000002.entry', 'record.json'), { recursive: true });
      else await seedCommit(directory, sequence, text);
      const corrupt = await fs.readdir(directory);
      await assert.rejects(open().readSnapshot(windowScope), errorCode(code));
      await assert.rejects(open().append(event('must-not-commit')), errorCode(code));
      assert.deepEqual((await fs.readdir(directory)).sort(), corrupt.sort());
      const original = JSON.parse(await fs.readFile(join(directory, '0000000000000001.entry', 'record.json'), 'utf8'));
      assert.deepEqual(original, { ...valid, event: { ...valid.event, subjectId: null } });
    });
  }
});
