/**
 * Flandre QA Console · 离线测试
 * ─────────────────────────────────────────────────────────────
 * 不启动常驻服务、不跑真实测试、不联网：
 *   - HTTP 行为用 createDashboard + 临时 127.0.0.1:0 端口验证，用完立刻 close；
 *   - 子进程行为用注入的 spawnImpl 验证 cwd / 环境 / 参数；
 *   - 运行状态用假 runner 验证退出码、并发、凭据脱敏与输出上限。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  HOST, MAX_BODY_BYTES, MAX_OUTPUT_CHARS, PROFILE_IDS, PROFILES,
  commandsFor, collectSecretValues, createDashboard, createOutputBuffer, createProcessRunner,
  listenWithFallback, parseCounts, redactSecrets, scrubEnv, ROOT,
} from './flandre-test-dashboard.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Windows 的临时端口可能包含 Fetch 禁用端口（例如 10080）。
// 这里验证本地 HTTP 服务，使用原生客户端避免随机端口触发客户端策略。
function requestDashboard(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: response.statusCode,
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    request.on('error', reject);
    request.setTimeout(3000, () => request.destroy(new Error('dashboard-request-timeout')));
    request.end(body);
  });
}

/** 起一个临时 dashboard（127.0.0.1:0），测试结束一定 close。 */
async function withDashboard(options, run) {
  const dashboard = createDashboard(options);
  const port = await listenWithFallback(dashboard.server, { ports: [0] });
  const base = `http://${HOST}:${port}`;
  try {
    return await run(dashboard, base);
  } finally {
    dashboard.stop();
    await new Promise((resolve) => dashboard.server.close(resolve));
  }
}

async function getJson(base, pathname) {
  const response = await requestDashboard(base + pathname);
  return { status: response.status, body: await response.json() };
}

async function postJson(base, pathname, value) {
  const response = await requestDashboard(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
  return { status: response.status, body: await response.json() };
}

/** 轮询直到条件成立（有超时，避免挂住测试）。 */
async function waitFor(predicate, { timeout = 3000, interval = 20 } = {}) {
  const startedAt = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - startedAt > timeout) throw new Error('waitFor timeout');
    await sleep(interval);
  }
}

/** 立刻成功的假 runner。 */
function instantRunner({ exitCode = 0, output = '' } = {}) {
  const calls = [];
  const runner = async (profileId, ctx) => {
    calls.push(profileId);
    if (output) ctx.emit(output);
    return { exitCode };
  };
  return { runner, calls };
}

/** 可控的假 runner：release() 之前一直 running。 */
function deferredRunner() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const signals = [];
  const runner = async (profileId, ctx) => {
    calls.push(profileId);
    signals.push(ctx.signal);
    await gate;
    return { exitCode: 0 };
  };
  return { runner, calls, signals, release: () => release() };
}

/** 假 spawn：记录参数，按固定输出/退出码结束。 */
function fakeSpawn(record, { output = 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', exitCode = 0 } = {}) {
  return (command, args, options) => {
    record.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    setImmediate(() => {
      if (output) child.stdout.emit('data', output);
      child.emit('close', exitCode, null);
    });
    return child;
  };
}

test('parseCounts understands spec, TAP and check.mjs summaries', () => {
  assert.deepEqual(parseCounts('ℹ tests 12\nℹ pass 11\nℹ fail 1\n'), { tests: 12, pass: 11, fail: 1 });
  assert.deepEqual(parseCounts('# tests 3\n# pass 3\n# fail 0\n'), { tests: 3, pass: 3, fail: 0 });
  assert.deepEqual(parseCounts('通过 120 · 失败 0 · 警告 10'), { pass: 120, fail: 0, warn: 10 });
  assert.deepEqual(
    parseCounts('ℹ tests 2\nℹ pass 2\nℹ fail 0\n通过 5 · 失败 0 · 警告 1'),
    { tests: 2, pass: 7, fail: 0, warn: 1 },
    '多段输出按出现次数累加',
  );
  assert.equal(parseCounts('no summary here'), null);
  assert.equal(parseCounts(''), null);
});

test('credential environment is scrubbed and secret values are redacted', () => {
  const env = {
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    LLM_API_KEY: 'sk-secret-llm',
    DEEPSEEK_API_KEY: 'sk-secret-deepseek',
    ONEBOT_ACCESS_TOKEN: 'onebot-secret-token',
    GITHUB_TOKEN: 'github-secret-token',
    SOME_PASSWORD: 'password-secret',
    EMPTY_SECRET: '',
  };
  const scrubbed = scrubEnv(env);
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.SystemRoot, 'C:\\Windows');
  for (const key of ['LLM_API_KEY', 'DEEPSEEK_API_KEY', 'ONEBOT_ACCESS_TOKEN', 'GITHUB_TOKEN', 'SOME_PASSWORD']) {
    assert.equal(key in scrubbed, false, key + ' 不应传给子进程');
  }

  const secrets = collectSecretValues(env);
  assert.equal(secrets.includes('sk-secret-llm'), true);
  assert.equal(secrets.includes('onebot-secret-token'), true);
  assert.equal(secrets.includes(''), false, '空值不算凭据');

  const text = 'output sk-secret-llm and onebot-secret-token and password-secret';
  const redacted = redactSecrets(text, secrets);
  for (const secret of ['sk-secret-llm', 'onebot-secret-token', 'password-secret']) {
    assert.equal(redacted.includes(secret), false);
  }
  assert.match(redacted, /\[redacted\]/);
});

