/**
 * presence/session · 会话接缝的离线测试
 * ─────────────────────────────────────────────────────────────
 * 真实 PresenceRuntime + PresenceInteractionPolicy + 临时目录里的状态文件，
 * 全部注入时钟，不联网、不装定时器、不读写生产 data/。
 * 覆盖：状态/会话锚点/累计在场、欢迎冷却（本进程与跨重启）、重启不补欢迎、
 * 损坏/过期 fail-closed、台账去重与跨重启、无 store 退化、内容盲、源码守卫。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PresenceRuntime } from '../src/presence-runtime.js';
import { PresenceInteractionPolicy, PRESENCE_INTERACTION_TEXT } from '../src/presence-interaction.js';
import { PresenceStateStore } from '../src/presence/persistence.js';
import { createPresenceSession } from '../src/presence/session.js';

const T0 = Date.parse('2026-10-29T12:00:00.000Z');
const MINUTE = 60 * 1000;
const IDLE_MS = 60_000;
const AWAY_MS = 600_000;
const SESSION_COOLDOWN_MS = 90 * MINUTE;
const POLICY_TEXT = Object.values(PRESENCE_INTERACTION_TEXT);

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'presence-session-'));
}

function withDir(run) {
  const dir = tempDir();
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 一套真实依赖。policy 自己的 cooldown 故意设成很小（1000ms），
 * 这样「session 的持久化冷却闸门」才是被单独验证的那一层。
 */
function makeEnv({ dir = null, at = T0, policyOptions = {}, sessionOptions = {} } = {}) {
  const clock = { value: at };
  const store = dir
    ? new PresenceStateStore({ file: path.join(dir, 'presence-web-state.json'), now: () => clock.value })
    : null;
  const runtime = new PresenceRuntime({ idleMs: IDLE_MS, awayMs: AWAY_MS, clock: () => clock.value });
  const policy = new PresenceInteractionPolicy({
    returnAfterMs: 1_000,
    workAfterMs: 10 * 60 * MINUTE,
    cooldownMs: 1_000,
    now: () => clock.value,
    ...policyOptions,
  });
  const session = createPresenceSession({
    runtime,
    policy,
    store,
    now: () => clock.value,
    cooldownMs: SESSION_COOLDOWN_MS,
    ...sessionOptions,
  });
  return { clock, store, runtime, policy, session };
}

/** 把时钟推到 at，再驱动一轮（保证落盘时间与驱动时间一致）。 */
function observe(env, at, signal = { kind: 'activity' }) {
  env.clock.value = at;
  return env.session.observe({ ...signal, at });
}

function settle(env, at) {
  env.clock.value = at;
  return env.session.settle({ at });
}

/** entered → away → returned，返回这次 returned 产生的 intents。 */
function awayAndReturn(env, baseAt, awayForMs = 1_000) {
  observe(env, baseAt);
  settle(env, baseAt + AWAY_MS);
  return observe(env, baseAt + AWAY_MS + awayForMs);
}

test('observe() drives the runtime, tracks the session and persists a whitelisted snapshot', () => {
  withDir((dir) => {
    const env = makeEnv({ dir });
    const first = observe(env, T0);
    assert.equal(first.ok, true);
    assert.equal(first.state, 'present');
    assert.deepEqual(first.events.map((event) => event.type), ['presence.entered']);
    assert.deepEqual(first.intents, []);
    assert.equal(first.persisted, true);
    assert.equal(env.session.sessionStartedAt, T0);
    assert.equal(env.session.activeMs, 0);

    const second = settle(env, T0 + 30_000);
    assert.equal(second.state, 'present');
    assert.equal(env.session.activeMs, 30_000, 'consecutive present ticks accumulate');

    const snapshot = env.session.snapshot();
    assert.deepEqual(Object.keys(snapshot).sort(), [
      'activeMs', 'cooldowns', 'deliveredIds', 'sessionStartedAt', 'state', 'updatedAt', 'version',
    ]);
    assert.equal(snapshot.state, 'present');
    assert.equal(snapshot.sessionStartedAt, T0);
    assert.equal(snapshot.activeMs, 30_000);

    const stored = env.store.load();
    assert.equal(stored.ok, true);
    assert.equal(stored.state.state, 'present');
    assert.equal(stored.state.activeMs, 30_000);
    assert.equal(stored.state.updatedAt, T0 + 30_000);

    // away：会话锚点清空、累计清零。
    settle(env, T0 + 30_000 + AWAY_MS);
    assert.equal(env.session.state, 'away');
    assert.equal(env.session.sessionStartedAt, null);
    assert.equal(env.session.activeMs, 0);
  });
});

