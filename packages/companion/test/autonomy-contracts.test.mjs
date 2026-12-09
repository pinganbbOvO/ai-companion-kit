import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_BODY_CHARS,
  MAX_SNAPSHOT_CHARS,
  normalizeDecisionContext,
  normalizeEvent,
  normalizeInboundEvent,
  normalizeProposal,
} from '../src/autonomy/contracts.js';

const receivedAt = '2026-11-28T00:00:01.000Z';
const occurredAt = '2026-11-28T08:00:00.12+08:00';
const bodySample = '合成私密正文';
const credentialSample = 'fixture-credential-sample';

function message(overrides = {}) {
  return {
    schemaVersion: 1,
    eventId: 'fixture-event',
    kind: 'message',
    subjectId: 'fixture-subject',
    window: { channel: 'qq', conversationKey: 'fixture-qq-window' },
    occurredAt,
    receivedAt,
    payload: { text: bodySample },
    ...overrides,
  };
}

function context(overrides = {}) {
  return {
    contextId: 'fixture-context',
    contextVersion: 'opaque/revision:17',
    triggerEvent: message(),
    now: '2026-11-28T00:01:00Z',
    personaVersion: 'persona-v3',
    personaReference: 'persona-fixture',
    emotion: { status: 'unavailable' },
    relationship: { hypotheses: [{ claim: 'possibly busy', evidenceRefs: ['fixture-event'] }] },
    windowHistory: [{ text: bodySample }],
    sharedMemory: [],
    topics: [],
    lifecycle: { status: 'awake' },
    capabilities: { mayContact: false },
    budget: { turns: 1 },
    ...overrides,
  };
}

function proposal(overrides = {}) {
  return {
    proposalId: 'fixture-proposal',
    triggerEventId: 'fixture-event',
    basedOnContextVersion: 'opaque/revision:17',
    decision: 'silence',
    generatedAt: receivedAt,
    reasonCode: 'fixture.reason',
    ...overrides,
  };
}

function expectError(result, code, field, label) {
  assert.deepEqual(result, { ok: false, error: { code, field } }, label);
}

test('QQ, CLI and Web preserve their windows and original event times across normalization and replay', () => {
  for (const channel of ['qq', 'cli', 'web']) {
    const input = message({
      eventId: `fixture-${channel}-event`,
      subjectId: `fixture-${channel}-subject`,
      window: { channel, conversationKey: 'same-local-window-key' },
    });
    if (channel === 'cli') delete input.occurredAt;
    const normalized = normalizeEvent(input);
    assert.deepEqual(normalized, { ok: true, value: input }, channel);
    assert.deepEqual(normalizeEvent(JSON.parse(JSON.stringify(normalized.value))), normalized, channel);
  }
});

test('event rejection has stable field codes for schema, missing identity, window, kind and body', () => {
  const missingSubject = message();
  delete missingSubject.subjectId;
  for (const [input, code, field] of [
    [message({ schemaVersion: 2 }), 'unknown-schema', 'schemaVersion'],
    [missingSubject, 'missing-or-invalid', 'subjectId'],
    [message({ eventId: '   ' }), 'missing-or-invalid', 'eventId'],
    [message({ kind: 'unknown-kind' }), 'invalid-kind', 'kind'],
    [message({ window: null }), 'invalid-object', 'window'],
    [message({ window: { conversationKey: 'fixture-window' } }), 'missing-or-invalid', 'window.channel'],
    [message({ window: { channel: 'web' } }), 'missing-or-invalid', 'window.conversationKey'],
    [message({ payload: [] }), 'invalid-object', 'payload'],
    [message({ payload: {} }), 'invalid-text', 'payload.text'],
    [message({ payload: { text: '文'.repeat(MAX_SNAPSHOT_CHARS + 1) } }), 'too-large', 'input'],
    [message({ payload: { text: '文'.repeat(MAX_BODY_CHARS + 1) } }), 'too-long', 'payload.text'],
  ]) expectError(normalizeEvent(input), code, field);

  const atLimit = message({ payload: { text: '文'.repeat(MAX_BODY_CHARS) } });
  assert.deepEqual(normalizeEvent(atLimit), { ok: true, value: atLimit });
});

test('event timestamps reject missing, non-ISO and invalid calendar or clock inputs', () => {
  const missingTimestamp = message();
  delete missingTimestamp.receivedAt;
  expectError(normalizeEvent(missingTimestamp), 'invalid-time', 'receivedAt');
  for (const badTime of [
    123, '2026-11-28T00:00:00', '2026-00-28T00:00:00Z', '2026-13-28T00:00:00Z',
    '2026-11-00T00:00:00Z', '2026-02-29T00:00:00Z', '2026-11-28T24:00:00Z',
    '2026-11-28T00:60:00Z', '2026-11-28T00:00:60Z', '2026-11-28T00:00:00+25:00',
  ]) expectError(normalizeEvent(message({ occurredAt: badTime })), 'invalid-time', 'occurredAt', String(badTime));
});

