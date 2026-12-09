/**
 * 网页入口 · 在场持久化（T6 / C-P3、C-01、C-02）离线测试
 * ─────────────────────────────────────────────────────────────
 * 用**真实的** T3 模块（PresenceStateStore + createPresenceSession）跑真实
 * createFlandreServer 路由，不 listen、不联网、不调模型、不读生产 data/：
 *
 *   - 重启恢复冷却：欢迎过了就真的过了，重启后不补发旧欢迎；
 *   - 冷却到期后仍然可以再次欢迎（恢复的不是「永久静音」）；
 *   - 损坏 / 多字段 / 超限的状态文件 fail-closed：当作没有状态重启；
 *   - 禁用互动时清空状态文件，重新启用从干净状态开始；
 *   - 多客户端 cursor 语义、跨实例 cursor 不回放保持原样；
 *   - 状态文件内容盲、与 QQ 分文件，且不把本地气泡记成「已送达」；
 *   - 默认端口 / 传感器端点一致且可配置（不读生产 config.local.json）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { PresenceRuntime } from '../../../packages/companion/src/presence-runtime.js';
import { PresenceInteractionPolicy } from '../../../packages/companion/src/presence-interaction.js';
import {
  PresenceStateStore,
  PRESENCE_STATE_KEYS,
  PRESENCE_STATE_VERSION,
  PRESENCE_STATE_KIND,
} from '../../../packages/companion/src/presence/persistence.js';
import {
  createFlandreServer,
  loadWebConfig,
  readPresenceStatePath,
  resolvePresenceSensorEndpoint,
  DEFAULT_PRESENCE_STATE_PATH,
  DEFAULT_WEB_PORT,
} from '../server.js';

const T0 = Date.parse('2026-11-17T02:00:00.000Z');
const MINUTE = 60_000;
const HOST = '127.0.0.1:8799';
const IDLE_MS = 60_000;
const AWAY_MS = 30 * MINUTE;
const COOLDOWN_MS = 90 * MINUTE;

const BASE_CONFIG = {
  apiKey: 'test-key',
  baseUrl: 'http://127.0.0.1/v1',
  model: 'web-model',
  temperature: 0.8,
  maxTokens: 500,
  maxInputChars: 24000,
  humanize: { enabled: false },
  personaCoreSections: [],
  personaExtraPath: '',
  memoryRetrieval: { enabled: false, adapter: 'tail-window' },
  memoryLayoutVersion: 1,
  presence: { enabled: true, returnAfterMs: 0, workAfterMs: 10 * 60 * MINUTE, cooldownMs: COOLDOWN_MS },
};

/** 不 listen 端口，直接调用 http.Server 的 request handler。 */
function invoke(server, { method, url, body, host = HOST }) {
  const handler = server.listeners('request')[0];
  assert.equal(typeof handler, 'function', 'server 应提供 request handler');
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')]);
  req.method = method;
  req.url = url;
  req.headers = { host };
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

const getJson = async (server, url) => {
  const response = await invoke(server, { method: 'GET', url });
  return { status: response.status, body: JSON.parse(response.body) };
};
const postJson = async (server, url, value) => {
  const response = await invoke(server, { method: 'POST', url, body: JSON.stringify(value) });
  return { status: response.status, body: JSON.parse(response.body) };
};

function tempStateFile(t, name = 'presence-web-state.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-presence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, name) };
}

/**
 * 造一台网页服务：时钟、runtime、policy、store 全部注入，但用的都是真实模块。
 * `clock` 是可变引用，重启测试里两个实例可以共享同一段时间。
 */
function makeServer(t, { file, clock, config = BASE_CONFIG, brain } = {}) {
  const runtime = new PresenceRuntime({ idleMs: IDLE_MS, awayMs: AWAY_MS, clock });
  const interaction = new PresenceInteractionPolicy({ ...(config.presence || {}), now: clock });
  const store = new PresenceStateStore({ file, now: clock });
  const server = createFlandreServer({
    config,
    brain: brain || { reply: async () => ({ text: '收到' }) },
    humanizer: new Humanizer({ enabled: false }),
    port: 8799,
    presence: runtime,
    interaction,
    presenceStore: store,
    now: clock,
  });
  assert.equal(server.listening, false, '测试不得真正监听端口');
  t.after(() => { try { server.close(); } catch { /* 未监听时 close 会报错，忽略 */ } });
  return { server, runtime, interaction, store };
}

/** 离场 + 回来：让 policy 有理由产生一条「欢迎回来」。 */
async function awayAndReturn(server, at) {
  const away = await postJson(server, '/api/presence', { kind: 'heartbeat', at: at + 31 * MINUTE });
  assert.equal(away.status, 200);
  const events = away.body.events.map((event) => event.type);
  assert.equal(events.includes('presence.away'), true, '心跳应先结算离场');
  const back = await postJson(server, '/api/presence', { kind: 'activity', at: at + 31 * MINUTE + 1_000 });
  assert.equal(back.status, 200);
  return at + 31 * MINUTE + 1_000;
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('restart keeps the welcome cooldown, never replays history, and expires on time', async (t) => {
  const { file } = tempStateFile(t);
  let clock = T0;
  const now = () => clock;

  const first = makeServer(t, { file, clock: now });
  const initialCursor = (await getJson(first.server, '/api/presence/messages')).body.cursor;

  await postJson(first.server, '/api/presence', { kind: 'activity', at: T0 });
  const at = await awayAndReturn(first.server, T0);

  const queued = await getJson(first.server, '/api/presence/messages?after=' + encodeURIComponent(initialCursor));
  assert.equal(queued.body.messages.length, 1, '第一次离场回来应有一条欢迎');
  assert.equal(queued.body.messages[0].kind, 'welcome-back');

  // 状态文件：真实 PresenceStateStore 写出来的封闭 schema，一条正文都没有。
  assert.equal(fs.existsSync(file), true, '会话应把状态原子写进 data/presence-web-state.json');
  const saved = readState(file);
  assert.equal(saved.kind, PRESENCE_STATE_KIND);
  assert.equal(saved.version, PRESENCE_STATE_VERSION);
  assert.deepEqual(Object.keys(saved).sort(), ['kind', ...PRESENCE_STATE_KEYS].sort(), '只允许白名单字段');
  assert.equal(typeof saved.cooldowns.welcome, 'number', '欢迎冷却必须落盘');
  assert.equal(saved.cooldowns.welcome, at);
  assert.deepEqual(saved.deliveredIds, [], '本地气泡只是入队，绝不记成已送达');
  assert.equal(path.basename(file), 'presence-web-state.json');

  // 模拟进程正常退出：close 时把最后一帧状态落盘。
  first.server.emit('close');

  // ── 重启：新 runtime / 新 policy / 新 store，只有状态文件是旧的 ──
  const second = makeServer(t, { file, clock: now });
  const status = await getJson(second.server, '/api/companion/status');
  assert.equal(status.body.presence.persistence.enabled, true);
  assert.equal(status.body.presence.persistence.restored, true, '重启应从状态文件恢复');
  assert.equal(status.body.presence.sensor, 'unknown', '没有新信号时不声称传感器已连接');
  assert.equal(status.body.presence.state, 'unknown', '恢复的旧状态不得冒充在场');

  const restartedCursor = (await getJson(second.server, '/api/presence/messages')).body.cursor;
  assert.notEqual(restartedCursor, initialCursor, '新实例 cursor 不复用旧实例');
  const replay = await getJson(second.server, '/api/presence/messages?after=' + encodeURIComponent(initialCursor));
  assert.deepEqual(replay.body.messages, [], '重启后旧 cursor 不回放历史欢迎');

  // 冷却期内再回来一次：policy 是新的，冷却只能由持久化会话拦住。
  clock = at + 2 * MINUTE;
  const cursorB = (await getJson(second.server, '/api/presence/messages')).body.cursor;
  await awayAndReturn(second.server, at + 2 * MINUTE);
  const suppressed = await getJson(second.server, '/api/presence/messages?after=' + encodeURIComponent(cursorB));
  assert.deepEqual(suppressed.body.messages, [], '重启后仍在冷却期内，不补欢迎');

  // 冷却到期后允许再次欢迎：恢复的是冷却，不是永久静音。
  clock = at + COOLDOWN_MS + 5 * MINUTE;
  const cursorC = (await getJson(second.server, '/api/presence/messages')).body.cursor;
  await awayAndReturn(second.server, at + COOLDOWN_MS + 5 * MINUTE);
  const expired = await getJson(second.server, '/api/presence/messages?after=' + encodeURIComponent(cursorC));
  assert.equal(expired.body.messages.length, 1, '冷却到期后应能再次欢迎');
  assert.notEqual(expired.body.messages[0].id, queued.body.messages[0].id, '消息 id 不跨实例复用');
});

test('corrupt, unexpected or oversized state fails closed and is replaced by a clean one', async (t) => {
  const { file } = tempStateFile(t);
  const clock = () => T0;

  fs.writeFileSync(file, '{ not json', 'utf8');
  const broken = makeServer(t, { file, clock });
  const brokenStatus = await getJson(broken.server, '/api/companion/status');
  assert.equal(brokenStatus.body.presence.persistence.restored, false, '坏文件不得被当成状态');
  assert.equal(brokenStatus.body.presence.state, 'unknown');

  const activity = await postJson(broken.server, '/api/presence', { kind: 'activity', at: T0 });
  assert.equal(activity.status, 200, '坏状态文件不能拖垮在场端点');
  assert.equal(activity.body.state, 'present');

  // 随后的一次写入会以完整 JSON 覆盖坏文件（原子 rename），并且仍然只含白名单字段。
  const rewritten = readState(file);
  assert.equal(rewritten.version, PRESENCE_STATE_VERSION);
  assert.deepEqual(Object.keys(rewritten).sort(), ['kind', ...PRESENCE_STATE_KEYS].sort());
  assert.equal(JSON.stringify(rewritten).includes('not json'), false);

  // 多出来的字段（例如有人把正文塞进来）同样 fail-closed。
  fs.writeFileSync(file, JSON.stringify({
    kind: PRESENCE_STATE_KIND,
    version: PRESENCE_STATE_VERSION,
    state: 'present',
    updatedAt: T0,
    text: 'PRIVATE-CHAT-BODY',
    deliveredIds: [],
  }), 'utf8');
  const dirty = makeServer(t, { file, clock });
  const dirtyStatus = await getJson(dirty.server, '/api/companion/status');
  assert.equal(dirtyStatus.body.presence.persistence.restored, false);
  await postJson(dirty.server, '/api/presence', { kind: 'activity', at: T0 });
  const cleaned = readState(file);
  assert.equal(JSON.stringify(cleaned).includes('PRIVATE-CHAT-BODY'), false, '正文不得被写回状态文件');

  // 超限文件：按 oversized 忽略，不猜测内容。
  fs.writeFileSync(file, ' '.repeat(70 * 1024), 'utf8');
  const oversized = makeServer(t, { file, clock });
  const oversizedStatus = await getJson(oversized.server, '/api/companion/status');
  assert.equal(oversizedStatus.body.presence.persistence.restored, false);
  assert.equal(oversizedStatus.body.presence.state, 'unknown');
});

test('disabling clears the state file and re-enabling starts from a clean cooldown', async (t) => {
  const { file } = tempStateFile(t);
  let clock = T0;
  const now = () => clock;
  const { server } = makeServer(t, { file, clock: now });

  const startCursor = (await getJson(server, '/api/presence/messages')).body.cursor;
  await postJson(server, '/api/presence', { kind: 'activity', at: T0 });
  const at = await awayAndReturn(server, T0);
  const firstMessage = (await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(startCursor))).body.messages[0];
  assert.equal(firstMessage.kind, 'welcome-back');
  const firstMessageId = firstMessage.id;
  const cursorBefore = (await getJson(server, '/api/presence/messages')).body.cursor;
  assert.equal(fs.existsSync(file), true, '关闭前应已持久化冷却');

  const disabled = await postJson(server, '/api/presence/settings', { enabled: false });
  assert.deepEqual(disabled.body, { ok: true, enabled: false });
  assert.equal(fs.existsSync(file), false, '禁用互动必须清空在场状态文件');

  const disabledStatus = await getJson(server, '/api/companion/status');
  assert.equal(disabledStatus.body.presence.enabled, false);
  assert.equal(disabledStatus.body.presence.persistence.restored, false);

  // 禁用期间传感器继续上报也不能把状态文件写回来（保持「已清空」）。
  await postJson(server, '/api/presence', { kind: 'activity', at: at + MINUTE });
  assert.equal(fs.existsSync(file), false, '禁用期间不得重新创建状态文件');
  server.emit('close');
  assert.equal(fs.existsSync(file), false, '禁用状态下退出也不得回写状态文件');

  // 重新启用：即使仍在原来的冷却窗口内，也应能再次欢迎（旧冷却已被清空）。
  const enabled = await postJson(server, '/api/presence/settings', { enabled: true });
  assert.deepEqual(enabled.body, { ok: true, enabled: true });
  clock = at + MINUTE;
  // 清空队列不重置序号（消息 id 因此不会复用），所以 cursor 仍停在旧位置。
  const cursorAfter = (await getJson(server, '/api/presence/messages')).body.cursor;
  assert.equal(cursorAfter, cursorBefore);
  await awayAndReturn(server, at + MINUTE);
  const reopened = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(cursorAfter));
  assert.equal(reopened.body.messages.length, 1, '重新启用后从干净状态开始');
  assert.notEqual(reopened.body.messages[0].id, firstMessageId, '旧消息已清空，不会用同一个 id 复活');

  // 关闭时清空的旧消息不会因为 cursor 没变而回放。
  const stale = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(cursorBefore));
  assert.deepEqual(stale.body.messages, reopened.body.messages, '旧游标只能看到新消息，旧欢迎已清空');
  assert.equal(stale.body.messages.some((message) => message.id === firstMessageId), false);
});

