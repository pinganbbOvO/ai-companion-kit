/**
 * Web 后端集成 · 状态/通知接口与 persona-extra 对齐（离线）
 * ─────────────────────────────────────────────────────────────
 * 覆盖 Astra 审查提出的三个缺陷：
 *   1. /api/presence/messages 分页不能丢消息（>8 条也要全部拿到，cursor 精确）；
 *   2. cursor 带服务实例 id（重启/未知/过期游标不回放）、消息 id 不重用、多客户端幂等；
 *   3. Web 与 QQ 使用同一份已策展 persona-extra（有界、UTF-8、空值关闭、非法失败）。
 * 另覆盖 /api/companion/status 与 /api/presence/settings 的契约与安全边界。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { PresenceRuntime } from '../../../packages/companion/src/presence-runtime.js';
import { PresenceInteractionPolicy } from '../../../packages/companion/src/presence-interaction.js';
import { PresenceStateStore } from '../../../packages/companion/src/presence/persistence.js';
import { Role, PERSONA_CORE_SECTIONS, PERSONA_CORE_ORDER, PERSONA_CORE_MAX_CHARS } from '../../../packages/companion/src/role.js';
import { readPersonaExtra } from '../qq.js';
import {
  createFlandreServer, createWebRole, loadWebConfig, readWebPersonaExtra,
  DEFAULT_WEB_PERSONA_CORE_SECTIONS,
} from '../server.js';

const T0 = Date.parse('2026-10-30T10:00:00.000Z');
const HOST = '127.0.0.1:8799';
const FLANDRE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BASE_CONFIG = {
  apiKey: 'test-key',
  baseUrl: 'http://127.0.0.1/v1',
  model: 'web-model',
  temperature: 0.8,
  maxTokens: 500,
  maxInputChars: 24000,
  humanize: { enabled: false },
  personaCoreSections: [...PERSONA_CORE_ORDER],
  personaExtraPath: '',
  memoryRetrieval: { enabled: false, adapter: 'tail-window' },
  memoryLayoutVersion: 1,
  presence: { enabled: true, returnAfterMs: 0, workAfterMs: 1e9, cooldownMs: 0 },
};

/** 直接调用 http.Server 的 request handler（不 listen）。 */
function invoke(server, { method, url, body, host = HOST }) {
  const handler = server.listeners('request')[0];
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

function makeServer({ config = BASE_CONFIG, presence, interaction, memory = null, presenceMessageLimit = 32, presenceStore = null, now } = {}) {
  return createFlandreServer({
    config,
    brain: { reply: async () => ({ text: '收到' }) },
    humanizer: new Humanizer({ enabled: false }),
    port: 8799,
    presence,
    interaction,
    memory,
    presenceMessageLimit,
    presenceStore,
    ...(now ? { now } : {}),
  });
}

function tempFile(t, name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-extra-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

/** 让一次 away → returned 循环产生一条欢迎（返回新的时间锚点）。 */
async function awayAndReturn(server, at) {
  await postJson(server, '/api/presence', { kind: 'heartbeat', at: at + 60_000 });
  await postJson(server, '/api/presence', { kind: 'activity', at: at + 60_001 });
  return at + 60_002;
}

test('companion status exposes only safe persona/memory/presence state', async () => {
  const memory = { status: () => ({ layoutVersion: 2, ok: true, state: 'ready', counts: { records: 3 }, files: { dir: 'SECRET-PATH' } }) };
  const server = makeServer({
    config: { ...BASE_CONFIG, memoryLayoutVersion: 2, memoryRetrieval: { enabled: true, adapter: 'lexical' } },
    memory,
  });

  const { status, body } = await getJson(server, '/api/companion/status');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), ['memory', 'ok', 'persona', 'presence']);
  assert.deepEqual(body.persona, { enabled: true, sections: [...PERSONA_CORE_ORDER] });
  assert.deepEqual(body.memory, { layoutVersion: 2, retrieval: 'lexical', state: 'ready', ok: true });
  // 没有注入 store 时明说「未持久化」，且传感器没证据时状态只能是 unknown。
  assert.deepEqual(body.presence, {
    enabled: true,
    state: 'unknown',
    sensorConnected: false,
    sensor: 'unknown',
    persistence: { enabled: false, restored: false, cooldownMs: 0, activeMs: 0, sessionStarted: false },
  });
  assert.equal(JSON.stringify(body).includes('SECRET-PATH'), false, '不得泄露存储路径');

  // 人格关闭 / 记忆降级时也如实报告。
  const offServer = makeServer({
    config: { ...BASE_CONFIG, personaCoreSections: [] },
    memory: { status: () => ({ layoutVersion: 2, ok: false, state: 'missing' }) },
  });
  const off = await getJson(offServer, '/api/companion/status');
  assert.deepEqual(off.body.persona, { enabled: false, sections: [] });
  assert.deepEqual(off.body.memory, { layoutVersion: 2, retrieval: 'off', state: 'missing', ok: false });

  // 没有 memory 能力时报告 unavailable，而不是抛错。
  const bare = makeServer();
  const bareStatus = await getJson(bare, '/api/companion/status');
  assert.equal(bareStatus.body.memory.ok, false);
  assert.equal(bareStatus.body.memory.state, 'unavailable');
});

