/**
 * C 套件离线场景（QQ presence，默认不纳入 `--offline` 全量运行）。
 *
 * 全部复用真实实现：
 * - `examples/flandre/qq.js` 的 `createQQPresenceHost` / `readPresenceQQConfig` /
 *   `PRESENCE_QQ_DEFAULTS` / `PRESENCE_QQ_STATE_FILE`（S1 接线，已定稿）；
 * - T3 的 `PresenceRuntime`、`PresenceInteractionPolicy`、`PresenceSession`、
 *   `PresenceStateStore`（由宿主自己构造，本文件不复制）；
 * - 真实 `Humanizer`（关闭拟人停顿）与真实回执归一化。
 *
 * 只替换外部边界：QQ 传输（bot.send/setTyping）与 journal 落盘；时钟显式注入。
 * 只用临时目录与合成文案；不读 owner 本地配置、不访问网络、不发真实消息。
 *
 * 默认纳入规则见 `registry.mjs`：C 必须 `--suite=C` 或 `--scenario=C-xx` 显式选择。
 */
import fs from 'node:fs';
import path from 'node:path';
import { defineScenario } from './registry.mjs';

const OWNER = 'owner-1';
const OTHER = 'owner-2';

/** 固定时钟：本地时间 2026-11-17 10:00（落在下午，避开默认安静时段 23–7）。 */
const T0 = new Date(2026, 10, 17, 10, 0, 0).getTime();

/** 可推进的时钟；presence 的状态机与适配器都接受 now 注入。 */
function mutableClock(start = T0) {
  let value = start;
  return {
    now: () => value,
    get: () => value,
    set: (next) => { value = Number(next); return value; },
    advance: (ms) => { value += Number(ms) || 0; return value; },
  };
}

/**
 * 用真实宿主 + 真实 T3 模块搭一个 presence fixture。
 * 返回的 `events` 同时写入 harness journal，便于统一报告。
 */
async function createPresenceFixture(h, {
  presenceQQ,
  ownerIds = [OWNER],
  clock,
  dir = h.dataDir,
  policyOptions = { workAfterMs: 1000, returnAfterMs: 1000, cooldownMs: 0 },
  policy = null,
} = {}) {
  const qq = await h.qq;
  const { PresenceRuntime } = await import('../../packages/companion/src/presence-runtime.js');
  const { PresenceInteractionPolicy } = await import('../../packages/companion/src/presence-interaction.js');
  fs.mkdirSync(dir, { recursive: true });
  const events = [];
  const host = qq.createQQPresenceHost({
    presenceQQ,
    ownerIds,
    dataDir: dir,
    journal: {
      record: (event) => {
        // 记下统一 journal 的序号，证据里就能证明 intent 先于 delivery。
        const seq = h.journal.record(event)?.seq ?? null;
        events.push(seq === null ? event : { ...event, seq });
      },
    },
    now: clock.now,
    runtime: new PresenceRuntime({ clock: clock.now }),
    policy: policy || new PresenceInteractionPolicy({ now: clock.now, ...policyOptions }),
    sendText: (text, meta) => h.human.say(text, {
      setTyping: (on) => h.bot.setTyping(meta.key, on),
      send: (part) => h.bot.send(meta.key, part),
    }),
  });
  return { host, events, dir, stateFile: path.join(dir, qq.PRESENCE_QQ_STATE_FILE) };
}

function presenceEvents(fixture, type) {
  return fixture.events.filter((event) => event.type === type);
}

function readStateFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function stateHasNoBody(state, extraMarkers = []) {
  if (!state) return true;
  const text = JSON.stringify(state);
  const markers = ['合成', ...extraMarkers];
  return markers.every((marker) => !text.includes(marker))
    && !/"text"\s*:/.test(text)
    && !/"name"\s*:/.test(text)
    && !/"nickname"\s*:/.test(text);
}