test('welcome-back is emitted once, then suppressed by the session cooldown gate', () => {
  withDir((dir) => {
    const env = makeEnv({ dir });
    const first = awayAndReturn(env, T0);
    assert.deepEqual(first.intents.map((intent) => intent.kind), ['welcome-back']);
    assert.equal(env.session.stats.emittedIntents, 1);
    assert.equal(env.session.cooldowns.welcome, T0 + AWAY_MS + 1_000);

    const second = awayAndReturn(env, T0 + AWAY_MS + 1_000);
    assert.deepEqual(second.intents, [], 'cooldown keeps a second welcome quiet');
    assert.equal(env.session.stats.emittedIntents, 1);
    assert.ok(env.session.stats.suppressedIntents >= 1);
    // policy 自己认为可以说话（它的 cooldown 只有 1s），是 session 的持久化闸门扣下来的。
    assert.ok(env.session.stats.rawIntents >= 2);
  });
});

test('restart restores cooldowns without replaying a welcome', () => {
  withDir((dir) => {
    const first = makeEnv({ dir });
    const welcome = awayAndReturn(first, T0);
    assert.equal(welcome.intents.length, 1);
    const welcomeAt = first.session.cooldowns.welcome;
    assert.equal(first.session.close().ok, true);

    const second = makeEnv({ dir, at: welcomeAt });
    const restored = second.session.restore();
    assert.equal(restored.ok, true);
    assert.equal(restored.restored, true);
    assert.deepEqual(restored.diagnostics, []);
    assert.equal(second.session.state, 'present', 'the state with a real activity timestamp comes back');
    assert.equal(second.session.cooldowns.welcome, welcomeAt);
    assert.equal(second.session.stats.emittedIntents, 0);
    assert.equal(second.runtime.pendingEventCount, 0, 'restore never replays queued events');

    // 重启后立刻 away → returned：policy 想欢迎，但持久化冷却把它扣住。
    settle(second, welcomeAt + AWAY_MS);
    const returned = observe(second, welcomeAt + AWAY_MS + 1_000);
    assert.deepEqual(returned.intents, []);
    assert.ok(second.session.stats.rawIntents >= 1, 'policy still wanted to speak');
    assert.ok(second.session.stats.suppressedIntents >= 1);
  });
});

test('restart never counts downtime as active presence and cannot trigger a break reminder', () => {
  withDir((dir) => {
    const workAfterMs = 20_000;
    const first = makeEnv({ dir, policyOptions: { workAfterMs } });
    observe(first, T0);
    settle(first, T0 + 30_000);
    assert.equal(first.session.activeMs, 30_000);
    assert.equal(first.session.sessionStartedAt, T0);
    first.session.markProactive(T0 + 29_000);
    first.session.recordDelivery({ id: 'sent-1', status: 'sent', at: T0 + 29_000 });
    assert.equal(first.session.close().ok, true);

    const downtime = 2 * 60 * 60 * 1000;
    const resumedAt = T0 + 30_000 + downtime;
    const second = makeEnv({ dir, at: resumedAt, policyOptions: { workAfterMs } });
    const restored = second.session.restore();
    assert.equal(restored.ok, true);
    // 真实会话锚点 / 冷却 / 日额度原样保留。
    assert.equal(second.session.activeMs, 30_000);
    assert.equal(second.session.sessionStartedAt, T0);
    assert.equal(second.session.cooldowns.proactive, T0 + 29_000);
    assert.equal(second.session.deliveredOn(T0 + 29_000), 1);
    // policy 完全没有从存档里拿到「已经工作过」的时间。
    assert.equal(second.policy.stats.activeMs, 0);

    const firstAfterRestart = observe(second, resumedAt);
    assert.deepEqual(firstAfterRestart.intents, [], '2h downtime must not look like 2h of work');
    assert.equal(second.session.activeMs, 30_000, 'downtime is not added to active presence');
    assert.equal(second.session.sessionStartedAt, T0, 'the real session anchor is preserved');
    assert.equal(second.policy.stats.activeMs, 0);
    assert.ok(second.session.stats.restoredDowntimeSkips >= 1);

    // 只有重启后真实累计的在场时间才会触发休息提醒。
    // （workAfterMs=20s，低于 idleMs=60s，保证结算时仍在 present。）
    const after10 = settle(second, resumedAt + 10_000);
    assert.deepEqual(after10.intents, []);
    assert.equal(second.session.activeMs, 40_000);
    const after21 = settle(second, resumedAt + 21_000);
    assert.deepEqual(after21.intents.map((intent) => intent.kind), ['break-reminder']);
    assert.equal(second.session.activeMs, 51_000);
  });
});