test('companion status reports sensor evidence honestly and exposes read-only persistence numbers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'presence-web-state.json');
  const store = new PresenceStateStore({ file });
  let clock = T0;
  const now = () => clock;
  const presence = new PresenceRuntime({ idleMs: 1_000, awayMs: 5_000, clock: now });
  const interaction = new PresenceInteractionPolicy({ returnAfterMs: 0, workAfterMs: 1e9, cooldownMs: 0, now });
  const server = makeServer({ presence, interaction, presenceStore: store, now });

  // 启动时：文件不存在 → 未恢复，但持久化已启用（只报告布尔/数字）。
  const initial = await getJson(server, '/api/companion/status');
  assert.deepEqual(initial.body.presence.persistence, {
    enabled: true, restored: false, cooldownMs: 0, activeMs: 0, sessionStarted: false,
  });
  assert.equal(initial.body.presence.sensor, 'unknown');
  assert.equal(initial.body.presence.state, 'unknown');

  // 传感器上报后：状态才允许变成 present。
  clock = T0;
  await postJson(server, '/api/presence', { kind: 'activity', at: T0 });
  const connected = await getJson(server, '/api/companion/status');
  assert.equal(connected.body.presence.sensor, 'connected');
  assert.equal(connected.body.presence.sensorConnected, true);
  assert.equal(connected.body.presence.state, 'present');
  assert.equal(connected.body.presence.persistence.enabled, true);

  // 超过传感器窗口没有新信号：不再声称在场，也不声称传感器已连接。
  clock = T0 + 91_000;
  const stale = await getJson(server, '/api/companion/status');
  assert.equal(stale.body.presence.sensor, 'disconnected');
  assert.equal(stale.body.presence.sensorConnected, false);
  assert.equal(stale.body.presence.state, 'unknown', '过期信号不能让页面继续显示在场');

  // 只读投影：没有文本、路径或 intent id。
  const blob = JSON.stringify(stale.body.presence);
  assert.doesNotMatch(blob, /欢迎|休息/, '状态里不得出现本地气泡文案');
  assert.equal(blob.includes(file), false, '不得暴露状态文件路径');
  assert.equal(blob.includes(dir), false, '不得暴露状态文件目录');
});

