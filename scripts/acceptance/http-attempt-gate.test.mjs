/**
 * 模型端点 HTTP 尝试硬上限门 · 假传输测试
 * ─────────────────────────────────────────────────────────────
 * 只覆盖门禁本身：并发预占、端点拒绝、重试消耗、重定向强制、跨端响应与快照脱敏。
 * 不读配置、不联网、不调模型、不发 QQ；transport 全部为进程内假实现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpAttemptGate, HTTP_GATE_ERROR } from './http-attempt-gate.mjs';

const ENDPOINT = 'http://offline.invalid/v1/chat/completions';

/** 报告/错误/快照里都不允许出现地址或密钥原文。 */
function assertSanitized(value, secrets) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `不应泄漏 ${secret}`);
  }
}

test('构造门禁：拒绝无效端点、非整数上限与不可调用的 transport', async () => {
  const transport = async () => ({ status: 200 });
  for (const endpoint of ['', 'not-a-url', 'ftp://offline.invalid/v1', 'http://user:pass@offline.invalid/v1', null, 42, {}]) {
    assert.throws(() => createHttpAttemptGate({ endpoint, maxAttempts: 1, transport }), TypeError);
  }
  for (const maxAttempts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null, undefined]) {
    assert.throws(() => createHttpAttemptGate({ endpoint: ENDPOINT, maxAttempts, transport }), TypeError);
  }
  assert.throws(() => createHttpAttemptGate({ endpoint: ENDPOINT, maxAttempts: 1, transport: null }), TypeError);
  assert.throws(() => createHttpAttemptGate(), TypeError);

  // URL 实例端点可用；默认端口与 fragment 规范化后与字符串端点等价。
  const gate = createHttpAttemptGate({
    endpoint: new URL('http://offline.invalid:80/v1/chat/completions#section'),
    maxAttempts: 1,
    transport,
  });
  const response = await gate.fetch(new URL(ENDPOINT), {});
  assert.equal(response.status, 200);
  assert.equal(gate.consumed, 1);
});

test('并发抢最后一个额度：只有一个请求出发，其余在传输前被预算拒绝', async () => {
  let started = 0;
  const gate = createHttpAttemptGate({
    endpoint: ENDPOINT,
    maxAttempts: 3,
    transport: async () => {
      started += 1;
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { status: 200 };
    },
  });

  await gate.fetch(ENDPOINT, {});
  await gate.fetch(ENDPOINT, {});
  const results = await Promise.allSettled([
    gate.fetch(ENDPOINT, {}),
    gate.fetch(ENDPOINT, {}),
    gate.fetch(ENDPOINT, {}),
  ]);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');

  assert.equal(started, 3);
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every((result) => result.reason.code === HTTP_GATE_ERROR.BUDGET));
  assert.equal(gate.consumed, 3);
  assert.equal(gate.remaining, 0);
  assert.equal(gate.exhausted, true);
});

test('网络错误与 HTTP 5xx 的每一次尝试都消耗额度', async () => {
  const script = [
    () => { throw new TypeError('fetch failed'); },
    () => ({ status: 503 }),
    () => ({ status: 200 }),
  ];
  let calls = 0;
  const gate = createHttpAttemptGate({
    endpoint: ENDPOINT,
    maxAttempts: 3,
    transport: async () => {
      const step = script[calls];
      calls += 1;
      return step();
    },
  });

  const attempt = () => gate.fetch(ENDPOINT, { method: 'POST' });
  await assert.rejects(attempt(), (error) => error instanceof TypeError);
  assert.equal((await attempt()).status, 503);
  assert.equal((await attempt()).status, 200);
  assert.equal(calls, 3);
  assert.equal(gate.consumed, 3);
  assert.deepEqual(gate.statuses(), ['ERR', 503, 200]);

  // 额度已用尽：第 4 次连 transport 都不调用。
  await assert.rejects(attempt(), (error) => error.code === HTTP_GATE_ERROR.BUDGET);
  assert.equal(calls, 3);
});

test('端点拒绝发生在预占与传输之前', async () => {
  let calls = 0;
  const gate = createHttpAttemptGate({
    endpoint: ENDPOINT,
    maxAttempts: 1,
    transport: async () => {
      calls += 1;
      return { status: 200 };
    },
  });

  const blocked = [
    'http://evil.invalid/v1/chat/completions',
    'https://offline.invalid/v1/chat/completions',
    'http://offline.invalid:8080/v1/chat/completions',
    'http://offline.invalid/v1/chat/completions?stream=1',
    'http://offline.invalid/v1/chat/completions/',
    '/v1/chat/completions',
    'not a url',
    null,
    42,
    { url: ENDPOINT },
  ];
  for (const input of blocked) {
    await assert.rejects(gate.fetch(input, {}), (error) => {
      assert.equal(error.code, HTTP_GATE_ERROR.ENDPOINT);
      assertSanitized(error.message, ['http', 'offline.invalid', 'evil.invalid', 'chat/completions']);
      return true;
    });
  }
  assert.equal(calls, 0);
  assert.equal(gate.consumed, 0);
  assert.equal(gate.remaining, 1);

  // 被拒绝的请求没有烧掉额度：同一门禁还能正常用一次。
  await gate.fetch(ENDPOINT, {});
  assert.equal(calls, 1);
  assert.equal(gate.consumed, 1);
});