test('inbound uses an explicit host binding for the precise account, channel and window', () => {
  const { subjectId, ...sourceEvent } = message();
  const inbound = { ...sourceEvent, accountId: 'fixture-account' };
  const binding = { subjectId, accountId: inbound.accountId, window: { ...inbound.window } };
  for (const input of [inbound, { ...inbound, subjectId }]) {
    assert.deepEqual(normalizeInboundEvent(input, binding), { ok: true, value: message() });
  }
  for (const [input, hostBinding, code, field] of [
    [inbound, null, 'invalid-object', 'binding'],
    [inbound, { ...binding, accountId: '' }, 'missing-or-invalid', 'binding.accountId'],
    [inbound, { ...binding, subjectId: '' }, 'missing-or-invalid', 'binding.subjectId'],
    [sourceEvent, binding, 'identity-mismatch', 'binding'],
    [{ ...inbound, accountId: 'another-account' }, binding, 'identity-mismatch', 'binding'],
    [{ ...inbound, window: { ...inbound.window, channel: 'web' } }, binding, 'identity-mismatch', 'binding'],
    [{ ...inbound, window: { ...inbound.window, conversationKey: 'another-window' } }, binding, 'identity-mismatch', 'binding'],
    [{ ...inbound, subjectId: 'forged-subject' }, binding, 'identity-mismatch', 'subjectId'],
  ]) expectError(normalizeInboundEvent(input, hostBinding), code, field);
  assert.equal(Object.hasOwn(inbound, 'subjectId'), false);
});

test('context preserves opaque versions and unavailable emotion without inventing state', () => {
  for (const emotion of [
    { status: 'unavailable' },
    { status: 'unavailable', schemaId: 'external-emotion', version: 'opaque-emotion-v1' },
    { status: 'available', schemaId: 'external-emotion', version: 'opaque-emotion-v2', state: { sample: [0.25, null] } },
  ]) {
    const input = context({ emotion });
    const result = normalizeDecisionContext(input);
    assert.deepEqual(result, { ok: true, value: input });
    assert.deepEqual(normalizeDecisionContext(JSON.parse(JSON.stringify(result.value))), result);
  }
});

test('context rejects missing references, invalid snapshot shape and contradictory emotion', () => {
  for (const field of ['contextId', 'contextVersion', 'personaVersion', 'personaReference']) {
    const input = context();
    delete input[field];
    expectError(normalizeDecisionContext(input), 'missing-or-invalid', field);
  }
  const missingTrigger = context();
  delete missingTrigger.triggerEvent;
  expectError(normalizeDecisionContext(missingTrigger), 'invalid-object', 'triggerEvent');
  for (const [overrides, code, field] of [
    [{ now: 'tomorrow' }, 'invalid-time', 'now'],
    [{ emotion: { status: 'unknown' } }, 'invalid-status', 'emotion.status'],
    [{ emotion: { status: 'unavailable', state: {} } }, 'invalid-emotion', 'emotion'],
    [{ emotion: { status: 'available', schemaId: '' } }, 'missing-or-invalid', 'emotion.schemaId'],
    [{ relationship: [] }, 'invalid-object', 'relationship'],
    [{ windowHistory: {} }, 'invalid-array', 'windowHistory'],
  ]) expectError(normalizeDecisionContext(context(overrides)), code, field);
});

test('speak, wait and silence preserve the trigger and version references and optional values', () => {
  const snapshot = normalizeDecisionContext(context()).value;
  for (const options of [
    { decision: 'speak', topic: 'fixture topic', draft: bodySample, evidenceRefs: [snapshot.triggerEvent.eventId] },
    { decision: 'wait', suggestedAt: '2026-11-28T08:30:00+08:00', expiresAt: '2026-11-28T01:00:00Z' },
    { decision: 'silence' },
  ]) {
    const input = proposal({
      triggerEventId: snapshot.triggerEvent.eventId,
      basedOnContextVersion: snapshot.contextVersion,
      ...options,
    });
    const normalized = normalizeProposal(input);
    assert.deepEqual(normalized, { ok: true, value: input });
    assert.deepEqual(normalizeProposal(JSON.parse(JSON.stringify(normalized.value))), normalized);
  }
});

