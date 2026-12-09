/**
 * presence/qq-adapter · 主动消息发送适配器的离线测试
 * ─────────────────────────────────────────────────────────────
 * sendText 全部是注入的桩（永不联网、不发真实 QQ），时钟全部注入。
 * 覆盖：默认关闭、真实回执结算、失败/未知不重试、重复/队列上限、安静时段、
 * 最小间隔、每日上限、跨重启限额、用户消息作废旧 intent、并发 flush、journal 内容盲。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPresenceQQAdapter, classifyPresenceDelivery, PRESENCE_QQ_DEFAULTS } from '../src/presence/qq-adapter.js';
import { PresenceStateStore } from '../src/presence/persistence.js';
import { createPresenceSession } from '../src/presence/session.js';

const T0 = Date.parse('2026-10-29T12:00:00.000Z');
const MINUTE = 60 * 1000;

function intent(id, at = T0, kind = 'welcome-back', text = 'PING_TEXT') {
  return { id, kind, text, at };
}

/** 最小 session 桩：只实现 adapter 会用到的方法，便于单点断言。 */
function fakeSession(options = {}) {
  const entries = [];
  const cooldowns = { welcome: null, break: null, proactive: null };
  const session = {
    cooldowns,
    entries,
    hasSettled(id) {
      return entries.some((entry) => entry.id === id);
    },
    deliveredOn() {
      return entries.filter((entry) => entry.status === 'sent' || entry.status === 'accepted').length;
    },
    recordDelivery(record) {
      if (typeof options.recordDelivery === 'function') return options.recordDelivery(record, entries);
      entries.push({ id: record.id, status: record.status, at: record.at });
      return { ok: true, duplicate: false, persisted: true, hasStore: Boolean(options.hasStore) };
    },
    markProactive(at) {
      cooldowns.proactive = at;
    },
  };
  if (options.hasStore !== undefined) session.hasStore = options.hasStore;
  if (options.state !== undefined) session.state = options.state;
  return session;
}

/** 包一层记录调用的 sendText；不传 sendText 时默认返回带 message_id 的真回执。 */
function adapterOver(session, options = {}) {
  const calls = [];
  const now = { value: T0 };
  const { sendText, ...rest } = options;
  const adapter = createPresenceQQAdapter({
    session,
    now: () => now.value,
    sendText: async (text, meta) => {
      calls.push({ text, meta });
      return typeof sendText === 'function'
        ? sendText(text, meta)
        : { ok: true, data: { message_id: 'm-' + calls.length } };
    },
    ...rest,
  });
  return { adapter, calls, now };
}

test('defaults to disabled: nothing queues, nothing sends (C-P2)', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session);
  assert.equal(adapter.enabled, false);
  assert.equal(adapter.onIntent(intent('w1')).reason, 'disabled');
  assert.equal(adapter.pendingCount, 0);
  const ticked = await adapter.tick(T0);
  assert.equal(ticked.status, 'disabled');
  assert.equal(calls.length, 0);
  assert.equal(PRESENCE_QQ_DEFAULTS.minGapMs, 15 * MINUTE);
  assert.equal(PRESENCE_QQ_DEFAULTS.maxPerDay, 2);
});

test('a real receipt settles delivery only when the platform confirms it', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, { enabled: true, sendText: async () => ({ ok: true, data: { message_id: 'm-1' } }) });
  assert.equal(adapter.onIntent(intent('w1')).accepted, true);
  const result = await adapter.tick(T0);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'sent');
  assert.equal(result.sent, 1);
  assert.equal(result.accepted, 0);
  assert.equal(result.delivered, 1);
  assert.equal(result.confirmed, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].meta, { source: 'presence', kind: 'welcome-back', id: 'w1' });
  assert.equal(session.hasSettled('w1'), true);
  assert.equal(session.entries.at(-1).status, 'sent');
  assert.equal(session.cooldowns.proactive, T0);
  assert.equal(adapter.pendingCount, 0);
});

