import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Memory } from '../../packages/companion/src/memory.js';
import { Role, PERSONA_CORE_ORDER } from '../../packages/companion/src/role.js';
import { Brain } from '../../packages/companion/src/brain.js';
import { Humanizer } from '../../packages/companion/src/humanize.js';
import { AgentLoop } from '../../packages/companion/src/agent-loop.js';
import { bindDeferredContext, createEventRecorder, createWakeDecisionGate, hasDeferredReplyContext, hasModelConfig, loadSharedModelConfig, loadSharedStorageConfig, resolveMemoryIdentity, withDeferredSituation } from './runtime-config.js';
import { TailWindowAdapter } from '../../packages/companion/src/memory/tail-window-adapter.js';
import { LexicalAdapter } from '../../packages/companion/src/memory/lexical-adapter.js';
import { PresenceRuntime } from '../../packages/companion/src/presence-runtime.js';
import {
  PresenceInteractionPolicy,
  DEFAULT_RETURN_AFTER_MS,
  DEFAULT_WORK_AFTER_MS,
  DEFAULT_COOLDOWN_MS,
} from '../../packages/companion/src/presence-interaction.js';
// T3（S4）提供的深模块：状态文件 + 会话。入口只负责接线，不改它们的语义。
import { PresenceStateStore } from '../../packages/companion/src/presence/persistence.js';
import { createPresenceSession } from '../../packages/companion/src/presence/session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname);
const configPath = path.join(root, 'config.local.json');

/** 网页服务默认端口。传感器端点默认由同一个端口推导，避免两处默认值漂移。 */
export const DEFAULT_WEB_PORT = 8787;

/** Web 在场状态文件（与 QQ 的 presence-qq-state.json 分开；只存状态/时间戳/冷却/台账）。 */
export const DEFAULT_PRESENCE_STATE_PATH = path.join('data', 'presence-web-state.json');

/** 超过这个窗口没有收到浏览器/传感器信号，就不再声称「已连接」。 */
export const PRESENCE_SENSOR_WINDOW_MS = 90_000;

const defaultConfig = { temperature: 0.8, maxTokens: 500, maxInputChars: 24000, port: DEFAULT_WEB_PORT, humanize: { enabled: true, minMs: 280, maxMs: 1200, msPerChar: 18, longGapChance: 0, gapRange: [120, 300] } };

/** 默认（也是历史唯一的）记忆检索适配器：原样带上最近记忆，不做词面/语义检索。 */
export const MEMORY_RETRIEVAL_ADAPTER = 'tail-window';

/** 可选词面检索适配器：同一份 Memory 上的确定性词面匹配（不是语义检索）。 */
export const LEXICAL_RETRIEVAL_ADAPTER = 'lexical';

/** 可选的 `memoryRetrieval.adapter` 取值域：公开配置只可能出现这三个字符串（含 off）。 */
export const MEMORY_RETRIEVAL_ADAPTERS = Object.freeze([MEMORY_RETRIEVAL_ADAPTER, LEXICAL_RETRIEVAL_ADAPTER]);

/**
 * 读取可选的记忆检索配置（`memoryRetrieval`，默认关闭）。
 *
 * 与 `examples/flandre/qq.js` 的 `readMemoryRetrievalConfig` 同口径：
 * 形状 `{ "enabled": false, "adapter": "tail-window" }`，也接受布尔简写；
 * 缺省/关闭时不构造适配器、不产生检索调用、prompt 不变；
 * `adapter` 只接受 `tail-window` 与 `lexical`（缺省仍是 `tail-window`）；
 * 未知字段、非布尔 `enabled`、其它 `adapter` 一律报错。
 *
 * @param {unknown} value 配置里的原始值
 * @returns {{enabled: boolean, adapter: 'tail-window'|'lexical'}}
 */
export function readMemoryRetrievalConfig(value) {
  if (value === undefined || value === null) return { enabled: false, adapter: MEMORY_RETRIEVAL_ADAPTER };
  if (typeof value === 'boolean') return { enabled: value, adapter: MEMORY_RETRIEVAL_ADAPTER };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('配置 memoryRetrieval 必须是对象，例如 { "enabled": true, "adapter": "tail-window" }；布尔简写也可以。');
  }
  const unknown = Object.keys(value).filter((key) => key !== 'enabled' && key !== 'adapter');
  if (unknown.length) {
    throw new Error('配置 memoryRetrieval 含未知字段：' + unknown.join(' / ') + '（只支持 enabled / adapter）。');
  }
  const enabled = value.enabled === undefined ? false : value.enabled;
  if (typeof enabled !== 'boolean') {
    throw new Error('配置 memoryRetrieval.enabled 必须是布尔值；不写即关闭。');
  }
  const adapter = value.adapter === undefined ? MEMORY_RETRIEVAL_ADAPTER : value.adapter;
  if (!MEMORY_RETRIEVAL_ADAPTERS.includes(adapter)) {
    throw new Error('配置 memoryRetrieval.adapter 只支持 "' + MEMORY_RETRIEVAL_ADAPTER + '" 或 "' + LEXICAL_RETRIEVAL_ADAPTER + '"，收到：' + JSON.stringify(adapter) + '。');
  }
  return { enabled, adapter };
}

/**
 * 按配置构造记忆检索适配器。关闭时返回 null —— 调用方据此完全跳过注入。
 *
 * 词面检索由 `LexicalAdapter` 自己实现（它把同一个 Memory 当只读来源），
 * 入口层只挑选适配器，不在这里做任何打分或排序。
 *
 * @param {object} memory 现有 Memory 实例（适配器只读 dump() / recentTurns()）
 * @param {{enabled:boolean, adapter:string}} memoryRetrieval readMemoryRetrievalConfig 的返回值
 * @returns {TailWindowAdapter|LexicalAdapter|null}
 */
export function createMemoryRetriever(memory, memoryRetrieval) {
  if (!memoryRetrieval || memoryRetrieval.enabled !== true) return null;
  const adapter = memoryRetrieval.adapter === undefined || memoryRetrieval.adapter === null
    ? MEMORY_RETRIEVAL_ADAPTER
    : memoryRetrieval.adapter;
  if (adapter === LEXICAL_RETRIEVAL_ADAPTER) return new LexicalAdapter({ memory });
  if (adapter !== MEMORY_RETRIEVAL_ADAPTER) {
    throw new Error('未知的记忆检索适配器：' + String(adapter));
  }
  return new TailWindowAdapter({ memory });
}

/**
 * `/api/config` 里对外暴露的检索模式：只可能是 `off` / `tail-window` / `lexical`。
 *
 * 未开启、缺少配置、或者配置里出现了取值域之外的 adapter，都按 `off` 报告，
 * 绝不把任意原始取值回显给浏览器。
 *
 * @param {{enabled?:boolean, adapter?:unknown}|null|undefined} memoryRetrieval 归一化后的配置
 * @returns {'off'|'tail-window'|'lexical'}
 */
export function publicMemoryRetrievalMode(memoryRetrieval) {
  if (!memoryRetrieval || memoryRetrieval.enabled !== true) return 'off';
  return memoryRetrieval.adapter === LEXICAL_RETRIEVAL_ADAPTER ? LEXICAL_RETRIEVAL_ADAPTER : MEMORY_RETRIEVAL_ADAPTER;
}

