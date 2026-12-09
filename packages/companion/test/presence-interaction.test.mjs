/**
 * presence-interaction · 本地在场互动策略的离线测试
 * ─────────────────────────────────────────────────────────────
 * 全部用注入时钟 / 显式时间戳，不联网、不装定时器、不依赖真实时间。
 * 覆盖：首次启动、短离开、真实 away→return、重复事件、两种冷却、
 *       工作阈值、idle 暂停累计、away 清零、禁用、非法/未来时间、
 *       重置/开关、内容盲、真实 PresenceMonitor 事件形状、纯本地依赖。
 *
 * 末尾的 Windows 传感器用例只在 Windows + Windows PowerShell 存在时运行：
 * 用 Parser 解析脚本，再对临时 loopback stub 跑 -Once，检查请求字段、
 * 重试和退出码；不会启动长驻传感器，也不会访问外部网络。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import PresenceInteractionPolicy, {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_PRESENCE_INTERACTION_OPTIONS,
  DEFAULT_RETURN_AFTER_MS,
  DEFAULT_WORK_AFTER_MS,
  PRESENCE_INTERACTION_KINDS,
  PRESENCE_INTERACTION_TEXT,
  createPresenceInteractionPolicy,
} from '../src/presence-interaction.js';
import {
  PRESENCE_EVENT_TYPES,
  PresenceMonitor,
} from '../src/presence.js';

const T0 = Date.parse('2026-10-29T12:00:00.000Z');
const MIN = 60_000;
const RETURN_MS = 5 * MIN;
const WORK_MS = 50 * MIN;
const COOLDOWN_MS = 90 * MIN;

const WELCOME = PRESENCE_INTERACTION_KINDS.WELCOME_BACK;
const BREAK = PRESENCE_INTERACTION_KINDS.BREAK_REMINDER;

function iso(ms) {
  return new Date(ms).toISOString();
}

function ev(type, ms, previousState, state, id, sequence = 1) {
  return {
    id,
    type,
    at: iso(ms),
    previousState,
    state,
    sequence,
  };
}

function entered(ms, id = 'entered-1') {
  return ev(PRESENCE_EVENT_TYPES.ENTERED, ms, 'unknown', 'present', id);
}

function idle(ms, id = 'idle-1') {
  return ev(PRESENCE_EVENT_TYPES.IDLE, ms, 'present', 'idle', id);
}

function away(ms, id = 'away-1') {
  return ev(PRESENCE_EVENT_TYPES.AWAY, ms, 'present', 'away', id);
}

function returned(ms, previousState = 'away', id = 'returned-1') {
  return ev(PRESENCE_EVENT_TYPES.RETURNED, ms, previousState, 'present', id);
}

/** 注入可变时钟；evaluate 仍显式传 at 时以 at 为准。 */
function makePolicy({ nowValue = T0, ...options } = {}) {
  let clock = nowValue;
  const policy = new PresenceInteractionPolicy({ now: () => clock, ...options });
  return {
    policy,
    setClock(value) {
      clock = value;
    },
  };
}

function kinds(intents) {
  return intents.map((intent) => intent.kind);
}

// ── 基本规则 ──────────────────────────────────────────────────

test('first activity, reconnect and heartbeat-like input never greet', () => {
  const { policy } = makePolicy();
  assert.deepEqual(policy.evaluate({
    state: 'present',
    events: [entered(T0)],
    at: T0,
  }), []);

  // 同一段会话继续，只有活动时间，没有 returned。
  assert.deepEqual(policy.evaluate({ state: 'present', events: [], at: T0 + MIN }), []);

  // 重连：状态已经是 present，但没有 returned 事件。
  const reconnect = makePolicy().policy;
  assert.deepEqual(reconnect.evaluate({ state: 'present', events: [], at: T0 }), []);
  assert.deepEqual(reconnect.evaluate({ state: 'present', events: [], at: T0 + MIN }), []);

  // 心跳不是状态机事件；未知类型即使塞进来也不会产生欢迎。
  const heartbeatOnly = makePolicy().policy;
  assert.deepEqual(heartbeatOnly.evaluate({
    state: 'present',
    events: [{ id: 'hb', type: 'presence.heartbeat', at: iso(T0), previousState: 'away', state: 'present' }],
    at: T0,
  }), []);
});

