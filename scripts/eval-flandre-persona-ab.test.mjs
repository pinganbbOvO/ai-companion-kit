/**
 * P1-03d · 旧 A/B 入口（scripts/eval-flandre-persona-ab.mjs）的离线自动回归
 * ─────────────────────────────────────────────────────────────
 * 全部用**独立子进程**跑旧入口，注入方式只有两条，都不改生产行为：
 *   1. PERSONA_AB_CONFIG_JSON：合成配置（未设置时入口行为与之前完全一致）；
 *   2. `node --import <临时预加载>`：替换 globalThis.fetch 为假 transport，
 *      并给 fs.readFileSync 装一条"碰真实 config.local.json 就抛错"的守卫。
 *
 * 覆盖：
 *   - 正常路径 12/12（6 场景 × 2 变体，单次尝试）；
 *   - 503 由 Brain 重试一次后停手（2/12，退出 1）；
 *   - 网络错误每次重试成功，第 7 个请求被共享门挡下 → 恰好 12/12、绝不越额；
 *   - 从不读取真实配置（守卫计数为 0）、从不触达真实传输；
 *   - 输出里不出现 apiKey / baseUrl / 原始错误。
 *
 * 不联网、不调模型、不读 data/、不发 QQ、不写工作树。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(HERE, 'eval-flandre-persona-ab.mjs');
const REPO_ROOT = path.resolve(HERE, '..');

const API_KEY_SENTINEL = 'synthetic-ab-credential-SENTINEL';
const BASE_URL = 'http://offline.invalid/v1';
const MODEL = 'synthetic-ab-model';

/** 子进程预加载：假 transport + 真实配置文件守卫。只监听、只替换，不落盘。 */
const PRELOAD = `
import fs from 'node:fs';

const mode = process.env.PERSONA_AB_STUB_MODE || 'ok';
const guardedConfig = process.env.PERSONA_AB_GUARDED_CONFIG || '';
const originalReadFileSync = fs.readFileSync;
let configReads = 0;
let attempts = 0;

fs.readFileSync = function guardedReadFileSync(target, ...rest) {
  if (typeof target === 'string' && guardedConfig && target.endsWith('config.local.json')) {
    configReads += 1;
    const error = new Error('STUB_GUARD: 离线回归禁止读取真实配置');
    // 'enoent' 用来覆盖"配置文件不存在"分支；默认是通用读取失败分支。
    if (process.env.PERSONA_AB_GUARD_MODE === 'enoent') error.code = 'ENOENT';
    throw error;
  }
  return originalReadFileSync.call(this, target, ...rest);
};

globalThis.fetch = async function stubFetch(input) {
  attempts += 1;
  const url = typeof input === 'string' ? input : String(input?.url || '');
  if (mode === 'http503') {
    return { ok: false, status: 503, url, text: async () => 'synthetic upstream failure' };
  }
  if (mode === 'http401') {
    return { ok: false, status: 401, url, text: async () => 'synthetic unauthorized' };
  }
  if (mode === 'http404') {
    return { ok: false, status: 404, url, text: async () => 'synthetic not found' };
  }
  if (mode === 'timeout') {
    const error = new Error('synthetic timeout');
    error.name = 'TimeoutError';
    throw error;
  }
  if (mode === 'generic') {
    // 200 但不是 JSON：走 Brain 的协议错误类别，用来盯住"未知失败"的固定出口。
    return { ok: true, status: 200, url, text: async () => 'synthetic-non-json' };
  }
  if (mode === 'redirect') {
    // 响应落到别的端点上：共享门禁必须当成越界中止。
    return { ok: true, status: 200, url: 'http://elsewhere.invalid/v1/chat/completions', text: async () => '{}' };
  }
  if (mode === 'net-always') {
    const error = new TypeError('fetch failed');
    error.code = 'ECONNREFUSED';
    throw error;
  }
  if (mode === 'net-then-ok' && attempts % 2 === 1) {
    const error = new TypeError('fetch failed');
    error.code = 'ECONNRESET';
    throw error;
  }
  const content = mode === 'silent' ? '[[silent]]' : '合成回复';
  return {
    ok: true,
    status: 200,
    url,
    text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
  };
};

process.on('exit', () => {
  console.error('[stub] attempts=' + attempts + ' configReads=' + configReads + ' mode=' + mode);
});
`;

