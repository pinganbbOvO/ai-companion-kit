/**
 * v1 → v2 记忆迁移 · bounded, local, idempotent migration
 * ─────────────────────────────────────────────────────────────
 * 契约位置：docs/flandre-memory-contract.md §2.4、§4、§6、§6.3、§6.5、§6.5.1。
 *
 * 这一层只做一件事：把 v1 的 `people.json` + `turns.jsonl` 读出来，按契约
 * 归一化成 `MemoryRecord` 形状，写到调用方指定的 v2 目录/文件集。它**不修改**
 * 任何 v1 文件，也不接 Brain / Role / 入口；没有网络、没有数据库、没有 embedding。
 *
 * ── 公开 API ────────────────────────────────────────────────
 *   migrateMemory(options)   执行迁移，返回结构化摘要（含计数、诊断、变更）
 *   inventoryMemory(options) 只读盘点，不写任何文件
 *   runCli(argv, io)         小命令行入口；import 本模块不会自动执行
 *
 * options 关键字段：
 *   sourceDir   必填。含 people.json / turns.jsonl 的 v1 数据目录。
 *   outputDir   与 files 二选一。v2 输出目录；缺省文件名为
 *               records.jsonl / tombstones.jsonl / index.json / manifest.json，
 *               backup/ 下放 v1 快照。
 *   files       显式 v2 文件集：{ records, tombstones, index, manifest, backupDir }。
 *   backup      默认 true；false 时只靠 manifest 里的源文件哈希证明未改写。
 *   now         时钟注入（默认 Date.now），只影响 recordedAt / generatedAt。
 *   pollution   可注入 { isPollutedUserMessage, isPollutedAssistantReply,
 *               isPollutedMemoryTopic }；缺省使用本文件里与 qq.js 同步的规则。
 *   hostVerifiedReplyFor 可注入 (text, row) => string|boolean；缺省用本文件里
 *               与 qq.js 同步的确定性短答表。
 *   maxFileBytes / maxTurnLines / maxRecords  有界上限，超限不写盘并返回 degraded。
 *
 * ── 输出布局（§6.2）─────────────────────────────────────────
 *   <outputDir>/
 *     records.jsonl     一行一条 MemoryRecord（含 schemaVersion）
 *     tombstones.jsonl  只追加；迁移本身不删除，所以首次为空文件
 *     index.json        可重建缓存：{ schemaVersion, builtAt, counts, checksum }
 *     manifest.json     迁移清单：源文件哈希、备份哈希、计数、诊断码计数
 *     backup/           people.json.bak-<时间戳> / turns.jsonl.bak-<时间戳>
 *
 * ── 记录映射（§6.3）─────────────────────────────────────────
 *   people.json 的 traits / facts / topics / pending 每个字符串条目 → 一条记录；
 *   turns.jsonl 每一行 → 一条 kind='turn' 的记录（text 与 reply 都保留）。
 *   文本原样搬运，不重新归一化、不二次截断（§6.3 第 3 步）。
 *   topics 含 ` → ` 即复合条目：不拆成两条，refs 固定为
 *   [{ kind:'action', line:'topic-composite' }]，confidence=0.40。
 *   其余账本条目 confidence=0.30、source='migration'。
 *   缺 userId 的 turns：subjectId=null、confidence=0.30、source='migration'，
 *   绝不按 where / 私聊键猜人（§6.3 第 6 步）。
 *   宿主确定性短答（身份/问候/亲近/日常状态）按输入复算，命中则
 *   source='host_verified'、confidence=0.95，且不进入隔离（§6.5.1）；
 *   不可归属的宿主短答按 §6.3 第 6 步保留 subjectId=null、confidence=0.30。
 *   其余带 userId 的 turn 是模型输出：source='model_claim'、confidence=0.45。
 *   observedAt：账本条目用该 person 的 lastSeenAt 近似；turn 用行内 t；
 *   缺失/非法时退回 recordedAt，并记一条诊断（不编造时间）。
 *
 * ── 污染与隔离（§6.5）───────────────────────────────────────
 *   迁移自己识别复合结构，再对每条记录跑现有污染判定：
 *     - traits / facts / pending → isPollutedAssistantReply
 *     - topics                  → isPollutedMemoryTopic（整串关键词 + 回复片段）
 *     - turn                    → isPollutedUserMessage(text) 或
 *                                 isPollutedAssistantReply(reply)
 *   命中 → correction.status='quarantined'，规则名写在 quarantine.rules；
 *   诊断/摘要只记规则名与计数，不记正文。source='host_verified' 的记录豁免，
 *   即使文本命中标记表（§6.5.1：豁免只按来源生效，不按文本生效）。
 *
 * ── 幂等（§6.3 第 7 步）─────────────────────────────────────
 *   id 只由源内容决定（FNV-1a，含 person/field/index/line），不含时间、随机数、
 *   输出路径或 Map 迭代顺序。第二次运行会逐条比对：完全相同的记录不追加，
 *   因此 records.jsonl 不增长；index / manifest / backup 也复用已有文件。
 *   返回值的 changes.changed=false、added=0、updated=0、writtenFiles=[] 即
 *   “第二次运行零变更”的显式证据。源文件在运行前后各算一次 SHA-256，
 *   manifest 与结果里都有 before/after 哈希。
 *
 * ── 安全与边界 ──────────────────────────────────────────────
 *   - 只读两个已知文件，不递归目录、不跟随配置、不联网。
 *   - 坏 JSON / 非对象行 / 非字符串条目 → 跳过并记确定性诊断，不中断整体迁移。
 *   - 输出路径不得等于 people.json / turns.jsonl（防止覆盖 v1）。
 *   - 写文件用临时文件 + rename；内容未变则不写，保留原文件时间戳。
 *   - 不创建 interaction 记录，不把模型话术升级成用户事实，不声称 user-verified。
 *   - 源文件缺失/超限/写失败 → 返回 ok=false 的 degraded 结果，不写半套 v2。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { validateRecordStrict } from './record-contract.js';
import { scanSecrets, REDACTION_MARKER } from './privacy-rules.js';

export const MIGRATION_ID = 'v1-to-v2';
export const MIGRATION_VERSION = '1.0.0';
/** 单条 MemoryRecord 的 schema 版本（契约 §4.1；§6.4 缺省也按 1 处理）。 */
export const RECORD_SCHEMA_VERSION = 1;
/** v2 文件布局版本（契约 §6.2）。 */
export const LAYOUT_SCHEMA_VERSION = 2;

const ADAPTER_ID = 'migration';
const QUARANTINE_POLICY = 'pollution-v1';
const RECORD_ID_PREFIX = 'mem_mig_';

/**
 * 迁移自己拥有的记录字段。幂等比对只看这些键：未知字段（未来 v3）原样保留，
 * 不因为读不懂就重写；但 migration 拥有的键（含可选的 reply/scope/quarantine）
 * 必须双向一致，否则规则/源变化后旧状态会残留。
 */
const RECORD_COMPARE_KEYS = Object.freeze([
  'schemaVersion',
  'id',
  'subjectId',
  'layer',
  'kind',
  'text',
  'reply',
  'scope',
  'provenance',
  'observedAt',
  'recordedAt',
  'lastConfirmedAt',
  'confidence',
  'stability',
  'correction',
  'privacy',
  'quarantine',
  'score',
]);
const RECORD_COMPARE_KEY_SET = new Set(RECORD_COMPARE_KEYS);

const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TURN_LINES = 200000;
const DEFAULT_MAX_RECORDS = 200000;

/** people.json 的四个字符串数组字段，顺序固定（契约 §6.1 / §5.1）。 */
const LEDGER_FIELDS = Object.freeze([
  { field: 'traits', kind: 'trait', layer: 'user_fact', stability: 'stable' },
  { field: 'facts', kind: 'fact', layer: 'user_fact', stability: 'stable' },
  { field: 'topics', kind: 'topic', layer: 'shared_experience', stability: 'volatile' },
  { field: 'pending', kind: 'pending', layer: 'user_fact', stability: 'volatile' },
]);

/** where 前缀 → 契约 scope（§4.1 / §2.4）。 */
const WHERE_PREFIX_BY_SCOPE = Object.freeze({
  private: 'private',
  group: 'group',
  web: 'flandre-web',
  cli: 'cli',
});

const FILE_ORDER = Object.freeze({
  'people.json': 0,
  'turns.jsonl': 1,
  'records.jsonl': 2,
  'tombstones.jsonl': 3,
  'index.json': 4,
  'manifest.json': 5,
});

// ── 污染规则（与 examples/flandre/qq.js 保持同一口径）──────────
//
// 这些常量/函数是 qq.js:301-427 的同步副本：记忆层不能 import 入口模块，
// 而任务要求“使用现有已文档化的污染规则”。测试会用 qq.js 的导出做逐条
// 对照，防止两边漂移。只做整串/片段关键词判断，不解析 ` → ` 结构。