test('short idle return does not greet; true away return greets exactly once', () => {
  const { policy } = makePolicy({ cooldownMs: 0 });
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  policy.evaluate({ state: 'idle', events: [idle(T0 + 5 * MIN)], at: T0 + 5 * MIN });
  assert.deepEqual(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 6 * MIN, 'idle', 'return-idle')],
    at: T0 + 6 * MIN,
  }), []);

  policy.evaluate({ state: 'away', events: [away(T0 + 30 * MIN)], at: T0 + 30 * MIN });
  const back = returned(T0 + 40 * MIN, 'away', 'return-away');
  const intents = policy.evaluate({ state: 'present', events: [back], at: T0 + 40 * MIN });
  assert.equal(intents.length, 1);
  assert.deepEqual(Object.keys(intents[0]).sort(), ['at', 'id', 'kind', 'text']);
  assert.equal(intents[0].kind, WELCOME);
  assert.equal(intents[0].text, PRESENCE_INTERACTION_TEXT[WELCOME]);
  assert.equal(intents[0].at, iso(T0 + 40 * MIN));
  assert.equal(typeof intents[0].id, 'string');
  assert.ok(intents[0].id.length > 0);
  assert.deepEqual(JSON.parse(JSON.stringify(intents[0])), intents[0]);

  // 同一条事件重复投递：id 去重。
  assert.deepEqual(policy.evaluate({ state: 'present', events: [back], at: T0 + 41 * MIN }), []);
  // 换一个 id、内容相同：签名去重。
  assert.deepEqual(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 40 * MIN, 'away', 'return-away-copy')],
    at: T0 + 42 * MIN,
  }), []);
  assert.ok(policy.stats.duplicates >= 2);
});

test('away shorter than returnAfterMs does not greet', () => {
  const { policy } = makePolicy({ cooldownMs: 0 });
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  policy.evaluate({ state: 'away', events: [away(T0 + 30 * MIN)], at: T0 + 30 * MIN });
  assert.deepEqual(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 32 * MIN)],
    at: T0 + 32 * MIN,
  }), []);
});

test('a returned event without a known away anchor is treated as reconnect, not a welcome', () => {
  const { policy } = makePolicy();
  assert.deepEqual(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 40 * MIN, 'away', 'return-no-anchor')],
    at: T0 + 40 * MIN,
  }), []);
});

test('welcome cooldown suppresses a second return and later expires', () => {
  const { policy } = makePolicy({ cooldownMs: COOLDOWN_MS });
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });

  policy.evaluate({ state: 'away', events: [away(T0 + 10 * MIN, 'away-a')], at: T0 + 10 * MIN });
  assert.deepEqual(kinds(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 20 * MIN, 'away', 'return-a')],
    at: T0 + 20 * MIN,
  })), [WELCOME]);

  policy.evaluate({ state: 'away', events: [away(T0 + 30 * MIN, 'away-b')], at: T0 + 30 * MIN });
  assert.deepEqual(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 40 * MIN, 'away', 'return-b')],
    at: T0 + 40 * MIN,
  }), [], '距上次欢迎 20 分钟，仍在 90 分钟冷却内');

  policy.evaluate({ state: 'away', events: [away(T0 + 50 * MIN, 'away-c')], at: T0 + 50 * MIN });
  assert.deepEqual(kinds(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 120 * MIN, 'away', 'return-c')],
    at: T0 + 120 * MIN,
  })), [WELCOME], '距上次欢迎 100 分钟，冷却已过');
});

test('work threshold emits one break reminder per sustained session', () => {
  const { policy } = makePolicy();
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });

  assert.deepEqual(policy.evaluate({ state: 'present', events: [], at: T0 + 49 * MIN }), []);
  const reminder = policy.evaluate({ state: 'present', events: [], at: T0 + 50 * MIN });
  assert.equal(reminder.length, 1);
  assert.equal(reminder[0].kind, BREAK);
  assert.equal(reminder[0].text, PRESENCE_INTERACTION_TEXT[BREAK]);
  assert.equal(reminder[0].at, iso(T0 + 50 * MIN));

  assert.deepEqual(policy.evaluate({ state: 'present', events: [], at: T0 + 51 * MIN }), []);
  assert.equal(policy.stats.emitted, 1);
});

