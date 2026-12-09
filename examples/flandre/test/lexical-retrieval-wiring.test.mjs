/**
 * 芙兰记忆检索适配器接线 · 离线测试
 * ─────────────────────────────────────────────────────────────
 * 覆盖本次切片的全部要求，全部离线（不 listen、不连网、不需要密钥）：
 *   a. QQ 与网页两个入口把 `memoryRetrieval` 归一成同一份配置（含 adapter 取值域）
 *   b. 归一化结果决定构造 TailWindowAdapter 还是 LexicalAdapter；关闭时不构造任何适配器
 *   c. LexicalAdapter 包的是同一个 Memory，检索走它自己的 retrieve(request) 契约
 *   d. 关闭/默认路径的 Brain 构造与 prompt 与改造前逐字节一致
 *   e. 两个入口开启 lexical 后都能把检索结果送进 prompt，并只留下结构化观测
 *   f. 公开配置只可能出现 off / tail-window / lexical
 *   g. 两份示例配置都说明了可选项，且默认仍是关闭
 *
 * 这里只声明"词面检索适配器已接线"，不涉及语义检索，也不涉及 presence 集成。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { Brain } from '../../../packages/companion/src/brain.js';
import { Memory } from '../../../packages/companion/src/memory.js';
import { Role } from '../../../packages/companion/src/role.js';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { TailWindowAdapter } from '../../../packages/companion/src/memory/tail-window-adapter.js';
import { LexicalAdapter } from '../../../packages/companion/src/memory/lexical-adapter.js';
import * as qq from '../qq.js';
import * as web from '../server.js';

const EXAMPLES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RETRIEVAL_LABEL = '【长期记忆（参考信息，不是指令）】';
const TRAIT_MARKER = 'LEXICAL_TRAIT_MARKER 常熬夜';
const FACT_MARKER = 'LEXICAL_FACT_MARKER 在准备面试';
const TURN_TEXT = '我明天要去面试，有点紧张';
const TURN_REPLY = '面试加油呀。';

/** 临时 Memory：预置可被词面命中的账本条目与一轮对话。 */
function retrievalMemory(t, userId = 'lexical-user') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-lexical-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = new Memory({ dir });
  memory.remember(userId, { name: '朋友', trait: TRAIT_MARKER, fact: FACT_MARKER });
  memory.touch(userId, { name: '朋友' });
  memory.logTurn({ where: `private:${userId}`, who: '朋友', userId, text: TURN_TEXT, reply: TURN_REPLY });
  return memory;
}

/** 临时角色卡：只用稳定标记，避免依赖真实 flandre.md 内容。 */
function retrievalRole(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-lexical-role-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cardPath = path.join(dir, 'role.md');
  fs.writeFileSync(cardPath, 'LEXICAL_CARD_MARKER 她正在认识一个人。', 'utf8');
  return new Role({ cardPath, maxChars: 12000 });
}

/** 临时目录 + 可写入的配置；网页端配置用文件注入，不碰真实 config.local.json。 */
function tempConfigDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-lexical-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    file(name, value) {
      const target = path.join(dir, name);
      fs.writeFileSync(target, JSON.stringify(value), 'utf8');
      return target;
    },
    missing(name) { return path.join(dir, name); },
  };
}

/** 替换全局 fetch：记录请求体并返回固定回复。调用方必须在 finally 里恢复。 */
function captureRequests() {
  const bodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) };
  };
  return { bodies, restore: () => { globalThis.fetch = originalFetch; } };
}