/**
 * 网页端人格内核默认值：四个已评审段落全开。
 *
 * 这是网页预览与 QQ 入口的有意差异：QQ 侧 `personaCoreSections` 缺省关闭
 * （保持老 prompt 逐字节一致），网页预览是产品展示入口，默认就要跑在
 * 已评审的人格内核上；显式 `[]` 可以退回改造前的 prompt。
 */
export const DEFAULT_WEB_PERSONA_CORE_SECTIONS = Object.freeze([...PERSONA_CORE_ORDER]);

/** 配置里未知段落的回显上限：避免把超长配置值原样拼进错误消息。 */
const PERSONA_CORE_ECHO_MAX = 64;

/**
 * 读取网页端 `personaCoreSections`（与 QQ 的 personaCoreSections 同口径，默认值不同）。
 *
 * - 缺省（`undefined` / `null`）：默认四个已评审段落全开；
 * - 显式数组：去重后按 `PERSONA_CORE_ORDER` 固定顺序返回；`[]` 表示关闭；
 * - 非数组、非字符串元素、未知段落、超过 4 项：直接报错，服务启动前失败。
 *
 * @param {unknown} value 配置里的原始值
 * @returns {string[]} 已排序的段落 id 数组；关闭时返回空数组
 */
export function readWebPersonaCoreSections(value) {
  if (value === undefined || value === null) return [...DEFAULT_WEB_PERSONA_CORE_SECTIONS];
  if (!Array.isArray(value)) {
    throw new Error('配置 personaCoreSections 必须是段落 id 数组（可选 ' + PERSONA_CORE_ORDER.join(' / ') + '）；显式 [] 表示关闭。');
  }
  if (value.length > PERSONA_CORE_ORDER.length) {
    throw new Error('配置 personaCoreSections 最多 ' + PERSONA_CORE_ORDER.length + ' 项，当前 ' + value.length + ' 项。');
  }
  const picked = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new Error('配置 personaCoreSections 的元素必须是字符串段落 id（可选 ' + PERSONA_CORE_ORDER.join(' / ') + '）。');
    }
    const id = entry.trim().slice(0, PERSONA_CORE_ECHO_MAX);
    if (!PERSONA_CORE_ORDER.includes(id)) {
      throw new Error('配置 personaCoreSections 含未知段落「' + id + '」，可选 ' + PERSONA_CORE_ORDER.join(' / ') + '。');
    }
    picked.add(id);
  }
  return PERSONA_CORE_ORDER.filter((id) => picked.has(id));
}

/** 人格补充提示的安全上限：与 QQ 入口保持一致（32 KiB）。 */
const MAX_PERSONA_EXTRA_BYTES = 32 * 1024;

/**
 * 读取可选的人格补充提示（`personaExtraPath`），与 QQ 入口 `readPersonaExtra` 同口径：
 * - 空值/未配置 → 返回 ''（关闭）；
 * - 路径必须是普通文件、≤32 KiB、UTF-8（去掉 BOM）；
 * - 读不到、不是文件、超限、空文件：直接报错（在服务启动前失败，不静默降级）。
 *
 * @param {string} file 已解析的绝对路径；空串表示关闭
 * @returns {string} 去掉首尾空白后的补充提示
 */
export function readWebPersonaExtra(file) {
  if (!file) return '';
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    throw new Error('读取 personaExtraPath 失败：' + (error?.code || 'unknown'), { cause: error });
  }
  if (!stat.isFile()) throw new Error('personaExtraPath 必须指向普通文件。');
  if (stat.size > MAX_PERSONA_EXTRA_BYTES) throw new Error('personaExtraPath 超过 32 KiB 安全上限。');
  let extra;
  try {
    extra = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch (error) {
    throw new Error('读取 personaExtraPath 失败：' + (error?.code || 'unknown'), { cause: error });
  }
  if (!extra) throw new Error('personaExtraPath 文件为空。');
  return extra;
}

/**
 * 读取网页端记忆布局版本（`memoryLayoutVersion`）。
 *
 * 1 = 旧版 people.json / turns.jsonl；2 = `<dataDir>/memory/` 的 v2 存储。
 * 缺省保持 1（迁移完成前不改变既有数据读取路径）；显式 2 才启用 v2。
 * 非法值在服务启动前直接报错，不静默降级。
 *
 * @param {unknown} value
 * @returns {1|2}
 */
export function readMemoryLayoutVersion(value) {
  if (value === undefined || value === null || value === '') return 1;
  const number = Number(value);
  if (number === 1 || number === 2) return number;
  throw new Error('配置 memoryLayoutVersion 只支持 1 或 2，收到：' + JSON.stringify(value) + '。');
}

/**
 * 读取网页端在场互动配置（`presence`）：欢迎回来 / 休息提醒的开关与阈值。
 *
 * 缺省全开（产品行为）；`{ "enabled": false }` 关闭互动（状态仍然记录）。
 * 阈值单位毫秒，非负有限数；非法值在启动前报错。
 *
 * @param {unknown} value
 * @returns {{enabled:boolean, returnAfterMs:number, workAfterMs:number, cooldownMs:number}}
 */
export function readPresenceInteractionConfig(value) {
  const defaults = {
    enabled: true,
    returnAfterMs: DEFAULT_RETURN_AFTER_MS,
    workAfterMs: DEFAULT_WORK_AFTER_MS,
    cooldownMs: DEFAULT_COOLDOWN_MS,
  };
  if (value === undefined || value === null) return defaults;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('配置 presence 必须是对象，例如 { "enabled": true }；不写即默认开启。');
  }
  const allowed = new Set(['enabled', 'returnAfterMs', 'workAfterMs', 'cooldownMs']);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) {
    throw new Error('配置 presence 含未知字段：' + unknown.join(' / ') + '（只支持 enabled / returnAfterMs / workAfterMs / cooldownMs）。');
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw new Error('配置 presence.enabled 必须是布尔值；不写即默认开启。');
  }
  const result = { ...defaults };
  if (value.enabled !== undefined) result.enabled = value.enabled;
  for (const key of ['returnAfterMs', 'workAfterMs', 'cooldownMs']) {
    if (value[key] === undefined) continue;
    const number = Number(value[key]);
    if (!Number.isFinite(number) || number < 0) {
      throw new Error('配置 presence.' + key + ' 必须是非负毫秒数。');
    }
    result[key] = Math.trunc(number);
  }
  return result;
}

/**
 * 读取网页端在场状态文件路径（`presenceStatePath`）。
 *
 * 缺省（`undefined` / `null` / 空串）= `data/presence-web-state.json`，相对
 * `examples/flandre` 解析。这里只做路径归一化，不创建文件、不读盘：
 * 真正的读写由 `PresenceStateStore` 负责（损坏/Oversized 一律 fail-closed）。
 * 非字符串、或指向不明显是 JSON 的路径都在启动前报错，避免写错文件。
 *
 * @param {unknown} value 配置里的原始值
 * @returns {string} 绝对路径
 */
