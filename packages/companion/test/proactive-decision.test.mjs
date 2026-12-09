import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROACTIVE_DECISIONS,
  validateProactiveDecision,
} from '../src/proactive-decision.js';

const now = '2026-11-27T12:00:00.000Z';

test('keeps speak, wait and silence as model-authored decisions', () => {
  assert.deepEqual(PROACTIVE_DECISIONS, ['speak', 'wait', 'silence']);
  assert.equal(validateProactiveDecision({ decision: 'speak', topic: '聊聊刚才的游戏', generatedAt: now }, { now }).decision, 'speak');
  assert.equal(validateProactiveDecision({ decision: 'wait', suggestedAt: '2026-11-27T13:00:00.000Z' }, { now }).decision, 'wait');
  assert.equal(validateProactiveDecision({ decision: 'silence' }, { now }).decision, 'silence');
});

test('an explicit refusal or silence request vetoes every proposal', () => {
  for (const decision of PROACTIVE_DECISIONS) {
    const result = validateProactiveDecision({ decision, topic: '问候' }, { now, userRefused: true });
    assert.deepEqual(result, { accepted: false, reason: 'user-refused', decision: 'silence' });
  }
  assert.equal(validateProactiveDecision({ decision: 'speak', topic: '问候' }, { now, userRequestedSilence: true }).accepted, false);
});

test('rejects expired, future, and superseded proposals', () => {
  assert.equal(validateProactiveDecision({ decision: 'speak', topic: '问候', expiresAt: '2026-11-27T11:59:59.000Z' }, { now }).reason, 'expired');
  assert.equal(validateProactiveDecision({ decision: 'wait', generatedAt: '2026-11-27T12:01:00.000Z' }, { now }).reason, 'future-proposal');
  assert.equal(validateProactiveDecision({ decision: 'speak', topic: '问候', generatedAt: '2026-11-27T11:00:00.000Z' }, {
    now,
    latestUserActivityAt: '2026-11-27T11:30:00.000Z',
  }).reason, 'stale-after-user-activity');
});

test('deduplicates proposal ids and repeated topics without deciding what the model should say', () => {
  assert.equal(validateProactiveDecision({ decision: 'speak', topic: '新的话题', proposalId: 'p1' }, {
    now,
    seenProposalIds: ['p1'],
  }).reason, 'duplicate-proposal');
  assert.equal(validateProactiveDecision({ decision: 'speak', topic: '  游戏  进度 ' }, {
    now,
    seenTopicKeys: ['游戏 进度'],
  }).reason, 'duplicate-topic');
  assert.equal(validateProactiveDecision({ decision: 'speak', topic: '我有点不高兴' }, { now }).topic, '我有点不高兴');
});

test('rejects malformed proposals and does not create delivery or timer effects', () => {
  assert.equal(validateProactiveDecision(null, { now }).reason, 'invalid-proposal');
  assert.equal(validateProactiveDecision({ decision: 'speak' }, { now }).reason, 'missing-topic');
  assert.equal(validateProactiveDecision({ decision: 'wait', suggestedAt: 'bad-time' }, { now }).reason, 'invalid-suggested-at');
  assert.deepEqual(validateProactiveDecision({ decision: 'silence' }, { now }), {
    accepted: true,
    decision: 'silence',
    proposalId: null,
    topic: null,
    suggestedAt: null,
    expiresAt: null,
    generatedAt: null,
  });
});
