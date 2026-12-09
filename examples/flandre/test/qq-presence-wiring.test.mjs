// QQ 在场主动消息接线（S1/T5 · docs/flandre-execution-plan.md §4.3/§4.7，C-P2/C-P3/C-P4）离线验收。
//
// 覆盖：
//   a. 默认关闭：不构造 presence、不建状态文件、不发消息、不写 presence journal
//   b. 配置 fail-closed：未知字段 / 类型错误 / owner 绑定不上都在启动前明确失败
//   c. owner 绑定：单 owner 自动绑定；多 owner 必须显式 ownerId；白名单外直接报错
//   d. 开启后：intent 只经 human.say → bot.send（真实回执）发出，journal 分离 intent/delivery
//   e. sent 与 accepted 严格分离；accepted 只占额度，不算确认送达
//   f. failed / unknown 不自动重试
//   g. 用户消息作废过时 intent；旧 intent 不会再补发
//   h. 重启后冷却 / 日上限 / 已结算台账仍生效（data/presence-qq-state.json）
//   i. 写前日志：store 写不进盘就不发送；重启后不盲发
//   j. 状态文件损坏 → 不启动发送（fail-closed），不猜在场状态
//   k. 内容盲：状态文件与 presence journal 都不含正文/昵称/群信息
//   l. 群聊 / 非绑定会话不触发；发送锁让回复与主动消息串行
//
// 全部离线：不连 OneBot、不调模型、不读生产 data/、不需要密钥；只用合成对象和临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { PresenceRuntime } from '../../../packages/companion/src/presence-runtime.js';
import {
  PRESENCE_QQ_DEFAULTS,
  PRESENCE_QQ_STATE_FILE,
  PRESENCE_QQ_TICK_MS,
  readPresenceQQConfig,
  resolvePresenceOwner,
  createQQPresenceHost,
  isPresenceOwnerMessage,
  createSendLock,
  createTurnJournal,
  handleBatch,
} from '../qq.js';

const OWNER = 'owner-1';
const OTHER = 'owner-2';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-presence-qq-'));
}

function createBot({ receipt = { ok: true, data: { data: { message_id: 100 } } }, behavior = null } = {}) {
  const sends = [];
  return {
    sends,
    async setTyping() {},
    async send(key, text) {
      sends.push({ key, text });
      if (typeof behavior === 'function') return behavior({ key, text, index: sends.length });
      return receipt;
    },
  };
}

/** 固定时钟：本地时间 2026-11-17 10:00（避开默认安静时段 23–7）。 */
const T0 = new Date(2026, 10, 17, 10, 0, 0).getTime();

/** 永远产出一条 intent 的策略：只用于驱动 adapter，不代表生产文案。 */
function fixedPolicy({ kind = 'break-reminder', text = '休息一下', cooldownMs = 0 } = {}) {
  let seq = 0;
  let active = true;
  return {
    options: { cooldownMs },
    stop() { active = false; },
    evaluate({ at }) {
      if (!active) return [];
      seq += 1;
      return [{ id: `intent-${seq}`, kind, text, at }];
    },
  };
}

/** 不产出任何 intent 的策略：用于单独验证「重启后不盲发」。 */
function silentPolicy() {
  return { options: { cooldownMs: 0 }, evaluate: () => [] };
}

/**
 * 组装一个 enabled 的 presence 宿主：真实 Humanizer（关闭拟人停顿）+ 假 OneBot，
 * 策略/时钟可注入。sendText 记录调用并走 human.say → bot.send（与 main 同一形状）。
 */
function createWiredHost({
  dir,
  presenceQQ = { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 2 },
  ownerIds = [OWNER],
  clock = () => T0,
  journal = createTurnJournal({}),
  bot = createBot(),
  policy = fixedPolicy(),
  store = null,
  runtimeOptions = null,
  human = new Humanizer({ enabled: false }),
} = {}) {
  const sendCalls = [];
  const host = createQQPresenceHost({
    presenceQQ,
    ownerIds,
    dataDir: dir,
    journal,
    now: clock,
    ...(store ? { store } : {}),
    ...(runtimeOptions ? { runtime: new PresenceRuntime({ ...runtimeOptions, clock }) } : {}),
    ...(policy ? { policy } : {}),
    sendText: async (text, meta) => {
      sendCalls.push({ text, meta });
      return human.say(text, {
        setTyping: (on) => bot.setTyping(meta.key, on),
        send: (part) => bot.send(meta.key, part),
      });
    },
  });
  return { host, bot, journal, sendCalls, human };
}

