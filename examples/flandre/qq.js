#!/usr/bin/env node
// 芙兰 QQ MVP：OneBot 收消息，先合并窗口，再决定是否回复。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Brain } from '../../packages/companion/src/brain.js';
import { Memory } from '../../packages/companion/src/memory.js';
import { Role, PERSONA_CORE_ORDER } from '../../packages/companion/src/role.js';
import { TailWindowAdapter } from '../../packages/companion/src/memory/tail-window-adapter.js';
import { LexicalAdapter } from '../../packages/companion/src/memory/lexical-adapter.js';
import { Humanizer, summarizeDelivery, DELIVERY_STATUSES, normalizeDeliveryReceipt } from '../../packages/companion/src/humanize.js';
import { Waker } from '../../packages/companion/src/wake.js';
import { OneBot as OneBotTransport, ONEBOT_MESSAGE_QUERY_STATUSES, ONEBOT_ERROR_CODES, ONEBOT_ERROR_CATEGORIES } from '../../packages/companion/src/transport-onebot.js';
import { ConversationWindow } from '../../packages/companion/src/conversation-window.js';
import { AgentLoop } from '../../packages/companion/src/agent-loop.js';
import { bindDeferredContext, createWakeDecisionGate, hasDeferredReplyContext, hasModelConfig, loadSharedModelConfig, loadSharedStorageConfig, resolveMemoryIdentity, withDeferredSituation } from './runtime-config.js';
import { parseRelativeReminder, MAX_SCHEDULE_DELAY_MS, MAX_SCHEDULE_TEXT_LENGTH, SCHEDULE_INTENTS } from '../../packages/companion/src/actions.js';
import { decideFollowup, isFollowupRefusal } from '../../packages/companion/src/followup-policy.js';
import {
  DEFAULT_ALIGNMENT, ALIGNMENT_REASONS, anchorOf, createSendPacer, detectRepairIntent, planOutbound,
} from '../../packages/companion/src/reply-alignment.js';
import { TASK_ADMIN_TOOL_NAMES, TASK_ADMIN_TOOL_SCHEMAS, createReminderAdmin } from './task-admin-tools.js';
import { PresenceRuntime } from '../../packages/companion/src/presence-runtime.js';
import { PresenceInteractionPolicy } from '../../packages/companion/src/presence-interaction.js';
import { PresenceStateStore } from '../../packages/companion/src/presence/persistence.js';
import { createPresenceSession } from '../../packages/companion/src/presence/session.js';
import { createPresenceQQAdapter } from '../../packages/companion/src/presence/qq-adapter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const INSTANCE_LOCK_FILE = '.qq-instance.lock';
const SCHEDULE_TOOLS = [{
  type: 'function',
  function: {
    name: 'schedule_create',
    description: '安排一次稍后提醒或回访。用户明确要求提醒时必须调用本工具，不能只口头答应。提醒内容可能包含宠物名、昵称或人名；这些名字本身不是敏感意图，应按原意保留。缺少提醒时间或事项等必要信息时，先自然地向用户澄清，不要直接拒绝。使用 after_seconds（例如 30 表示 30 秒后）或 at（ISO 8601 时间）二选一。当前时间由会话上下文提供。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: '到期时交给对话模型的提醒内容', minLength: 1, maxLength: MAX_SCHEDULE_TEXT_LENGTH },
        title: { type: 'string', description: '任务标题或主题', minLength: 1, maxLength: 120 },
        after_seconds: { type: 'integer', minimum: 1, maximum: Math.floor(MAX_SCHEDULE_DELAY_MS / 1000) },
        at: { type: 'string', description: 'ISO 8601 到期时间（与 after_seconds 二选一）' },
        intent: { type: 'string', enum: SCHEDULE_INTENTS, description: '通常使用 reminder；回访才使用 follow-up 或 check-in' },
      },
      required: ['prompt', 'title'],
      oneOf: [
        { required: ['after_seconds'], not: { required: ['at'] } },
        { required: ['at'], not: { required: ['after_seconds'] } },
      ],
    },
  },
}];

// 交给模型的一组工具：创建在最前（既有调用方按 tools[0] 认 schedule_create），
// 之后是提醒管理（列表 / 取消），schema 与适配器共用一份。
// 导出是为了让"真实模型 smoke"用到的 schema 与生产请求逐字节一致。
export const AGENT_TOOLS = Object.freeze([...SCHEDULE_TOOLS, ...TASK_ADMIN_TOOL_SCHEMAS]);

/**
 * 提醒管理只在「真实私聊用户轮次」里可用：
 * - 提醒自己的轮次（scheduled / 主动回访）里模型不能翻台账、也不能取消自己；
 * - 群聊不接（第一阶段永久排除，避免把别人的提醒暴露给群里）；
 * - 没有可信会话身份时一律不可用。
 */
function taskAdminUnavailableReason({ scheduled, last }) {
  if (scheduled) return '提醒轮次里不能查看或取消提醒';
  if (last?.isGroup) return '群聊里不能查看或取消提醒';
  if (last?.userId === undefined || last?.userId === null || !String(last.userId).trim()) return '无法确认当前会话身份';
  return '';
}

// ── 模型故障提示：分类 + 闸门 ────────────────────────────────────
// 2026-10-30 23:56–23:57 的真实事故：配置的模型服务返回 403（账户额度不足），
// 用户在十几秒里连发三条消息，Bot 每条都回一句「没能好好接住」，形成提示风暴。
// 修法有两层，都不涉及"绕过模型"：
//   1. 分类：区分「配额/凭证这种不会自愈的故障」与「普通瞬时抖动」，给出不同的提示文案；
//   2. 闸门：同一会话在冷却期内最多一条提示；被更新消息顶掉的轮次不再补发过期提示。
//      （journal 里的 error 记录一条都不会少，提示可以合并，事实不能吞。）

/** 普通瞬时故障的提示冷却。 */
export const MODEL_FAILURE_NOTICE_COOLDOWN_MS = 5 * 60 * 1000;
/** 配额/凭证类故障不会自愈，冷却更长，避免催用户反复重试。 */
export const MODEL_OUTAGE_NOTICE_COOLDOWN_MS = 30 * 60 * 1000;

/** 故障类别（稳定标识，写进 journal 便于事后统计）。 */
export const MODEL_OUTAGE_KINDS = Object.freeze({
  quota: 'quota-exhausted',
  auth: 'auth-rejected',
  transient: 'transient',
  // 本地上下文预算拒绝：不是供应商故障，重试也不会自愈。
  budget: 'context-budget',
});

/** 只有命中模型服务自己的"额度/欠费"措辞才算配额故障；不把正文外泄。 */
const QUOTA_MARKERS = /not enough quota|insufficient_quota|insufficient quota|quota|余额不足|额度不足|欠费|pre-consume/i;

/**
 * 把一次模型失败归类成可知的故障类别（只看错误类别、状态码和一段窄匹配的措辞）。
 * 绝不把服务端原文、token、id 带进用户可见文案。
 *
 * @param {unknown} error Brain 抛出的错误（kind/status/message）
 * @returns {{kind:string, notice:string, retryAdvice:boolean}}
 */
export function classifyModelOutage(error) {
  const status = Number(error?.status);
  const message = typeof error?.message === 'string' ? error.message : '';
  // 本地预算拒绝优先：它发生在发请求之前，和供应商额度/凭证无关，
  // 也不能给「稍后再试」的暗示——配置不改，重试只会得到同一个结果。
  if (isContextBudgetError(error)) {
    return {
      kind: MODEL_OUTAGE_KINDS.budget,
      notice: '这条内容加上工具结果，超过了本地给模型请求预留的上下文预算，我没法把它完整装进一次请求——不是模型服务故障，也不是你那边的问题。已经执行过的操作（比如已经记下的提醒）不会因为这次拒绝而消失。需要调整本地的 maxInputChars 或缩短这一轮的内容；改好之前重试也大概率一样，不用反复试。',
      retryAdvice: false,
    };
  }
  if (status === 403 && QUOTA_MARKERS.test(message)) {
    return {
      kind: MODEL_OUTAGE_KINDS.quota,
      notice: '我这边模型账号的额度用完了，暂时没法正常接话——不是你那边的问题。额度恢复后我就会自己回到正常回复，你不用反复重试。',
      retryAdvice: false,
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: MODEL_OUTAGE_KINDS.auth,
      notice: '我这边接模型的凭证出了问题，暂时没法正常接话。等我这边处理好就会恢复，你不用反复重试。',
      retryAdvice: false,
    };
  }
  return {
    kind: MODEL_OUTAGE_KINDS.transient,
    notice: '唔，我这边刚才没能好好接住你的话，等一会儿再跟我说一次好吗？',
    retryAdvice: true,
  };
}

/**
 * 故障提示闸门：同一会话在冷却期内最多一条提示。
 *
 * - `superseded` 的轮次（模型生成期间用户又发了新消息）一律不发提示：
 *   那条提示已经过期，只会让用户更困惑；
 * - 配额/凭证类故障用更长的冷却，且不催用户重试（重试不会自愈）；
 * - 状态只放内存，进程重启即清空——它只影响"提示频率"，不影响任何事实记录。
 *
 * @param {object} [opts]
 * @param {number} [opts.cooldownMs]       瞬时故障冷却
 * @param {number} [opts.outageCooldownMs] 配额/凭证故障冷却
 * @param {()=>number} [opts.now]          时钟（测试可注入）
 */
export function createFailureNoticeGate({
  cooldownMs = MODEL_FAILURE_NOTICE_COOLDOWN_MS,
  outageCooldownMs = MODEL_OUTAGE_NOTICE_COOLDOWN_MS,
  now = () => Date.now(),
} = {}) {
  const transientCooldown = Math.max(0, Number(cooldownMs) || 0);
  const outageCooldown = Math.max(0, Number(outageCooldownMs) || 0);
  const lastAt = new Map();
  return {
    cooldownMs: transientCooldown,
    outageCooldownMs: outageCooldown,
    /**
     * @param {string} key 会话键
     * @param {{superseded?:boolean, aborted?:boolean, outageKind?:string}} [context]
     * @returns {{post:boolean, reason:string, elapsedMs?:number}}
     */
    check(key, { superseded = false, aborted = false, outageKind = MODEL_OUTAGE_KINDS.transient } = {}) {
      // 被中断的轮次根本不是"模型失败"：用户/宿主已经不要这条回复了，不能再补一条提示。
      if (aborted) return { post: false, reason: 'aborted-turn' };
      if (superseded) return { post: false, reason: 'superseded-turn' };
      const id = String(key ?? '');
      if (!id) return { post: true, reason: 'no-conversation' };
      const at = Number(now());
      const previous = lastAt.get(id);
      const limit = outageKind === MODEL_OUTAGE_KINDS.transient ? transientCooldown : outageCooldown;
      if (previous !== undefined && Number.isFinite(previous) && at - previous < limit) {
        return { post: false, reason: `cooldown:${outageKind}`, elapsedMs: at - previous };
      }
      lastAt.set(id, at);
      return { post: true, reason: 'first-failure' };
    },
    /** 清掉某个会话的冷却（例如确认恢复后）。 */
    reset(key) { lastAt.delete(String(key ?? '')); },
  };
}

/** 每个 loop（= 每个会话）一份默认闸门：不需要宿主显式接线也不会产生提示风暴。 */
const NOTICE_GATE_BY_LOOP = new WeakMap();

function resolveFailureNoticeGate(ctx, loop) {
  const injected = ctx?.failureNotices;
  if (injected && typeof injected.check === 'function') return injected;
  const target = loop && (typeof loop === 'object' || typeof loop === 'function') ? loop : null;
  if (!target) return null;
  let gate = NOTICE_GATE_BY_LOOP.get(target);
  if (!gate) {
    gate = createFailureNoticeGate();
    NOTICE_GATE_BY_LOOP.set(target, gate);
  }
  return gate;
}

function processIsAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readInstanceLock(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** 同一 dataDir 只允许一个 QQ 入口消费 OneBot 事件。 */
export function acquireInstanceLock(dataDir) {
  const file = path.join(dataDir, INSTANCE_LOCK_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, startedAt: Date.now() });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const temp = path.join(dataDir, `${INSTANCE_LOCK_FILE}.${process.pid}.${randomUUID()}.tmp`);
    let tempCreated = false;
    try {
      // Write the complete payload before publishing the lock path. A hard link
      // is atomic and refuses to replace another process's existing lock.
      const fd = fs.openSync(temp, 'wx');
      tempCreated = true;
      try {
        fs.writeSync(fd, payload, 0, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.linkSync(temp, file);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const current = readInstanceLock(file);
        if (current && processIsAlive(current.pid)) {
          throw new Error(`芙兰 QQ 入口已有实例运行（PID ${current.pid}）`);
        }
        try { fs.unlinkSync(file); } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') throw unlinkError;
        }
        continue;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const current = readInstanceLock(file);
        if (current?.token !== token) return;
        try { fs.unlinkSync(file); } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      };
      return { file, token, release };
    } finally {
      if (tempCreated) {
        try { fs.unlinkSync(temp); } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') throw unlinkError;
        }
      }
    }
  }
  throw new Error('无法取得芙兰 QQ 入口实例锁，请稍后重试');
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return {}; }
};

const MAX_PERSONA_EXTRA_BYTES = 32 * 1024;

/** 读取可选人格补充提示；配置了但不可用时明确失败，避免误以为 A/B 已启用。 */
export function readPersonaExtra(file) {
  if (!file) return '';
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    throw new Error(`读取 personaExtraPath 失败（${file}）：${error.message}`, { cause: error });
  }
  if (!stat.isFile()) throw new Error(`personaExtraPath 必须指向普通文件：${file}`);
  if (stat.size > MAX_PERSONA_EXTRA_BYTES) {
    throw new Error(`personaExtraPath 超过 32 KiB 安全上限：${file}`);
  }
  let extra;
  try {
    extra = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch (error) {
    throw new Error(`读取 personaExtraPath 失败（${file}）：${error.message}`, { cause: error });
  }
  if (!extra) throw new Error(`personaExtraPath 文件为空：${file}`);
  return extra;
}

/** 人格内核段落的选择上限：与 Role 的段落目录等长，超出的选择一律拒绝而不是静默丢弃。 */
export const MAX_PERSONA_CORE_SECTIONS = PERSONA_CORE_ORDER.length;

/**
 * 读取可选的人格内核段落配置（`personaCoreSections`）。
 *
 * - 只接受已知段落 id（identity / invariants / relationship / rhythm），不做模糊匹配；
 * - 返回顺序固定为 `PERSONA_CORE_ORDER`，与配置里书写顺序无关，重复项折叠成一项；
 * - 选择数量受 `MAX_PERSONA_CORE_SECTIONS` 约束，输入有界；
 * - 缺省、空数组、null、false、空字符串都表示关闭，默认路径与改造前逐字节一致；
 * - 非法值直接抛错（在服务启动前），不静默降级成"看起来正常"的空提示。
 *
 * @param {unknown} value 配置里的原始值
 * @returns {string[]} 已排序的段落 id 数组；关闭时返回空数组
 */
export function readPersonaCoreSections(value) {
  if (value === undefined || value === null || value === false || value === '') return [];
  if (!Array.isArray(value)) {
    throw new Error('配置 personaCoreSections 必须是段落 id 数组（可选 ' + PERSONA_CORE_ORDER.join(' / ') + '）；留空数组表示关闭。');
  }
  if (value.length > MAX_PERSONA_CORE_SECTIONS) {
    throw new Error(`配置 personaCoreSections 最多 ${MAX_PERSONA_CORE_SECTIONS} 项，当前 ${value.length} 项。`);
  }
  const picked = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new Error('配置 personaCoreSections 的元素必须是字符串段落 id（可选 ' + PERSONA_CORE_ORDER.join(' / ') + '）。');
    }
    const id = entry.trim();
    if (!PERSONA_CORE_ORDER.includes(id)) {
      throw new Error('配置 personaCoreSections 含未知段落「' + id + '」，可选 ' + PERSONA_CORE_ORDER.join(' / ') + '。');
    }
    picked.add(id);
  }
  return PERSONA_CORE_ORDER.filter((id) => picked.has(id));
}

/**
 * 默认（也是历史唯一的）记忆检索适配器：原样带上最近记忆，不做词面/语义检索。
 * 默认值与关闭时的归一化结果都用它，因此改造前的配置与 prompt 逐字节不变。
 */
export const MEMORY_RETRIEVAL_ADAPTER = 'tail-window';

/** 可选词面检索适配器：同一份 Memory 上的确定性词面匹配（不是语义检索）。 */
export const LEXICAL_RETRIEVAL_ADAPTER = 'lexical';

/** 可选的 `memoryRetrieval.adapter` 取值域：公开配置只可能出现这三个字符串（含 off）。 */
export const MEMORY_RETRIEVAL_ADAPTERS = Object.freeze([MEMORY_RETRIEVAL_ADAPTER, LEXICAL_RETRIEVAL_ADAPTER]);

/**
 * 读取可选的记忆检索配置（`memoryRetrieval`，默认关闭）。
 *
 * 形状：`{ "enabled": false, "adapter": "tail-window" }`，也接受布尔简写。
 * - `enabled` 缺省为 false：关闭时不构造适配器、不产生任何检索调用、prompt 不变；
 * - `adapter` 缺省即 `tail-window`；显式写 `lexical` 才会换成词面检索适配器，
 *   两种选择都只影响"开启且构造适配器"这一条路径；
 * - 未知字段直接报错，避免 `enable` / `enableRetrieval` 这类拼写错误被当成"已开启"；
 * - 非法值在服务启动前抛错，不静默降级成"看起来开着"。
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
 * 按配置构造记忆检索适配器。关闭时返回 null —— 调用方据此完全跳过注入，
 * 保持"没开就不构造、不调用、prompt 不变"的默认行为。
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

// ── QQ 在场主动消息（presenceQQ）：默认关闭 ──────────────────────────
// 位置：docs/flandre-execution-plan.md §4.3 / §4.7（S1 接线）；docs/flandre-decisions.md
// C-P2/C-P3/C-P4；docs/flandre-presence.md。
//
// 这一层只做「配置读取 + owner 绑定 + 宿主接线」，策略/冷却/持久化全部复用 T3 的
// presence 深模块。默认 `enabled=false`：不构造 runtime/session/adapter、不建状态文件、
// 不装节拍、不发任何主动消息。B 门槛与真实 QQ 验收通过前，不允许把它改成 true。
//
// 配置是 fail-closed 的：形状不对、未知字段、owner 绑定不上都在启动前明确失败，
// 绝不静默降级成「看起来开着」。可选 `ownerId` 只在 ownerIds 多于一个时必须显式指定。

/** `presenceQQ` 的默认值（与执行计划 §4.3 / §4.7 一致）。 */
export const PRESENCE_QQ_DEFAULTS = Object.freeze({
  enabled: false,
  minGapMs: 15 * 60 * 1000,
  quietHours: Object.freeze([23, 7]),
  maxPerDay: 2,
});

/** 允许出现在 `presenceQQ` 里的字段；未知字段一律报错。 */
export const PRESENCE_QQ_CONFIG_KEYS = Object.freeze([
  'enabled', 'minGapMs', 'quietHours', 'maxPerDay', 'ownerId',
]);

/** QQ presence 状态文件（与 Web 的 presence-web-state.json 分开，绝不共用）。 */
export const PRESENCE_QQ_STATE_FILE = 'presence-qq-state.json';

/** 宿主节拍间隔：只驱动「结算在场状态 + 尝试投递」，不产生额外主动消息。 */
export const PRESENCE_QQ_TICK_MS = 60 * 1000;

const PRESENCE_QQ_MAX_GAP_MS = 7 * 24 * 60 * 60 * 1000;
const PRESENCE_QQ_MAX_PER_DAY = 1000;

function readPresenceQQQuietHours(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    if (value.length !== 2) throw new Error('配置 presenceQQ.quietHours 必须是 [开始小时, 结束小时] 或 null。');
    const [start, end] = value.map((entry) => Number(entry));
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > 24 || end < 0 || end > 24) {
      throw new Error('配置 presenceQQ.quietHours 的小时必须是 0–24 的数字。');
    }
    return [start, end];
  }
  if (typeof value === 'object') {
    const start = Number(value.start);
    const end = Number(value.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > 24 || end < 0 || end > 24) {
      throw new Error('配置 presenceQQ.quietHours 的 start/end 必须是 0–24 的数字。');
    }
    return { start, end };
  }
  throw new Error('配置 presenceQQ.quietHours 必须是 [开始小时, 结束小时]、{start,end} 或 null。');
}