test('presence messages paginate without dropping more than 8 queued items', async () => {
  const presence = new PresenceRuntime({ idleMs: 1_000, awayMs: 5_000, clock: () => T0 });
  const interaction = new PresenceInteractionPolicy({ returnAfterMs: 0, workAfterMs: 1e9, cooldownMs: 0 });
  const server = makeServer({ presence, interaction });

  // 先取初始 cursor（seq 0），再产生消息；之后从该 cursor 读取全部新消息。
  const initial = await getJson(server, '/api/presence/messages');
  assert.deepEqual(initial.body.messages, [], '不传 after 不回放历史');
  const cursor = initial.body.cursor;
  assert.match(cursor, /^presence:[0-9a-f]{12}:\d+$/);

  await postJson(server, '/api/presence', { kind: 'activity', at: T0 });
  let at = T0;
  for (let index = 0; index < 12; index += 1) {
    at = await awayAndReturn(server, at);
  }

  const first = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(cursor));
  assert.equal(first.body.messages.length, 12, '12 条都要返回，不能只给前 8 条');
  assert.equal(new Set(first.body.messages.map((message) => message.id)).size, 12, '消息 id 不重复');
  for (const message of first.body.messages) {
    assert.equal(message.kind, 'welcome-back');
    assert.equal(typeof message.text, 'string');
    assert.equal(typeof message.at, 'string');
  }

  const next = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(first.body.cursor));
  assert.deepEqual(next.body.messages, [], 'cursor 精确指向已投递位置，没有漏也没有重复');

  // GET 幂等、多客户端互不消费：同一个 cursor 再取一次结果一致。
  const again = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(cursor));
  assert.deepEqual(again.body.messages, first.body.messages);
});

test('cursor is instance-scoped: restart, unknown and expired cursors never replay', async () => {
  const config = { ...BASE_CONFIG };
  const presence = new PresenceRuntime({ idleMs: 1_000, awayMs: 5_000, clock: () => T0 });
  const interaction = new PresenceInteractionPolicy({ returnAfterMs: 0, workAfterMs: 1e9, cooldownMs: 0 });
  const serverA = makeServer({ config, presence, interaction });
  const cursorA = (await getJson(serverA, '/api/presence/messages')).body.cursor;
  await postJson(serverA, '/api/presence', { kind: 'activity', at: T0 });
  await awayAndReturn(serverA, T0);
  const firstA = await getJson(serverA, '/api/presence/messages?after=' + encodeURIComponent(cursorA));
  assert.equal(firstA.body.messages.length, 1);

  // 模拟服务重启：新实例的 cursor 与旧实例不同，旧 cursor 不会碰巧命中新 seq。
  const restarted = makeServer({ config });
  const restartedCursor = (await getJson(restarted, '/api/presence/messages')).body.cursor;
  assert.notEqual(restartedCursor, cursorA);
  const replay = await getJson(restarted, '/api/presence/messages?after=' + encodeURIComponent(cursorA));
  assert.deepEqual(replay.body.messages, [], '重启后旧 cursor 不回放');
  assert.equal(replay.body.cursor, restartedCursor);

  // 未知/畸形/超前 cursor 一律空结果 + 当前 cursor。
  const currentCursor = (await getJson(serverA, '/api/presence/messages')).body.cursor;
  for (const bad of ['garbage', 'presence:000000000000:1', 'presence:' + 'f'.repeat(12) + ':999999']) {
    const result = await getJson(serverA, '/api/presence/messages?after=' + encodeURIComponent(bad));
    assert.deepEqual(result.body.messages, [], '非法 cursor: ' + bad);
    assert.equal(result.body.cursor, currentCursor);
  }

  // 过期 cursor（消息已被有界队列淘汰）同样不重放。
  const limitedPresence = new PresenceRuntime({ idleMs: 1_000, awayMs: 5_000, clock: () => T0 });
  const limitedInteraction = new PresenceInteractionPolicy({ returnAfterMs: 0, workAfterMs: 1e9, cooldownMs: 0 });
  const limited = makeServer({ presence: limitedPresence, interaction: limitedInteraction, presenceMessageLimit: 2 });
  const expiredCursor = (await getJson(limited, '/api/presence/messages')).body.cursor;
  await postJson(limited, '/api/presence', { kind: 'activity', at: T0 });
  let at = T0;
  for (let index = 0; index < 3; index += 1) at = await awayAndReturn(limited, at);
  const expired = await getJson(limited, '/api/presence/messages?after=' + encodeURIComponent(expiredCursor));
  assert.deepEqual(expired.body.messages, [], '过期 cursor 不重放已淘汰消息');
});

