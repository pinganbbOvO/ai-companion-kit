import test, { mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createRuntimeProvider } from '../src/model/runtime-provider.js';

const config = {
  baseUrl: ' https://model.example.invalid/compatible/v1/// ',
  model: ' fixture-model ',
  apiKey: ' fixture-credential ',
};
const userBody = '离线正文 🔖\n"fixture only"';
const messages = [
  { role: 'system', content: 'Choose a concise result.' },
  { role: 'user', content: userBody },
  { role: 'assistant', content: 'Acknowledged.' },
];
const request = { purpose: 'decision', messages, maxInputChars: 4096, maxOutputTokens: 24 };
const schema = {
  type: 'object',
  required: ['action', 'details'],
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['wait', 'reply'] },
    details: {
      type: 'array',
      items: {
        type: 'object',
        required: ['score', 'count', 'ready', 'note'],
        properties: {
          score: { type: 'number' }, count: { type: 'integer' },
          ready: { type: 'boolean' }, note: { type: 'null' },
        },
      },
    },
  },
};
const structuredText = '{"action":"wait","details":[{"score":0.5,"count":2,"ready":false,"note":null}]}';

const realFetchGuard = mock.method(globalThis, 'fetch', () => assert.fail('unexpected global fetch'));
after(() => {
  try { assert.equal(realFetchGuard.mock.callCount(), 0); }
  finally { mock.restoreAll(); }
});

function response(text = 'A safe result.', { usage, finishReason = 'stop', fields } = {}) {
  return {
    ok: true,
    json: async () => ({ choices: [{ finish_reason: finishReason, message: { content: text, ...fields } }], usage }),
  };
}