/**
 * 读取并校验 `presenceQQ` 配置。
 *
 * - 缺省 / null → 默认关闭（`enabled:false`），行为与改造前完全一致；
 * - `enabled` 必须是布尔值；`minGapMs` 必须是非负有限数字（上限 7 天）；
 * - `maxPerDay` 必须是 0–1000 的整数；`quietHours` 见上；
 * - `ownerId` 可选：字符串/数字 QQ 号，用于在 ownerIds 多于一个时绑定唯一会话；
 * - 未知字段直接报错，避免 `enable` / `maxPerday` 这类拼写错误被当成「已开启」。
 *
 * @param {unknown} value 配置里的原始值
 * @returns {{enabled:boolean, minGapMs:number, quietHours:null|[number,number]|{start:number,end:number},
 *   maxPerDay:number, ownerId:string}}
 */
export function readPresenceQQConfig(value) {
  const defaults = {
    enabled: PRESENCE_QQ_DEFAULTS.enabled,
    minGapMs: PRESENCE_QQ_DEFAULTS.minGapMs,
    quietHours: [PRESENCE_QQ_DEFAULTS.quietHours[0], PRESENCE_QQ_DEFAULTS.quietHours[1]],
    maxPerDay: PRESENCE_QQ_DEFAULTS.maxPerDay,
    ownerId: '',
  };
  if (value === undefined || value === null) return defaults;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('配置 presenceQQ 必须是对象，例如 { "enabled": false, "minGapMs": 900000, "quietHours": [23, 7], "maxPerDay": 2 }。');
  }
  const unknown = Object.keys(value).filter((key) => !PRESENCE_QQ_CONFIG_KEYS.includes(key));
  if (unknown.length) {
    throw new Error('配置 presenceQQ 含未知字段：' + unknown.join(' / ') + '（只支持 ' + PRESENCE_QQ_CONFIG_KEYS.join(' / ') + '）。');
  }
  const enabled = value.enabled === undefined ? defaults.enabled : value.enabled;
  if (typeof enabled !== 'boolean') throw new Error('配置 presenceQQ.enabled 必须是布尔值；不写即关闭。');

  const minGapMs = value.minGapMs === undefined ? defaults.minGapMs : Number(value.minGapMs);
  if (typeof value.minGapMs !== 'undefined' && typeof value.minGapMs !== 'number') {
    throw new Error('配置 presenceQQ.minGapMs 必须是毫秒数字（不写默认 900000）。');
  }
  if (!Number.isFinite(minGapMs) || minGapMs < 0 || minGapMs > PRESENCE_QQ_MAX_GAP_MS) {
    throw new Error('配置 presenceQQ.minGapMs 必须是 0–604800000 之间的毫秒数字。');
  }

  const maxPerDay = value.maxPerDay === undefined ? defaults.maxPerDay : Number(value.maxPerDay);
  if (typeof value.maxPerDay !== 'undefined' && !Number.isInteger(value.maxPerDay)) {
    throw new Error('配置 presenceQQ.maxPerDay 必须是整数（不写默认 2）。');
  }
  if (!Number.isInteger(maxPerDay) || maxPerDay < 0 || maxPerDay > PRESENCE_QQ_MAX_PER_DAY) {
    throw new Error('配置 presenceQQ.maxPerDay 必须是 0–1000 的整数。');
  }

  const quietHours = value.quietHours === undefined ? defaults.quietHours : readPresenceQQQuietHours(value.quietHours);

  let ownerId = '';
  if (value.ownerId !== undefined && value.ownerId !== null) {
    if (typeof value.ownerId !== 'string' && typeof value.ownerId !== 'number') {
      throw new Error('配置 presenceQQ.ownerId 必须是 QQ 号字符串或数字。');
    }
    ownerId = String(value.ownerId).trim();
    if (!ownerId) throw new Error('配置 presenceQQ.ownerId 不能是空白；不写表示自动绑定唯一 owner。');
  }

  return { enabled, minGapMs, quietHours, maxPerDay, ownerId };
}

/**
 * 解析 presence 绑定的 owner 私聊会话。
 *
 * - 显式 `ownerId`：必须在 ownerIds 白名单里，否则抛错（不猜测、不越权）；
 * - 未显式指定：ownerIds 恰好一个时自动绑定；
 * - ownerIds 为空或多个：返回 `ownerId:''` 与原因，调用方据此**不启动** presence
 *   （fail-closed，而不是随便挑一个 owner 发消息）。
 *
 * @param {{ownerIds?:unknown, presenceQQ?:object}} [input]
 * @returns {{ownerId:string, key:string, reason:string}}
 */
export function resolvePresenceOwner({ ownerIds, presenceQQ } = {}) {
  const allowlist = resolvePrivateAllowlist(ownerIds);
  const requested = typeof presenceQQ?.ownerId === 'string' ? presenceQQ.ownerId.trim() : '';
  if (requested) {
    if (!allowlist.includes(requested)) {
      throw new Error('配置 presenceQQ.ownerId 不在 ownerIds 私聊白名单里；presence 不会为白名单外的人启动。');
    }
    return { ownerId: requested, key: `private:${requested}`, reason: '' };
  }
  if (allowlist.length === 1) return { ownerId: allowlist[0], key: `private:${allowlist[0]}`, reason: '' };
  return { ownerId: '', key: '', reason: allowlist.length ? 'multiple-owners' : 'no-owner' };
}

/** 支持的记忆布局版本：1 = 旧版 people.json / turns.jsonl（默认），2 = `<dataDir>/memory/`。 */
export const MEMORY_LAYOUT_VERSIONS = Object.freeze([1, 2]);

/** 只把「值」描述成安全的短标记，用于配置报错；不展开对象、不打印长文本。 */
function describeConfigValue(value) {
  if (typeof value === 'string') return JSON.stringify(value.slice(0, 40));
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * 读取并校验 `memoryLayoutVersion`（省略即 1，行为与改造前一致）。
 *
 * 只接受**数字** 1 / 2：字符串 "2" 会被拒绝，避免"看起来开了 v2、实际仍按 v1 跑"。
 * 非法值在服务启动前抛错，不静默回退。
 *
 * @param {unknown} value 配置里的原始值
 * @returns {1|2}
 */
export function readMemoryLayoutVersion(value) {
  if (value === undefined || value === null) return 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || !MEMORY_LAYOUT_VERSIONS.includes(value)) {
    throw new Error(
      '配置 memoryLayoutVersion 只接受数字 1 或 2（1 = 旧版 people.json / turns.jsonl；'
      + '2 = data/memory/ 分层存储，需先完成 v1→v2 迁移）；收到：' + describeConfigValue(value) + '。',
    );
  }
  return value;
}

/**
 * 按配置构造 QQ 入口真正使用的 Memory 实例。
 *
 * - 默认（1）与改造前完全一致：`new Memory({ dir })`。
 * - 显式 2 时传 `layoutVersion: 2`，并要求 `<dataDir>/memory/` 已由迁移工具生成；
 *   这里**绝不**创建空 v2 存储。存储缺失/损坏/版本不符时立刻抛错，
 *   只带机器可读的 state / degraded.reason，不含路径与记忆正文。
 *
 * @param {object} opts
 * @param {string} opts.dataDir              数据目录（绝对路径）
 * @param {unknown} [opts.memoryLayoutVersion] 已归一化或原始配置值
 * @returns {Memory}
 */
export function createQQMemory({ dataDir, memoryLayoutVersion } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('createQQMemory 需要非空的 dataDir。');
  }
  const layoutVersion = readMemoryLayoutVersion(memoryLayoutVersion);
  const memory = new Memory({ dir: dataDir, layoutVersion });
  if (layoutVersion !== 2) return memory;
  const status = memory.status();
  if (!status || status.ok !== true) {
    const state = typeof status?.state === 'string' ? status.state : 'unavailable';
    const reason = typeof status?.degraded?.reason === 'string' ? status.degraded.reason : 'store-unavailable';
    throw new Error(
      '记忆 v2 存储不可用（state=' + state + ', reason=' + reason + '）：'
      + '请先完成 v1→v2 迁移，或把 memoryLayoutVersion 设回 1。不会用空记忆继续启动。',
    );
  }
  return memory;
}

export function loadConfig({ root = ROOT, env = process.env } = {}) {
  const local = readJson(path.join(root, 'qq.config.local.json'));
  const example = readJson(path.join(root, 'qq.config.example.json'));
  const windowConfig = { ...example, ...local };
  const cfg = { ...windowConfig, ...loadSharedStorageConfig({ root, fallback: windowConfig }) };
  const personaExtraPath = cfg.personaExtraPath ?? '';
  if (typeof personaExtraPath !== 'string') {
    throw new Error('配置 personaExtraPath 必须是字符串；留空表示关闭。');
  }
  // 人格内核选择在读取配置时就校验：非法值在拿到 API key / 抢实例锁之前就失败。
  const personaCoreSections = readPersonaCoreSections(cfg.personaCoreSections);
  // 记忆检索开关同样在启动前校验：默认关闭，非法形状不会悄悄变成"开着"。
  const memoryRetrieval = readMemoryRetrievalConfig(cfg.memoryRetrieval);
  // 记忆布局版本：省略即 1（旧版布局），2 需要已完成的 v1→v2 迁移。
  const memoryLayoutVersion = readMemoryLayoutVersion(cfg.memoryLayoutVersion);
  // QQ 在场主动消息：默认关闭；形状不对在启动前失败（fail-closed）。
  const presenceQQ = readPresenceQQConfig(cfg.presenceQQ);
  // 私聊白名单默认等于 ownerIds：启动前归一一次，之后运行时只用这一份。
  const ownerIds = readOwnerIds(cfg.ownerIds);
  return {
    ...cfg,
    ownerIds,
    personaCoreSections,
    memoryRetrieval,
    memoryLayoutVersion,
    presenceQQ,
    ...loadSharedModelConfig({ root, env, fallback: cfg }),
    maxInputChars: Number(env.LLM_MAX_INPUT_CHARS || cfg.maxInputChars) || 24000,
    personaExtraPath: personaExtraPath.trim() ? path.resolve(root, personaExtraPath.trim()) : '',
    onebot: { ...(example.onebot || {}), ...(cfg.onebot || {}) },
    wake: {
      ...(example.wake || {}),
      ...(cfg.wake || {}),
      followup: { ...(example.wake?.followup || {}), ...(cfg.wake?.followup || {}) },
    },
    humanize: { ...(example.humanize || {}), ...(cfg.humanize || {}) },
  };
}

/**
 * 群聊唤醒配置。
 *
 * 第一阶段入口已经永久排除群聊（见下方的范围边界），所以 onMessage 不再用它为
 * 群会话建配置；保留这个纯函数是为了让既有冒烟检查和测试仍能覆盖"群聊开关本来的
 * 语义"，而不是把它当作已接通的群聊能力。
 */
export function groupWakeConfig(cfg) {
  return {
    mode: 'diving',
    atMention: cfg.groupAtOnly,
    nameMention: !cfg.groupAtOnly,
    question: !cfg.groupAtOnly,
    probability: cfg.groupAtOnly ? 0 : cfg.probability,
  };
}

/** 身份问题是高频且边界明确的短答，避免被中转模型的工程助手语境带偏。 */
export function identityReplyFor(text) {
  const value = String(text || '').trim().replace(/[\s。！!？?，,、]+$/g, '');
  if (/^(你是谁|你是谁呀|你是谁啊|你现在是谁|你现在是谁呀|你现在是谁啊|你叫什么|你叫什么呀|你叫什么名字|你叫什么名字呀)$/.test(value)) {
    return '我是芙兰呀，芙兰朵露·斯卡雷特。';
  }
  if (/^(你是ai吗|你是ai吗呀|你是人工智能吗|你是人工智能吗呀|你是机器人吗|你是机器人吗呀)$/i.test(value.replace(/\s+/g, ''))) {
    return '是呀，我是芙兰的 AI 版本。';
  }
  return '';
}

function joinHistory(history, userText, assistantText) {
  history.push({ isSelf: false, text: userText });
  if (assistantText) history.push({ isSelf: true, text: assistantText });
  history.splice(0, Math.max(0, history.length - 20));
}

const STRONG_HISTORY_POLLUTION_MARKERS = [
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
];

const SINGLE_AUDIT_MARKERS = [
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
];

const HISTORY_AUDIT_MARKERS = [
  '自证',
  '一致性',
  '没法区分',
  '从内部说不清',
  '固定场景对比',
];

const USER_META_MARKERS = /工程助手|工程任务|工程问题|模型|Claude|Anthropic|API\s*key|接口配置|系统提示|提示词|配置改没改|型号|稳定性|一致性|自证|测试身份|身份题|改提示词|换模型|运维|门控|接口契约|上下文污染|中转站|API接口|官方API/i;

export function isPollutedUserMessage(value) {
  return USER_META_MARKERS.test(String(value || ''));
}

export function naturalGreetingFor(text) {
  const value = String(text || '').trim().replace(/[\s。！!？?，,、~～]+$/g, '');
  if (/^(你好|嗨|哈喽|hello|hi)(芙兰|呀)?$/i.test(value)) return '你好呀，我在呢。';
  if (/^芙兰(兰|呀)?$/i.test(value)) return '嗯，在呢。';
  return '';
}

export function affectionReplyFor(text) {
  const value = String(text || '').trim();
  if (/你(也)?喜欢我吗|你喜欢我吗/.test(value)) return '喜欢呀，我喜欢和你聊天。';
  if (/我喜欢你|我想你|想你了/.test(value)) return '诶，听到这个我很开心。我也喜欢和你聊天。';
  return '';
}

export function dailyStatusReplyFor(text) {
  const value = String(text || '').trim().replace(/[\s。！!？?，,、~～]+$/g, '');
  if (/^(你今天在做什么|你今天在干什么|你今天在干嘛|你现在在做什么|你现在在干什么|你现在在干嘛)$/.test(value)) {
    return '正好在跟你聊天呀。你今天过得怎么样？';
  }
  return '';
}

export function recoverPollutedReply(inputText, output) {
  const value = String(output || '').trim();
  if (/(今天|现在|在做什么)/.test(String(inputText || '')) && /(刚才|上一句|上一轮|喜欢|理解成)/.test(value)) {
    return '在等你说话呀。你呢，今天过得怎么样？';
  }
  if (!isPollutedAssistantReply(value)) return value;
  const greeting = naturalGreetingFor(inputText);
  if (greeting) return greeting;
  if (/[喜欢想念]/.test(String(inputText || ''))) return '诶，听到这个我很开心。';
  return '嗯，我在呢。你刚刚想说什么？';
}

/** 只隔离明显的旧工程/审计元叙事回复，避免污染送给模型的会话上下文。 */
export function isPollutedAssistantReply(value) {
  const text = String(value || '');
  if (STRONG_HISTORY_POLLUTION_MARKERS.some((marker) => text.includes(marker))) return true;
  if (SINGLE_AUDIT_MARKERS.some((marker) => text.includes(marker))) return true;
  const auditMarkerCount = HISTORY_AUDIT_MARKERS.filter((marker) => text.includes(marker)).length;
  return auditMarkerCount >= 2;
}

export function filterHistoryForBrain(history) {
  if (!Array.isArray(history)) return [];
  const keep = new Array(history.length).fill(true);
  for (let i = 0; i < history.length; i += 1) {
    const entry = history[i];
    if (!entry) continue;
    if (entry.isSelf !== true && isPollutedUserMessage(entry.text)) {
      keep[i] = false;
      if (history[i + 1]?.isSelf === true) keep[i + 1] = false;
    }
    if (entry.isSelf === true && isPollutedAssistantReply(entry.text)) {
      keep[i] = false;
      if ((String(entry.text || '').includes('我是芙兰呀，芙兰朵露·斯卡雷特。') || isPollutedAssistantReply(entry.text))
        && i > 0 && history[i - 1]?.isSelf !== true) {
        keep[i - 1] = false;
      }
    }
  }
  return history.filter((_entry, index) => keep[index]);
}

export function isPollutedMemoryTopic(value) {
  const topic = String(value || '');
  if (/工程|代码|配置|提示词|模型|Astra|门控|接口契约|运维|调试|测试|爆改|后端|API|助手|中转站|官方API/.test(topic)) return true;
  const separator = topic.lastIndexOf(' → ');
  return isPollutedAssistantReply(separator >= 0 ? topic.slice(separator + 3) : topic);
}

export function buildFollowupState(memory, loop, userId, key) {
  const rows = userId !== null && typeof memory.recentTurns === 'function'
    ? memory.recentTurns(1000, { userId, wherePrefix: key ?? 'private:' }).filter((row) => !key || row.where === key)
    : [];
  const now = Date.now();
  const recent = rows.filter((row) => Number.isFinite(row.t) && now - row.t < 30 * 24 * 60 * 60 * 1000);
  const events = recent.map((row) => ({ row, at: row.t })).filter(({ row }) => row.kind === 'followup-refusal'
    || row.kind === 'reminder' || row.kind === 'proactive-followup');
  const latestOptEvent = events.at(-1)?.row;
  const pendingFollowups = typeof loop?.scheduledTasks === 'function'
    ? loop.scheduledTasks().filter((task) => task.input?.proactive === true).map((task) => ({
      topic: task.input.topic,
      createdAt: task.input.createdAt,
    }))
    : [];
  return {
    sentFollowups: recent.filter((row) => row.kind === 'proactive-followup').map((row) => ({
      topic: row.topic,
      sentAt: row.t,
    })),
    pendingFollowups,
    lastUserMessageAt: recent.filter((row) => row.text && row.kind !== 'scheduled').at(-1)?.t,
    refused: latestOptEvent?.kind === 'followup-refusal',
  };
}

const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;

/**
 * 一轮对话的观察记录。
 *
 * 决策（说 / 沉默 / 跳过）、模型或程序生成的文字、平台真实的投递结果
 * 分成三种事件写下来，这样"模型说过"和"真的发出去了"永远不会混成一句。
 * 写盘失败只警告，不影响对话本身。
 *
 * @param {object} opts
 * @param {string} [opts.file]  追加写入的 JSONL 文件；空字符串表示只留在内存
 * @param {Function} [opts.sink] 每条事件的旁路回调（测试或上层观测用）
 * @param {Function} [opts.now]  时间源
 * @param {number} [opts.maxBytes] 文件超过这个大小就轮转成 .1
 */
export function createTurnJournal({ file = '', sink, now = () => new Date(), maxBytes = MAX_JOURNAL_BYTES } = {}) {
  const events = [];
  let seq = 0;
  let appends = 0;
  const append = (line, required) => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      appends += 1;
      if (appends % 50 === 1) {
        try {
          if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
      fs.appendFileSync(file, line + '\n', 'utf8');
    } catch (error) {
      console.warn(`[journal 写入失败] ${file}：${error?.message || error}`);
      if (required) throw error;
    }
  };
  return {
    events,
    record(event) {
      seq += 1;
      const entry = { seq, at: now().toISOString(), ...event };
      events.push(entry);
      append(JSON.stringify(entry), entry.type === 'deferred-context');
      if (typeof sink === 'function') {
        try { sink(entry); } catch { /* 观测失败不能影响这一轮 */ }
      }
      return entry;
    },
  };
}

// ── OneBot 连接状态 → journal ────────────────────────────────────────
// 传输层只把「连接生命周期」投影成有界事件（见 transport-onebot.js 的 onStatus），
// 这里再投影一次：只保留白名单字段，写进同一个 turn journal，绝不写 URL / token /
// 消息正文 / 堆栈。观察者失败一律吞掉，不能影响重连与消息处理。

/** OneBot 连接状态在 journal 里的稳定事件类型。 */
export const ONEBOT_STATUS_JOURNAL_TYPE = 'onebot-status';

/** 允许写进 journal 的字段（其余一律丢弃）。 */
export const ONEBOT_STATUS_FIELDS = Object.freeze([
  'type', 'state', 'reason', 'code', 'errorCode', 'attempt', 'connected', 'retryInMs', 'statusAt',
]);

const ONEBOT_STATUS_STATES = new Set(['connecting', 'connected', 'disconnected', 'error']);
const ONEBOT_STATUS_REASONS = new Set(['attempt-started', 'socket-open', 'socket-close', 'socket-error']);
const ONEBOT_STATUS_ERROR_CODE = /^[A-Z0-9_]{2,32}$/;
const ONEBOT_STATUS_MAX_ATTEMPT = 1_000_000;
const ONEBOT_STATUS_MAX_RETRY_MS = 3_600_000;
const ONEBOT_STATUS_MAX_TIME_CHARS = 40;
const ONEBOT_STATUS_CODE_MIN = -(2 ** 31);
const ONEBOT_STATUS_CODE_MAX = 2 ** 31 - 1;

function boundedStatusInt(value, max) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.trunc(value), 0), max);
}