test('disabling clears pending messages, resets the policy and never reuses ids', async () => {
  const presence = new PresenceRuntime({ idleMs: 1_000, awayMs: 5_000, clock: () => T0 });
  const interaction = new PresenceInteractionPolicy({ returnAfterMs: 0, workAfterMs: 1e9, cooldownMs: 0 });
  const server = makeServer({ presence, interaction });

  const startCursor = (await getJson(server, '/api/presence/messages')).body.cursor;
  await postJson(server, '/api/presence', { kind: 'activity', at: T0 });
  let at = await awayAndReturn(server, T0);
  const before = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(startCursor));
  assert.equal(before.body.messages.length, 1);
  const firstId = before.body.messages[0].id;

  const disabled = await postJson(server, '/api/presence/settings', { enabled: false });
  assert.deepEqual(disabled.body, { ok: true, enabled: false });
  const status = await getJson(server, '/api/companion/status');
  assert.equal(status.body.presence.enabled, false);

  // 关闭时清空待通知：用关闭前的 cursor 也拿不到旧消息。
  const cleared = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(before.body.cursor));
  assert.deepEqual(cleared.body.messages, []);

  const enabled = await postJson(server, '/api/presence/settings', { enabled: true });
  assert.deepEqual(enabled.body, { ok: true, enabled: true });

  // 重新启用后策略已重置：先 entered 再 away/returned，才会产生新欢迎。
  const freshCursor = (await getJson(server, '/api/presence/messages')).body.cursor;
  await postJson(server, '/api/presence', { kind: 'activity', at: at + 1 });
  at = await awayAndReturn(server, at + 2);
  const after = await getJson(server, '/api/presence/messages?after=' + encodeURIComponent(freshCursor));
  assert.equal(after.body.messages.length, 1, '重新启用后新事件仍能产生消息');
  assert.notEqual(after.body.messages[0].id, firstId, '消息 id 不重用（前端 seen 集合不会误吞）');

  // 非法开关与超限请求体。
  const bad = await postJson(server, '/api/presence/settings', { enabled: 'yes' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.reason, 'invalid-enabled');
  const huge = await invoke(server, {
    method: 'POST', url: '/api/presence/settings', body: JSON.stringify({ enabled: true, pad: 'x'.repeat(4096) }),
  });
  assert.equal(huge.status, 413);
});

test('new endpoints keep the loopback origin guard', async () => {
  const server = makeServer();
  for (const [method, url] of [
    ['GET', '/api/companion/status'],
    ['GET', '/api/presence/messages'],
    ['POST', '/api/presence/settings'],
  ]) {
    const response = await invoke(server, { method, url, host: 'evil.example:8799', body: method === 'POST' ? '{"enabled":true}' : undefined });
    assert.equal(response.status, 403, url + ' 必须拒绝非本机来源');
  }
});

test('web persona-extra is bounded, UTF-8, opt-out and fails clearly when invalid', (t) => {
  const extraFile = tempFile(t, 'extra.md', '\uFEFFPERSONA_EXTRA_MARKER 这是已策展的补充提示。\n');
  assert.equal(readWebPersonaExtra(extraFile), 'PERSONA_EXTRA_MARKER 这是已策展的补充提示。');
  assert.equal(readWebPersonaExtra(''), '', '空值表示关闭');

  // 与 QQ 使用同一份已策展素材：两边读出来的文本一致。
  const shared = path.join(FLANDRE_DIR, 'flandre.persona-extra.md');
  assert.equal(readWebPersonaExtra(shared), readPersonaExtra(shared), 'Web 与 QQ 的 extra 读取口径一致');
  assert.ok(readWebPersonaExtra(shared).length > 0);

  assert.throws(() => readWebPersonaExtra(path.join(path.dirname(extraFile), 'missing.md')), /personaExtraPath/);
  assert.throws(() => readWebPersonaExtra(tempFile(t, 'empty.md', '   \n')), /personaExtraPath 文件为空/);
  assert.throws(() => readWebPersonaExtra(tempFile(t, 'big.md', 'x'.repeat(33 * 1024))), /32 KiB/);

  // 配置归一化：相对路径按 examples/flandre 解析；非字符串/非法值启动前失败。
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-web-cfg-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const writeConfig = (name, value) => {
    const file = path.join(configDir, name);
    fs.writeFileSync(file, JSON.stringify(value), 'utf8');
    return file;
  };
  const relative = loadWebConfig({ file: writeConfig('rel.json', { apiKey: '', personaExtraPath: 'flandre.persona-extra.md' }) });
  assert.equal(relative.config.personaExtraPath, path.join(FLANDRE_DIR, 'flandre.persona-extra.md'));
  const off = loadWebConfig({ file: writeConfig('off.json', { apiKey: '', personaExtraPath: '' }) });
  assert.equal(off.config.personaExtraPath, '');
  assert.throws(() => loadWebConfig({ file: writeConfig('bad.json', { apiKey: '', personaExtraPath: 42 }) }), /personaExtraPath 必须是字符串/);
});

