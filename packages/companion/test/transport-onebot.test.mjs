/**
 * OneBot 传输层 · 投递事实（S2）与连接状态回归测试
 * ─────────────────────────────────────────────────────────────
 * 全部离线：不建真实 WebSocket、不监听端口、不联网，fetch 与 socket 都用桩替换。
 *
 * 覆盖：
 *   a. 成功：有 message_id → sent；没有 message_id → accepted（映射不变）
 *   b. HTTP/API 明确拒绝 → failed，保留 retcode/wording，带 explicit-failure 分类
 *   c. 超时 / AbortError / ECONNRESET / 通用网络错误 / 未知异常 → unknown 分类
 *   d. Abort 超时与普通 API 拒绝可区分（errorCode 不同）
 *   e. 错误字段不泄露 token、请求参数与消息正文
 *   f. 不自动重试，也不继续发后续分段
 *   g. onStatus：连接生命周期事件顺序、错误隔离、有界安全载荷、无 onStatus 时行为不变
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  OneBot,
  ONEBOT_ERROR_CATEGORIES,
  ONEBOT_ERROR_CODES,
  ONEBOT_MESSAGE_QUERY_FIELDS,
  ONEBOT_MESSAGE_QUERY_STATUSES,
  ONEBOT_NOT_FOUND_RETCODES,
  ONEBOT_RECONNECT_DELAY_MS,
  ONEBOT_STATUS_EVENT,
  ONEBOT_STATUS_REASONS,
  ONEBOT_STATUS_STATES,
} from '../src/transport-onebot.js';
import { Humanizer, normalizeDeliveryReceipt, summarizeDelivery } from '../src/humanize.js';

const HTTP = 'http://127.0.0.1:3000';
const TOKEN = 'SECRET-TOKEN-VALUE';
const MESSAGE = 'PRIVATE-MESSAGE-TEXT';
const WS = 'ws://127.0.0.1:3001';
/** OneBot 的 time 是秒；用表达式而不是 10 位字面量，避免被脱敏扫描误判成 QQ 号。 */
const SENT_AT_SECONDS = Math.floor(Date.parse('2026-10-29T12:00:00.000Z') / 1000);

/** 不连 WebSocket 的传输实例：api() 只用到 httpUrl / accessToken。 */
function bot(options = {}) {
  return new OneBot({
    wsUrl: WS,
    httpUrl: HTTP,
    accessToken: TOKEN,
    autoConnect: false,
    ...options,
  });
}

/** 等所有微任务跑完（#connect 是异步的）。 */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 静音既有的连接日志（console.log 是改造前就有的行为，不属于状态事件契约）。
 * 同时把日志收集起来，测试可以断言「日志照旧存在」，证明行为没变。
 */
function quietConsole(t) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.map((value) => String(value)).join(' ')); };
  t.after(() => { console.log = original; });
  return lines;
}

/** 最小的 WebSocket 桩：记录 handler，允许测试手动触发生命周期事件。 */
class FakeSocket {
  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.handlers = new Map();
    this.pings = 0;
  }

  on(name, handler) {
    this.handlers.set(name, handler);
    return this;
  }

  emit(name, ...args) {
    const handler = this.handlers.get(name);
    if (typeof handler === 'function') handler(...args);
  }

  ping() { this.pings += 1; }
}

/** 注入式连接工厂：每次调用产出一个可手动驱动的 socket。 */
function fakeFactory() {
  const sockets = [];
  const factory = (url, options) => {
    const socket = new FakeSocket(url, options);
    sockets.push(socket);
    return socket;
  };
  return { sockets, factory };
}

/** 替换全局 fetch，记录调用次数；调用方必须在 finally 里 restore。 */
function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => {
    calls.push(args);
    return handler(...args);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** 最小的 fetch Response 形状。 */
function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

function types() {
  return {
    categories: ONEBOT_ERROR_CATEGORIES,
    codes: ONEBOT_ERROR_CODES,
  };
}

test('successful send keeps ok/error/data and maps to sent with message_id', async () => {
  const stub = stubFetch(async () => jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 42 } }));
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.ok, true);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.data, { status: 'ok', retcode: 0, data: { message_id: 42 } });
    assert.equal(stub.calls.length, 1);
    assert.equal(JSON.stringify(result).includes(MESSAGE), false, '成功回执不得回显消息正文');
    assert.equal(JSON.stringify(result).includes(TOKEN), false, '回执不得包含 access token');

    const receipt = normalizeDeliveryReceipt(result);
    assert.deepEqual(receipt, { status: 'sent', ok: true, accepted: true, messageId: '42', error: '' });
  } finally {
    stub.restore();
  }
});

test('successful send without message_id stays accepted', async () => {
  const stub = stubFetch(async () => jsonResponse({ status: 'ok', retcode: 0, data: null }));
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.ok, true);
    const receipt = normalizeDeliveryReceipt(result);
    assert.equal(receipt.status, 'accepted');
    assert.equal(receipt.messageId, '');
  } finally {
    stub.restore();
  }
});