export function readPresenceStatePath(value) {
  if (value === undefined || value === null) return path.resolve(root, DEFAULT_PRESENCE_STATE_PATH);
  if (typeof value !== 'string') {
    throw new Error('配置 presenceStatePath 必须是字符串；留空表示默认 data/presence-web-state.json。');
  }
  const trimmed = value.trim();
  if (!trimmed) return path.resolve(root, DEFAULT_PRESENCE_STATE_PATH);
  if (!/\.json$/i.test(trimmed)) {
    throw new Error('配置 presenceStatePath 必须指向一个 .json 文件（默认 data/presence-web-state.json）。');
  }
  return path.resolve(root, trimmed);
}

/**
 * 读取可选的传感器端点（`presenceSensorEndpoint`）。
 *
 * 默认留空 = 跟随实际监听端口自动生成 `http://127.0.0.1:<port>/api/presence`，
 * 因此默认端口与传感器端口永远一致；显式配置时只接受本机 HTTP + `/api/presence`，
 * 且端口必须与实际监听端口一致，否则启动前失败（不静默指向别的端口）。
 *
 * @param {unknown} value
 * @returns {string} 归一化后的原始值：'' 表示跟随端口
 */
export function readPresenceSensorEndpointConfig(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new Error('配置 presenceSensorEndpoint 必须是字符串；留空表示跟随 port 自动生成。');
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > 200) throw new Error('配置 presenceSensorEndpoint 过长。');
  return trimmed;
}

/**
 * 解析最终的传感器端点，并校验它与网页服务实际端口一致。
 *
 * @param {unknown} value `readPresenceSensorEndpointConfig` 的返回值
 * @param {number} port  网页服务实际监听端口
 * @returns {string} `http://127.0.0.1:<port>/api/presence`
 */
export function resolvePresenceSensorEndpoint(value, port) {
  const actualPort = Number(port);
  if (!Number.isFinite(actualPort) || actualPort < 1 || actualPort > 65535) {
    throw new Error('传感器端点需要网页服务监听在 1–65535 的端口上。');
  }
  const derived = 'http://127.0.0.1:' + actualPort + '/api/presence';
  const raw = readPresenceSensorEndpointConfig(value);
  if (!raw) return derived;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('配置 presenceSensorEndpoint 不是合法 URL。');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('配置 presenceSensorEndpoint 只支持 http。');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('配置 presenceSensorEndpoint 不能带凭据、查询或片段。');
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new Error('配置 presenceSensorEndpoint 只允许 127.0.0.1。');
  }
  if (parsed.pathname !== '/api/presence') {
    throw new Error('配置 presenceSensorEndpoint 路径必须是 /api/presence。');
  }
  const sensorPort = Number(parsed.port) || 80;
  if (sensorPort !== actualPort) {
    throw new Error('配置 presenceSensorEndpoint 端口必须与网页服务端口一致（默认端口 ' + DEFAULT_WEB_PORT + '，当前 ' + actualPort + '）。');
  }
  return derived;
}

/**
 * 按配置构造 Web 端 Memory（layoutVersion 决定读 v1 还是 `<dir>/memory/` v2）。
 *
 * @param {object} opts
 * @param {object} opts.config loadWebConfig 归一化后的配置
 * @param {string} opts.dir    数据目录
 * @returns {Memory}
 */
export function createWebMemory({ config, dir = config?.dataDir } = {}) {
  const layoutVersion = config?.memoryLayoutVersion === 2 ? 2 : 1;
  return new Memory({ dir, layoutVersion });
}

/**
 * 读取网页端配置。
 *
 * 与改造前一致：读不到或读坏 config.local.json 时退回默认配置并留下 `configError`，
 * 由 /api/config 与 /api/chat 明确回报；环境变量仍然覆盖 API key / baseUrl / model。
 * 新增的 `memoryRetrieval` 非法时同样只记 `configError`（不启动检索），
 * 错误消息只描述字段形状与允许的适配器取值，不包含密钥或本地路径。
 * `personaCoreSections` 则相反：非法值在启动前直接抛错（不静默降级），
 * 缺省时默认四个已评审段落全开，显式 `[]` 关闭。
 * 在场状态文件（`presenceStatePath`）缺省为 `data/presence-web-state.json`，
 * 传感器端点（`presenceSensorEndpoint`）缺省跟随实际端口；两者非法同样启动前失败。
 *
 * @returns {{config: object, configError: string}}
 */
