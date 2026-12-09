/**
 * 芙兰网页入口 · 本地在场接线测试
 * ─────────────────────────────────────────────────────────────
 * 只覆盖 `/api/presence` 与 `/api/chat` 的活动标记，全部离线：
 *   - 不 listen 端口、不连网、不调模型（brain 用桩）、不需要密钥、不读 data/；
 *   - 时钟注入 PresenceRuntime，阈值与事件完全确定。
 *
 * 覆盖：activity/focus/heartbeat 的状态转换、响应级 at-most-once、
 *       畸形请求拒绝、本机来源限制、聊天活动标记、内容盲（请求/响应/快照）、
 *       未注入 presence 时的安全默认值、/api/config 行为不变。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { PresenceRuntime } from '../../../packages/companion/src/presence-runtime.js';
import { PRESENCE_KINDS, createFlandreServer } from '../server.js';

const T0 = Date.parse('2026-10-29T12:00:00.000Z');
const IDLE_MS = 60_000;
const AWAY_MS = 600_000;
const PORT = 8799;
const HOST = '127.0.0.1:8799';

const BASE_CONFIG = {
  apiKey: 'test-key',
  baseUrl: 'http://127.0.0.1/v1',
  model: 'web-model',
  temperature: 0.8,
  maxTokens: 500,
  maxInputChars: 24000,
  humanize: { enabled: false },
};

/** 不 listen 端口，直接调用 http.Server 的 request handler（可读流 + 记录型 res）。 */
function invoke(server, { method, url, body, host = HOST, origin }) {
  const handler = server.listeners('request')[0];
  assert.equal(typeof handler, 'function', 'server 应提供 request handler');
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')]);
  req.method = method;
  req.url = url;
  req.headers = { host };
  if (origin !== undefined) req.headers.origin = origin;
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 0,
      headers: {},
      chunks: [],
      writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
      end(chunk) {
        if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        resolve({ status: this.statusCode, headers: this.headers, body: Buffer.concat(this.chunks).toString('utf8') });
      },
    };
    try { handler(req, res); } catch (error) { reject(error); }
  });
}

function postPresence(server, payload, options = {}) {
  return invoke(server, { method: 'POST', url: '/api/presence', body: JSON.stringify(payload), ...options });
}

function parse(response) {
  return JSON.parse(response.body);
}

function types(events) {
  return events.map((event) => event.type);
}

/** 注入固定时钟的运行时，事件与阈值都可预测。 */
function makeServer({ brain, presence } = {}) {
  const runtime = presence || new PresenceRuntime({ idleMs: IDLE_MS, awayMs: AWAY_MS, clock: () => T0 });
  const server = createFlandreServer({
    config: { ...BASE_CONFIG },
    brain: brain || { reply: async () => ({ text: '收到' }) },
    humanizer: new Humanizer({ enabled: false }),
    port: PORT,
    presence: runtime,
  });
  assert.equal(server.listening, false, '测试不得真正监听端口');
  return { server, presence: runtime };
}

test('presence endpoint settles activity, idle, return and host-offline transitions', async () => {
  const { server } = makeServer();

  const first = await postPresence(server, { kind: 'activity', at: T0 });
  assert.equal(first.status, 200);
  const entered = parse(first);
  assert.equal(entered.ok, true);
  assert.equal(entered.state, 'present');
  assert.deepEqual(types(entered.events), ['presence.entered']);
  assert.equal(entered.events[0].previousState, 'unknown');
  assert.equal(entered.events[0].at, new Date(T0).toISOString());

  // 重复活动：不重复 entered，也不重复返回同一条事件。
  const repeated = parse(await postPresence(server, { kind: 'activity', at: T0 + 1_000 }));
  assert.deepEqual(repeated.events, []);
  assert.equal(repeated.state, 'present');

  // 心跳推进时间：idle 阈值到期 → presence.idle（心跳本身不算活动）。
  const idle = parse(await postPresence(server, { kind: 'heartbeat', at: T0 + 1_000 + IDLE_MS }));
  assert.deepEqual(types(idle.events), ['presence.idle']);
  assert.equal(idle.state, 'idle');
  assert.equal(idle.events[0].inactiveMs, IDLE_MS);

  // 焦点回到页面 → returned（先 idle 后回来，绝不会凭空 returned）。
  const back = parse(await postPresence(server, { kind: 'focus', focused: true, at: T0 + 1_000 + IDLE_MS + 2_000 }));
  assert.deepEqual(types(back.events), ['presence.returned']);
  assert.equal(back.state, 'present');

  // 宿主离线 → away(host-offline)。
  const offline = parse(await postPresence(server, { kind: 'heartbeat', alive: false, at: T0 + 1_000 + IDLE_MS + 3_000 }));
  assert.deepEqual(types(offline.events), ['presence.away']);
  assert.equal(offline.events[0].reason, 'host-offline');
  assert.equal(offline.state, 'away');
});