// ── C-03 默认关闭 ────────────────────────────────────────────────────
defineScenario({
  id: 'C-03',
  title: 'QQ presence 默认关闭：不建宿主/不写状态/不发消息',
  suite: 'C',
  async run(c) {
    const h = c.harness;
    const qq = await h.qq;
    const clock = mutableClock(T0);
    h.configure({ sendBehavior: { mode: 'ok' } });

    const defaults = qq.readPresenceQQConfig(undefined);
    c.check('default-enabled-false', defaults.enabled === false, { expected: false, actual: defaults.enabled });
    c.check('default-gap', defaults.minGapMs === 15 * 60 * 1000, { expected: 900000, actual: defaults.minGapMs });
    c.check('default-quiet-hours', Array.isArray(defaults.quietHours) && defaults.quietHours.join(',') === '23,7', {
      expected: '23,7',
      actual: Array.isArray(defaults.quietHours) ? defaults.quietHours.join(',') : typeof defaults.quietHours,
    });
    c.check('default-max-per-day', defaults.maxPerDay === 2, { expected: 2, actual: defaults.maxPerDay });
    c.check('frozen-defaults-off', qq.PRESENCE_QQ_DEFAULTS.enabled === false, {
      expected: false,
      actual: qq.PRESENCE_QQ_DEFAULTS.enabled,
    });
    c.check('state-file-name', qq.PRESENCE_QQ_STATE_FILE === 'presence-qq-state.json', {
      expected: 'presence-qq-state.json',
      actual: qq.PRESENCE_QQ_STATE_FILE,
    });

    // 仓库里的示例配置（不是 owner 本地配置）也必须是关闭的。
    const example = JSON.parse(fs.readFileSync(new URL('../../examples/flandre/qq.config.example.json', import.meta.url), 'utf8'));
    c.check('example-config-off', example.presenceQQ?.enabled === false, {
      expected: false,
      actual: example.presenceQQ?.enabled,
    });

    const off = await createPresenceFixture(h, {
      presenceQQ: undefined,
      clock,
      dir: path.join(h.tempDir, 'c03-off'),
    });
    c.check('host-disabled', off.host.enabled === false, { expected: false, actual: off.host.enabled });
    c.check('host-reason-disabled', off.host.reason === 'disabled', { expected: 'disabled', actual: off.host.reason });
    c.check('no-store', off.host.store === null, { expected: true, actual: off.host.store === null });
    c.check('no-session', off.host.session === null, { expected: true, actual: off.host.session === null });
    c.check('no-adapter', off.host.adapter === null, { expected: true, actual: off.host.adapter === null });
    const noted = off.host.noteUserMessage({ at: T0 });
    c.check('note-noop', noted.observed === false && noted.reason === 'disabled', {
      expected: 'disabled',
      actual: `${noted.observed}:${noted.reason}`,
    });
    clock.advance(5000);
    const ticked = await off.host.tick(clock.now());
    c.check('tick-noop', ticked.ok === false && ticked.reason === 'disabled' && ticked.delivery === null, {
      expected: 'disabled/null',
      actual: `${ticked.reason}/${ticked.delivery}`,
    });
    const closed = off.host.close();
    c.check('close-noop', closed.ok === true && closed.persisted === false, {
      expected: 'true/false',
      actual: `${closed.ok}/${closed.persisted}`,
    });
    c.check('no-state-file', fs.existsSync(off.stateFile) === false, {
      expected: false,
      actual: fs.existsSync(off.stateFile),
    });
    c.check('no-sends', h.bot.calls.length === 0, { expected: 0, actual: h.bot.calls.length });
    c.check('no-presence-journal', off.events.length === 0, { expected: 0, actual: off.events.length });

    // fail-closed：配置形状不对时启动前就失败，不静默降级成「看起来开着」。
    let invalidRejected = false;
    try { qq.readPresenceQQConfig({ enabled: 'true' }); } catch { invalidRejected = true; }
    c.check('invalid-enabled-rejected', invalidRejected, { expected: true, actual: invalidRejected });
    let unknownRejected = false;
    try { qq.readPresenceQQConfig({ enable: true }); } catch { unknownRejected = true; }
    c.check('unknown-key-rejected', unknownRejected, { expected: true, actual: unknownRejected });

    // 多 owner 且没显式 ownerId：不启动，不建状态文件。
    const ambiguous = await createPresenceFixture(h, {
      presenceQQ: { enabled: true },
      ownerIds: [OWNER, OTHER],
      clock,
      dir: path.join(h.tempDir, 'c03-multi'),
    });
    c.check('multi-owner-fail-closed', ambiguous.host.enabled === false && ambiguous.host.reason === 'multiple-owners', {
      expected: 'multiple-owners',
      actual: `${ambiguous.host.enabled}:${ambiguous.host.reason}`,
    });
    c.check('multi-owner-no-state', fs.existsSync(ambiguous.stateFile) === false, {
      expected: false,
      actual: fs.existsSync(ambiguous.stateFile),
    });
    c.check('no-presence-journal-any', h.journal.events.filter((event) => String(event.type).startsWith('presence-')).length === 0, {
      expected: 0,
      actual: h.journal.events.filter((event) => String(event.type).startsWith('presence-')).length,
    });
    c.check('still-zero-sends', h.bot.calls.length === 0, { expected: 0, actual: h.bot.calls.length });
    c.artifact('c03-defaults', {
      enabled: defaults.enabled,
      minGapMs: defaults.minGapMs,
      quietHours: defaults.quietHours,
      maxPerDay: defaults.maxPerDay,
    });
  },
});