// ── a. 默认关闭 ─────────────────────────────────────────────────────

test('presenceQQ defaults to disabled and the example config ships it off', () => {
  assert.deepEqual(readPresenceQQConfig(undefined), {
    enabled: false,
    minGapMs: 15 * 60 * 1000,
    quietHours: [23, 7],
    maxPerDay: 2,
    ownerId: '',
  });
  assert.equal(PRESENCE_QQ_DEFAULTS.enabled, false);
  const example = JSON.parse(fs.readFileSync(new URL('../qq.config.example.json', import.meta.url), 'utf8'));
  assert.equal(example.presenceQQ.enabled, false);
  assert.equal(example.presenceQQ.minGapMs, 900000);
  assert.deepEqual(example.presenceQQ.quietHours, [23, 7]);
  assert.equal(example.presenceQQ.maxPerDay, 2);
  assert.deepEqual(readPresenceQQConfig(example.presenceQQ), {
    enabled: false, minGapMs: 900000, quietHours: [23, 7], maxPerDay: 2, ownerId: '',
  });
  assert.equal(example.maxInputChars, 12000, '本轮不提高 maxInputChars，避免改变输入成本');
});

test('disabled presence constructs nothing, writes no state file and never sends', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const { host, bot } = createWiredHost({ dir, presenceQQ: { enabled: false }, journal });
  try {
    assert.equal(host.enabled, false);
    assert.equal(host.reason, 'disabled');
    assert.equal(host.store, null);
    assert.equal(host.session, null);
    assert.equal(host.adapter, null);
    assert.equal(isPresenceOwnerMessage(host, { key: `private:${OWNER}`, userId: OWNER }), false);
    assert.deepEqual(await host.tick(T0), {
      ok: false, reason: 'disabled', state: 'unknown', intents: [], delivery: null, pending: 0,
    });
    assert.deepEqual(host.noteUserMessage({ at: T0 }), { observed: false, reason: 'disabled' });
    assert.deepEqual(host.close(), { ok: true, persisted: false });
    assert.equal(bot.sends.length, 0);
    assert.equal(journal.events.length, 0);
    assert.deepEqual(fs.readdirSync(dir), [], '默认关闭时不创建状态文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── b. 配置 fail-closed ─────────────────────────────────────────────

test('invalid presenceQQ config fails closed before startup', () => {
  const cases = [
    [{ enabled: 'true' }, /enabled 必须是布尔值/],
    [{ enabled: true, minGapMs: '900000' }, /minGapMs 必须是毫秒数字/],
    [{ enabled: true, minGapMs: -1 }, /minGapMs 必须是 0/],
    [{ enabled: true, minGapMs: 8 * 24 * 60 * 60 * 1000 }, /minGapMs 必须是 0/],
    [{ enabled: true, maxPerDay: 1.5 }, /maxPerDay 必须是整数/],
    [{ enabled: true, maxPerDay: -1 }, /maxPerDay 必须是 0–1000/],
    [{ enabled: true, quietHours: [23] }, /quietHours 必须是/],
    [{ enabled: true, quietHours: [25, 7] }, /小时必须是 0–24/],
    [{ enabled: true, ownerId: '   ' }, /ownerId 不能是空白/],
    [{ enable: true }, /未知字段/],
    ['yes', /presenceQQ 必须是对象/],
  ];
  for (const [value, pattern] of cases) {
    assert.throws(() => readPresenceQQConfig(value), pattern, JSON.stringify(value));
  }
});

// ── c. owner 绑定 ───────────────────────────────────────────────────

test('presence binds exactly one owner private conversation', () => {
  assert.deepEqual(resolvePresenceOwner({ ownerIds: [OWNER], presenceQQ: { ownerId: '' } }), {
    ownerId: OWNER, key: `private:${OWNER}`, reason: '',
  });
  assert.deepEqual(resolvePresenceOwner({ ownerIds: [OWNER, OTHER], presenceQQ: { ownerId: OTHER } }), {
    ownerId: OTHER, key: `private:${OTHER}`, reason: '',
  });
  assert.deepEqual(resolvePresenceOwner({ ownerIds: [OWNER, OTHER], presenceQQ: {} }), {
    ownerId: '', key: '', reason: 'multiple-owners',
  });
  assert.deepEqual(resolvePresenceOwner({ ownerIds: [], presenceQQ: {} }), {
    ownerId: '', key: '', reason: 'no-owner',
  });
  assert.throws(
    () => resolvePresenceOwner({ ownerIds: [OWNER], presenceQQ: { ownerId: OTHER } }),
    /不在 ownerIds 私聊白名单里/,
  );
});

test('ambiguous owner binding disables presence without creating state or sending', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const { host, bot } = createWiredHost({
    dir, ownerIds: [OWNER, OTHER], presenceQQ: { enabled: true }, journal,
  });
  try {
    assert.equal(host.enabled, false);
    assert.equal(host.reason, 'multiple-owners');
    assert.equal((await host.tick(T0)).reason, 'multiple-owners');
    assert.equal(bot.sends.length, 0);
    assert.equal(journal.events.length, 0);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── d/e. 真实回执 + sent/accepted 分离 ─────────────────────────────

test('enabled presence delivers one intent through human.say + bot.send with a real receipt', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const { host, bot, sendCalls } = createWiredHost({ dir, journal });
  try {
    const first = host.noteUserMessage({ at: T0 });
    assert.equal(first.observed, true);
    assert.equal(first.state, 'present');
    // 用户消息同一时刻产生的 intent 被作废，不会和回复抢发。
    assert.equal(first.intentsAccepted, 0);

    const result = await host.tick(T0 + 1);
    assert.equal(result.delivery.status, 'sent');
    assert.equal(result.delivery.sent, 1);
    assert.equal(result.delivery.accepted, 0);
    assert.equal(result.delivery.confirmed, true);
    assert.equal(bot.sends.length, 1);
    assert.equal(bot.sends[0].key, `private:${OWNER}`);
    assert.equal(bot.sends[0].text, '休息一下');
    assert.equal(sendCalls.length, 1, '主动消息必须走注入的 sendText（main 里是 human.say）');
    assert.equal(sendCalls[0].meta.source, 'presence');
    assert.equal(sendCalls[0].meta.key, `private:${OWNER}`);

    const intentEvent = journal.events.find((event) => event.type === 'presence-intent');
    const deliveryEvent = journal.events.find((event) => event.type === 'presence-delivery');
    assert.equal(intentEvent.kind, 'break-reminder');
    assert.equal(deliveryEvent.status, 'sent');
    assert.equal(deliveryEvent.confirmed, true);
    assert.equal(deliveryEvent.quota, true);
    assert.equal(deliveryEvent.key, `private:${OWNER}`);
    assert.equal(Number.isFinite(deliveryEvent.atMs), true);

    const stateFile = path.join(dir, PRESENCE_QQ_STATE_FILE);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(Object.keys(saved).sort(), [
      'activeMs', 'cooldowns', 'deliveredIds', 'kind', 'sessionStartedAt', 'state', 'updatedAt', 'version',
    ]);
    assert.equal(saved.state, 'present');
    assert.ok(saved.deliveredIds.some((entry) => entry.endsWith('|sent|intent-2')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('accepted is kept separate from sent and still consumes the daily quota', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const { host, bot } = createWiredHost({
    dir,
    journal,
    bot: createBot({ receipt: { ok: true } }), // 平台受理但没有可核对消息 id
    presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 1 },
  });
  try {
    host.noteUserMessage({ at: T0 });
    const result = await host.tick(T0 + 1);
    assert.equal(result.delivery.status, 'accepted');
    assert.equal(result.delivery.sent, 0);
    assert.equal(result.delivery.accepted, 1);
    assert.equal(result.delivery.confirmed, false);
    const deliveryEvent = journal.events.find((event) => event.type === 'presence-delivery');
    assert.equal(deliveryEvent.status, 'accepted');
    assert.equal(deliveryEvent.confirmed, false);
    assert.equal(deliveryEvent.quota, true);

    // accepted 已占满今日额度：下一条 intent 不再发送。
    const second = await host.tick(T0 + 2);
    assert.equal(second.delivery.status, 'daily-cap');
    assert.equal(bot.sends.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── f. failed / unknown 不重试 ──────────────────────────────────────

test('failed and unknown deliveries are settled once and never retried automatically', async () => {
  for (const [label, behavior, expected] of [
    ['failed', () => ({ ok: false, error: 'platform-rejected' }), 'failed'],
    ['unknown', () => { throw new Error('socket-closed'); }, 'unknown'],
  ]) {
    const dir = tempDir();
    const journal = createTurnJournal({});
    const policy = fixedPolicy();
    const { host, bot } = createWiredHost({ dir, journal, policy, bot: createBot({ behavior }) });
    try {
      host.noteUserMessage({ at: T0 });
      const first = await host.tick(T0 + 1);
      assert.equal(first.delivery.status, expected, label);
      assert.equal(first.delivery.confirmed, false, label);
      // 关掉策略：后续 tick 不再产生新 intent，用来验证「同一条不会重试」。
      policy.stop();
      const again = await host.tick(T0 + 2);
      assert.equal(again.delivery.status, 'idle', `${label} 不自动重试`);
      assert.equal(bot.sends.length, 1, `${label} 只尝试一次`);
      assert.equal(journal.events.filter((event) => event.type === 'presence-delivery').length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ── g. 用户消息作废过时 intent ──────────────────────────────────────

test('a user message invalidates queued intents and rejects older ones', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const { host, bot } = createWiredHost({ dir, journal });
  try {
    assert.deepEqual(host.adapter.onIntent({
      id: 'stale-intent', kind: 'welcome-back', text: '你回来啦', at: T0,
    }), { accepted: true, pending: 1 });
    const invalidated = host.noteUserMessage({ at: T0 + 10 });
    assert.equal(invalidated.invalidated, 1);
    assert.equal(host.adapter.pendingCount, 0);
    assert.equal(journal.events.filter((event) => event.type === 'presence-intent-invalidated').length, 1);

    assert.deepEqual(host.adapter.onIntent({
      id: 'older-intent', kind: 'welcome-back', text: '过时的欢迎', at: T0,
    }), { accepted: false, reason: 'stale-after-user-message', pending: 0 });
    assert.equal(bot.sends.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── h. 重启冷却 / 日上限 / 台账 ─────────────────────────────────────

test('cooldown, daily cap and ledger survive a restart through the QQ-only state file', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const clock1 = () => T0;
  const first = createWiredHost({
    dir, journal, clock: clock1,
    presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 1 },
  });
  try {
    first.host.noteUserMessage({ at: T0 - 1000 });
    const delivered = await first.host.tick(T0);
    assert.equal(delivered.delivery.status, 'sent');
    assert.equal(first.bot.sends.length, 1);
    first.host.close();
  } finally {
    // 不删目录：模拟同一 dataDir 重启。
  }

  const journal2 = createTurnJournal({});
  const second = createWiredHost({
    dir, journal: journal2, clock: () => T0 + 60_000,
    presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 1 },
  });
  try {
    assert.equal(second.host.session.restored, true, '重启后必须读回冷却/台账');
    assert.equal(second.host.session.cooldowns.proactive, T0);
    assert.equal(second.host.session.deliveredOn(T0 + 60_000), 1);
    const capped = await second.host.tick(T0 + 60_000);
    assert.equal(capped.delivery.status, 'daily-cap');
    assert.equal(second.bot.sends.length, 0);
    const restoreEvent = journal2.events.find((event) => event.type === 'presence-restore');
    assert.equal(restoreEvent.restored, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('minimum gap also survives a restart', async () => {
  const dir = tempDir();
  const first = createWiredHost({
    dir, clock: () => T0,
    presenceQQ: { enabled: true, minGapMs: 30 * 60 * 1000, quietHours: null, maxPerDay: 5 },
  });
  first.host.noteUserMessage({ at: T0 - 1000 });
  assert.equal((await first.host.tick(T0)).delivery.status, 'sent');
  first.host.close();

  const second = createWiredHost({
    dir, clock: () => T0 + 60_000,
    presenceQQ: { enabled: true, minGapMs: 30 * 60 * 1000, quietHours: null, maxPerDay: 5 },
  });
  try {
    assert.equal(second.host.session.cooldowns.proactive, T0);
    const gapped = await second.host.tick(T0 + 60_000);
    assert.equal(gapped.delivery.status, 'min-gap');
    assert.equal(second.bot.sends.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── i. 写前日志 / 防盲重发 ─────────────────────────────────────────

test('a failed write-ahead log blocks the send (fail-closed, no platform call)', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const failingStore = {
    load: () => ({ ok: true, state: null, diagnostics: [{ code: 'absent' }] }),
    save: () => ({ ok: false, persisted: false, error: 'disk-full' }),
    clear: () => ({ ok: true }),
  };
  const { host, bot } = createWiredHost({ dir, journal, store: failingStore });
  try {
    host.noteUserMessage({ at: T0 });
    const result = await host.tick(T0 + 1);
    assert.equal(result.delivery.status, 'persist-failed');
    assert.equal(result.delivery.sent, 0);
    assert.equal(bot.sends.length, 0, '写不进盘就不发');
    const failed = journal.events.find((event) => event.type === 'presence-persist-failed');
    assert.equal(failed.stage, 'before-send');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a settled delivery is never blindly resent after restart', async () => {
  const dir = tempDir();
  const first = createWiredHost({
    dir, bot: createBot({ behavior: () => { throw new Error('socket-closed'); } }),
  });
  first.host.noteUserMessage({ at: T0 });
  const result = await first.host.tick(T0 + 1);
  assert.equal(result.delivery.status, 'unknown');
  first.host.close();

  const second = createWiredHost({ dir, clock: () => T0 + 60_000, policy: silentPolicy() });
  try {
    assert.equal(second.host.session.hasSettled('intent-2'), true);
    assert.deepEqual(second.host.adapter.onIntent({
      id: 'intent-2', kind: 'break-reminder', text: '重复的', at: T0 + 60_000,
    }), { accepted: false, reason: 'duplicate', pending: 0 });
    const ticked = await second.host.tick(T0 + 60_000);
    assert.equal(ticked.delivery.status, 'idle');
    assert.equal(second.bot.sends.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an attempting entry left on disk prevents a resend after a crash', async () => {
  const dir = tempDir();
  const { PresenceStateStore } = await import('../../../packages/companion/src/presence/persistence.js');
  const real = new PresenceStateStore({ file: path.join(dir, PRESENCE_QQ_STATE_FILE), now: () => T0 });
  let attemptingPersisted = false;
  const flaky = {
    load: () => real.load(),
    save: (state) => {
      // 先让包含 attempting 的那次写盘成功；之后再失败（模拟发送后崩溃/磁盘写坏）。
      if (attemptingPersisted) return { ok: false, persisted: false, error: 'disk-full' };
      const result = real.save(state);
      const hasAttempting = Array.isArray(state?.deliveredIds)
        && state.deliveredIds.some((entry) => String(entry).includes('|attempting|'));
      if (result.ok && hasAttempting) attemptingPersisted = true;
      return result;
    },
    clear: () => real.clear(),
  };
  const journal = createTurnJournal({});
  const first = createWiredHost({ dir, journal, store: flaky });
  first.host.noteUserMessage({ at: T0 });
  const result = await first.host.tick(T0 + 1);
  assert.equal(result.delivery.status, 'sent');
  assert.equal(result.delivery.persisted, false);
  assert.equal(journal.events.find((event) => event.type === 'presence-persist-failed').stage, 'after-send');
  first.host.close();

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, PRESENCE_QQ_STATE_FILE), 'utf8'));
  assert.ok(onDisk.deliveredIds.some((entry) => entry.endsWith('|attempting|intent-2')));

  const second = createWiredHost({ dir, clock: () => T0 + 60_000, policy: silentPolicy() });
  try {
    assert.equal(second.host.session.hasSettled('intent-2'), true);
    assert.equal(second.host.adapter.onIntent({
      id: 'intent-2', kind: 'break-reminder', text: '重复的', at: T0 + 60_000,
    }).accepted, false);
    await second.host.tick(T0 + 60_000);
    assert.equal(second.bot.sends.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── j. 损坏状态 fail-closed ────────────────────────────────────────

test('a corrupt state file disables sending instead of guessing presence', async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, PRESENCE_QQ_STATE_FILE);
  fs.writeFileSync(stateFile, '{"state":"present","updatedAt":', 'utf8');
  const journal = createTurnJournal({});
  const { host, bot } = createWiredHost({ dir, journal });
  try {
    assert.equal(host.enabled, false);
    assert.equal(host.reason, 'state-unreadable');
    assert.equal((await host.tick(T0)).delivery, null);
    assert.equal(bot.sends.length, 0);
    const restore = journal.events.find((event) => event.type === 'presence-restore');
    assert.equal(restore.ok, false);
    assert.deepEqual(restore.codes, ['corrupt']);
    const disabled = journal.events.find((event) => event.type === 'presence-disabled');
    assert.equal(disabled.reason, 'state-unreadable');
    // 不删除损坏文件：证据留给人工处理。
    assert.equal(fs.existsSync(stateFile), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an absent state file starts clean and stays enabled', async () => {
  const dir = tempDir();
  const { host } = createWiredHost({ dir });
  try {
    assert.equal(host.enabled, true);
    assert.equal(host.session.restored, false);
    const restore = host.stats.restoreCodes;
    assert.deepEqual(restore, ['absent']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── k. 内容盲 ──────────────────────────────────────────────────────

test('presence state and journal stay content-blind', async () => {
  const dir = tempDir();
  const journal = createTurnJournal({});
  const { host } = createWiredHost({ dir, journal });
  try {
    const marker = 'SECRET-BODY-MARKER';
    host.noteUserMessage({ at: T0, text: marker, name: '昵称不该落盘' });
    await host.tick(T0 + 1);
    const stateText = fs.readFileSync(path.join(dir, PRESENCE_QQ_STATE_FILE), 'utf8');
    assert.equal(stateText.includes(marker), false);
    assert.equal(stateText.includes('昵称不该落盘'), false);
    const presenceEvents = journal.events.filter((event) => String(event.type).startsWith('presence-'));
    assert.ok(presenceEvents.length > 0);
    assert.equal(JSON.stringify(presenceEvents).includes(marker), false);
    for (const event of presenceEvents) {
      assert.equal(Object.prototype.hasOwnProperty.call(event, 'text'), false, event.type);
      assert.equal(Object.prototype.hasOwnProperty.call(event, 'message'), false, event.type);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── l. 作用域 + 发送锁 ────────────────────────────────────────────

test('only the bound owner private conversation triggers presence observation', () => {
  const dir = tempDir();
  const { host } = createWiredHost({ dir });
  try {
    assert.equal(isPresenceOwnerMessage(host, { key: `private:${OWNER}`, userId: OWNER }), true);
    assert.equal(isPresenceOwnerMessage(host, { key: `private:${OTHER}`, userId: OTHER }), false);
    assert.equal(isPresenceOwnerMessage(host, {
      key: `private:${OWNER}`, userId: OWNER, isGroup: true,
    }), false, '群聊永久不触发 presence');
    assert.equal(isPresenceOwnerMessage(host, { key: 'group:42', userId: OWNER, isGroup: true }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the per-conversation send lock serializes sends and is used by handleBatch', async () => {
  const lock = createSendLock();
  const order = [];
  const first = lock.run('private:u', async () => {
    order.push('first-start');
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push('first-end');
    return 'first';
  });
  const second = lock.run('private:u', async () => {
    order.push('second-start');
    return 'second';
  });
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start']);

  // 一个任务抛错不能卡死后续任务。
  await assert.rejects(lock.run('private:u', async () => { throw new Error('boom'); }));
  assert.equal(await lock.run('private:u', async () => 'after-error'), 'after-error');

  // handleBatch 的回复发送必须经过注入的锁（同一把每会话锁）。
  const calls = [];
  const spyLock = {
    run(key, task) { calls.push(key); return task(); },
  };
  const key = `private:${OWNER}`;
  const sent = [];
  const bot = {
    async setTyping() {},
    async send(k, text) { sent.push({ key: k, text }); return { ok: true, data: { data: { message_id: 9 } } }; },
  };
  const brain = { async reply() { return { text: '收到。', actions: [] }; }, remember() {} };
  const memory = {
    recentHistory: () => [],
    recentTurns: () => [],
    logTurn() {},
    touch() {},
  };
  const loop = { schedule: () => () => {}, scheduledTasks: () => [], cancelScheduled: () => 0 };
  await handleBatch({
    bot,
    brain,
    human: new Humanizer({ enabled: false }),
    memory,
    waker: { wake() {} },
    histories: new Map(),
    loop,
    followupConfig: { enabled: true, maxPerDay: 10 },
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
    sendLock: spyLock,
  }, [{ key, userId: OWNER, name: '主人', isGroup: false, text: '在吗', receiveSequence: 1 }]);
  assert.deepEqual(calls, [key]);
  assert.equal(sent.length, 1);
});

test('the presence tick constant is bounded and only used when enabled', () => {
  // main() 不在这里启动；这里只核验节拍契约，避免把节拍误当消息来源或刷屏。
  assert.equal(Number.isInteger(PRESENCE_QQ_TICK_MS), true);
  assert.ok(PRESENCE_QQ_TICK_MS >= 30 * 1000 && PRESENCE_QQ_TICK_MS <= 5 * 60 * 1000);
  assert.equal(PRESENCE_QQ_DEFAULTS.enabled, false);
});