const STRONG_HISTORY_POLLUTION_MARKERS = Object.freeze([
  '这个会话里按系统提示词',
  '我是工程助手',
  '自证问题本来就不可靠',
  'Claude',
  'Anthropic',
  '我是芙兰呀，芙兰朵露·斯卡雷特。',
  '不假装有情感关系',
  '不假装有那种关系',
  '我没法真的"喜欢"回去',
  '有什么工程任务需要处理',
  '有什么工程问题需要处理',
  '有工程任务就说',
  '有工程上的事直接说',
  '有什么工程上的事需要处理',
  '有什么工程上的事',
  '有活就干',
  '有具体的事就说',
  '没什么可说的',
  '不占你时间',
  '有需要随时说',
]);

const SINGLE_AUDIT_MARKERS = Object.freeze([
  '按系统提示词',
  '型号答不了',
  '模型答不了',
  '换场景比换问法',
  '换个测法',
  '同样的问题问',
  '同一个问题，同一个答案',
  '我没法验证',
  '无法验证',
  '自述也不可信',
  '问我问不出来',
  '底层型号',
  '这算一个明显的差异点',
  '配置改没改',
  '自证问题',
  '那条“芙兰”从哪来的',
  '两种我没法区分',
]);

const HISTORY_AUDIT_MARKERS = Object.freeze([
  '自证',
  '一致性',
  '没法区分',
  '从内部说不清',
  '固定场景对比',
]);

const USER_META_MARKERS = /工程助手|工程任务|工程问题|模型|Claude|Anthropic|API\s*key|接口配置|系统提示|提示词|配置改没改|型号|稳定性|一致性|自证|测试身份|身份题|改提示词|换模型|运维|门控|接口契约|上下文污染|中转站|API接口|官方API/i;

export function isPollutedUserMessage(value) {
  return USER_META_MARKERS.test(String(value || ''));
}

export function isPollutedAssistantReply(value) {
  const text = String(value || '');
  if (STRONG_HISTORY_POLLUTION_MARKERS.some((marker) => text.includes(marker))) return true;
  if (SINGLE_AUDIT_MARKERS.some((marker) => text.includes(marker))) return true;
  const auditMarkerCount = HISTORY_AUDIT_MARKERS.filter((marker) => text.includes(marker)).length;
  return auditMarkerCount >= 2;
}

export function isPollutedMemoryTopic(value) {
  const topic = String(value || '');
  if (/工程|代码|配置|提示词|模型|Astra|门控|接口契约|运维|调试|测试|爆改|后端|API|助手|中转站|官方API/.test(topic)) return true;
  const separator = topic.lastIndexOf(' → ');
  return isPollutedAssistantReply(separator >= 0 ? topic.slice(separator + 3) : topic);
}

/** 默认污染规则集；调用方可用 options.pollution 覆盖其中任意函数。 */
export const DEFAULT_POLLUTION_RULES = Object.freeze({
  isPollutedUserMessage,
  isPollutedAssistantReply,
  isPollutedMemoryTopic,
});

// ── 宿主确定性短答（与 qq.js:284-378 保持同一口径）─────────────
//
// 迁移无法从 v1 turns.jsonl 直接读到 provenance，只能按“同一输入宿主会返回
// 什么”复算。命中才标 host_verified；模型碰巧说出同一句话但输入不匹配时，
// 仍按 model_claim 处理。测试用 qq.js 的导出做逐条对照。

function identityReplyFor(text) {
  const value = String(text || '').trim().replace(/[\s。！!？?，,、]+$/g, '');
  if (/^(你是谁|你是谁呀|你是谁啊|你现在是谁|你现在是谁呀|你现在是谁啊|你叫什么|你叫什么呀|你叫什么名字|你叫什么名字呀)$/.test(value)) {
    return '我是芙兰呀，芙兰朵露·斯卡雷特。';
  }
  if (/^(你是ai吗|你是ai吗呀|你是人工智能吗|你是人工智能吗呀|你是机器人吗|你是机器人吗呀)$/i.test(value.replace(/\s+/g, ''))) {
    return '是呀，我是芙兰的 AI 版本。';
  }
  return '';
}

function naturalGreetingFor(text) {
  const value = String(text || '').trim().replace(/[\s。！!？?，,、~～]+$/g, '');
  if (/^(你好|嗨|哈喽|hello|hi)(芙兰|呀)?$/i.test(value)) return '你好呀，我在呢。';
  if (/^芙兰(兰|呀)?$/i.test(value)) return '嗯，在呢。';
  return '';
}

function affectionReplyFor(text) {
  const value = String(text || '').trim();
  if (/你(也)?喜欢我吗|你喜欢我吗/.test(value)) return '喜欢呀，我喜欢和你聊天。';
  if (/我喜欢你|我想你|想你了/.test(value)) return '诶，听到这个我很开心。我也喜欢和你聊天。';
  return '';
}

function dailyStatusReplyFor(text) {
  const value = String(text || '').trim().replace(/[\s。！!？?，,、~～]+$/g, '');
  if (/^(你今天在做什么|你今天在干什么|你今天在干嘛|你现在在做什么|你现在在干什么|你现在在干嘛)$/.test(value)) {
    return '正好在跟你聊天呀。你今天过得怎么样？';
  }
  return '';
}

/**
 * 复算宿主确定性短答；顺序与 qq.js:914-917 一致。
 * 返回空串表示这一轮不是宿主直出。
 */
export function deterministicReplyFor(text) {
  return identityReplyFor(text)
    || naturalGreetingFor(text)
    || affectionReplyFor(text)
    || dailyStatusReplyFor(text);
}