// ── C-04 开启后经 Humanizer/真实回执投递（sent 与 accepted 严格分离）──
defineScenario({
  id: 'C-04',
  title: 'QQ presence 开启：经 Humanizer 投递，sent 与 accepted 分离且都占额度',
  suite: 'C',
  async run(c) {
    const h = c.harness;
    const qq = await h.qq;
    const clock = mutableClock(T0);
    h.configure({ sendBehavior: { mode: 'ok' } });

    const fixture = await createPresenceFixture(h, {
      presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 2 },
      clock,
      dir: path.join(h.tempDir, 'c04-sent'),
    });
    c.check('host-enabled', fixture.host.enabled === true, { expected: true, actual: fixture.host.enabled });
    c.check('bound-owner', fixture.host.key === `private:${OWNER}`, {
      expected: `private:${OWNER}`,
      actual: fixture.host.key,
    });
    c.check('state-starts-absent', fixture.host.session.restored === false, {
      expected: false,
      actual: fixture.host.session.restored,
    });

    const noted = fixture.host.noteUserMessage({ at: T0, text: '合成：正文不该落盘', name: '合成昵称' });
    c.check('observed-present', noted.observed === true && noted.state === 'present', {
      expected: 'present',
      actual: `${noted.observed}:${noted.state}`,
    });
    clock.set(T0 + 60_000);
    const sent = await fixture.host.tick(clock.now());
    c.check('delivery-sent', sent.delivery?.status === 'sent', { expected: 'sent', actual: sent.delivery?.status });
    c.check('sent-counts', sent.delivery?.sent === 1 && sent.delivery?.accepted === 0, {
      expected: 'sent=1,accepted=0',
      actual: `sent=${sent.delivery?.sent},accepted=${sent.delivery?.accepted}`,
    });
    c.check('sent-confirmed', sent.delivery?.confirmed === true, { expected: true, actual: sent.delivery?.confirmed });
    c.check('one-transport-send', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    c.check('sent-to-bound-owner', h.bot.calls[0]?.key === `private:${OWNER}`, {
      expected: `private:${OWNER}`,
      actual: h.bot.calls[0]?.key,
    });
    c.check('real-receipt-message-id', Boolean(h.bot.calls[0]?.receipt?.messageId), {
      expected: true,
      actual: Boolean(h.bot.calls[0]?.receipt?.messageId),
    });

    const intentEvent = presenceEvents(fixture, 'presence-intent').at(-1);
    const deliveryEvent = presenceEvents(fixture, 'presence-delivery').at(-1);
    c.check('journal-intent', intentEvent?.kind === 'break-reminder', { expected: 'break-reminder', actual: intentEvent?.kind });
    c.check('journal-delivery-sent', deliveryEvent?.status === 'sent' && deliveryEvent?.confirmed === true, {
      expected: 'sent/true',
      actual: `${deliveryEvent?.status}/${deliveryEvent?.confirmed}`,
    });
    c.check('journal-delivery-quota', deliveryEvent?.quota === true, { expected: true, actual: deliveryEvent?.quota });
    c.check('journal-intent-before-delivery', (intentEvent?.seq ?? 0) < (deliveryEvent?.seq ?? 0), {
      expected: true,
      actual: `intent=${intentEvent?.seq},delivery=${deliveryEvent?.seq}`,
    });
    c.check('journal-events-no-body', fixture.events.every((event) => !('text' in event) && !('name' in event)), {
      expected: true,
      actual: fixture.events.every((event) => !('text' in event) && !('name' in event)),
    });

    const state = readStateFile(fixture.stateFile);
    c.check('state-file-written', Boolean(state), { expected: true, actual: Boolean(state) });
    c.check('state-file-content-blind', stateHasNoBody(state), { expected: true, actual: stateHasNoBody(state) });
    c.check('state-file-has-ledger', Array.isArray(state?.deliveredIds) && state.deliveredIds.some((id) => String(id).includes('|sent|')), {
      expected: true,
      actual: Array.isArray(state?.deliveredIds) && state.deliveredIds.some((id) => String(id).includes('|sent|')),
    });
    c.check('state-proactive-cooldown', state?.cooldowns?.proactive === clock.now(), {
      expected: clock.now(),
      actual: state?.cooldowns?.proactive,
    });
    fixture.host.close();

    // accepted：平台受理但没有可核对回执 → 只占额度，不算已送达。
    h.configure({ sendBehavior: { mode: 'accepted' } });
    const acceptedFixture = await createPresenceFixture(h, {
      presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 1 },
      clock,
      dir: path.join(h.tempDir, 'c04-accepted'),
    });
    acceptedFixture.host.noteUserMessage({ at: T0 });
    clock.set(T0 + 120_000);
    const accepted = await acceptedFixture.host.tick(clock.now());
    c.check('delivery-accepted', accepted.delivery?.status === 'accepted', { expected: 'accepted', actual: accepted.delivery?.status });
    c.check('accepted-not-sent', accepted.delivery?.sent === 0 && accepted.delivery?.accepted === 1, {
      expected: 'sent=0,accepted=1',
      actual: `sent=${accepted.delivery?.sent},accepted=${accepted.delivery?.accepted}`,
    });
    c.check('accepted-not-confirmed', accepted.delivery?.confirmed === false, {
      expected: false,
      actual: accepted.delivery?.confirmed,
    });
    const acceptedEvent = presenceEvents(acceptedFixture, 'presence-delivery').at(-1);
    c.check('journal-accepted', acceptedEvent?.status === 'accepted' && acceptedEvent?.confirmed === false && acceptedEvent?.quota === true, {
      expected: 'accepted/false/true',
      actual: `${acceptedEvent?.status}/${acceptedEvent?.confirmed}/${acceptedEvent?.quota}`,
    });
    const sendsAfterAccepted = h.bot.calls.length;
    // accepted 已经占满当日额度：同一份状态再收一条 intent 也发不出去。
    const extra = acceptedFixture.host.adapter.onIntent({
      id: 'c04-extra', kind: 'break-reminder', text: '合成：再来一条', at: clock.now(),
    });
    c.check('extra-intent-queued', extra.accepted === true, { expected: true, actual: extra.accepted });
    clock.set(T0 + 180_000);
    const capped = await acceptedFixture.host.tick(clock.now());
    c.check('accepted-consumes-quota', capped.delivery?.status === 'daily-cap', {
      expected: 'daily-cap',
      actual: capped.delivery?.status,
    });
    c.check('accepted-no-extra-send', h.bot.calls.length === sendsAfterAccepted, {
      expected: sendsAfterAccepted,
      actual: h.bot.calls.length,
    });
    c.artifact('c04-state-keys', state ? Object.keys(state).sort() : []);
  },
});

