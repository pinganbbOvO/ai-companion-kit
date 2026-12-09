#!/usr/bin/env node
/**
 * 芙兰 QA 控制台 · Flandre QA Console
 * ─────────────────────────────────────────────────────────────
 * 本地开发/测试用的小控制台：在 127.0.0.1 起一个只读页面，用固定 profile
 * 跑现有的自检与测试命令，并把「运行状态 / 退出码 / 有界输出」显示出来。
 *
 * 边界（有意为之）：
 *   - 只用 Node 内置模块，不装依赖、不联网、不碰 OneBot/QQ 凭据；
 *   - 只执行本文件里写死的 profile，请求体里的任何命令文本都不会被执行；
 *   - 子进程 cwd 固定为仓库根，环境变量先剔除凭据类变量再传下去；
 *   - 输出在内存里有上限（默认 64KB），HTTP 响应同样有界；
 *   - 最终状态只看真实退出码，不靠解析输出「猜成功」；
 *   - 同一时间只允许一个 run；服务退出时杀掉正在跑的子进程。
 *
 * 用法：
 *   node scripts/flandre-test-dashboard.mjs            # 8790-8799 里找第一个空闲端口
 *   node scripts/flandre-test-dashboard.mjs --port 8791
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 仓库根：本文件在 scripts/ 下，向上一级就是 canonical root。 */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const HOST = '127.0.0.1';
/** 首选端口，被占用时依次向后找。 */
export const PREFERRED_PORTS = Object.freeze([8790, 8791, 8792, 8793, 8794, 8795, 8796, 8797, 8798, 8799]);
/** 内存里保留的输出上限（字符数；按 UTF-16 计，足够覆盖这些命令）。 */
export const MAX_OUTPUT_CHARS = 64 * 1024;
/** POST 请求体上限。 */
export const MAX_BODY_BYTES = 4 * 1024;

/** 凭据类环境变量的判定规则：命中的一律不传给子进程，并从输出里抹掉。 */
const CREDENTIAL_PATTERN = /(API_?KEY|ACCESS_?TOKEN|AUTH_?TOKEN|PRIVATE_?KEY|SECRET|PASSWORD|CREDENTIAL|(^|_)TOKEN($|_))/i;

/**
 * 固定 profile：id → 展示信息。真正执行的命令由 commandsFor() 生成，
 * 请求方永远只能提交这些 id，不能提交命令文本。
 */
export const PROFILES = Object.freeze({
  smoke: Object.freeze({
    id: 'smoke',
    label: 'Smoke check',
    detail: 'node scripts/check.mjs',
  }),
  flandre: Object.freeze({
    id: 'flandre',
    label: 'Flandre tests',
    detail: 'node --test examples/flandre/test/*.test.mjs',
  }),
  companion: Object.freeze({
    id: 'companion',
    label: 'Companion tests',
    detail: 'node --test packages/companion/test/*.test.mjs',
  }),
  full: Object.freeze({
    id: 'full',
    label: 'Full suite',
    detail: 'node scripts/verify.mjs · 统一全量验证（全部测试 + 结构检查 + 文档）',
  }),
});

export const PROFILE_IDS = Object.freeze(Object.keys(PROFILES));

/** 列出某个目录下所有 *.test.mjs（排序稳定，避免 shell glob 的平台差异）。 */
function listTestFiles(root, relativeDir) {
  try {
    return fs.readdirSync(path.join(root, relativeDir))
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => relativeDir + '/' + name);
  } catch {
    return [];
  }
}

/**
 * 某个 profile 要按顺序执行的命令（每条是 node 的参数数组，不含 node 本身）。
 * 未知 profile 返回 null —— 调用方据此拒绝请求。
 *
 * full 只执行权威入口 scripts/verify.mjs（扫描发现全部 *.test.mjs + check + 文档），
 * 不再在这里维护一份平行文件清单 —— 否则 dashboard 会随着仓库新增测试目录而漏跑。
 *
 * @param {string} profileId
 * @param {string} [root]
 * @returns {string[][]|null}
 */
export function commandsFor(profileId, root = ROOT) {
  const flandre = () => ['--test', ...listTestFiles(root, 'examples/flandre/test')];
  const companion = () => ['--test', ...listTestFiles(root, 'packages/companion/test')];
  switch (profileId) {
    case 'smoke':
      return [['scripts/check.mjs']];
    case 'flandre':
      return [flandre()];
    case 'companion':
      return [companion()];
    case 'full':
      return [['scripts/verify.mjs']];
    default:
      return null;
  }
}