test('heartbeat settles the away threshold and never counts as user activity', async () => {
  const { server } = makeServer();
  await postPresence(server, { kind: 'activity', at: T0 });

  const away = parse(await postPresence(server, { kind: 'heartbeat', at: T0 + AWAY_MS }));
  assert.deepEqual(types(away.events), ['presence.away']);
  assert.equal(away.events[0].reason, 'away-threshold');
  assert.equal(away.state, 'away');

  // 恢复心跳本身不算回来：状态仍是 away，也不产生事件。
  const alive = parse(await postPresence(server, { kind: 'heartbeat', alive: true, at: T0 + AWAY_MS + 1_000 }));
  assert.deepEqual(alive.events, []);
  assert.equal(alive.state, 'away');
});

test('each presence event is returned at most once across responses', async () => {
  const { server } = makeServer();
  const seen = [];
  const steps = [
    { kind: 'activity', at: T0 },
    { kind: 'heartbeat', at: T0 + IDLE_MS },
    { kind: 'focus', focused: true, at: T0 + IDLE_MS + 1 },
    { kind: 'heartbeat', alive: false, at: T0 + IDLE_MS + 2 },
    { kind: 'activity', at: T0 + IDLE_MS + 3 },
  ];
  for (const step of steps) {
    const payload = parse(await postPresence(server, step));
    assert.equal(payload.ok, true);
    seen.push(...payload.events);
  }
  assert.deepEqual(types(seen), [
    'presence.entered',
    'presence.idle',
    'presence.returned',
    'presence.away',
    'presence.returned',
  ]);
  assert.equal(new Set(seen.map((event) => event.id)).size, seen.length, '事件 id 不得重复');

  // 再发一次，不会补发历史事件。
  const again = parse(await postPresence(server, { kind: 'activity', at: T0 + IDLE_MS + 4 }));
  assert.deepEqual(again.events, []);
  assert.equal(again.status.pendingEvents, 0);

  // 响应结构固定：ok / state / events / status，status 全是有限数字。
  assert.deepEqual(Object.keys(again).sort(), ['events', 'ok', 'state', 'status']);
  for (const [key, value] of Object.entries(again.status)) {
    assert.equal(typeof value, 'number', 'status.' + key + ' 必须是数字');
    assert.equal(Number.isFinite(value), true);
  }
});

test('malformed presence payloads get a safe 400 with a closed reason code', async () => {
  const { server, presence } = makeServer();
  const cases = [
    [{ kind: 'typing' }, 400, 'invalid-kind'],
    [{}, 400, 'invalid-kind'],
    [{ kind: 7 }, 400, 'invalid-kind'],
    [{ kind: 'activity', text: 'PRIVATE-BODY' }, 400, 'unknown-field'],
    [{ kind: 'activity', windowTitle: 'PRIVATE-TITLE' }, 400, 'unknown-field'],
    [{ kind: 'focus', active: true }, 400, 'kind-flag-mismatch'],
    [{ kind: 'activity', active: 'yes' }, 400, 'invalid-flag'],
    [{ kind: 'heartbeat', alive: 1 }, 400, 'invalid-flag'],
    [{ kind: 'activity', at: 'not-a-time' }, 400, 'invalid-time'],
    [{ kind: 'activity', at: true }, 400, 'invalid-time'],
    [[], 400, 'invalid-body'],
    [null, 400, 'invalid-body'],
    ['presence', 400, 'invalid-body'],
  ];
  for (const [payload, status, reason] of cases) {
    const response = await postPresence(server, payload);
    assert.equal(response.status, status, 'payload: ' + JSON.stringify(payload));
    const body = parse(response);
    assert.equal(body.ok, false);
    assert.equal(body.reason, reason);
    // 不回显请求方的原始取值。
    assert.equal(response.body.includes('PRIVATE-'), false);
    assert.equal(response.body.includes('not-a-time'), false);
  }

  // 非 JSON 请求体。
  const badJson = await invoke(server, { method: 'POST', url: '/api/presence', body: '{oops' });
  assert.equal(badJson.status, 400);
  assert.equal(parse(badJson).reason, 'invalid-json');

  // 超长请求体：2KB 上限，超出 413，不继续读。
  const huge = await invoke(server, {
    method: 'POST',
    url: '/api/presence',
    body: JSON.stringify({ kind: 'activity', at: T0, pad: 'x'.repeat(4096) }),
  });
  assert.equal(huge.status, 413);
  assert.equal(parse(huge).reason, 'body-too-large');

  // 被拒绝的请求既不改变状态，也不产生事件。
  assert.equal(presence.state, 'unknown');
  assert.equal(presence.pendingEventCount, 0);
  assert.equal(presence.stats.bridge.delivered, 0);
});