export function loadWebConfig({ rootDir = root, file = path.join(rootDir, path.basename(configPath)), env = process.env } = {}) {
  let config = {};
  let configError = '';
  try {
    config = { ...defaultConfig, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    config = defaultConfig;
    configError = fs.existsSync(file) ? 'config.local.json 格式无法读取' : '尚未创建 config.local.json';
  }
  config = {
    ...config,
    ...loadSharedModelConfig({ root: rootDir, env, fallback: config }),
    ...loadSharedStorageConfig({ root: rootDir, fallback: config }),
    maxInputChars: Number(env.LLM_MAX_INPUT_CHARS || config.maxInputChars) || 24000,
  };
  try {
    config.memoryRetrieval = readMemoryRetrievalConfig(config.memoryRetrieval);
  } catch (error) {
    // 非法开关：明确回报配置错误，并按"关闭"处理，绝不半开半闭地启动。
    config.memoryRetrieval = readMemoryRetrievalConfig(undefined);
    configError = configError || String(error?.message || error);
  }
  // 人格内核：非法配置在服务启动前直接失败；缺省时默认全开（网页预览要直接体现成果）。
  config.personaCoreSections = readWebPersonaCoreSections(config.personaCoreSections);
  // 人格补充提示：与 QQ 使用同一份已策展素材；空值关闭，路径非法在启动前失败。
  const rawExtraPath = config.personaExtraPath;
  if (rawExtraPath !== undefined && rawExtraPath !== null && typeof rawExtraPath !== 'string') {
    throw new Error('配置 personaExtraPath 必须是字符串；留空表示关闭。');
  }
  config.personaExtraPath = typeof rawExtraPath === 'string' && rawExtraPath.trim()
    ? path.resolve(rootDir, rawExtraPath.trim())
    : '';
  // 记忆布局与在场互动：非法值同样在启动前失败，不静默降级。
  config.memoryLayoutVersion = readMemoryLayoutVersion(config.memoryLayoutVersion);
  config.presence = readPresenceInteractionConfig(config.presence);
  // 在场状态文件与传感器端点：只做归一化/类型校验；端口一致性在 main 里用实际端口校验。
  config.presenceStatePath = readPresenceStatePath(config.presenceStatePath);
  config.presenceSensorEndpoint = readPresenceSensorEndpointConfig(config.presenceSensorEndpoint);
  return { config, configError };
}

/**
 * 用网页端配置组装 Brain。默认关闭检索时构造参数与改造前一致（不传 memoryRetriever）。
 *
 * @param {object} opts
 * @param {object} opts.config   loadWebConfig 归一化后的配置
 * @param {object} opts.memory   现有 Memory 实例
 * @param {object} opts.role     Role 实例
 * @returns {Brain}
 */
export function buildWebBrain({ config, memory, role }) {
  const memoryRetriever = createMemoryRetriever(memory, config?.memoryRetrieval);
  return new Brain({
    apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model,
    temperature: config.temperature, maxTokens: config.maxTokens, maxInputChars: config.maxInputChars,
    role, memory, ...(memoryRetriever ? { memoryRetriever } : {}),
    ...(config.promptLayerQuotas === true ? { contextBudget: { layerQuotas: true } } : {}),
  });
}

/**
 * 构造网页端的 Role：把归一化后的 `personaCoreSections` 交给 Role 的人格内核 API，
 * 并把 `personaExtraPath` 指向的已策展补充提示作为 `extra` 一起注入（与 QQ 同口径）。
 *
 * 只注入 `role.js` 里已评审的稳定人格摘录（identity / invariants / relationship / rhythm，
 * 上限 1200 字）和已策展的 persona-extra 文件，不读取也不注入设计文档、来源表或
 * 反模式清单；段落顺序由 `PERSONA_CORE_ORDER` 固定，槽位顺序沿用 Role.build：
 * BASE_RULES → extra → 人格内核 → 角色卡 → 参考信息。
 *
 * @param {object} opts
 * @param {object} opts.config       loadWebConfig 归一化后的配置
 * @param {string} [opts.cardPath]   角色卡路径
 * @param {number} [opts.maxChars]   角色卡注入上限
 * @returns {Role}
 */
export function createWebRole({ config, cardPath = config?.rolePath ?? path.join(root, 'flandre.md'), maxChars = 12000 } = {}) {
  const sections = config?.personaCoreSections ?? DEFAULT_WEB_PERSONA_CORE_SECTIONS;
  const extraPath = typeof config?.personaExtraPath === 'string' ? config.personaExtraPath : '';
  const extra = readWebPersonaExtra(extraPath);
  return new Role({ cardPath, maxChars, personaCore: sections, extra });
}

/**
 * `/api/presence` 接受的 kind 取值，以及每种 kind 唯一允许的布尔字段。
 * 这是浏览器的本地在场信号，不是内容上报：一个 kind + 一个布尔量 + 可选时间戳。
 */
export const PRESENCE_KINDS = Object.freeze({
  activity: 'active',
  focus: 'focused',
  heartbeat: 'alive',
});

/** `/api/presence` 的字段白名单：kind + 可选时间戳 + 对应的那一个布尔量。 */
const PRESENCE_REQUEST_FIELDS = Object.freeze(['kind', 'at', ...Object.values(PRESENCE_KINDS)]);

/** 请求体上限：只有几个字段，2KB 足够；超出直接 413，不读第二块。 */
const PRESENCE_BODY_LIMIT = 2 * 1024;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 只读 `at`：有限数字（毫秒）或可解析的时间字符串，其余一律拒绝。
 * 时间戳只会被用来结算阈值，不会被回显或持久化成内容。
 *
 * @param {unknown} value
 * @returns {{at: number|undefined}|{error: string}}
 */
function readPresenceTimestamp(value) {
  if (value === undefined || value === null) return { at: undefined };
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { at: Math.trunc(value) } : { error: 'invalid-time' };
  }
  if (typeof value === 'string' && value.length <= 40) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? { error: 'invalid-time' } : { at: ms };
  }
  return { error: 'invalid-time' };
}

/**
 * 解析 `/api/presence` 请求体：只认白名单字段，未知字段直接拒绝（不回显、不透传）。
 * 错误码来自封闭集合，响应里不会出现请求方的任何原始取值。
 *
 * @param {unknown} input 已 JSON.parse 的请求体
 * @returns {{signal: {kind:string, flagName:string, flag:boolean, at:number|undefined}}|{error:string}}
 */
function readPresenceSignal(input) {
  if (!isPlainObject(input)) return { error: 'invalid-body' };
  const keys = Object.keys(input);
  if (keys.some((key) => !PRESENCE_REQUEST_FIELDS.includes(key))) return { error: 'unknown-field' };
  const kind = input.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(PRESENCE_KINDS, kind)) return { error: 'invalid-kind' };
  const flagName = PRESENCE_KINDS[kind];
  const foreignFlags = Object.values(PRESENCE_KINDS).filter((name) => name !== flagName);
  if (keys.some((key) => foreignFlags.includes(key))) return { error: 'kind-flag-mismatch' };
  const flag = Object.hasOwn(input, flagName) ? input[flagName] : true;
  if (typeof flag !== 'boolean') return { error: 'invalid-flag' };
  const time = readPresenceTimestamp(input.at);
  if (time.error) return time;
  return { signal: { kind, flagName, flag, at: time.at } };
}

/** 把已校验的信号交给 PresenceRuntime；每种 kind 只碰自己的布尔字段。 */
function applyPresenceSignal(presence, signal) {
  const payload = signal.at === undefined
    ? { [signal.flagName]: signal.flag }
    : { at: signal.at, [signal.flagName]: signal.flag };
  if (signal.kind === 'activity') return presence.observeActivity(payload);
  if (signal.kind === 'focus') return presence.observeWindowFocus(payload);
  return presence.observeHeartbeat(payload);
}

/**
 * 把已校验的 HTTP 信号投影成 `createPresenceSession().observe()` 的输入。
 * 只保留 kind / 可选时间戳 / 那一个布尔量——和发往状态机的字段完全一致，
 * 不允许任何内容字段混进会话。
 */
function sessionObserveSignal(signal) {
  const payload = { kind: signal.kind };
  if (signal.at !== undefined) payload.at = signal.at;
  payload[signal.flagName] = signal.flag;
  return payload;
}

/** 事件只按稳定字段投影，避免状态机以后新增的字段被顺手带出网络边界。 */
function publicPresenceEvent(event) {
  const projected = {
    id: String(event.id),
    type: String(event.type),
    at: String(event.at),
    state: String(event.state),
    previousState: String(event.previousState),
    reason: String(event.reason),
    sequence: Number(event.sequence) || 0,
  };
  if (Number.isFinite(Number(event.inactiveMs))) {
    projected.inactiveMs = Math.max(0, Math.trunc(Number(event.inactiveMs)));
  }
  return projected;
}

/** 响应里只放有界的数字状态：阈值、队列长度、序号、丢弃/偏斜计数。 */
function presenceStatus(presence, eventCount) {
  const stats = presence.stats || {};
  const monitor = stats.monitor || {};
  const bridge = stats.bridge || {};
  return {
    idleMs: Number(presence.idleMs) || 0,
    awayMs: Number(presence.awayMs) || 0,
    pendingEvents: Number(presence.pendingEventCount) || 0,
    sequence: Number(monitor.sequence) || 0,
    droppedEvents: Number(monitor.droppedEvents) || 0,
    clockSkewCount: Number(monitor.clockSkewCount) || 0,
    sinkDelivered: Number(bridge.delivered) || 0,
    events: Number.isFinite(Number(eventCount)) ? Math.max(0, Math.trunc(Number(eventCount))) : 0,
  };
}