function boundedStatusCode(value) {
  if (!Number.isFinite(value)) return null;
  return Math.min(Math.max(Math.trunc(value), ONEBOT_STATUS_CODE_MIN), ONEBOT_STATUS_CODE_MAX);
}

/**
 * 把传输层的 onStatus 事件投影成可安全落盘的记录。
 * - state / reason 只认封闭集合，其它值归一成 'unknown' / ''；
 * - code 只接受有限数字；errorCode 只接受安全字符集；
 * - attempt / retryInMs 取整并夹到有界范围；
 * - at 只在能解析成时间时保留成 statusAt（避免覆盖 journal 自己的 at）。
 * 任何异常输入都返回结构完整的记录，绝不抛错。
 *
 * @param {unknown} event 传输层 onStatus 事件
 * @returns {{type:string,state:string,reason:string,code:number|null,errorCode:string,
 *   attempt:number,connected:boolean,retryInMs:number,statusAt:string}}
 */
export function projectOneBotStatus(event) {
  const source = event && typeof event === 'object' && !Array.isArray(event) ? event : {};
  const rawAt = source.at;
  const statusAt = typeof rawAt === 'string' && rawAt.length <= ONEBOT_STATUS_MAX_TIME_CHARS
    && Number.isFinite(Date.parse(rawAt))
    ? new Date(rawAt).toISOString()
    : '';
  return {
    type: ONEBOT_STATUS_JOURNAL_TYPE,
    state: ONEBOT_STATUS_STATES.has(source.state) ? source.state : 'unknown',
    reason: ONEBOT_STATUS_REASONS.has(source.reason) ? source.reason : '',
    code: boundedStatusCode(source.code),
    errorCode: typeof source.errorCode === 'string' && ONEBOT_STATUS_ERROR_CODE.test(source.errorCode)
      ? source.errorCode
      : '',
    attempt: boundedStatusInt(source.attempt, ONEBOT_STATUS_MAX_ATTEMPT),
    connected: source.connected === true,
    retryInMs: boundedStatusInt(source.retryInMs, ONEBOT_STATUS_MAX_RETRY_MS),
    statusAt,
  };
}

/** 一条简洁的运行日志；没有信息量的转换（第一次 connecting）不刷屏。 */
function describeOneBotStatus(record) {
  const code = record.errorCode || (record.code === null ? '' : String(record.code));
  const suffix = code ? `（code=${code}）` : '';
  switch (record.state) {
    case 'connecting':
      return record.attempt > 1 ? `[onebot] 第 ${record.attempt} 次重连尝试` : '';
    case 'connected':
      return `[onebot] 连接就绪（第 ${record.attempt} 次尝试）`;
    case 'disconnected':
      return `[onebot] 连接断开${suffix}，${record.retryInMs}ms 后重连`;
    case 'error':
      return `[onebot] 连接错误${suffix}`;
    default:
      return '';
  }
}

/**
 * 构造 OneBot 的 onStatus 观察者：先投影，再写 journal，再打一条运行日志。
 * journal / 日志任何一边抛错都被吞掉——观察者不能影响重连与消息处理。
 *
 * @param {object} [opts]
 * @param {{record:Function}} [opts.journal] turn journal
 * @param {(line:string)=>void} [opts.log] 运行日志出口（默认 console.log）
 * @returns {(event:object)=>object|null} 已写入的记录（事件被忽略时返回 null）
 */
export function createOneBotStatusHandler({ journal, log = console.log } = {}) {
  const emitLog = typeof log === 'function' ? log : null;
  return (event) => {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
    try {
      const record = projectOneBotStatus(event);
      try { journal?.record?.(record); } catch { /* journal 写失败不能影响连接 */ }
      if (emitLog) {
        const line = describeOneBotStatus(record);
        if (line) {
          try { emitLog(line); } catch { /* 日志失败同样吞掉 */ }
        }
      }
      return record;
    } catch {
      return null;
    }
  };
}

/**
 * 组装 OneBot 构造参数：保留 cfg.onebot 的既有选项，再装上消息入口与状态观察者。
 * 配置里即使出现 onStatus（JSON 只能是字符串）也会被这里的函数覆盖，
 * 因此不会把非函数传给传输层。
 *
 * @param {object} [cfg] 归一化后的 QQ 配置
 * @param {{journal?:object, onMessage?:Function, log?:Function}} [opts]
 * @returns {object} 可直接交给 new OneBot(...) 的参数
 */
export function createOneBotOptions(cfg = {}, { journal, onMessage, log } = {}) {
  const onebot = cfg && typeof cfg.onebot === 'object' && cfg.onebot !== null ? cfg.onebot : {};
  return {
    ...onebot,
    ...(typeof onMessage === 'function' ? { onMessage } : {}),
    onStatus: createOneBotStatusHandler({ journal, log }),
  };
}

/**
 * 把 loop 交来的一批输入摊平成离散消息。
 * 兼容裸消息、以及 { items } / { inputs } / { batch } / { messages } 批次信封，
 * 也兼容收件箱的 { events } 批次（里层是 { payload } 事件），
 * 方便接 Inbox 之类的批次接口而不改这里。
 */
export function flattenBatchEntries(entries) {
  const out = [];
  const queue = Array.isArray(entries) ? [...entries] : [entries];
  while (queue.length) {
    const entry = queue.shift();
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.events) && entry.events.length) {
      queue.unshift(...entry.events.map((event) => (
        event && typeof event === 'object' && event.payload !== undefined ? event.payload : event
      )));
      continue;
    }
    const nested = [entry.items, entry.inputs, entry.batch, entry.messages].find((value) => Array.isArray(value));
    if (nested) {
      queue.unshift(...nested);
      continue;
    }
    out.push(entry);
  }
  return out;
}

/** 把窗口冻结出的逐消息身份带回消息快照，供后续拆批、重排和 journal 使用。 */
export function attachWindowEventIdentity(items, batch) {
  const events = Array.isArray(batch?.events) ? batch.events : [];
  return Object.freeze(items.map((item, index) => {
    const event = events[index] || {};
    return Object.freeze({
      ...item,
      eventId: event.eventId || item.eventId,
      receiveSequence: event.sequence ?? item.receiveSequence,
      receivedAt: event.receivedAt || item.receivedAt,
    });
  }));
}

/**
 * 发送前的分段：沿用 Humanizer 自己的切句规则（同一批句子边界），
 * 但**不在这里封顶**——"一个用户批次最多 1–2 条"由 planOutbound 统一裁定并留记录。
 *
 * @param {{split?:Function}} human Humanizer（或兼容实现）
 * @param {unknown} text 生成出来的回复
 * @returns {string[]} 按句子边界切开的若干段（可能是空数组）
 */
export function planReplyParts(human, text) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  if (typeof human?.split === 'function') {
    try {
      const parts = human.split(raw);
      if (Array.isArray(parts)) {
        const kept = parts.map((part) => String(part ?? '').trim()).filter(Boolean);
        if (kept.length) return kept;
      }
    } catch { /* 切分失败就整句发，不猜 */ }
  }
  return [raw];
}


// ── 第一阶段范围边界：只接 owner 私聊 ────────────────────────────────
// 群聊是永久排除项（token 盗用、人格被攻击、被收集数据的风险不适用延期条款），
// 非 owner 私聊同样不进入处理链。两类事件都在最早的安全点被挡住：不建唤醒配置、
// 不进会话窗口、不调 Brain、不写人物记忆、不建任务、不调用发送接口，只留一条
// 不含原文的结构化记录（`ignored-out-of-scope`）。

/** 越界事件的原因取值；写进 journal 后属于稳定契约，不要随手改名。 */
export const SCOPE_IGNORE_REASONS = Object.freeze({
  group: 'group',
  nonOwnerPrivate: 'non-owner-private',
});

/** 越界事件的 journal 类型。 */
export const SCOPE_IGNORE_EVENT_TYPE = 'ignored-out-of-scope';

/**
 * 把配置里的 `ownerIds` 归一成私聊白名单（运行时用，**永不抛错**）。
 *
 * - 非数组、缺省、空数组 → 空白名单：第一阶段谁都不接。这是安全侧默认，
 *   比"没配就全放行"更适合一个只和 owner 说话的入口；
 * - 只接受字符串/数字 QQ 号，去首尾空白、去重、保留配置顺序；
 * - `null` / 空白 / 对象 / 布尔等项直接跳过，不猜测意图，也不抛错打断消息流。
 *
 * @param {unknown} ownerIds 配置里的原始值
 * @returns {string[]} 归一后的 owner id 列表
 */
export function resolvePrivateAllowlist(ownerIds) {
  if (!Array.isArray(ownerIds)) return [];
  const seen = new Set();
  const allowlist = [];
  for (const entry of ownerIds) {
    let id = '';
    if (typeof entry === 'string') id = entry.trim();
    else if (typeof entry === 'number' && Number.isFinite(entry)) id = String(entry).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    allowlist.push(id);
  }
  return allowlist;
}

/**
 * 读取配置里的 `ownerIds`（启动前校验，非法形状直接失败而不是静默降级）。
 *
 * 缺省、`null`、空数组都是合法的：表示第一阶段不接任何私聊，
 * `main()` 会为此打印一条明确警告，不会"看起来正常但谁都收不到回复"。
 *
 * @param {unknown} value 配置里的原始值
 * @returns {string[]} 归一后的 owner id 列表
 */
export function readOwnerIds(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error('配置 ownerIds 必须是 QQ 号字符串数组，例如 ["10001"]；留空表示第一阶段不接任何私聊。');
  }
  const seen = new Set();
  const allowlist = [];
  for (const entry of value) {
    if (typeof entry !== 'string' && typeof entry !== 'number') {
      throw new Error('配置 ownerIds 的元素必须是字符串或数字 QQ 号。');
    }
    const id = String(entry).trim();
    if (!id) throw new Error('配置 ownerIds 含空白项，无法确定私聊白名单。');
    if (seen.has(id)) continue;
    seen.add(id);
    allowlist.push(id);
  }
  return allowlist;
}

/**
 * 越界事件的稳定身份：适配层给了 `eventId` 就用它（同一条平台消息重复投递
 * 得到同一个身份），没给就按会话 key + 平台消息 id/接收时间派生一个定值哈希。
 * 身份只用于去重和追溯，**不**参与是否放行的判断。
 *
 * @param {object} msg 入口消息
 * @param {string} [key] 已归一化的会话 key
 * @returns {string} 非空事件身份
 */
export function scopeEventId(msg, key = '') {
  const provided = typeof msg?.eventId === 'string' ? msg.eventId.trim() : '';
  if (provided) return provided;
  const salt = [
    String(key || msg?.key || ''),
    String(msg?.messageId ?? ''),
    String(msg?.receivedAt ?? msg?.time ?? ''),
  ];
  return `scope:${createHash('sha256').update(JSON.stringify(salt)).digest('hex').slice(0, 32)}`;
}

/**
 * 判断一条入口消息是否属于第一阶段范围：只放行 owner 私聊。
 *
 * 判定只看 `isGroup` 和发送者 id，**不看** eventId、正文或唤醒配置，所以重复投递、
 * 伪造身份或缺失 eventId 都无法绕过闸门。没有 `userId` 时退回 `private:` key 里带的
 * 私聊 id，让"字段缺失"也有确定结果，而不是靠猜。
 *
 * @param {object} msg 入口消息（OneBot 适配层形状，或批次里的消息快照）
 * @param {unknown} ownerIds 配置里的 ownerIds（内部会归一）
 * @returns {{inScope:boolean, reason:string, scope:'private'|'group', key:string, userId:string, eventId:string}}
 */
export function resolveMessageScope(msg, ownerIds) {
  const allowlist = resolvePrivateAllowlist(ownerIds);
  const source = msg && typeof msg === 'object' ? msg : {};
  const key = typeof source.key === 'string' ? source.key.trim() : '';
  const userId = source.userId === undefined || source.userId === null ? '' : String(source.userId).trim();
  const eventId = scopeEventId(source, key);
  if (source.isGroup === true || key.startsWith('group:')) {
    return {
      inScope: false, reason: SCOPE_IGNORE_REASONS.group, scope: 'group', key, userId, eventId,
    };
  }
  const privateId = userId || (key.startsWith('private:') ? key.slice('private:'.length).trim() : '');
  const inScope = Boolean(privateId) && allowlist.includes(privateId);
  return {
    inScope,
    reason: inScope ? '' : SCOPE_IGNORE_REASONS.nonOwnerPrivate,
    scope: 'private',
    key,
    userId: userId || privateId,
    eventId,
  };
}

/**
 * 构造越界事件的 journal 记录。
 *
 * 只带边界元数据：原因、范围、会话 key、发送者 id、稳定事件身份、接收序号和时间；
 * 绝不包含消息正文、昵称或附件文本，避免把别人的私聊内容留进日志。
 *
 * @param {object} msg 入口消息
 * @param {{reason:string, scope:'private'|'group', key:string, userId:string, eventId:string}} decision
 * @returns {object} 可直接交给 `journal.record()` 的事件
 */
export function createScopeIgnoreEvent(msg, decision) {
  const source = msg && typeof msg === 'object' ? msg : {};
  const sequence = Number(source.receiveSequence);
  return {
    type: SCOPE_IGNORE_EVENT_TYPE,
    reason: decision.reason,
    scope: decision.scope,
    key: decision.key || '',
    userId: decision.userId || null,
    eventId: decision.eventId,
    receiveSequence: Number.isFinite(sequence) ? sequence : null,
    receivedAt: typeof source.receivedAt === 'string' && source.receivedAt ? source.receivedAt : null,
  };
}

/**
 * 入口范围闸门：放行 owner 私聊，其余一律挡下并留下结构化记录。
 *
 * 调用方（`main()` 的 onMessage）只看返回的 boolean，据此在进窗口、唤醒、
 * 记忆、任务和发送之前直接 return。记录失败（例如 journal 写盘异常）不会
 * 让越界消息漏进来：观测失败只影响观测。
 *
 * @param {object} opts
 * @param {unknown} opts.ownerIds 配置里的 ownerIds
 * @param {{record:Function}} [opts.journal] 轮次 journal
 * @param {(event:object)=>void} [opts.onIgnore] 旁路观测回调
 * @returns {{ownerIds:string[], accept:(msg:object)=>boolean}}
 */
export function createScopeGuard({ ownerIds, journal, onIgnore } = {}) {
  const allowlist = resolvePrivateAllowlist(ownerIds);
  return {
    ownerIds: allowlist,
    accept(msg) {
      const decision = resolveMessageScope(msg, allowlist);
      if (decision.inScope) return true;
      const event = createScopeIgnoreEvent(msg, decision);
      try { journal?.record?.(event); } catch { /* 观测失败不能把越界消息放进去 */ }
      try { onIgnore?.(event); } catch { /* 日志失败不影响边界 */ }
      return false;
    },
  };
}

/**
 * 按范围边界把一批输入分成"放行"和"越界"。
 *
 * 内部提醒（`kind === 'scheduled'`）不是入口事件，原样放行：到期提醒要照旧
 * 进入对话。其它条目逐条走 `resolveMessageScope`，越界条目只留下结构化事件。
 *
 * @param {unknown} entries 批次输入（裸消息或批次信封都行）
 * @param {unknown} ownerIds 配置里的 ownerIds
 * @returns {{kept:object[], ignored:object[]}} 放行条目与越界事件
 */
export function partitionOutOfScope(entries, ownerIds) {
  const allowlist = resolvePrivateAllowlist(ownerIds);
  const kept = [];
  const ignored = [];
  for (const item of flattenBatchEntries(entries)) {
    if (item?.kind === 'scheduled') {
      kept.push(item);
      continue;
    }
    const decision = resolveMessageScope(item, allowlist);
    if (decision.inScope) kept.push(item);
    else ignored.push(createScopeIgnoreEvent(item, decision));
  }
  return { kept, ignored };
}

/**
 * 把一批消息切成互不覆盖的处理段：
 * - 同一会话的普通消息合成一段（一起交给模型，保留每一条原文）；
 * - 每条内部提醒单独成段，它不能顶掉用户正在说的话；
 * - 不同会话永远不合并，避免后一条把前一条盖掉。
 */
export function splitTurnBatch(entries) {
  const groups = new Map();
  const segments = [];
  for (const item of flattenBatchEntries(entries)) {
    const key = typeof item.key === 'string' ? item.key : '';
    if (!key) continue;
    if (item.kind === 'scheduled') {
      segments.push({ key, kind: 'scheduled', items: [item] });
      continue;
    }
    let group = groups.get(key);
    if (!group) {
      group = { key, kind: 'user', items: [] };
      groups.set(key, group);
      segments.push(group);
    }
    group.items.push(item);
  }
  return segments;
}

/** 把不属于当前处理段的消息交回 loop，返回实际用到的方法名（空字符串表示没交回去）。 */
export function requeueSegment(loop, segment) {
  const payload = { items: segment.items };
  const identities = segment.items.map((item, index) => item.eventId || `${segment.key}#${item.receiveSequence ?? index + 1}`);
  const eventId = `requeue:${createHash('sha256').update(JSON.stringify([segment.key, identities])).digest('hex')}`;
  const sequences = segment.items.map((item) => Number(item.receiveSequence)).filter(Number.isFinite);
  const receivedAt = segment.items.find((item) => item.receivedAt)?.receivedAt;
  const meta = {
    eventId,
    sequence: sequences.length ? Math.max(...sequences) : undefined,
    receivedAt,
  };
  for (const method of ['followup', 'steer', 'inject']) {
    if (typeof loop?.[method] !== 'function') continue;
    try {
      if (loop[method](payload, meta)) return method;
    } catch (error) {
      console.warn(`[批次重排失败] ${segment.key}：${error?.message || error}`);
    }
  }
  return '';
}

/**
 * 把 Humanizer 的投递结果折算成可记录的回执，并兼容只返回
 * { sent, failed, parts } 的旧实现：没有逐段回执时，只有整体成功才认为
 * 文字真的送达，否则宁可记成未知，也不写一句"我说过"。
 */
export function readDelivery(delivery, generatedText = '') {
  if (delivery && Array.isArray(delivery.receipts) && delivery.receipts.length) {
    const receipts = delivery.receipts.map((receipt, index) => ({
      index: Number.isInteger(receipt?.index) ? receipt.index : index,
      text: String(receipt?.text ?? ''),
      status: DELIVERY_STATUSES.includes(receipt?.status) ? receipt.status : 'unknown',
      messageId: receipt?.messageId ? String(receipt.messageId) : '',
      error: receipt?.error ? String(receipt.error) : '',
    }));
    return summarizeDelivery(receipts.map((receipt) => receipt.text), receipts);
  }
  const parts = Array.isArray(delivery?.parts)
    ? delivery.parts.map((part) => String(part))
    : (generatedText ? [String(generatedText)] : []);
  const sentCount = Math.min(parts.length, Math.max(0, Number(delivery?.sent) || 0));
  const unknownCount = Math.max(0, Number(delivery?.unknown) || 0);
  const failedCount = Math.max(0, Number(delivery?.failed) || 0);
  const ok = typeof delivery?.ok === 'boolean'
    ? delivery.ok
    : sentCount > 0 && sentCount === parts.length && !failedCount && !unknownCount;
  const receipts = parts.map((part, index) => ({
    index,
    text: part,
    status: index < sentCount ? 'sent' : (unknownCount ? 'unknown' : 'failed'),
    messageId: '',
    error: '',
  }));
  return summarizeDelivery(parts, receipts);
}

/** 发送没完成时的稳定错误类别：不会自动重试，批次进 loop 的失败区等人显式重放。 */
export const SEND_FAILED_KIND = 'send-failed';

/**
 * loop 是否具备"保留失败批次并显式重放"的能力。
 * 只有这种 loop 才应该用抛错把批次交给失败区；普通宿主（或直接调用
 * handleBatch 的调用方）没有可重放的地方，抛错只会让这一轮消失。
 */
export function supportsFailedBatches(loop) {
  return typeof loop?.failedBatches === 'function' && typeof loop?.replayFailed === 'function';
}

/**
 * 构造发送失败错误。带上 kind、投递回执和这一轮的 turnRef，
 * 这样 loop 能把批次留在 failedBatches()，调用方也能看清到底发到了哪一步。
 */
export function createDeliveryError(delivery, turn = {}) {
  const total = delivery?.receipts?.length || 1;
  const error = new Error(`发送未完成（${delivery?.outcome || 'unknown'}）：已送达 ${delivery?.sent || 0}/${total} 条`);
  error.kind = SEND_FAILED_KIND;
  error.status = delivery?.outcome || 'unknown';
  error.delivery = delivery;
  error.turn = turn;
  return error;
}