test('accepted stays accepted: it consumes quota but is never reported as sent/delivered', async () => {
  const session = fakeSession();
  const events = [];
  const { adapter } = adapterOver(session, {
    enabled: true,
    journal: (event) => events.push(event),
    sendText: async () => ({ ok: true }),
  });
  adapter.onIntent(intent('w1'));
  const result = await adapter.tick(T0);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted', 'platform ack without a receipt is accepted, not sent');
  assert.equal(result.sent, 0);
  assert.equal(result.accepted, 1);
  assert.equal(result.delivered, 1, 'accepted still consumes the anti-spam quota');
  assert.equal(result.confirmed, false);
  assert.equal(session.entries.at(-1).status, 'accepted', 'ledger keeps the accepted status');
  assert.equal(session.cooldowns.proactive, T0, 'accepted counts for the min-gap window');
  const delivery = events.find((event) => event.type === 'presence-delivery');
  assert.equal(delivery.status, 'accepted');
  assert.equal(delivery.confirmed, false);
  assert.equal(adapter.stats.accepted, 1);
  assert.equal(adapter.stats.confirmed, 0);
  assert.equal(adapter.stats.quotaSettled, 1);
});

test('explicit failure is recorded and never retried', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, { enabled: true, sendText: async () => ({ ok: false, error: 'offline' }) });
  adapter.onIntent(intent('w1'));
  const first = await adapter.tick(T0);
  assert.equal(first.ok, false);
  assert.equal(first.status, 'failed');
  assert.equal(first.sent, 0);
  const second = await adapter.tick(T0 + 1);
  assert.equal(second.status, 'idle', 'a failed intent is dropped, not retried');
  assert.equal(calls.length, 1);
  assert.equal(session.cooldowns.proactive, null, 'failure must not count as a proactive send');
  assert.equal(session.deliveredOn(), 0);
});

test('unknown outcome (throw / unrecognised) is neither success nor retried', async () => {
  const session = fakeSession();
  const throwing = adapterOver(session, { enabled: true, sendText: async () => { throw new Error('socket closed'); } });
  throwing.adapter.onIntent(intent('w1'));
  const thrown = await throwing.adapter.tick(T0);
  assert.equal(thrown.status, 'unknown');
  assert.equal(session.entries.at(-1).status, 'unknown');
  await throwing.adapter.tick(T0 + 1);
  assert.equal(throwing.calls.length, 1);

  const weirdSession = fakeSession();
  const weird = adapterOver(weirdSession, { enabled: true, sendText: async () => null });
  weird.adapter.onIntent(intent('w2'));
  assert.equal((await weird.adapter.tick(T0)).status, 'unknown');

  assert.equal(classifyPresenceDelivery(true), 'accepted');
  assert.equal(classifyPresenceDelivery({ outcome: 'partial', ok: false }), 'partial');
  assert.equal(classifyPresenceDelivery({ outcome: 'sideways' }), 'unknown');
  assert.equal(classifyPresenceDelivery({ foo: 1 }), 'unknown');
  assert.equal(classifyPresenceDelivery(undefined), 'unknown');
});

test('partial delivery is not reported as success and is not retried', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, {
    enabled: true,
    sendText: async () => ({ ok: false, outcome: 'partial', sent: 1, failed: 1 }),
  });
  adapter.onIntent(intent('w1'));
  const result = await adapter.tick(T0);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'partial');
  assert.equal(session.deliveredOn(), 0);
  await adapter.tick(T0 + 1);
  assert.equal(calls.length, 1);
});

test('duplicate intents and already-settled ids are rejected', async () => {
  const session = fakeSession();
  const { adapter } = adapterOver(session, { enabled: true });
  assert.equal(adapter.onIntent(intent('w1')).accepted, true);
  assert.equal(adapter.onIntent(intent('w1')).reason, 'duplicate');
  assert.equal(adapter.pendingCount, 1);
  session.recordDelivery({ id: 'w0', status: 'sent', at: T0 });
  assert.equal(adapter.onIntent(intent('w0')).reason, 'duplicate');
  assert.equal(adapter.onIntent({ id: '', kind: 'x', text: 't' }).reason, 'invalid-intent');
  assert.equal(adapter.onIntent(null).reason, 'invalid-intent');
});

test('queue is bounded and rejects overflow instead of dropping silently', async () => {
  const session = fakeSession();
  const { adapter } = adapterOver(session, { enabled: true, maxPending: 1 });
  assert.equal(adapter.onIntent(intent('w1')).accepted, true);
  assert.equal(adapter.onIntent(intent('w2')).reason, 'queue-full');
  assert.equal(adapter.pendingCount, 1);
});