test('presence endpoint keeps the existing local-origin guard', async () => {
  const { server } = makeServer();

  const foreignHost = await postPresence(server, { kind: 'activity' }, { host: 'evil.example:8799' });
  assert.equal(foreignHost.status, 403);
  assert.match(foreignHost.body, /只允许本机访问/);

  const foreignOrigin = await postPresence(server, { kind: 'activity' }, { origin: 'http://evil.example' });
  assert.equal(foreignOrigin.status, 403);

  const wrongPort = await postPresence(server, { kind: 'activity' }, { host: '127.0.0.1:9999' });
  assert.equal(wrongPort.status, 403);

  // 同源请求照常工作。
  const localOrigin = await postPresence(server, { kind: 'activity', at: T0 }, { origin: `http://${HOST}` });
  assert.equal(localOrigin.status, 200);
  assert.equal(parse(localOrigin).state, 'present');

  // 该端点只接受 POST。
  const get = await invoke(server, { method: 'GET', url: '/api/presence' });
  assert.equal(get.status, 404);
});

test('successful chat marks local activity without changing the response contract', async () => {
  const { server, presence } = makeServer();
  const chat = await invoke(server, {
    method: 'POST',
    url: '/api/chat',
    body: JSON.stringify({ text: '你好', history: [] }),
  });
  assert.equal(chat.status, 200);
  const payload = parse(chat);
  assert.deepEqual(Object.keys(payload).sort(), ['parts', 'text'], '聊天响应字段保持不变');
  assert.equal(payload.text, '收到');
  assert.equal(presence.state, 'present');
  assert.equal(presence.lastActivityAt, new Date(T0).toISOString(), '只标记时间戳，使用注入时钟');

  // 聊天产生的 entered 在下一次在场请求里交付，且只交付一次。
  const heartbeat = parse(await postPresence(server, { kind: 'heartbeat' }));
  assert.deepEqual(types(heartbeat.events), ['presence.entered']);
  const second = parse(await postPresence(server, { kind: 'heartbeat' }));
  assert.deepEqual(second.events, []);
});

test('failed chat does not mark activity', async () => {
  const brain = { reply: async () => { throw new Error('model down'); } };
  const { server, presence } = makeServer({ brain });
  const chat = await invoke(server, {
    method: 'POST',
    url: '/api/chat',
    body: JSON.stringify({ text: '你好', history: [] }),
  });
  assert.equal(chat.status, 500);
  assert.equal(presence.state, 'unknown');
  assert.equal(presence.lastActivityAt, null);

  const heartbeat = parse(await postPresence(server, { kind: 'heartbeat', at: T0 }));
  assert.deepEqual(heartbeat.events, []);
  assert.equal(heartbeat.state, 'unknown');
});

test('server constructs a safe default presence runtime when none is supplied', async () => {
  const server = createFlandreServer({
    config: { ...BASE_CONFIG },
    brain: { reply: async () => ({ text: '收到' }) },
    humanizer: new Humanizer({ enabled: false }),
    port: PORT,
  });
  assert.equal(server.listening, false);

  const response = await postPresence(server, { kind: 'activity' });
  assert.equal(response.status, 200);
  const payload = parse(response);
  assert.equal(payload.ok, true);
  assert.equal(payload.state, 'present');
  assert.deepEqual(types(payload.events), ['presence.entered']);
  assert.equal(payload.status.idleMs, 5 * 60_000);
  assert.equal(payload.status.awayMs, 30 * 60_000);
});