test('idle pauses active accumulation; away resets it', () => {
  const idlePolicy = makePolicy({ cooldownMs: 0 }).policy;
  idlePolicy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  idlePolicy.evaluate({ state: 'idle', events: [idle(T0 + 10 * MIN)], at: T0 + 10 * MIN });
  assert.deepEqual(idlePolicy.evaluate({ state: 'idle', events: [], at: T0 + 60 * MIN }), []);
  idlePolicy.evaluate({
    state: 'present',
    events: [returned(T0 + 61 * MIN, 'idle', 'idle-return')],
    at: T0 + 61 * MIN,
  });
  assert.deepEqual(idlePolicy.evaluate({ state: 'present', events: [], at: T0 + 100 * MIN }), []);
  assert.deepEqual(kinds(idlePolicy.evaluate({
    state: 'present',
    events: [],
    at: T0 + 101 * MIN,
  })), [BREAK]);

  const awayPolicy = makePolicy({ cooldownMs: 0 }).policy;
  awayPolicy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  awayPolicy.evaluate({ state: 'present', events: [], at: T0 + 30 * MIN });
  awayPolicy.evaluate({ state: 'away', events: [away(T0 + 31 * MIN)], at: T0 + 31 * MIN });
  awayPolicy.evaluate({ state: 'present', events: [returned(T0 + 32 * MIN)], at: T0 + 32 * MIN });
  assert.deepEqual(awayPolicy.evaluate({ state: 'present', events: [], at: T0 + 81 * MIN }), []);
  assert.deepEqual(kinds(awayPolicy.evaluate({
    state: 'present',
    events: [],
    at: T0 + 82 * MIN,
  })), [BREAK], '离开后重新从 0 开始累计，50 分钟后才提醒');
});

test('welcome and break cooldowns are independent in both directions', () => {
  const welcomeThenBreak = makePolicy().policy;
  welcomeThenBreak.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  welcomeThenBreak.evaluate({ state: 'away', events: [away(T0 + MIN)], at: T0 + MIN });
  assert.deepEqual(kinds(welcomeThenBreak.evaluate({
    state: 'present',
    events: [returned(T0 + 10 * MIN)],
    at: T0 + 10 * MIN,
  })), [WELCOME]);
  assert.deepEqual(kinds(welcomeThenBreak.evaluate({
    state: 'present',
    events: [],
    at: T0 + 60 * MIN,
  })), [BREAK], '欢迎的冷却不能压掉 50 分钟后的休息提醒');

  const breakThenWelcome = makePolicy().policy;
  breakThenWelcome.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  assert.deepEqual(kinds(breakThenWelcome.evaluate({
    state: 'present',
    events: [],
    at: T0 + 50 * MIN,
  })), [BREAK]);
  breakThenWelcome.evaluate({ state: 'away', events: [away(T0 + 51 * MIN)], at: T0 + 51 * MIN });
  assert.deepEqual(kinds(breakThenWelcome.evaluate({
    state: 'present',
    events: [returned(T0 + 60 * MIN)],
    at: T0 + 60 * MIN,
  })), [WELCOME], '提醒的冷却不能压掉真实离开后的欢迎');
});

test('at most one intent per evaluate; welcome wins over a due reminder', () => {
  const { policy } = makePolicy({ workAfterMs: 0, cooldownMs: 0 });
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  policy.evaluate({ state: 'away', events: [away(T0 + MIN)], at: T0 + MIN });
  const intents = policy.evaluate({
    state: 'present',
    events: [returned(T0 + 10 * MIN)],
    at: T0 + 10 * MIN,
  });
  assert.equal(intents.length, 1);
  assert.equal(intents[0].kind, WELCOME);
});

test('a late-arriving away/returned batch still measures the real away duration', () => {
  const { policy } = makePolicy();
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  policy.evaluate({ state: 'present', events: [], at: T0 + 35 * MIN });
  const intents = policy.evaluate({
    state: 'present',
    events: [
      away(T0 + 30 * MIN, 'late-away'),
      returned(T0 + 40 * MIN, 'away', 'late-return'),
    ],
    at: T0 + 40 * MIN,
  });
  assert.deepEqual(kinds(intents), [WELCOME]);
  assert.ok(policy.stats.historicalEvents >= 1);
});