/** 展示用命令文本：只有固定脚本/相对路径，不含环境变量或绝对 node 路径。 */
function formatCommand(args) {
  return ['node', ...args].join(' ');
}

/** 剔除凭据类环境变量；其余原样保留（PATH / SystemRoot 等是子进程必需的）。 */
export function scrubEnv(env = process.env) {
  const scrubbed = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (typeof value !== 'string') continue;
    if (CREDENTIAL_PATTERN.test(key)) continue;
    scrubbed[key] = value;
  }
  return scrubbed;
}

/** 收集当前环境里凭据变量的值（用于从输出里抹掉，绝不返回给客户端）。 */
export function collectSecretValues(env = process.env) {
  const values = new Set();
  for (const [key, value] of Object.entries(env || {})) {
    if (!CREDENTIAL_PATTERN.test(key)) continue;
    const text = typeof value === 'string' ? value.trim() : '';
    if (text.length >= 4) values.add(text);
  }
  return [...values];
}

/** 把已知凭据值替换掉；用于输出缓冲与 HTTP 响应两层兜底。 */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

/**
 * 有界输出缓冲：超过上限时保留最后 maxChars 个字符，并置 truncated。
 * 尾部比头部有用（测试摘要和失败信息都在最后）。
 */
export function createOutputBuffer(maxChars = MAX_OUTPUT_CHARS) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.trunc(Number(maxChars))
    : MAX_OUTPUT_CHARS;
  let text = '';
  let truncated = false;
  return {
    append(chunk) {
      const value = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (!value) return;
      text += value;
      if (text.length > limit) {
        text = text.slice(text.length - limit);
        truncated = true;
      }
    },
    reset() {
      text = '';
      truncated = false;
    },
    get text() { return text; },
    get truncated() { return truncated; },
    get chars() { return text.length; },
    get limit() { return limit; },
  };
}

/**
 * 尽力解析测试/自检输出里的计数（spec 与 TAP 两种格式 + check.mjs 的中文汇总）。
 * 只用于展示：是否通过永远看退出码。
 *
 * @param {string} text
 * @returns {{tests?:number, pass?:number, fail?:number, warn?:number}|null}
 */
export function parseCounts(text) {
  const source = String(text || '');
  const counts = {};
  const add = (key, value) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return;
    counts[key] = (counts[key] || 0) + number;
  };
  // Node spec reporter：ℹ tests 194 / ℹ pass 194 / ℹ fail 0
  for (const match of source.matchAll(/^ℹ\s*(tests|pass|fail)\s+(\d+)\s*$/gm)) add(match[1], match[2]);
  // TAP 汇总：# tests 194 / # pass 194 / # fail 0
  for (const match of source.matchAll(/^#\s*(tests|pass|fail)\s+(\d+)\s*$/gm)) add(match[1], match[2]);
  // check.mjs：通过 120 · 失败 0 · 警告 10
  for (const match of source.matchAll(/通过\s*(\d+)\s*·\s*失败\s*(\d+)(?:\s*·\s*警告\s*(\d+))?/g)) {
    add('pass', match[1]);
    add('fail', match[2]);
    if (match[3] !== undefined) add('warn', match[3]);
  }
  return Object.keys(counts).length ? counts : null;
}

/**
 * 默认 runner：按 profile 顺序 spawn 子进程，stdout/stderr 实时 emit。
 * 子进程 cwd 固定为 root，env 使用剔除凭据后的副本；abort 时杀掉子进程。
 *
 * @param {object} [opts]
 * @param {string} [opts.root]
 * @param {object} [opts.env]
 * @param {string} [opts.nodePath]
 * @param {Function} [opts.spawnImpl] 测试注入用
 * @returns {(profileId:string, ctx:{emit?:Function, signal?:AbortSignal}) => Promise<{exitCode:number}>}
 */
export function createProcessRunner({
  root = ROOT, env = process.env, nodePath = process.execPath, spawnImpl = spawn,
} = {}) {
  const childEnv = scrubEnv(env);
  return async function run(profileId, { emit, signal } = {}) {
    const commands = commandsFor(profileId, root);
    if (!commands) throw new Error('unknown-profile');
    let exitCode = 0;
    for (const args of commands) {
      emit?.('$ ' + formatCommand(args) + '\n');
      if (args[0] === '--test' && args.length === 1) {
        emit?.('[dashboard] 没有找到这个 profile 的测试文件\n');
        if (exitCode === 0) exitCode = 1;
        continue;
      }
      const code = await runOnce(nodePath, args, { root, env: childEnv, emit, signal, spawnImpl });
      if (code !== 0 && exitCode === 0) exitCode = code;
    }
    return { exitCode };
  };
}

/** 跑一条命令；返回退出码（被信号杀掉或启动失败都算非零）。 */
function runOnce(command, args, { root, env, emit, signal, spawnImpl }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        cwd: root,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve(1);
      return;
    }

    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve(Number.isFinite(code) ? code : 1);
    };
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* 进程可能已经退出 */ }
      finish(1);
    };

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => emit?.(chunk));
    child.stderr?.on?.('data', (chunk) => emit?.(chunk));
    child.on?.('error', () => finish(1));
    child.on?.('close', (code, childSignal) => finish(childSignal ? 1 : code));

    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * 创建 dashboard（HTTP server + 运行状态），不自动 listen、不自动跑任何 profile。
 *
 * @param {object} [opts]
 * @param {string} [opts.root]
 * @param {object} [opts.env]        用于剔除凭据与抹掉输出里的凭据值
 * @param {Function} [opts.runner]   (profileId, ctx) => Promise<{exitCode:number}>
 * @param {() => number} [opts.now]  时间源（测试注入）
 * @returns {{server:import('node:http').Server, startRun:Function, stop:Function,
 *   snapshot:Function, logPayload:Function, isRunning:Function}}
 */