// ── C-06 重启后额度仍生效（同一状态文件，不同进程实例）──────────────
defineScenario({
  id: 'C-06',
  title: 'QQ presence 重启：日上限与已结算台账跨重启生效',
  suite: 'C',
  async run(c) {
    const h = c.harness;
    const clock = mutableClock(T0);
    const dir = path.join(h.tempDir, 'c06-restart');
    h.configure({ sendBehavior: { mode: 'ok' } });

    const first = await createPresenceFixture(h, {
      presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 1 },
      clock,
      dir,
    });
    first.host.noteUserMessage({ at: T0 });
    clock.set(T0 + 60_000);
    const delivered = await first.host.tick(clock.now());
    c.require('first-sent', delivered.delivery?.status === 'sent', {
      expected: 'sent',
      actual: delivered.delivery?.status,
    });
    c.check('first-one-send', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    const persisted = readStateFile(first.stateFile);
    c.check('ledger-on-disk', Array.isArray(persisted?.deliveredIds) && persisted.deliveredIds.length === 1, {
      expected: 1,
      actual: persisted?.deliveredIds?.length,
    });
    first.host.close();

    // 模拟重启：同一 dataDir，新的宿主/会话/策略实例，时钟前进一小时。
    const restartAt = T0 + 60 * 60 * 1000;
    clock.set(restartAt);
    const second = await createPresenceFixture(h, {
      presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 1 },
      clock,
      dir,
    });
    c.check('restored', second.host.session.restored === true, { expected: true, actual: second.host.session.restored });
    c.check('restore-event', presenceEvents(second, 'presence-restore').some((event) => event.restored === true), {
      expected: true,
      actual: presenceEvents(second, 'presence-restore').some((event) => event.restored === true),
    });
    c.check('delivered-today-restored', second.host.session.deliveredOn(restartAt) === 1, {
      expected: 1,
      actual: second.host.session.deliveredOn(restartAt),
    });
    c.check('settled-id-restored', second.host.session.hasSettled('presence-interaction:break-reminder:1') === true, {
      expected: true,
      actual: second.host.session.hasSettled('presence-interaction:break-reminder:1'),
    });

    const queued = second.host.adapter.onIntent({
      id: 'c06-new', kind: 'break-reminder', text: '合成：重启后的提醒', at: restartAt,
    });
    c.check('new-intent-queued', queued.accepted === true, { expected: true, actual: queued.accepted });
    const blocked = await second.host.tick(restartAt);
    c.check('restart-daily-cap', blocked.delivery?.status === 'daily-cap', {
      expected: 'daily-cap',
      actual: blocked.delivery?.status,
    });
    c.check('restart-no-send', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    c.check('restart-pending-kept', blocked.delivery?.pending === 1, { expected: 1, actual: blocked.delivery?.pending });
    second.host.close();
    c.artifact('c06-restore-codes', second.host.stats?.restoreCodes || []);
  },
});