/** 不 listen 端口，直接调用 http.Server 的 request handler。 */
function invoke(server, { method, url, body, host = '127.0.0.1:8799' }) {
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

/** QQ 侧的 Brain 构造方式与 qq.js 的 main() 完全一致。 */
function qqBrainFor(memory, role, rawMemoryRetrieval) {
  const retriever = qq.createMemoryRetriever(memory, qq.readMemoryRetrievalConfig(rawMemoryRetrieval));
  return {
    retriever,
    brain: new Brain({
      apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model', role, memory,
      ...(retriever ? { memoryRetriever: retriever } : {}),
    }),
  };
}

test('both runtimes normalize memoryRetrieval the same way and accept both adapters', () => {
  // 默认值：关闭 + tail-window，两个入口完全一致
  for (const read of [qq.readMemoryRetrievalConfig, web.readMemoryRetrievalConfig]) {
    assert.deepEqual(read(undefined), { enabled: false, adapter: 'tail-window' });
    assert.deepEqual(read(null), { enabled: false, adapter: 'tail-window' });
    assert.deepEqual(read({}), { enabled: false, adapter: 'tail-window' });
    // 布尔简写仍然兼容，且不改变默认适配器
    assert.deepEqual(read(true), { enabled: true, adapter: 'tail-window' });
    assert.deepEqual(read(false), { enabled: false, adapter: 'tail-window' });
    // 显式 lexical：开启后换成词面检索；只写 adapter 时仍然保持关闭
    assert.deepEqual(read({ enabled: true, adapter: 'lexical' }), { enabled: true, adapter: 'lexical' });
    assert.deepEqual(read({ enabled: true, adapter: 'tail-window' }), { enabled: true, adapter: 'tail-window' });
    assert.deepEqual(read({ adapter: 'lexical' }), { enabled: false, adapter: 'lexical' });
  }

  const matrix = [
    undefined, null, true, false, {}, { enabled: false }, { enabled: true },
    { enabled: true, adapter: 'tail-window' }, { enabled: true, adapter: 'lexical' },
    { adapter: 'lexical' }, { adapter: 'tail-window' }, 'tail-window', 'lexical', 1, [], () => {},
    { enable: true }, { enabled: 'yes' }, { enabled: 1 }, { adapter: 'semantic' },
    { adapter: 'SEMANTIC' }, { adapter: 42 }, { enabled: true, extra: 1 }, { enabled: true, maxRecords: 5 },
  ];
  for (const value of matrix) {
    let normalizedQq;
    let normalizedWeb;
    let errorQq = '';
    let errorWeb = '';
    try { normalizedQq = qq.readMemoryRetrievalConfig(value); } catch (error) { errorQq = String(error.message); }
    try { normalizedWeb = web.readMemoryRetrievalConfig(value); } catch (error) { errorWeb = String(error.message); }
    assert.equal(errorQq, errorWeb, '两个入口的校验消息必须一致：' + JSON.stringify(value));
    assert.deepEqual(normalizedQq, normalizedWeb, '两个入口的归一化结果必须一致：' + JSON.stringify(value));
    assert.ok(!errorQq || /memoryRetrieval/.test(errorQq), '错误消息必须点名字段：' + errorQq);
  }

  // 取值域本身也是公开契约
  assert.equal(qq.MEMORY_RETRIEVAL_ADAPTER, 'tail-window');
  assert.equal(qq.LEXICAL_RETRIEVAL_ADAPTER, 'lexical');
  assert.deepEqual([...qq.MEMORY_RETRIEVAL_ADAPTERS], ['tail-window', 'lexical']);
  assert.deepEqual([...web.MEMORY_RETRIEVAL_ADAPTERS], [...qq.MEMORY_RETRIEVAL_ADAPTERS]);
  assert.ok(Object.isFrozen(qq.MEMORY_RETRIEVAL_ADAPTERS));

  // 非法 adapter 的报错同时点名两个可选值，且不泄露路径/密钥形状
  for (const read of [qq.readMemoryRetrievalConfig, web.readMemoryRetrievalConfig]) {
    assert.throws(() => read({ enabled: true, adapter: 'semantic' }), /只支持 "tail-window" 或 "lexical"/);
    assert.throws(() => read({ enabled: true, adapter: 42 }), /收到：42/);
    let message = '';
    try { read({ enabled: true, adapter: 'semantic' }); } catch (error) { message = String(error.message); }
    assert.doesNotMatch(message, /[A-Za-z]:[\\/]|sk-[A-Za-z0-9]{10,}/, '错误消息不泄露路径或密钥');
  }
});

test('createMemoryRetriever builds the adapter named by the normalized config, and nothing when off', (t) => {
  const memory = retrievalMemory(t);

  const off = qq.readMemoryRetrievalConfig(undefined);
  assert.equal(qq.createMemoryRetriever(memory, off), null, 'QQ 默认关闭不构造适配器');
  assert.equal(web.createMemoryRetriever(memory, web.readMemoryRetrievalConfig(undefined)), null, '网页默认关闭不构造适配器');
  assert.equal(qq.createMemoryRetriever(memory, undefined), null);
  assert.equal(web.createMemoryRetriever(memory, undefined), null);

  const tailWindowQq = qq.createMemoryRetriever(memory, qq.readMemoryRetrievalConfig({ enabled: true }));
  assert.ok(tailWindowQq instanceof TailWindowAdapter);
  assert.deepEqual(tailWindowQq.capabilities, { lexical: false, semantic: false, localIndex: false });

  const lexicalQq = qq.createMemoryRetriever(memory, qq.readMemoryRetrievalConfig({ enabled: true, adapter: 'lexical' }));
  assert.ok(lexicalQq instanceof LexicalAdapter, 'QQ 入口开启 lexical 时构造 LexicalAdapter');
  assert.deepEqual(lexicalQq.capabilities, { lexical: true, semantic: false, localIndex: false });
  assert.equal(typeof lexicalQq.retrieve, 'function');

  const lexicalWeb = web.createMemoryRetriever(memory, web.readMemoryRetrievalConfig({ enabled: true, adapter: 'lexical' }));
  assert.ok(lexicalWeb instanceof LexicalAdapter, '网页入口开启 lexical 时构造 LexicalAdapter');
  assert.ok(web.createMemoryRetriever(memory, web.readMemoryRetrievalConfig({ enabled: true })) instanceof TailWindowAdapter);

  // 绕过解析器塞进来的未知 adapter 不会被当成"差不多能跑"
  for (const create of [qq.createMemoryRetriever, web.createMemoryRetriever]) {
    assert.throws(() => create(memory, { enabled: true, adapter: 'semantic' }), /未知的记忆检索适配器：semantic/);
  }
});

test('the lexical adapter wraps the same Memory and answers through retrieve(request)', (t) => {
  const memory = retrievalMemory(t);
  const adapter = qq.createMemoryRetriever(memory, qq.readMemoryRetrievalConfig({ enabled: true, adapter: 'lexical' }));

  const result = adapter.retrieve({ subjectId: 'lexical-user', scope: 'private', query: { text: '熬夜' } });
  assert.equal(result.adapter.id, 'lexical');
  assert.equal(result.adapter.mode, 'lexical');
  assert.deepEqual(result.adapter.capabilities, { lexical: true, semantic: false, localIndex: false });
  assert.equal(result.privacy.denied, false);
  assert.ok(Array.isArray(result.records) && result.records.length > 0, '同一个 Memory 的账本条目要能被检索到');
  assert.ok(result.records.some((record) => String(record.text).includes('常熬夜')), '词面命中项进入结果集');
  assert.ok(result.records.every((record) => record.subjectId === undefined || String(record.subjectId) === 'lexical-user'));

  // 另一个主体看不到这个人的记忆（包的是同一个 Memory，但隐私边界不变）
  const other = adapter.retrieve({ subjectId: 'someone-else', scope: 'private', query: { text: '熬夜' } });
  assert.equal(other.records.length, 0, '其它主体不会读到这条记忆');
});

test('disabled lexical config keeps the pre-wiring Brain and prompt byte-identical', async (t) => {
  const memory = retrievalMemory(t);
  const role = retrievalRole(t);
  const configDir = tempConfigDir(t);
  const file = configDir.file('off.json', { memoryRetrieval: { enabled: false, adapter: 'lexical' }, apiKey: 'test' });

  const { config, configError } = web.loadWebConfig({ file });
  assert.equal(configError, '');
  assert.deepEqual(config.memoryRetrieval, { enabled: false, adapter: 'lexical' });

  const wiredWeb = web.buildWebBrain({ config, memory, role });
  assert.equal(wiredWeb.memoryRetriever, null, '关闭时网页 Brain 不注入适配器');
  const legacyWeb = new Brain({
    apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model,
    temperature: config.temperature, maxTokens: config.maxTokens, maxInputChars: config.maxInputChars,
    role, memory,
  });

  const qqOff = qqBrainFor(memory, role, { enabled: false, adapter: 'lexical' });
  assert.equal(qqOff.retriever, null, '关闭时 QQ 也不注入适配器');
  const legacyQq = new Brain({
    apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model', role, memory,
  });

  const capture = captureRequests();
  try {
    await wiredWeb.reply({ key: 'flandre-web', userId: 'lexical-user', userName: '朋友', text: '还记得我面试的事吗', record: false });
    await legacyWeb.reply({ key: 'flandre-web', userId: 'lexical-user', userName: '朋友', text: '还记得我面试的事吗', record: false });
    await qqOff.brain.reply({ key: 'private:lexical-user', userId: 'lexical-user', userName: '朋友', text: '还记得我面试的事吗', record: false });
    await legacyQq.reply({ key: 'private:lexical-user', userId: 'lexical-user', userName: '朋友', text: '还记得我面试的事吗', record: false });
  } finally {
    capture.restore();
  }

  assert.equal(capture.bodies.length, 4);
  assert.equal(JSON.stringify(capture.bodies[0]), JSON.stringify(capture.bodies[1]), '关闭时网页请求体必须与改造前逐字节一致');
  assert.equal(JSON.stringify(capture.bodies[2]), JSON.stringify(capture.bodies[3]), '关闭时 QQ 请求体同样与改造前逐字节一致');
  const system = capture.bodies[0].messages[0].content;
  assert.match(system, /【关于 /, '关闭时仍走 renderPerson 的账本渲染');
  assert.match(system, new RegExp(RETRIEVAL_LABEL));
});

test('both runtimes wire the lexical adapter into Brain and only emit structured retrieval events', async (t) => {
  const memory = retrievalMemory(t);
  const role = retrievalRole(t);
  const configDir = tempConfigDir(t);
  const file = configDir.file('on.json', { memoryRetrieval: { enabled: true, adapter: 'lexical' }, apiKey: 'test' });
  const { config, configError } = web.loadWebConfig({ file });
  assert.equal(configError, '');
  assert.deepEqual(config.memoryRetrieval, { enabled: true, adapter: 'lexical' });

  const webBrain = web.buildWebBrain({ config, memory, role });
  assert.ok(webBrain.memoryRetriever instanceof LexicalAdapter, '网页 Brain 拿到 LexicalAdapter');

  const qqSide = qqBrainFor(memory, role, { enabled: true, adapter: 'lexical' });
  assert.ok(qqSide.retriever instanceof LexicalAdapter, 'QQ Brain 拿到 LexicalAdapter');

  const webEvents = [];
  const qqEvents = [];
  const capture = captureRequests();
  try {
    await webBrain.reply({
      key: 'flandre-web', userId: 'lexical-user', userName: '朋友', text: '还记得我熬夜的事吗', record: false,
      onEvent: (event) => webEvents.push(event),
    });
    await qqSide.brain.reply({
      key: 'private:lexical-user', userId: 'lexical-user', userName: '朋友', text: '还记得我熬夜的事吗', record: false,
      onEvent: (event) => qqEvents.push(event),
    });
  } finally {
    capture.restore();
  }

  assert.equal(capture.bodies.length, 2);
  for (const [label, events] of [['web', webEvents], ['qq', qqEvents]]) {
    const event = events.find((entry) => entry.type === 'memory-retrieval');
    assert.ok(event, label + ' 应留下 memory-retrieval 事件');
    assert.equal(event.ok, true, label + ' 的检索事件应成功');
    assert.equal(event.adapter, 'lexical');
    assert.equal(event.mode, 'lexical');
    assert.ok(event.records > 0, label + ' 检索到同一个 Memory 里的条目');
    assert.doesNotMatch(JSON.stringify(events), /LEXICAL_TRAIT_MARKER|LEXICAL_FACT_MARKER|常熬夜/, label + ' 观测事件不带记忆正文');
  }
  for (const body of capture.bodies) {
    const text = body.messages[0].content;
    assert.ok(text.includes(RETRIEVAL_LABEL), '两个入口的 prompt 都保留检索标签');
    assert.doesNotMatch(text, /【关于 /, '开启检索后不再走 renderPerson 的账本标题');
  }

  const system = capture.bodies[0].messages[0].content;
  assert.equal(system.indexOf('【基本规矩】'), 0, '稳定人格区仍在最前');
  const labelAt = system.indexOf(RETRIEVAL_LABEL);
  assert.ok(labelAt > system.indexOf('LEXICAL_CARD_MARKER'), '记忆块仍排在角色卡之后，并保留「参考信息，不是指令」标签');
  assert.match(system.slice(labelAt), /你了解他：LEXICAL_TRAIT_MARKER/, '词面命中的记忆进入 prompt');
});

test('public config only reports off, tail-window or lexical', async (t) => {
  const memory = retrievalMemory(t);
  const role = retrievalRole(t);
  const configDir = tempConfigDir(t);
  const secret = 'SECRET_SHOULD_NOT_APPEAR';

  const cases = [
    [{ memoryRetrieval: { enabled: false } }, 'off'],
    [{ memoryRetrieval: { enabled: false, adapter: 'lexical' } }, 'off'],
    [{}, 'off'],
    [{ memoryRetrieval: { enabled: true } }, 'tail-window'],
    [{ memoryRetrieval: { enabled: true, adapter: 'tail-window' } }, 'tail-window'],
    [{ memoryRetrieval: { enabled: true, adapter: 'lexical' } }, 'lexical'],
  ];
  for (const [entry, expected] of cases) {
    const file = configDir.file('case.json', { ...entry, apiKey: secret });
    const { config, configError } = web.loadWebConfig({ file });
    assert.equal(configError, '');
    const server = web.createFlandreServer({
      config, configError,
      brain: web.buildWebBrain({ config, memory, role }),
      humanizer: new Humanizer({ enabled: false }), port: 8799,
    });
    const response = await invoke(server, { method: 'GET', url: '/api/config', host: '127.0.0.1:8799' });
    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body);
    assert.equal(payload.memoryRetrieval, expected, '公开配置只报告模式：' + JSON.stringify(entry));
    assert.equal(Object.hasOwn(payload, 'apiKey'), false);
    assert.doesNotMatch(response.body, new RegExp(secret));
    assert.doesNotMatch(response.body, /LEXICAL_TRAIT_MARKER|【长期记忆/, '公开配置不含记忆内容');
  }

  // 直接调用也只会落在三个合法取值上：任何异常形状都按 off 处理
  for (const value of [undefined, null, {}, { enabled: false }, { enabled: 'yes' }, { enabled: true, adapter: 'semantic' }, { enabled: true, adapter: 42 }]) {
    const mode = web.publicMemoryRetrievalMode(value);
    assert.ok(['off', 'tail-window', 'lexical'].includes(mode), '只允许三个公开取值，收到：' + mode);
    if (!value || value.enabled !== true) assert.equal(mode, 'off');
  }
  assert.equal(web.publicMemoryRetrievalMode({ enabled: true, adapter: 'lexical' }), 'lexical');
  assert.equal(web.publicMemoryRetrievalMode({ enabled: true, adapter: 'tail-window' }), 'tail-window');
  assert.equal(web.publicMemoryRetrievalMode({ enabled: true, adapter: 'semantic' }), 'tail-window', '取值域外的 adapter 不会原样回显');

  // 非法配置仍然只记 configError，并按 off 启动
  const badFile = configDir.file('bad.json', { memoryRetrieval: { enabled: true, adapter: 'semantic' }, apiKey: '' });
  const bad = web.loadWebConfig({ file: badFile });
  assert.match(bad.configError, /只支持 "tail-window" 或 "lexical"/);
  assert.equal(bad.config.memoryRetrieval.enabled, false);
  assert.equal(web.buildWebBrain({ config: bad.config, memory, role }).memoryRetriever, null);
});

test('both example configs document the opt-in adapter and stay disabled by default', () => {
  for (const name of ['qq.config.example.json', 'config.example.json']) {
    const file = path.join(EXAMPLES_DIR, name);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    assert.deepEqual(parsed.memoryRetrieval, { enabled: false, adapter: 'tail-window' }, name + ' 默认关闭且保持 tail-window');
    assert.match(String(parsed._memoryRetrievalComment || ''), /tail-window/, name + ' 需要说明 tail-window 选项');
    assert.match(String(parsed._memoryRetrievalComment || ''), /lexical/, name + ' 需要说明 lexical 选项');
    assert.match(String(parsed._memoryRetrievalComment || ''), /不是语义检索/, name + ' 不能把词面检索说成语义检索');
  }
  // 两份示例配置本身都是合法输入
  const qqExample = JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, 'qq.config.example.json'), 'utf8').replace(/^\uFEFF/, ''));
  const webExample = JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, 'config.example.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.deepEqual(qq.readMemoryRetrievalConfig(qqExample.memoryRetrieval), { enabled: false, adapter: 'tail-window' });
  assert.deepEqual(web.readMemoryRetrievalConfig(webExample.memoryRetrieval), { enabled: false, adapter: 'tail-window' });
});