export function createDashboard({
  root = ROOT, env = process.env, runner = createProcessRunner({ root, env }), now = () => Date.now(),
} = {}) {
  const secrets = collectSecretValues(env);
  const buffer = createOutputBuffer();
  const state = {
    status: 'idle', // idle | running | passed | failed
    profile: null,
    runId: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    exitCode: null,
    counts: null,
    error: '',
  };
  let active = null; // { controller, runId }
  let currentChild = null;

  const emit = (chunk) => buffer.append(redactSecrets(chunk, secrets));

  /** 启动一个固定 profile；并发时返回 busy，未知 profile 返回 unknown-profile。 */
  async function startRun(profileId) {
    if (active) return { ok: false, code: 409, error: 'busy' };
    if (typeof profileId !== 'string' || !Object.hasOwn(PROFILES, profileId)) {
      return { ok: false, code: 400, error: 'unknown-profile' };
    }
    const runId = state.runId + 1;
    state.status = 'running';
    state.profile = profileId;
    state.runId = runId;
    state.startedAt = new Date(now()).toISOString();
    state.finishedAt = null;
    state.durationMs = null;
    state.exitCode = null;
    state.counts = null;
    state.error = '';
    buffer.reset();

    const controller = new AbortController();
    const startedAtMs = now();
    active = { controller, runId };

    const execute = async () => {
      let exitCode = null;
      let failure = '';
      try {
        const result = await runner(profileId, {
          emit,
          signal: controller.signal,
          onChild: (child) => { currentChild = child; },
        });
        exitCode = Number.isFinite(result?.exitCode) ? Math.trunc(result.exitCode) : null;
      } catch {
        failure = 'runner-failed';
      }
      if (state.runId !== runId) return; // 被更新的运行取代（理论上不会发生）
      state.exitCode = exitCode;
      state.finishedAt = new Date(now()).toISOString();
      state.durationMs = Math.max(0, now() - startedAtMs);
      state.counts = parseCounts(buffer.text);
      state.error = failure;
      // 最终状态只看退出码；解析出的计数再好看也不能翻案。
      state.status = exitCode === 0 && !failure ? 'passed' : 'failed';
      active = null;
      currentChild = null;
    };
    // 后台执行：HTTP 立刻返回 202，页面靠轮询看进度。
    void execute();
    return { ok: true, code: 202, profile: profileId, runId };
  }

  /** 停止当前运行（杀子进程）并清掉 active，便于服务关闭。 */
  function stop() {
    try { active?.controller.abort(); } catch { /* 已结束 */ }
    try { currentChild?.kill('SIGTERM'); } catch { /* 已退出 */ }
  }

  /** GET /api/status 的载荷：只有状态与有界数字，不含输出正文。 */
  function snapshot() {
    return {
      ok: true,
      status: state.status,
      profile: state.profile,
      profileLabel: state.profile ? PROFILES[state.profile]?.label || '' : '',
      runId: state.runId,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      durationMs: state.durationMs,
      exitCode: state.exitCode,
      counts: state.counts,
      truncated: buffer.truncated,
      outputChars: buffer.chars,
      error: state.error,
      profiles: PROFILE_IDS.map((id) => ({ id, label: PROFILES[id].label, detail: PROFILES[id].detail })),
      serverTime: new Date(now()).toISOString(),
    };
  }

  /** GET /api/log 的载荷：有界输出 + 截断标记（已抹掉凭据值）。 */
  function logPayload() {
    return {
      ok: true,
      runId: state.runId,
      status: state.status,
      truncated: buffer.truncated,
      chars: buffer.chars,
      output: redactSecrets(buffer.text, secrets),
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://' + HOST);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const body = renderPage();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        json(res, 200, snapshot());
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/log') {
        json(res, 200, logPayload());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/run') {
        const body = await readBody(req);
        if (body.error) {
          json(res, body.error === 'body-too-large' ? 413 : 400, { ok: false, error: body.error });
          return;
        }
        let input;
        try {
          input = JSON.parse(body.text || '{}');
        } catch {
          json(res, 400, { ok: false, error: 'invalid-json' });
          return;
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          json(res, 400, { ok: false, error: 'invalid-body' });
          return;
        }
        const profile = input.profile;
        if (typeof profile !== 'string' || !Object.hasOwn(PROFILES, profile)) {
          json(res, 400, { ok: false, error: 'unknown-profile' });
          return;
        }
        const started = await startRun(profile);
        if (!started.ok) {
          json(res, started.code, { ok: false, error: started.error });
          return;
        }
        json(res, 202, { ok: true, profile: started.profile, runId: started.runId, status: 'running' });
        return;
      }
      if (url.pathname === '/api/status' || url.pathname === '/api/log' || url.pathname === '/api/run') {
        json(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      json(res, 404, { ok: false, error: 'not-found' });
    } catch {
      // 任何意外都只回一句固定文案：不输出堆栈、路径或环境。
      if (!res.headersSent) json(res, 500, { ok: false, error: 'server-error' });
      else res.end();
    }
  });

  server.on('close', () => stop());

  return { server, startRun, stop, snapshot, logPayload, isRunning: () => Boolean(active) };
}