// ── C-07 quietHours：安静时段保留 intent，不补发积压 ─────────────────
defineScenario({
  id: 'C-07',
  title: 'QQ presence quietHours：安静时段保留不发，窗口外不补发过期积压',
  suite: 'C',
  async run(c) {
    const h = c.harness;
    const clock = mutableClock(T0);
    h.configure({ sendBehavior: { mode: 'ok' } });
    const fixture = await createPresenceFixture(h, {
      // 10:00 落在 [9,11] 安静时段内。
      presenceQQ: { enabled: true, minGapMs: 0, quietHours: [9, 11], maxPerDay: 5 },
      clock,
      dir: path.join(h.tempDir, 'c07-quiet'),
    });
    fixture.host.noteUserMessage({ at: T0 });
    clock.set(T0 + 60_000);
    const quiet = await fixture.host.tick(clock.now());
    c.check('quiet-status', quiet.delivery?.status === 'quiet-hours', {
      expected: 'quiet-hours',
      actual: quiet.delivery?.status,
    });
    c.check('quiet-no-send', h.bot.calls.length === 0, { expected: 0, actual: h.bot.calls.length });
    c.check('quiet-keeps-intent', quiet.delivery?.pending === 1, { expected: 1, actual: quiet.delivery?.pending });
    c.check('quiet-intent-queued', quiet.intents.length === 1, { expected: 1, actual: quiet.intents.length });

    // 安静时段内再推进 10 分钟（仍在 intent TTL 内）：仍然不发，也不丢 intent。
    clock.set(T0 + 10 * 60 * 1000);
    const stillQuiet = await fixture.host.tick(clock.now());
    c.check('quiet-still-holds', stillQuiet.delivery?.status === 'quiet-hours', {
      expected: 'quiet-hours',
      actual: stillQuiet.delivery?.status,
    });
    c.check('quiet-still-pending', stillQuiet.delivery?.pending === 1, {
      expected: 1,
      actual: stillQuiet.delivery?.pending,
    });
    c.check('quiet-no-send-2', h.bot.calls.length === 0, { expected: 0, actual: h.bot.calls.length });

    // 走出安静时段：积压已经超过 intent TTL，应当过期而不是补发。
    clock.set(T0 + 3 * 60 * 60 * 1000);
    const afterQuiet = await fixture.host.tick(clock.now());
    c.check('after-quiet-no-burst', h.bot.calls.length === 0, { expected: 0, actual: h.bot.calls.length });
    c.check('after-quiet-no-pending', afterQuiet.delivery?.pending === 0, {
      expected: 0,
      actual: afterQuiet.delivery?.pending,
    });
    c.check('expired-recorded', presenceEvents(fixture, 'presence-intent-expired').length === 1, {
      expected: 1,
      actual: presenceEvents(fixture, 'presence-intent-expired').length,
    });
    c.check('quiet-delivery-never-sent', presenceEvents(fixture, 'presence-delivery').length === 0, {
      expected: 0,
      actual: presenceEvents(fixture, 'presence-delivery').length,
    });
    fixture.host.close();
  },
});