// ── 开关、重置、时间与内容盲 ──────────────────────────────────

test('enabled=false is a hard no-op; re-enabling starts clean', () => {
  const { policy } = makePolicy({ enabled: false });
  const inputs = [
    { state: 'present', events: [entered(T0)], at: T0 },
    { state: 'away', events: [away(T0 + 30 * MIN)], at: T0 + 30 * MIN },
    { state: 'present', events: [returned(T0 + 40 * MIN)], at: T0 + 40 * MIN },
    { state: 'present', events: [], at: T0 + 100 * MIN },
  ];
  for (const input of inputs) assert.deepEqual(policy.evaluate(input), []);
  assert.equal(policy.enabled, false);
  assert.equal(policy.stats.emitted, 0);
  assert.equal(policy.stats.state, 'unknown');
  assert.equal(policy.stats.trackedEvents, 0);

  policy.setEnabled(true);
  assert.equal(policy.enabled, true);
  // 关闭期间没有累计，重新启用后不会立刻补发提醒。
  assert.deepEqual(policy.evaluate({ state: 'present', events: [], at: T0 + 101 * MIN }), []);
});

test('setEnabled(false) resets session and cooldowns', () => {
  const { policy } = makePolicy();
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  assert.deepEqual(kinds(policy.evaluate({
    state: 'present',
    events: [],
    at: T0 + 50 * MIN,
  })), [BREAK]);
  policy.setEnabled(false);
  assert.equal(policy.stats.emitted, 0);
  assert.equal(policy.stats.state, 'unknown');
  assert.equal(policy.stats.trackedEvents, 0);
});

test('reset/clear wipes dedupe, cooldowns, session and counters but keeps config', () => {
  const { policy } = makePolicy({ cooldownMs: 0, workAfterMs: 10 * MIN });
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  policy.evaluate({ state: 'away', events: [away(T0 + MIN)], at: T0 + MIN });
  const back = returned(T0 + 10 * MIN, 'away', 'return-reset');
  assert.deepEqual(kinds(policy.evaluate({
    state: 'present',
    events: [back],
    at: T0 + 10 * MIN,
  })), [WELCOME]);

  assert.equal(policy.reset(), policy);
  assert.equal(policy.stats.state, 'unknown');
  assert.equal(policy.stats.emitted, 0);
  assert.equal(policy.stats.trackedEvents, 0);
  assert.equal(policy.stats.activeMs, 0);
  assert.equal(policy.options.workAfterMs, 10 * MIN);

  // 去重表已清空：同一 id 的事件可以再次处理。
  policy.evaluate({ state: 'present', events: [entered(T0 + 20 * MIN)], at: T0 + 20 * MIN });
  policy.evaluate({ state: 'away', events: [away(T0 + 21 * MIN, 'away-reset')], at: T0 + 21 * MIN });
  assert.deepEqual(kinds(policy.evaluate({
    state: 'present',
    events: [returned(T0 + 30 * MIN, 'away', 'return-reset')],
    at: T0 + 30 * MIN,
  })), [WELCOME]);
  assert.equal(policy.clear(), policy);
});

test('invalid explicit timestamps are rejected; missing at uses the injected clock', () => {
  const { policy, setClock } = makePolicy({ nowValue: T0 });
  for (const bad of ['not-a-time', Number.NaN, {}, [], true]) {
    assert.deepEqual(policy.evaluate({ state: 'present', events: [], at: bad }), []);
  }
  assert.equal(policy.stats.rejected, 5);

  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  setClock(T0 + 50 * MIN);
  assert.deepEqual(kinds(policy.evaluate({ state: 'present', events: [] })), [BREAK]);

  // 时钟倒流被钳住，不倒退会话，也不重复提醒。
  assert.deepEqual(policy.evaluate({ state: 'present', events: [], at: T0 + 10 * MIN }), []);
  assert.ok(policy.stats.clockSkewCount >= 1);
});

