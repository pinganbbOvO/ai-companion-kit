import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createConfirmationBroker,
  CONFIRMATION_STATUS,
  CONFIRMATION_ERROR,
  DEFAULT_CONFIRMATION_TTL_MS,
} from '../src/tools/confirmation.js';
import { digestArgs } from '../src/tools/registry.js';

const DIGEST_A = digestArgs({ value: 'A' });
const DIGEST_B = digestArgs({ value: 'B' });

function intent(overrides = {}) {
  return { tool: 'test.confirmed', risk: 'confirm', argsDigest: DIGEST_A, ...overrides };
}

test('confirmation request is pending, bound to tool+digest and exposes no payload text', () => {
  let now = 1000;
  const broker = createConfirmationBroker({ now: () => now, ttlMs: 100, idFactory: () => 'confirm-a' });
  const request = broker.request(intent({ text: 'do-not-store-this-text' }));

  assert.equal(request.id, 'confirm-a');
  assert.equal(request.status, CONFIRMATION_STATUS.PENDING);
  assert.equal(request.tool, 'test.confirmed');
  assert.equal(request.argsDigest, DIGEST_A);
  assert.equal(request.createdAt, 1000);
  assert.equal(request.expiresAt, 1100);
  assert.equal(JSON.stringify(request).includes('do-not-store-this-text'), false);
  assert.deepEqual(broker.pending().map((entry) => entry.id), ['confirm-a']);
  assert.equal(JSON.stringify(broker.audit()).includes('do-not-store-this-text'), false);
});

test('invalid intents are rejected instead of storing arbitrary confirmation text', () => {
  const broker = createConfirmationBroker();
  for (const bad of [
    null,
    { tool: 'test.confirmed' },
    { tool: 'test.confirmed', argsDigest: 'not-a-digest' },
    { tool: '', argsDigest: DIGEST_A },
  ]) {
    assert.throws(() => broker.request(bad), TypeError);
  }
  assert.equal(broker.audit().length, 0);
});

test('approved confirmation can be consumed exactly once', () => {
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-b' });
  broker.request(intent());
  assert.equal(broker.resolve('confirm-b', { approved: true }).status, CONFIRMATION_STATUS.APPROVED);

  const first = broker.consume('confirm-b', { tool: 'test.confirmed', argsDigest: DIGEST_A });
  assert.equal(first.ok, true);
  assert.equal(first.status, CONFIRMATION_STATUS.CONSUMED);

  const second = broker.consume('confirm-b', { tool: 'test.confirmed', argsDigest: DIGEST_A });
  assert.equal(second.ok, false);
  assert.equal(second.code, CONFIRMATION_ERROR.ALREADY_CONSUMED);

  const late = broker.resolve('confirm-b', { approved: true });
  assert.equal(late.ok, false);
  assert.equal(late.code, CONFIRMATION_ERROR.ALREADY_RESOLVED);
});

test('denied confirmation can never be consumed or re-resolved as approved', () => {
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-c' });
  broker.request(intent());
  assert.equal(broker.resolve('confirm-c', false).status, CONFIRMATION_STATUS.DENIED);

  const denied = broker.consume('confirm-c', { tool: 'test.confirmed', argsDigest: DIGEST_A });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, CONFIRMATION_ERROR.DENIED);
  assert.equal(broker.consume('confirm-c', { tool: 'test.confirmed', argsDigest: DIGEST_A }).code, CONFIRMATION_ERROR.DENIED);

  const retryResolve = broker.resolve('confirm-c', { approved: true });
  assert.equal(retryResolve.ok, false);
  assert.equal(retryResolve.code, CONFIRMATION_ERROR.ALREADY_RESOLVED);
  assert.equal(broker.pending().length, 0);
});

test('confirmation cannot be consumed before it is resolved', () => {
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-d' });
  broker.request(intent());
  const early = broker.consume('confirm-d', { tool: 'test.confirmed', argsDigest: DIGEST_A });
  assert.equal(early.ok, false);
  assert.equal(early.code, CONFIRMATION_ERROR.NOT_RESOLVED);

  broker.resolve('confirm-d', { approved: true });
  assert.equal(broker.consume('confirm-d', { tool: 'test.confirmed', argsDigest: DIGEST_A }).ok, true);
});

test('confirmation is bound to the exact action and mismatch does not burn it', () => {
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-e' });
  broker.request(intent());
  broker.resolve('confirm-e', { approved: true });

  const wrongArgs = broker.consume('confirm-e', { tool: 'test.confirmed', argsDigest: DIGEST_B });
  assert.equal(wrongArgs.ok, false);
  assert.equal(wrongArgs.code, CONFIRMATION_ERROR.MISMATCH);

  const wrongTool = broker.consume('confirm-e', { tool: 'test.other', argsDigest: DIGEST_A });
  assert.equal(wrongTool.ok, false);
  assert.equal(wrongTool.code, CONFIRMATION_ERROR.MISMATCH);

  const correct = broker.consume('confirm-e', { tool: 'test.confirmed', argsDigest: DIGEST_A });
  assert.equal(correct.ok, true);
});

test('expired confirmation is rejected, removed from pending and audited', () => {
  let now = 1000;
  const broker = createConfirmationBroker({ now: () => now, ttlMs: 100, idFactory: () => 'confirm-f' });
  broker.request(intent());
  now = 1100;

  const resolved = broker.resolve('confirm-f', { approved: true });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, CONFIRMATION_ERROR.EXPIRED);
  assert.equal(broker.pending().length, 0);
  assert.equal(broker.consume('confirm-f', { tool: 'test.confirmed', argsDigest: DIGEST_A }).code, CONFIRMATION_ERROR.EXPIRED);
  assert.ok(broker.audit().some((entry) => entry.action === 'expired' && entry.id === 'confirm-f'));
});

test('unknown confirmation ids and duplicate ids fail closed', () => {
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-g' });
  assert.equal(broker.resolve('missing', { approved: true }).code, CONFIRMATION_ERROR.UNKNOWN);
  assert.equal(broker.consume('missing', {}).code, CONFIRMATION_ERROR.UNKNOWN);
  broker.request(intent());
  assert.throws(() => broker.request(intent()), /already exists/);
});

test('confirmation audit contains only metadata and no confirmation text', () => {
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-h' });
  broker.request(intent({ reason: 'because-the-user-said-so', text: 'private-body' }));
  broker.resolve('confirm-h', { approved: true });
  broker.consume('confirm-h', { tool: 'test.confirmed', argsDigest: DIGEST_A });

  const text = JSON.stringify(broker.audit());
  assert.equal(text.includes('because-the-user-said-so'), false);
  assert.equal(text.includes('private-body'), false);
  assert.deepEqual(broker.audit().map((entry) => entry.action), ['request', 'approved', 'consume']);
});

test('broker defaults and invalid configuration are explicit', () => {
  assert.equal(DEFAULT_CONFIRMATION_TTL_MS, 5 * 60 * 1000);
  assert.throws(() => createConfirmationBroker({ ttlMs: 0 }), TypeError);
  assert.throws(() => createConfirmationBroker({ idFactory: 'nope' }), TypeError);
  assert.throws(() => createConfirmationBroker({ maxHistory: 0 }), TypeError);
});