// ── 任务生命周期回填：结构化的 taskId 走 ctx，不进提示文案 ────────────
// AgentLoop 把定时任务的元数据（taskId / dueAt / firedAt / attempt …）放在 onTurn
// 的 `ctx.task` / `ctx.tasks` 里。这一层只做三件事：把元数据一路带到处理段、
// 在拿到真实投递回执之后回填一次 `recordTaskOutcome`、把 taskId 和结果写进
// journal。任何情况下都不把 taskId / 时间线字段拼进模型输入，也不在没拿到
// 回执时把任务记成 sent。

/** 回填任务结果时使用的触发者标识（只进结构化字段，不进对话内容）。 */
export const TASK_OUTCOME_ACTOR = 'qq-host';

/** 没有投递结果时任务停在的状态：不猜成功，留给显式决策。 */
export const TASK_PENDING_STATUS = 'delivery_pending';

const TASK_META_STRING_FIELDS = ['key', 'target', 'status'];
const TASK_META_NUMBER_FIELDS = ['dueAt', 'firedAt', 'lateByMs', 'attempt'];

/**
 * 归一 AgentLoop 给的任务元数据：只保留任务身份与时间线字段。
 *
 * 提醒正文、提示文案、投递内容都不在这里——这些字段要能安全地写进 journal。
 *
 * @param {unknown} value `ctx.task` / `ctx.tasks[*]` / `ctx.events[*].task`
 * @returns {{taskId:string, key?:string, target?:string, status?:string,
 *   dueAt?:number, firedAt?:number, lateByMs?:number, attempt?:number}|null}
 */
export function readTaskMeta(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const taskId = typeof value.taskId === 'string' ? value.taskId.trim() : '';
  if (!taskId) return null;
  const meta = { taskId };
  for (const field of TASK_META_STRING_FIELDS) {
    const text = typeof value[field] === 'string' ? value[field].trim() : '';
    if (text) meta[field] = text;
  }
  for (const field of TASK_META_NUMBER_FIELDS) {
    const number = Number(value[field]);
    if (Number.isFinite(number)) meta[field] = number;
  }
  return meta;
}

/** 收集这一轮可能带上的任务元数据（ctx.task / ctx.tasks / ctx.events[*].task），按 taskId 去重。 */
export function readTurnTasks(source = {}) {
  const tasks = [];
  const push = (value) => {
    const meta = readTaskMeta(value);
    if (meta && !tasks.some((task) => task.taskId === meta.taskId)) tasks.push(meta);
  };
  if (Array.isArray(source?.tasks)) for (const value of source.tasks) push(value);
  push(source?.task);
  if (Array.isArray(source?.events)) for (const event of source.events) push(event?.task);
  return tasks;
}

/**
 * 这一轮该回填哪个任务。
 *
 * - 普通用户段永远没有任务（普通私聊行为不变）；
 * - 定时提醒段优先按逐条 `taskId`（或 `task:<taskId>` 事件身份）认领；
 * - 认不出来（同一批多个任务又没有逐条身份）就返回 null：宁可留在
 *   delivery_pending，也不把结果记到别人的任务上。
 *
 * @param {object} input
 * @param {{key:string, kind:string, items:object[]}} input.segment 这一轮处理段
 * @param {unknown} [input.task] loop 的 `ctx.task`
 * @param {unknown} [input.tasks] loop 的 `ctx.tasks`
 * @param {unknown} [input.events] loop 的 `ctx.events`
 * @returns {object|null} 归一后的任务元数据
 */
export function resolveTurnTask({ segment, task, tasks, events } = {}) {
  if (!segment || segment.kind !== 'scheduled') return null;
  // 会话 key 对不上就不认领：一个 loop 一个会话，元数据不会跨会话借用。
  const candidates = readTurnTasks({ task, tasks, events })
    .filter((candidate) => !candidate.key || !segment.key || candidate.key === segment.key);
  if (!candidates.length) return null;
  const items = Array.isArray(segment.items) ? segment.items : [];
  for (const item of items) {
    const direct = typeof item?.taskId === 'string' ? item.taskId.trim() : '';
    const fromEvent = typeof item?.eventId === 'string' && item.eventId.startsWith('task:')
      ? item.eventId.slice('task:'.length).trim()
      : '';
    const taskId = direct || fromEvent;
    if (!taskId) continue;
    const matched = candidates.find((candidate) => candidate.taskId === taskId);
    if (matched) return matched;
  }
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * Humanizer 回执 → 任务结果状态。
 *
 * - `sent`：所有段落都拿到了平台回执（含消息 id）；
 * - `accepted`：平台受理了这次发送但没有可核对的凭据，按"到达"处理（回执里仍
 *   保留 `confirmed: 0 / accepted: n`，不把"受理"改写成"确认"）；
 * - `partial`：发出去了一部分；
 * - `failed`：平台明确说没发出去；
 * - `unknown`：结果说不清；
 * - `empty`（以及认不出的 outcome）：没有可判定的投递，返回 null —— 留在
 *   delivery_pending，绝不折算成 sent。
 *
 * @param {object|null} delivery `readDelivery()` 的返回值
 * @returns {'sent'|'partial'|'failed'|'unknown'|null}
 */
export function taskStatusForDelivery(delivery) {
  switch (String(delivery?.outcome || '')) {
    case 'sent':
    case 'accepted':
      return 'sent';
    case 'partial':
      return 'partial';
    case 'failed':
      return 'failed';
    case 'unknown':
      return 'unknown';
    default:
      return null;
  }
}

/**
 * 投递回执的结构化摘要：只留计数、消息 id 和错误类别。
 * 分段正文一律不进任务台账（journal 里已有的截断正文是另一条观测通道）。
 *
 * @param {object|null} delivery `readDelivery()` 的返回值
 * @returns {object|null}
 */
export function taskReceiptForDelivery(delivery) {
  if (!delivery || typeof delivery !== 'object') return null;
  const receipts = Array.isArray(delivery.receipts) ? delivery.receipts : [];
  const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const messageIds = receipts
    .map((receipt) => (typeof receipt?.messageId === 'string' ? receipt.messageId : ''))
    .filter(Boolean);
  const errors = receipts
    .map((receipt) => (typeof receipt?.error === 'string' ? receipt.error : ''))
    .filter(Boolean);
  return {
    outcome: typeof delivery.outcome === 'string' && delivery.outcome ? delivery.outcome : 'unknown',
    parts: receipts.length,
    sent: count(delivery.sent),
    confirmed: count(delivery.confirmed),
    accepted: count(delivery.accepted),
    failed: count(delivery.failed),
    unknown: count(delivery.unknown),
    messageIds,
    errors,
  };
}

/** 回填原因：和 delivery outcome 一一对应，写进台账后可以解释"凭什么这么记"。 */
function taskReasonForDelivery(delivery) {
  switch (String(delivery?.outcome || '')) {
    case 'sent': return 'delivery-sent';
    case 'accepted': return 'delivery-accepted';
    case 'partial': return 'delivery-partial';
    case 'failed': return 'delivery-failed';
    default: return 'delivery-unknown';
  }
}

/**
 * 一轮的任务结果回填器：同一个 taskId 一轮最多回填一次。
 *
 * - loop 没有 `recordTaskOutcome`（旧 loop、测试假对象）时只写 journal，
 *   这一轮的投递、历史、记忆全部照旧，不抛错；
 * - 回填抛错也只记录，不打断投递结果的处理；
 * - journal 只写 taskId、状态、原因和投递计数，不写消息正文。
 *
 * @param {object} opts
 * @param {object} [opts.loop] 当前 AgentLoop（可能没有 recordTaskOutcome）
 * @param {object|null} [opts.task] `resolveTurnTask()` 的返回值
 * @param {(event:object)=>void} [opts.note] journal 写入函数（已带轮次身份）
 * @param {string} [opts.actor] 回填触发者
 * @returns {{task:object|null, record:Function}}
 */
export function createTaskOutcomeRecorder({ loop, task, note, actor = TASK_OUTCOME_ACTOR } = {}) {
  const meta = readTaskMeta(task);
  let settled = false;
  return {
    task: meta,
    record({ status, delivery = null, error = null, reason = 'delivery' } = {}) {
      if (!meta) return { recorded: false, reason: 'no-task' };
      if (settled) return { recorded: false, reason: 'already-settled' };
      settled = true;
      const receipt = taskReceiptForDelivery(delivery);
      let result = { recorded: false, reason: 'unsupported' };
      if (typeof loop?.recordTaskOutcome === 'function') {
        try {
          const written = loop.recordTaskOutcome(meta.taskId, { status, receipt, error, actor, reason });
          result = {
            recorded: written?.ok !== false,
            reason: typeof written?.reason === 'string' ? written.reason : '',
            status: typeof written?.status === 'string' ? written.status : status,
          };
        } catch (caught) {
          result = { recorded: false, reason: 'record-failed', error: String(caught?.message || caught) };
        }
      }
      try {
        note?.({
          type: 'task-outcome',
          taskId: meta.taskId,
          status,
          actor,
          reason,
          recorded: result.recorded,
          recordReason: result.reason || null,
          receipt: receipt
            ? {
              outcome: receipt.outcome,
              parts: receipt.parts,
              sent: receipt.sent,
              confirmed: receipt.confirmed,
              accepted: receipt.accepted,
              failed: receipt.failed,
              unknown: receipt.unknown,
            }
            : null,
        });
      } catch { /* 观测失败不能影响投递结果 */ }
      return result;
    },
  };
}

// ── unknown 投递的显式对账（S2 §5.3）────────────────────────────────
// 正常发送路径永远不重试 unknown；只有宿主显式调用这里，才允许：
//   1. 对带 messageId 的未知分段查询一次 get_msg；
//   2. 只有「查询确认不存在」才允许有限次重试（默认 1 次）。
// 查询确认存在 → 该段记 sent，永不重试；其余结论一律保持 unknown，交给用户或
// 后续决策。输出只带结构化计数、messageId 与安全状态码，不含消息正文。

/** 对账事件在 journal 里的稳定类型。 */
export const RECONCILIATION_EVENT_TYPE = 'delivery-reconciliation';

/** 一次对账最多输出的分段数（投递分段本身有界，这里再兜一层）。 */
const RECONCILE_MAX_PARTS = 32;
/** 自动重试次数的硬上限：配置再大也不超过它。 */
const RECONCILE_MAX_RETRIES_LIMIT = 5;
const RECONCILE_MESSAGE_ID_MAX = 64;
const RECONCILE_MESSAGE_ID_PATTERN = /^[^\s\x00-\x1F\x7F]{1,64}$/u;
const RECONCILE_QUERY_STATUSES = new Set(Object.values(ONEBOT_MESSAGE_QUERY_STATUSES));

/**
 * 对账输出里允许出现的「原因」只有这些封闭取值：
 * 不复制任何平台/适配器文案，避免 token、URL、原始响应或正文混进来。
 */
const RECONCILE_REASONS = new Set([
  'no-id',
  'no-query',
  'confirmed',
  'query-unknown',
  'query-failed',
  'query-invalid',
  'query-error',
  'not-found-no-retry',
  'not-found-retry-exhausted',
  'retried',
  'retried-failed',
  'retried-unknown',
  'retry-error',
]);

/** transport 暴露的错误码/分类是封闭词表；只有它们允许出现在对账输出里。 */
const RECONCILE_SAFE_ERROR_CODES = new Set(Object.values(ONEBOT_ERROR_CODES));
const RECONCILE_SAFE_CATEGORIES = new Set(Object.values(ONEBOT_ERROR_CATEGORIES));

/** 只保留安全的 message id；其它一律当没有。 */
function readReconcileMessageId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > RECONCILE_MESSAGE_ID_MAX || !RECONCILE_MESSAGE_ID_PATTERN.test(id)) return '';
  return id;
}

/** 只接受封闭词表里的 errorCode；任意文案一律丢弃。 */
function readReconcileErrorCode(value) {
  return typeof value === 'string' && RECONCILE_SAFE_ERROR_CODES.has(value) ? value : '';
}

/** 只接受封闭词表里的 category；任意文案一律丢弃。 */
function readReconcileCategory(value) {
  return typeof value === 'string' && RECONCILE_SAFE_CATEGORIES.has(value) ? value : '';
}

/** 只接受封闭词表里的原因；其它一律空串。 */
function readReconcileReason(value) {
  return typeof value === 'string' && RECONCILE_REASONS.has(value) ? value : '';
}

/** 查询结果归一：只认 transport 暴露的封闭词表，其它一律 unknown。 */
function readQueryStatus(answer) {
  const status = typeof answer?.status === 'string' ? answer.status : '';
  return RECONCILE_QUERY_STATUSES.has(status) ? status : ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN;
}

/** 收口配置：默认 1 次，非数字回默认，负数归零，超过硬上限夹住。 */
function boundedMaxRetries(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.min(Math.max(Math.trunc(number), 0), RECONCILE_MAX_RETRIES_LIMIT);
}

/**
 * 对账结果里的单段回执：字段封闭、值有界、不含正文，也不含任何原始错误文案。
 * 失败原因只可能是 RECONCILE_REASONS 里的固定字符串；errorCode/category 只可能
 * 来自 transport 的封闭词表。
 */
function boundedReconcileReceipt(receipt) {
  const index = Number(receipt?.index);
  const retryCount = Number(receipt?.retryCount);
  return {
    index: Number.isFinite(index) && index >= 0 ? Math.min(Math.trunc(index), 1_000_000) : 0,
    status: DELIVERY_STATUSES.includes(receipt?.status) ? receipt.status : 'unknown',
    messageId: readReconcileMessageId(receipt?.messageId),
    queryStatus: RECONCILE_QUERY_STATUSES.has(receipt?.queryStatus) ? receipt.queryStatus : '',
    retryStatus: DELIVERY_STATUSES.includes(receipt?.retryStatus) ? receipt.retryStatus : '',
    retryCount: Number.isFinite(retryCount) && retryCount > 0
      ? Math.min(Math.trunc(retryCount), RECONCILE_MAX_RETRIES_LIMIT)
      : 0,
    reason: readReconcileReason(receipt?.reconciled),
    errorCode: readReconcileErrorCode(receipt?.errorCode),
    category: readReconcileCategory(receipt?.category),
  };
}

/**
 * 只按显式回执汇总；只要还有未解决的 unknown（含超过处理上限、根本没检查的分段），
 * outcome 一律是 'unknown'——绝不因为「有些分段已经确认」就记成 partial/sent。
 *
 * @param {object[]} receipts 实际处理过的分段（≤ RECONCILE_MAX_PARTS）
 * @param {number} [omitted] 超过处理上限、完全没有检查的分段数
 */
function summarizeReconciliation(receipts, omitted = 0) {
  const counts = { sent: 0, accepted: 0, failed: 0, unknown: 0, skipped: 0 };
  for (const receipt of receipts) {
    const status = DELIVERY_STATUSES.includes(receipt?.status) ? receipt.status : 'unknown';
    counts[status] += 1;
  }
  const over = Number.isFinite(omitted) && omitted > 0 ? Math.trunc(omitted) : 0;
  const total = receipts.length + over;
  const delivered = counts.sent + counts.accepted;
  const unresolved = counts.unknown + over;
  let outcome = 'empty';
  if (total) {
    // 有未检查的分段时，任何「整体成功」的结论都不成立。
    if (over > 0) outcome = 'unknown';
    else if (delivered === total) outcome = counts.accepted ? 'accepted' : 'sent';
    else if (counts.unknown > 0) outcome = 'unknown';
    else if (delivered > 0) outcome = 'partial';
    else if (counts.failed > 0) outcome = 'failed';
  }
  return {
    outcome,
    ok: total > 0 && over === 0 && delivered === total,
    sent: delivered,
    confirmed: counts.sent,
    accepted: counts.accepted,
    failed: total - delivered,
    failedExplicit: counts.failed,
    unknown: unresolved,
    skipped: counts.skipped,
    parts: total,
    omitted: over,
    truncated: over > 0,
    receipts: receipts.slice(0, RECONCILE_MAX_PARTS).map(boundedReconcileReceipt),
  };
}

/**
 * 显式对账一次投递回执集合：只处理 `status === 'unknown'` 的分段。
 *
 * 规则（S2 §5.3）：
 * - sent / accepted / failed / skipped 一律不查询、不重发；
 * - 没有 messageId → 不查询、不重试，保持 unknown；
 * - 没有 query 能力 → 不查询、不重试，保持 unknown（needsUserDecision）；
 * - 有 messageId 且能查询 → 恰好查询一次：
 *     confirmed → 该段记 sent，永不重试；
 *     not-found → 唯一允许自动重试的结论，最多 maxRetries 次（默认 1）；
 *     unknown / failed / invalid / 抛错 → 保持 unknown，不重试；
 * - 重试结果只有显式 sent/accepted 才算送达，failed 记 failed，其它仍算 unknown；
 * - 分段上的 queryCount / retryCount / reconciled 标记保证幂等：重复调用不会
 *   对同一条分段重复查询或重复重试；
 * - 硬上限 32 段：超出的分段不查询、不重试，只作为未解决计入 omitted，
 *   并强制 outcome='unknown'，绝不会因为前 32 段成功就报 sent/partial；
 * - 输出只含封闭原因（reason）与 transport 词表里的 errorCode/category，
 *   不复制任何平台/适配器错误文案。
 *
 * 传入的 receipt 对象会被就地打上这些标记（幂等所需），返回值是有界副本。
 *
 * @param {object} opts
 * @param {object|null} [opts.delivery] readDelivery()/summarizeDelivery() 形状
 * @param {object[]|null} [opts.receipts] 也可以直接给回执数组
 * @param {((messageId:string)=>Promise<object>|object)|null} [opts.query]
 * @param {((part:{index:number,messageId:string,text:string})=>Promise<any>|any)|null} [opts.retry]
 * @param {number} [opts.maxRetries=1]
 * @returns {Promise<{delivery:object, receipts:object[], stats:object, needsUserDecision:boolean}>}
 */
export async function reconcileUnknownDelivery({
  delivery = null, receipts = null, query = null, retry = null, maxRetries = 1,
} = {}) {
  const source = Array.isArray(receipts)
    ? receipts
    : (Array.isArray(delivery?.receipts) ? delivery.receipts : []);
  const list = source.filter((receipt) => receipt && typeof receipt === 'object');
  // 硬上限：只处理前 32 条，超出的分段不查询、不重试，只记成未解决。
  const window = list.slice(0, RECONCILE_MAX_PARTS);
  const omitted = Math.max(0, list.length - window.length);
  const budget = boundedMaxRetries(maxRetries);
  const queryFn = typeof query === 'function' ? query : null;
  const retryFn = typeof retry === 'function' ? retry : null;
  const stats = {
    total: list.length,
    window: window.length,
    omitted,
    unknownBefore: 0,
    queried: 0,
    retried: 0,
    resolved: 0,
    unresolved: 0,
    changed: 0,
  };

  const runRetry = async (receipt, messageId) => {
    const used = Number(receipt.retryCount) || 0;
    if (!retryFn || used >= budget) return;
    receipt.retryCount = used + 1;
    stats.retried += 1;

    let normalized;
    let raw = null;
    try {
      raw = await retryFn({
        index: receipt.index,
        messageId,
        text: typeof receipt.text === 'string' ? receipt.text : '',
      });
      normalized = normalizeDeliveryReceipt(raw);
    } catch {
      // 重试适配器抛错：只保留固定原因，异常里的 token/URL/原始响应/正文一律丢弃。
      normalized = normalizeDeliveryReceipt(null);
      receipt.errorCode = '';
      receipt.category = '';
      receipt.reconciled = 'retry-error';
    }
    if (raw) {
      receipt.errorCode = readReconcileErrorCode(raw?.errorCode);
      receipt.category = readReconcileCategory(raw?.category);
    }
    receipt.retryStatus = normalized.status;
    if (normalized.status === 'sent' || normalized.status === 'accepted') {
      receipt.status = normalized.status;
      receipt.reconciled = 'retried';
      receipt.errorCode = '';
      receipt.category = '';
      const retriedId = readReconcileMessageId(normalized.messageId);
      if (retriedId) receipt.messageId = retriedId;
      stats.changed += 1;
    } else if (normalized.status === 'failed') {
      receipt.status = 'failed';
      receipt.reconciled = 'retried-failed';
      stats.changed += 1;
    } else {
      receipt.reconciled = receipt.reconciled === 'retry-error' ? 'retry-error' : 'retried-unknown';
    }
  };

  for (const receipt of window) {
    if (receipt.status !== 'unknown') continue;
    stats.unknownBefore += 1;
    const messageId = readReconcileMessageId(receipt.messageId);
    if (!messageId) { receipt.reconciled = 'no-id'; continue; }
    if (!queryFn) { receipt.reconciled = 'no-query'; continue; }

    // 幂等：同一条分段只查询一次。已经查过就沿用上次结论；
    // 只有「上次查询确认不存在」且还有重试预算时，才允许再重试一次。
    if (Number(receipt.queryCount) >= 1) {
      if (receipt.queryStatus === ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND) await runRetry(receipt, messageId);
      continue;
    }
    receipt.queryCount = 1;
    stats.queried += 1;

    let answer;
    let threw = false;
    try { answer = await queryFn(messageId); } catch { answer = null; threw = true; }
    const queryStatus = readQueryStatus(answer);
    receipt.queryStatus = queryStatus;

    if (queryStatus === ONEBOT_MESSAGE_QUERY_STATUSES.CONFIRMED) {
      receipt.status = 'sent';
      receipt.reconciled = 'confirmed';
      receipt.errorCode = '';
      receipt.category = '';
      const confirmedId = readReconcileMessageId(answer?.messageId);
      if (confirmedId) receipt.messageId = confirmedId;
      stats.changed += 1;
      continue;
    }
    if (queryStatus !== ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND) {
      // 查询失败/未知/畸形/抛错：只保留封闭原因与封闭错误码，不复制任何文案。
      receipt.reconciled = threw ? 'query-error' : 'query-' + queryStatus;
      receipt.errorCode = readReconcileErrorCode(answer?.errorCode);
      receipt.category = readReconcileCategory(answer?.category);
      continue;
    }
    receipt.errorCode = '';
    receipt.category = '';
    // 只有「查询确认不存在」才允许自动重试。
    if (!retryFn) { receipt.reconciled = 'not-found-no-retry'; continue; }
    await runRetry(receipt, messageId);
  }

  const summary = summarizeReconciliation(window, omitted);
  const unresolved = summary.unknown;
  stats.resolved = stats.unknownBefore - (summary.unknown - omitted);
  stats.unresolved = unresolved;
  return {
    delivery: summary,
    receipts: summary.receipts,
    stats,
    needsUserDecision: unresolved > 0,
  };
}