test('future events are ignored now and can be processed when time catches up', () => {
  const { policy } = makePolicy();
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  const futureReturn = returned(T0 + 10 * MIN, 'away', 'future-return');
  assert.deepEqual(policy.evaluate({ state: 'present', events: [futureReturn], at: T0 + MIN }), []);
  assert.equal(policy.stats.futureEvents, 1);
  assert.equal(policy.stats.duplicates, 0);

  // 没有离开锚点，所以时间追上后也只按重连处理，不欢迎。
  assert.deepEqual(policy.evaluate({
    state: 'present',
    events: [futureReturn],
    at: T0 + 10 * MIN,
  }), []);
  assert.equal(policy.stats.futureEvents, 1);
});

test('event payload noise never enters intents or policy views', () => {
  const { policy } = makePolicy({ cooldownMs: 0 });
  const markers = [
    'PRIVATE-BODY',
    'PRIVATE-TITLE',
    'https://private.example.invalid/x',
    'PRIVATE-FILE.txt',
    'PRIVATE-CLIPBOARD',
    'PRIVATE-USER-ID',
  ];
  policy.evaluate({ state: 'present', events: [entered(T0)], at: T0 });
  policy.evaluate({
    state: 'away',
    events: [{
      ...away(T0 + 30 * MIN),
      text: markers[0],
      windowTitle: markers[1],
      url: markers[2],
      files: [markers[3]],
      clipboard: markers[4],
      userId: markers[5],
    }],
    at: T0 + 30 * MIN,
  });
  const intents = policy.evaluate({
    state: 'present',
    events: [{
      ...returned(T0 + 40 * MIN),
      text: markers[0],
      title: markers[1],
      clipboard: markers[4],
    }],
    at: T0 + 40 * MIN,
  });
  assert.deepEqual(kinds(intents), [WELCOME]);
  assert.deepEqual(Object.keys(intents[0]).sort(), ['at', 'id', 'kind', 'text']);

  const blob = JSON.stringify({ intents, stats: policy.stats, options: policy.options });
  for (const marker of markers) assert.equal(blob.includes(marker), false, '不得含 ' + marker);
});

test('fallback text is short, deterministic and stays inside the sensing boundary', () => {
  assert.equal(Object.isFrozen(PRESENCE_INTERACTION_TEXT), true);
  assert.deepEqual(Object.keys(PRESENCE_INTERACTION_TEXT).sort(), [BREAK, WELCOME].sort());
  const forbidden = [
    '屏幕', '窗口', '应用', '程序', '文件', '网址', '网页', '剪贴板', '键盘', '鼠标', '截图',
    '监控', '盯着', '看着你', '一直', '好久', '很久', '分钟', '小时', '秒', '天',
    '等你', '对不起', '抱歉', '医生', '治疗', '药', '病', '健康', '眼睛', '颈椎', '腰',
    '身体', '熬夜', '休息不足', '必须', '应该', '不准', '不许',
  ];
  for (const [kind, text] of Object.entries(PRESENCE_INTERACTION_TEXT)) {
    assert.equal(typeof text, 'string');
    assert.ok(text.length >= 4 && text.length <= 40, kind + ' 文案长度应短');
    assert.equal(/\d/.test(text), false, kind + ' 文案不得出现数字');
    assert.equal(/[\r\n]/.test(text), false, kind + ' 文案不得换行');
    for (const word of forbidden) {
      assert.equal(text.includes(word), false, kind + ' 文案不得含「' + word + '」');
    }
  }
});