test('quiet hours hold the intent without sending or dropping it', async () => {
  const session = fakeSession();
  const quietHour = new Date(2026, 9, 29, 23, 30, 0, 0).getTime();
  const morning = new Date(2026, 9, 30, 8, 30, 0, 0).getTime();
  const { adapter, calls, now } = adapterOver(session, {
    enabled: true,
    quietHours: [23, 7],
    intentTtlMs: 24 * 60 * MINUTE,
  });
  now.value = quietHour;
  adapter.onIntent(intent('w1', quietHour));
  const held = await adapter.tick(quietHour);
  assert.equal(held.status, 'quiet-hours');
  assert.equal(calls.length, 0);
  assert.equal(adapter.pendingCount, 1, 'the intent waits, it is not lost');
  assert.ok(adapter.stats.quietHoursSkips >= 1);

  now.value = morning;
  const sent = await adapter.tick(morning);
  assert.equal(sent.status, 'sent');
  assert.equal(calls.length, 1);
});

test('a quiet-hours backlog is dropped once the user has left (no late welcome)', async () => {
  const session = fakeSession({ state: 'present' });
  const quietHour = new Date(2026, 9, 29, 23, 30, 0, 0).getTime();
  const morning = new Date(2026, 9, 30, 8, 30, 0, 0).getTime();
  // intentTtlMs: 0 关掉 TTL 过期，专门验证「在场状态」这道闸门。
  const { adapter, calls, now } = adapterOver(session, { enabled: true, quietHours: [23, 7], intentTtlMs: 0 });
  now.value = quietHour;
  adapter.onIntent(intent('w1', quietHour));
  assert.equal((await adapter.tick(quietHour)).status, 'quiet-hours');
  assert.equal(adapter.pendingCount, 1);

  session.state = 'away';
  const held = await adapter.tick(morning);
  assert.equal(held.status, 'not-present');
  assert.equal(held.sent, 0);
  assert.equal(calls.length, 0, 'a stale welcome is never sent after the user left');
  assert.equal(adapter.pendingCount, 0);
  assert.ok(adapter.stats.notPresentDrops >= 1);

  session.state = 'present';
  assert.equal((await adapter.tick(morning + 1_000)).status, 'idle');
  assert.equal(calls.length, 0);

  // 显式同步状态也可以立刻作废（S1 可选接线）。
  adapter.onIntent(intent('w2', morning + 2_000));
  assert.deepEqual(adapter.notePresenceState('away', morning + 2_000), { dropped: 1, pending: 0 });
  assert.deepEqual(adapter.notePresenceState('present', morning + 3_000), { dropped: 0, pending: 0 });
});

test('a failed ledger write before sending aborts the send (fail-closed, no blind send)', async () => {
  const session = fakeSession({
    hasStore: true,
    recordDelivery: () => ({ ok: true, duplicate: false, persisted: false, hasStore: true }),
  });
  const { adapter, calls } = adapterOver(session, { enabled: true });
  adapter.onIntent(intent('w1'));
  const result = await adapter.tick(T0);
  assert.equal(result.status, 'persist-failed');
  assert.equal(result.sent, 0);
  assert.equal(result.accepted, 0);
  assert.equal(result.delivered, 0);
  assert.equal(calls.length, 0, 'no message may be sent when the attempt cannot be recorded');
  assert.equal(adapter.pendingCount, 1, 'the intent stays queued for a later write retry');
  assert.ok(adapter.stats.persistFailures >= 1);

  const throwing = fakeSession({ hasStore: true, recordDelivery: () => { throw new Error('disk full'); } });
  const second = adapterOver(throwing, { enabled: true });
  second.adapter.onIntent(intent('w1'));
  assert.equal((await second.adapter.tick(T0)).status, 'persist-failed');
  assert.equal(second.calls.length, 0);
});