// ── 小工具 ────────────────────────────────────────────────────

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function positiveInt(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** epoch 毫秒；支持数字、数字字符串、ISO 字符串；非法返回 null。 */
function toMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function toIso(value) {
  const ms = toMs(value);
  if (ms === null) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sha256Text(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** FNV-1a：稳定 id 用；不依赖随机数、进程内 Map 顺序或时钟。 */
function stableHash(parts) {
  let h = 0x811c9dc5;
  const joined = parts.map((part) => String(part ?? '')).join('\u0001');
  for (let i = 0; i < joined.length; i += 1) {
    h ^= joined.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function emptyCorrection() {
  return { status: 'active', supersedes: null, correctedBy: null, tombstone: null };
}

function emptyPrivacy() {
  return { level: 'normal', pii: false, redacted: false, retainUntil: null };
}

function zeroScore() {
  return { total: 0, relevance: 0, recency: 0, components: { relevance: 0, recency: 0 } };
}

function sortedObject(value) {
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = value[key];
  return out;
}

function scopeForWhere(where) {
  const value = String(where ?? '').trim();
  if (!value) return null;
  for (const [scope, prefix] of Object.entries(WHERE_PREFIX_BY_SCOPE)) {
    if (value === prefix || value.startsWith(prefix + ':')) return scope;
  }
  return null;
}

function normalizeUserId(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') return null;
  const s = String(value).trim();
  return s ? s : null;
}

function isoNow(now) {
  try {
    const value = now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  } catch {
    // 时钟坏了也不能拖垮迁移；退回真实时间。
  }
  return new Date().toISOString();
}

function safeRule(fn, value) {
  try {
    return fn(value) === true;
  } catch {
    return false;
  }
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function relativeTo(base, file) {
  const rel = path.relative(base, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return path.basename(file);
  return rel.split(path.sep).join('/');
}

// ── 选项归一化 ────────────────────────────────────────────────

function resolveSourceOptions(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const raw = opts.sourceDir ?? opts.source ?? '';
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new TypeError('migrateMemory 需要 sourceDir（含 people.json / turns.jsonl 的 v1 数据目录）');
  }
  const pollution = { ...DEFAULT_POLLUTION_RULES };
  if (isPlainObject(opts.pollution)) {
    for (const key of Object.keys(pollution)) {
      if (typeof opts.pollution[key] === 'function') pollution[key] = opts.pollution[key];
    }
  }
  return {
    sourceDir: path.resolve(raw.trim()),
    maxFileBytes: positiveInt(opts.maxFileBytes) ?? DEFAULT_MAX_FILE_BYTES,
    maxTurnLines: positiveInt(opts.maxTurnLines) ?? DEFAULT_MAX_TURN_LINES,
    maxRecords: positiveInt(opts.maxRecords) ?? DEFAULT_MAX_RECORDS,
    stableReadAttempts: Math.max(2, positiveInt(opts.stableReadAttempts) ?? 4),
    now: typeof opts.now === 'function' ? opts.now : () => new Date(),
    pollution,
    hostVerifiedReplyFor: typeof opts.hostVerifiedReplyFor === 'function'
      ? opts.hostVerifiedReplyFor
      : deterministicReplyFor,
  };
}

function resolveOutputOptions(options = {}, sourceDir) {
  const opts = isPlainObject(options) ? options : {};
  const filesInput = isPlainObject(opts.files) ? opts.files : {};
  const outputRaw = opts.outputDir ?? opts.output ?? '';
  const outputDir = typeof outputRaw === 'string' && outputRaw.trim()
    ? path.resolve(outputRaw.trim())
    : '';

  const recordsRaw = filesInput.records ?? opts.records ?? '';
  const recordsFile = recordsRaw
    ? path.resolve(String(recordsRaw))
    : (outputDir ? path.join(outputDir, 'records.jsonl') : '');
  if (!recordsFile) {
    throw new TypeError('migrateMemory 需要 outputDir 或 files.records（v2 输出位置）');
  }

  const baseDir = outputDir || path.dirname(recordsFile);
  const fileFor = (key, fallback) => {
    const raw = filesInput[key] ?? opts[key];
    return raw ? path.resolve(String(raw)) : path.join(baseDir, fallback);
  };
  const tombstonesFile = fileFor('tombstones', 'tombstones.jsonl');
  const indexFile = fileFor('index', 'index.json');
  const manifestFile = fileFor('manifest', 'manifest.json');
  const backupDirRaw = filesInput.backupDir ?? opts.backupDir ?? '';
  const backupDir = backupDirRaw
    ? path.resolve(String(backupDirRaw))
    : path.join(baseDir, 'backup');

  const sourcePeople = path.join(sourceDir, 'people.json');
  const sourceTurns = path.join(sourceDir, 'turns.jsonl');
  for (const [label, file] of Object.entries({
    records: recordsFile,
    tombstones: tombstonesFile,
    index: indexFile,
    manifest: manifestFile,
  })) {
    if (samePath(file, sourcePeople) || samePath(file, sourceTurns)) {
      throw new TypeError('v2 输出路径不得覆盖 v1 文件：' + label);
    }
  }

  return {
    outputDir: baseDir,
    recordsFile,
    tombstonesFile,
    indexFile,
    manifestFile,
    backupDir,
    backup: opts.backup !== false,
  };
}

// ── 源文件读取与解析 ──────────────────────────────────────────

function readFileSnapshot(file, maxBytes, label, diagnostics) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      diagnostics.push({ code: 'source-missing', file: label });
    } else {
      diagnostics.push({ code: 'source-unreadable', file: label, errorCode: String(error?.code || '') });
    }
    return { file, present: false, readable: false, bytes: 0, buffer: null, text: null, sha256: null };
  }
  if (!stat.isFile()) {
    diagnostics.push({ code: 'source-not-file', file: label });
    return { file, present: true, readable: false, bytes: stat.size, buffer: null, text: null, sha256: null };
  }
  if (stat.size > maxBytes) {
    diagnostics.push({ code: 'source-too-large', file: label, bytes: stat.size });
    return { file, present: true, readable: false, tooLarge: true, bytes: stat.size, buffer: null, text: null, sha256: null };
  }
  try {
    const buffer = fs.readFileSync(file);
    return {
      file,
      present: true,
      readable: true,
      bytes: buffer.length,
      buffer,
      text: stripBom(buffer.toString('utf8')),
      sha256: sha256Buffer(buffer),
    };
  } catch (error) {
    diagnostics.push({ code: 'source-unreadable', file: label, errorCode: String(error?.code || '') });
    return { file, present: true, readable: false, bytes: stat.size, buffer: null, text: null, sha256: null };
  }
}

function loadSource(sourceOptions, diagnostics) {
  const people = readFileSnapshot(
    path.join(sourceOptions.sourceDir, 'people.json'),
    sourceOptions.maxFileBytes,
    'people.json',
    diagnostics,
  );
  const turns = readFileSnapshot(
    path.join(sourceOptions.sourceDir, 'turns.jsonl'),
    sourceOptions.maxFileBytes,
    'turns.jsonl',
    diagnostics,
  );

  const peopleData = { people: {}, keys: [] };
  if (people.readable && people.text !== null) {
    try {
      const parsed = JSON.parse(people.text);
      if (isPlainObject(parsed)) {
        peopleData.people = parsed;
        peopleData.keys = Object.keys(parsed).sort();
      } else {
        diagnostics.push({ code: 'invalid-shape', file: 'people.json' });
      }
    } catch {
      diagnostics.push({ code: 'invalid-json', file: 'people.json' });
    }
  }

  const turnsData = { rows: [], lines: 0, invalid: 0, limitExceeded: false };
  if (turns.readable && turns.text !== null) {
    const rawLines = turns.text.split(/\r?\n/);
    for (let index = 0; index < rawLines.length; index += 1) {
      const line = rawLines[index];
      if (!line.trim()) continue;
      turnsData.lines += 1;
      if (turnsData.lines > sourceOptions.maxTurnLines) {
        diagnostics.push({ code: 'turn-limit-exceeded', file: 'turns.jsonl', line: index + 1 });
        turnsData.limitExceeded = true;
        break;
      }
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        diagnostics.push({ code: 'invalid-turn-line', file: 'turns.jsonl', line: index + 1 });
        turnsData.invalid += 1;
        continue;
      }
      if (!isPlainObject(row)) {
        diagnostics.push({ code: 'invalid-turn-record', file: 'turns.jsonl', line: index + 1 });
        turnsData.invalid += 1;
        continue;
      }
      turnsData.rows.push({ line: index + 1, row });
    }
  }

  return { sourceDir: sourceOptions.sourceDir, people, turns, peopleData, turnsData };
}

/**
 * 连续读取源文件，直到两次快照的 SHA-256 完全一致（或达到上限）。
 * 只比较哈希，不打印内容；源在迁移期间仍在被 QQ / Web 追加时，迁移不会把
 * 半截数据当成稳定快照。返回 stable=false 时调用方必须停止写盘。
 */
function readStableSource(sourceOptions, diagnostics) {
  let previous = null;
  let latest = null;
  for (let attempt = 1; attempt <= sourceOptions.stableReadAttempts; attempt += 1) {
    const attemptDiagnostics = [];
    latest = loadSource(sourceOptions, attemptDiagnostics);
    if (previous
      && previous.people.sha256 === latest.people.sha256
      && previous.turns.sha256 === latest.turns.sha256) {
      diagnostics.push(...attemptDiagnostics);
      return { source: latest, stable: true, attempts: attempt };
    }
    previous = latest;
  }
  diagnostics.push({ code: 'source-changing', file: 'source' });
  return { source: latest, stable: false, attempts: sourceOptions.stableReadAttempts };
}

// ── 记录构造 ──────────────────────────────────────────────────

function makeRecordId(kind, parts, usedIds) {
  const base = RECORD_ID_PREFIX + kind + '_' + stableHash(parts);
  let id = base;
  let suffix = 1;
  while (usedIds.has(id)) {
    suffix += 1;
    id = base + '_' + suffix;
  }
  usedIds.add(id);
  return id;
}

function buildLedgerRecord({
  personId, spec, index, text, composite, observedAt, recordedAt, usedIds, pollution,
}) {
  const refs = composite
    ? [{ kind: 'action', line: 'topic-composite' }]
    : [{ kind: 'action', line: 'remember:' + spec.kind }];
  const polluted = composite
    ? safeRule(pollution.isPollutedMemoryTopic, text)
    : safeRule(pollution.isPollutedAssistantReply, text);
  const rules = polluted ? [composite ? 'isPollutedMemoryTopic' : 'isPollutedAssistantReply'] : [];
  // M-7：迁移也属于“写入边界”。命中疑似秘密时**不搬正文**，只留占位符并隔离；
  // 注意：整次迁移在更早的 `secret-in-source` 检查处就会 fail-closed，这里只是第二层防线。
  const secretHit = scanSecrets(text).length > 0;
  const effectiveRules = secretHit ? [...rules, 'secret-pattern'] : rules;
  const record = {
    schemaVersion: RECORD_SCHEMA_VERSION,
    id: makeRecordId(spec.kind, ['v1', spec.kind, personId, spec.field, index, text], usedIds),
    subjectId: String(personId),
    layer: spec.layer,
    kind: spec.kind,
    text: secretHit ? REDACTION_MARKER : text,
    provenance: {
      source: 'migration',
      refs,
      adapter: ADAPTER_ID,
    },
    observedAt,
    recordedAt,
    lastConfirmedAt: null,
    // §6.3 第 3/4 步：普通条目 0.30，复合 topic 0.40；绝不升级成用户确认。
    confidence: composite ? 0.4 : 0.3,
    stability: spec.stability,
    correction: {
      ...emptyCorrection(),
      status: (polluted || secretHit) ? 'quarantined' : 'active',
    },
    privacy: secretHit
      ? { ...emptyPrivacy(), level: 'restricted', redacted: true }
      : emptyPrivacy(),
  };
  if (effectiveRules.length) {
    record.quarantine = {
      rules: [...new Set(effectiveRules)].sort(),
      policy: secretHit ? 'secret-v1' : QUARANTINE_POLICY,
    };
  }
  record.score = zeroScore();
  return record;
}

function isHostVerifiedRow(row, hostVerifiedReplyFor) {
  const text = typeof row?.text === 'string' ? row.text : '';
  const reply = typeof row?.reply === 'string' ? row.reply.trim() : '';
  if (!reply) return false;
  let expected;
  try {
    expected = hostVerifiedReplyFor(text, row);
  } catch {
    return false;
  }
  if (expected === true) return true;
  if (typeof expected !== 'string') return false;
  return expected.trim() === reply;
}

function buildTurnRecord({
  row, line, text, reply, where, userId, observedAt, refT, recordedAt, usedIds, pollution, hostVerifiedReplyFor,
}) {
  const unattributed = userId === null;
  const hostVerified = isHostVerifiedRow(row, hostVerifiedReplyFor);
  const rules = [];
  if (!hostVerified) {
    if (safeRule(pollution.isPollutedUserMessage, text)) rules.push('isPollutedUserMessage');
    if (safeRule(pollution.isPollutedAssistantReply, reply)) rules.push('isPollutedAssistantReply');
  }
  const uniqueRules = [...new Set(rules)].sort();
  const scope = scopeForWhere(where);
  const source = hostVerified ? 'host_verified' : (unattributed ? 'migration' : 'model_claim');
  // M-7：**先完整扫描再截断**。命中秘密时整轮非空字段整体替换为固定占位符
  // （PEM 正文 / URL 路径 / 超长 key 都不会残留）；整次迁移通常已在更早的
  // `secret-in-source` 检查处 fail-closed，这里只是第二层防线。
  const secretRules = [...new Set([
    ...scanSecrets(text).map((hit) => hit.id),
    ...scanSecrets(reply).map((hit) => hit.id),
  ])].sort();
  const safeText = secretRules.length ? (text ? REDACTION_MARKER : '') : text.slice(0, 300);
  const safeReply = secretRules.length ? (reply ? REDACTION_MARKER : '') : reply.slice(0, 300);
  // §6.3 第 6 步：不可归属的旧 turns 置信度固定 0.30；宿主短答 0.95；
  // 其余模型输出按 §4.2 的 model_claim 默认值 0.45。
  const confidence = hostVerified ? (unattributed ? 0.3 : 0.95) : (unattributed ? 0.3 : 0.45);
  const record = {
    schemaVersion: RECORD_SCHEMA_VERSION,
    id: makeRecordId('turn', ['v1', 'turn', line, row.t ?? '', where, userId ?? '', text, reply], usedIds),
    subjectId: unattributed ? null : userId,
    layer: 'shared_experience',
    kind: 'turn',
    text: safeText,
    ...(safeReply ? { reply: safeReply } : {}),
    ...(scope ? { scope } : {}),
    provenance: {
      source,
      // 源行没有 t 时 ref.t 保持 null（与 tail-window-adapter 的 toIsoString 口径一致），
      // 不把迁移时钟写进出处；observedAt 的兜底值由 sameRecord 的 fallback 规则处理。
      refs: [{ kind: 'turn', where, t: refT, userId }],
      adapter: ADAPTER_ID,
    },
    observedAt,
    recordedAt,
    lastConfirmedAt: null,
    confidence,
    stability: 'volatile',
    correction: {
      ...emptyCorrection(),
      status: uniqueRules.length ? 'quarantined' : 'active',
    },
    privacy: emptyPrivacy(),
  };
  if (uniqueRules.length) record.quarantine = { rules: uniqueRules, policy: QUARANTINE_POLICY };
  if (secretRules.length) record.redactions = { rules: secretRules, policy: 'secret-redaction-v1' };
  record.score = zeroScore();
  return record;
}

function comparePlanItems(a, b) {
  if (a.group !== b.group) return a.group - b.group;
  if (a.group === 0) {
    if (a.personId !== b.personId) return a.personId < b.personId ? -1 : 1;
    if (a.fieldRank !== b.fieldRank) return a.fieldRank - b.fieldRank;
    if (a.index !== b.index) return a.index - b.index;
    return 0;
  }
  return a.line - b.line;
}

function buildPlan(source, sourceOptions, nowIso, diagnostics) {
  const inventory = {
    people: source.peopleData.keys.length,
    validPeople: 0,
    invalidPeople: 0,
    entries: {
      total: 0,
      valid: 0,
      nonString: 0,
      empty: 0,
      traits: 0,
      facts: 0,
      topics: 0,
      pending: 0,
    },
    compositeTopics: 0,
    // M-7：源数据里疑似秘密的记录条数（只记数量，不记正文）。>0 时迁移 fail-closed。
    secrets: 0,
    turns: {
      lines: source.turnsData.lines,
      valid: 0,
      invalid: source.turnsData.invalid,
      empty: 0,
      withoutUserId: 0,
      withUserId: 0,
      byScope: { private: 0, group: 0, web: 0, cli: 0, unknown: 0 },
    },
  };

  const planItems = [];
  const usedIds = new Set();
  let limitExceeded = Boolean(source.people.tooLarge || source.turns.tooLarge || source.turnsData.limitExceeded);

  // ① people.json：逐人、逐字段、逐条目搬运。
  for (const personId of source.peopleData.keys) {
    const person = source.peopleData.people[personId];
    if (!isPlainObject(person)) {
      diagnostics.push({ code: 'invalid-person', file: 'people.json', personId });
      inventory.invalidPeople += 1;
      continue;
    }
    inventory.validPeople += 1;

    const lastSeenIso = toIso(person.lastSeenAt);
    if (!lastSeenIso) diagnostics.push({ code: 'missing-person-time', file: 'people.json', personId });
    const observedAt = lastSeenIso || nowIso;

    for (let fieldRank = 0; fieldRank < LEDGER_FIELDS.length; fieldRank += 1) {
      const spec = LEDGER_FIELDS[fieldRank];
      const raw = person[spec.field];
      if (raw === undefined || raw === null) continue; // 老数据缺字段：按空数组兼容（§6.4）
      if (!Array.isArray(raw)) {
        diagnostics.push({ code: 'invalid-person-field', file: 'people.json', personId, field: spec.field });
        continue;
      }
      for (let index = 0; index < raw.length; index += 1) {
        const entry = raw[index];
        inventory.entries.total += 1;
        if (typeof entry !== 'string') {
          diagnostics.push({ code: 'non-string-entry', file: 'people.json', personId, field: spec.field, index });
          inventory.entries.nonString += 1;
          continue;
        }
        if (!entry.trim()) {
          diagnostics.push({ code: 'empty-entry', file: 'people.json', personId, field: spec.field, index });
          inventory.entries.empty += 1;
          continue;
        }
        inventory.entries.valid += 1;
        inventory.entries[spec.field] += 1;
        if (scanSecrets(entry).length > 0) inventory.secrets += 1;

        const composite = spec.kind === 'topic' && entry.includes(' → ');
        if (composite) inventory.compositeTopics += 1;

        planItems.push({
          group: 0,
          personId,
          fieldRank,
          index,
          observedAtFallback: !lastSeenIso,
          record: buildLedgerRecord({
            personId,
            spec,
            index,
            text: entry,
            composite,
            observedAt,
            recordedAt: nowIso,
            usedIds,
            pollution: sourceOptions.pollution,
          }),
        });
      }
    }
  }

  // ② turns.jsonl：一行一条；缺 userId 一律 subjectId=null，不按 where 猜人。
  for (const item of source.turnsData.rows) {
    const row = item.row;
    const textValue = row.text;
    const replyValue = row.reply;
    const whereValue = row.where;
    const text = typeof textValue === 'string' ? textValue : '';
    const reply = typeof replyValue === 'string' ? replyValue : '';
    const where = typeof whereValue === 'string' ? whereValue.trim() : '';

    if (textValue !== undefined && textValue !== null && typeof textValue !== 'string') {
      diagnostics.push({ code: 'invalid-turn-field', file: 'turns.jsonl', line: item.line, field: 'text' });
    }
    if (replyValue !== undefined && replyValue !== null && typeof replyValue !== 'string') {
      diagnostics.push({ code: 'invalid-turn-field', file: 'turns.jsonl', line: item.line, field: 'reply' });
    }
    if (whereValue !== undefined && whereValue !== null && typeof whereValue !== 'string') {
      diagnostics.push({ code: 'invalid-turn-field', file: 'turns.jsonl', line: item.line, field: 'where' });
    }
    if (!where) diagnostics.push({ code: 'missing-turn-where', file: 'turns.jsonl', line: item.line });

    if (!text.trim() && !reply.trim()) {
      diagnostics.push({ code: 'empty-turn', file: 'turns.jsonl', line: item.line });
      inventory.turns.empty += 1;
      continue;
    }
    inventory.turns.valid += 1;
    if (scanSecrets(text).length > 0 || scanSecrets(reply).length > 0) inventory.secrets += 1;

    const userId = normalizeUserId(row.userId);
    if (row.userId !== undefined && row.userId !== null && userId === null) {
      diagnostics.push({ code: 'invalid-turn-field', file: 'turns.jsonl', line: item.line, field: 'userId' });
    }
    if (userId === null) inventory.turns.withoutUserId += 1;
    else inventory.turns.withUserId += 1;

    const scope = scopeForWhere(where);
    inventory.turns.byScope[scope || 'unknown'] += 1;

    const turnIso = toIso(row.t);
    if (!turnIso) diagnostics.push({ code: 'missing-turn-time', file: 'turns.jsonl', line: item.line });
    const observedAt = turnIso || nowIso;

    planItems.push({
      group: 1,
      line: item.line,
      observedAtFallback: !turnIso,
      record: buildTurnRecord({
        row,
        line: item.line,
        text,
        reply,
        where,
        userId,
        observedAt,
        refT: turnIso,
        recordedAt: nowIso,
        usedIds,
        pollution: sourceOptions.pollution,
        hostVerifiedReplyFor: sourceOptions.hostVerifiedReplyFor,
      }),
    });
  }

  planItems.sort(comparePlanItems);

  if (planItems.length > sourceOptions.maxRecords) {
    diagnostics.push({ code: 'record-limit-exceeded', file: 'records.jsonl' });
    limitExceeded = true;
  }

  return {
    records: planItems.map((item) => item.record),
    // 缺源时间的记录用 recordedAt 兜底；第二次运行必须把它当“同一内容”，
    // 否则 observedAt 会随运行时间漂移，幂等性被时钟破坏。
    fallbackObservedAtIds: new Set(planItems.filter((item) => item.observedAtFallback).map((item) => item.record.id)),
    inventory,
    limitExceeded,
  };
}

// ── 诊断 ──────────────────────────────────────────────────────

function compareDiagnostics(a, b) {
  const fa = FILE_ORDER[a.file] ?? 99;
  const fb = FILE_ORDER[b.file] ?? 99;
  if (fa !== fb) return fa - fb;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const la = a.line ?? -1;
  const lb = b.line ?? -1;
  if (la !== lb) return la - lb;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  const pa = a.personId ?? '';
  const pb = b.personId ?? '';
  if (pa !== pb) return pa < pb ? -1 : 1;
  const fda = a.field ?? '';
  const fdb = b.field ?? '';
  if (fda !== fdb) return fda < fdb ? -1 : 1;
  const ia = a.index ?? -1;
  const ib = b.index ?? -1;
  if (ia !== ib) return ia - ib;
  return 0;
}

function dedupeDiagnostics(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const normalized = { code: String(item.code), file: String(item.file) };
    if (item.line !== undefined) normalized.line = Number(item.line);
    if (item.personId !== undefined) normalized.personId = String(item.personId);
    if (item.field !== undefined) normalized.field = String(item.field);
    if (item.index !== undefined) normalized.index = Number(item.index);
    if (item.errorCode !== undefined) normalized.errorCode = String(item.errorCode);
    if (item.bytes !== undefined) normalized.bytes = Number(item.bytes);
    // `secret-in-source` 只报数量；保留 count，避免去重时把“有几条”丢掉。
    if (item.count !== undefined) normalized.count = Number(item.count);
    const key = JSON.stringify(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out.sort(compareDiagnostics);
}

function countByCode(diagnostics) {
  const counts = {};
  for (const item of diagnostics) counts[item.code] = (counts[item.code] || 0) + 1;
  return sortedObject(counts);
}

function buildDegraded({
  diagnostics, limitExceeded, writeError, sourceMutated, sourceMissing, backupError,
}) {
  const reasons = new Set(diagnostics.map((item) => item.code));
  if (limitExceeded) reasons.add('limit-exceeded');
  if (writeError) reasons.add('write-error');
  if (sourceMutated) reasons.add('source-mutated');
  if (sourceMissing) reasons.add('source-missing');
  if (backupError) reasons.add('backup-error');
  if (!reasons.size) return null;

  const skipped = { people: 0, entries: 0, turns: 0, secrets: 0 };
  for (const item of diagnostics) {
    if (item.code === 'invalid-person') skipped.people += 1;
    else if (item.code === 'non-string-entry' || item.code === 'empty-entry') skipped.entries += 1;
    else if (item.code === 'invalid-turn-line' || item.code === 'invalid-turn-record' || item.code === 'empty-turn') skipped.turns += 1;
    else if (item.code === 'secret-in-source') skipped.secrets += Number(item.count) || 1;
  }

  return {
    reasons: [...reasons].sort(),
    skipped,
    limitExceeded: Boolean(limitExceeded),
    writeError: writeError ? String(writeError) : null,
    sourceMutated: Boolean(sourceMutated),
    sourceMissing: Boolean(sourceMissing),
    backupError: backupError ? String(backupError) : null,
  };
}

// ── 输出读写 ──────────────────────────────────────────────────

let tempSeq = 0;

function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  tempSeq += 1;
  const temp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.' + tempSeq + '.tmp');
  let fd = null;
  try {
    fd = fs.openSync(temp, 'wx');
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
    }
    try { fs.unlinkSync(temp); } catch { /* 已 rename 或不存在 */ }
  }
}

/** 内容未变就不写；返回是否真的写了。 */
function writeIfChanged(file, content) {
  let current = null;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (current === content) return false;
  writeFileAtomic(file, content);
  return true;
}

function readExistingRecords(file, diagnostics) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, text: '', records: new Map(), lines: 0, invalidLines: 0 };
    }
    diagnostics.push({ code: 'output-unreadable', file: path.basename(file), errorCode: String(error?.code || '') });
    return { exists: false, text: '', records: new Map(), lines: 0, invalidLines: 0 };
  }

  const records = new Map();
  let lines = 0;
  let invalidLines = 0;
  const rawLines = text.split(/\r?\n/);
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    if (!line.trim()) continue;
    lines += 1;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      diagnostics.push({ code: 'invalid-output-line', file: path.basename(file), line: index + 1 });
      invalidLines += 1;
      continue;
    }
    if (!isPlainObject(record) || !isNonEmptyString(record.id)) {
      diagnostics.push({ code: 'invalid-output-record', file: path.basename(file), line: index + 1 });
      invalidLines += 1;
      continue;
    }
    records.set(record.id, record); // 同 id 多版本：最后一行生效（§6.2 更新即追加）
  }
  return { exists: true, text, records, lines, invalidLines };
}