test('constructor defaults and invalid-option fallbacks are stable', () => {
  const policy = new PresenceInteractionPolicy();
  assert.deepEqual(policy.options, {
    returnAfterMs: DEFAULT_RETURN_AFTER_MS,
    workAfterMs: DEFAULT_WORK_AFTER_MS,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    enabled: true,
    maxSeen: 256,
  });
  assert.deepEqual(DEFAULT_PRESENCE_INTERACTION_OPTIONS, {
    returnAfterMs: DEFAULT_RETURN_AFTER_MS,
    workAfterMs: DEFAULT_WORK_AFTER_MS,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    enabled: true,
  });
  assert.equal(RETURN_MS, DEFAULT_RETURN_AFTER_MS);
  assert.equal(WORK_MS, DEFAULT_WORK_AFTER_MS);
  assert.equal(COOLDOWN_MS, DEFAULT_COOLDOWN_MS);

  const fallback = new PresenceInteractionPolicy({
    returnAfterMs: -1,
    workAfterMs: 'nope',
    cooldownMs: Number.NaN,
    enabled: 0,
  });
  assert.equal(fallback.options.returnAfterMs, DEFAULT_RETURN_AFTER_MS);
  assert.equal(fallback.options.workAfterMs, DEFAULT_WORK_AFTER_MS);
  assert.equal(fallback.options.cooldownMs, DEFAULT_COOLDOWN_MS);
  assert.equal(fallback.options.enabled, true, '只有显式 false 才关闭');

  const nullOptions = new PresenceInteractionPolicy({
    returnAfterMs: null,
    workAfterMs: '',
    cooldownMs: undefined,
  });
  assert.equal(nullOptions.options.returnAfterMs, DEFAULT_RETURN_AFTER_MS);
  assert.equal(nullOptions.options.workAfterMs, DEFAULT_WORK_AFTER_MS);
  assert.equal(nullOptions.options.cooldownMs, DEFAULT_COOLDOWN_MS);

  assert.ok(createPresenceInteractionPolicy() instanceof PresenceInteractionPolicy);
});