// ── C-08 用户消息使过时 intent 失效 ─────────────────────────────────
defineScenario({
  id: 'C-08',
  title: 'QQ presence 过时 intent：用户一开口就作废，旧 intent 不会被补发',
  suite: 'C',
  async run(c) {
    const h = c.harness;
    const clock = mutableClock(T0);
    h.configure({ sendBehavior: { mode: 'ok' } });
    const fixture = await createPresenceFixture(h, {
      presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 5 },
      clock,
      dir: path.join(h.tempDir, 'c08-stale'),
      // 这个场景只验证「手动入队 + 用户发言」这条路径，所以注入一个不产出 intent 的
      // 策略，避免真实策略自己产生的 break-reminder 混进证据（宿主/会话/适配器仍是真实实现）。
      policy: { options: { cooldownMs: 0 }, evaluate: () => [] },
    });

    const queued = fixture.host.adapter.onIntent({
      id: 'c08-stale', kind: 'welcome-back', text: '合成：你回来啦', at: T0,
    });
    c.check('stale-intent-queued', queued.accepted === true && queued.pending === 1, {
      expected: 'true/1',
      actual: `${queued.accepted}/${queued.pending}`,
    });
    const noted = fixture.host.noteUserMessage({ at: T0 + 10_000 });
    c.check('user-message-observed', noted.observed === true, { expected: true, actual: noted.observed });
    c.check('pending-invalidated', noted.invalidated >= 1, { expected: '>=1', actual: noted.invalidated });
    c.check('pending-empty', fixture.host.adapter.pendingCount === 0, {
      expected: 0,
      actual: fixture.host.adapter.pendingCount,
    });
    c.check('invalidation-journal', presenceEvents(fixture, 'presence-intent-invalidated').length === 1, {
      expected: 1,
      actual: presenceEvents(fixture, 'presence-intent-invalidated').length,
    });

    const older = fixture.host.adapter.onIntent({
      id: 'c08-older', kind: 'welcome-back', text: '合成：过时的欢迎', at: T0,
    });
    c.check('older-intent-rejected', older.accepted === false && older.reason === 'stale-after-user-message', {
      expected: 'stale-after-user-message',
      actual: `${older.accepted}:${older.reason}`,
    });
    clock.set(T0 + 20_000);
    await fixture.host.tick(clock.now());
    c.check('stale-never-sent', h.bot.calls.length === 0, { expected: 0, actual: h.bot.calls.length });
    c.check('no-delivery-journal', presenceEvents(fixture, 'presence-delivery').length === 0, {
      expected: 0,
      actual: presenceEvents(fixture, 'presence-delivery').length,
    });
    fixture.host.close();
  },
});

// ── C-09 发送失败/未知：只结算一次，不自动重试 ───────────────────────
defineScenario({
  id: 'C-09',
  title: 'QQ presence 发送失败/未知：结算一次、不自动重试、不写成功台账',
  suite: 'C',
  async run(c) {
    const h = c.harness;
    const clock = mutableClock(T0);
    h.configure({ sendBehavior: [{ result: { ok: false, error: 'platform-rejected' } }, { mode: 'ok' }] });
    const fixture = await createPresenceFixture(h, {
      presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 5 },
      clock,
      dir: path.join(h.tempDir, 'c09-failed'),
    });
    fixture.host.noteUserMessage({ at: T0 });
    clock.set(T0 + 60_000);
    const failed = await fixture.host.tick(clock.now());
    c.check('failed-status', failed.delivery?.status === 'failed', { expected: 'failed', actual: failed.delivery?.status });
    c.check('failed-not-confirmed', failed.delivery?.confirmed === false, {
      expected: false,
      actual: failed.delivery?.confirmed,
    });
    const failedEvent = presenceEvents(fixture, 'presence-delivery').at(-1);
    c.check('failed-journal-no-quota', failedEvent?.status === 'failed' && failedEvent?.quota === false, {
      expected: 'failed/false',
      actual: `${failedEvent?.status}/${failedEvent?.quota}`,
    });
    c.check('failed-one-attempt', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });

    // 同一条已经结算：再 tick 不会重试。
    clock.set(T0 + 120_000);
    const again = await fixture.host.tick(clock.now());
    c.check('no-retry', again.delivery?.status === 'idle', { expected: 'idle', actual: again.delivery?.status });
    c.check('still-one-attempt', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    c.check('settled-recorded', fixture.host.session.hasSettled('presence-interaction:break-reminder:1') === true, {
      expected: true,
      actual: fixture.host.session.hasSettled('presence-interaction:break-reminder:1'),
    });
    fixture.host.close();
  },
});