function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-ab-regression-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 跑一次旧入口：独立进程 + 合成配置 + 假 fetch。 */
function runEntry({ mode, injectConfig = true, config, rawConfig, envExtra = {} }) {
  return withTempDir((dir) => {
    const preload = path.join(dir, 'stub.mjs');
    fs.writeFileSync(preload, PRELOAD, 'utf8');
    const card = path.join(dir, 'role.md');
    fs.writeFileSync(card, '你是芙兰，一个说话简短的朋友。\n不假装做过现实里的事。\n', 'utf8');

    const env = { ...process.env };
    // 清掉真实模型相关的环境变量，避免父进程环境影响判定。
    for (const key of ['LLM_BASE_URL', 'LLM_API_KEY', 'DEEPSEEK_API_KEY', 'LLM_MODEL', 'LLM_MAX_INPUT_CHARS']) {
      delete env[key];
    }
    env.PERSONA_AB_STUB_MODE = mode;
    env.PERSONA_AB_GUARDED_CONFIG = path.join(REPO_ROOT, 'examples', 'flandre', 'config.local.json');
    if (injectConfig) {
      const base = {
        baseUrl: BASE_URL,
        apiKey: API_KEY_SENTINEL,
        model: MODEL,
        temperature: 0.8,
        maxTokens: 200,
        maxInputChars: 24000,
        rolePath: card,
      };
      env.PERSONA_AB_CONFIG_JSON = rawConfig !== undefined
        ? rawConfig
        : JSON.stringify(config ? { ...base, ...config } : base);
    } else {
      delete env.PERSONA_AB_CONFIG_JSON;
    }
    Object.assign(env, envExtra);

    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, ENTRY], {
      encoding: 'utf8',
      timeout: 120000,
      env,
      cwd: REPO_ROOT,
    });
    const stderr = result.stderr || '';
    const stubLine = (stderr.match(/\[stub\][^\r\n]*/) || [''])[0];
    const facts = Object.fromEntries([...stubLine.matchAll(/(\w+)=([^\s]+)/g)].map((match) => [match[1], match[2]]));
    return {
      status: result.status,
      stdout: result.stdout || '',
      stderr,
      attempts: Number(facts.attempts),
      configReads: Number(facts.configReads),
      stubSeen: Boolean(stubLine),
      output: `${result.stdout || ''}\n${stderr}`,
    };
  });
}

/** 三条命令都必须守住的底线：不碰真实配置/传输，不泄漏凭据。 */
function assertHygiene(run) {
  assert.equal(run.stubSeen, true, '预加载桩没有生效');
  assert.equal(run.configReads, 0, '不得读取真实 config.local.json');
  assert.equal(run.output.includes(API_KEY_SENTINEL), false, '输出泄漏 apiKey');
  assert.equal(run.output.includes('offline.invalid'), false, '输出泄漏 baseUrl');
  assert.equal(/sk-[A-Za-z0-9]{16,}/.test(run.output), false, '输出出现凭据形状');
  assert.equal(/Bearer\s+\S/i.test(run.output), false, '输出泄漏 Authorization');
}

test('正常路径：6 场景 × 2 变体 = 12 次尝试全部 200，退出 0', () => {
  const run = runEntry({ mode: 'ok' });
  assertHygiene(run);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.attempts, 12);
  assert.match(run.stdout, /HTTP 请求 12\/12/);
  assert.match(run.stdout, /状态 200 \/ 200 \/ 200 \/ 200 \/ 200 \/ 200 \/ 200 \/ 200 \/ 200 \/ 200 \/ 200 \/ 200/);
  assert.match(run.stdout, /公平性预检：通过/);
  assert.equal(run.stdout.split('\n').filter((line) => /^ {2}[AB]：/.test(line)).length, 12);
});

