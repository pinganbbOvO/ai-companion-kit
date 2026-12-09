import test from 'node:test';
import assert from 'node:assert/strict';
import decideFollowup, { classifyFollowupIntent, isQuietHours } from '../src/followup-policy.js';

const now = new Date('2026-10-25T10:00:00');

test('schedule accepts an explicit reminder but rejects an unqualified candidate', () => {
  const reminder = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'reminder', text: '我会记得提醒你', sourceText: '明天提醒我交作业', topic: '作业' },
  });
  assert.deepEqual(
    { eligible: reminder.eligible, action: reminder.action, reason: reminder.reason },
    { eligible: true, action: 'schedule', reason: 'eligible' },
  );

  const textOnlyReminder = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'reminder', text: '提醒我明天开会', topic: '开会' },
  });
  assert.equal(textOnlyReminder.action, 'schedule');

  const generic = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'check-in', sourceText: '最近怎么样？', topic: '近况' },
  });
  assert.equal(generic.eligible, false);
  assert.equal(generic.reason, 'missing-recent-context');

  const generatedTextOnly = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'check-in', text: '我来问问面试结果', topic: '面试' },
  });
  assert.equal(generatedTextOnly.reason, 'missing-recent-context');
});

test('schedule accepts follow-up/check-in only with a recent event or unfinished item', () => {
  const recentEvent = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'follow-up', sourceText: '他说今天要去面试，之后告诉我结果', topic: '面试' },
  });
  assert.equal(recentEvent.action, 'schedule');

  const unfinished = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'check-in', sourceText: '项目还没提交，等他处理完', topic: '项目' },
  });
  assert.equal(unfinished.action, 'schedule');
});

test('schedule rejects duplicate pending proactive topics but allows different topics and reminders', () => {
  const pending = [
    { intent: 'check-in', topic: '面试' },
    { intent: 'reminder', topic: '作业' },
  ];

  const duplicate = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'follow-up', sourceText: '今天有面试，等结果', topic: '面试' },
    state: { pendingFollowups: pending },
  });
  assert.deepEqual(
    { eligible: duplicate.eligible, action: duplicate.action, reason: duplicate.reason },
    { eligible: false, action: 'skip', reason: 'duplicate-pending-topic' },
  );

  const differentTopic = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'check-in', sourceText: '今天有考试，等结果', topic: '考试' },
    state: { pendingFollowups: pending },
  });
  assert.equal(differentTopic.action, 'schedule');

  const reminder = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'reminder', sourceText: '明天提醒我交作业', topic: '作业' },
    state: { pendingFollowups: pending },
  });
  assert.equal(reminder.action, 'schedule');
});

test('ordinary farewell never schedules, while a farewell with an explicit reminder does', () => {
  assert.equal(classifyFollowupIntent('我先走了，晚点聊'), 'farewell');
  const farewell = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'check-in', sourceText: '我先走了，最近还有面试', topic: '面试' },
  });
  assert.equal(farewell.reason, 'ordinary-farewell');

  const reminder = decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'reminder', sourceText: '我先走了，明天提醒我交作业', topic: '作业' },
  });
  assert.equal(reminder.action, 'schedule');
});

test('send applies quiet hours, daily cap, cooldown and topic dedup only to proactive care', () => {
  assert.equal(isQuietHours(new Date('2026-10-25T23:30:00'), [23, 7]), true);
  const proactive = {
    phase: 'send',
    now: new Date('2026-10-25T23:30:00'),
    candidate: { intent: 'check-in', sourceText: '今天有面试，等结果', topic: '面试' },
    state: {
      sentFollowups: [
        { intent: 'follow-up', topic: '旧话题', sentAt: '2026-10-25T01:00:00' },
        { intent: 'check-in', topic: '另一个话题', sentAt: '2026-10-25T09:00:00' },
      ],
    },
    config: { quietHours: [23, 7], maxPerDay: 2, cooldownMs: 30 * 60 * 1000 },
  };
  assert.equal(decideFollowup(proactive).reason, 'quiet-hours');
  assert.equal(decideFollowup({ ...proactive, now, config: { maxPerDay: 2 } }).reason, 'daily-cap');
  assert.equal(decideFollowup({
    ...proactive,
    now,
    state: { sentFollowups: [{ intent: 'follow-up', topic: '旧话题', sentAt: '2026-10-25T09:50:00' }] },
    config: { maxPerDay: 3, cooldownMs: 30 * 60 * 1000 },
  }).reason, 'cooldown');
  assert.equal(decideFollowup({
    ...proactive,
    now,
    state: { sentFollowups: [{ intent: 'follow-up', topic: '面试', sentAt: '2026-10-24T09:00:00' }] },
    config: { maxPerDay: 3 },
  }).reason, 'duplicate-topic');
});

test('explicit reminders bypass proactive quiet hours, cap, cooldown and duplicate topic', () => {
  const result = decideFollowup({
    phase: 'send',
    now: new Date('2026-10-25T23:30:00'),
    candidate: { intent: 'reminder', text: '我会记得提醒你', sourceText: '明天提醒我交作业', topic: '作业' },
    state: {
      sentFollowups: [
        { intent: 'follow-up', topic: '作业', sentAt: '2026-10-25T23:20:00' },
        { intent: 'check-in', topic: '别的事', sentAt: '2026-10-25T09:00:00' },
      ],
    },
    config: { quietHours: [23, 7], maxPerDay: 1, cooldownMs: 60 * 60 * 1000 },
  });
  assert.deepEqual(
    { eligible: result.eligible, action: result.action, reason: result.reason },
    { eligible: true, action: 'send', reason: 'eligible' },
  );
});

test('disabled proactive follow-up does not disable user-requested reminders', () => {
  const candidate = { intent: 'check-in', sourceText: '今天有面试，等结果', topic: '面试' };
  assert.equal(decideFollowup({ phase: 'schedule', now, candidate, config: { enabled: false } }).reason, 'disabled');
  assert.equal(decideFollowup({
    phase: 'schedule',
    now,
    candidate: { intent: 'reminder', sourceText: '明天提醒我交作业', topic: '作业' },
    config: { enabled: false },
  }).action, 'schedule');
});

test('a newer user message cancels a pending proactive check-in at send time', () => {
  const result = decideFollowup({
    phase: 'send',
    now,
    candidate: {
      intent: 'check-in',
      sourceText: '今天有面试，等结果',
      topic: '面试',
    },
    state: {
      pendingFollowups: [{ intent: 'check-in', topic: '面试', createdAt: '2026-10-25T08:00:00' }],
      lastUserMessageAt: '2026-10-25T09:30:00',
    },
    config: { maxPerDay: 3 },
  });
  assert.deepEqual(
    { eligible: result.eligible, action: result.action, reason: result.reason },
    { eligible: false, action: 'cancel', reason: 'user-spoke-after-pending' },
  );
});

test('explicit refusal cancels either phase', () => {
  const candidate = { intent: 'check-in', sourceText: '今天有面试，等结果', topic: '面试' };
  assert.equal(decideFollowup({ phase: 'schedule', now, candidate, state: { refused: true } }).action, 'cancel');
  assert.equal(decideFollowup({ phase: 'send', now, candidate, state: { refused: '别再联系我' } }).reason, 'user-refused');
});