/**
 * QQ 宿主侧的显式对账入口：把一个任务（或 taskId）与一次投递回执交给对账逻辑。
 *
 * 正常发送路径不会调用它——只有宿主决定「这条 unknown 要不要处理」时才显式调用。
 * 可以注入 query/retry，也可以直接传 OneBot 实例（用它的 queryMessage）。
 * journal / 任务台账只写结构化字段（计数、messageId、状态码），不写正文、URL、
 * token、原始响应或堆栈。
 *
 * @param {object} opts
 * @param {string} [opts.taskId]
 * @param {object|null} [opts.task] readTaskMeta 形状的任务记录
 * @param {object|null} [opts.delivery] readDelivery() 形状的投递回执
 * @param {object[]|null} [opts.receipts] 也可以直接给回执数组
 * @param {object|null} [opts.bot] OneBot 实例（提供 queryMessage 时自动使用）
 * @param {Function|null} [opts.query]
 * @param {Function|null} [opts.retry]
 * @param {number} [opts.maxRetries=1]
 * @param {object|null} [opts.journal] turn journal
 * @param {Function|null} [opts.note] 事件写入函数（优先于 journal）
 * @param {object|null} [opts.loop] 有 recordTaskOutcome 时回填任务结果
 * @returns {Promise<object>} 有界、内容盲的对账结果
 */
export async function reconcileTaskDelivery({
  taskId = '', task = null, delivery = null, receipts = null,
  bot = null, query = null, retry = null, maxRetries = 1,
  journal = null, note = null, loop = null,
} = {}) {
  const meta = readTaskMeta(task) || (() => {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    return id ? { taskId: id } : null;
  })();
  const queryFn = typeof query === 'function'
    ? query
    : (bot && typeof bot.queryMessage === 'function' ? (messageId) => bot.queryMessage(messageId) : null);

  const result = await reconcileUnknownDelivery({ delivery, receipts, query: queryFn, retry, maxRetries });
  const taskStatus = taskStatusForDelivery(result.delivery) || TASK_PENDING_STATUS;

  const write = typeof note === 'function'
    ? note
    : (typeof journal?.record === 'function' ? (event) => journal.record(event) : null);
  if (write) {
    try {
      write({
        type: RECONCILIATION_EVENT_TYPE,
        taskId: meta?.taskId || '',
        taskStatus,
        outcome: result.delivery.outcome,
        needsUserDecision: result.needsUserDecision,
        queried: result.stats.queried,
        retried: result.stats.retried,
        resolved: result.stats.resolved,
        unresolved: result.stats.unresolved,
        omitted: result.stats.omitted,
        parts: result.receipts.map((receipt) => ({
          index: receipt.index,
          status: receipt.status,
          messageId: receipt.messageId,
          queryStatus: receipt.queryStatus,
          retryStatus: receipt.retryStatus,
          retryCount: receipt.retryCount,
          reason: receipt.reason,
          errorCode: receipt.errorCode,
          category: receipt.category,
        })),
      });
    } catch { /* 观测失败不能影响对账结论 */ }
  }

  // 只有真的改变过分段结果才回填任务台账；重复对账不制造重复终态。
  let taskRecorded = false;
  let taskRecordReason = meta ? 'no-loop' : 'no-task';
  if (meta && typeof loop?.recordTaskOutcome === 'function') {
    if (result.stats.changed > 0) {
      const recorder = createTaskOutcomeRecorder({ loop, task: meta, note: write || undefined });
      const recorded = recorder.record({ status: taskStatus, delivery: result.delivery, reason: 'reconciled' });
      taskRecorded = recorded.recorded === true;
      taskRecordReason = recorded.reason || '';
    } else {
      taskRecordReason = 'no-change';
    }
  }

  return {
    taskId: meta?.taskId || '',
    outcome: result.delivery.outcome,
    taskStatus,
    needsUserDecision: result.needsUserDecision,
    delivery: result.delivery,
    receipts: result.receipts,
    stats: result.stats,
    taskRecorded,
    taskRecordReason,
  };
}

// ── 发送串行化：QQ 回复与在场主动消息共用同一把「每会话」锁 ───────────
// 在场适配器自己保证「一次只发一条」（inFlight），但它和 AgentLoop 的回复是两条
// 独立的异步路径。这里给同一会话一把顺序锁：任何 bot.send 都必须先拿到锁，
// 因此不会出现两条消息同时写进 OneBot，也不需要新增第二套发送实现。
/**
 * 每会话顺序锁：同一个 key 的任务严格串行，不同 key 互不阻塞。
 * 任务抛错只影响该任务本身，锁链会继续往下走（不会永久卡死）。
 *
 * @returns {{run:(key:string, task:()=>Promise<any>)=>Promise<any>, size:number}}
 */
export function createSendLock() {
  const tails = new Map();
  return {
    run(key, task) {
      if (typeof task !== 'function') throw new TypeError('createSendLock: task 必须是函数');
      const id = String(key ?? '');
      const previous = tails.get(id) || Promise.resolve();
      const next = previous.then(() => task());
      const tail = next.then(() => undefined, () => undefined);
      tails.set(id, tail);
      tail.then(() => {
        if (tails.get(id) === tail) tails.delete(id);
      });
      return next;
    },
    get size() {
      return tails.size;
    },
  };
}

// ── Brain onEvent → journal：memory-budget 白名单投影 ─────────────────
// S2 的 Brain 在超预算/预算失败时发出 `type:'memory-budget'` 事件；qq.js 是它的
// 观测入口，必须在写 journal 前再收窄一次：只保留数字、原因、块名和记录 ID，
// 绝不把正文、prompt、密钥或任意错误文案带进日志。
// 其它事件保持既有形状（`type:'model'` + 原事件字段），不改动现有 journal 契约。

/** memory-budget 事件的稳定 journal 类型。 */
export const MEMORY_BUDGET_EVENT_TYPE = 'memory-budget';

/** 普通模型事件的既有 journal 类型（非预算事件沿用）。 */
export const MODEL_EVENT_JOURNAL_TYPE = 'model';

/** 预算只允许减的三个参考块。 */
export const MEMORY_BUDGET_PARTS = Object.freeze(['situation', 'memory', 'recent', 'taskReferences']);

/** 允许写进 journal 的数字字段（全部是长度/计数，不含正文）。 */
export const MEMORY_BUDGET_NUMBER_FIELDS = Object.freeze([
  'version', 'charsUsed', 'maxChars', 'envelopeChars', 'bodyChars', 'maxBodyChars',
  'systemChars', 'systemEscapedChars', 'currentChars', 'historyMessages', 'round',
  'toolResults',
]);

/** 允许写进 journal 的布尔字段。 */
export const MEMORY_BUDGET_BOOLEAN_FIELDS = Object.freeze(['withinBudget', 'residual', 'failed']);

const MEMORY_BUDGET_DROP_REASONS = new Set(['over-budget', 'trimmed', 'layer-quota']);
const MEMORY_BUDGET_REASON_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;
const MEMORY_BUDGET_TOOL_PATTERN = /^[a-z][a-z0-9_]{0,40}$/;
const MEMORY_BUDGET_ID_PATTERN = /^[A-Za-z0-9_:.-]{1,80}$/;
const MEMORY_BUDGET_COUNT_MAX = 10_000_000;

function boundedBudgetCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.trunc(n), MEMORY_BUDGET_COUNT_MAX);
}

/**
 * 把一条 memory-budget 事件投影成可安全落盘的记录。
 *
 * - 数字字段：只认白名单键，取整、非负、封顶；
 * - 布尔字段：只认白名单键，且只有 `true` 会保留；
 * - `failure` / `stage` / 诊断 `code`：只接受短横线小写标识；
 * - `dropped`：part 必须属于三个参考块，reason 必须是 over-budget/trimmed；
 * - `memory.omittedIds`：只保留像记录 ID 的字符串（不含空白/CJK）；
 * - 诊断 `detail`：直接丢弃（它可能携带任意文案），只保留 code/part。
 *
 * @param {unknown} event Brain 发出的 memory-budget 事件
 * @returns {object} 只含白名单字段的 journal 事件
 */
export function projectMemoryBudgetEvent(event) {
  const source = event && typeof event === 'object' && !Array.isArray(event) ? event : {};
  const projected = { type: MEMORY_BUDGET_EVENT_TYPE };
  for (const field of MEMORY_BUDGET_NUMBER_FIELDS) {
    if (source[field] === undefined) continue;
    projected[field] = boundedBudgetCount(source[field]);
  }
  for (const field of MEMORY_BUDGET_BOOLEAN_FIELDS) {
    if (typeof source[field] === 'boolean') projected[field] = source[field];
  }
  for (const field of ['failure', 'stage']) {
    if (typeof source[field] === 'string' && MEMORY_BUDGET_REASON_PATTERN.test(source[field])) {
      projected[field] = source[field];
    }
  }
  // 工具轮预算：只记「哪个工具被压到多少字符」的计数，绝不记工具结果正文。
  if (Array.isArray(source.truncatedToolResults)) {
    const truncated = [];
    for (const entry of source.truncatedToolResults.slice(0, 8)) {
      const tool = typeof entry?.tool === 'string' && MEMORY_BUDGET_TOOL_PATTERN.test(entry.tool) ? entry.tool : '';
      if (!tool) continue;
      truncated.push({ tool, before: boundedBudgetCount(entry?.before), after: boundedBudgetCount(entry?.after) });
    }
    projected.truncatedToolResults = truncated;
  } else if (source.truncatedToolResults !== undefined) {
    projected.truncatedToolResults = boundedBudgetCount(source.truncatedToolResults);
  }
  const dropped = [];
  for (const entry of Array.isArray(source.dropped) ? source.dropped.slice(0, 8) : []) {
    const part = MEMORY_BUDGET_PARTS.includes(entry?.part) ? entry.part : '';
    if (!part) continue;
    dropped.push({
      part,
      reason: MEMORY_BUDGET_DROP_REASONS.has(entry?.reason) ? entry.reason : 'unknown',
      before: boundedBudgetCount(entry?.before),
      after: boundedBudgetCount(entry?.after),
    });
  }
  projected.dropped = dropped;
  const diagnostics = [];
  for (const entry of Array.isArray(source.diagnostics) ? source.diagnostics.slice(0, 8) : []) {
    const code = typeof entry?.code === 'string' && MEMORY_BUDGET_REASON_PATTERN.test(entry.code) ? entry.code : '';
    if (!code) continue;
    const part = MEMORY_BUDGET_PARTS.includes(entry?.part) ? entry.part : '';
    diagnostics.push({ code, ...(part ? { part } : {}) });
  }
  projected.diagnostics = diagnostics;
  if (source.quotas && typeof source.quotas === 'object' && !Array.isArray(source.quotas)) {
    projected.quotas = {};
    for (const field of ['recentChars', 'memoryChars', 'situationChars', 'stableChars', 'protocolChars']) {
      projected.quotas[field] = boundedBudgetCount(source.quotas[field]);
    }
    for (const field of ['stableWithinTarget', 'protocolOverTarget']) {
      if (typeof source.quotas[field] === 'boolean') projected.quotas[field] = source.quotas[field];
    }
  }
  if (source.memory && typeof source.memory === 'object' && !Array.isArray(source.memory)) {
    const reasons = source.memory.reasons && typeof source.memory.reasons === 'object' ? source.memory.reasons : {};
    const omittedIds = [];
    for (const id of Array.isArray(source.memory.omittedIds) ? source.memory.omittedIds.slice(0, 20) : []) {
      const text = String(id ?? '');
      if (MEMORY_BUDGET_ID_PATTERN.test(text)) omittedIds.push(text);
    }
    projected.memory = {
      included: boundedBudgetCount(source.memory.included),
      omitted: boundedBudgetCount(source.memory.omitted),
      reasons: {
        budget: boundedBudgetCount(reasons.budget),
        confidence: boundedBudgetCount(reasons.confidence),
        kind: boundedBudgetCount(reasons.kind),
      },
      omittedIds,
    };
  }
  return projected;
}

/**
 * Brain onEvent 的统一投影：预算事件走白名单，其它事件保持既有形状
 * （`{ type:'model', ...event }`，事件自己的 type 仍然优先）。
 *
 * @param {unknown} event Brain 事件
 * @returns {object} 可直接写进 journal 的记录
 */
export function projectModelEvent(event) {
  if (event && typeof event === 'object' && !Array.isArray(event) && event.type === MEMORY_BUDGET_EVENT_TYPE) {
    return projectMemoryBudgetEvent(event);
  }
  return { type: MODEL_EVENT_JOURNAL_TYPE, ...(event && typeof event === 'object' && !Array.isArray(event) ? event : {}) };
}

// ── 预算失败：本地配置/预算问题，不是模型供应商故障 ─────────────────
// Brain 在「固定人格 + 请求包络装不进 maxInputChars」或「工具轮请求体超预算」时
// 会在发请求前抛 `context-budget-overflow`（kind='budget'，detail 只有数字）。
// 入口必须把它当成宿主侧配置问题：不声称供应商故障、不催重试、journal 只记数字。

/** Brain 预算失败的稳定错误码。 */
export const CONTEXT_BUDGET_ERROR_CODE = 'context-budget-overflow';

/** 预算失败在 journal 里的 kind。 */
export const CONTEXT_BUDGET_ERROR_KIND = 'budget';

/**
 * 判断一个错误是不是 Brain 的本地预算拒绝。
 * 同时认 `code` 与 `kind`，因为 S2 可能只带其中一种。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isContextBudgetError(error) {
  return Boolean(error)
    && (error.code === CONTEXT_BUDGET_ERROR_CODE || error.kind === CONTEXT_BUDGET_ERROR_KIND);
}

/**
 * 读取预算失败的数值明细（只白名单数字/布尔/原因，绝不含正文）。
 * detail 既可能在 `error.detail`，也可能被摊在 `error` 顶层，两种都认。
 *
 * @param {unknown} error
 * @returns {object|null}
 */
export function readBudgetFailureDetail(error) {
  const source = error && typeof error === 'object' ? error : {};
  const detail = source.detail && typeof source.detail === 'object' && !Array.isArray(source.detail)
    ? source.detail
    : source;
  const out = {};
  for (const field of [...MEMORY_BUDGET_NUMBER_FIELDS, 'truncatedToolResults']) {
    if (detail[field] === undefined) continue;
    const n = Number(detail[field]);
    if (!Number.isFinite(n) || n < 0) continue;
    out[field] = Math.min(Math.trunc(n), MEMORY_BUDGET_COUNT_MAX);
  }
  for (const field of ['truncated', 'failed']) {
    if (detail[field] === true) out[field] = true;
  }
  const failure = typeof detail.failure === 'string' ? detail.failure : '';
  if (MEMORY_BUDGET_REASON_PATTERN.test(failure)) out.failure = failure;
  return Object.keys(out).length ? out : null;
}

// ── QQ presence 宿主：配置 → session → adapter → Humanizer/OneBot ─────
// 这一层是 S1 的接线点，不做策略、不做持久化、不重试：
//   - 默认关闭：不构造任何模块、不建状态文件、不装节拍；
//   - 开启后：owner 私聊消息只作为「活动时间戳」喂给 session（内容盲）；
//   - 主动消息只通过注入的 sendText（main 里接 human.say + bot.send）发出；
//   - 用户消息先作废旧 intent，再观测活动；不在用户消息路径里 flush；
//   - 冷却/日上限/写前日志由 T3 模块负责，跨重启靠 presence-qq-state.json。

/** 读回失败里表示「文件存在但不可信」的诊断码：这些状态下不启动发送（fail-closed）。 */
const PRESENCE_UNREADABLE_CODES = new Set(['corrupt', 'incompatible-version', 'oversized', 'unreadable', 'not-a-file']);