/** 依次尝试候选端口；返回实际监听的端口。 */
export function listenWithFallback(server, { host = HOST, ports = PREFERRED_PORTS } = {}) {
  return new Promise((resolve, reject) => {
    let index = 0;
    const tryNext = () => {
      if (index >= ports.length) {
        reject(new Error('no-free-port'));
        return;
      }
      const port = ports[index];
      index += 1;
      const onError = (error) => {
        server.removeListener('listening', onListening);
        if (error?.code === 'EADDRINUSE' || error?.code === 'EACCES') tryNext();
        else reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const address = server.address();
        resolve(address && typeof address === 'object' ? address.port : port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    };
    tryNext();
  });
}

/** 有界读取请求体：超过上限后不再缓存（只把剩余数据读完），内存始终有界。 */
function readBody(req, max = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    let size = 0;
    let text = '';
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += Buffer.byteLength(chunk);
      if (size > max) {
        tooLarge = true;
        text = '';
        return;
      }
      text += chunk;
    });
    req.on('end', () => resolve(tooLarge ? { error: 'body-too-large' } : { text }));
    req.on('error', () => resolve({ error: 'body-error' }));
  });
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

/** 单页 UI：无外部资源，输出用 textContent 渲染，避免把测试输出当 HTML。 */
function renderPage() {
  const profileButtons = PROFILE_IDS.map((id) => (
    '<button class="run" data-profile="' + id + '">'
      + '<span class="name">' + escapeHtml(PROFILES[id].label) + '</span>'
      + '<span class="detail">' + escapeHtml(PROFILES[id].detail) + '</span>'
    + '</button>'
  )).join('\n        ');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Flandre QA Console</title>
<style>
  :root { color-scheme: light; --bg:#f6f7f9; --panel:#fff; --ink:#22242b; --muted:#6b6f7b; --line:#e3e5ea;
    --red:#b52c45; --red-soft:#fbeef1; --green:#1f6b4f; --green-soft:#e9f5ef; --amber:#8a5a00; --amber-soft:#fdf3dd; --blue:#33557f; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif; }
  main { max-width: 1080px; margin: 0 auto; padding: 28px 20px 60px; }
  h1 { margin:0; font-size:22px; letter-spacing:.2px; }
  .sub { margin:6px 0 22px; color:var(--muted); font-size:13px; }
  .profiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:10px; margin-bottom:18px; }
  .run { text-align:left; background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:12px 14px;
    cursor:pointer; font:inherit; color:inherit; }
  .run:hover { border-color:#c4c8d2; }
  .run:disabled { opacity:.5; cursor:not-allowed; }
  .run .name { display:block; font-weight:650; }
  .run .detail { display:block; margin-top:3px; color:var(--muted); font-size:12px; word-break:break-all; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px 18px; }
  .row { display:flex; align-items:center; gap:12px; flex-wrap:wrap; }
  .badge { display:inline-block; padding:3px 10px; border-radius:999px; font-size:12px; font-weight:650; letter-spacing:.4px; }
  .badge.idle { background:#eef0f4; color:var(--muted); }
  .badge.running { background:var(--amber-soft); color:var(--amber); }
  .badge.passed { background:var(--green-soft); color:var(--green); }
  .badge.failed { background:var(--red-soft); color:var(--red); }
  #meta { color:var(--muted); font-size:13px; }
  dl { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px 18px; margin:16px 0 6px; }
  dt { color:var(--muted); font-size:12px; }
  dd { margin:2px 0 0; font-variant-numeric:tabular-nums; font-size:14px; }
  .toolbar { display:flex; align-items:center; gap:12px; margin:14px 0 8px; }
  .toolbar button { border:1px solid var(--line); background:#fff; border-radius:7px; padding:5px 10px; cursor:pointer; font:inherit; font-size:13px; }
  #updated { color:var(--muted); font-size:12px; }
  .warn { background:var(--amber-soft); color:var(--amber); border-radius:7px; padding:6px 10px; font-size:12px; margin:8px 0; }
  pre { margin:10px 0 0; background:#14161c; color:#e7e9ee; border-radius:9px; padding:12px 14px; max-height:56vh;
    overflow:auto; font:12.5px/1.55 Consolas,"Courier New",monospace; white-space:pre-wrap; word-break:break-word; }
  .err { color:var(--red); font-size:13px; margin-top:8px; }
</style>
</head>
<body>
<main>
  <h1>Flandre QA Console</h1>
  <p class="sub">本地 QA 控制台 · 只监听 127.0.0.1 · 固定 profile · 不读凭据、不连外网</p>

  <section class="profiles">
        ${profileButtons}
  </section>

  <section class="panel">
    <div class="row">
      <span id="state" class="badge idle">idle</span>
      <span id="meta">还没有运行。点上面的按钮开始。</span>
    </div>
    <dl>
      <div><dt>开始时间</dt><dd id="started">—</dd></div>
      <div><dt>耗时</dt><dd id="duration">—</dd></div>
      <div><dt>退出码</dt><dd id="exit">—</dd></div>
      <div><dt>计数</dt><dd id="counts">—</dd></div>
      <div><dt>输出</dt><dd id="size">—</dd></div>
    </dl>
    <div class="toolbar">
      <button id="refresh" type="button">刷新</button>
      <span id="updated">尚未更新</span>
    </div>
    <div id="trunc" class="warn" hidden>输出超过上限，只保留最后 64 KB。</div>
    <pre id="log">（还没有输出）</pre>
    <div id="error" class="err" hidden></div>
  </section>
</main>
<script>
  const stateEl = document.querySelector('#state');
  const metaEl = document.querySelector('#meta');
  const startedEl = document.querySelector('#started');
  const durationEl = document.querySelector('#duration');
  const exitEl = document.querySelector('#exit');
  const countsEl = document.querySelector('#counts');
  const sizeEl = document.querySelector('#size');
  const truncEl = document.querySelector('#trunc');
  const logEl = document.querySelector('#log');
  const updatedEl = document.querySelector('#updated');
  const errorEl = document.querySelector('#error');
  const runButtons = Array.from(document.querySelectorAll('button.run'));
  let timer = null;

  function setButtons(disabled) { for (const button of runButtons) button.disabled = disabled; }
  function fmtTime(iso) { return iso ? new Date(iso).toLocaleTimeString() : '—'; }
  function fmtDuration(ms) { if (ms == null) return '—'; return (ms / 1000).toFixed(1) + ' s'; }
  function fmtCounts(counts) {
    if (!counts) return '—';
    const parts = [];
    if (counts.tests != null) parts.push('tests ' + counts.tests);
    if (counts.pass != null) parts.push('pass ' + counts.pass);
    if (counts.fail != null) parts.push('fail ' + counts.fail);
    if (counts.warn != null) parts.push('warn ' + counts.warn);
    return parts.length ? parts.join(' · ') : '—';
  }
  async function getJson(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  }

  function render(status, log) {
    stateEl.textContent = status.status;
    stateEl.className = 'badge ' + status.status;
    const profileLabel = status.profileLabel || '';
    metaEl.textContent = profileLabel ? ('profile：' + profileLabel) : '还没有运行。点上面的按钮开始。';
    startedEl.textContent = fmtTime(status.startedAt);
    durationEl.textContent = fmtDuration(status.durationMs);
    exitEl.textContent = status.exitCode == null ? '—' : String(status.exitCode);
    countsEl.textContent = fmtCounts(status.counts);
    sizeEl.textContent = status.outputChars == null ? '—' : (status.outputChars + ' chars');
    truncEl.hidden = !log.truncated;
    logEl.textContent = log.output || '（还没有输出）';
    updatedEl.textContent = '最后更新：' + new Date().toLocaleTimeString();
    setButtons(status.status === 'running');
    if (status.status === 'running') {
      metaEl.textContent = (profileLabel ? ('profile：' + profileLabel + ' · ') : '') + '运行中…';
      durationEl.textContent = status.startedAt
        ? fmtDuration(Date.now() - new Date(status.startedAt).getTime())
        : '—';
    }
  }

  async function refresh() {
    clearTimeout(timer);
    try {
      const [status, log] = await Promise.all([getJson('/api/status'), getJson('/api/log')]);
      errorEl.hidden = true;
      render(status, log);
      if (status.status === 'running') timer = setTimeout(refresh, 1000);
    } catch (error) {
      errorEl.hidden = false;
      errorEl.textContent = '刷新失败：' + (error.message || 'unknown');
      timer = setTimeout(refresh, 2000);
    }
  }

  async function run(profile) {
    errorEl.hidden = true;
    setButtons(true);
    try {
      await getJson('/api/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profile }),
      });
      await refresh();
    } catch (error) {
      setButtons(false);
      errorEl.hidden = false;
      errorEl.textContent = '启动失败：' + (error.message || 'unknown');
    }
  }

  for (const button of runButtons) button.addEventListener('click', () => run(button.dataset.profile));
  document.querySelector('#refresh').addEventListener('click', refresh);
  refresh();
</script>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

/** 解析 --port；非法值直接报错，不静默回退。 */
function readPortArg(argv) {
  const index = argv.indexOf('--port');
  if (index === -1) return null;
  const raw = argv[index + 1];
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('--port 需要 0-65535 的整数');
  }
  return port;
}

async function main() {
  const port = readPortArg(process.argv.slice(2));
  const dashboard = createDashboard({ root: ROOT });
  const ports = port === null ? PREFERRED_PORTS : [port];
  let actual;
  try {
    actual = await listenWithFallback(dashboard.server, { host: HOST, ports });
  } catch {
    console.error('[Flandre QA Console] 没有可用端口（8790-8799），请先释放端口再启动。');
    process.exitCode = 1;
    return;
  }
  const url = 'http://' + HOST + ':' + actual;
  console.log('[Flandre QA Console] ' + url);
  console.log('[Flandre QA Console] 固定 profile：' + PROFILE_IDS.join(' / '));

  const shutdown = () => {
    dashboard.stop();
    dashboard.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref?.();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(() => {
    console.error('[Flandre QA Console] 启动失败。');
    process.exitCode = 1;
  });
}

export default createDashboard;