function readJsonIfExists(file, diagnostics) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    diagnostics.push({ code: 'output-unreadable', file: path.basename(file), errorCode: String(error?.code || '') });
    return null;
  }
  try {
    const value = JSON.parse(text);
    if (!isPlainObject(value)) {
      diagnostics.push({ code: 'invalid-output-json', file: path.basename(file) });
      return null;
    }
    return value;
  } catch {
    diagnostics.push({ code: 'invalid-output-json', file: path.basename(file) });
    return null;
  }
}

/**
 * 读 tombstones.jsonl：删除事实优先于 records。迁移必须尊重它，否则一次
 * 重跑就会把用户已经删除的记忆复活（§4.5 红线）。
 */
function readTombstones(file, diagnostics) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ids: new Set(), lines: 0, invalid: 0 };
    diagnostics.push({ code: 'output-unreadable', file: path.basename(file), errorCode: String(error?.code || '') });
    return { exists: false, ids: new Set(), lines: 0, invalid: 0 };
  }
  const ids = new Set();
  let lines = 0;
  let invalid = 0;
  const rawLines = text.split(/\r?\n/);
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    if (!line.trim()) continue;
    lines += 1;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      invalid += 1;
      diagnostics.push({ code: 'invalid-tombstone-line', file: path.basename(file), line: index + 1 });
      continue;
    }
    if (!isPlainObject(value) || !isNonEmptyString(value.id)) {
      invalid += 1;
      diagnostics.push({ code: 'invalid-tombstone-record', file: path.basename(file), line: index + 1 });
      continue;
    }
    ids.add(String(value.id));
  }
  return { exists: true, ids, lines, invalid };
}