/** 只要求 PresenceRuntime 的公开方法，测试与宿主都可以注入兼容实现。 */
function isPresenceLike(value) {
  if (!value) return false;
  return ['observeActivity', 'observeWindowFocus', 'observeHeartbeat', 'tick', 'consumeEvents', 'snapshot']
    .every((name) => typeof value[name] === 'function');
}

/** 在场互动策略只需要 evaluate / setEnabled；测试可以注入假策略。 */
function isInteractionLike(value) {
  return Boolean(value)
    && typeof value.evaluate === 'function'
    && typeof value.setEnabled === 'function';
}

/** 在场状态存储只需要 load / save（clear 可选）；测试或宿主可以注入兼容实现。 */
function isPresenceStoreLike(value) {
  return Boolean(value)
    && typeof value.load === 'function'
    && typeof value.save === 'function';
}

/** 在场会话（createPresenceSession 的产物）只需要这几个公开方法。 */
function isPresenceSessionLike(value) {
  return Boolean(value)
    && typeof value.observe === 'function'
    && typeof value.settle === 'function'
    && typeof value.restore === 'function'
    && typeof value.close === 'function';
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function normalizeHistory(value) {
  if (!Array.isArray(value)) return [];
  const rows = [];
  let budget = 12000;
  for (const item of value.slice(-100).reverse()) {
    if (!item || typeof item.text !== 'string' || typeof item.isSelf !== 'boolean') continue;
    const text = item.text.trim().slice(0, 1000);
    if (!text || text.length > budget) continue;
    rows.unshift({ isSelf: item.isSelf, text });
    budget -= text.length;
  }
  return rows;
}
function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { size += Buffer.byteLength(chunk); if (size > max) { reject(Object.assign(new Error('请求太大'), { status: 413 })); req.destroy(); return; } text += chunk; });
    req.on('end', () => resolve(text)); req.on('error', reject);
  });
}

function createWebChatHost({ config, brain, humanizer, lifecycleFile, onMaintenanceJob, decideWake, record, now }) {
  const key = 'flandre-web';
  const userId = 'web-user';
  const memoryUserId = resolveMemoryIdentity(config, 'web', userId);
  const pending = new Map();
  const evaluateWake = createWakeDecisionGate({ decideWake, record, now });
  const loop = new AgentLoop({
    key, lifecycleFile, onMaintenanceJob,
    onTurn: async ([input], { events: [event], signal, loop }) => {
      const finish = pending.get(event.eventId);
      const { deferredInputs, wakeRequest } = loop.lifecycleSnapshot();
      const deferred = deferredInputs.find((entry) => entry.eventId === event.eventId);
      if (deferred) {
        delayed.confirm(event.eventId);
        finish?.({ status: 'queued', reason: 'deep-sleep' });
        return;
      }
      if (!finish) return;
      try {
        const context = delayed.collect(deferredInputs);
        if (wakeRequest?.eventId === event.eventId) {
          const decision = await evaluateWake({ channel: 'web', key, wakeRequest, text: input.text,
            history: input.history, signal, deferredMessages: context.deferredMessages });
          if (!decision.accepted || decision.decision !== 'speak') {
            if (decision.provided && decision.accepted) delayed.consume(context.groups, decision.decision, event.eventId);
            finish({ status: 'skipped', reason: decision.reason ?? decision.decision });
            return;
          }
        }
        const result = await brain.reply({ key, userId: memoryUserId, userName: '朋友', ...input, signal,
          ...(memoryUserId !== userId ? { includeMemoryInteractions: false } : {}),
          deferredMessages: context.deferredMessages,
          situation: withDeferredSituation('你正在和一位通过本地网页聊天的朋友说话。', context.deferredMessages),
          platform: '只进行文字聊天，不调用工具。' });
        if (result.silent || !result.text || signal.aborted) {
          if (!signal.aborted && hasDeferredReplyContext(result)) delayed.consume(context.groups, 'silence', event.eventId);
          finish({ status: 'skipped', reason: signal.aborted ? 'aborted' : 'silent' });
          return;
        }
        const parts = humanizer.split(result.text, 4);
        if (!context.groups.length || !hasDeferredReplyContext(result)) {
          finish({ status: 'reply', text: result.text, parts });
          return;
        }
        const delivered = await new Promise((settle) => {
          finish({ status: 'reply', text: result.text, parts, settle });
        });
        if (delivered === 'sent') {
          try { delayed.consume(context.groups, 'speak', event.eventId); }
          catch (error) { console.warn('[延迟上下文]', error.code || 'write-failed'); }
        }
      } catch (error) {
        finish({ status: 'error', error });
        throw error;
      }
    },
  });
  const delayed = bindDeferredContext(loop, { channel: 'web', record });
  return {
    key, loop,
    async submit(input, meta) {
      const { eventId } = meta;
      const deferred = () => loop.lifecycleSnapshot().deferredInputs.some((entry) => entry.eventId === eventId);
      if (deferred()) return { status: 'queued', reason: 'deep-sleep' };
      if (loop.inbox.has(eventId) || loop.lifecycleSnapshot().wakeRequest?.eventId === eventId) {
        return { status: 'skipped', reason: 'duplicate' };
      }
      if (loop.lifecycleSnapshot().status === 'deep-sleep') {
        return loop.followup(input, meta) ? { status: 'queued', reason: 'deep-sleep' } : { status: 'unavailable' };
      }
      const result = new Promise((resolve) => pending.set(eventId, resolve));
      try {
        if (!loop.followup(input, meta)) return { status: 'unavailable' };
        return await Promise.race([result, loop.whenIdle().then(() => (deferred()
          ? { status: 'queued', reason: 'deep-sleep' }
          : { status: 'unavailable' }))]);
      } finally {
        pending.delete(eventId);
      }
    },
  };
}

function writeWebReply(res, body, receipt) {
  let settled = false;
  const settle = (status, reason) => {
    if (settled) return;
    settled = true;
    res.removeListener?.('finish', onFinish);
    res.removeListener?.('close', onClose);
    receipt(status, reason);
  };
  const onFinish = () => settle('sent');
  const onClose = () => {
    if (!res.writableFinished) settle('unknown', 'connection-closed');
  };
  if (res.destroyed) { settle('unknown', 'connection-closed'); return; }
  if (typeof res.once === 'function') {
    res.once('finish', onFinish);
    res.once('close', onClose);
  }
  try {
    json(res, 200, body);
  } catch (error) {
    settle('failed', 'response-write-failed');
    throw error;
  }
  if (typeof res.once !== 'function') settle('sent');
}