test('module source stays local, content-blind and timer-free', () => {
  const source = fs.readFileSync(new URL('../src/presence-interaction.js', import.meta.url), 'utf8');
  const forbidden = [
    /\bfetch\s*\(/,
    /\brequire\s*\(/,
    /from\s+['"]node:/,
    /\bsetTimeout\s*\(/,
    /\bsetInterval\s*\(/,
    /\bXMLHttpRequest\b/,
    /\blocalStorage\b/,
    /\bprocess\.env\b/,
    /\bwriteFile/,
    /\breadFile/,
  ];
  for (const pattern of forbidden) {
    assert.equal(pattern.test(source), false, 'presence-interaction.js 不得匹配 ' + pattern);
  }
  assert.match(source, /export class PresenceInteractionPolicy/);
  assert.match(source, /export function createPresenceInteractionPolicy/);
});

test('works with real PresenceMonitor event and state shapes', () => {
  const monitor = new PresenceMonitor({ idleMs: MIN, awayMs: 10 * MIN, clock: () => T0 });
  const policy = new PresenceInteractionPolicy({
    now: () => T0,
    returnAfterMs: 5 * MIN,
    workAfterMs: 50 * MIN,
    cooldownMs: 0,
  });

  monitor.observeActivity(T0);
  assert.deepEqual(policy.evaluate({
    state: monitor.state,
    events: monitor.consumeEvents(),
    at: T0,
  }), []);

  monitor.tick(T0 + 10 * MIN);
  assert.equal(monitor.state, 'away');
  assert.deepEqual(policy.evaluate({
    state: monitor.state,
    events: monitor.consumeEvents(),
    at: T0 + 10 * MIN,
  }), []);

  monitor.observeActivity(T0 + 20 * MIN);
  const backEvents = monitor.consumeEvents();
  assert.deepEqual(kinds(policy.evaluate({
    state: monitor.state,
    events: backEvents,
    at: T0 + 20 * MIN,
  })), [WELCOME]);

  // 同一批真实事件重放不会重复欢迎。
  assert.deepEqual(policy.evaluate({
    state: monitor.state,
    events: backEvents,
    at: T0 + 20 * MIN + 1,
  }), []);

  // 真实状态机继续推进到工作阈值。
  assert.deepEqual(kinds(policy.evaluate({
    state: monitor.state,
    events: [],
    at: T0 + 70 * MIN,
  })), [BREAK]);
});

// ── Windows 传感器（仅 Windows）────────────────────────────────

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(TEST_DIR, '../../../scripts/flandre-presence-host.ps1');
const POWERSHELL = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const HAS_POWERSHELL = process.platform === 'win32'
  && fs.existsSync(POWERSHELL)
  && fs.existsSync(SCRIPT_PATH);

function runPowerShell(args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({
        code: -1,
        stdout,
        stderr: stderr + String(error && error.message ? error.message : error),
        timedOut: false,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function startStub(respond) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, body });
        const result = respond(requests.length, req, body);
        const payload = JSON.stringify(result.body === undefined ? { ok: true } : result.body);
        res.writeHead(result.status || 200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(payload);
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function allowlistedSensorBody(body) {
  assert.equal(typeof body, 'object');
  const keys = Object.keys(body).sort();
  if (body.kind === 'heartbeat') {
    assert.deepEqual(keys, ['alive', 'kind']);
    assert.equal(body.alive, true);
    return;
  }
  assert.equal(body.kind, 'activity');
  assert.deepEqual(keys, ['active', 'kind']);
  assert.equal(typeof body.active, 'boolean');
}

test('windows sensor: PowerShell parser accepts the script', { skip: !HAS_POWERSHELL }, async () => {
  const escaped = SCRIPT_PATH.replace(/'/g, "''");
  const command = [
    '$tokens = $null; $errors = $null;',
    `[System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors) | Out-Null;`,
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output ($_.Message + " @ " + $_.Extent.StartLineNumber) }; exit 1 };',
    'Write-Output "parse-ok"; exit 0;',
  ].join(' ');
  const result = await runPowerShell(['-Command', command]);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /parse-ok/);
});

test('windows sensor: -Once posts only allowlisted content-blind fields', { skip: !HAS_POWERSHELL }, async () => {
  const stub = await startStub(() => ({ status: 200, body: { ok: true } }));
  try {
    const result = await runPowerShell([
      '-ExecutionPolicy', 'Bypass',
      '-File', SCRIPT_PATH,
      '-Endpoint', `http://127.0.0.1:${stub.port}/api/presence`,
      '-Once',
    ]);
    assert.equal(result.timedOut, false);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /ready=true/);
    assert.match(result.stdout, /offline=false/);
    assert.ok(stub.requests.length >= 2, '至少应有心跳和活动两个请求');
    for (const request of stub.requests) {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/api/presence');
      allowlistedSensorBody(JSON.parse(request.body));
    }
    assert.ok(stub.requests.some((request) => JSON.parse(request.body).kind === 'heartbeat'));
    assert.ok(stub.requests.some((request) => JSON.parse(request.body).kind === 'activity'));
  } finally {
    await stub.close();
  }
});

test('windows sensor: retries a transient 500 and still exits 0', { skip: !HAS_POWERSHELL }, async () => {
  const stub = await startStub((count) => (count === 1
    ? { status: 500, body: { ok: false } }
    : { status: 200, body: { ok: true } }));
  try {
    const result = await runPowerShell([
      '-ExecutionPolicy', 'Bypass',
      '-File', SCRIPT_PATH,
      '-Endpoint', `http://127.0.0.1:${stub.port}/api/presence`,
      '-Once',
    ]);
    assert.equal(result.timedOut, false);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.ok(stub.requests.length >= 3, '第一次 500 后应重试，再发活动请求');
    for (const request of stub.requests) allowlistedSensorBody(JSON.parse(request.body));
  } finally {
    await stub.close();
  }
});

test('windows sensor: unreachable endpoint exits 1 with safe booleans', { skip: !HAS_POWERSHELL }, async () => {
  const stub = await startStub(() => ({ status: 200, body: { ok: true } }));
  const port = stub.port;
  await stub.close();
  const result = await runPowerShell([
    '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT_PATH,
    '-Endpoint', `http://127.0.0.1:${port}/api/presence`,
    '-Once',
  ]);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /ready=false/);
  assert.match(result.stdout, /offline=true/);
  assert.equal(/PRIVATE|payload|body=/i.test(result.stdout + result.stderr), false);
});

test('windows sensor: non-literal or non-loopback endpoint is rejected before any request', { skip: !HAS_POWERSHELL }, async () => {
  const result = await runPowerShell([
    '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT_PATH,
    '-Endpoint', 'http://example.com/api/presence',
    '-Once',
  ]);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /ready=false/);
  assert.match(result.stdout, /offline=true/);
  assert.match(result.stderr, /invalid-endpoint-host/);

  // localhost 名字可能被 hosts/DNS 改到非 loopback，传感器只认 IP 字面量。
  const localhost = await runPowerShell([
    '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT_PATH,
    '-Endpoint', 'http://localhost/api/presence',
    '-Once',
  ]);
  assert.equal(localhost.timedOut, false);
  assert.equal(localhost.code, 2, localhost.stdout + localhost.stderr);
  assert.match(localhost.stderr, /invalid-endpoint-host/);
});