/** 目标 manifest 是否证明它来自同一个 v1 源快照。 */
function manifestMatchesSource(manifest, source) {
  return isPlainObject(manifest)
    && manifest.source?.people?.sha256 === source.people.sha256
    && manifest.source?.turns?.sha256 === source.turns.sha256;
}

function countLines(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split(/\r?\n/).filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function sameRecord(prior, desired, { ignoreObservedAt = false } = {}) {
  if (!isPlainObject(prior)) return false;
  for (const key of RECORD_COMPARE_KEYS) {
    if (key === 'recordedAt') continue; // 迁移时间不是内容；第二次运行不能因此追加
    if (ignoreObservedAt && key === 'observedAt') continue; // 源没有时间时用兜底值，不能随运行时钟漂移
    if (JSON.stringify(prior[key]) !== JSON.stringify(desired[key])) return false;
  }
  return true;
}

/**
 * 更新旧版本时保留迁移不认识的字段（§6.4“未知字段原样保留”），
 * 同时把迁移拥有的字段整体换成新值（包括删除 reply/scope/quarantine 这类可选键）。
 */
function mergeRecordForUpdate(prior, desired) {
  const next = { ...desired };
  for (const key of Object.keys(prior)) {
    if (RECORD_COMPARE_KEY_SET.has(key) || Object.hasOwn(desired, key)) continue;
    next[key] = prior[key];
  }
  return next;
}

/**
 * M-0：迁移写盘前的契约校验。返回第一条非法记录的问题（只含 code/field，不含正文）。
 * 传入 Map（合并结果）或数组（计划记录）都支持。
 */
function findInvalidRecord(records) {
  const iterable = records instanceof Map ? records.values() : records;
  for (const record of iterable) {
    const found = validateRecordStrict(record);
    if (found) return found;
  }
  return null;
}

function planMerge(desiredRecords, existing, fallbackObservedAtIds = new Set(), tombstoneIds = new Set()) {
  const added = [];
  const updated = [];
  const unchanged = [];
  const appended = [];
  const desiredIds = new Set();
  const retainedIds = new Set();

  for (const record of desiredRecords) {
    desiredIds.add(record.id);
    // tombstone 是删除事实：即使 records.jsonl 里还有同名 active 版本，也不能复活。
    if (tombstoneIds.has(record.id)) {
      retainedIds.add(record.id);
      continue;
    }
    const prior = existing.records.get(record.id);
    if (!prior) {
      added.push(record);
      appended.push(record);
      continue;
    }
    const priorStatus = String(prior.correction?.status || 'active');
    const desiredStatus = String(record.correction?.status || 'active');
    // 已经 superseded / deleted / quarantined 的记录，不因迁移重跑而回到 active。
    if (priorStatus !== 'active' && desiredStatus === 'active') {
      retainedIds.add(record.id);
      continue;
    }
    if (sameRecord(prior, record, { ignoreObservedAt: fallbackObservedAtIds.has(record.id) })) {
      unchanged.push(record);
    } else {
      const next = mergeRecordForUpdate(prior, record);
      updated.push(next);
      appended.push(next);
    }
  }

  for (const id of existing.records.keys()) {
    if (!desiredIds.has(id)) retainedIds.add(id);
  }
  const retained = [...retainedIds].sort();

  const merged = new Map(existing.records);
  for (const record of added) merged.set(record.id, record);
  for (const record of updated) merged.set(record.id, record);

  return { added, updated, unchanged, retained, merged, appended };
}

function summarizeRecords(records, lines, tombstones) {
  // 调用方传 Map（按 id 去重后的当前版本）或数组；两种都只统计记录本身。
  const list = records instanceof Map ? [...records.values()] : [...records];
  const byStatus = { active: 0, superseded: 0, deleted: 0, quarantined: 0, unknown: 0 };
  const byKind = {};
  const byLayer = {};
  const byScope = { private: 0, group: 0, web: 0, cli: 0, unknown: 0 };
  let composite = 0;
  let hostVerified = 0;
  let unattributed = 0;
  let userMessage = 0;

  for (const record of list) {
    const status = String(record?.correction?.status ?? '');
    if (Object.hasOwn(byStatus, status)) byStatus[status] += 1;
    else byStatus.unknown += 1;

    const kind = String(record?.kind ?? 'unknown');
    byKind[kind] = (byKind[kind] || 0) + 1;
    const layer = String(record?.layer ?? 'unknown');
    byLayer[layer] = (byLayer[layer] || 0) + 1;

    const scope = typeof record?.scope === 'string' && Object.hasOwn(byScope, record.scope)
      ? record.scope
      : 'unknown';
    byScope[scope] += 1;

    const refs = Array.isArray(record?.provenance?.refs) ? record.provenance.refs : [];
    if (refs.some((ref) => ref?.kind === 'action' && ref?.line === 'topic-composite')) composite += 1;
    if (record?.provenance?.source === 'host_verified') hostVerified += 1;
    if (record?.provenance?.source === 'user_message') userMessage += 1;
    if (record?.subjectId === null || record?.subjectId === undefined) unattributed += 1;
  }

  return {
    records: {
      unique: list.length,
      lines,
      active: byStatus.active,
      quarantined: byStatus.quarantined,
      superseded: byStatus.superseded,
      deleted: byStatus.deleted,
      composite,
      hostVerified,
      unattributed,
      // 迁移永远不声称“用户已确认”；这个计数应恒为 0，测试用它做红线。
      userMessage,
      byKind: sortedObject(byKind),
      byLayer: sortedObject(byLayer),
      byScope: sortedObject(byScope),
    },
    tombstones,
  };
}

// ── 备份与源文件证明 ──────────────────────────────────────────

function backupStamp(iso) {
  return String(iso).replace(/[-:]/g, '').replace('.', '');
}

function findBackup(dir, prefix, sha256) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
  } catch {
    return null;
  }
  for (const name of names.slice(0, 100)) {
    const file = path.join(dir, name);
    try {
      if (sha256Buffer(fs.readFileSync(file)) === sha256) return file;
    } catch {
      // 读不了就继续找；备份校验会兜底。
    }
  }
  return null;
}