test('503：Brain 自己重试一次后停手，2/12，退出 1，且不输出原始错误', () => {
  const run = runEntry({ mode: 'http503' });
  assertHygiene(run);
  assert.equal(run.status, 1);
  assert.equal(run.attempts, 2);
  assert.match(run.stderr, /HTTP 503 服务端错误（Brain 重试已耗尽）/);
  assert.match(run.stderr, /HTTP 请求：2\/12/);
  assert.equal(run.stderr.includes('synthetic upstream failure'), false);
});

test('网络错误：每次重试一次成功，第 7 个请求被共享门挡下，恰好 12/12 不越额', () => {
  const run = runEntry({ mode: 'net-then-ok' });
  assertHygiene(run);
  assert.equal(run.status, 1);
  assert.equal(run.attempts, 12, '重试不得让总尝试超过 12');
  assert.match(run.stderr, /已达到 12 次 HTTP 请求上限，评估停止/);
  assert.match(run.stderr, /HTTP 请求：12\/12/);
  // 6 个请求各消耗 2 次（首试网络错误 + 重试成功），第 7 个请求在门禁处被拦。
  assert.match(run.stderr, /状态：ERR \/ 200/);
});

test('未注入合成配置时确实会去读本地配置——被守卫拦下，证明注入是唯一放行条件', () => {
  const run = runEntry({ mode: 'ok', injectConfig: false });
  assert.equal(run.stubSeen, true);
  assert.equal(run.configReads, 1, '未注入时旧入口仍会尝试读取本地配置');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /无法开始评测：无法读取 examples\/flandre\/config\.local\.json/);
  assert.equal(run.output.includes(API_KEY_SENTINEL), false);
});

test('坏配置一律在发请求前拒绝：退出 1、零尝试、错误里不带凭据或地址', () => {
  const missingCard = 'no-such-role-card.md';
  const cases = [
    { label: '顶层不是对象', raw: '[]', expect: /顶层必须是 JSON 对象/ },
    { label: '非 JSON', raw: '{not json', expect: /不是有效 JSON/ },
    { label: '缺 apiKey', patch: { apiKey: '' }, expect: /缺少有效的 apiKey/ },
    { label: '缺 model', patch: { model: '' }, expect: /缺少有效的 model/ },
    { label: '缺 baseUrl', patch: { baseUrl: '' }, expect: /缺少有效的 baseUrl/ },
    { label: 'baseUrl 非 HTTP(S)', patch: { baseUrl: 'ftp://offline.invalid/v1' }, expect: /baseUrl 不是有效的 HTTP\(S\) 地址/ },
    { label: 'temperature 负数', patch: { temperature: -1 }, expect: /temperature 不是有效数字/ },
    { label: 'maxTokens 0', patch: { maxTokens: 0 }, expect: /maxTokens 必须是正整数/ },
    { label: 'maxInputChars 小数', patch: { maxInputChars: 0.5 }, expect: /maxInputChars 必须是正整数/ },
    { label: '角色卡不存在', patch: { rolePath: missingCard }, expect: /角色卡文件不存在或不可读/ },
  ];
  for (const entry of cases) {
    // 这些用例都在读取角色卡之前就退出，所以 rolePath 指一个不存在的名字即可。
    const run = runEntry({
      mode: 'ok',
      rawConfig: entry.raw,
      config: entry.patch ? { rolePath: missingCard, ...entry.patch } : undefined,
    });
    assert.equal(run.status, 1, entry.label);
    assert.equal(run.attempts, 0, `${entry.label}：不得发起任何请求`);
    assert.match(run.stderr, entry.expect, entry.label);
    assert.equal(run.output.includes(API_KEY_SENTINEL), false, entry.label);
    assert.equal(run.output.includes('offline.invalid'), false, entry.label);
  }
});