/**
 * 构造网页聊天 HTTP 服务（不 listen，方便离线测试直接调用路由）。
 *
 * `presence` 可注入一个 PresenceRuntime（测试或宿主复用）；不传时按安全默认值
 * 现场构造一个。`interaction` 可注入在场互动策略；不传时按 `config.presence` 构造。
 * 它只服务本地状态/在场相关端点，不参与人格、记忆或回复生成，也不会把回调函数
 * 暴露到任何响应里。
 *
 * @param {object} opts
 * @param {object} opts.config       loadWebConfig 归一化后的配置
 * @param {string} [opts.configError]
 * @param {object} opts.brain        Brain 实例（buildWebBrain 的结果）
 * @param {object} opts.humanizer    Humanizer 实例
 * @param {number} opts.port
 * @param {string} [opts.rootDir]    静态页面所在目录
 * @param {object} [opts.presence]   PresenceRuntime（可选；缺省现场构造）
 * @param {object} [opts.memory]     Memory 实例（只读 health 用；可选）
 * @param {object} [opts.interaction] PresenceInteractionPolicy（可选）
 * @param {() => number} [opts.now]  时间源（测试注入）
 * @param {number} [opts.presenceMessageLimit] 在场消息队列上限（默认 32）
 * @param {object} [opts.presenceStore] PresenceStateStore（可选；不传 = 不持久化，退回旧行为）
 * @param {object} [opts.presenceSession] createPresenceSession 的产物（可选；测试/宿主注入）
 * @returns {import('node:http').Server}
 */