test('multi-client cursors stay independent and never consume each other', async (t) => {
  const { file } = tempStateFile(t);
  const clock = () => T0;
  const { server } = makeServer(t, { file, clock });

  const cursorA = (await getJson(server, '/api/presence/messages')).body.cursor;
  const cursorB = (await getJson(server, '/api/presence/messages')).body.cursor;
  assert.equal(cursorA, cursorB, '同一时刻两个客户端拿到相同的位置');

  await postJson(server, '/api/presence', { kind: 'activity', at: T0 });
  await awayAndReturn(server, T0);

  const clientA = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(cursorA));
  assert.equal(clientA.body.messages.length, 1);
  const clientB = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(cursorB));
  assert.deepEqual(clientB.body.messages, clientA.body.messages, 'GET 幂等：一个客户端读取不影响另一个');

  // A 用返回的新 cursor 继续取：没有新消息，也不会因为 B 还在旧位置而重复。
  const clientAAgain = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(clientA.body.cursor));
  assert.deepEqual(clientAAgain.body.messages, []);
  assert.equal(clientAAgain.body.cursor, clientA.body.cursor);

  // 未知 / 畸形 / 其它实例的 cursor 一律空结果。
  for (const bad of ['garbage', 'presence:000000000000:1', 'presence:' + 'f'.repeat(12) + ':9']) {
    const result = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(bad));
    assert.deepEqual(result.body.messages, [], '非法 cursor: ' + bad);
  }
});

