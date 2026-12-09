#!/usr/bin/env node
/**
 * 隔离的浏览器 QA 预览 · preview-presence
 * ─────────────────────────────────────────────────────────────
 * 给浏览器验收（Codex）用的**隔离预览**，不是独立 demo：
 *
 *   - 跑的是本次真实网页源码：`examples/flandre/index.html` + `createFlandreServer`
 *     的真实路由（/api/presence、/api/presence/messages、/api/presence/settings、
 *     /api/companion/status、/api/chat），与生产入口走同一套 presence 接线
 *     （PresenceStateStore + createPresenceSession）；
 *   - 只监听 `127.0.0.1`，端口用 `--port` 指定，缺省自动挑一个空闲端口；
 *   - 状态文件与记忆都在临时目录：不读也不写 `examples/flandre/data/`；
 *   - 不调用 `loadWebConfig()`，因此完全不读 `config.local.json` / 生产历史 / 密钥；
 *   - 模型是内存假模型：不联网、不调用真实模型；页面底部会显示 `preview-fake-model`；
 *   - 不启动 QQ、不发真实消息、不注册计划任务、不采集截图/窗口/应用内容。
 *
 * 用法：
 *   node examples/flandre/test/support/preview-presence.mjs
 *   node examples/flandre/test/support/preview-presence.mjs --port 8899 --state-dir <空目录>
 *
 * 重启持久化 QA：停止后用**同一个** `--state-dir` 再启动一次，冷却会被恢复，
 * 冷却窗口内不会再补发欢迎；状态文件就是该目录里的 `presence-web-state.json`。
 *
 * 停止：Ctrl+C（或 SIGTERM）。自动临时目录会被清理；显式 `--state-dir` 会保留。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Humanizer } from '../../../../packages/companion/src/humanize.js';
import { Memory } from '../../../../packages/companion/src/memory.js';
import { PresenceRuntime } from '../../../../packages/companion/src/presence-runtime.js';
import { PresenceStateStore } from '../../../../packages/companion/src/presence/persistence.js';
import {
  createFlandreServer,
  resolvePresenceSensorEndpoint,
} from '../../server.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLANDRE_DIR = path.resolve(HERE, '..', '..');

/** 预览用的短阈值：几十秒内就能看到 离场 → 回来 → 欢迎，而不是等 5 分钟。 */
const PREVIEW_PRESENCE = Object.freeze({
  enabled: true,
  returnAfterMs: 0,
  workAfterMs: 30 * 60 * 1000,
  cooldownMs: 2 * 60 * 1000,
});
const PREVIEW_IDLE_MS = 20_000;
const PREVIEW_AWAY_MS = 60_000;

function parseArgs(argv) {
  const options = { port: 0, stateDir: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--port') {
      const value = Number(argv[index + 1]);
      if (!Number.isFinite(value) || value < 1 || value > 65535) throw new Error('--port 必须是 1–65535');
      options.port = Math.trunc(value);
      index += 1;
    } else if (arg === '--state-dir') {
      const value = argv[index + 1];
      if (!value) throw new Error('--state-dir 需要一个目录');
      options.stateDir = path.resolve(value);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('node examples/flandre/test/support/preview-presence.mjs [--port <n>] [--state-dir <dir>]');
      process.exit(0);
    } else {
      throw new Error('未知参数：' + arg);
    }
  }
  return options;
}

/** 让操作系统挑一个空闲端口（只用于 loopback；随后立刻释放给真实服务用）。 */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function prepareStateDir(requested) {
  if (requested) {
    fs.mkdirSync(requested, { recursive: true });
    return { dir: requested, temporary: false };
  }
  return { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-preview-presence-')), temporary: true };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const port = options.port || await findFreePort();
  const state = prepareStateDir(options.stateDir);
  const stateFile = path.join(state.dir, 'presence-web-state.json');
  const memoryDir = path.join(state.dir, 'memory');

  // 假模型：本地回显，不联网、不读 API key、不调用任何供应商。
  const fakeBrain = {
    reply: async ({ text }) => ({ text: '［预览·假模型］我听到了：' + String(text || '').trim().slice(0, 60) }),
  };
  const runtime = new PresenceRuntime({ idleMs: PREVIEW_IDLE_MS, awayMs: PREVIEW_AWAY_MS });
  const memory = new Memory({ dir: memoryDir, layoutVersion: 1 });
  const store = new PresenceStateStore({ file: stateFile });
  const config = {
    // apiKey 只用来让 /api/chat 走过配置检查；brain 是假模型，永远不会把它发出去。
    apiKey: 'preview-local-placeholder',
    baseUrl: 'preview://fake-model',
    model: 'preview-fake-model',
    temperature: 0,
    maxTokens: 0,
    maxInputChars: 24000,
    humanize: { enabled: false },
    personaCoreSections: [],
    personaExtraPath: '',
    memoryRetrieval: { enabled: false, adapter: 'tail-window' },
    memoryLayoutVersion: 1,
    presence: { ...PREVIEW_PRESENCE },
    port,
  };

  const server = createFlandreServer({
    config,
    brain: fakeBrain,
    humanizer: new Humanizer({ enabled: false }),
    port,
    rootDir: FLANDRE_DIR,
    memory,
    presence: runtime,
    presenceStore: store,
  });

  const sensorEndpoint = resolvePresenceSensorEndpoint('', port);
  const url = 'http://127.0.0.1:' + port + '/';

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  // 机器可读的一行：URL、端点、状态文件、清理方式。
  console.log(JSON.stringify({
    kind: 'flandre-preview-presence',
    url,
    port,
    sensorEndpoint,
    stateFile,
    memoryDir,
    temporaryState: state.temporary,
    pid: process.pid,
    fakeModel: true,
    loopbackOnly: true,
  }));
  console.log('[预览] 真实网页源码 + 真实 presence 路由；假模型、无外网、无生产数据。');
  console.log('[预览] 状态文件：' + stateFile);
  console.log('[预览] 传感器（可选）：powershell.exe -NoProfile -File .\\scripts\\flandre-presence-host.ps1 -Once -Endpoint ' + sensorEndpoint);
  console.log('[预览] 停止：Ctrl+C（或 kill ' + process.pid + '）'
    + (state.temporary ? '；停止后临时目录会被清理。' : '；显式 --state-dir 会保留。'));

  const shutdown = (signal) => {
    console.log('[预览] 收到 ' + signal + '，关闭 loopback 服务…');
    server.close(() => {
      if (state.temporary) {
        try { fs.rmSync(state.dir, { recursive: true, force: true }); } catch { /* 清理失败不影响退出 */ }
      }
      console.log('[预览] 已停止。');
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('[预览] 启动失败：' + (error?.message || error));
  process.exitCode = 1;
});