test('output buffer keeps the tail, bounds memory and flags truncation', () => {
  const buffer = createOutputBuffer(100);
  buffer.append('a'.repeat(60));
  assert.equal(buffer.truncated, false);
  assert.equal(buffer.chars, 60);
  buffer.append('b'.repeat(60));
  assert.equal(buffer.truncated, true);
  assert.equal(buffer.chars, 100);
  assert.equal(buffer.text, 'a'.repeat(40) + 'b'.repeat(60), '只保留最后 100 个字符');
  buffer.reset();
  assert.equal(buffer.chars, 0);
  assert.equal(buffer.truncated, false);
  assert.equal(buffer.limit, 100);

  const fallback = createOutputBuffer('nonsense');
  assert.equal(fallback.limit, MAX_OUTPUT_CHARS);
});

test('profiles are fixed: unknown ids are rejected and commands never come from input', () => {
  assert.deepEqual(PROFILE_IDS, ['smoke', 'flandre', 'companion', 'full']);
  assert.deepEqual(commandsFor('smoke'), [['scripts/check.mjs']]);
  assert.equal(commandsFor('nope'), null);
  assert.equal(commandsFor(''), null);
  assert.equal(commandsFor(undefined), null);

  const flandre = commandsFor('flandre');
  assert.equal(flandre.length, 1);
  assert.equal(flandre[0][0], '--test');
  assert.ok(flandre[0].length > 1, '应展开出真实测试文件');
  for (const file of flandre[0].slice(1)) {
    assert.match(file, /^examples\/flandre\/test\/.+\.test\.mjs$/);
  }

  const full = commandsFor('full');
  assert.deepEqual(full, [['scripts/verify.mjs']], 'full 只跑权威 verifier，不维护平行文件清单');
  assert.equal(Object.isFrozen(PROFILES), true);
});

test('full profile delegates to the authoritative verifier', () => {
  // 回归 M6：full 曾经只列 examples/flandre + packages/companion + scripts/check.mjs，
  // 漏掉 scripts/*.test.mjs、scripts/acceptance/*.test.mjs、packages/own-life/test。
  assert.deepEqual(commandsFor('full'), [['scripts/verify.mjs']]);
  assert.deepEqual(commandsFor('full', ROOT), [['scripts/verify.mjs']], 'root 参数不改变固定命令');
  for (const fullCommand of commandsFor('full')) {
    assert.equal(fullCommand.includes('--test'), false, 'full 不自行枚举测试文件');
    assert.equal(fullCommand.includes('scripts/check.mjs'), false, 'check 由 verify 统一调用，不重复跑');
  }

  // 其他 profile 仍然是各自的固定命令；未知 profile 继续拒绝。
  assert.deepEqual(commandsFor('smoke'), [['scripts/check.mjs']]);
  assert.equal(commandsFor('flandre')[0][0], '--test');
  assert.equal(commandsFor('companion')[0][0], '--test');
  assert.equal(commandsFor('shell'), null);

  // 展示文案必须说明"统一全量验证"，避免页面看起来还是旧的三段拼接。
  assert.match(PROFILES.full.detail, /^node scripts\/verify\.mjs/);
  assert.match(PROFILES.full.detail, /全量/);
  assert.doesNotMatch(PROFILES.full.detail, /Flandre \+ Companion/);
});