function ensureBackup(paths, source, nowIso) {
  if (!paths.backup) {
    return { enabled: false, dir: null, files: [], reused: false, verified: true };
  }
  fs.mkdirSync(paths.backupDir, { recursive: true });
  const files = [];
  for (const snapshot of [source.people, source.turns]) {
    if (!snapshot.present || !snapshot.buffer) continue;
    const prefix = path.basename(snapshot.file) + '.bak-';
    const existing = findBackup(paths.backupDir, prefix, snapshot.sha256);
    if (existing) {
      files.push({ file: path.basename(existing), sha256: snapshot.sha256, reused: true });
      continue;
    }
    const stamp = backupStamp(nowIso);
    let target = path.join(paths.backupDir, prefix + stamp);
    if (fs.existsSync(target)) {
      target = path.join(paths.backupDir, prefix + stamp + '-' + snapshot.sha256.slice(0, 8));
    }
    let suffix = 1;
    while (fs.existsSync(target)) {
      target = path.join(paths.backupDir, prefix + stamp + '-' + snapshot.sha256.slice(0, 8) + '-' + suffix);
      suffix += 1;
    }
    writeFileAtomic(target, snapshot.buffer);
    const hash = sha256Buffer(fs.readFileSync(target));
    if (hash !== snapshot.sha256) throw new Error('backup-verify-failed');
    files.push({ file: path.basename(target), sha256: hash, reused: false });
  }
  return {
    enabled: true,
    dir: paths.backupDir,
    files,
    reused: files.length > 0 && files.every((item) => item.reused),
    verified: files.every((item) => item.sha256 === (item.file.startsWith('people.json') ? source.people.sha256 : source.turns.sha256)),
  };
}

function hashFile(file, maxBytes = Number.POSITIVE_INFINITY) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
      return { present: true, bytes: stat.size, sha256: null, errorCode: 'not-file' };
    }
    // 有界读取：超限文件不整个读进内存，只报告存在与大小。
    if (stat.size > maxBytes) {
      return { present: true, bytes: stat.size, sha256: null, tooLarge: true };
    }
    const buffer = fs.readFileSync(file);
    return { present: true, bytes: buffer.length, sha256: sha256Buffer(buffer) };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { present: false, bytes: 0, sha256: null, errorCode: String(error?.code || '') };
    }
    return { present: false, bytes: 0, sha256: null };
  }
}

function sourceItem(snapshot, after) {
  return {
    file: path.basename(snapshot.file),
    path: snapshot.file,
    present: snapshot.present,
    bytes: snapshot.bytes,
    sha256: snapshot.sha256,
    beforeSha256: snapshot.sha256,
    afterSha256: after.sha256,
    unchanged: snapshot.sha256 === after.sha256,
  };
}

function buildSourceSummary(source, afterPeople, afterTurns) {
  const people = sourceItem(source.people, afterPeople);
  const turns = sourceItem(source.turns, afterTurns);
  return {
    dir: source.sourceDir,
    people,
    turns,
    unchanged: people.unchanged && turns.unchanged,
  };
}

function manifestMatches(existing, next) {
  if (!isPlainObject(existing)) return false;
  return existing.schemaVersion === next.schemaVersion
    && existing.migration?.id === next.migration.id
    && existing.migration?.version === next.migration.version
    && existing.source?.people?.sha256 === next.source.people.sha256
    && existing.source?.turns?.sha256 === next.source.turns.sha256
    && existing.source?.unchanged === next.source.unchanged
    && existing.output?.records?.checksum === next.output.records.checksum
    && existing.output?.records?.lines === next.output.records.lines
    && existing.output?.records?.unique === next.output.records.unique
    && JSON.stringify(existing.counts?.source) === JSON.stringify(next.counts.source)
    && JSON.stringify(existing.counts?.records) === JSON.stringify(next.counts.records)
    && JSON.stringify(existing.backup?.files?.map((item) => item.sha256)) === JSON.stringify(next.backup.files.map((item) => item.sha256))
    && JSON.stringify(existing.diagnostics?.byCode) === JSON.stringify(next.diagnostics.byCode);
}

// ── 结果组装 ──────────────────────────────────────────────────

function baseChanges() {
  return {
    changed: false,
    added: 0,
    updated: 0,
    unchanged: 0,
    retained: 0,
    appended: 0,
    recordsWritten: false,
    indexWritten: false,
    manifestWritten: false,
    tombstonesCreated: false,
    backupCreated: false,
    writtenFiles: [],
  };
}

function baseBackup() {
  return { enabled: false, dir: null, files: [], reused: false, verified: true };
}

function emptySummary() {
  return summarizeRecords(new Map(), 0, 0);
}