test('a ledger write that fails after sending still prevents a blind resend after restart', async () => {
  const entries = [];
  const session = fakeSession({
    hasStore: true,
    recordDelivery: (record) => {
      if (record.status === 'attempting') {
        entries.push({ id: record.id, status: record.status, at: record.at });
        return { ok: true, duplicate: false, persisted: true, hasStore: true };
      }
      return { ok: false, persisted: false, hasStore: true };
    },
  });
  const { adapter, calls } = adapterOver(session, {
    enabled: true,
    sendText: async () => ({ ok: true, data: { message_id: 'm-1' } }),
  });
  adapter.onIntent(intent('w1'));
  const result = await adapter.tick(T0);
  assert.equal(result.status, 'sent');
  assert.equal(result.persisted, false, 'the caller is told the final settlement did not persist');
  assert.equal(calls.length, 1);
  assert.deepEqual(entries.map((entry) => entry.status), ['attempting']);

  // 重启：盘上只有 attempting；同一条 intent 不会被当成没发过再发一次。
  const restarted = fakeSession({ hasStore: true });
  restarted.entries.push(...entries);
  const second = adapterOver(restarted, { enabled: true });
  assert.equal(second.adapter.onIntent(intent('w1')).reason, 'duplicate');
  assert.equal((await second.adapter.tick(T0 + 1)).status, 'idle');
  assert.equal(second.calls.length, 0);
});

test('min gap blocks back-to-back proactive messages', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, { enabled: true, minGapMs: 15 * MINUTE });
  adapter.onIntent(intent('w1'));
  assert.equal((await adapter.tick(T0)).status, 'sent');
  adapter.onIntent(intent('b1', T0 + 1_000, 'break-reminder'));
  const blocked = await adapter.tick(T0 + 1_000);
  assert.equal(blocked.status, 'min-gap');
  assert.equal(calls.length, 1);
  const later = await adapter.tick(T0 + 16 * MINUTE);
  assert.equal(later.status, 'sent');
  assert.equal(calls.length, 2);
});

test('daily cap stops the third proactive message', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, { enabled: true, minGapMs: 0, maxPerDay: 2 });
  const times = [T0, T0 + 1_000, T0 + 2_000];
  for (let i = 0; i < times.length; i++) {
    adapter.onIntent(intent('i' + i, times[i]));
    const result = await adapter.tick(times[i]);
    if (i < 2) assert.equal(result.status, 'sent');
    else assert.equal(result.status, 'daily-cap');
  }
  assert.equal(calls.length, 2);
  assert.equal(adapter.pendingCount, 1);
});

test('daily cap and proactive gap survive a restart through the session ledger', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-adapter-'));
  try {
    const store = new PresenceStateStore({ file: path.join(dir, 'presence-qq-state.json'), now: () => T0 + 5 * MINUTE });
    const runtime = {
      state: 'present',
      observeActivity() {},
      observeWindowFocus() {},
      observeHeartbeat() {},
      tick() {},
      consumeEvents: () => [],
      restore: () => ({ accepted: true }),
    };
    const session = createPresenceSession({ runtime, policy: null, store, now: () => T0 + 5 * MINUTE });
    const calls = [];
    const first = createPresenceQQAdapter({
      session,
      enabled: true,
      minGapMs: 0,
      maxPerDay: 2,
      now: () => T0,
      sendText: async (text) => { calls.push(text); return { ok: true, data: { message_id: 'm-' + calls.length } }; },
    });
    first.onIntent(intent('p1'));
    assert.equal((await first.tick(T0)).status, 'sent');
    first.onIntent(intent('p2', T0 + 1_000));
    assert.equal((await first.tick(T0 + 1_000)).status, 'sent');
    assert.equal(session.close().ok, true);

    const restartedRuntime = { ...runtime, state: 'unknown' };
    const restarted = createPresenceSession({ runtime: restartedRuntime, policy: null, store, now: () => T0 + 5 * MINUTE });
    assert.equal(restarted.restore().ok, true);
    const second = createPresenceQQAdapter({
      session: restarted,
      enabled: true,
      minGapMs: 0,
      maxPerDay: 2,
      now: () => T0 + 5 * MINUTE,
      sendText: async (text) => { calls.push(text); return { ok: true, data: { message_id: 'm-' + calls.length } }; },
    });
    second.onIntent(intent('p3', T0 + 5 * MINUTE));
    const blocked = await second.tick(T0 + 5 * MINUTE);
    assert.equal(blocked.status, 'daily-cap', 'the two sends today are remembered after restart');
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a normal user message invalidates stale queued intents', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, { enabled: true });
  adapter.onIntent(intent('w1', T0));
  adapter.onIntent(intent('w2', T0 + 1_000));
  const invalidated = adapter.noteUserMessage(T0 + 500);
  assert.equal(invalidated.invalidated, 1, 'intents older than the user message are dropped');
  assert.equal(invalidated.pending, 1);
  assert.equal(adapter.onIntent(intent('old', T0 + 400)).reason, 'stale-after-user-message');
  assert.equal((await adapter.tick(T0 + 2_000)).status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].meta.id, 'w2');
});