test('默认与显式重定向都强制为 error，不透明响应不被当成成功', async () => {
  const seen = [];
  const gate = createHttpAttemptGate({
    endpoint: ENDPOINT,
    maxAttempts: 6,
    transport: async (_input, init) => {
      seen.push(init);
      if (seen.length === 6) return {};
      return { status: 0, type: 'opaqueredirect', url: '' };
    },
  });

  await gate.fetch(ENDPOINT);
  const explicit = { method: 'POST', redirect: 'manual', headers: { authorization: 'Bearer offline-sentinel' } };
  await gate.fetch(ENDPOINT, explicit);
  await gate.fetch(ENDPOINT, { redirect: 'follow' });
  await gate.fetch(ENDPOINT, null);
  await gate.fetch(ENDPOINT, 'not-an-object');
  await gate.fetch(ENDPOINT, { redirect: 'error' });

  assert.equal(seen.length, 6);
  assert.ok(seen.every((init) => init.redirect === 'error'));
  // 调用方传入的 init 不被改写。
  assert.equal(explicit.redirect, 'manual');
  assert.equal(seen[1].method, 'POST');
  assert.equal(seen[1].headers.authorization, 'Bearer offline-sentinel');
  assert.equal(gate.consumed, 6);
  assert.deepEqual(gate.statuses(), ['ERR', 'ERR', 'ERR', 'ERR', 'ERR', 'ERR']);
  assert.equal(gate.exhausted, true);
});

test('跨端响应 url 被拒绝；同端或缺失 url 的响应放行', async () => {
  const escape = createHttpAttemptGate({
    endpoint: ENDPOINT,
    maxAttempts: 3,
    transport: async () => ({ status: 302, url: 'http://evil.invalid/collect' }),
  });
  await assert.rejects(escape.fetch(ENDPOINT, { redirect: 'manual' }), (error) => {
    assert.equal(error.code, HTTP_GATE_ERROR.REDIRECT);
    assertSanitized(error.message, ['http', 'evil.invalid', 'offline.invalid', '/collect']);
    return true;
  });
  assert.equal(escape.consumed, 1);
  assert.deepEqual(escape.statuses(), [302]);

  // 不可解析或带凭据的 response.url 一律按越界处理。
  for (const url of ['not a valid url', 'http://user:pass@offline.invalid/v1/chat/completions']) {
    const gate = createHttpAttemptGate({
      endpoint: ENDPOINT,
      maxAttempts: 1,
      transport: async () => ({ status: 200, url }),
    });
    await assert.rejects(gate.fetch(ENDPOINT, {}), (error) => error.code === HTTP_GATE_ERROR.REDIRECT);
    assert.equal(gate.consumed, 1);
  }

  const same = createHttpAttemptGate({
    endpoint: ENDPOINT,
    maxAttempts: 2,
    transport: async () => ({ status: 200, url: ENDPOINT + '#done' }),
  });
  assert.equal((await same.fetch(ENDPOINT, {})).status, 200);
  assert.equal(same.consumed, 1);
});

test('快照只有计数与状态，不泄漏端点、密钥或原始错误', async () => {
  const secret = 'sk-offline-sentinel';
  const rawError = new Error(`connect failed for ${ENDPOINT} with ${secret}`);
  const gate = createHttpAttemptGate({
    endpoint: ENDPOINT,
    maxAttempts: 2,
    transport: async () => { throw rawError; },
  });

  await assert.rejects(
    gate.fetch(ENDPOINT, { headers: { authorization: `Bearer ${secret}` } }),
    (error) => error === rawError,
  );

  const snapshot = gate.snapshot();
  assert.deepEqual(Object.keys(snapshot).sort(), ['consumed', 'maxAttempts', 'remaining', 'statuses']);
  assert.deepEqual(snapshot, { maxAttempts: 2, consumed: 1, remaining: 1, statuses: ['ERR'] });
  assertSanitized(snapshot, [ENDPOINT, 'offline.invalid', 'chat/completions', secret, 'connect failed for']);

  // 返回的数组是副本：外部修改不影响门禁内部状态。
  const listing = gate.statuses();
  listing.push(999);
  snapshot.statuses.push(500);
  assert.deepEqual(gate.statuses(), ['ERR']);
  assert.deepEqual(gate.snapshot().statuses, ['ERR']);
});