test('the web state file stays content-blind, separate from QQ, and never claims delivery', async (t) => {
  const { dir, file } = tempStateFile(t);
  const clock = () => T0;
  const marker = 'PRIVATE-CHAT-MARKER';
  const { server } = makeServer(t, {
    file,
    clock,
    brain: { reply: async () => ({ text: '好的，' + marker }) },
  });

  const chat = await postJson(server, '/api/chat', { text: '你好呀 ' + marker, history: [] });
  assert.equal(chat.status, 200);
  await postJson(server, '/api/presence', { kind: 'activity', at: T0 });
  await awayAndReturn(server, T0);

  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes(marker), false, '聊天/气泡正文不得进入状态文件');
  assert.equal(raw.includes('欢迎'), false, '状态文件不存气泡文案');
  for (const forbidden of ['text', 'title', 'url', 'account', 'transcript', 'window', 'app']) {
    assert.equal(Object.prototype.hasOwnProperty.call(readState(file), forbidden), false, '状态文件不得有 ' + forbidden + ' 字段');
  }
  assert.notEqual(path.basename(file), 'presence-qq-state.json', 'Web 与 QQ 必须分文件');
  assert.equal(file.startsWith(dir), true);

  // 本地气泡只是「排队等页面取」，台账里没有任何 sent/accepted 记录。
  const saved = readState(file);
  assert.deepEqual(saved.deliveredIds, []);
  assert.equal(saved.cooldowns.welcome, T0 + 31 * MINUTE + 1_000);
});