function presenceAt(value, clock) {
  const source = value === undefined || value === null ? clock() : value;
  if (source instanceof Date) {
    const ms = source.getTime();
    return Number.isFinite(ms) ? Math.trunc(ms) : null;
  }
  if (typeof source === 'number') return Number.isFinite(source) ? Math.trunc(source) : null;
  if (typeof source === 'string') {
    const ms = Date.parse(source);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function createDisabledPresenceHost(reason, config) {
  return {
    enabled: false,
    reason,
    config,
    ownerId: '',
    key: '',
    stateFile: '',
    store: null,
    runtime: null,
    policy: null,
    session: null,
    adapter: null,
    noteUserMessage() { return { observed: false, reason }; },
    tick: async () => ({ ok: false, reason, state: 'unknown', intents: [], delivery: null, pending: 0 }),
    notePresenceState() { return { dropped: 0, pending: 0 }; },
    close() { return { ok: true, persisted: false }; },
    get state() { return 'unknown'; },
    get stats() { return { enabled: false, reason, config }; },
  };
}

/**
 * 判断一条入口消息是否属于 presence 绑定的 owner 私聊。
 * 群聊永远不触发（第一阶段永久排除），非绑定会话也不触发。
 *
 * @param {object|null} host createQQPresenceHost 的返回值
 * @param {object} msg 入口消息
 * @returns {boolean}
 */
export function isPresenceOwnerMessage(host, msg) {
  return Boolean(host?.enabled)
    && msg?.isGroup !== true
    && typeof msg?.key === 'string'
    && msg.key === host.key;
}

/**
 * 创建 QQ presence 宿主（默认关闭）。
 *
 * @param {object} options
 * @param {unknown} options.presenceQQ          配置里的 presenceQQ 原始值
 * @param {unknown} options.ownerIds            配置里的 ownerIds
 * @param {string} [options.dataDir]            状态文件所在目录
 * @param {(text:string, meta:object)=>Promise<any>} [options.sendText] 真实发送（必须走 Humanizer/OneBot）
 * @param {{record:Function}|null} [options.journal] turn journal
 * @param {() => number|Date} [options.now]     时钟注入
 * @param {object} [options.store]              PresenceStateStore 注入（测试）
 * @param {object} [options.runtime]            PresenceRuntime 注入（测试）
 * @param {object} [options.policy]             PresenceInteractionPolicy 注入（测试）
 * @param {object} [options.session]            createPresenceSession 注入（测试）
 * @param {object} [options.adapter]            createPresenceQQAdapter 注入（测试）
 * @returns {object} 宿主对象（enabled=false 时所有方法都是安全空操作）
 */
export function createQQPresenceHost({
  presenceQQ, ownerIds, dataDir = '', sendText, journal = null, now = () => Date.now(),
  store = null, runtime = null, policy = null, session = null, adapter = null,
} = {}) {
  const config = readPresenceQQConfig(presenceQQ);
  const binding = resolvePresenceOwner({ ownerIds, presenceQQ: config });
  if (!config.enabled) return createDisabledPresenceHost('disabled', config);
  if (!binding.ownerId) return createDisabledPresenceHost(binding.reason, config);
  if (typeof sendText !== 'function') throw new TypeError('createQQPresenceHost: 开启 presence 时必须提供 sendText');
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('createQQPresenceHost: 开启 presence 时必须提供 dataDir');

  const clock = typeof now === 'function' ? now : () => Date.now();
  const stateFile = path.join(dataDir, PRESENCE_QQ_STATE_FILE);
  const presenceStore = store || new PresenceStateStore({ file: stateFile, now: clock });
  const presenceRuntime = runtime || new PresenceRuntime({ clock });
  const presencePolicy = policy || new PresenceInteractionPolicy({ now: clock });
  const presenceSession = session || createPresenceSession({
    runtime: presenceRuntime, policy: presencePolicy, store: presenceStore, now: clock,
  });
  const ownerKey = binding.key;

  // journal 只转发结构化字段：去掉适配器事件里的数字 at（避免覆盖 journal 的 ISO 时间），
  // 补上绑定会话 key；其余字段原样保留（T3 已经保证它们不含正文）。
  const note = (event) => {
    if (!journal || typeof journal.record !== 'function') return;
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    const { at: atMs, ...rest } = event;
    const record = { ...rest, key: ownerKey };
    if (Number.isFinite(Number(atMs))) record.atMs = Number(atMs);
    try { journal.record(record); } catch { /* 观测失败不能影响发送/状态 */ }
  };

  const presenceAdapter = adapter || createPresenceQQAdapter({
    session: presenceSession,
    sendText: (text, meta) => sendText(text, { ...(meta || {}), key: ownerKey, ownerId: binding.ownerId }),
    journal: note,
    now: clock,
    minGapMs: config.minGapMs,
    quietHours: config.quietHours,
    maxPerDay: config.maxPerDay,
    enabled: true,
  });

  const restored = presenceSession.restore();
  const restoreCodes = (Array.isArray(restored?.diagnostics) ? restored.diagnostics : [])
    .map((entry) => (typeof entry?.code === 'string' ? entry.code : ''))
    .filter(Boolean)
    .slice(0, 8);
  note({
    type: 'presence-restore',
    ok: restored?.ok === true,
    restored: restored?.restored === true,
    codes: restoreCodes,
  });

  // 状态文件存在但不可信：不猜测、不拿半截状态继续发主动消息（fail-closed）。
  let disabledReason = '';
  if (restoreCodes.some((code) => PRESENCE_UNREADABLE_CODES.has(code))) {
    disabledReason = 'state-unreadable';
    presenceAdapter.setEnabled(false);
    note({ type: 'presence-disabled', reason: disabledReason, codes: restoreCodes });
  }

  const noteUserMessage = ({ at } = {}) => {
    // 状态文件不可信时连状态机都不跑：既不发消息，也不覆盖掉可诊断的损坏文件。
    if (disabledReason) return { observed: false, reason: disabledReason };
    const atMs = presenceAt(at, clock);
    if (atMs === null) return { observed: false, reason: 'clock-unavailable' };
    // 顺序很重要：先作废过时 intent，再观测活动。用户刚说话时产生的 intent
    // 会因为 at <= lastUserMessageAt 被适配器拒掉，不会和这一轮回复抢着发。
    const invalidated = presenceAdapter.noteUserMessage(atMs);
    const observed = presenceSession.observe({ kind: 'activity', at: atMs });
    let accepted = 0;
    for (const intent of observed?.intents || []) {
      if (presenceAdapter.onIntent(intent)?.accepted) accepted += 1;
    }
    return {
      observed: observed?.ok === true,
      state: observed?.state || presenceSession.state,
      intentsAccepted: accepted,
      invalidated: invalidated?.invalidated || 0,
    };
  };

  const tick = async (at) => {
    if (disabledReason) {
      return { ok: false, reason: disabledReason, state: presenceSession.state, intents: [], delivery: null, pending: presenceAdapter.pendingCount };
    }
    const atMs = presenceAt(at, clock);
    if (atMs === null) {
      return { ok: false, reason: 'clock-unavailable', state: presenceSession.state, intents: [], delivery: null, pending: presenceAdapter.pendingCount };
    }
    const settled = presenceSession.settle({ at: atMs });
    const intents = [];
    for (const intent of settled?.intents || []) {
      if (presenceAdapter.onIntent(intent)?.accepted) intents.push(intent);
    }
    const delivery = await presenceAdapter.tick(atMs);
    return {
      ok: delivery?.ok === true,
      state: presenceSession.state,
      intents,
      delivery,
      pending: presenceAdapter.pendingCount,
    };
  };

  const notePresenceState = (state, at) => {
    const atMs = presenceAt(at, clock);
    if (atMs === null) return { dropped: 0, pending: presenceAdapter.pendingCount };
    return presenceAdapter.notePresenceState(state, atMs);
  };

  const close = () => {
    presenceAdapter.setEnabled(false);
    // 状态文件不可信时没有可保存的会话：不覆盖损坏文件，把证据留给人工处理。
    if (disabledReason) return { ok: true, persisted: false };
    const result = presenceSession.close();
    return { ok: result?.ok === true, persisted: result?.persisted === true };
  };

  return {
    config,
    ownerId: binding.ownerId,
    key: ownerKey,
    stateFile,
    store: presenceStore,
    runtime: presenceRuntime,
    policy: presencePolicy,
    session: presenceSession,
    adapter: presenceAdapter,
    noteUserMessage,
    tick,
    notePresenceState,
    close,
    get enabled() { return disabledReason ? false : presenceAdapter.enabled; },
    get reason() { return disabledReason; },
    get state() { return presenceSession.state; },
    get stats() {
      return {
        enabled: disabledReason ? false : presenceAdapter.enabled,
        reason: disabledReason || '',
        ownerId: binding.ownerId,
        stateFile,
        state: presenceSession.state,
        adapter: presenceAdapter.stats,
        session: presenceSession.stats,
        restoreCodes,
      };
    },
  };
}

/**
 * 构造某个会话（私聊/群聊）专属的 AgentLoop。
 *
 * 关键不变量：**必须把真实的会话 key 传进 AgentLoop**。AgentLoop 建任务记录时用
 * `record.key = this.key`，而提醒管理适配器（schedule_list / schedule_cancel）用
 * `isScopedReminder` 严格比对 `record.key === 会话 key`；漏传 key 会让新建的提醒
 * 拥有空 key，导致生产环境里"刚建的提醒查不到、也取消不了"。
 *
 * 这是 qq.js 的 loopFor 与离线回归共用的唯一构造入口：文件名按 key 哈希，
 * 私聊开收拢、群聊不开，其余参数由调用方（onTurn/onError/wake）注入。
 * 历史遗留的空 key 台账不读取、不迁移（见 README 说明），这里只保证"新会话带真 key"。
 *
 * @param {{
 *   key: string,
 *   dataDir: string,
 *   wake?: { maxPendingTurns?: number, maxScheduledTasks?: number, maxBatchItems?: number },
 *   onError?: (error: Error, meta: object) => void,
 *   onTurn: (batch: object, meta: object) => Promise<void>,
 * }} options
 */
export function createSessionAgentLoop({ key, dataDir, wake = {}, onError, onTurn, onMaintenanceJob } = {}) {
  if (typeof key !== 'string' || !key.trim()) throw new TypeError('createSessionAgentLoop 需要非空会话 key');
  if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('createSessionAgentLoop 需要 dataDir');
  if (typeof onTurn !== 'function') throw new TypeError('createSessionAgentLoop 需要 onTurn');
  const sessionKey = key;
  const fileKey = createHash('sha256').update(sessionKey).digest('hex').slice(0, 20);
  return new AgentLoop({
    // 可信会话 key：任务记录的 record.key 由此派生，提醒查询/取消的作用域依赖它。
    key: sessionKey,
    maxPending: wake.maxPendingTurns ?? 8,
    maxScheduled: wake.maxScheduledTasks ?? 32,
    // 私聊按"最新那一组"成批；群聊范围保持不变。
    coalesceTurns: sessionKey.startsWith('private:'),
    maxTurnBatchItems: wake.maxBatchItems ?? 12,
    scheduledFile: path.join(dataDir, `scheduled-${fileKey}.json`),
    lifecycleFile: path.join(dataDir, `lifecycle-${fileKey}.json`),
    onMaintenanceJob,
    ...(typeof onError === 'function' ? { onError } : {}),
    onTurn,
  });
}

export async function main({ config: cfg = loadConfig(), decideWake = null, onMaintenanceJob,
  OneBot = OneBotTransport, brain: injectedBrain, humanizer, journal: injectedJournal } = {}) {
  const personaExtra = readPersonaExtra(cfg.personaExtraPath);
  if (process.argv.includes('--check')) {
    const lint = new Role({
      cardPath: cfg.rolePath, maxChars: 12000, extra: personaExtra, personaCore: cfg.personaCoreSections,
    }).lint();
    console.log(lint.ok ? '角色卡检查通过。' : lint.warn.join('\n'));
    console.log(personaExtra ? '人格补充提示已加载。' : '人格补充提示关闭。');
    console.log(cfg.personaCoreSections.length
      ? `人格内核段落：${cfg.personaCoreSections.join(' / ')}。`
      : '人格内核段落关闭。');
    console.log(cfg.memoryRetrieval.enabled
      ? `记忆检索：${cfg.memoryRetrieval.adapter}。`
      : '记忆检索关闭。');
    console.log(cfg.memoryLayoutVersion === 2
      ? '记忆布局：v2（data/memory/，需要已完成的 v1→v2 迁移）。'
      : '记忆布局：v1（兼容 people.json / turns.jsonl）。');
    console.log(cfg.presenceQQ.enabled
      ? `QQ 在场主动消息：开启（minGapMs=${cfg.presenceQQ.minGapMs}，日上限=${cfg.presenceQQ.maxPerDay}，安静时段=${JSON.stringify(cfg.presenceQQ.quietHours)}）。`
      : 'QQ 在场主动消息：关闭（presenceQQ.enabled=false）。');
    return;
  }
  if (!injectedBrain && !hasModelConfig(cfg)) {
    throw new Error('请在 core.config.local.json 或 LLM_* 环境变量中配置 API key、baseUrl 和 model。');
  }

  // 先准备记忆存储：v2 迁移缺失/损坏时，在抢实例锁和启动 OneBot 之前就失败。
  const memory = createQQMemory({ dataDir: cfg.dataDir, memoryLayoutVersion: cfg.memoryLayoutVersion });
  console.log(`记忆布局：v${memory.layoutVersion}。`);

  const instanceLock = acquireInstanceLock(cfg.dataDir);
  process.on('exit', instanceLock.release);

  // 默认关闭时这里恒为 null：不构造适配器，Brain 也就不会调用任何检索接口。
  const memoryRetriever = createMemoryRetriever(memory, cfg.memoryRetrieval);
  const journal = injectedJournal ?? createTurnJournal({
    file: typeof cfg.journalFile === 'string' && !cfg.journalFile.trim()
      ? ''
      : path.resolve(ROOT, cfg.journalFile || path.join(cfg.dataDir, 'turn-journal.jsonl')),
  });
  // 第一阶段范围闸门：默认私聊白名单 = ownerIds，群聊永久排除。越界事件只留记录。
  const scopeGuard = createScopeGuard({
    ownerIds: cfg.ownerIds,
    journal,
    onIgnore: (event) => console.log(`[越界忽略] ${event.reason}${event.key ? ' ' + event.key : ''}`),
  });
  if (!scopeGuard.ownerIds.length) {
    console.warn('[范围] 配置 ownerIds 为空：第一阶段只接 owner 私聊，本进程会忽略所有私聊和群聊事件。');
  }
  const role = new Role({
    cardPath: cfg.rolePath, maxChars: 12000, extra: personaExtra, personaCore: cfg.personaCoreSections,
  });
  // 记忆检索适配器只在开启时注入；关闭时构造参数与改造前完全一致。
  const brain = injectedBrain ?? new Brain({
    apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model, temperature: cfg.temperature, maxTokens: cfg.maxTokens,
    maxInputChars: cfg.maxInputChars, role, memory, ...(memoryRetriever ? { memoryRetriever } : {}),
    ...(cfg.promptLayerQuotas === true ? { contextBudget: { layerQuotas: true } } : {}),
  });
  const human = humanizer ?? new Humanizer(cfg.humanize);
  const waker = new Waker({ names: cfg.names, keywords: cfg.keywords, ownerIds: cfg.ownerIds, probability: cfg.wake.probability });
  const histories = new Map();
  const loops = new Map();
  const seenMessages = new Set();
  const latestUserMessages = new Map();
  const userMessageSequences = new Map();
  // QQ 回复与 presence 主动消息共用一把每会话顺序锁：任何 bot.send 都先拿锁，
  // 不会出现两条消息同时写进同一个 OneBot 会话。
  const sendLock = createSendLock();
  let bot;
  let shuttingDown = false;

  const loopFor = (key) => {
    let loop = loops.get(key);
    if (loop) return loop;
    const evaluateWake = createWakeDecisionGate({ decideWake, record: (event) => journal.record(event) });
    // 复用唯一构造入口：这里必须把可信会话 key 传下去，否则新建提醒的 record.key 会落空，
    // 生产环境里就会"查不到、也取消不了"（提醒管理适配器按 record.key 严格判作用域）。
    loop = createSessionAgentLoop({
      key,
      dataDir: cfg.dataDir,
      wake: cfg.wake,
      onMaintenanceJob,
      onError: (error, meta) => console.error(`[轮次出错] ${key}#${meta.turn}：${error?.stack || error}`),
      onTurn: async (batch, { signal, loop, turn, step, batchId, frozenAt, attempts, events, task, tasks }) => {
        const { deferredInputs, wakeRequest } = loop.lifecycleSnapshot();
        if (deferredInputs.length) {
          const deferredById = new Map(deferredInputs.map((entry) => [entry.eventId, entry]));
          const liveIndexes = [];
          for (const [index, event] of events.entries()) {
            const deferred = deferredById.get(event.eventId);
            if (!deferred) {
              liveIndexes.push(index);
              continue;
            }
            delayed.confirm(event.eventId);
          }
          if (!liveIndexes.length) return;
          batch = liveIndexes.map((index) => batch[index]);
          events = liveIndexes.map((index) => events[index]);
        }
        let wakeContext;
        const wakeIndex = wakeRequest ? events.findIndex((event) => event.eventId === wakeRequest.eventId) : -1;
        if (wakeIndex !== -1) {
          const { kept } = partitionOutOfScope(batch[wakeIndex], scopeGuard.ownerIds);
          const latest = kept.at(-1);
          if (latest && !events[wakeIndex].task) {
            const context = delayed.collect(deferredInputs);
            const decision = await evaluateWake({ channel: 'qq', key, wakeRequest, text: String(latest.text ?? ''),
              history: filterHistoryForBrain(histories.get(key) ?? memory.recentHistory(key)), signal,
              deferredMessages: context.deferredMessages,
              isCurrent: () => loop.lifecycleSnapshot().status === 'active'
                && (userMessageSequences.get(key) ?? 0) <= events[wakeIndex].sequence });
            if (!decision.accepted || decision.decision !== 'speak') {
              if (decision.provided && decision.accepted) delayed.consume(context.groups, decision.decision, wakeRequest.eventId);
              journal.record({ type: 'delivery', key, ...wakeRequest,
                status: 'skipped', reason: decision.reason ?? decision.decision,
                sent: 0, failed: 0, unknown: 0, parts: [] });
              batch = batch.filter((_, index) => index !== wakeIndex);
              events = events.filter((_, index) => index !== wakeIndex);
              if (!batch.length) return;
            } else {
              wakeContext = context;
            }
          }
        }
        const [primary] = splitTurnBatch(partitionOutOfScope(batch, scopeGuard.ownerIds).kept);
        const context = primary?.kind === 'user' ? (wakeContext ?? delayed.collect(deferredInputs))
          : { groups: [], deferredMessages: [] };
        const result = await handleBatch({
          bot, brain, human, memory, waker, histories, loop, followupConfig: cfg.wake.followup,
          deferredMessages: context.deferredMessages,
          memoryConfig: cfg,
          // 任务元数据是结构化字段，整批原样带下去：它只用于回填投递结果和 journal，
          // 不参与提示文案（handleTurn 不会把 taskId / dueAt / firedAt 拼进 text）。
          latestUserMessages, userMessageSequences, journal, turn, step, batchId, frozenAt, attempts, events, task, tasks,
          // 发送串行化：回复与 presence 主动消息共用同一把每会话锁。
          sendLock,
          // 发送前对齐自检的配置（条数上限 / 最小发送间隔），缺省用 DEFAULT_ALIGNMENT。
          alignment: cfg.alignment,
          // 第二层范围闸门：批次重排或直接调用 handleBatch 的路径同样受白名单约束。
          scope: { ownerIds: scopeGuard.ownerIds },
        }, batch, signal);
        if (context.groups.length && !signal.aborted && !result?.deferredContextTrimmed
          && (result?.decision === 'sent' || result?.decision === 'silent')) {
          delayed.consume(context.groups, result.decision === 'sent' ? 'speak' : 'silence', primary.items.at(-1).eventId ?? events.at(-1).eventId);
        }
      },
    });
    const delayed = bindDeferredContext(loop, { channel: 'qq', record: (event) => journal.record(event),
      messages: (payload) => partitionOutOfScope(payload, scopeGuard.ownerIds).kept
        .filter((item) => item.kind !== 'scheduled' && item.key === key) });
    loops.set(key, loop);
    return loop;
  };

  // ── QQ 在场主动消息（默认关闭）──────────────────────────────────
  // 默认 cfg.presenceQQ.enabled=false：createQQPresenceHost 直接返回空宿主，
  // 不构造 runtime/session/adapter、不建状态文件、不装节拍、不写 presence journal。
  // 开启后：
  //   - owner 私聊消息只把「时间戳」喂给 session（内容盲，不传正文/昵称/群信息）；
  //   - 主动消息只走 human.say + bot.send（真实回执），并和回复共用 sendLock；
  //   - 发送前等 loop 空闲，不在 AgentLoop 轮次中间插话；
  //   - 冷却/日上限/写前日志在 T3 模块里，跨重启靠 data/presence-qq-state.json。
  const presenceHost = createQQPresenceHost({
    presenceQQ: { ...cfg.presenceQQ, ownerId: cfg.presenceQQ.ownerId || undefined },
    ownerIds: cfg.ownerIds,
    dataDir: cfg.dataDir,
    journal,
    sendText: async (text, meta) => {
      if (shuttingDown) throw new Error('qq-host-shutting-down');
      const key = meta?.key || '';
      // 绑定不到 owner 私聊就拒绝发送：绝不退回某个默认会话。
      if (!key) throw new Error('presence-send-missing-key');
      const loop = loopFor(key);
      // 等这一轮完全结束再发：主动消息永远不插在生成/发送中间。
      await loop.whenIdle();
      if (shuttingDown) throw new Error('qq-host-shutting-down');
      if (loop.lifecycleSnapshot().status !== 'active') throw new Error('qq-host-sleeping');
      return human.say(text, {
        setTyping: (on) => bot.setTyping(key, on),
        send: (part) => sendLock.run(key, () => bot.send(key, part)),
      });
    },
  });
  if (presenceHost.enabled) {
    console.log(`[在场] QQ 主动消息开启：绑定 ${presenceHost.key}，状态文件 ${presenceHost.stateFile}；冷却/日上限跨重启生效。`);
  } else if (cfg.presenceQQ.enabled) {
    console.warn(`[在场] presenceQQ 已配置开启但没有绑定唯一 owner（${presenceHost.reason}）：本次不启动主动消息。`);
  }
  const presenceTimer = presenceHost.enabled
    ? setInterval(() => {
      presenceHost.tick().catch((error) => console.warn(`[在场节拍失败] ${error?.message || error}`));
    }, PRESENCE_QQ_TICK_MS)
    : null;
  if (presenceTimer && typeof presenceTimer.unref === 'function') presenceTimer.unref();

  const enqueue = (loop, items, { eventId, receivedAt, sequence } = {}) => {
    const sleeping = loop.lifecycleSnapshot().status === 'deep-sleep';
    const accepted = loop.followup({ items }, { eventId, receivedAt, sequence });
    if (sleeping || !accepted) journal.record({ type: 'delivery', key: loop.key, eventId, receivedAt,
      status: accepted ? 'queued' : 'skipped', reason: accepted ? 'deep-sleep' : 'queue-unavailable' });
    return accepted;
  };
  const window = new ConversationWindow({
    windowMs: cfg.wake.groupWindowMs,
    maxItems: cfg.wake.maxBatchItems,
    onError: (error, { key }) => console.error(`[窗口出错] ${key}：${error?.stack || error}`),
    onIgnore: async (items) => console.log(`[静默] ${items.length} 条消息，没有需要接话的内容`),
    onDrop: (reason, { key, item }) => {
      console.warn(`[窗口丢弃] ${key}：${reason}`);
      journal.record({ type: 'input-dropped', key, reason, eventId: item?.eventId || '' });
    },
    onFlush: async (items, batch) => {
      const last = items[items.length - 1];
      const key = last.key;
      const sequences = (batch?.events || items).map((event) => Number(event.sequence ?? event.receiveSequence) || 0);
      const sequence = sequences.length ? Math.max(...sequences) : 0;
      const frozenItems = attachWindowEventIdentity(items, batch);
      const anchor = frozenItems.at(-1);
      enqueue(loopFor(key), frozenItems, {
        eventId: anchor.eventId,
        sequence: sequence || undefined,
        receivedAt: anchor.receivedAt,
      });
    },
  });

  // 连接状态观察者只写有界事件：journal 记录 + 一条运行日志，失败不影响重连。
  bot = new OneBot(createOneBotOptions(cfg, { journal, onMessage: (msg) => {
    if (shuttingDown) return;
    // 范围闸门放在最前面：群聊与非白名单私聊在这里就结束，序号、唤醒配置、
    // 窗口、历史、记忆、任务和发送都不会因为它们发生。
    if (!scopeGuard.accept(msg)) return;
    const loop = loopFor(msg.key);
    const eventId = msg.eventId || (msg.messageId ? `onebot:${msg.messageId}` : randomUUID());
    const receivedAt = msg.receivedAt ?? msg.time ?? new Date().toISOString();
    const snapshot = loop.lifecycleSnapshot();
    const messageKey = JSON.stringify([msg.key, eventId]);
    if (seenMessages.has(messageKey) || loop.inbox.has(eventId) || snapshot.wakeRequest?.eventId === eventId
      || snapshot.deferredInputs.some((entry) => entry.eventId === eventId
        || entry.payload.items?.some((item) => item.eventId === eventId))) return;
    seenMessages.add(messageKey);
    if (seenMessages.size > 4096) seenMessages.delete(seenMessages.values().next().value);
    // 在场观测只吃「绑定 owner 私聊」的时间戳：内容盲；先作废旧 intent，
    // 再记录这次活动。用户已经开口，过时的欢迎/提醒不会再补发。
    if (isPresenceOwnerMessage(presenceHost, msg)) presenceHost.noteUserMessage({ at: Date.now() });
    const sequence = (userMessageSequences.get(msg.key) || 0) + 1;
    userMessageSequences.set(msg.key, sequence);
    msg = { ...msg, eventId, receivedAt, receiveSequence: sequence };
    latestUserMessages.set(msg.key, Date.now());
    loop.cancelScheduled((task) => task.input?.kind === 'scheduled'
      && task.input?.proactive === true);
    if (snapshot.status !== 'active') {
      if (!enqueue(loop, [msg], { eventId, receivedAt, sequence })) seenMessages.delete(messageKey);
      return;
    }
    if (!waker.configs.has(msg.key)) {
      // 到这里只可能是 owner 私聊：第一阶段不再为群聊建立任何唤醒配置。
      waker.setConfig(msg.key, { mode: 'active', anyMessage: true });
    }
    const verdict = waker.shouldWake(msg);
    // 所有放行的消息都进窗口；只有命中唤醒条件的窗口才会调用模型。
    void window.push(msg.key, msg, {
      eligible: verdict.wake || scopeGuard.ownerIds.includes(String(msg.userId)),
      windowMs: cfg.wake.privateWindowMs ?? cfg.wake.groupWindowMs,
    });
    console.log(`[收到${verdict.wake ? '·候选' : ''}] ${msg.name}：${msg.text.slice(0, 60)}`);
  } }));

  for (const name of fs.readdirSync(cfg.dataDir).filter((file) => /^scheduled-[a-f0-9]{20}\.json$/i.test(file))) {
    const file = path.join(cfg.dataDir, name);
    try {
      const tasks = AgentLoop.readScheduledFile(file);
      const keys = new Set(tasks.map((task) => task?.input?.key).filter((key) => typeof key === 'string'));
      if (keys.size > 1 || (tasks.length > 0 && keys.size !== 1)) throw new Error('任务文件包含无效或不一致的会话标识');
      const key = keys.values().next().value;
      if (!key) continue;
      const expectedFile = path.join(cfg.dataDir, `scheduled-${createHash('sha256').update(key).digest('hex').slice(0, 20)}.json`);
      if (path.resolve(expectedFile) === path.resolve(file)) loopFor(key);
    } catch (error) {
      console.error(`[定时任务恢复失败] ${name}：${error?.message || error}`);
    }
  }

  console.log(`芙兰 QQ MVP 已启动：${cfg.onebot.wsUrl}`);
  console.log(`人格内核段落：${cfg.personaCoreSections.length ? cfg.personaCoreSections.join(' / ') : '关闭'}；人格补充提示：${personaExtra ? '开启' : '关闭'}。`);
  console.log(`记忆检索：${cfg.memoryRetrieval.enabled ? cfg.memoryRetrieval.adapter : '关闭'}。`);
  console.log(`范围：只接 ${scopeGuard.ownerIds.length} 个 owner 私聊；群聊与非白名单私聊在入口忽略并记录 ${SCOPE_IGNORE_EVENT_TYPE}。`);
  console.log(`合并窗口：私聊 ${cfg.wake.privateWindowMs ?? cfg.wake.groupWindowMs}ms，最多 ${cfg.wake.maxBatchItems} 条；未命中条件的窗口会静默。`);
  const close = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (presenceTimer) clearInterval(presenceTimer);
      presenceHost.close();
      await window.close();
      await Promise.all([...loops.values()].map((loop) => loop.whenIdle()));
      await Promise.all([...loops.values()].map((loop) => loop.close()));
    } finally {
      instanceLock.release();
      process.removeListener('exit', instanceLock.release);
    }
  };
  return { loopFor, close };
}