export function createFlandreServer({
  config, configError = '', brain, humanizer, port, rootDir = root,
  presence, memory = null, interaction = null, now = () => Date.now(), presenceMessageLimit = 32,
  presenceStore = null, presenceSession = null,
  lifecycleFile, onMaintenanceJob, decideWake = null,
  record = lifecycleFile ? createEventRecorder(`${lifecycleFile}.events.jsonl`) : () => {},
}) {
  const chat = createWebChatHost({ config, brain, humanizer, lifecycleFile, onMaintenanceJob, decideWake, record, now });
  // 缺省时现场构造：既有调用方不需要知道在场状态的存在，行为保持不变。
  const presenceRuntime = isPresenceLike(presence) ? presence : new PresenceRuntime();
  const interactionPolicy = isInteractionLike(interaction)
    ? interaction
    : new PresenceInteractionPolicy({ ...(config?.presence || {}), now });
  const messageLimit = Number.isFinite(Number(presenceMessageLimit)) && Number(presenceMessageLimit) > 0
    ? Math.trunc(Number(presenceMessageLimit))
    : 32;
  // 在场消息队列：GET 只读、不消费，多客户端各持自己的 cursor。
  // 实例 id 让 cursor 能区分「服务重启」：旧实例的 cursor 永远匹配不上新实例，
  // 因此重启后不会碰巧命中新 seq 而回放旧欢迎。消息 id 也带实例 id + 序号，
  // 策略 reset 后即使 intent 序号从 1 重来，消息 id 也不会重复。
  const presenceInstanceId = randomBytes(6).toString('hex');
  const presenceMessages = { items: [], seq: 0 };
  let lastPresenceSignalAt = null;

  // ── 在场持久化（T3 模块）─────────────────────────────────────
  // 注入 store 才启用；不注入时完全退回旧行为（纯内存、不写盘、不读盘）。
  // 会话负责「状态机 → policy → 冷却闸门 → 原子写」这条链，入口不直接调 policy，
  // 也不自己维护第二套冷却，避免出现绕过 session 的真相源。
  const store = isPresenceStoreLike(presenceStore) ? presenceStore : null;
  // 互动关闭时不再落盘：禁用后的在场状态只留在内存里，磁盘上保持「已清空」，
  // 这样「禁用 → 重启」也不会把禁用期间的状态又写回来。
  const buildPresenceSession = () => createPresenceSession({
    runtime: presenceRuntime,
    policy: interactionPolicy,
    store,
    now,
    persistOnChange: interactionPolicy.enabled !== false,
  });
  let session = isPresenceSessionLike(presenceSession)
    ? presenceSession
    : (store ? buildPresenceSession() : null);
  // 显式恢复：只带回冷却/会话锚点/台账，不产生 intent，也不重放历史欢迎。
  let presenceRestore = {
    ok: false,
    restored: false,
    diagnostics: [{ code: session ? 'not-restored' : 'no-store' }],
  };
  if (session) {
    try {
      presenceRestore = session.restore();
    } catch {
      presenceRestore = { ok: false, restored: false, diagnostics: [{ code: 'restore-failed' }] };
    }
  }
  /**
   * 禁用/关闭时清理持久化：删掉状态文件，并把会话换成干净的一份。
   * 这样「关掉再打开」不会沿用旧冷却，也不会把已清空的历史欢迎补回来。
   */
  const resetPresencePersistence = () => {
    if (!session) return { cleared: false };
    let cleared = false;
    if (store && typeof store.clear === 'function') {
      try {
        const result = store.clear();
        cleared = !result || result.ok !== false;
      } catch {
        cleared = false;
      }
    }
    if (!isPresenceSessionLike(presenceSession)) session = store ? buildPresenceSession() : null;
    presenceRestore = { ok: false, restored: false, diagnostics: [{ code: 'cleared' }] };
    return { cleared };
  };
  /**
   * 重新启用：磁盘上已是空的（禁用时清过），换一份启用持久化的干净会话。
   * 不从文件恢复，避免把禁用期间留在内存里的旧冷却带回来。
   */
  const rearmPresencePersistence = () => {
    if (isPresenceSessionLike(presenceSession) || !store) return false;
    session = buildPresenceSession();
    presenceRestore = { ok: false, restored: false, diagnostics: [{ code: 're-enabled' }] };
    return true;
  };
  /** 传感器是否真的在发信号：null 证据 = unknown，不能用旧状态冒充「在场」。 */
  const presenceSensorState = () => {
    if (lastPresenceSignalAt === null) return 'unknown';
    return (now() - lastPresenceSignalAt) <= PRESENCE_SENSOR_WINDOW_MS ? 'connected' : 'disconnected';
  };
  const presenceSessionStats = () => {
    if (!session) return null;
    try {
      return session.stats || null;
    } catch {
      return null;
    }
  };
  /** 只读的持久化摘要：全是数字/布尔，没有文本、没有文件路径、没有 intent id。 */
  const presencePersistenceStatus = () => {
    const stats = presenceSessionStats();
    const restored = Boolean(session && presenceRestore && presenceRestore.restored === true);
    return {
      enabled: Boolean(session),
      restored,
      cooldownMs: stats ? Number(stats.cooldownMs) || 0 : 0,
      activeMs: stats ? Number(stats.activeMs) || 0 : 0,
      sessionStarted: Boolean(stats && stats.sessionStartedAt !== null && stats.sessionStartedAt !== undefined),
    };
  };

  const presenceCursor = () => 'presence:' + presenceInstanceId + ':' + presenceMessages.seq;
  const parsePresenceCursor = (value) => {
    if (typeof value !== 'string') return null;
    const match = /^presence:([0-9a-f]{12}):(\d{1,15})$/.exec(value.trim());
    if (!match || match[1] !== presenceInstanceId) return null;
    return Number(match[2]);
  };
  const enqueuePresenceMessage = (intent) => {
    presenceMessages.seq += 1;
    presenceMessages.items.push({
      seq: presenceMessages.seq,
      id: 'presence-msg:' + presenceInstanceId + ':' + presenceMessages.seq,
      kind: String(intent?.kind || '').slice(0, 32),
      text: String(intent?.text || '').slice(0, 200),
      at: typeof intent?.at === 'string' ? intent.at : new Date(now()).toISOString(),
    });
    while (presenceMessages.items.length > messageLimit) presenceMessages.items.shift();
  };
  /**
   * 消息游标语义：cursor 指向「已投递到的位置」，并且携带服务实例 id。
   * - 不传 after：只返回当前 cursor 与空数组（首次/刷新不回放）；
   * - after 属于别的实例（重启）、格式未知、超前：返回当前 cursor 与空数组；
   * - after 对应的消息已被有界队列淘汰（过期）：返回当前 cursor 与空数组；
   * - after 有效：返回之后的所有新消息（队列本身有界），cursor 精确指向最后一条，
   *   GET 幂等、不消费，不会像「只返回前 8 条却把 cursor 推到队尾」那样丢消息。
   */
  const presenceMessagesPayload = (afterRaw) => {
    const cursor = presenceCursor();
    if (afterRaw === null || afterRaw === undefined || afterRaw === '') return { cursor, messages: [] };
    const after = parsePresenceCursor(afterRaw);
    if (after === null || after > presenceMessages.seq) return { cursor, messages: [] };
    const oldest = presenceMessages.items.length ? presenceMessages.items[0].seq : presenceMessages.seq + 1;
    if (after + 1 < oldest) return { cursor, messages: [] };
    return {
      cursor,
      messages: presenceMessages.items
        .filter((item) => item.seq > after)
        .map(({ id, kind, text, at }) => ({ id, kind, text, at })),
    };
  };
  const memoryStatus = () => {
    const fallback = {
      layoutVersion: config?.memoryLayoutVersion === 2 ? 2 : 1,
      retrieval: publicMemoryRetrievalMode(config?.memoryRetrieval),
      state: 'unavailable',
      ok: false,
    };
    try {
      if (memory && typeof memory.status === 'function') {
        const snapshot = memory.status() || {};
        return {
          layoutVersion: Number(snapshot.layoutVersion) || fallback.layoutVersion,
          retrieval: fallback.retrieval,
          state: typeof snapshot.state === 'string' ? snapshot.state : 'unknown',
          ok: snapshot.ok === true,
        };
      }
    } catch { /* 健康检查失败只报告 unavailable，不向页面抛错 */ }
    return fallback;
  };
  const companionStatus = () => {
    const sections = Array.isArray(config?.personaCoreSections) ? [...config.personaCoreSections] : [];
    const sensor = presenceSensorState();
    return {
      ok: true,
      persona: { enabled: sections.length > 0, sections },
      memory: memoryStatus(),
      presence: {
        enabled: interactionPolicy.enabled !== false,
        // 没有新鲜的传感器/浏览器证据时，状态一律按 unknown 投影：
        // 重启恢复或冷却残留都不能让页面显示成「她还在」。
        state: sensor === 'connected' ? presenceRuntime.state : 'unknown',
        sensorConnected: sensor === 'connected',
        sensor,
        persistence: presencePersistenceStatus(),
      },
    };
  };
  function allowedOrigin(req) {
    const origin = req.headers.origin;
    const host = req.headers.host;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (port === 80) { hosts.add('127.0.0.1'); hosts.add('localhost'); }
    const origins = new Set([...hosts].map((value) => `http://${value}`));
    return hosts.has(host) && (!origin || origins.has(origin));
  }
  function publicConfig() {
    return {
      ready: Boolean(config.apiKey) && !configError,
      model: config.model,
      baseUrl: config.baseUrl,
      memoryRetrieval: publicMemoryRetrievalMode(config.memoryRetrieval),
      error: configError || (!config.apiKey ? '未配置 API key，请先创建 config.local.json' : ''),
    };
  }
  function serveStatic(res, pathname) {
    const files = { '/': 'index.html', '/index.html': 'index.html' };
    const name = files[pathname]; if (!name) return false;
    const file = path.join(rootDir, name);
    if (!file.startsWith(rootDir)) return false;
    const type = name.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8';
    try { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(fs.readFileSync(file)); } catch { res.writeHead(404); res.end('Not found'); }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (!allowedOrigin(req)) return json(res, 403, { error: '只允许本机访问' });
    if (req.method === 'GET' && url.pathname === '/api/config') return json(res, 200, publicConfig());
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      try {
        const raw = await readBody(req);
        const input = JSON.parse(raw || '{}');
        const text = String(input.text || '').trim();
        const history = normalizeHistory(input.history);
        if (!text || text.length > 4000) return json(res, 400, { error: '消息不能为空且不能超过 4000 字' });
        const eventId = input.eventId ?? randomUUID();
        const receivedAt = input.receivedAt ?? new Date(now()).toISOString();
        const timestamp = typeof receivedAt === 'string' ? Date.parse(receivedAt) : receivedAt;
        if (typeof eventId !== 'string' || !eventId.trim() || eventId !== eventId.trim() || eventId.length > 128
          || typeof timestamp !== 'number' || !Number.isFinite(timestamp) || Math.abs(timestamp) > 8.64e15) {
          return json(res, 400, { error: '消息身份或时间无效' });
        }
        if (!config.apiKey && chat.loop.lifecycleSnapshot().status !== 'deep-sleep') {
          return json(res, 503, { error: publicConfig().error });
        }
        const receipt = (status, reason) => record({ type: 'delivery', channel: 'web', key: chat.key,
          eventId, receivedAt, status, reason });
        const result = await chat.submit({ text, history }, { eventId, receivedAt });
        if (result.status === 'unavailable') {
          receipt('skipped', 'queue-unavailable');
          return json(res, 503, { error: '消息暂时无法入队，请稍后再试。' });
        }
        if (result.status === 'queued' || result.status === 'skipped') {
          receipt(result.status, result.reason);
          return json(res, result.status === 'queued' ? 202 : 200,
            { text: '', parts: [], status: result.status, reason: result.reason });
        }
        if (result.status === 'error') {
          receipt('skipped', 'reply-failed');
          throw result.error;
        }
        // 本地活动标记：只告诉在场状态「刚刚有人说话」，不带消息内容，也不影响回复。
        // 这里刻意不经过 session：聊天不是 sensor 节拍，事件留给下一次 /api/presence
        // 请求结算并交付（既有语义），也不会在聊天响应里夹带任何本地气泡。
        try { presenceRuntime.observeActivity(); } catch { /* 在场状态失败不能拖累聊天 */ }
        return writeWebReply(res, { text: result.text, parts: result.parts }, (status, reason) => {
          result.settle?.(status);
          receipt(status, reason);
        });
      } catch (error) {
        const status = error.status || 500;
        return json(res, status, { error: status === 500 ? '芙兰暂时没能回应，请检查配置或稍后再试。' : error.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/presence') {
      let raw;
      try {
        raw = await readBody(req, PRESENCE_BODY_LIMIT);
      } catch (error) {
        return json(res, error?.status || 400, {
          ok: false,
          reason: error?.status === 413 ? 'body-too-large' : 'invalid-body',
        });
      }
      let input;
      try {
        input = JSON.parse(raw || '{}');
      } catch {
        return json(res, 400, { ok: false, reason: 'invalid-json' });
      }
      const parsed = readPresenceSignal(input);
      if (parsed.error) return json(res, 400, { ok: false, reason: parsed.error });
      try {
        // 每次请求先结算阈值：浏览器的心跳就是本地状态的节拍器，服务端不需要定时器。
        if (parsed.signal.at === undefined) presenceRuntime.tick();
        else presenceRuntime.tick(parsed.signal.at);
        let state;
        let events;
        if (session) {
          // 走会话：状态机 → policy → 持久化冷却闸门 → 原子写都在 module 内部完成。
          // `reset`/`cooldown` 这类判断不在这里重复实现，避免入口绕过 session。
          const observed = session.observe(sessionObserveSignal(parsed.signal));
          if (!observed || observed.ok === false) {
            return json(res, 400, { ok: false, reason: 'invalid-presence-input' });
          }
          state = observed.state;
          events = observed.events;
          // 宿主自带的 onEvent 回调补一次投递（共用去重表，不会重复）。
          if (typeof presenceRuntime.dispatch === 'function' && presenceRuntime.onEvent) {
            presenceRuntime.dispatch(events);
          }
          for (const intent of observed.intents) enqueuePresenceMessage(intent);
        } else {
          // 未注入 store：保持旧行为（直接 runtime + policy，不落盘）。
          const observation = applyPresenceSignal(presenceRuntime, parsed.signal);
          if (observation && observation.accepted === false) {
            return json(res, 400, { ok: false, reason: 'invalid-presence-input' });
          }
          // consumeEvents() 取走即移除：同一条事件不会在两次响应里重复出现。
          events = presenceRuntime.consumeEvents();
          if (typeof presenceRuntime.dispatch === 'function' && presenceRuntime.onEvent) {
            presenceRuntime.dispatch(events);
          }
          state = presenceRuntime.state;
          // 事件已经在这里被消费掉；互动策略产出的消息进独立队列，
          // 页面轮询 /api/presence/messages 不会因为 sensor 的 POST 而丢消息。
          try {
            const intents = interactionPolicy.evaluate({ state: presenceRuntime.state, events, at: parsed.signal.at });
            for (const intent of intents) enqueuePresenceMessage(intent);
          } catch { /* 互动策略失败不能影响在场状态 */ }
        }
        lastPresenceSignalAt = now();
        return json(res, 200, {
          ok: true,
          state,
          events: events.map(publicPresenceEvent),
          status: presenceStatus(presenceRuntime, events.length),
        });
      } catch {
        return json(res, 500, { ok: false, reason: 'presence-unavailable' });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/companion/status') {
      return json(res, 200, companionStatus());
    }
    if (req.method === 'GET' && url.pathname === '/api/presence/messages') {
      return json(res, 200, presenceMessagesPayload(url.searchParams.get('after')));
    }
    if (req.method === 'POST' && url.pathname === '/api/presence/settings') {
      let raw;
      try {
        raw = await readBody(req, PRESENCE_BODY_LIMIT);
      } catch (error) {
        return json(res, error?.status || 400, {
          ok: false,
          reason: error?.status === 413 ? 'body-too-large' : 'invalid-body',
        });
      }
      let input;
      try {
        input = JSON.parse(raw || '{}');
      } catch {
        return json(res, 400, { ok: false, reason: 'invalid-json' });
      }
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.enabled !== 'boolean') {
        return json(res, 400, { ok: false, reason: 'invalid-enabled' });
      }
      try {
        interactionPolicy.setEnabled(input.enabled);
      } catch {
        return json(res, 500, { ok: false, reason: 'presence-settings-unavailable' });
      }
      // 关闭时清空待通知与持久化状态；重新启用从干净状态开始，不补发旧事件/旧欢迎。
      if (!input.enabled) {
        presenceMessages.items.length = 0;
        resetPresencePersistence();
      } else {
        rearmPresencePersistence();
      }
      return json(res, 200, { ok: true, enabled: interactionPolicy.enabled !== false });
    }
    if (req.method === 'GET' && serveStatic(res, url.pathname)) return;
    json(res, 404, { error: 'Not found' });
  }).on('close', () => {
    void chat.loop.close();
    // 进程正常退出时把最后一帧状态落盘（冷却/会话锚点），重启仍能生效。
    // 互动关闭时不落盘：保持「禁用即清空」，不让退出把状态又写回来。
    if (!session || interactionPolicy.enabled === false) return;
    try { session.close(); } catch { /* 落盘失败不影响退出 */ }
  });
  return Object.assign(server, { chatLoop: chat.loop });
}

export function main({ settings = loadWebConfig(), decideWake = null, onMaintenanceJob,
  brain: injectedBrain, memory: injectedMemory, listen = true } = {}) {
  const { config, configError } = settings;
  // 记忆布局由配置决定：1 = 旧双文件；2 = <dataDir>/memory/ v2（迁移完成后再启用）。
  const memory = injectedMemory ?? createWebMemory({ config });
  // 网页预览默认跑在已评审的人格内核上（personaCoreSections 缺省 = 四段全开）。
  const role = createWebRole({ config });
  const brain = injectedBrain ?? (hasModelConfig(config) ? buildWebBrain({ config, memory, role }) : {
    async reply() { throw Object.assign(new Error('请在 core.config.local.json 中配置 API key、baseUrl 和 model。'), { status: 503 }); },
  });
  const humanizer = new Humanizer(config.humanize || {});
  const port = Number(process.env.FLANDRE_PORT || config.port) || DEFAULT_WEB_PORT;
  // 传感器端点由实际端口推导（或用配置显式覆盖，但端口必须一致）。
  const sensorEndpoint = resolvePresenceSensorEndpoint(config.presenceSensorEndpoint, port);
  // Web 入口使用独立的在场状态文件；不注入 store 时会退回纯内存（旧行为）。
  const presenceStore = new PresenceStateStore({ file: config.presenceStatePath });
  const server = createFlandreServer({
    config, configError, brain, humanizer, port, memory, presenceStore,
    lifecycleFile: path.join(config.dataDir, 'lifecycle-web.json'), onMaintenanceJob, decideWake,
    record: createEventRecorder(path.join(config.dataDir, 'events-web.jsonl')),
  });
  if (!listen) return server;
  if (configError) console.error(`[配置] ${configError}`);
  const memoryInfo = memory.status();
  console.log(`芙兰网页聊天：http://127.0.0.1:${port}（人格内核 ${config.personaCoreSections.length} 段 · 记忆 v${config.memoryLayoutVersion}${memoryInfo.ok ? '' : '/降级'} · 检索 ${publicMemoryRetrievalMode(config.memoryRetrieval)} · 在场互动 ${config.presence.enabled ? '开' : '关'} · 在场状态 data/presence-web-state.json）`);
  console.log(`本地在场传感器端点：${sensorEndpoint}（默认端口 ${DEFAULT_WEB_PORT}，可用 presenceSensorEndpoint 覆盖但端口必须一致）`);
  server.listen(port, '127.0.0.1', () => console.log(`芙兰网页聊天：http://127.0.0.1:${port}`));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const server = main();
    process.on('SIGINT', () => server.close());
  } catch (error) {
    // 配置错误在服务启动前明确失败：只打印一句可读消息，不输出堆栈、密钥或本地路径。
    console.error('[配置] ' + (error?.message || error));
    process.exitCode = 1;
  }
}