test('default port and sensor endpoint stay consistent and configurable', (t) => {
  // 默认状态文件在 examples/flandre/data 下，且与 QQ 分开。
  assert.equal(DEFAULT_PRESENCE_STATE_PATH, path.join('data', 'presence-web-state.json'));
  assert.equal(readPresenceStatePath(undefined), path.resolve('examples/flandre', DEFAULT_PRESENCE_STATE_PATH));
  assert.equal(readPresenceStatePath(''), path.resolve('examples/flandre', DEFAULT_PRESENCE_STATE_PATH));
  assert.throws(() => readPresenceStatePath(42), /presenceStatePath 必须是字符串/);
  assert.throws(() => readPresenceStatePath('data/presence-web-state.txt'), /\.json/);

  // 传感器端点：默认跟随实际端口（默认端口常量一致），显式配置必须同端口。
  assert.equal(DEFAULT_WEB_PORT, 8787);
  assert.equal(resolvePresenceSensorEndpoint('', DEFAULT_WEB_PORT), 'http://127.0.0.1:8787/api/presence');
  assert.equal(resolvePresenceSensorEndpoint('', 9123), 'http://127.0.0.1:9123/api/presence');
  assert.equal(
    resolvePresenceSensorEndpoint('http://127.0.0.1:9123/api/presence', 9123),
    'http://127.0.0.1:9123/api/presence',
  );
  assert.throws(() => resolvePresenceSensorEndpoint('http://127.0.0.1:8788/api/presence', 8787), /端口必须与网页服务端口一致/);
  assert.throws(() => resolvePresenceSensorEndpoint('https://127.0.0.1:8787/api/presence', 8787), /只支持 http/);
  assert.throws(() => resolvePresenceSensorEndpoint('http://10.0.0.2:8787/api/presence', 8787), /只允许 127\.0\.0\.1/);
  assert.throws(() => resolvePresenceSensorEndpoint('http://127.0.0.1:8787/other', 8787), /\/api\/presence/);
  assert.throws(() => resolvePresenceSensorEndpoint(5, 8787), /presenceSensorEndpoint 必须是字符串/);

  // 配置归一化：只读临时配置文件，绝不碰生产 config.local.json。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-presence-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, JSON.stringify(value), 'utf8');
    return target;
  };

  const defaults = loadWebConfig({ file: write('defaults.json', { apiKey: '' }) });
  assert.equal(defaults.config.presenceStatePath, path.resolve('examples/flandre', DEFAULT_PRESENCE_STATE_PATH));
  assert.equal(defaults.config.presenceSensorEndpoint, '');

  const custom = loadWebConfig({
    file: write('custom.json', {
      apiKey: '',
      port: 9123,
      presenceStatePath: 'work/presence-test.json',
      presenceSensorEndpoint: 'http://127.0.0.1:9123/api/presence',
    }),
  });
  assert.equal(custom.config.presenceStatePath, path.resolve('examples/flandre', 'work/presence-test.json'));
  assert.equal(resolvePresenceSensorEndpoint(custom.config.presenceSensorEndpoint, 9123), 'http://127.0.0.1:9123/api/presence');
  assert.throws(() => resolvePresenceSensorEndpoint(custom.config.presenceSensorEndpoint, DEFAULT_WEB_PORT), /端口必须与网页服务端口一致/);

  // 示例配置必须带上这两个键（并保持默认端口 8787），文档与实际行为一致。
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.equal(example.port, DEFAULT_WEB_PORT);
  assert.equal(example.presenceStatePath, '');
  assert.equal(example.presenceSensorEndpoint, '');
  assert.equal(example.presence.enabled, true);
});