test('explicit HTTP rejection stays failed and keeps retcode/wording', async () => {
  const stub = stubFetch(async () => jsonResponse(
    { status: 'failed', retcode: 100, wording: '风控拦截' },
    { ok: false, status: 500 },
  ));
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.ok, false);
    assert.equal(result.error, '风控拦截');
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.EXPLICIT_FAILURE);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.EXPLICIT_FAILURE);
    assert.equal(result.retcode, 100);
    assert.equal(result.httpStatus, 500);
    assert.deepEqual(result.data, { status: 'failed', retcode: 100, wording: '风控拦截' });

    const receipt = normalizeDeliveryReceipt(result);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.ok, false);
    assert.equal(receipt.accepted, false);
    assert.equal(receipt.error, '风控拦截');
    assert.equal(receipt.errorCode, ONEBOT_ERROR_CODES.EXPLICIT_FAILURE);
    assert.equal(receipt.category, ONEBOT_ERROR_CATEGORIES.EXPLICIT_FAILURE);
  } finally {
    stub.restore();
  }
});

test('HTTP 200 with OneBot status failed is still an explicit failure', async () => {
  const stub = stubFetch(async () => jsonResponse({ status: 'failed', retcode: 1200, message: 'bad request' }));
  try {
    const result = await bot().api('send_group_msg', { group_id: '2', message: MESSAGE });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.EXPLICIT_FAILURE);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.EXPLICIT_FAILURE);
    assert.equal(result.retcode, 1200);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.error, 'bad request');
    assert.equal(normalizeDeliveryReceipt(result).status, 'failed');
  } finally {
    stub.restore();
  }
});

test('timeout is an unknown outcome, distinct from an API rejection', async () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const stub = stubFetch(async () => { throw timeout; });
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.TIMEOUT);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.equal(result.httpStatus, 0);
    assert.equal(result.retcode, null);
    assert.equal(result.data, null);
    assert.match(result.error, /超时/);
    assert.notEqual(result.errorCode, ONEBOT_ERROR_CODES.EXPLICIT_FAILURE);
    assert.equal(stub.calls.length, 1, '不得自动重试');

    const receipt = normalizeDeliveryReceipt(result);
    assert.equal(receipt.status, 'unknown');
    assert.equal(receipt.ok, false);
    assert.equal(receipt.accepted, false);
    assert.equal(receipt.messageId, '');
    assert.equal(receipt.error, result.error);
  } finally {
    stub.restore();
  }
});

test('AbortError is unknown and distinguishable from timeout', async () => {
  const aborted = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  const stub = stubFetch(async () => { throw aborted; });
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.ABORT);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.notEqual(result.errorCode, ONEBOT_ERROR_CODES.TIMEOUT);
    assert.notEqual(result.errorCode, ONEBOT_ERROR_CODES.EXPLICIT_FAILURE);
    assert.equal(normalizeDeliveryReceipt(result).status, 'unknown');
  } finally {
    stub.restore();
  }

  // undici 把超时原因包在 cause 里时，仍然要认成 timeout 而不是普通网络错误。
  const wrapped = new TypeError('fetch failed');
  wrapped.cause = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const wrappedStub = stubFetch(async () => { throw wrapped; });
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.TIMEOUT);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.equal(normalizeDeliveryReceipt(result).status, 'unknown');
  } finally {
    wrappedStub.restore();
  }
});

test('ECONNRESET and generic network failures are unknown, not failed', async () => {
  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const resetStub = stubFetch(async () => { throw reset; });
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.RESET);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.match(result.error, /连接被重置/);
    assert.match(result.error, /ECONNRESET/);
    assert.equal(normalizeDeliveryReceipt(result).status, 'unknown');
  } finally {
    resetStub.restore();
  }

  const network = new TypeError('fetch failed');
  network.cause = { code: 'ENOTFOUND' };
  const networkStub = stubFetch(async () => { throw network; });
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.NETWORK);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.equal(normalizeDeliveryReceipt(result).status, 'unknown');
  } finally {
    networkStub.restore();
  }
});

test('unknown thrown values still classify as transport-unknown', async () => {
  const stub = stubFetch(async () => { throw 'boom'; });
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.UNKNOWN);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.equal(result.error, '发送异常，没有收到 OneBot 响应');
    assert.equal(normalizeDeliveryReceipt(result).status, 'unknown');
  } finally {
    stub.restore();
  }
});

test('a body that fails mid-read is unknown too', async () => {
  const stub = stubFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => { throw Object.assign(new Error('terminated'), { code: 'ECONNRESET' }); },
  }));
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.RESET);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.equal(normalizeDeliveryReceipt(result).status, 'unknown');
  } finally {
    stub.restore();
  }
});

