/**
 * presence · 本地在场状态机的离线测试
 * ─────────────────────────────────────────────────────────────
 * 全部用注入时钟 / 显式时间戳，不依赖真实时间、不联网、不碰文件系统状态。
 * 覆盖：阈值转换、离开后回来、重复抑制、时钟倒流、存档恢复、
 *       事件与历史的有界保留、非法输入、内容盲。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import PresenceMonitor, {
  PRESENCE_AWAY,
  PRESENCE_EVENT_TYPES,
  PRESENCE_IDLE,
  PRESENCE_PRIVACY,
  PRESENCE_PRESENT,
  PRESENCE_STATES,
  PRESENCE_UNKNOWN,
  createPresenceMonitor,
} from '../src/presence.js';

const T0 = Date.parse('2026-10-29T12:00:00.000Z');
const IDLE_MS = 60_000;
const AWAY_MS = 600_000;

function monitor(options = {}) {
  return new PresenceMonitor({ idleMs: IDLE_MS, awayMs: AWAY_MS, clock: () => T0, ...options });
}

function types(events) {
  return events.map((event) => event.type);
}

test('threshold transitions: entered → idle → away, settled only when asked', () => {
  const presence = monitor();

  const first = presence.observeActivity(T0);
  assert.equal(first.accepted, true);
  assert.equal(presence.state, PRESENCE_PRESENT);
  assert.deepEqual(types(first.events), [PRESENCE_EVENT_TYPES.ENTERED]);
  assert.equal(first.events[0].reason, 'activity');
  assert.equal(first.events[0].previousState, PRESENCE_UNKNOWN);
  assert.equal(first.events[0].at, new Date(T0).toISOString());

  // 没到 idle 阈值：状态和事件都不动。
  const nearly = presence.tick(T0 + IDLE_MS - 1);
  assert.equal(nearly.changed, false);
  assert.deepEqual(nearly.events, []);
  assert.equal(presence.state, PRESENCE_PRESENT);

  // 正好到 idle 阈值。
  const idle = presence.tick(T0 + IDLE_MS);
  assert.equal(presence.state, PRESENCE_IDLE);
  assert.deepEqual(types(idle.events), [PRESENCE_EVENT_TYPES.IDLE]);
  assert.equal(idle.events[0].reason, 'idle-threshold');
  assert.equal(idle.events[0].inactiveMs, IDLE_MS);

  // idle 期间继续 tick 不重复发事件。
  assert.deepEqual(presence.tick(T0 + IDLE_MS * 2).events, []);

  // away 阈值。
  const away = presence.tick(T0 + AWAY_MS);
  assert.equal(presence.state, PRESENCE_AWAY);
  assert.deepEqual(types(away.events), [PRESENCE_EVENT_TYPES.AWAY]);
  assert.equal(away.events[0].inactiveMs, AWAY_MS);

  // 状态机不会自己往下走：没有 tick 就没有新事件。
  assert.equal(presence.consumeEvents().length, 3);
  assert.equal(presence.consumeEvents().length, 0);
});

test('away is reached directly when a single gap passes both thresholds', () => {
  const presence = monitor();
  presence.observeActivity(T0);
  const jump = presence.tick(T0 + AWAY_MS * 10);
  assert.deepEqual(types(jump.events), [PRESENCE_EVENT_TYPES.AWAY]);
  assert.equal(presence.state, PRESENCE_AWAY);
  // 跳过 idle 时不会补发 idle 事件。
  assert.equal(types(presence.consumeEvents()).includes(PRESENCE_EVENT_TYPES.IDLE), false);
});

test('return detection after away, and after idle', () => {
  const presence = monitor();
  presence.observeActivity(T0);
  presence.tick(T0 + AWAY_MS);
  assert.equal(presence.state, PRESENCE_AWAY);

  const returned = presence.observeActivity(T0 + AWAY_MS + 1_000);
  assert.equal(presence.state, PRESENCE_PRESENT);
  assert.deepEqual(types(returned.events), [PRESENCE_EVENT_TYPES.RETURNED]);
  assert.equal(returned.events[0].reason, 'returned-from-away');
  assert.equal(returned.events[0].previousState, PRESENCE_AWAY);

  const idleMonitor = monitor();
  idleMonitor.observeActivity(T0);
  idleMonitor.tick(T0 + IDLE_MS);
  assert.equal(idleMonitor.state, PRESENCE_IDLE);
  const back = idleMonitor.observeActivity(T0 + IDLE_MS + 1_000);
  assert.deepEqual(types(back.events), [PRESENCE_EVENT_TYPES.RETURNED]);
  assert.equal(back.events[0].reason, 'returned-from-idle');
  assert.equal(back.events[0].previousState, PRESENCE_IDLE);
});

test('duplicate suppression: no second returned/entered without a real transition', () => {
  const presence = monitor();
  presence.observeActivity(T0);
  // present 期间的重复活动只更新时间戳，不发事件。
  for (let i = 1; i <= 5; i += 1) {
    const repeated = presence.observeActivity(T0 + i * 1_000);
    assert.equal(repeated.changed, false);
    assert.deepEqual(repeated.events, []);
  }
  assert.deepEqual(types(presence.consumeEvents()), [PRESENCE_EVENT_TYPES.ENTERED]);

  // 一次 idle 之后只有一条 returned。
  presence.tick(T0 + 5_000 + IDLE_MS);
  presence.observeActivity(T0 + 5_000 + IDLE_MS + 1);
  presence.observeActivity(T0 + 5_000 + IDLE_MS + 2);
  assert.deepEqual(
    types(presence.consumeEvents()),
    [PRESENCE_EVENT_TYPES.IDLE, PRESENCE_EVENT_TYPES.RETURNED],
  );

  // 同样的 tick 重复调用不会产生第二条 idle。
  presence.tick(T0 + 5_000 + IDLE_MS + 2 + IDLE_MS);
  presence.tick(T0 + 5_000 + IDLE_MS + 2 + IDLE_MS + 10);
  assert.deepEqual(types(presence.consumeEvents()), [PRESENCE_EVENT_TYPES.IDLE]);
});

test('clock skew: backward timestamps are clamped, counted, and never rewind state', () => {
  const presence = monitor();
  presence.observeActivity(T0);
  presence.tick(T0 + IDLE_MS);
  assert.equal(presence.state, PRESENCE_IDLE);

  // 时间倒流 60s：观测被钳到 lastSeenAt，于是算作一次活动归来。
  const skewed = presence.observeActivity(T0 + 20_000);
  assert.equal(skewed.accepted, true);
  assert.equal(skewed.at, new Date(T0 + IDLE_MS).toISOString());
  assert.equal(presence.state, PRESENCE_PRESENT);
  assert.deepEqual(types(skewed.events), [PRESENCE_EVENT_TYPES.RETURNED]);
  assert.equal(skewed.events[0].at, new Date(T0 + IDLE_MS).toISOString());

  const stats = presence.stats;
  assert.equal(stats.clockSkewCount, 1);
  assert.equal(stats.maxClockSkewMs, IDLE_MS - 20_000);

  // 再倒流一次：仍然不倒退状态、不多发事件。
  const again = presence.tick(T0 + 40_000);
  assert.equal(again.changed, false);
  assert.equal(again.at, new Date(T0 + IDLE_MS).toISOString());
  assert.equal(presence.state, PRESENCE_PRESENT);
  assert.equal(presence.stats.clockSkewCount, 2);
  assert.equal(presence.stats.maxClockSkewMs, IDLE_MS - 20_000);

  // 时钟恢复正常后阈值仍然算得动。
  const idleAgain = presence.tick(T0 + IDLE_MS + IDLE_MS);
  assert.deepEqual(types(idleAgain.events), [PRESENCE_EVENT_TYPES.IDLE]);
});

test('snapshot/restore survives process restart without inventing presence', () => {
  const before = monitor();
  before.observeActivity(T0);
  before.tick(T0 + IDLE_MS);
  before.tick(T0 + AWAY_MS);
  assert.equal(before.state, PRESENCE_AWAY);

  const frozen = JSON.stringify(before.snapshot());
  assert.equal(typeof frozen, 'string');
  const after = PresenceMonitor.fromSnapshot(JSON.parse(frozen));
  assert.equal(after.state, PRESENCE_AWAY);
  assert.equal(after.lastActivityAt, new Date(T0).toISOString());
  assert.equal(after.idleMs, IDLE_MS);
  assert.equal(after.awayMs, AWAY_MS);
  assert.equal(after.snapshot().privacy.contentBlind, true);

  // 重启后回来：是 returned，不是 entered；事件 id 继续往下排，不复用。
  const returned = after.observeActivity(T0 + AWAY_MS + 5_000);
  assert.deepEqual(types(returned.events), [PRESENCE_EVENT_TYPES.RETURNED]);
  assert.equal(returned.events[0].sequence, 4);
  assert.equal(returned.events[0].id, 'presence:4');

  // present 状态存档后重启：阈值从存档时间继续算。
  const present = monitor();
  present.observeActivity(T0);
  const revived = PresenceMonitor.fromSnapshot(present.snapshot());
  assert.equal(revived.state, PRESENCE_PRESENT);
  assert.deepEqual(types(revived.consumeEvents()), []);
  assert.deepEqual(types(revived.tick(T0 + IDLE_MS).events), [PRESENCE_EVENT_TYPES.IDLE]);

  // 存档里没有活动时间的「在场」不算在场。
  const bogus = PresenceMonitor.fromSnapshot({ kind: 'presence-snapshot', version: 1, state: 'present' });
  assert.equal(bogus.state, PRESENCE_UNKNOWN);
  assert.deepEqual(bogus.consumeEvents(), []);
});

test('restore does not replay pending events unless asked', () => {
  const before = monitor();
  before.observeActivity(T0);
  before.tick(T0 + IDLE_MS);
  const snapshot = before.snapshot();
  assert.equal(snapshot.events.length, 2);
  assert.equal(before.pendingEventCount, 2);

  const quiet = PresenceMonitor.fromSnapshot(snapshot);
  assert.deepEqual(quiet.consumeEvents(), []);
  assert.equal(quiet.stats.sequence, 2);

  const loud = PresenceMonitor.fromSnapshot(snapshot, { replayEvents: true });
  assert.deepEqual(types(loud.consumeEvents()), [
    PRESENCE_EVENT_TYPES.ENTERED,
    PRESENCE_EVENT_TYPES.IDLE,
  ]);
});

test('restore tolerates a slower clock instead of freezing', () => {
  const before = monitor();
  before.observeActivity(T0);
  // 存档来自「快了 10 分钟」的时钟。
  const after = PresenceMonitor.fromSnapshot(before.snapshot());
  const result = after.tick(T0 - 600_000);
  assert.equal(result.accepted, true);
  assert.equal(after.state, PRESENCE_PRESENT);
  assert.equal(after.stats.clockSkewCount >= 1, true);
  // 时钟追上之后，阈值照常生效（锚点已拉回到 T0-10min）。
  const idle = after.tick(T0 - 600_000 + IDLE_MS);
  assert.deepEqual(types(idle.events), [PRESENCE_EVENT_TYPES.IDLE]);
});

test('bounded retention: pending events and history drop the oldest', () => {
  const presence = monitor({ maxEvents: 3, maxHistory: 2 });
  presence.observeActivity(T0);              // entered
  presence.tick(T0 + IDLE_MS);               // idle
  presence.observeActivity(T0 + IDLE_MS + 1); // returned
  presence.tick(T0 + IDLE_MS * 2 + 1);       // idle
  presence.observeActivity(T0 + IDLE_MS * 2 + 2); // returned

  assert.equal(presence.stats.sequence, 5);
  assert.equal(presence.pendingEventCount, 3);
  assert.equal(presence.stats.droppedEvents, 2);
  assert.deepEqual(types(presence.peekEvents()), [
    PRESENCE_EVENT_TYPES.RETURNED,
    PRESENCE_EVENT_TYPES.IDLE,
    PRESENCE_EVENT_TYPES.RETURNED,
  ]);
  assert.equal(presence.history.length, 2);
  assert.equal(presence.stats.droppedHistory, 3);

  // 部分消费。
  assert.deepEqual(types(presence.consumeEvents(1)), [PRESENCE_EVENT_TYPES.RETURNED]);
  assert.deepEqual(types(presence.consumeEvents()), [
    PRESENCE_EVENT_TYPES.IDLE,
    PRESENCE_EVENT_TYPES.RETURNED,
  ]);
  assert.equal(presence.consumeEvents(5).length, 0);
});

test('invalid input is rejected without touching state', () => {
  const presence = monitor();

  const cases = [
    [presence.observeActivity({ at: 'not-a-time' }), 'invalid-time'],
    [presence.observeActivity({ at: Number.NaN }), 'invalid-time'],
    [presence.observeActivity({ at: T0, active: 'yes' }), 'invalid-active'],
    [presence.observeWindowFocus({ at: T0, focused: 1 }), 'invalid-focused'],
    [presence.observeHeartbeat({ at: T0, alive: 'true' }), 'invalid-alive'],
    [presence.observeActivity([]), 'invalid-input'],
    [presence.observeWindowFocus(Symbol('focus')), 'invalid-input'],
    [presence.tick({ at: {} }), 'invalid-time'],
  ];
  for (const [result, reason] of cases) {
    assert.equal(result.accepted, false);
    assert.equal(result.reason, reason);
    assert.deepEqual(result.events, []);
    assert.equal(result.changed, false);
  }
  assert.equal(presence.state, PRESENCE_UNKNOWN);
  assert.equal(presence.lastActivityAt, null);
  assert.equal(presence.history.length, 0);
  assert.equal(presence.stats.rejectedObservations, cases.length);
  assert.equal(presence.stats.sequence, 0);

  // 坏存档不会抛错，也不会污染现有状态。
  const badJson = presence.restore('{ not json');
  assert.equal(badJson.accepted, false);
  assert.equal(badJson.reason, 'invalid-snapshot');
  const badKind = presence.restore({ kind: 'something-else', state: 'present' });
  assert.equal(badKind.accepted, false);
  const badVersion = presence.restore({ kind: 'presence-snapshot', version: 99, state: 'present' });
  assert.equal(badVersion.accepted, false);
  assert.equal(presence.state, PRESENCE_UNKNOWN);

  // 合法输入照常工作。
  const fine = presence.observeActivity(new Date(T0));
  assert.equal(fine.accepted, true);
  assert.deepEqual(types(fine.events), [PRESENCE_EVENT_TYPES.ENTERED]);
});

test('content-blind: extra content fields never enter state, events or snapshot', () => {
  const presence = monitor();
  const noisy = {
    at: T0,
    active: true,
    text: 'PRIVATE-MESSAGE-BODY',
    windowTitle: 'PRIVATE-WINDOW-TITLE',
    url: 'https://private.example.invalid/secret',
    files: ['PRIVATE-FILE.txt'],
    clipboard: 'PRIVATE-CLIPBOARD',
    process: 'PRIVATE-PROCESS',
    screenshot: 'PRIVATE-SCREENSHOT',
  };
  const result = presence.observeActivity(noisy);
  assert.equal(result.accepted, true);
  assert.deepEqual(types(result.events), [PRESENCE_EVENT_TYPES.ENTERED]);

  presence.observeWindowFocus({ at: T0 + 1_000, focused: false, title: 'PRIVATE-WINDOW-TITLE' });
  presence.observeHeartbeat({ at: T0 + 2_000, alive: true, note: 'PRIVATE-MESSAGE-BODY' });
  presence.tick(T0 + IDLE_MS);

  const serialized = JSON.stringify({
    snapshot: presence.snapshot(),
    events: presence.peekEvents(),
    history: presence.history,
    stats: presence.stats,
  });
  for (const leaked of ['PRIVATE-MESSAGE-BODY', 'PRIVATE-WINDOW-TITLE', 'private.example.invalid',
    'PRIVATE-FILE.txt', 'PRIVATE-CLIPBOARD', 'PRIVATE-PROCESS', 'PRIVATE-SCREENSHOT']) {
    assert.equal(serialized.includes(leaked), false, 'snapshot leaked ' + leaked);
  }

  // 隐私元数据明确说明「只存状态」，并把不存的东西列清楚。
  const privacy = presence.privacy;
  assert.equal(privacy.contentBlind, true);
  assert.equal(privacy.localOnly, true);
  assert.equal(privacy.network, false);
  assert.equal(privacy.timers, false);
  assert.deepEqual(privacy.inputs, ['timestamp', 'boolean flag']);
  for (const forbidden of ['message text', 'screenshots', 'keystrokes', 'window titles',
    'file names or paths', 'urls', 'clipboard contents', 'process lists']) {
    assert.equal(privacy.neverStores.includes(forbidden), true, 'missing never-stores entry: ' + forbidden);
  }
  assert.deepEqual(presence.snapshot().privacy, privacy);
  assert.equal(PRESENCE_PRIVACY.contentBlind, true);

  // 复制出来的隐私对象改不动模块内部常量。
  privacy.neverStores.push('something');
  assert.equal(presence.privacy.neverStores.includes('something'), false);
});

test('module stays dependency-free, offline and timer-free', () => {
  const source = fs.readFileSync(new URL('../src/presence.js', import.meta.url), 'utf8');
  const forbidden = [
    /^\s*import\s/m,
    /\brequire\s*\(/,
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /['"]node:(fs|child_process|net|http|https|os|worker_threads)['"]/,
    /\bsetInterval\b/,
    /\bsetTimeout\b/,
    /\bsetImmediate\b/,
    /\bprocess\.\w/,
    /\bMath\.random\b/,
    /\bnew Date\(\)/,
  ];
  for (const pattern of forbidden) {
    assert.equal(pattern.test(source), false, 'unexpected pattern in presence.js: ' + pattern);
  }
  // 缺省时钟虽用 Date.now，但只在宿主没注入时读取一次，且不预缓存。
  assert.equal(/const DEFAULT_CLOCK = \(\) => Date\.now\(\);/.test(source), true);
});

test('safe defaults and threshold normalisation', () => {
  const defaults = new PresenceMonitor();
  assert.equal(defaults.idleMs, 5 * 60_000);
  assert.equal(defaults.awayMs, 30 * 60_000);
  assert.equal(defaults.state, PRESENCE_UNKNOWN);
  assert.deepEqual(defaults.options, {
    idleMs: 5 * 60_000,
    awayMs: 30 * 60_000,
    maxEvents: 64,
    maxHistory: 32,
  });

  const silly = new PresenceMonitor({ idleMs: 0, awayMs: -1, maxEvents: 0, maxHistory: -3 });
  assert.equal(silly.idleMs, 5 * 60_000);
  assert.equal(silly.awayMs, 30 * 60_000);
  assert.equal(silly.options.maxEvents, 64);
  assert.equal(silly.options.maxHistory, 32);

  // away 阈值不能短于 idle 阈值。
  const flipped = new PresenceMonitor({ idleMs: 600_000, awayMs: 1_000 });
  assert.equal(flipped.idleMs, 600_000);
  assert.equal(flipped.awayMs, 600_000);

  // 非数字配置回落默认，不炸。
  const garbage = new PresenceMonitor({ idleMs: 'x', awayMs: null, maxEvents: {}, clock: 'now' });
  assert.equal(garbage.idleMs, 5 * 60_000);
  assert.equal(garbage.awayMs, 30 * 60_000);

  // 工厂函数与默认导出等价。
  const made = createPresenceMonitor({ idleMs: 1_000, awayMs: 2_000 });
  assert.equal(made instanceof PresenceMonitor, true);
  assert.equal(made.awayMs, 2_000);
  assert.deepEqual(PRESENCE_STATES, [PRESENCE_UNKNOWN, PRESENCE_PRESENT, PRESENCE_IDLE, PRESENCE_AWAY]);
});

test('injected clock is used when no timestamp is passed', () => {
  let ticked = T0;
  const presence = new PresenceMonitor({ idleMs: IDLE_MS, awayMs: AWAY_MS, clock: () => ticked });

  const entered = presence.observeActivity();
  assert.deepEqual(types(entered.events), [PRESENCE_EVENT_TYPES.ENTERED]);
  assert.equal(entered.at, new Date(T0).toISOString());

  ticked = T0 + IDLE_MS;
  const idle = presence.tick();
  assert.deepEqual(types(idle.events), [PRESENCE_EVENT_TYPES.IDLE]);

  ticked = T0 + IDLE_MS + 1;
  const returned = presence.observeActivity();
  assert.deepEqual(types(returned.events), [PRESENCE_EVENT_TYPES.RETURNED]);

  // 时钟抛错时按非法输入处理，不改状态。
  const broken = new PresenceMonitor({ clock: () => { throw new Error('boom'); } });
  const failed = broken.tick();
  assert.equal(failed.accepted, false);
  assert.equal(failed.reason, 'invalid-time');
  assert.equal(broken.state, PRESENCE_UNKNOWN);
});

test('heartbeat proves the host is alive but never counts as user activity', () => {
  // 只有心跳、没有活动：状态一直停在 unknown，也不会发事件。
  const lonely = monitor();
  for (let i = 0; i <= 60; i += 1) lonely.observeHeartbeat({ at: T0 + i * 60_000, alive: true });
  assert.equal(lonely.state, PRESENCE_UNKNOWN);
  assert.equal(lonely.hostAlive, true);
  assert.deepEqual(lonely.consumeEvents(), []);

  const presence = monitor();
  presence.observeActivity(T0);
  presence.observeHeartbeat({ at: T0 + 30_000, alive: true });
  assert.equal(presence.state, PRESENCE_PRESENT);
  // 心跳不刷新活动锚点：静默照样到 idle。
  const idle = presence.tick(T0 + IDLE_MS + 30_000);
  assert.deepEqual(types(idle.events), [PRESENCE_EVENT_TYPES.IDLE]);

  // 宿主自己离线 = away。
  const offline = presence.observeHeartbeat({ at: T0 + IDLE_MS + 40_000, alive: false });
  assert.equal(presence.hostAlive, false);
  assert.equal(presence.state, PRESENCE_AWAY);
  assert.deepEqual(types(offline.events), [PRESENCE_EVENT_TYPES.AWAY]);
  assert.equal(offline.events[0].reason, 'host-offline');
  assert.deepEqual(types(presence.consumeEvents()), [
    PRESENCE_EVENT_TYPES.ENTERED,
    PRESENCE_EVENT_TYPES.IDLE,
    PRESENCE_EVENT_TYPES.AWAY,
  ]);

  // 恢复心跳本身不算回来。
  presence.observeHeartbeat({ at: T0 + IDLE_MS + 50_000, alive: true });
  assert.equal(presence.state, PRESENCE_AWAY);
  assert.equal(presence.hostAlive, true);
  assert.deepEqual(presence.consumeEvents(), []);

  // 有活动才算回来。
  const returned = presence.observeActivity(T0 + IDLE_MS + 60_000);
  assert.deepEqual(types(returned.events), [PRESENCE_EVENT_TYPES.RETURNED]);
});

test('window focus: gaining focus is activity, losing focus only settles thresholds', () => {
  const presence = monitor();
  const focused = presence.observeWindowFocus({ at: T0, focused: true });
  assert.deepEqual(types(focused.events), [PRESENCE_EVENT_TYPES.ENTERED]);
  assert.equal(focused.events[0].reason, 'focus');

  const blurred = presence.observeWindowFocus({ at: T0 + 1_000, focused: false });
  assert.deepEqual(blurred.events, []);
  assert.equal(presence.state, PRESENCE_PRESENT);

  // 焦点丢失后长时间无活动，照样按阈值离开。
  const idle = presence.tick(T0 + 1_000 + IDLE_MS);
  assert.deepEqual(types(idle.events), [PRESENCE_EVENT_TYPES.IDLE]);

  // 布尔简写：observeWindowFocus(false) = 只结算阈值。
  const bare = monitor();
  bare.observeActivity(T0);
  assert.deepEqual(bare.observeWindowFocus(false, undefined).events, []);
  const bareIdle = bare.observeWindowFocus(false);
  assert.equal(bareIdle.accepted, true);
  assert.equal(bare.state, PRESENCE_PRESENT);
});

test('state is fully deterministic for the same timestamp sequence', () => {
  const script = [
    (p) => p.observeActivity(T0),
    (p) => p.tick(T0 + IDLE_MS),
    (p) => p.observeHeartbeat(T0 + IDLE_MS + 1),
    (p) => p.observeActivity(T0 + IDLE_MS + 2),
    (p) => p.tick(T0 + AWAY_MS * 2),
    (p) => p.observeActivity(T0 + AWAY_MS * 2 + 3),
  ];
  const a = monitor();
  const b = monitor({ clock: () => T0 + 999_999 });
  const traceA = script.map((step) => step(a));
  const traceB = script.map((step) => step(b));
  assert.deepEqual(traceA, traceB);
  assert.deepEqual(a.snapshot(), b.snapshot());
});

test('reset clears state and counters but keeps configuration', () => {
  const presence = monitor();
  presence.observeActivity(T0);
  presence.tick(T0 + AWAY_MS);
  assert.equal(presence.stats.sequence, 2);

  presence.reset();
  assert.equal(presence.state, PRESENCE_UNKNOWN);
  assert.equal(presence.lastActivityAt, null);
  assert.equal(presence.hostAlive, null);
  assert.deepEqual(presence.consumeEvents(), []);
  assert.deepEqual(presence.stats, {
    sequence: 0,
    pendingEvents: 0,
    droppedEvents: 0,
    droppedHistory: 0,
    clockSkewCount: 0,
    maxClockSkewMs: 0,
    rejectedObservations: 0,
  });
  assert.equal(presence.idleMs, IDLE_MS);

  // reset 之后第一条活动仍然是 entered。
  const again = presence.observeActivity(T0 + 1);
  assert.deepEqual(types(again.events), [PRESENCE_EVENT_TYPES.ENTERED]);
});

test('instances are independent and module-level constants are frozen', () => {
  const a = monitor();
  const b = monitor();
  a.observeActivity(T0);
  assert.equal(a.state, PRESENCE_PRESENT);
  assert.equal(b.state, PRESENCE_UNKNOWN);
  assert.deepEqual(b.consumeEvents(), []);
  b.tick(T0 + AWAY_MS);
  assert.equal(a.state, PRESENCE_PRESENT);

  assert.equal(Object.isFrozen(PRESENCE_PRIVACY), true);
  assert.equal(Object.isFrozen(PRESENCE_PRIVACY.neverStores), true);
  assert.equal(Object.isFrozen(PRESENCE_EVENT_TYPES), true);
  assert.equal(Object.isFrozen(PRESENCE_STATES), true);
});

test('snapshot is plain JSON data with no functions or hidden references', () => {
  const presence = monitor();
  presence.observeActivity(T0);
  presence.tick(T0 + IDLE_MS);
  const snapshot = presence.snapshot();

  const roundTripped = JSON.parse(JSON.stringify(snapshot));
  assert.deepEqual(roundTripped, snapshot);
  for (const value of Object.values(snapshot)) {
    const kind = typeof value;
    assert.equal(['object', 'string', 'number', 'boolean'].includes(kind), true);
  }
  assert.equal(snapshot.kind, 'presence-snapshot');
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.state, PRESENCE_IDLE);
  assert.equal(snapshot.config.idleMs, IDLE_MS);
  assert.equal(snapshot.counters.sequence, 2);

  // 事件副本与内部队列解耦。
  const events = presence.peekEvents();
  events[0].type = 'presence.tampered';
  assert.equal(types(presence.peekEvents())[0], PRESENCE_EVENT_TYPES.ENTERED);

  // includeEvents: false 只存状态。
  assert.deepEqual(presence.snapshot({ includeEvents: false }).events, []);
  assert.equal(presence.toJSON().events.length, 2);
  assert.equal(JSON.parse(JSON.stringify(presence.toJSON())).state, PRESENCE_IDLE);
});