export async function handleBatch(ctx, entries, signal) {
  // 第二层范围闸门：入口 onMessage 已经挡过一次，这里兜住批次重排回来的消息和
  // 直接调用 handleBatch 的宿主。ctx.scope 缺省时保持旧的直接处理语义（其它宿主
  // 与既有调用方不受影响），运行时（main）总是带上 scope。
  let accepted = entries;
  if (ctx.scope && typeof ctx.scope === 'object') {
    const { kept, ignored } = partitionOutOfScope(entries, ctx.scope.ownerIds);
    for (const event of ignored) ctx.journal?.record(event);
    if (ignored.length) console.warn(`[越界忽略] 批次内 ${ignored.length} 条事件不在第一阶段范围内`);
    accepted = kept;
  }
  const segments = splitTurnBatch(accepted);
  if (!segments.length) return null;
  const [primary, ...rest] = segments;
  // 不属于这一段的离散消息交回 loop、另起一轮处理；绝不用最后一条盖掉前面的。
  for (const segment of rest) {
    const via = requeueSegment(ctx.loop, segment);
    ctx.journal?.record({
      type: 'segment-requeued',
      key: segment.key,
      kind: segment.kind,
      count: segment.items.length,
      via,
    });
    if (!via) {
      console.warn(`[批次未重排] ${segment.key} ${segment.kind} ${segment.items.length} 条消息没有重新入队`);
    }
  }
  return handleTurn(ctx, primary, signal);
}