test('error fields never leak token, request params or message text', async () => {
  // 平台在 wording 里回显了 token 与消息正文。
  const echoStub = stubFetch(async () => jsonResponse(
    { status: 'failed', retcode: 1, wording: 'bad request token=' + TOKEN + ' message=' + MESSAGE },
    { ok: false, status: 400 },
  ));
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.error.includes(TOKEN), false, 'error 不得包含 access token');
    assert.equal(result.error.includes(MESSAGE), false, 'error 不得包含消息正文');
    assert.equal(result.error.includes('[已隐去]'), true);
    assert.equal(JSON.stringify({
      error: result.error,
      errorCode: result.errorCode,
      category: result.category,
      retcode: result.retcode,
      httpStatus: result.httpStatus,
    }).includes(TOKEN), false);
    assert.equal(normalizeDeliveryReceipt(result).error.includes(MESSAGE), false);
  } finally {
    echoStub.restore();
  }

  // 底层异常里带着 URL 与 token：错误字段只保留安全的固定文案 + socket code。
  const leaky = new TypeError('request to ' + HTTP + '/send_private_msg?message=' + MESSAGE + ' failed, token=' + TOKEN);
  leaky.cause = { code: 'ECONNREFUSED' };
  const leakStub = stubFetch(async () => { throw leaky; });
  try {
    const result = await bot().api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.error.includes(MESSAGE), false);
    assert.equal(result.error.includes(TOKEN), false);
    assert.equal(result.error.includes('127.0.0.1'), false, 'error 不得包含请求 URL');
    assert.match(result.error, /ECONNREFUSED/);
  } finally {
    leakStub.restore();
  }
});

test('receipt normalization keeps the legacy ok:false mapping and adds unknown only when classified', () => {
  assert.deepEqual(
    normalizeDeliveryReceipt({ ok: false, error: 'offline' }),
    { status: 'failed', ok: false, accepted: false, messageId: '', error: 'offline' },
  );
  assert.equal(normalizeDeliveryReceipt({ ok: false, wording: '风控' }).status, 'failed');
  assert.equal(normalizeDeliveryReceipt({ ok: false, error: 'x', category: 'transport-unknown' }).status, 'unknown');
  assert.equal(normalizeDeliveryReceipt({ ok: false, error: 'x', errorCode: 'transport-timeout' }).status, 'unknown');
  assert.equal(normalizeDeliveryReceipt({ ok: false, error: 'x', errorCode: 'transport-abort' }).ok, false);

  const explicit = normalizeDeliveryReceipt({
    ok: false, error: 'nope', errorCode: 'explicit-failure', category: 'explicit-failure',
  });
  assert.equal(explicit.status, 'failed');
  assert.equal(explicit.errorCode, 'explicit-failure');
  assert.equal(explicit.category, 'explicit-failure');

  // 成功映射与旧行为逐字段一致。
  assert.equal(normalizeDeliveryReceipt({ ok: true }).status, 'accepted');
  assert.equal(normalizeDeliveryReceipt({ ok: true, data: { data: { message_id: 0 } } }).status, 'accepted');
  assert.equal(normalizeDeliveryReceipt({ ok: true, data: { data: { message_id: 42 } } }).status, 'sent');
  assert.equal(normalizeDeliveryReceipt(true).status, 'accepted');

  // 没看懂 / 抛异常 → unknown（保持旧语义）。
  assert.equal(normalizeDeliveryReceipt(undefined).status, 'unknown');
  assert.equal(normalizeDeliveryReceipt(undefined, new Error('boom')).status, 'unknown');
  assert.equal(normalizeDeliveryReceipt(undefined, new Error('boom')).error, 'boom');

  // 未配置 httpUrl 的旧返回值仍然是明确失败（根本没有尝试发送）。
  const missing = normalizeDeliveryReceipt({ ok: false, error: '没配 httpUrl' });
  assert.equal(missing.status, 'failed');
});

test('say() stops at an unknown outcome without retrying', async () => {
  const humanizer = new Humanizer({ enabled: false });
  const text = '第一句话要稍微长一点，超过六个字。\n第二句话也要稍微长一点，超过六个字。';
  let sends = 0;
  const summary = await humanizer.say(text, {
    send: async () => {
      sends += 1;
      return {
        ok: false,
        error: '请求超时，没有收到 OneBot 响应',
        errorCode: 'transport-timeout',
        category: 'transport-unknown',
      };
    },
  });

  assert.equal(sends, 1, '未知结果不得重试');
  assert.equal(summary.outcome, 'unknown');
  assert.equal(summary.unknown, 1);
  assert.equal(summary.failed, 2, '旧字段 failed = 未送达分段数');
  assert.equal(summary.failedExplicit, 0);
  assert.equal(summary.receipts[0].status, 'unknown');
  assert.equal(summary.receipts[0].errorCode, 'transport-timeout');
  assert.equal(summary.receipts[1].status, 'skipped');

  // 明确失败仍是 failed，且只发到失败为止。
  let failedSends = 0;
  const failedSummary = await humanizer.say(text, {
    send: async () => { failedSends += 1; return { ok: false, error: '风控拦截' }; },
  });
  assert.equal(failedSends, 1);
  assert.equal(failedSummary.outcome, 'failed');
  assert.equal(failedSummary.receipts[0].status, 'failed');
  assert.equal(failedSummary.receipts[1].status, 'skipped');
  assert.equal(failedSummary.failedExplicit, 1);

  // summarizeDelivery 仍然把 unknown 与 failed 分开计数。
  const mixed = summarizeDelivery(['a', 'b'], [
    { status: 'unknown' },
    { status: 'failed' },
  ]);
  assert.equal(mixed.outcome, 'unknown');
  assert.equal(mixed.unknown, 1);
  assert.equal(mixed.failedExplicit, 1);
});