test('full profile spawns exactly node scripts/verify.mjs', async () => {
  const calls = [];
  const chunks = [];
  const runner = createProcessRunner({
    root: ROOT,
    env: { PATH: process.env.PATH || '/usr/bin', LLM_API_KEY: 'sk-hidden' },
    spawnImpl: fakeSpawn(calls, { output: '', exitCode: 0 }),
  });
  const result = await runner('full', { emit: (chunk) => chunks.push(chunk) });

  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 1, 'full 只启动一个子进程');
  assert.deepEqual(calls[0].args, ['scripts/verify.mjs'], '固定参数，不是展开后的文件清单');
  assert.equal(calls[0].options.cwd, ROOT);
  assert.equal(calls[0].options.shell, false);
  assert.equal('LLM_API_KEY' in calls[0].options.env, false, '凭据不传给 verify');
  assert.equal(chunks.join(''), '$ node scripts/verify.mjs\n', '命令回显只含权威入口');
});

test('the process runner uses the repo root, scrubbed env and fixed args', async () => {
  const calls = [];
  const env = { PATH: process.env.PATH || '/usr/bin', LLM_API_KEY: 'sk-secret', ONEBOT_ACCESS_TOKEN: 'token-secret' };
  const runner = createProcessRunner({ root: ROOT, env, spawnImpl: fakeSpawn(calls) });
  const chunks = [];
  const result = await runner('smoke', { emit: (chunk) => chunks.push(chunk) });

  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cwd, ROOT, 'cwd 必须是仓库根');
  assert.equal(calls[0].options.shell, false);
  assert.equal('LLM_API_KEY' in calls[0].options.env, false);
  assert.equal('ONEBOT_ACCESS_TOKEN' in calls[0].options.env, false);
  assert.equal(calls[0].options.env.PATH, env.PATH);
  assert.deepEqual(calls[0].args, ['scripts/check.mjs']);
  assert.match(chunks.join(''), /node scripts\/check\.mjs/, '命令回显只含固定脚本路径');
  assert.equal(chunks.join('').includes('sk-secret'), false);

  // full：单条固定命令 scripts/verify.mjs，聚合它的退出码。
  const fullCalls = [];
  const fullChunks = [];
  const fullRunner = createProcessRunner({
    root: ROOT, env: { PATH: '' }, spawnImpl: fakeSpawn(fullCalls, { output: '', exitCode: 2 }),
  });
  const fullResult = await fullRunner('full', { emit: (chunk) => fullChunks.push(chunk) });
  assert.equal(fullResult.exitCode, 2);
  assert.equal(fullCalls.length, 1, 'full 只跑权威 verifier');
  assert.deepEqual(fullCalls[0].args, ['scripts/verify.mjs']);
  assert.equal(fullChunks.join(''), '$ node scripts/verify.mjs\n');
  for (const call of fullCalls) assert.equal(call.options.cwd, ROOT);
});

test('dashboard exposes fixed profiles and does not auto-run on load', async () => {
  const fake = instantRunner({ exitCode: 0 });
  await withDashboard({ runner: fake.runner }, async (dashboard, base) => {
    const status = await getJson(base, '/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.status, 'idle');
    assert.equal(status.body.runId, 0);
    assert.equal(status.body.outputChars, 0);
    assert.deepEqual(status.body.profiles.map((profile) => profile.id), PROFILE_IDS);
    const fullProfile = status.body.profiles.find((profile) => profile.id === 'full');
    assert.match(fullProfile.detail, /scripts\/verify\.mjs/);
    assert.match(fullProfile.detail, /全量/);
    assert.equal(fake.calls.length, 0, '打开页面/查询状态不得自动跑测试');

    const log = await getJson(base, '/api/log');
    assert.equal(log.body.ok, true);
    assert.equal(log.body.output, '');
    assert.equal(log.body.truncated, false);

    const page = await requestDashboard(base + '/');
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /<title>Flandre QA Console<\/title>/);
    for (const id of PROFILE_IDS) assert.match(html, new RegExp('data-profile="' + id + '"'));
    assert.match(html, /node scripts\/verify\.mjs/, 'full 按钮展示权威入口');
    assert.doesNotMatch(html, /src="http|href="http/, '页面不引用外部资源');
  });
});