test('restore() fails closed on corrupt and expired files and keeps working in memory', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-web-state.json');

    fs.writeFileSync(file, '{"state":"present", broken', 'utf8');
    const corrupt = makeEnv({ dir });
    const corruptResult = corrupt.session.restore();
    assert.equal(corruptResult.ok, false);
    assert.equal(corruptResult.restored, false);
    assert.equal(corruptResult.diagnostics[0].code, 'corrupt');
    // 损坏之后仍然能用：从干净状态开始，不猜在场。
    assert.equal(corrupt.session.state, 'unknown');
    assert.equal(observe(corrupt, T0).state, 'present');

    fs.rmSync(file, { force: true });
    const seeded = makeEnv({ dir });
    observe(seeded, T0);
    assert.equal(seeded.session.close().ok, true);

    const stale = makeEnv({ dir, at: T0 + 8 * 24 * 60 * MINUTE });
    const staleResult = stale.session.restore();
    assert.equal(staleResult.ok, false);
    assert.equal(staleResult.diagnostics[0].code, 'expired');
    assert.equal(stale.session.state, 'unknown');
  });
});

test('delivery ledger is deduplicated, bounded and survives restart', () => {
  withDir((dir) => {
    const env = makeEnv({ dir, sessionOptions: { maxLedgerEntries: 10 } });
    observe(env, T0);

    const firstRecord = env.session.recordDelivery({ id: 'welcome-1', status: 'sent', at: T0 });
    assert.equal(firstRecord.ok, true);
    assert.equal(firstRecord.duplicate, false);
    assert.equal(firstRecord.persisted, true, 'a settlement is only ok to rely on when it is on disk');
    assert.equal(env.session.recordDelivery({ id: 'welcome-1', status: 'sent', at: T0 }).duplicate, true);
    assert.equal(env.session.hasStore, true);

    // 写前日志：attempting 不算送达，但足以让重启后不再盲发。
    const writeAhead = env.session.recordDelivery({ id: 'p1', status: 'attempting', at: T0 });
    assert.equal(writeAhead.ok, true);
    assert.equal(env.session.hasSettled('p1'), true);
    assert.equal(env.session.deliveredOn(T0), 1, 'attempting is not counted as delivered/quota');

    env.session.recordDelivery({ id: 'break-1', status: 'failed', at: T0 });
    env.session.recordDelivery({ id: 'break-2', status: 'unknown', at: T0 });
    assert.equal(env.session.deliveredOn(T0), 1, 'only sent/accepted count toward the quota');
    assert.equal(env.session.hasSettled('break-1'), true);
    assert.equal(env.session.hasSettled('nope'), false);
    assert.equal(env.session.recordDelivery({ id: 'has|pipe', status: 'sent', at: T0 }).ok, false);

    env.session.recordDelivery({ id: 'welcome-2', status: 'accepted', at: T0 });
    assert.equal(env.session.deliveredOn(T0), 2, 'sent and accepted both consume quota; failed/unknown do not');
    assert.equal(env.session.deliveredIds.length, 5);

    env.session.markProactive(T0 + 1_000);
    assert.equal(env.session.cooldowns.proactive, T0 + 1_000);
    assert.equal(env.session.close().ok, true);

    const restarted = makeEnv({ dir, at: T0 + 2_000 });
    assert.equal(restarted.session.restore().ok, true);
    assert.equal(restarted.session.hasSettled('welcome-2'), true, 'an accepted settlement survives restart');
    assert.equal(restarted.session.deliveredOn(T0), 2, 'the daily quota is remembered across restart');
    assert.equal(restarted.session.cooldowns.proactive, T0 + 1_000);
  });
});