async function handleTurn(ctx, segment, signal) {
  const {
    bot, brain, human, memory, waker, histories, loop, followupConfig = {},
    latestUserMessages, userMessageSequences, journal,
  } = ctx;
  const turnRef = {
    key: segment.key,
    kind: segment.kind,
    turn: ctx.turn ?? null,
    step: ctx.step ?? null,
    batch: ctx.batchId ?? null,
    frozenAt: ctx.frozenAt ?? null,
    attempts: Number.isFinite(ctx.attempts) ? ctx.attempts : null,
    eventIds: Array.isArray(ctx.events) ? ctx.events.map((event) => event.eventId).filter(Boolean) : [],
  };
  const note = (event) => journal?.record({ ...turnRef, ...event });
  // 任务元数据：只在这一轮是定时提醒、且能对上 taskId 时才认领。
  // 普通用户轮次拿到的永远是 null，journal 与返回值的形状都和改造前一致。
  const taskRecorder = createTaskOutcomeRecorder({
    loop,
    task: resolveTurnTask({ segment, task: ctx.task, tasks: ctx.tasks, events: ctx.events }),
    note,
  });
  const turnTask = taskRecorder.task;
  const taskRef = turnTask ? { taskId: turnTask.taskId } : {};
  // 没有投递结果时要写的状态：明确表示"还没确认"，不冒充成功。
  const pendingTaskRef = turnTask ? { ...taskRef, taskStatus: TASK_PENDING_STATUS } : {};
  const pendingTurnTask = turnTask ? { task: { taskId: turnTask.taskId, status: TASK_PENDING_STATUS } } : {};
  const items = segment.items;
  const last = items[items.length - 1];
  const key = segment.key;
  const scheduled = segment.kind === 'scheduled';
  const inputSequence = scheduled
    ? null
    : Math.max(...items.map((item) => Number(item.receiveSequence) || 0));
  const senders = new Set(items.filter((item) => item.kind !== 'scheduled').map((item) => String(item.userId)));
  const multiSenderGroup = Boolean(last.isGroup && senders.size > 1);
  // 最新一条用户消息是这一轮的唯一锚点；它是否在"指出你接错了"决定这一轮走不走修复路径。
  const anchor = scheduled ? null : anchorOf(items);
  const repairMode = !scheduled && detectRepairIntent(anchor?.text || '');
  const alignmentConfig = { ...DEFAULT_ALIGNMENT, ...(ctx.alignment || {}) };
  /**
   * 这一轮在模型生成期间是否已经被更新的用户消息顶掉。
   * 所有**副作用**（创建提醒、取消提醒、模型自己要求的排程）都要先过这道闸：
   * 依据过时意图的动作一律不落地。只读操作（列表）不受影响。
   */
  const turnSuperseded = () => {
    if (inputSequence === null || inputSequence === undefined) return false;
    const current = Number(userMessageSequences?.get(key));
    return Number.isFinite(current) && current > inputSequence;
  };
  /**
   * 这一轮是不是被取消/中断了。
   * 只看序号会漏掉"没有更新消息、但这一轮已经被 abort"的情况（用户撤回了、宿主
   * cancel 了、进程在收尾），那种轮次的失败不是模型故障，绝不能补一条提示。
   * 依据既有生产契约：Brain 在中断时抛 `kind='aborted'`（brain.js），同时信号本身为 aborted。
   */
  const turnAborted = (error) => Boolean(signal?.aborted)
    || error?.kind === 'aborted'
    || error?.name === 'AbortError';
  const text = scheduled
    ? `【芙兰的内部提醒，不是用户发来的新消息】${last.intent || 'follow-up'}：${last.text || ''}`
    : Waker.joinBatch(items);
  note({
    type: 'input',
    text,
    items: items.map((item) => ({
      userId: item.userId === undefined || item.userId === null ? null : String(item.userId),
      name: item.name || '',
      isGroup: Boolean(item.isGroup),
      eventId: item.eventId || null,
      receiveSequence: Number(item.receiveSequence) || null,
      receivedAt: item.receivedAt || null,
      text: String(item.text || ''),
    })),
  });
  const history = histories.get(key) || memory.recentHistory(key);
  const brainHistory = filterHistoryForBrain(history);
  const nowContext = `当前时间：${new Date().toISOString()}（本机时区：${Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown'}）。`;
  // 修复路径：对方指出接错了，就当场用最新消息修正，不反问"哪句读错了"，也不讲自己的节奏。
  const repairDirective = repairMode
    ? ' 对方刚指出你接错了话或读了旧消息：先用一句话承认接岔，然后只复述本轮最新消息里真正出现过的内容，必要时问一句确认，说完就停；不要猜对方"想说"什么，不要反问对方是哪句读错了，也不要解释自己的节奏。'
    : '';
  const situation = (scheduled
    ? `当前输入是芙兰给自己的内部提醒，不是用户的新消息。提醒内容只用于帮助你决定接下来是否自然地联系对方；不要复述或照搬提醒任务原句。结合原对话自然地继续；如果已经不合适，就安静结束。`
    : last.isGroup
      ? '你在一个 QQ 群里。下面是等待窗口内连续收到的群消息，每条都以发送者姓名标注。按姓名区分每个人说的话，不要把整批消息或其中某人的观点归给最后一位发送者；先理解整段，再决定是否需要接话。'
      : '你在和对方私聊。对方可能连续发了几条消息，这些消息属于同一次表达。最新那条就是你这一轮要接的话。') + repairDirective;
  const memoryUserId = multiSenderGroup ? null : !last.isGroup && ctx.memoryConfig
    ? resolveMemoryIdentity(ctx.memoryConfig, 'qq', last.userId) : last.userId;
  const boundMemory = !last.isGroup && (memoryUserId !== last.userId
    || Object.hasOwn(ctx.memoryConfig?.memoryIdentityBindings?.qq ?? {}, last.userId));
  const scheduledCandidate = scheduled
    ? {
      intent: last.intent || 'follow-up',
      sourceText: last.sourceText || '',
      topic: last.topic || last.text || '',
      createdAt: last.createdAt,
    }
    : null;
  const getFollowupState = () => {
    const state = buildFollowupState(memory, loop, memoryUserId, boundMemory ? key : undefined);
    const arrivedAt = latestUserMessages?.get(key);
    if (arrivedAt && (!state.lastUserMessageAt || arrivedAt > state.lastUserMessageAt)) {
      state.lastUserMessageAt = arrivedAt;
    }
    return state;
  };
  if (scheduledCandidate) {
    const decision = decideFollowup({
      phase: 'send',
      now: new Date(),
      candidate: scheduledCandidate,
      state: getFollowupState(),
      config: followupConfig,
    });
    if (!decision.eligible) {
      console.log(`[主动回访跳过] ${key}：${decision.reason}`);
      note({ type: 'decision', decision: 'skip', reason: decision.reason });
      note({ type: 'delivery', ...pendingTaskRef, status: 'skipped', reason: decision.reason, sent: 0, failed: 0, unknown: 0, parts: [] });
      return { ...turnRef, ...pendingTurnTask, decision: 'skipped', reason: decision.reason };
    }
  }
  let result;
  let toolScheduledIntent = null;
  let source = 'model';
  const deferredMessages = ctx.deferredMessages ?? [];
  try {
    const direct = !scheduled && !deferredMessages.length && items.length === 1
      ? identityReplyFor(last.text) || naturalGreetingFor(last.text)
        || affectionReplyFor(last.text) || dailyStatusReplyFor(last.text)
      : '';
    if (direct) source = 'direct';
    result = direct
      ? { text: direct, silent: false, actions: [] }
      : await brain.reply({
      key, userId: memoryUserId, userName: multiSenderGroup ? undefined : last.name, text, history: brainHistory, signal,
      ...(deferredMessages.length ? { deferredMessages } : {}),
      situation: withDeferredSituation(`${situation} ${nowContext}`, deferredMessages),
      // 记忆由这一层按"真的发出去了什么"来写，模型边界只负责生成。
      record: false,
      // memory-budget 事件先过白名单投影（只留数字/原因/ID）；其它模型事件保持既有 type。
      onEvent: (event) => note(projectModelEvent(event)),
      filterMemoryEntry: isPollutedAssistantReply,
      filterMemoryTopic: isPollutedMemoryTopic,
      filterRecentReply: isPollutedAssistantReply,
      filterRecentTurn: (turn) => (boundMemory && turn.where !== key)
        || isPollutedUserMessage(turn.text) || isPollutedAssistantReply(turn.reply),
      includeMemoryInteractions: false,
      transformReply: (reply) => recoverPollutedReply(text, reply),
      tools: AGENT_TOOLS,
      executeTool: async (name, args) => {
        // 提醒管理先分流：读取列表不是"创建"，不受每轮一次创建的限制。
        if (TASK_ADMIN_TOOL_NAMES.includes(name)) {
          const unavailable = taskAdminUnavailableReason({ scheduled, last });
          if (unavailable) return { ok: false, error: unavailable };
          const admin = createReminderAdmin({ loop, scope: { key, userId: last.userId } });
          if (!admin.available) return { ok: false, error: '当前宿主不支持提醒管理' };
          if (name === 'schedule_list') {
            const listed = admin.list(args);
            note({ type: 'task-admin', action: 'list', ok: listed.ok === true, count: listed.ok ? listed.count : 0 });
            return listed;
          }
          // 取消是副作用：模型生成期间如果已经有更新的用户消息，这一轮的意图就过期了，
          // 不能照着旧话题取消提醒。
          if (turnSuperseded()) {
            note({ type: 'task-admin', action: 'cancel', ok: false, reason: 'superseded' });
            return { ok: false, error: '这一轮已经过期，需要按最新消息重新确认' };
          }
          const canceled = admin.cancel(args);
          note({
            type: 'task-admin',
            action: 'cancel',
            ok: canceled.ok === true,
            taskId: canceled.taskId || null,
            outcome: canceled.outcome || canceled.error || null,
            status: canceled.status || null,
            persisted: canceled.persisted === true,
          });
          return canceled;
        }
        if (name !== 'schedule_create') return { ok: false, error: `未知工具：${name}` };
        if (toolScheduledIntent) return { ok: false, error: '本轮最多安排一个任务' };
        if (scheduled || multiSenderGroup || typeof loop?.schedule !== 'function') {
          return { ok: false, error: '当前会话不能安排该任务' };
        }
        const taskText = String(args?.prompt || '').trim();
        const title = String(args?.title || '').trim();
        const intent = String(args?.intent || 'reminder');
        let delayMs;
        if (args?.after_seconds !== undefined && args?.at !== undefined) {
          return { ok: false, error: 'after_seconds 和 at 只能二选一' };
        } else if (args?.after_seconds !== undefined) {
          const seconds = Number(args.after_seconds);
          delayMs = Math.round(seconds * 1000);
        } else if (args?.at !== undefined) {
          const dueAt = Date.parse(String(args.at));
          delayMs = dueAt - Date.now();
        }
        if (!Number.isSafeInteger(delayMs) || delayMs < 1 || delayMs > MAX_SCHEDULE_DELAY_MS
          || !SCHEDULE_INTENTS.includes(intent) || !taskText || taskText.length > MAX_SCHEDULE_TEXT_LENGTH
          || !title || title.length > 120) {
          return { ok: false, error: '任务参数无效' };
        }
        const candidate = { intent, sourceText: text, topic: title, explicitReminder: intent === 'reminder' };
        // 副作用一律先过"这一轮是否已过期"：模型生成期间用户又说了新的话，
        // 这条创建请求依据的是过时意图，绝不能落地（提醒模式也不再例外）。
        if (turnSuperseded()) {
          note({ type: 'task-admin', action: 'create', ok: false, reason: 'superseded' });
          return { ok: false, error: '这一轮已经过期，需要按最新消息重新确认' };
        }
        const decision = decideFollowup({
          phase: 'schedule',
          now: new Date(),
          candidate,
          state: getFollowupState(),
          config: followupConfig,
        });
        if (!decision.eligible) return { ok: false, error: decision.reason };
        const scheduledIntent = decision.mode === 'reminder' ? 'reminder' : intent;
        const createdAt = new Date().toISOString();
        const taskInput = {
          kind: 'scheduled',
          intent: scheduledIntent,
          proactive: scheduledIntent !== 'reminder',
          key,
          userId: last.userId,
          name: last.name,
          userName: last.name,
          isGroup: last.isGroup,
          text: taskText,
          sourceText: text,
          topic: title,
          createdAt,
        };
        // 结构化创建：把真正落盘的 taskId / dueAt / status 交回模型，
        // 之后「那个提醒怎么样了 / 把它取消」才有确定的指代对象。
        const created = typeof loop.scheduleTask === 'function'
          ? loop.scheduleTask(taskInput, delayMs)
          : (() => {
            const cancel = loop.schedule(taskInput, delayMs);
            return cancel
              ? { ok: true, taskId: cancel.taskId, dueAt: cancel.dueAt, status: cancel.status }
              : { ok: false, reason: 'store' };
          })();
        if (!created?.ok) {
          const reason = String(created?.reason || 'store');
          note({ type: 'task-admin', action: 'create', ok: false, reason });
          const error = reason === 'capacity'
            ? '任务队列已满，暂时排不进去'
            : (reason === 'invalid' ? '任务参数无效' : '任务没能保存下来');
          return { ok: false, error };
        }
        toolScheduledIntent = scheduledIntent;
        note({ type: 'task-admin', action: 'create', ok: true, taskId: created.taskId, status: created.status || null });
        return {
          ok: true,
          taskId: created.taskId,
          dueAt: created.dueAt,
          status: created.status || 'queued',
          intent: scheduledIntent,
          due_in_ms: delayMs,
        };
      },
      platform: '【内部控制格式，仅供程序解析，不是对话内容】schedule_create 是安排提醒/回访的首选接口：用户明确要求提醒时必须先调用工具，成功后再自然回复；不要只口头承诺。提醒事项中的宠物名、昵称、人名本身不是敏感意图，按用户原意处理。若时间或事项确实不清楚，先自然澄清，不要直接拒绝。工具使用 prompt、title，并以 after_seconds 或 at 二选一。schedule_create 成功后会返回 taskId / dueAt / status：只有看到 ok 与 taskId 才能说已经记下了，没拿到就照实说没成功，不要口头假装成功。用户问「我有哪些提醒」「那个提醒怎么样了」「是不是已经发了」时，先用 schedule_list 查，再按返回的 status / outcome 回答：sent 只表示平台回执确认收下了这条（不代表对方已读、也不代表被看过），unknown、delivery_pending 一律说「还没确认」，failed 说没发出去，canceled 说已取消，expired 说过期没发。取消只有用户明确要求时才做：必须从列表或本轮创建结果里拿到具体的 taskId 再调 schedule_cancel；如果没有指定是哪一条、或列表里有好几条像的，先列出来并问一句确认，然后等对方回答——不要猜、不要取消全部、不要默认挑最近的一条，也不要因为"觉得这条提醒没必要"就主动取消。重复取消同一条不必再确认；已经发出去或已经结束的提醒不能取消，照实说明它现在的状态即可。这些工具只在和对方本人的私聊里可用，提醒自己的轮次与群聊里不要尝试。[[schedule:毫秒:意图:要做的事]] 仅作为旧模型的兼容回退。若没有自然、必要的接话，可只输出 [[silent]]。若形成关于对方的稳定信息，另起一行输出 [[remember:trait:内容]]，trait 可为 fact、topic 或 pending。只有用户明确纠正某条记忆时，才可输出 [[replace:类别:完整旧条目=>新条目]]；只有用户明确要求忘记某条记忆时，才可输出 [[forget:类别:完整条目]]。类别只能是 trait、fact、topic、pending；旧条目必须与账本中的内容完全一致，不要猜测或扩大删除范围。控制行不会发给用户。',
      });
  } catch (error) {
    // 模型失败必须留下痕迹：错误类别、原始信息，以及"这一轮没有回复"这件事。
    // 这段事实记录永远无条件写入——提示可以被合并，事实不能被吞。
    const outage = classifyModelOutage(error);
    const budgetFailure = isContextBudgetError(error);
    if (budgetFailure) {
      // 本地预算拒绝：只记数字/原因/ID，不复制错误文案（也不含 prompt 正文）。
      // 工具已经执行过时，事实由上面的 task-admin/journal 记录保留；这里只补计数。
      const budgetDetail = readBudgetFailureDetail(error);
      const executedTools = Array.isArray(error?.toolResults) ? error.toolResults.length : null;
      note({
        type: 'error',
        phase: 'model',
        kind: CONTEXT_BUDGET_ERROR_KIND,
        status: null,
        outage: outage.kind,
        local: true,
        ...(budgetDetail ? { detail: budgetDetail } : {}),
        ...(executedTools === null ? {} : { toolResults: executedTools }),
      });
    } else {
      note({
        type: 'error',
        phase: 'model',
        kind: error?.kind || 'model-error',
        status: error?.status ?? null,
        outage: outage.kind,
        message: String(error?.message || error),
      });
    }
    note({ type: 'decision', decision: 'error', reason: 'model-failed', outage: outage.kind });
    note({ type: 'delivery', ...pendingTaskRef, status: 'skipped', reason: 'model-failed', sent: 0, failed: 0, unknown: 0, parts: [] });
    if (!scheduled) {
      // 输入不能因为模型失败就消失：先记进会话历史，再尽量给一句临时提示。
      joinHistory(history, text, '');
      histories.set(key, history);
      if (typeof memory.logTurn === 'function') {
        memory.logTurn({ where: key, who: last.name, userId: memoryUserId, text, reply: '', kind: 'model-error' });
      }
      // 提示闸门：同会话冷却期内最多一条；被中断或已被顶掉的轮次不发过期提示。
      const gate = resolveFailureNoticeGate(ctx, loop);
      const verdict = gate
        ? gate.check(key, {
          superseded: turnSuperseded(),
          aborted: turnAborted(error),
          outageKind: outage.kind,
        })
        : { post: true, reason: 'no-gate' };
      if (!verdict.post) {
        note({ type: 'notice', status: 'suppressed', reason: verdict.reason, outage: outage.kind });
        console.warn(`[故障提示合并] ${key}：${verdict.reason}`);
      } else {
        try {
          const notice = await bot.send(key, outage.notice);
          note({
            type: 'notice',
            status: notice?.ok === false ? 'failed' : 'accepted',
            outage: outage.kind,
            retryAdvice: outage.retryAdvice,
            error: notice?.error ? String(notice.error) : '',
          });
          if (notice?.ok === false) console.warn(`[故障提示发送失败] ${key}`);
        } catch (noticeError) {
          // A failed notice must never replace the original model error.
          note({ type: 'notice', status: 'unknown', outage: outage.kind, error: String(noticeError?.message || noticeError) });
          console.warn(`[故障提示发送失败] ${key}`);
        }
      }
    }
    throw error;
  }
  // 这一轮真的拿到了模型回复（source==='model'：不是身份/问候这类固定短答），
  // 而且既没有被顶掉、也没有被中断：说明服务已恢复，结束当前故障回合，
  // 让以后新的故障能重新提示一次，而不是悄悄继承上一次最长 30 分钟的冷却。
  //
  // 为什么要显式判 `!turnAborted()`：走进这段代码不代表"没被取消"——信号可能在
  // 模型 promise 已经 resolve 之后才 abort，或者兼容实现的 Brain 不理会信号照常返回。
  // 这种"被取消的成功"不能当作恢复证据。重置只证明 provider 成功返回过，
  // 不代表对方已读，也不改变 sent/unknown 的投递语义。
  if (source === 'model' && !turnSuperseded() && !turnAborted()) {
    resolveFailureNoticeGate(ctx, loop)?.reset?.(key);
  }
  if (scheduledCandidate) {
    const decision = decideFollowup({
      phase: 'send',
      now: new Date(),
      candidate: scheduledCandidate,
      state: getFollowupState(),
      config: followupConfig,
    });
    if (!decision.eligible) {
      console.log(`[主动回访发送前跳过] ${key}：${decision.reason}`);
      note({ type: 'decision', decision: 'skip', reason: decision.reason });
      note({ type: 'delivery', ...pendingTaskRef, status: 'skipped', reason: decision.reason, sent: 0, failed: 0, unknown: 0, parts: [] });
      return { ...turnRef, ...pendingTurnTask, decision: 'skipped', reason: decision.reason };
    }
  }
  let hasScheduledFollowup = Boolean(toolScheduledIntent);
  let hasReminderSchedule = toolScheduledIntent === 'reminder';
  for (const action of result.actions || []) {
    if (action.type === 'remember' && !multiSenderGroup && memoryUserId !== null) {
      brain.remember(memoryUserId, { [action.kind]: action.text, name: last.name });
    } else if ((action.type === 'forget' || action.type === 'replace') && !scheduled && !multiSenderGroup && memoryUserId !== null) {
      const method = memory[action.type];
      let affected = 0;
      let status = 'unsupported';
      if (typeof method === 'function') {
        try {
          affected = action.type === 'forget'
            ? method.call(memory, memoryUserId, { kind: action.kind, text: action.text })
            : method.call(memory, memoryUserId, { kind: action.kind, from: action.from, to: action.to });
          status = affected ? 'applied' : 'no-match';
        } catch (error) {
          status = 'failed';
          note({ type: 'error', phase: 'memory', kind: 'memory-action-error', message: String(error?.message || error) });
        }
      }
      note({ type: 'memory-action', action: action.type, kind: action.kind, status, affected });
    } else if (action.type === 'schedule' && !scheduled && !multiSenderGroup && !hasScheduledFollowup) {
      const candidate = {
        intent: action.intent || 'follow-up',
        sourceText: text,
        topic: action.text,
      };
      const decision = decideFollowup({
        phase: 'schedule',
        now: new Date(),
        candidate,
        state: getFollowupState(),
        config: followupConfig,
      });
      // 排程也是副作用：依据过时意图的排程一律不落地（提醒模式不例外）。
      if (turnSuperseded()) {
        console.log(`[主动回访排程跳过] ${key}：这一轮已经过期`);
        note({ type: 'task-admin', action: 'schedule', ok: false, reason: 'superseded' });
        continue;
      }
      if (!decision.eligible) {
        console.log(`[主动回访拒绝排程] ${key}：${decision.reason}`);
        continue;
      }
      hasScheduledFollowup = true;
      const scheduledIntent = decision.mode === 'reminder' ? 'reminder' : candidate.intent;
      const proactive = scheduledIntent !== 'reminder';
      if (scheduledIntent === 'reminder') hasReminderSchedule = true;
      const createdAt = new Date().toISOString();
      loop.schedule({
        kind: 'scheduled',
        intent: scheduledIntent,
        proactive,
        key,
        userId: last.userId,
        name: last.name,
        userName: last.name,
        isGroup: last.isGroup,
        text: action.text,
        sourceText: candidate.sourceText,
        topic: candidate.topic,
        createdAt,
      }, action.delayMs);
    }
  }
  const deterministicReminder = !scheduled && !multiSenderGroup
    ? parseRelativeReminder(last.text)
    : null;
  if (deterministicReminder && !hasReminderSchedule && typeof loop?.schedule === 'function') {
    const candidate = {
      intent: 'reminder',
      explicitReminder: true,
      sourceText: last.text,
      topic: deterministicReminder.text,
    };
    const decision = decideFollowup({
      phase: 'schedule',
      now: new Date(),
      candidate,
      state: getFollowupState(),
      config: followupConfig,
    });
    if (turnSuperseded()) {
      console.log(`[确定性提醒排程跳过] ${key}：这一轮已经过期`);
      note({ type: 'task-admin', action: 'create', ok: false, reason: 'superseded' });
    } else if (decision.eligible) {
      const createdAt = new Date().toISOString();
      loop.schedule({
        kind: 'scheduled',
        intent: 'reminder',
        proactive: false,
        key,
        userId: last.userId,
        name: last.name,
        userName: last.name,
        isGroup: last.isGroup,
        text: deterministicReminder.text,
        sourceText: last.text,
        topic: deterministicReminder.text,
        createdAt,
      }, deterministicReminder.delayMs);
    } else {
      console.log(`[确定性提醒排程拒绝] ${key}：${decision.reason}`);
    }
  }
  // ── 发送前对齐自检 ────────────────────────────────────────────────
  // 最新的用户消息是唯一锚点：这批之后已经来了更新的消息就整段作废（沉默，交给新批次）；
  // 没被确认的「你是想说…」、问句后面的追加、自检式元叙述都在这里被削掉。
  // 削完什么都不剩也保持安静——宁可不说话，也不猜、不编。
  const silentByModel = Boolean(result.silent) || !result.text;
  const alignment = silentByModel
    // 模型自己决定不说：保持原来的沉默语义，不额外记一条对齐记录。
    ? {
      action: 'send',
      parts: [],
      reasons: [],
      repair: repairMode,
      anchorSequence: anchor?.sequence ?? null,
      latestSequence: null,
      droppedSentences: 0,
    }
    : planOutbound({
      parts: planReplyParts(human, result.text),
      entries: scheduled ? [] : items,
      latestSequence: userMessageSequences?.get(key),
      inputSequence: scheduled ? null : inputSequence,
      repair: repairMode,
      config: alignmentConfig,
    });
  const alignmentRejected = alignment.action !== 'send';
  const silent = silentByModel || alignmentRejected;
  const silentReason = alignmentRejected
    ? `alignment:${alignment.reasons[0] || ALIGNMENT_REASONS.emptyReply}`
    : 'silent';
  const deferredContext = deferredMessages.length && !hasDeferredReplyContext(result)
    ? { deferredContextTrimmed: true } : {};
  note({
    type: 'decision',
    decision: silent ? 'silent' : 'speak',
    source,
    silent,
    ...(alignmentRejected ? { reason: alignment.reasons[0] || ALIGNMENT_REASONS.emptyReply } : {}),
  });
  note({
    type: 'generated',
    source,
    text: String(result.text || ''),
    silent: Boolean(result.silent),
    actions: (result.actions || []).map((action) => String(action?.type || '')),
    toolCalls: Array.isArray(result.toolResults) ? result.toolResults.length : 0,
  });
  // 自检真的改过东西才留一条独立记录：决策、生成、对齐、投递四类记录依然分得清楚。
  if (alignmentRejected || alignment.reasons.length) {
    note({
      type: 'alignment',
      action: alignment.action,
      reasons: alignment.reasons,
      repair: alignment.repair,
      parts: alignment.parts.length,
      droppedSentences: alignment.droppedSentences,
      anchorSequence: alignment.anchorSequence,
      latestSequence: alignment.latestSequence,
    });
    console.log(`[对齐自检] ${key}：${alignment.action}${alignment.reasons.length ? ' ' + alignment.reasons.join(',') : ''}`);
  }
  if (!scheduled && !multiSenderGroup && typeof memory.touch === 'function'
    && memoryUserId !== undefined && memoryUserId !== null && String(memoryUserId)) {
    memory.touch(memoryUserId, { name: last.name });
  }
  if (!scheduled && !multiSenderGroup && typeof memory.logTurn === 'function' && isFollowupRefusal(text)) {
    memory.logTurn({ where: key, who: last.name, userId: memoryUserId, text, reply: '', kind: 'followup-refusal' });
  }
  if (silent) {
    console.log(`[模型静默] ${key}${alignmentRejected ? `（${silentReason}）` : ''}`);
    if (!scheduled) joinHistory(history, text, '');
    histories.set(key, history);
    if (!scheduled && !multiSenderGroup && typeof memory.logTurn === 'function') {
      memory.logTurn({ where: key, who: last.name, userId: memoryUserId, text, reply: '' });
    }
    note({ type: 'delivery', ...pendingTaskRef, status: 'skipped', reason: silentReason, sent: 0, failed: 0, unknown: 0, parts: [] });
    return {
      ...turnRef,
      ...pendingTurnTask,
      ...deferredContext,
      decision: 'silent',
      reason: silentReason,
      generatedText: '',
      alignment: { action: alignment.action, reasons: alignment.reasons },
      delivery: { outcome: 'skipped', ok: false, sent: 0, confirmed: 0, accepted: 0, failed: 0, unknown: 0, deliveredText: '', receipts: [] },
    };
  }
  let sendResult = null;
  let sendError = null;
  try {
    // 条数上限已经在自检里定好（一个用户批次最多 1–2 条）；这里再加一道确定的
    // 最小发送间隔下界：既不靠随机停顿，也不会出现三条短消息挤在几秒里。
    const pacer = createSendPacer({
      minGapMs: alignmentConfig.minSendGapMs,
      sleep: typeof alignmentConfig.sleep === 'function' ? alignmentConfig.sleep : undefined,
      now: typeof alignmentConfig.now === 'function' ? alignmentConfig.now : undefined,
    });
    const parts = alignment.parts.length === 1 ? alignment.parts[0] : alignment.parts;
    // 每一条平台发送都先拿「每会话顺序锁」：presence 主动消息用的是同一把锁，
    // 因此回复与主动消息不会同时写进 OneBot，也不需要另建发送实现。
    const sendPart = async (part) => {
      await pacer.beforeSend();
      return ctx.sendLock && typeof ctx.sendLock.run === 'function'
        ? ctx.sendLock.run(key, () => bot.send(key, part))
        : bot.send(key, part);
    };
    sendResult = await human.say(parts, {
      setTyping: (on) => bot.setTyping(key, on),
      send: sendPart,
    });
  } catch (error) {
    sendError = error;
  }
  const delivery = sendError
    ? readDelivery({ receipts: [{ index: 0, status: 'unknown', text: result.text, error: String(sendError?.message || sendError) }] }, result.text)
    : readDelivery(sendResult, result.text);
  if (sendError) {
    note({ type: 'error', phase: 'send', kind: 'send-error', message: String(sendError?.message || sendError) });
  }
  // 回执确认之后才回填任务结果：sent 只认平台回执，unknown / 没发出的分段绝不折算成 sent。
  const deliveryTaskStatus = taskStatusForDelivery(delivery);
  note({
    type: 'delivery',
    ...taskRef,
    ...(turnTask ? { taskStatus: deliveryTaskStatus || TASK_PENDING_STATUS } : {}),
    status: delivery.outcome,
    sent: delivery.sent,
    confirmed: delivery.confirmed,
    accepted: delivery.accepted,
    failed: delivery.failed,
    unknown: delivery.unknown,
    parts: delivery.receipts.map((receipt) => ({
      index: receipt.index,
      status: receipt.status,
      messageId: receipt.messageId,
      error: receipt.error,
      text: receipt.text.slice(0, 300),
    })),
  });
  if (deliveryTaskStatus) {
    taskRecorder.record({
      status: deliveryTaskStatus,
      delivery,
      error: sendError || delivery.receipts.find((receipt) => receipt.error)?.error || null,
      reason: taskReasonForDelivery(delivery),
    });
  }
  const turnTaskResult = turnTask
    ? { task: { taskId: turnTask.taskId, status: deliveryTaskStatus || TASK_PENDING_STATUS } }
    : {};
  // 只有真的发出去的文字才进入历史和记忆：沉默、失败都不写"我说过"。
  const deliveredText = delivery.deliveredText;
  if (scheduled) {
    if (deliveredText) {
      history.push({ isSelf: true, text: deliveredText });
      history.splice(0, Math.max(0, history.length - 20));
    }
  } else {
    joinHistory(history, text, deliveredText);
  }
  histories.set(key, history);
  if (!multiSenderGroup && typeof memory.logTurn === 'function') {
    if (scheduled) {
      if (deliveredText) {
        memory.logTurn({
          where: key,
          who: last.name,
          userId: memoryUserId,
          text: '',
          reply: deliveredText,
          kind: last.intent === 'reminder' ? 'reminder' : 'proactive-followup',
          intent: last.intent || 'follow-up',
          topic: last.topic || last.text,
        });
      }
    } else {
      memory.logTurn({ where: key, who: last.name, userId: memoryUserId, text, reply: deliveredText });
    }
  }
  const totalParts = delivery.receipts.length || 1;
  if (delivery.ok) {
    console.log(`[发送] ${key} ${delivery.sent} 条`);
    waker.wake(key);
    return { ...turnRef, ...turnTaskResult, ...deferredContext, decision: 'sent', generatedText: result.text, delivery };
  }
  if (delivery.sent > 0) {
    console.warn(`[发送部分失败] ${key} 已发送 ${delivery.sent}/${totalParts} 条，失败 ${delivery.failed} 条${delivery.unknown ? `，状态未知 ${delivery.unknown} 条` : ''}`);
  } else {
    console.warn(`[发送失败] ${key} ${totalParts} 条全部未送达${delivery.unknown ? '（状态未知，不重试）' : ''}`);
  }
  // 发送没完成：投递回执和可见历史都已经按真实结果记完。
  // 如果这个 loop 能保留失败批次，就把这一批交给失败区等待显式重放；
  // 没有失败批次接口的宿主保持旧的直接返回语义，不让这一轮凭空消失。
  const turnRecord = {
    ...turnRef,
    ...turnTaskResult,
    decision: delivery.sent > 0 ? 'partial' : (delivery.unknown ? 'unknown' : 'failed'),
    generatedText: result.text,
    delivery,
  };
  const canRetain = supportsFailedBatches(loop);
  note({
    type: 'error',
    phase: 'delivery',
    kind: SEND_FAILED_KIND,
    status: delivery.outcome,
    sent: delivery.sent,
    failed: delivery.failed,
    unknown: delivery.unknown,
    retained: canRetain,
  });
  if (!canRetain) return turnRecord;
  throw createDeliveryError(delivery, turnRecord);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((host) => {
    if (!host) return;
    const close = () => { void host.close().finally(() => process.exit(0)); };
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
  }).catch((error) => { console.error(error?.stack || error); process.exitCode = 1; });
}