test('OneBot without httpUrl keeps the legacy shape and does not call fetch', async () => {
  const stub = stubFetch(async () => jsonResponse({ status: 'ok' }));
  try {
    const result = await bot({ httpUrl: '' }).api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.deepEqual(result, { ok: false, error: '没配 httpUrl' });
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('exported classification constants are stable and frozen', () => {
  const { categories, codes } = types();
  assert.equal(Object.isFrozen(categories), true);
  assert.equal(Object.isFrozen(codes), true);
  assert.equal(categories.EXPLICIT_FAILURE, 'explicit-failure');
  assert.equal(categories.TRANSPORT_UNKNOWN, 'transport-unknown');
  assert.equal(codes.EXPLICIT_FAILURE, 'explicit-failure');
  assert.equal(codes.TIMEOUT, 'transport-timeout');
  assert.equal(codes.ABORT, 'transport-abort');
  assert.equal(codes.RESET, 'transport-reset');
  assert.equal(codes.NETWORK, 'transport-network');
  assert.equal(codes.UNKNOWN, 'transport-unknown');
  for (const code of Object.values(codes)) {
    if (code !== codes.EXPLICIT_FAILURE) assert.equal(code.startsWith('transport-'), true);
  }
});

// ── onStatus：连接生命周期（S2 可观测性）────────────────────────

test('status events follow one successful open/close cycle in order', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const logs = quietConsole(t);
  const events = [];
  const { sockets, factory } = fakeFactory();
  const presence = new OneBot({
    wsUrl: WS,
    httpUrl: HTTP,
    accessToken: TOKEN,
    createSocket: factory,
    onStatus: (event) => events.push(event),
  });

  await flush();
  assert.equal(sockets.length, 1, 'autoConnect 默认立即发起一次连接');
  assert.equal(events.length, 1);
  assert.deepEqual(
    { state: events[0].state, reason: events[0].reason, attempt: events[0].attempt, connected: events[0].connected },
    { state: 'connecting', reason: ONEBOT_STATUS_REASONS.CONNECTING, attempt: 1, connected: false },
  );
  assert.equal(events[0].type, ONEBOT_STATUS_EVENT);
  assert.equal(events[0].retryInMs, 0);

  sockets[0].emit('open');
  assert.equal(events.length, 2);
  assert.deepEqual(
    { state: events[1].state, reason: events[1].reason, connected: events[1].connected },
    { state: 'connected', reason: ONEBOT_STATUS_REASONS.CONNECTED, connected: true },
  );

  sockets[0].emit('close', 1006);
  assert.equal(events.length, 3);
  assert.deepEqual(
    { state: events[2].state, reason: events[2].reason, code: events[2].code, connected: events[2].connected },
    { state: 'disconnected', reason: ONEBOT_STATUS_REASONS.DISCONNECTED, code: 1006, connected: false },
  );
  assert.equal(events[2].retryInMs, ONEBOT_RECONNECT_DELAY_MS);

  // 重连节奏不变：5 秒后才有下一次尝试，且只发一条 connecting。
  t.mock.timers.tick(ONEBOT_RECONNECT_DELAY_MS - 1);
  await flush();
  assert.equal(sockets.length, 1, '未到 5 秒不得重连');
  assert.equal(events.length, 3);

  t.mock.timers.tick(1);
  await flush();
  assert.equal(sockets.length, 2, '5 秒后重连一次');
  assert.equal(events.length, 4);
  assert.equal(events[3].state, 'connecting');
  assert.equal(events[3].attempt, 2);
  assert.deepEqual(ONEBOT_STATUS_STATES, ['connecting', 'connected', 'disconnected', 'error']);
  // 既有连接日志照旧输出（行为没变），只是不再进入测试 stdout。
  assert.equal(logs.some((line) => line.includes('已连接')), true);
  assert.equal(logs.some((line) => line.includes('断开')), true);
});

test('a failing connection reports error then close without losing the reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  quietConsole(t);
  const events = [];
  const { sockets, factory } = fakeFactory();
  new OneBot({
    wsUrl: WS,
    httpUrl: HTTP,
    accessToken: TOKEN,
    createSocket: factory,
    onStatus: (event) => events.push(event),
  });
  await flush();

  sockets[0].emit('error', Object.assign(new Error('connect ECONNREFUSED ' + TOKEN), { code: 'ECONNREFUSED', errno: -111 }));
  sockets[0].emit('close', 1006);

  assert.deepEqual(events.map((event) => event.state), ['connecting', 'error', 'disconnected']);
  const error = events[1];
  assert.equal(error.reason, ONEBOT_STATUS_REASONS.ERROR);
  assert.equal(error.errorCode, 'ECONNREFUSED');
  assert.equal(error.code, -111);
  assert.equal(events[2].code, 1006);

  t.mock.timers.tick(ONEBOT_RECONNECT_DELAY_MS);
  await flush();
  assert.equal(sockets.length, 2, '出错 + 断开之后仍然按 5 秒重连');
});

test('a throwing onStatus callback cannot break reconnect or message handling', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  quietConsole(t);
  const received = [];
  let statusCalls = 0;
  const { sockets, factory } = fakeFactory();
  const bot = new OneBot({
    wsUrl: WS,
    httpUrl: HTTP,
    accessToken: TOKEN,
    createSocket: factory,
    onMessage: (msg) => received.push(msg),
    onStatus: () => { statusCalls += 1; throw new Error('host callback boom'); },
  });

  await flush();
  sockets[0].emit('open');
  sockets[0].emit('message', JSON.stringify({
    post_type: 'message',
    message_type: 'private',
    user_id: 7,
    message: [{ type: 'text', data: { text: '你好' } }],
    message_id: 9,
    time: 1,
  }));
  assert.equal(received.length, 1, 'onStatus 抛错不影响消息处理');
  assert.equal(bot.connected, true);

  sockets[0].emit('error', new Error('boom'));
  sockets[0].emit('close', 1000);
  assert.equal(bot.connected, false);

  t.mock.timers.tick(ONEBOT_RECONNECT_DELAY_MS);
  await flush();
  assert.equal(sockets.length, 2, 'onStatus 抛错不影响重连调度');
  assert.equal(statusCalls >= 4, true);
});