test('401 / 纯网络错误 / 静默：失败类别如实、静默是合法结果、都不越额', () => {
  const unauthorized = runEntry({ mode: 'http401' });
  assertHygiene(unauthorized);
  assert.equal(unauthorized.status, 1);
  assert.equal(unauthorized.attempts, 1, '4xx 不重试');
  assert.match(unauthorized.stderr, /HTTP 401 认证\/权限失败/);
  assert.equal(unauthorized.stderr.includes('synthetic unauthorized'), false);

  const network = runEntry({ mode: 'net-always' });
  assertHygiene(network);
  assert.equal(network.status, 1);
  assert.equal(network.attempts, 2, '网络错误只让 Brain 重试一次');
  assert.match(network.stderr, /网络错误，评估已中止/);

  const silent = runEntry({ mode: 'silent' });
  assertHygiene(silent);
  assert.equal(silent.status, 0);
  assert.equal(silent.attempts, 12);
  assert.equal(silent.stdout.split('\n').filter((line) => /^ {2}[AB]："（静默）"$/.test(line)).length, 12);
});

test('失败类别与读取失败：4xx / 超时 / 未知错误 / 越界响应 / 缺配置都有固定出口，且不带原文', () => {
  const notFound = runEntry({ mode: 'http404' });
  assertHygiene(notFound);
  assert.equal(notFound.status, 1);
  assert.equal(notFound.attempts, 1);
  assert.match(notFound.stderr, /HTTP 404 客户端错误/);

  const timedOut = runEntry({ mode: 'timeout' });
  assertHygiene(timedOut);
  assert.equal(timedOut.status, 1);
  assert.match(timedOut.stderr, /请求超时（单次上限 30 秒）/);

  const generic = runEntry({ mode: 'generic' });
  assertHygiene(generic);
  assert.equal(generic.status, 1);
  assert.match(generic.stderr, /模型调用失败（未输出原始错误）/);
  assert.equal(generic.stderr.includes('synthetic-non-json'), false);

  const redirect = runEntry({ mode: 'redirect' });
  assertHygiene(redirect);
  assert.equal(redirect.status, 1);
  assert.match(redirect.stderr, /模型响应越过了已授权端点/);
  assert.equal(redirect.output.includes('elsewhere.invalid'), false);

  // 配置文件不存在（ENOENT）与"读不了"是两条不同的出口。
  const missing = runEntry({ mode: 'ok', injectConfig: false, envExtra: { PERSONA_AB_GUARD_MODE: 'enoent' } });
  assert.equal(missing.status, 1);
  assert.equal(missing.attempts, 0);
  assert.match(missing.stderr, /缺少 examples\/flandre\/config\.local\.json/);

  // LLM_MAX_INPUT_CHARS 覆盖值非法也必须拒绝，且不允许回落到配置里的合法值。
  const badEnvBudget = runEntry({ mode: 'ok', envExtra: { LLM_MAX_INPUT_CHARS: 'not-a-number' } });
  assertHygiene(badEnvBudget);
  assert.equal(badEnvBudget.status, 1);
  assert.equal(badEnvBudget.attempts, 0);
  assert.match(badEnvBudget.stderr, /maxInputChars 必须是正整数/);
});

test('环境变量优先于合成配置：模型名以环境变量为准，凭据仍不外泄', () => {
  const run = runEntry({ mode: 'ok', envExtra: { LLM_MODEL: 'env-priority-model' } });
  assertHygiene(run);
  assert.equal(run.status, 0);
  assert.equal(run.attempts, 12);
  assert.match(run.stdout, /模型：env-priority-model/);
  assert.equal(run.output.includes(MODEL), false, '配置里的模型名不应覆盖环境变量');
});