test('disabling clears the queue and stops sending', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, { enabled: true });
  adapter.onIntent(intent('w1'));
  assert.deepEqual(adapter.setEnabled(false), { enabled: false, dropped: 1 });
  assert.equal(adapter.enabled, false);
  assert.equal(adapter.onIntent(intent('w2')).reason, 'disabled');
  assert.equal((await adapter.tick(T0)).status, 'disabled');
  assert.equal(calls.length, 0);
  adapter.setEnabled(true);
  assert.equal(adapter.onIntent(intent('w3')).accepted, true);
  assert.equal((await adapter.flush()).status, 'sent');
});

test('concurrent flush calls share one in-flight send', async () => {
  const session = fakeSession();
  let resolveSend;
  let calls = 0;
  const adapter = createPresenceQQAdapter({
    session,
    enabled: true,
    now: () => T0,
    sendText: () => new Promise((resolve) => { calls += 1; resolveSend = resolve; }),
  });
  adapter.onIntent(intent('w1'));
  const a = adapter.flush();
  const b = adapter.flush();
  assert.equal(a, b, 'overlapping flush() calls share the same promise');
  resolveSend({ ok: true, data: { message_id: 'm-1' } });
  const [first, second] = await Promise.all([a, b]);
  assert.equal(first.status, 'sent');
  assert.equal(second.status, 'sent');
  assert.equal(calls, 1);
});

test('expired intents are dropped instead of being sent late', async () => {
  const session = fakeSession();
  const { adapter, calls } = adapterOver(session, { enabled: true, intentTtlMs: 60_000 });
  adapter.onIntent(intent('w1', T0));
  const result = await adapter.tick(T0 + 61_000);
  assert.equal(result.status, 'idle');
  assert.equal(calls.length, 0);
  assert.ok(adapter.stats.intentsExpired >= 1);
});

test('journal records intents and settlements without any message text', async () => {
  const session = fakeSession();
  const events = [];
  const { adapter } = adapterOver(session, { enabled: true, journal: (event) => events.push(event) });
  adapter.onIntent(intent('w1', T0, 'welcome-back', 'SECRET_PING_TEXT'));
  await adapter.tick(T0);
  const journaled = JSON.stringify(events);
  assert.equal(journaled.includes('SECRET_PING_TEXT'), false);
  assert.equal(journaled.includes('"text"'), false);
  assert.deepEqual(events.map((event) => event.type), ['presence-intent', 'presence-delivery']);
  assert.equal(events[0].kind, 'welcome-back');
  assert.equal(events[1].status, 'sent');
  assert.equal(typeof events[1].at, 'number');
});

test('constructor rejects missing pieces and tolerates a minimal session', async () => {
  assert.throws(() => createPresenceQQAdapter({}), TypeError);
  assert.throws(() => createPresenceQQAdapter({ session: {}, sendText: 1 }), TypeError);
  assert.throws(() => createPresenceQQAdapter({ session: {}, sendText: async () => ({ ok: true }), journal: 1 }), TypeError);

  const minimal = {};
  const adapter = createPresenceQQAdapter({ session: minimal, sendText: async () => ({ ok: true, data: { message_id: 'm-1' } }), enabled: true, now: () => T0 });
  adapter.onIntent(intent('w1'));
  assert.equal((await adapter.tick(T0)).status, 'sent');
});

test('module is offline, timer-free and does not import the entry points', () => {
  const source = fs.readFileSync(new URL('../src/presence/qq-adapter.js', import.meta.url), 'utf8');
  const importLines = source.match(/^\s*import[\s\S]*?from\s+['"][^'"]+['"];?/gm) ?? [];
  assert.deepEqual(importLines.map((line) => /from\s+(['"][^'"]+['"])/.exec(line)[1]), [
    "'../humanize.js'",
    "'../followup-policy.js'",
  ]);
  for (const pattern of [
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /['"]node:/,
    /\bsetInterval\b/,
    /\bsetTimeout\b/,
    /\bsetImmediate\b/,
    /from\s+['"][^'"]*qq\.js['"]/,
    /from\s+['"][^'"]*server\.js['"]/,
    /\bprocess\.env\b/,
  ]) {
    assert.equal(pattern.test(source), false, 'unexpected pattern in qq-adapter.js: ' + pattern);
  }
});
