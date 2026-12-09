/**
 * presence/persistence · 状态文件的离线测试
 * ─────────────────────────────────────────────────────────────
 * 只用注入时钟 + 临时目录，不联网、不装定时器、不读写生产 data/。
 * 覆盖：白名单 schema、内容盲、原子写、损坏 fail-closed、TTL、超限、清空、
 * 台账编解码，以及「不联网 / 不装定时器」的源码守卫。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import PresenceStateStore, {
  PRESENCE_STATE_KIND,
  PRESENCE_STATE_VERSION,
  PresenceStateStore as NamedStore,
  createPresenceStateStore,
  formatPresenceLedgerEntry,
  isPresenceDeliveredEntry,
  parsePresenceLedgerEntry,
  presenceLocalDayKey,
} from '../src/presence/persistence.js';

const T0 = Date.parse('2026-10-29T12:00:00.000Z');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'presence-state-'));
}

function validState(overrides = {}) {
  return {
    version: PRESENCE_STATE_VERSION,
    state: 'present',
    updatedAt: T0,
    sessionStartedAt: T0,
    activeMs: 1234,
    cooldowns: { welcome: T0 - 60_000, break: null, proactive: null },
    deliveredIds: [],
    ...overrides,
  };
}

function withDir(run) {
  const dir = tempDir();
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('save then load round-trips the whitelisted state and nothing else', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-web-state.json');
    const store = new PresenceStateStore({ file, now: () => T0 + 5_000 });
    const entry = formatPresenceLedgerEntry({ dayKey: presenceLocalDayKey(T0), status: 'sent', id: 'presence-interaction:welcome-back:1' });
    const saved = store.save(validState({ deliveredIds: [entry] }));
    assert.deepEqual(saved, { ok: true, persisted: true });
    assert.equal(fs.existsSync(file), true);

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(raw).sort(), [
      'activeMs', 'cooldowns', 'deliveredIds', 'kind', 'sessionStartedAt', 'state', 'updatedAt', 'version',
    ]);
    assert.equal(raw.kind, PRESENCE_STATE_KIND);
    assert.equal(raw.version, 1);
    assert.equal(raw.updatedAt, T0 + 5_000, 'updatedAt is stamped at save time');

    const loaded = store.load();
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.diagnostics, []);
    assert.deepEqual(loaded.state, {
      version: 1,
      state: 'present',
      updatedAt: T0 + 5_000,
      sessionStartedAt: T0,
      activeMs: 1234,
      cooldowns: { welcome: T0 - 60_000, break: null, proactive: null },
      deliveredIds: [entry],
    });
  });
});

test('content stays out of the file even if the caller passes text/title/url/account', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-qq-state.json');
    const store = new PresenceStateStore({ file, now: () => T0 });
    const noisy = validState({
      text: 'SECRET_MESSAGE_TEXT_SHOULD_NOT_PERSIST',
      windowTitle: 'SECRET_WINDOW_TITLE',
      app: 'SECRET_APP_NAME',
      url: 'https://secret.example.com/private',
      account: 'owner-account-12345',
      transcript: 'SECRET_TRANSCRIPT',
      userId: 'someone',
    });
    assert.equal(store.save(noisy).ok, true);

    const text = fs.readFileSync(file, 'utf8');
    for (const secret of [
      'SECRET_MESSAGE_TEXT_SHOULD_NOT_PERSIST', 'SECRET_WINDOW_TITLE', 'SECRET_APP_NAME',
      'secret.example.com', 'owner-account-12345', 'SECRET_TRANSCRIPT', 'someone',
    ]) {
      assert.equal(text.includes(secret), false, 'state file must not contain ' + secret);
    }
    assert.deepEqual(Object.keys(store.load().state).sort(), [
      'activeMs', 'cooldowns', 'deliveredIds', 'sessionStartedAt', 'state', 'updatedAt', 'version',
    ]);
  });
});

test('writes atomically: no temp files left behind, previous file survives a failed write', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-web-state.json');
    const store = new PresenceStateStore({ file, now: () => T0 });
    store.save(validState({ activeMs: 10 }));
    assert.deepEqual(fs.readdirSync(dir), ['presence-web-state.json']);
    assert.equal(fs.readdirSync(dir).some((name) => name.includes('.tmp-')), false);

    store.save(validState({ activeMs: 20 }));
    assert.deepEqual(fs.readdirSync(dir), ['presence-web-state.json']);
    assert.equal(store.load().state.activeMs, 20);

    // 让目录不可创建：把目标文件的父目录换成一个普通文件。
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const brokenStore = new PresenceStateStore({ file: path.join(blocker, 'state.json'), now: () => T0 });
    const failed = brokenStore.save(validState());
    assert.equal(failed.ok, false);
    assert.equal(failed.persisted, false);
    assert.equal(typeof failed.error, 'string');
    // 原来那份完整文件没有被半截数据覆盖。
    assert.equal(store.load().state.activeMs, 20);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['blocker', 'presence-web-state.json']);
  });
});

test('corrupt or unexpected files fail closed instead of guessing', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-web-state.json');
    const store = new PresenceStateStore({ file, now: () => T0 });

    fs.writeFileSync(file, '{ this is not json', 'utf8');
    const invalidJson = store.load();
    assert.equal(invalidJson.ok, false);
    assert.equal(invalidJson.state, null);
    assert.equal(invalidJson.diagnostics[0].code, 'corrupt');
    assert.equal(fs.existsSync(file), true, 'corrupt file is preserved for diagnosis');

    fs.writeFileSync(file, JSON.stringify({ ...validState(), kind: 'some-other-kind' }), 'utf8');
    assert.equal(store.load().diagnostics[0].code, 'corrupt');

    fs.writeFileSync(file, JSON.stringify({ ...validState(), version: 99 }), 'utf8');
    assert.equal(store.load().diagnostics[0].code, 'incompatible-version');

    fs.writeFileSync(file, JSON.stringify({ ...validState(), note: 'smuggled content' }), 'utf8');
    assert.equal(store.load().diagnostics[0].code, 'corrupt');
    assert.equal(store.load().diagnostics[0].detail, 'unexpected-fields');

    fs.writeFileSync(file, JSON.stringify(validState({ state: 'busy' })), 'utf8');
    assert.equal(store.load().ok, false);

    fs.writeFileSync(file, JSON.stringify(validState({ cooldowns: { welcome: 'yesterday' } })), 'utf8');
    assert.equal(store.load().ok, false);

    fs.writeFileSync(file, JSON.stringify(validState({ deliveredIds: ['not-a-ledger-entry'] })), 'utf8');
    assert.equal(store.load().ok, false);

    fs.writeFileSync(file, JSON.stringify(validState({ updatedAt: T0 + 60 * 60 * 1000 })), 'utf8');
    assert.equal(store.load().ok, false, 'far-future updatedAt is treated as corrupt');

    fs.rmSync(file);
    assert.deepEqual(store.load(), { ok: true, state: null, diagnostics: [{ code: 'absent' }] });
  });
});

test('TTL expires stale state without calling it corrupt', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-web-state.json');
    const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
    new PresenceStateStore({ file, now: () => T0, maxAgeMs }).save(validState());

    const fresh = new PresenceStateStore({ file, now: () => T0 + maxAgeMs - 1, maxAgeMs }).load();
    assert.equal(fresh.ok, true);
    assert.equal(fresh.state.state, 'present');

    const stale = new PresenceStateStore({ file, now: () => T0 + maxAgeMs + 1, maxAgeMs }).load();
    assert.equal(stale.ok, true);
    assert.equal(stale.state, null);
    assert.equal(stale.diagnostics[0].code, 'expired');
    assert.equal(fs.existsSync(file), true, 'expired state is not deleted behind the caller');
  });
});

test('oversized files and oversized state are rejected', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-web-state.json');
    fs.writeFileSync(file, 'x'.repeat(2048), 'utf8');
    const store = new PresenceStateStore({ file, now: () => T0, maxBytes: 512 });
    const oversized = store.load();
    assert.equal(oversized.ok, false);
    assert.equal(oversized.diagnostics[0].code, 'oversized');

    fs.rmSync(file);
    const tiny = new PresenceStateStore({ file, now: () => T0, maxBytes: 120 });
    const saved = tiny.save(validState());
    assert.equal(saved.ok, false);
    assert.equal(saved.persisted, false);
    assert.equal(saved.error, 'state-too-large');
    assert.equal(fs.existsSync(file), false);
  });
});

test('clear() removes the file and is idempotent', () => {
  withDir((dir) => {
    const file = path.join(dir, 'presence-web-state.json');
    const store = new PresenceStateStore({ file, now: () => T0 });
    store.save(validState());
    assert.deepEqual(store.clear(), { ok: true });
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(store.clear(), { ok: true });
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

test('ledger entries are strict, content-blind strings', () => {
  const dayKey = presenceLocalDayKey(T0);
  assert.match(dayKey, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(presenceLocalDayKey('nope'), '');

  const sent = formatPresenceLedgerEntry({ dayKey, status: 'sent', id: 'presence-interaction:welcome-back:1' });
  assert.equal(sent, dayKey + '|sent|presence-interaction:welcome-back:1');
  assert.deepEqual(parsePresenceLedgerEntry(sent), { dayKey, status: 'sent', id: 'presence-interaction:welcome-back:1' });
  assert.equal(isPresenceDeliveredEntry(sent), true);
  assert.equal(isPresenceDeliveredEntry(formatPresenceLedgerEntry({ dayKey, status: 'unknown', id: 'x' })), false);

  assert.equal(formatPresenceLedgerEntry({ dayKey, status: 'sent', id: 'has|pipe' }), null);
  assert.equal(formatPresenceLedgerEntry({ dayKey, status: 'sent', id: 'has space' }), null);
  assert.equal(formatPresenceLedgerEntry({ dayKey, status: 'sent', id: 'x'.repeat(121) }), null);
  assert.equal(formatPresenceLedgerEntry({ dayKey: '2026/10/29', status: 'sent', id: 'x' }), null);
  assert.equal(formatPresenceLedgerEntry({ dayKey, status: 'exploded', id: 'x' }), null);
  assert.equal(parsePresenceLedgerEntry('garbage'), null);
  assert.equal(parsePresenceLedgerEntry(42), null);
});

test('constructor validates its file path and factories stay wired', () => {
  assert.throws(() => new PresenceStateStore({}), TypeError);
  assert.throws(() => new PresenceStateStore({ file: '   ' }), TypeError);
  assert.equal(NamedStore, PresenceStateStore);
  const store = createPresenceStateStore({ file: path.join(os.tmpdir(), 'presence-factory-unused.json') });
  assert.equal(store instanceof PresenceStateStore, true);
  assert.equal(store.file.endsWith('presence-factory-unused.json'), true);
  assert.equal(store.maxAgeMs, 7 * 24 * 60 * 60 * 1000);
});

test('module is offline, timer-free and only touches fs', () => {
  const source = fs.readFileSync(new URL('../src/presence/persistence.js', import.meta.url), 'utf8');
  const importLines = source.match(/^\s*import[\s\S]*?from\s+['"][^'"]+['"];?/gm) ?? [];
  assert.deepEqual(importLines.map((line) => /from\s+(['"][^'"]+['"])/.exec(line)[1]), [
    "'node:fs'",
    "'node:path'",
  ]);
  for (const pattern of [
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\bsetInterval\b/,
    /\bsetTimeout\b/,
    /\bsetImmediate\b/,
    /\bMath\.random\b/,
    /\bchild_process\b/,
    /from\s+['"][^'"]*qq\.js['"]/,
    /from\s+['"][^'"]*server\.js['"]/,
  ]) {
    assert.equal(pattern.test(source), false, 'unexpected pattern in persistence.js: ' + pattern);
  }
});