test('proposal rejection does not convert missing references or invalid choices into speak', () => {
  for (const field of ['proposalId', 'triggerEventId', 'basedOnContextVersion', 'decision']) {
    const input = proposal();
    delete input[field];
    const code = field === 'decision' ? 'invalid-decision' : 'missing-or-invalid';
    expectError(normalizeProposal(input), code, field);
  }
  for (const [overrides, code, field] of [
    [{ decision: 'deliver' }, 'invalid-decision', 'decision'],
    [{ reasonCode: 'fixture prose' }, 'invalid-code', 'reasonCode'],
    [{ reasonCode: 'r'.repeat(65) }, 'too-long', 'reasonCode'],
    [{ generatedAt: 'tomorrow' }, 'invalid-time', 'generatedAt'],
    [{ decision: 'wait', suggestedAt: null }, 'invalid-time', 'suggestedAt'],
    [{ draft: {} }, 'invalid-text', 'draft'],
    [{ draft: '文'.repeat(MAX_BODY_CHARS + 1) }, 'too-long', 'draft'],
    [{ evidenceRefs: 'fixture-event' }, 'invalid-array', 'evidenceRefs'],
    [{ evidenceRefs: [''] }, 'missing-or-invalid', 'evidenceRefs'],
  ]) expectError(normalizeProposal(proposal(overrides)), code, field);
});

test('user-state carries generic structured payload without supplying a domain schema', () => {
  const input = message({ kind: 'user-state', payload: { opaque: [null, { observed: false, samples: [1, 2] }] } });
  assert.deepEqual(normalizeEvent(input), { ok: true, value: input });
  expectError(normalizeEvent({ ...input, payload: false }), 'invalid-object', 'payload');
  expectError(normalizeEvent({ ...input, payload: { text: 42 } }), 'invalid-text', 'payload.text');
});

test('normalization accepts frozen input and detaches nested data in the results', () => {
  const inputEvent = Object.freeze(message({
    payload: Object.freeze({ text: bodySample }),
    window: Object.freeze({ channel: 'qq', conversationKey: 'fixture-qq-window' }),
  }));
  const { subjectId, ...sourceEvent } = inputEvent;
  const inbound = Object.freeze({ ...sourceEvent, accountId: 'fixture-account' });
  const binding = Object.freeze({ subjectId, accountId: inbound.accountId, window: inputEvent.window });
  const emotion = Object.freeze({ status: 'available', state: Object.freeze({ fixture: Object.freeze([1]) }) });
  const inputContext = Object.freeze(context({ triggerEvent: inputEvent, emotion }));
  const inputProposal = Object.freeze(proposal({ evidenceRefs: Object.freeze([inputEvent.eventId]) }));

  const normalizedEvent = normalizeEvent(inputEvent).value;
  const normalizedInbound = normalizeInboundEvent(inbound, binding).value;
  const normalizedContext = normalizeDecisionContext(inputContext).value;
  const normalizedProposal = normalizeProposal(inputProposal).value;
  normalizedEvent.window.channel = 'web';
  normalizedInbound.payload.text = 'changed';
  normalizedContext.triggerEvent.payload.text = 'changed';
  normalizedContext.emotion.state.fixture.push(2);
  normalizedProposal.evidenceRefs.push('another-event');

  assert.equal(inputEvent.window.channel, 'qq');
  assert.equal(inbound.payload.text, bodySample);
  assert.equal(inputContext.triggerEvent.payload.text, bodySample);
  assert.deepEqual(emotion.state.fixture, [1]);
  assert.deepEqual(inputProposal.evidenceRefs, ['fixture-event']);
});

test('malformed or unbounded JSON returns sanitized errors without evaluating accessors', () => {
  const cycle = {};
  cycle.self = cycle;
  const map = new Map([['fixture-key', credentialSample]]);
  const sparse = Array(1);
  const extraProperty = Object.assign([1], { extra: true });
  const deep = Array.from({ length: 33 }).reduce((nested) => [nested], null);
  let getterCalls = 0;
  const accessor = {
    get detail() {
      getterCalls += 1;
      return credentialSample;
    },
  };
  for (const [detail, code] of [
    [cycle, 'invalid-json'], [map, 'invalid-object'], [sparse, 'invalid-json'],
    [extraProperty, 'invalid-json'], [Infinity, 'invalid-json'], [accessor, 'invalid-json'],
    [deep, 'too-deep'], ['文'.repeat(MAX_SNAPSHOT_CHARS), 'too-large'],
  ]) expectError(normalizeEvent(message({ payload: { text: bodySample, detail } })), code, 'input');
  assert.equal(getterCalls, 0);

  const fault = new Proxy({}, {
    ownKeys() {
      throw { code: credentialSample, field: bodySample };
    },
  });
  const unexpected = normalizeEvent(message({ payload: { text: bodySample, detail: fault } }));
  expectError(unexpected, 'invalid-input', 'input');
  const invalidProposal = normalizeProposal(proposal({ decision: credentialSample, draft: bodySample }));
  expectError(invalidProposal, 'invalid-decision', 'decision');
  for (const result of [unexpected, invalidProposal]) {
    const diagnostic = JSON.stringify(result);
    assert.equal(diagnostic.includes(bodySample), false);
    assert.equal(diagnostic.includes(credentialSample), false);
  }
});