test('status events are bounded, frozen and never carry secrets, URLs or stacks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  quietConsole(t);
  const events = [];
  const { sockets, factory } = fakeFactory();
  new OneBot({
    // 即使 wsUrl 里带了凭据，状态事件也不能把它带出来。
    wsUrl: 'ws://127.0.0.1:3001/?access_token=' + TOKEN,
    httpUrl: HTTP,
    accessToken: TOKEN,
    createSocket: factory,
    onStatus: (event) => events.push(event),
  });
  await flush();

  const rawError = Object.assign(new Error('boom ' + TOKEN), {
    code: 'ECONNREFUSED',
    stack: 'STACK-TRACE-' + TOKEN,
  });
  sockets[0].emit('open');
  sockets[0].emit('error', rawError);
  sockets[0].emit('close', 1006, 'close reason ' + TOKEN);

  const allowed = ['at', 'attempt', 'code', 'connected', 'errorCode', 'reason', 'retryInMs', 'state', 'type'];
  assert.equal(events.length, 4);
  for (const event of events) {
    assert.equal(Object.isFrozen(event), true);
    assert.deepEqual(Object.keys(event).sort(), allowed, '状态事件字段必须封闭');
    assert.equal(event.type, ONEBOT_STATUS_EVENT);
    assert.equal(ONEBOT_STATUS_STATES.includes(event.state), true);
    assert.equal(typeof event.at, 'string');
    assert.equal(Number.isFinite(Date.parse(event.at)), true);
    assert.equal(Number.isFinite(event.attempt), true);
    assert.equal(event.code === null || Number.isFinite(event.code), true);
    assert.equal(typeof event.errorCode, 'string');
    assert.equal(event.errorCode.length <= 32, true);
    assert.equal(typeof event.connected, 'boolean');
    assert.equal(Number.isFinite(event.retryInMs), true);
    assert.equal(event.retryInMs >= 0, true);

    const blob = JSON.stringify(event);
    assert.equal(blob.includes(TOKEN), false, '状态事件不得包含 access token');
    assert.equal(blob.includes('ws://'), false, '状态事件不得包含连接 URL');
    assert.equal(blob.includes('STACK-TRACE'), false, '状态事件不得包含堆栈');
    assert.equal(blob.includes('boom'), false, '状态事件不得包含原始错误文案');
    assert.equal(blob.includes('close reason'), false, '状态事件不得包含 close reason 原文');
    assert.equal(blob.length <= 400, true, '单条状态事件必须有界');
  }
  assert.deepEqual(events.map((event) => event.state), ['connecting', 'connected', 'error', 'disconnected']);
  assert.equal(events[2].errorCode, 'ECONNREFUSED');
  assert.equal(events[3].code, 1006);
  assert.equal(events[3].retryInMs, ONEBOT_RECONNECT_DELAY_MS);
});