test('presence request/response and snapshot stay content-blind', async () => {
  const { server, presence } = makeServer();
  const markers = [
    'PRIVATE-BODY',
    'PRIVATE-TITLE',
    'https://private.example.invalid/x',
    'PRIVATE-FILE.txt',
    'PRIVATE-CLIPBOARD',
    'PRIVATE-USER-ID',
  ];

  const ok = await postPresence(server, { kind: 'activity', at: T0 });
  assert.equal(ok.status, 200);

  // 夹带内容字段的请求一律 400，且响应不回显任何取值。
  const noisy = [
    { kind: 'activity', at: T0 + 1, text: markers[0] },
    { kind: 'focus', focused: false, at: T0 + 2, windowTitle: markers[1] },
    { kind: 'activity', at: T0 + 3, url: markers[2], files: [markers[3]] },
    { kind: 'heartbeat', alive: true, at: T0 + 4, clipboard: markers[4], userId: markers[5] },
  ];
  for (const payload of noisy) {
    const response = await postPresence(server, payload);
    assert.equal(response.status, 400);
    assert.equal(parse(response).reason, 'unknown-field');
    for (const marker of markers) {
      assert.equal(response.body.includes(marker), false, '响应不得回显 ' + marker);
    }
  }

  // 事件字段封闭：只可能带状态机定义的那几个键。
  const payload = parse(ok);
  assert.deepEqual(Object.keys(payload).sort(), ['events', 'ok', 'state', 'status']);
  const allowedEventFields = ['at', 'id', 'inactiveMs', 'previousState', 'reason', 'sequence', 'state', 'type'];
  for (const event of payload.events) {
    for (const key of Object.keys(event)) {
      assert.equal(allowedEventFields.includes(key), true, '未知事件字段 ' + key);
    }
  }

  // 注入的运行时快照只保留状态与时间戳。
  const snapshot = presence.snapshot();
  const blob = JSON.stringify(snapshot);
  for (const marker of markers) assert.equal(blob.includes(marker), false, '快照不得含 ' + marker);
  assert.equal(snapshot.privacy.contentBlind, true);
  assert.equal(snapshot.privacy.network, false);
  assert.equal(presence.privacy.neverStores.includes('message text'), true);
  assert.equal(presence.privacy.neverStores.includes('user identifiers'), true);
});

test('a caller-supplied runtime sink sees each event once, like the HTTP response', async () => {
  const seen = [];
  const runtime = new PresenceRuntime({
    idleMs: IDLE_MS,
    awayMs: AWAY_MS,
    clock: () => T0,
    onEvent: (event) => seen.push(event),
  });
  const { server } = makeServer({ presence: runtime });

  const first = parse(await postPresence(server, { kind: 'activity', at: T0 }));
  assert.deepEqual(types(seen), ['presence.entered']);
  assert.deepEqual(types(first.events), ['presence.entered']);

  const second = parse(await postPresence(server, { kind: 'heartbeat', at: T0 + 1 }));
  assert.equal(seen.length, 1);
  assert.deepEqual(second.events, []);
});

test('/api/config is unchanged and does not advertise presence internals', async () => {
  const { server } = makeServer();
  const response = await invoke(server, { method: 'GET', url: '/api/config' });
  assert.equal(response.status, 200);
  const payload = parse(response);
  assert.deepEqual(Object.keys(payload).sort(), ['baseUrl', 'error', 'memoryRetrieval', 'model', 'ready']);
  assert.equal(payload.memoryRetrieval, 'off');
  assert.equal(response.body.includes('presence'), false);
  assert.equal(response.body.includes('onEvent'), false);
});

test('index.html sends only allowlisted, content-blind presence signals', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal(html.includes("'/api/presence'"), true);
  assert.equal(html.includes('visibilitychange'), true);
  assert.equal(html.includes('presenceHeartbeatMs'), true);

  // 只截取在场信号那一段，检查没有把内容塞进 payload。
  const start = html.indexOf('// ── 本地在场信号');
  assert.ok(start > 0, 'index.html 应包含在场信号段');
  const block = html.slice(start);
  for (const forbidden of ['input.value', 'document.title', 'location.href', 'navigator.clipboard',
    'localStorage', 'history[', 'screenshot', 'innerText', 'textContent']) {
    assert.equal(block.includes(forbidden), false, '在场信号段不得读取 ' + forbidden);
  }
  // 浏览器侧只使用白名单里的 kind 与布尔字段。
  for (const kind of Object.keys(PRESENCE_KINDS)) {
    assert.equal(block.includes("'" + kind + "'"), true, '缺少 kind: ' + kind);
  }
  for (const flagName of Object.values(PRESENCE_KINDS)) {
    assert.equal(block.includes("'" + flagName + "'"), true, '缺少布尔字段: ' + flagName);
  }
});