function makeResult({
  ok, nowIso, paths, inventory, summary, changes, backup,
  indexInfo, manifestInfo, diagnostics, degraded, sourceSummary,
}) {
  return {
    ok: Boolean(ok),
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    migration: { id: MIGRATION_ID, version: MIGRATION_VERSION },
    generatedAt: nowIso,
    source: sourceSummary,
    output: {
      dir: paths.outputDir,
      recordsFile: paths.recordsFile,
      tombstonesFile: paths.tombstonesFile,
      indexFile: paths.indexFile,
      manifestFile: paths.manifestFile,
      backupDir: paths.backupDir,
    },
    backup,
    inventory,
    counts: summary,
    changes,
    index: indexInfo,
    manifest: manifestInfo,
    diagnostics,
    degraded,
  };
}

// ── 迁移主流程 ────────────────────────────────────────────────

/**
 * 执行 v1 → v2 迁移。同步、纯本地；import 本模块不会运行它。
 *
 * @param {object} options 见文件头
 * @returns {object} 结构化迁移摘要（计数、变更、诊断、源文件哈希）
 */
export function migrateMemory(options = {}) {
  const sourceOptions = resolveSourceOptions(options);
  const paths = resolveOutputOptions(options, sourceOptions.sourceDir);
  const nowIso = isoNow(sourceOptions.now);
  const diagnostics = [];

  const stableRead = readStableSource(sourceOptions, diagnostics);
  const source = stableRead.source;
  const sourceStable = stableRead.stable;
  const plan = buildPlan(source, sourceOptions, nowIso, diagnostics);
  // M-7：源数据里出现疑似秘密时，**不备份、不迁移、不写任何文件**，返回明确待处理。
  // 理由：备份是对 v1 原文的新增复制；若先备份再迁移，秘密会被复制进 `memory/backup/`，
  // 那就不能声称“秘密不落盘”。源文件本身不改，人工清理后可重跑（幂等）。
  const secretRecords = Number(plan.inventory.secrets) || 0;
  if (secretRecords > 0) {
    diagnostics.push({ code: 'secret-in-source', file: 'records.jsonl', count: secretRecords });
  }

  const sourcePresent = source.people.present || source.turns.present;
  const sourceReadable = source.people.readable || source.turns.readable;
  const sourceMissing = !sourcePresent || !sourceReadable;
  const limitExceeded = plan.limitExceeded;
  let writeError = null;
  let backupError = null;
  let sourceMutated = false;
  let backup = baseBackup();
  let summary = emptySummary();
  const changes = baseChanges();
  const indexInfo = { file: paths.indexFile, checksum: null, reused: false };
  const manifestInfo = { file: paths.manifestFile, reused: false };
  let recordsChecksum = null;

  if (sourceMissing || limitExceeded || !sourceStable || secretRecords > 0) {
    const finalDiagnostics = dedupeDiagnostics(diagnostics);
    return makeResult({
      ok: false,
      nowIso,
      paths,
      inventory: plan.inventory,
      summary,
      changes,
      backup,
      indexInfo,
      manifestInfo,
      diagnostics: finalDiagnostics,
      degraded: buildDegraded({
        diagnostics: finalDiagnostics,
        limitExceeded,
        writeError,
        sourceMutated,
        sourceMissing,
        backupError,
      }),
      sourceSummary: buildSourceSummary(source, source.people, source.turns),
    });
  }

  // 目标已存在时，只允许来自同一源快照的幂等重跑；源哈希不同则报告冲突，
  // 不覆盖、不合并、不写任何文件（§6.3 第 8 步 / 任务要求）。
  const existingProbe = readExistingRecords(paths.recordsFile, diagnostics);
  const existingManifestProbe = readJsonIfExists(paths.manifestFile, diagnostics);
  if (existingProbe.exists && !manifestMatchesSource(existingManifestProbe, source)) {
    diagnostics.push({ code: 'target-conflict', file: 'manifest.json' });
    const finalDiagnostics = dedupeDiagnostics(diagnostics);
    return makeResult({
      ok: false,
      nowIso,
      paths,
      inventory: plan.inventory,
      summary,
      changes,
      backup,
      indexInfo,
      manifestInfo,
      diagnostics: finalDiagnostics,
      degraded: buildDegraded({
        diagnostics: finalDiagnostics,
        limitExceeded,
        writeError,
        sourceMutated,
        sourceMissing,
        backupError,
      }),
      sourceSummary: buildSourceSummary(
        source,
        hashFile(path.join(sourceOptions.sourceDir, 'people.json'), sourceOptions.maxFileBytes),
        hashFile(path.join(sourceOptions.sourceDir, 'turns.jsonl'), sourceOptions.maxFileBytes),
      ),
    });
  }

  let merged = new Map();
  let existing = { exists: false, text: '', records: new Map(), lines: 0, invalidLines: 0 };

  try {
    existing = readExistingRecords(paths.recordsFile, diagnostics);
    const tombstoneState = readTombstones(paths.tombstonesFile, diagnostics);
    const merge = planMerge(plan.records, existing, plan.fallbackObservedAtIds, tombstoneState.ids);
    merged = merge.merged;

    // M-0：迁移边界校验。任何一条（新的或目标里已有的）记录不符合契约就 fail-closed，
    // 不备份、不追加、不写 index/manifest —— 宁可整次失败，也不把坏记录写进 append-only 文件。
    const contractProblem = findInvalidRecord(merged);
    if (contractProblem) {
      diagnostics.push({
        code: 'record-contract-invalid',
        file: 'records.jsonl',
        field: contractProblem.field || contractProblem.code,
      });
      throw Object.assign(new Error('record-contract-invalid'), { code: 'record-contract-invalid' });
    }

    changes.added = merge.added.length;
    changes.updated = merge.updated.length;
    changes.unchanged = merge.unchanged.length;
    changes.retained = merge.retained.length;

    const appended = merge.appended;
    changes.appended = appended.length;

    // ① 备份先于任何 v2 写入（§6.3 第 2 步）。
    try {
      backup = ensureBackup(paths, source, nowIso);
    } catch (error) {
      backupError = String(error?.code || error?.name || 'backup-error');
      throw error;
    }
    if (backup.enabled) {
      changes.backupCreated = backup.files.some((item) => !item.reused);
      for (const item of backup.files) {
        if (item.reused) continue;
        changes.writtenFiles.push(relativeTo(paths.outputDir, path.join(paths.backupDir, item.file)));
      }
    }

    // ② records.jsonl：只在末尾追加新版本；内容不变则完全不写。
    const appendedText = appended.map((record) => JSON.stringify(record) + '\n').join('');
    let recordsContent;
    if (!appended.length) {
      recordsContent = existing.exists ? existing.text : '';
    } else {
      let baseText = existing.exists ? existing.text : '';
      if (baseText && !baseText.endsWith('\n')) baseText += '\n';
      recordsContent = baseText + appendedText;
    }
    changes.recordsWritten = writeIfChanged(paths.recordsFile, recordsContent);
    if (changes.recordsWritten) changes.writtenFiles.push(relativeTo(paths.outputDir, paths.recordsFile));

    const linesAfter = existing.lines + appended.length;

    // ③ tombstones.jsonl：迁移不删除，但保留契约布局；首次运行建空文件。
    if (!fs.existsSync(paths.tombstonesFile)) {
      changes.tombstonesCreated = writeIfChanged(paths.tombstonesFile, '');
      if (changes.tombstonesCreated) changes.writtenFiles.push(relativeTo(paths.outputDir, paths.tombstonesFile));
    }
    const tombstones = countLines(paths.tombstonesFile);

    summary = summarizeRecords(merged, linesAfter, tombstones);
    recordsChecksum = sha256Text(recordsContent);

    // ④ index.json：可重建缓存；checksum + counts 相同就复用，不刷新 builtAt。
    const existingIndex = readJsonIfExists(paths.indexFile, diagnostics);
    const indexContent = {
      schemaVersion: LAYOUT_SCHEMA_VERSION,
      builtAt: nowIso,
      counts: summary,
      checksum: recordsChecksum,
    };
    if (existingIndex
      && existingIndex.checksum === recordsChecksum
      && JSON.stringify(existingIndex.counts) === JSON.stringify(summary)) {
      indexInfo.reused = true;
    } else {
      changes.indexWritten = writeIfChanged(paths.indexFile, JSON.stringify(indexContent, null, 2) + '\n');
      if (changes.indexWritten) changes.writtenFiles.push(relativeTo(paths.outputDir, paths.indexFile));
    }
    indexInfo.checksum = recordsChecksum;

    // ⑤ 源文件前后哈希：证明 v1 没有被改写（§6.3 第 7 步 / §6.6）。
    const afterPeople = hashFile(path.join(sourceOptions.sourceDir, 'people.json'), sourceOptions.maxFileBytes);
    const afterTurns = hashFile(path.join(sourceOptions.sourceDir, 'turns.jsonl'), sourceOptions.maxFileBytes);
    sourceMutated = source.people.sha256 !== afterPeople.sha256
      || source.turns.sha256 !== afterTurns.sha256;
    const sourceSummary = buildSourceSummary(source, afterPeople, afterTurns);

    // ⑥ manifest.json：记录源/备份/输出哈希与计数；完全一致就复用。
    // 诊断先做一次去重，保证 manifest 的 byCode 与返回值口径一致。
    const manifestDiagnostics = dedupeDiagnostics(diagnostics);
    const manifest = {
      schemaVersion: LAYOUT_SCHEMA_VERSION,
      migration: { id: MIGRATION_ID, version: MIGRATION_VERSION },
      generatedAt: nowIso,
      source: sourceSummary,
      backup: backup.enabled
        ? {
          enabled: true,
          dir: paths.backupDir,
          files: backup.files.map((item) => ({ file: item.file, sha256: item.sha256 })),
          verified: backup.verified,
        }
        : { enabled: false, dir: null, files: [], verified: true },
      output: {
        dir: paths.outputDir,
        records: {
          file: path.basename(paths.recordsFile),
          lines: summary.records.lines,
          unique: summary.records.unique,
          checksum: recordsChecksum,
        },
        tombstones: { file: path.basename(paths.tombstonesFile), lines: summary.tombstones },
        index: { file: path.basename(paths.indexFile), checksum: recordsChecksum },
      },
      counts: {
        source: plan.inventory,
        records: summary.records,
        tombstones: summary.tombstones,
      },
      diagnostics: { total: manifestDiagnostics.length, byCode: countByCode(manifestDiagnostics) },
    };
    const existingManifest = readJsonIfExists(paths.manifestFile, diagnostics);
    if (manifestMatches(existingManifest, manifest)) {
      manifestInfo.reused = true;
    } else {
      changes.manifestWritten = writeIfChanged(paths.manifestFile, JSON.stringify(manifest, null, 2) + '\n');
      if (changes.manifestWritten) changes.writtenFiles.push(relativeTo(paths.outputDir, paths.manifestFile));
    }
  } catch (error) {
    writeError = String(error?.code || error?.name || 'write-error');
  }

  // 写失败后重新取一次源哈希：即使失败，也要能报告 v1 是否仍然完整。
  const afterPeople = hashFile(path.join(sourceOptions.sourceDir, 'people.json'), sourceOptions.maxFileBytes);
  const afterTurns = hashFile(path.join(sourceOptions.sourceDir, 'turns.jsonl'), sourceOptions.maxFileBytes);
  if (!sourceMutated) {
    sourceMutated = source.people.sha256 !== afterPeople.sha256
      || source.turns.sha256 !== afterTurns.sha256;
  }
  const sourceSummary = buildSourceSummary(source, afterPeople, afterTurns);

  if (writeError) {
    // 尽力报告磁盘上实际留下的记录数，而不是把写失败当成“零条”。
    try {
      const current = readExistingRecords(paths.recordsFile, []);
      summary = summarizeRecords(current.records, current.lines, countLines(paths.tombstonesFile));
    } catch {
      // 读不回来就保持空摘要；错误已经通过 degraded.writeError 报告。
    }
  }

  const finalDiagnostics = dedupeDiagnostics(diagnostics);
  changes.changed = changes.writtenFiles.length > 0;

  return makeResult({
    ok: !sourceMissing && !limitExceeded && !writeError && !sourceMutated && !backupError,
    nowIso,
    paths,
    inventory: plan.inventory,
    summary,
    changes,
    backup,
    indexInfo,
    manifestInfo,
    diagnostics: finalDiagnostics,
    degraded: buildDegraded({
      diagnostics: finalDiagnostics,
      limitExceeded,
      writeError,
      sourceMutated,
      sourceMissing,
      backupError,
    }),
    sourceSummary,
  });
}