test('run endpoint rejects unknown profiles and never executes request text', async () => {
  const fake = instantRunner({ exitCode: 0 });
  await withDashboard({ runner: fake.runner }, async (dashboard, base) => {
    const bad = await postJson(base, '/api/run', { profile: 'shell', command: 'rm -rf /' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'unknown-profile');
    assert.equal(fake.calls.length, 0, '未知 profile 不得触发任何执行');

    const missing = await postJson(base, '/api/run', {});
    assert.equal(missing.status, 400);
    assert.equal(fake.calls.length, 0);

    const numeric = await postJson(base, '/api/run', { profile: 7 });
    assert.equal(numeric.status, 400);

    // 额外字段会被忽略：只按 profile 跑固定命令。
    const good = await postJson(base, '/api/run', {
      profile: 'smoke', command: 'rm -rf /', args: ['--evil'], shell: true,
    });
    assert.equal(good.status, 202);
    assert.equal(good.body.status, 'running');
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'passed');
    assert.deepEqual(fake.calls, ['smoke']);
  });
});

test('a second run is rejected while one is still active', async () => {
  const deferred = deferredRunner();
  await withDashboard({ runner: deferred.runner }, async (dashboard, base) => {
    const first = await postJson(base, '/api/run', { profile: 'flandre' });
    assert.equal(first.status, 202);

    const second = await postJson(base, '/api/run', { profile: 'smoke' });
    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'busy');
    assert.deepEqual(deferred.calls, ['flandre'], '并发请求不得启动第二个 profile');

    const running = await getJson(base, '/api/status');
    assert.equal(running.body.status, 'running');
    assert.equal(running.body.profile, 'flandre');
    assert.equal(running.body.startedAt != null, true);
    assert.equal(running.body.finishedAt, null);

    deferred.release();
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'passed');
    const done = await getJson(base, '/api/status');
    assert.equal(done.body.exitCode, 0);
    assert.equal(done.body.finishedAt != null, true);
    assert.equal(typeof done.body.durationMs, 'number');

    // 跑完之后可以再启动。
    const third = await postJson(base, '/api/run', { profile: 'companion' });
    assert.equal(third.status, 202);
    assert.equal(third.body.runId, 2);
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'passed');
  });
});

test('final state follows the exit code, not the parsed summary', async () => {
  // 输出看起来全绿，但退出码是 1：必须判 failed。
  const lying = instantRunner({ exitCode: 1, output: 'ℹ tests 99\nℹ pass 99\nℹ fail 0\n通过 99 · 失败 0\n' });
  await withDashboard({ runner: lying.runner }, async (dashboard, base) => {
    await postJson(base, '/api/run', { profile: 'smoke' });
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'failed');
    const status = await getJson(base, '/api/status');
    assert.equal(status.body.exitCode, 1);
    assert.equal(status.body.status, 'failed');
    assert.deepEqual(status.body.counts, { tests: 99, pass: 198, fail: 0 }, '计数只作展示');
  });

  // 输出里没有计数，但退出码 0：必须判 passed。
  const quiet = instantRunner({ exitCode: 0, output: 'all good\n' });
  await withDashboard({ runner: quiet.runner }, async (dashboard, base) => {
    await postJson(base, '/api/run', { profile: 'smoke' });
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'passed');
    const status = await getJson(base, '/api/status');
    assert.equal(status.body.exitCode, 0);
    assert.equal(status.body.counts, null);
  });

  // runner 抛错：拿不到退出码，只能 failed。
  const broken = async () => { throw new Error('boom'); };
  await withDashboard({ runner: broken }, async (dashboard, base) => {
    await postJson(base, '/api/run', { profile: 'smoke' });
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'failed');
    const status = await getJson(base, '/api/status');
    assert.equal(status.body.exitCode, null);
    assert.equal(status.body.error, 'runner-failed');
  });
});

test('credential values never appear in status or log responses', async () => {
  const secrets = {
    LLM_API_KEY: 'sk-llm-secret-value',
    DEEPSEEK_API_KEY: 'sk-deepseek-secret-value',
    ONEBOT_ACCESS_TOKEN: 'onebot-access-secret',
    GITHUB_TOKEN: 'github-secret-value',
  };
  const env = { PATH: process.env.PATH || '/usr/bin', ...secrets };
  const fake = instantRunner({
    exitCode: 0,
    output: 'start ' + Object.values(secrets).join(' ') + ' end\n',
  });
  await withDashboard({ env, runner: fake.runner }, async (dashboard, base) => {
    await postJson(base, '/api/run', { profile: 'smoke' });
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'passed');

    const statusResponse = await requestDashboard(base + '/api/status');
    const statusText = await statusResponse.text();
    const logResponse = await requestDashboard(base + '/api/log');
    const logText = await logResponse.text();
    for (const secret of Object.values(secrets)) {
      assert.equal(statusText.includes(secret), false, 'status 不得包含凭据');
      assert.equal(logText.includes(secret), false, 'log 不得包含凭据');
    }
    assert.match(logText, /\[redacted\]/);
    assert.match(JSON.parse(logText).output, /start .*end/);
  });
});