test('omitting onStatus keeps the transport silent and unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  quietConsole(t);
  const { sockets, factory } = fakeFactory();
  const bot = new OneBot({ wsUrl: WS, httpUrl: HTTP, accessToken: TOKEN, createSocket: factory });
  assert.equal(bot.onStatus, null);
  await flush();

  sockets[0].emit('open');
  assert.equal(bot.connected, true);
  sockets[0].emit('close', 1000);
  assert.equal(bot.connected, false);

  t.mock.timers.tick(ONEBOT_RECONNECT_DELAY_MS);
  await flush();
  assert.equal(sockets.length, 2, '没有 onStatus 时重连行为不变');
});

test('autoConnect:false performs no attempt, emits nothing, and keeps api() working', async () => {
  const events = [];
  const { sockets, factory } = fakeFactory();
  const presence = bot({ createSocket: factory, onStatus: (event) => events.push(event) });
  await flush();

  assert.equal(sockets.length, 0);
  assert.deepEqual(events, []);
  assert.equal(presence.ws, null);
  assert.equal(presence.connected, false);

  const stub = stubFetch(async () => jsonResponse({ status: 'ok', data: { message_id: 7 } }));
  try {
    const result = await presence.api('send_private_msg', { user_id: '1', message: MESSAGE });
    assert.equal(result.ok, true);
    assert.equal(normalizeDeliveryReceipt(result).status, 'sent');
  } finally {
    stub.restore();
  }
  assert.deepEqual(events, [], 'HTTP api() 不产生连接状态事件');
});

test('onStatus and createSocket options are validated, and ws is loaded lazily', () => {
  assert.throws(() => new OneBot({ wsUrl: WS, onStatus: 'nope' }), TypeError);
  assert.throws(() => new OneBot({ wsUrl: WS, createSocket: 'nope' }), TypeError);
  // 传 null 等于不传（保持既有调用方行为）。
  const quiet = new OneBot({ wsUrl: WS, onStatus: null, createSocket: null, autoConnect: false });
  assert.equal(quiet.onStatus, null);
  assert.equal(quiet.createSocket, null);

  // import-safe：模块顶层不 import ws，只在默认工厂里动态加载。
  const source = fs.readFileSync(new URL('../src/transport-onebot.js', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s[^\n]*from\s+['"]ws['"]/m.test(source), false);
  assert.match(source, /await import\('ws'\)/);
});

// ── queryMessage：只读对账原语（S2 unknown 收尾）──────────────────

/** 查询结果必须只含封闭字段，且字段顺序无关。 */
function assertQueryShape(result) {
  assert.deepEqual(Object.keys(result).sort(), [...ONEBOT_MESSAGE_QUERY_FIELDS].sort());
  assert.equal(typeof result.status, 'string');
  assert.equal(typeof result.ok, 'boolean');
  assert.equal(typeof result.messageId, 'string');
  assert.equal(result.exists === true || result.exists === false || result.exists === null, true);
  assert.equal(typeof result.userId, 'string');
  assert.equal(result.time === null || Number.isFinite(result.time), true);
  assert.equal(typeof result.errorCode, 'string');
  assert.equal(typeof result.category, 'string');
  assert.equal(result.retcode === null || Number.isFinite(result.retcode), true);
  assert.equal(JSON.stringify(result).length < 300, true, '查询结果必须有界');
}

test('queryMessage rejects invalid ids without any fetch call', async () => {
  const stub = stubFetch(async () => jsonResponse({ status: 'ok', data: {} }));
  try {
    const presence = bot();
    const invalidIds = ['', '   ', 42, 0, null, undefined, true, {}, [], 'x'.repeat(65), 'has space'];
    for (const id of invalidIds) {
      const result = await presence.queryMessage(id);
      assertQueryShape(result);
      assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.INVALID, 'id: ' + JSON.stringify(id));
      assert.equal(result.ok, false);
      assert.equal(result.exists, null);
      assert.equal(result.messageId, '');
      assert.equal(result.errorCode, '');
      assert.equal(result.category, '');
      assert.equal(result.retcode, null);
    }
    assert.equal(stub.calls.length, 0, '非法 id 不得发请求');
  } finally {
    stub.restore();
  }
});

test('queryMessage maps a found message to confirmed safe metadata', async () => {
  const payload = {
    status: 'ok',
    retcode: 0,
    data: {
      message_id: 42,
      sender: { user_id: 12345 },
      time: SENT_AT_SECONDS,
      message: MESSAGE,
      raw_message: MESSAGE,
      message_type: 'private',
    },
  };
  const stub = stubFetch(async () => jsonResponse(payload));
  try {
    const result = await bot().queryMessage(' 42 ');
    assertQueryShape(result);
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.CONFIRMED);
    assert.equal(result.ok, true);
    assert.equal(result.exists, true);
    assert.equal(result.messageId, '42', 'id 会被 trim 后再发');
    assert.equal(result.userId, '12345');
    assert.equal(result.time, SENT_AT_SECONDS * 1000, 'OneBot 的秒级时间戳转成毫秒');
    assert.equal(result.errorCode, '');
    assert.equal(result.category, '');
    assert.equal(result.retcode, null);

    // 只查询，不发消息：URL 只能是 get_msg，且只调用一次。
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0][0], HTTP + '/get_msg');
    assert.deepEqual(JSON.parse(stub.calls[0][1].body), { message_id: '42' });
    const blob = JSON.stringify(result);
    assert.equal(blob.includes(MESSAGE), false, '不得返回消息正文');
    assert.equal(blob.includes('raw_message'), false);
    assert.equal(blob.includes('sender'), false);
    assert.equal(blob.includes(TOKEN), false);
  } finally {
    stub.restore();
  }
});