function timed() {
  const timers = new Map();
  let now = Date.UTC(2026, 0, 1);
  return {
    timers,
    clock: {
      now: () => now,
      setTimeout(callback, delay) {
        const id = Symbol();
        timers.set(id, { callback, due: now + delay });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    },
    tick(ms) {
      const end = now + ms;
      for (const [id, timer] of [...timers].sort((left, right) => left[1].due - right[1].due)) {
        if (timer.due > end || !timers.delete(id)) continue;
        now = timer.due;
        timer.callback();
      }
      now = end;
    },
  };
}

function providerReturning(result, overrides) {
  return createRuntimeProvider({ ...config, ...overrides }, { fetch: async () => result });
}

test('三个用途以调用方预算发送兼容请求，缺省或无效 usage 不推算', async () => {
  const calls = [];
  const provider = createRuntimeProvider(config, { fetch: async (url, options) => {
    calls.push({ url, options });
    return response('A safe result.', { usage: [
      undefined,
      { prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 },
      { prompt_tokens: -1, completion_tokens: 3.5, total_tokens: '10' },
    ][calls.length - 1] });
  } });
  const cases = [
    ['decision', 24, undefined],
    ['maintenance', 96, { inputTokens: 12, outputTokens: 0, totalTokens: 12 }],
    ['topic-planning', 48, undefined],
  ];
  for (const [purpose, maxOutputTokens, usage] of cases) {
    assert.deepEqual(await provider.complete({ ...request, purpose, maxOutputTokens }),
      usage ? { text: 'A safe result.', usage } : { text: 'A safe result.' });
  }
  assert.equal(calls.length, cases.length);
  for (const [index, { url, options }] of calls.entries()) {
    assert.equal(url, 'https://model.example.invalid/compatible/v1/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.signal.aborted, false);
    assert.deepEqual(options.headers, { 'content-type': 'application/json', authorization: 'Bearer fixture-credential' });
    assert.deepEqual(JSON.parse(options.body), { model: 'fixture-model', messages, max_tokens: cases[index][1], stream: false });
  }
});

test('配置必须显式提供，不可用与非法配置均不调用传输', () => {
  const fetch = () => assert.fail('invalid config must not reach fetch');
  assert.throws(() => createRuntimeProvider(undefined, { fetch }), { code: 'unavailable' });
  assert.throws(() => createRuntimeProvider(config, { fetch: null }), { code: 'unavailable' });
  for (const overrides of [
    { model: '' }, { apiKey: 'two words' }, { baseUrl: 'not a URL' },
    { baseUrl: 'ftp://model.example.invalid' }, { baseUrl: 'https://name:pass@model.example.invalid' },
    { baseUrl: 'https://model.example.invalid?query=value' }, { baseUrl: 'https://model.example.invalid#fragment' },
    { timeoutMs: 0 }, { timeoutMs: 2 ** 31 }, { retryDelayMs: -1 }, { retryDelayMs: 2 ** 31 }, { maxRetries: 2 },
  ]) {
    assert.throws(() => createRuntimeProvider({ ...config, ...overrides }, { fetch }), { code: 'invalid-config' }, Object.keys(overrides)[0]);
  }
  assert.throws(() => createRuntimeProvider(config, { fetch, clock: {} }), { code: 'invalid-config' });
});

test('完整序列化请求遵守字符硬上限，包含结构化指令和 JSON 转义', async () => {
  const sent = [];
  const provider = createRuntimeProvider(config, { fetch: async (url, { body }) => {
    sent.push(body);
    return response(structuredText);
  } });
  const structuredRequest = { ...request, outputSchema: schema };
  assert.deepEqual(await provider.complete(structuredRequest), { text: structuredText });
  const expectedMessages = [{ role: 'system', content: `Return only JSON matching this schema: ${JSON.stringify(schema)}` }, ...messages];
  assert.deepEqual(JSON.parse(sent[0]), { model: 'fixture-model', messages: expectedMessages, max_tokens: 24, stream: false });
  const maxInputChars = sent[0].length;
  assert.ok(Buffer.byteLength(sent[0]) > maxInputChars);
  assert.deepEqual(await provider.complete({ ...structuredRequest, maxInputChars }), { text: structuredText });
  await assert.rejects(provider.complete({ ...structuredRequest, maxInputChars: maxInputChars - 1 }), { code: 'invalid-config' });
  assert.deepEqual(sent, [sent[0], sent[0]]);
});

test('非法用途、预算、消息与不支持的 schema 在发送之前失败', async () => {
  let count = 0;
  const provider = createRuntimeProvider(config, { fetch: async () => { count += 1; return response(); } });
  const nested = Array.from({ length: 33 }).reduce((items) => ({ type: 'array', items }), { type: 'string' });
  for (const invalid of [
    undefined, { ...request, purpose: ' ' }, { ...request, maxInputChars: 1.5 }, { ...request, maxOutputTokens: 0 },
    { ...request, messages: {} }, { ...request, messages: [] },
    { ...request, messages: [{ role: 'tool', content: 'unexpected' }] }, { ...request, messages: [{ role: 'user', content: 42 }] },
    ...[null, { type: 'unknown' }, { type: 'object', patternProperties: {} }, { type: 'string', properties: {} },
      { type: 'object', properties: [] }, { type: 'string', required: [] }, { type: 'object', required: 'item' },
      { type: 'object', required: [1] }, { type: 'object', required: ['missing'] },
      { type: 'object', additionalProperties: 'no' }, { type: 'string', items: { type: 'string' } },
      { type: 'string', enum: 'wait' }, { type: 'string', enum: [] }, nested,
    ].map((outputSchema) => ({ ...request, outputSchema })),
  ]) {
    await assert.rejects(provider.complete(invalid), { code: 'invalid-config' });
  }
  assert.equal(count, 0);
});

test('输出 token 恰好在预算内可用，超限拒绝，部分 usage 保持部分', async () => {
  const atLimit = providerReturning(response('Safe', { usage: { completion_tokens: request.maxOutputTokens } }));
  assert.deepEqual(await atLimit.complete(request), { text: 'Safe', usage: { outputTokens: request.maxOutputTokens } });
  const overLimit = providerReturning(response('Safe', { usage: { completion_tokens: request.maxOutputTokens + 1 } }));
  await assert.rejects(overLimit.complete(request), { code: 'invalid-output' });
});

test('非法、截断、空及不合 schema 的模型输出都不是成功结果', async () => {
  for (const text of [
    'not JSON', '{"action":"wait"', '', 'null', '[]', '{"action":"wait"}',
    '{"action":"other","details":[]}', '{"action":"wait","details":[],"extra":true}',
    '{"action":"wait","details":[null]}',
    ...['"score":"bad"', '"count":2.5', '"ready":0', '"note":false'].map((field) => {
      const name = field.split(':')[0];
      return structuredText.replace(new RegExp(`${name}:[^,}]+`), field);
    }),
  ]) {
    await assert.rejects(providerReturning(response(text)).complete({ ...request, outputSchema: schema }), { code: 'invalid-output' }, text);
  }
  for (const result of [
    response(structuredText, { finishReason: 'length' }), response('   '), response(null),
    { ok: true, json: async () => ({ choices: [] }) }, { ok: true, json: async () => JSON.parse('') },
    { ok: true, json: async () => JSON.parse('{') },
  ]) {
    await assert.rejects(providerReturning(result).complete(request), { code: 'invalid-output' });
  }
});

test('不传工具声明、不执行工具、不写记录，也不重试工具调用响应', async () => {
  const effects = [];
  const executeTool = () => effects.push('tool');
  const recordConversation = () => effects.push('record');
  for (const fields of [
    { tool_calls: [{ function: { name: 'fixture_tool', arguments: '{}' } }] },
    { function_call: { name: 'fixture_tool', arguments: '{}' } },
  ]) {
    let calls = 0;
    const provider = createRuntimeProvider(config, { executeTool, recordConversation, fetch: async (url, { body }) => {
      calls += 1;
      assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['max_tokens', 'messages', 'model', 'stream']);
      return response('Do not execute', { fields });
    } });
    await assert.rejects(provider.complete({ ...request, executeTool, recordConversation, tools: [{ name: 'fixture_tool' }] }), { code: 'invalid-output' });
    assert.equal(calls, 1);
  }
  assert.deepEqual(effects, []);
});

test('预取消、传输中取消、退避中取消均不会继续请求', async () => {
  for (const stage of ['before', 'fetch', 'backoff']) {
    const { clock, timers, tick } = timed();
    const controller = new AbortController();
    let calls = 0;
    let sentSignal;
    const provider = createRuntimeProvider(config, { clock, fetch: (url, { signal }) => {
      calls += 1;
      sentSignal = signal;
      if (stage === 'fetch') return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return { ok: false, status: 429 };
    } });
    if (stage === 'before') controller.abort();
    const check = assert.rejects(provider.complete(request, { signal: controller.signal }), { code: 'aborted' });
    await flush();
    assert.equal(timers.size, { before: 0, fetch: 1, backoff: 2 }[stage]);
    controller.abort(new Error(userBody));
    await check;
    tick(31_000);
    await flush();
    assert.equal(calls, stage === 'before' ? 0 : 1);
    assert.equal(timers.size, 0);
    if (sentSignal) assert.equal(sentSignal.reason.code, 'aborted');
  }
});

test('单次 deadline 同时约束等待 fetch 与读取响应，不重试超时', async () => {
  for (const stage of ['fetch', 'json']) {
    const { clock, timers, tick } = timed();
    const hanging = new Promise(() => {});
    let calls = 0;
    let reads = 0;
    let sentSignal;
    const provider = createRuntimeProvider({ ...config, timeoutMs: 20 }, { clock, fetch: (url, { signal }) => {
      calls += 1;
      sentSignal = signal;
      return stage === 'fetch' ? hanging : { ok: true, json() { reads += 1; return hanging; } };
    } });
    const check = assert.rejects(provider.complete(request), { code: 'timeout' });
    await flush();
    assert.equal(reads, stage === 'json' ? 1 : 0);
    tick(19);
    assert.equal(sentSignal.aborted, false);
    tick(1);
    await check;
    assert.equal(sentSignal.reason.code, 'timeout');
    tick(31_000);
    await flush();
    assert.equal(calls, 1);
    assert.equal(timers.size, 0);
  }
});

test('429、5xx 与传输拒绝有限重试，识别 Retry-After 秒数与日期', async () => {
  const cases = [
    { status: 429, delay: 1000, header: () => ' 1 ', repeat: true },
    { status: 429, delay: 2000, header: (now) => new Date(now + 2000).toUTCString() },
    { status: 503, delay: 200, header: () => 'not a date' },
    { delay: 200 },
  ];
  for (const { status, delay, header, repeat } of cases) {
    const { clock, timers, tick } = timed();
    const sent = [];
    let canceledBodies = 0;
    const provider = createRuntimeProvider(config, { clock, fetch: async (url, options) => {
      sent.push({ url, options });
      if (sent.length > 1 && !repeat) return response();
      if (!status) throw new Error('fixture transport failure');
      return {
        ok: false, status, headers: { get: (name) => name === 'retry-after' ? header(clock.now()) : null },
        body: { cancel: async () => { canceledBodies += 1; throw new Error('discarded body'); } },
      };
    } });
    const pending = provider.complete(request);
    const check = repeat ? assert.rejects(pending, { code: 'rate-limited' })
      : pending.then((result) => assert.deepEqual(result, { text: 'A safe result.' }));
    await flush();
    assert.equal(sent.length, 1);
    tick(delay - 1);
    await flush();
    assert.equal(sent.length, 1);
    tick(1);
    await check;
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
    assert.equal(canceledBodies, repeat ? 2 : status ? 1 : 0);
    assert.equal(timers.size, 0);
  }
});

test('普通 HTTP 失败、禁用重试以及退避超出剩余预算都不发第二次请求', async () => {
  for (const { status, overrides, retryAfter, code } of [
    { status: 403, code: 'transport-error' },
    { status: 503, overrides: { maxRetries: 0 }, code: 'transport-error' },
    { status: 429, overrides: { timeoutMs: 1000 }, retryAfter: '1', code: 'rate-limited' },
  ]) {
    const { clock, timers } = timed();
    let calls = 0;
    const provider = createRuntimeProvider({ ...config, ...overrides }, { clock, fetch: async () => {
      calls += 1;
      return { ok: false, status, headers: { get: () => retryAfter } };
    } });
    await assert.rejects(provider.complete(request), { code });
    assert.equal(calls, 1);
    assert.equal(timers.size, 0);
  }
});

test('日志、异常与结果不泄露凭据或完整用户正文', async (context) => {
  const logs = ['error', 'warn', 'log', 'info', 'debug'].map((name) => context.mock.method(console, name, () => {}));
  const credential = config.apiKey.trim();
  const sensitive = `${credential}: ${userBody}`;
  const unicodeEscaped = JSON.stringify(userBody).replace('离', '\\u79bb');
  let httpBodyReads = 0;
  const cases = [
    { code: 'transport-error', fetch: async () => { throw new Error(sensitive); } },
    { code: 'transport-error', fetch: async () => ({
      ok: false, status: 403, json: async () => { httpBodyReads += 1; return { message: sensitive }; },
    }) },
    { code: 'invalid-output', fetch: async () => ({ ok: true, json: async () => { throw new Error(sensitive); } }) },
    { code: 'invalid-output', fetch: async () => response(`Echo: ${credential}`) },
    { code: 'invalid-output', fetch: async () => response(`Echo: ${userBody}`) },
    { code: 'invalid-output', fetch: async () => response(JSON.stringify(userBody)) },
    { code: 'invalid-output', fetch: async () => response(unicodeEscaped), outputSchema: { type: 'string' } },
  ];
  for (const { code, fetch, outputSchema } of cases) {
    const provider = createRuntimeProvider({ ...config, maxRetries: 0 }, { fetch });
    await assert.rejects(provider.complete({ ...request, outputSchema }), (error) => {
      assert.equal(error.message, code);
      assert.deepEqual({ ...error }, { code });
      assert.equal(error.cause, undefined);
      assert.equal(error.stack.includes(credential), false);
      assert.equal(error.stack.includes(userBody), false);
      return true;
    });
  }
  assert.equal(httpBodyReads, 0);
  assert.deepEqual(logs.map((log) => log.mock.callCount()), [0, 0, 0, 0, 0]);
});