test('web and QQ roles both carry persona core plus the shared extra in the stable layer', async (t) => {
  const extraFile = tempFile(t, 'extra.md', 'PERSONA_EXTRA_MARKER 已策展补充。');
  const cardPath = tempFile(t, 'role.md', 'CARD_MARKER 角色卡正文。');

  const webRole = createWebRole({
    config: { personaCoreSections: [...PERSONA_CORE_ORDER], personaExtraPath: extraFile },
    cardPath,
  });
  const webPrompt = webRole.build({ memory: '【关于 朋友】MEMORY_MARKER' });
  assert.match(webPrompt, /PERSONA_EXTRA_MARKER/);
  assert.match(webPrompt, /【人格内核（稳定层）】/);
  for (const id of PERSONA_CORE_ORDER) assert.equal(webPrompt.includes(PERSONA_CORE_SECTIONS[id]), true);
  const base = webPrompt.indexOf('【基本规矩】');
  const extra = webPrompt.indexOf('PERSONA_EXTRA_MARKER');
  const core = webPrompt.indexOf('【人格内核（稳定层）】');
  const card = webPrompt.indexOf('【完整设定】');
  const memory = webPrompt.indexOf('【关于 朋友】');
  assert.ok(base < extra && extra < core && core < card && card < memory, '槽位顺序：规矩 → extra → 内核 → 角色卡 → 记忆');
  assert.ok(webRole.personaCore.length <= PERSONA_CORE_MAX_CHARS);
  assert.equal(webPrompt.includes('## 0.'), false, '不注入设计文档');

  // QQ 侧使用同一份素材（QQ 的读取函数 + 同样的 Role 构造）。
  const qqExtra = readPersonaExtra(extraFile);
  const qqRole = new Role({ cardPath, maxChars: 12000, extra: qqExtra, personaCore: [...PERSONA_CORE_ORDER] });
  const qqPrompt = qqRole.build({});
  assert.match(qqPrompt, /PERSONA_EXTRA_MARKER/);
  assert.match(qqPrompt, /【人格内核（稳定层）】/);
  assert.equal(qqPrompt.indexOf('PERSONA_EXTRA_MARKER') < qqPrompt.indexOf('【人格内核（稳定层）】'), true);

  // 显式关闭 extra：prompt 不含补充标记，其余分层不变。
  const noExtra = createWebRole({ config: { personaCoreSections: [...PERSONA_CORE_ORDER], personaExtraPath: '' }, cardPath });
  assert.equal(noExtra.build({}).includes('PERSONA_EXTRA_MARKER'), false);
  assert.equal(noExtra.build({}).includes('【人格内核（稳定层）】'), true);
});

test('default web config enables four core sections and the shared extra file', () => {
  assert.deepEqual([...DEFAULT_WEB_PERSONA_CORE_SECTIONS], [...PERSONA_CORE_ORDER]);
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example.personaCoreSections, [...PERSONA_CORE_ORDER]);
  assert.equal(example.personaExtraPath, '');
  assert.equal(example.memoryLayoutVersion, 1);
  assert.equal(example.presence.enabled, true);
});