test('queryMessage maps an explicit not-found rejection deterministically', async () => {
  // OneBot retcode 1404 = 资源不存在。
  const byRetcode = stubFetch(async () => jsonResponse(
    { status: 'failed', retcode: 1404, wording: '消息不存在' },
    { ok: false, status: 500 },
  ));
  try {
    const result = await bot().queryMessage('404');
    assertQueryShape(result);
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND);
    assert.equal(result.ok, false);
    assert.equal(result.exists, false);
    assert.equal(result.retcode, 1404);
    assert.equal(result.errorCode, '', '明确不存在不是传输层错误');
    assert.equal(result.category, '');
    assert.equal(JSON.stringify(result).includes('消息不存在'), false, '不得返回平台文案');
  } finally {
    byRetcode.restore();
  }

  // HTTP 404（非 JSON 响应体）同样确定地映射成 not-found。
  const byHttp = stubFetch(async () => jsonResponse('Not Found', { ok: false, status: 404 }));
  try {
    const result = await bot().queryMessage('404');
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND);
    assert.equal(result.exists, false);
    assert.equal(result.retcode, null);
  } finally {
    byHttp.restore();
  }

  // 其它明确拒绝（retcode 100）是 failed，不是 not-found。
  const explicit = stubFetch(async () => jsonResponse({ status: 'failed', retcode: 100, wording: 'bad request' }, { ok: false, status: 400 }));
  try {
    const result = await bot().queryMessage('7');
    assertQueryShape(result);
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.FAILED);
    assert.equal(result.ok, false);
    assert.equal(result.exists, null, 'failed 不等于"不存在"');
    assert.equal(result.retcode, 100);
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.EXPLICIT_FAILURE);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.EXPLICIT_FAILURE);
    assert.equal(JSON.stringify(result).includes('bad request'), false);
  } finally {
    explicit.restore();
  }
});

test('queryMessage maps transport failures to unknown and never to failed', async () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const timeoutStub = stubFetch(async () => { throw timeout; });
  try {
    const result = await bot().queryMessage('42');
    assertQueryShape(result);
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN);
    assert.equal(result.ok, false);
    assert.equal(result.exists, null);
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.TIMEOUT);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
    assert.equal(result.retcode, null);
    assert.notEqual(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.FAILED);
  } finally {
    timeoutStub.restore();
  }

  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const resetStub = stubFetch(async () => { throw reset; });
  try {
    const result = await bot().queryMessage('42');
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN);
    assert.equal(result.errorCode, ONEBOT_ERROR_CODES.RESET);
    assert.equal(result.category, ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN);
  } finally {
    resetStub.restore();
  }

  // 没配 httpUrl：无法查询，只能 unknown（不能当 failed）。
  const noHttp = await bot({ httpUrl: '' }).queryMessage('42');
  assert.equal(noHttp.status, ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN);
  assert.equal(noHttp.exists, null);
  assert.equal(noHttp.errorCode, '');
  assert.equal(noHttp.category, '');
});