/**
 * 只读盘点：person 数、各类条目数、turns 行数、缺 userId 行数。
 * 不创建目录、不写任何文件；只输出计数，不输出内容（§6.3 第 1 步）。
 *
 * @param {object} options { sourceDir, maxFileBytes, maxTurnLines, now, pollution }
 * @returns {object} { ok, source, inventory, diagnostics, degraded }
 */
export function inventoryMemory(options = {}) {
  const sourceOptions = resolveSourceOptions(options);
  const nowIso = isoNow(sourceOptions.now);
  const diagnostics = [];
  const stableRead = readStableSource(sourceOptions, diagnostics);
  const source = stableRead.source;
  const plan = buildPlan(source, sourceOptions, nowIso, diagnostics);

  const sourcePresent = source.people.present || source.turns.present;
  const sourceReadable = source.people.readable || source.turns.readable;
  const sourceMissing = !sourcePresent || !sourceReadable;
  const finalDiagnostics = dedupeDiagnostics(diagnostics);

  return {
    ok: !sourceMissing && !plan.limitExceeded && stableRead.stable,
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    migration: { id: MIGRATION_ID, version: MIGRATION_VERSION },
    generatedAt: nowIso,
    source: buildSourceSummary(source, source.people, source.turns),
    inventory: plan.inventory,
    diagnostics: finalDiagnostics,
    degraded: buildDegraded({
      diagnostics: finalDiagnostics,
      limitExceeded: plan.limitExceeded,
      writeError: null,
      sourceMutated: false,
      sourceMissing,
      backupError: null,
    }),
  };
}

// ── CLI ───────────────────────────────────────────────────────

const USAGE = [
  '用法：node packages/companion/src/memory/migrate.js --source <v1 数据目录> --output <v2 输出目录> [选项]',
  '',
  '选项：',
  '  --source, --source-dir <dir>   含 people.json / turns.jsonl 的 v1 目录（必填）',
  '  --output, --output-dir <dir>   v2 输出目录（与 --records 二选一）',
  '  --records <file>               显式 records.jsonl 路径',
  '  --tombstones <file>            显式 tombstones.jsonl 路径',
  '  --index <file>                 显式 index.json 路径',
  '  --manifest <file>              显式 manifest.json 路径',
  '  --backup-dir <dir>             备份目录（默认 <output>/backup）',
  '  --no-backup                    不复制 v1 快照（仍写 manifest 哈希证明）',
  '  --inventory                    只读盘点，不写任何文件',
  '  --help, -h                     显示本帮助',
].join('\n');

function parseArgs(argv) {
  const parsed = {
    sourceDir: '',
    outputDir: '',
    files: {},
    backup: true,
    inventory: false,
    help: false,
  };
  const list = Array.isArray(argv) ? argv.map((item) => String(item)) : [];
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    const next = (name) => {
      index += 1;
      if (index >= list.length) throw new Error(name + ' 缺少参数值');
      return list[index];
    };
    const assign = (name, value) => {
      if (name === '--source' || name === '--source-dir' || name === '-s') parsed.sourceDir = value;
      else if (name === '--output' || name === '--output-dir' || name === '-o') parsed.outputDir = value;
      else if (name === '--records') parsed.files.records = value;
      else if (name === '--tombstones') parsed.files.tombstones = value;
      else if (name === '--index') parsed.files.index = value;
      else if (name === '--manifest') parsed.files.manifest = value;
      else if (name === '--backup-dir') parsed.files.backupDir = value;
      else throw new Error('未知参数：' + name);
    };

    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--inventory') {
      parsed.inventory = true;
    } else if (arg === '--no-backup') {
      parsed.backup = false;
    } else if (arg.includes('=')) {
      const [name, ...rest] = arg.split('=');
      assign(name, rest.join('='));
    } else if (/^--(source|source-dir|output|output-dir|records|tombstones|index|manifest|backup-dir)$/.test(arg) || arg === '-s' || arg === '-o') {
      assign(arg, next(arg));
    } else {
      throw new Error('未知参数：' + arg);
    }
  }
  return parsed;
}

/**
 * 小命令行入口。只返回退出码，不调用 process.exit；import 本模块不会执行。
 *
 * @param {string[]} [argv]
 * @param {{stdout?: Function, stderr?: Function}} [io]
 * @returns {{ok: boolean, exitCode: number, result: object|null}}
 */
export function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = typeof io?.stdout === 'function' ? io.stdout : (line) => console.log(line);
  const stderr = typeof io?.stderr === 'function' ? io.stderr : (line) => console.error(line);

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr('参数错误：' + String(error?.message || error));
    stderr(USAGE);
    return { ok: false, exitCode: 1, result: null };
  }

  if (parsed.help) {
    stdout(USAGE);
    return { ok: true, exitCode: 0, result: null };
  }

  const options = {
    sourceDir: parsed.sourceDir,
    outputDir: parsed.outputDir,
    files: parsed.files,
    backup: parsed.backup,
  };

  try {
    const result = parsed.inventory ? inventoryMemory(options) : migrateMemory(options);
    stdout(JSON.stringify(result, null, 2));
    return { ok: result.ok === true, exitCode: result.ok ? 0 : 1, result };
  } catch (error) {
    const failure = {
      ok: false,
      error: String(error?.message || error),
    };
    stderr(JSON.stringify(failure, null, 2));
    return { ok: false, exitCode: 1, result: failure };
  }
}

// 只有被当作脚本直接运行时才执行 CLI；被 import 时保持零副作用。
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath && invokedPath === modulePath) {
  const cli = runCli(process.argv.slice(2));
  process.exitCode = cli.exitCode;
}