test('output is bounded in memory and in the HTTP log response', async () => {
  const tail = 'TAIL-MARKER-END';
  const fake = instantRunner({ exitCode: 0, output: 'x'.repeat(MAX_OUTPUT_CHARS * 2) + tail });
  await withDashboard({ runner: fake.runner }, async (dashboard, base) => {
    await postJson(base, '/api/run', { profile: 'smoke' });
    await waitFor(async () => (await getJson(base, '/api/status')).body.status === 'passed');

    const status = await getJson(base, '/api/status');
    assert.equal(status.body.truncated, true);
    assert.equal(status.body.outputChars, MAX_OUTPUT_CHARS);

    const log = await getJson(base, '/api/log');
    assert.equal(log.body.truncated, true);
    assert.equal(log.body.chars, MAX_OUTPUT_CHARS);
    assert.equal(log.body.output.length, MAX_OUTPUT_CHARS);
    assert.equal(log.body.output.endsWith(tail), true, '保留尾部（摘要和失败信息在最后）');
    assert.ok(JSON.stringify(log.body).length < MAX_OUTPUT_CHARS + 1024, 'HTTP 响应同样有界');
  });
});

test('request bodies and methods are bounded with safe errors', async () => {
  const fake = instantRunner({ exitCode: 0 });
  await withDashboard({ runner: fake.runner }, async (dashboard, base) => {
    const wrongMethod = await requestDashboard(base + '/api/run');
    assert.equal(wrongMethod.status, 405);
    assert.deepEqual(await wrongMethod.json(), { ok: false, error: 'method-not-allowed' });

    const badJson = await requestDashboard(base + '/api/run', { method: 'POST', body: '{oops' });
    assert.equal(badJson.status, 400);
    assert.deepEqual(await badJson.json(), { ok: false, error: 'invalid-json' });

    const arrayBody = await postJson(base, '/api/run', []);
    assert.equal(arrayBody.status, 400);
    assert.equal(arrayBody.body.error, 'invalid-body');

    const tooLarge = await requestDashboard(base + '/api/run', {
      method: 'POST',
      body: JSON.stringify({ profile: 'smoke', pad: 'x'.repeat(MAX_BODY_BYTES + 64) }),
    });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(await tooLarge.json(), { ok: false, error: 'body-too-large' });
    assert.equal(fake.calls.length, 0);

    const missing = await requestDashboard(base + '/api/nope');
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { ok: false, error: 'not-found' });
  });
});

test('stop() aborts the active run so shutdown can kill the child', async () => {
  const deferred = deferredRunner();
  const dashboard = createDashboard({ runner: deferred.runner });
  const port = await listenWithFallback(dashboard.server, { ports: [0] });
  try {
    const started = await dashboard.startRun('smoke');
    assert.equal(started.ok, true);
    assert.equal(dashboard.isRunning(), true);
    assert.equal(deferred.signals[0].aborted, false);
    dashboard.stop();
    assert.equal(deferred.signals[0].aborted, true, '关闭服务时要让 runner 杀掉子进程');
    deferred.release();
    await waitFor(() => dashboard.isRunning() === false);
  } finally {
    await new Promise((resolve) => dashboard.server.close(resolve));
  }
});

test('port selection falls back when the preferred port is occupied', async () => {
  const blocker = http.createServer((req, res) => { res.writeHead(204); res.end(); });
  const blockerPort = await listenWithFallback(blocker, { ports: [0] });
  const probe = createDashboard({ runner: instantRunner().runner });
  try {
    const port = await listenWithFallback(probe.server, { ports: [blockerPort, 0] });
    assert.notEqual(port, blockerPort);
    assert.ok(port > 0);
  } finally {
    probe.stop();
    await new Promise((resolve) => probe.server.close(resolve));
    await new Promise((resolve) => blocker.close(resolve));
  }
});