test('the ledger stays bounded and evicts the oldest settlement', () => {
  withDir((dir) => {
    const env = makeEnv({ dir, sessionOptions: { maxLedgerEntries: 2 } });
    observe(env, T0);
    env.session.recordDelivery({ id: 'a', status: 'sent', at: T0 });
    env.session.recordDelivery({ id: 'b', status: 'failed', at: T0 });
    env.session.recordDelivery({ id: 'c', status: 'accepted', at: T0 });
    assert.deepEqual(env.session.deliveredIds.map((entry) => entry.split('|')[2]), ['b', 'c']);
    assert.equal(env.session.hasSettled('a'), false);
    assert.equal(env.session.deliveredOn(T0), 1, 'the evicted sent entry no longer counts');
  });
});

test('invalid signals are rejected without touching state', () => {
  const env = makeEnv();
  assert.equal(env.session.observe({ kind: 'telepathy', at: T0 }).reason, 'invalid-signal');
  assert.equal(env.session.observe({ kind: 'activity', at: 'not-a-time' }).reason, 'invalid-at');
  assert.equal(env.session.settle({ at: {} }).reason, 'invalid-at');
  assert.equal(env.session.state, 'unknown');
  assert.equal(env.session.restore().ok, false);
  assert.equal(env.session.settle({ at: T0 }).ok, true, 'rejections do not poison later calls');
});

test('without a store the session degrades to memory only', () => {
  const env = makeEnv();
  const result = observe(env, T0);
  assert.equal(result.persisted, false);
  assert.equal(env.session.stats.hasStore, false);
  assert.equal(env.session.close().persisted, false);
  assert.equal(env.session.snapshot().state, 'present');
});

test('snapshot never carries intent text or any content', () => {
  withDir((dir) => {
    const env = makeEnv({ dir });
    awayAndReturn(env, T0);
    const snapshot = JSON.stringify(env.session.snapshot());
    for (const text of POLICY_TEXT) {
      assert.equal(snapshot.includes(text), false, 'snapshot must not contain policy copy: ' + text);
    }
    assert.equal(snapshot.includes('"kind"'), false);
    assert.equal(snapshot.includes('"text"'), false);
    const file = fs.readFileSync(path.join(dir, 'presence-web-state.json'), 'utf8');
    for (const text of POLICY_TEXT) assert.equal(file.includes(text), false);
  });
});

test('constructor rejects broken wiring', () => {
  assert.throws(() => createPresenceSession({}), TypeError);
  assert.throws(() => createPresenceSession({ runtime: { state: 'unknown' } }), TypeError);
  assert.throws(() => createPresenceSession({ runtime: { observeActivity() {}, tick() {} }, policy: { evaluate: 1 } }), TypeError);
  assert.throws(() => createPresenceSession({ runtime: { observeActivity() {}, tick() {} }, store: { save() {} } }), TypeError);
});

test('module is offline, timer-free and imports only the local persistence module', () => {
  const source = fs.readFileSync(new URL('../src/presence/session.js', import.meta.url), 'utf8');
  const importLines = source.match(/^\s*import[\s\S]*?from\s+['"][^'"]+['"];?/gm) ?? [];
  assert.equal(importLines.length, 1);
  assert.equal(/from\s+'\.\/persistence\.js'/.test(importLines[0]), true);
  for (const pattern of [
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /['"]node:/,
    /\bsetInterval\b/,
    /\bsetTimeout\b/,
    /\bsetImmediate\b/,
    /\bchild_process\b/,
    /from\s+['"][^'"]*qq\.js['"]/,
    /from\s+['"][^'"]*server\.js['"]/,
  ]) {
    assert.equal(pattern.test(source), false, 'unexpected pattern in session.js: ' + pattern);
  }
});