test('queryMessage tolerates malformed payloads and keeps values bounded', async () => {
  // 200 但不是 OneBot 信封。
  const noEnvelope = stubFetch(async () => jsonResponse({ hello: 'world' }));
  try {
    const result = await bot().queryMessage('42');
    assertQueryShape(result);
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN);
    assert.equal(JSON.stringify(result).includes('world'), false);
  } finally {
    noEnvelope.restore();
  }

  // 200 + 非 JSON 响应体。
  const nonJson = stubFetch(async () => jsonResponse('<html>oops</html>'));
  try {
    const result = await bot().queryMessage('42');
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN);
    assert.equal(JSON.stringify(result).includes('html'), false);
  } finally {
    nonJson.restore();
  }

  // 信封里 data 为 null：平台明确回答"没有这条消息的数据"。
  const nullData = stubFetch(async () => jsonResponse({ status: 'ok', retcode: 0, data: null }));
  try {
    const result = await bot().queryMessage('42');
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND);
    assert.equal(result.exists, false);
  } finally {
    nullData.restore();
  }

  // data 是字符串：形状不可信 → unknown，不猜。
  const weirdData = stubFetch(async () => jsonResponse({ status: 'ok', retcode: 0, data: 'PRIVATE-BODY' }));
  try {
    const result = await bot().queryMessage('42');
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN);
    assert.equal(JSON.stringify(result).includes('PRIVATE-BODY'), false);
  } finally {
    weirdData.restore();
  }

  // 合法信封但字段值畸形：仍然 confirmed，但元数据被夹到安全范围。
  const malformedFields = stubFetch(async () => jsonResponse({
    status: 'ok',
    retcode: 0,
    data: {
      message_id: { nested: 'PRIVATE-ID' },
      sender: { user_id: { bad: true } },
      time: 'not-a-time',
      message: 'PRIVATE-BODY',
    },
  }));
  try {
    const result = await bot().queryMessage('42');
    assertQueryShape(result);
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.CONFIRMED);
    assert.equal(result.exists, true);
    assert.equal(result.messageId, '42', 'messageId 只回显调用方给的 id');
    assert.equal(result.userId, '', '畸形 user_id 归一成空串');
    assert.equal(result.time, null, '畸形时间归一成 null');
    assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(result).includes('[object Object]'), false);
  } finally {
    malformedFields.restore();
  }

  // 超长 user_id / 未来时间戳也要被夹掉。
  const oversized = stubFetch(async () => jsonResponse({
    status: 'ok',
    retcode: 0,
    data: { sender: { user_id: '9'.repeat(40) }, time: 99999999999999 },
  }));
  try {
    const result = await bot().queryMessage('42');
    assert.equal(result.userId, '');
    assert.equal(result.time, null);
  } finally {
    oversized.restore();
  }
});

test('queryMessage never sends, retries or changes delivery classification', async () => {
  const queryStub = stubFetch(async () => jsonResponse({ status: 'failed', retcode: 1404 }, { ok: false, status: 500 }));
  const presence = bot();
  try {
    const result = await presence.queryMessage('42');
    assert.equal(result.status, ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND);
    assert.equal(queryStub.calls.length, 1, '一次查询只发一次请求，不重试');
    for (const [url] of queryStub.calls) {
      assert.equal(url, HTTP + '/get_msg');
      assert.equal(/send_private_msg|send_group_msg|set_input_status/.test(url), false, '查询不得触发发送');
    }
  } finally {
    queryStub.restore();
  }

  // 查询之后，普通发送的投递分类与请求体完全不变。
  const sendStub = stubFetch(async () => jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 99 } }));
  try {
    const sent = await presence.send('private:1', 'hi');
    assert.equal(sent.ok, true);
    assert.equal(normalizeDeliveryReceipt(sent).status, 'sent');
    assert.equal(sendStub.calls.length, 1);
    assert.equal(sendStub.calls[0][0], HTTP + '/send_private_msg');
    assert.deepEqual(JSON.parse(sendStub.calls[0][1].body), { user_id: '1', message: 'hi' });
  } finally {
    sendStub.restore();
  }
});

test('whoSent stays backward compatible and still uses get_msg', async () => {
  const found = stubFetch(async () => jsonResponse({ status: 'ok', retcode: 0, data: { user_id: 12345 } }));
  try {
    assert.equal(await bot().whoSent('42'), '12345');
    assert.equal(found.calls.length, 1);
    assert.equal(found.calls[0][0], HTTP + '/get_msg');
  } finally {
    found.restore();
  }

  const missing = stubFetch(async () => jsonResponse({ status: 'failed', retcode: 1404 }, { ok: false, status: 500 }));
  try {
    assert.equal(await bot().whoSent('42'), '');
  } finally {
    missing.restore();
  }
});

test('message query vocabulary is frozen and stable', () => {
  assert.equal(Object.isFrozen(ONEBOT_MESSAGE_QUERY_STATUSES), true);
  assert.equal(Object.isFrozen(ONEBOT_NOT_FOUND_RETCODES), true);
  assert.equal(Object.isFrozen(ONEBOT_MESSAGE_QUERY_FIELDS), true);
  assert.deepEqual(Object.values(ONEBOT_MESSAGE_QUERY_STATUSES), [
    'confirmed', 'not-found', 'failed', 'unknown', 'invalid',
  ]);
  assert.deepEqual([...ONEBOT_NOT_FOUND_RETCODES], [1404]);
  assert.equal(ONEBOT_MESSAGE_QUERY_FIELDS.includes('status'), true);
  assert.equal(ONEBOT_MESSAGE_QUERY_FIELDS.includes('exists'), true);
  assert.equal(ONEBOT_MESSAGE_QUERY_FIELDS.includes('errorCode'), true);
  assert.equal(ONEBOT_MESSAGE_QUERY_FIELDS.includes('category'), true);
  // 结果里不允许出现原始响应/正文相关字段。
  for (const forbidden of ['data', 'raw', 'wording', 'message', 'error', 'sender']) {
    assert.equal(ONEBOT_MESSAGE_QUERY_FIELDS.includes(forbidden), false);
  }
});
