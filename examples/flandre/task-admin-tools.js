/**
 * 提醒管理适配器（task admin）：把「我有哪些提醒 / 那条提醒怎么样了 / 取消某条提醒」
 * 接到已有的 AgentLoop 任务生命周期接口上（scheduleTask / taskStates / cancelTask）。
 *
 * 这一层只做三件事，**不新增任何持久化**：
 * 1. 作用域：只认「当前这一轮私聊」的会话 key + 用户身份（由调用方从可信上下文传入，
 *    永远不从工具参数推导）。别的会话、主动回访、非提醒类任务一律看不见、也取消不了；
 * 2. 脱敏：只放行 taskId / title / intent / dueAt / status / 安全的 outcome 与 reason，
 *    绝不外泄会话 key、用户 id、昵称、原始输入、sourceText、投递回执、lastError、
 *    历史迁移记录或台账文件路径；
 * 3. 诚实：sent 只表示**平台回执确认**（平台收下了这条发送），不代表对方已读、也不代表
 *    内容被看过；unknown / delivery_pending 一律「未确认」，绝不折算成「已发送」。
 *    取消时只有 persisted === true 才算持久化成功：false 或 undefined 都如实报失败，
 *    并且这份"未确认"会跨"每轮新建"的适配器传递（见 DURABILITY_BY_LOOP），
 *    绝不因为内存里状态已经是 canceled 就谎称已持久化。不复活、不重发任何已取消/终态任务。
 *
 * 设计约束（来自 target-design §6B 与验收口径）：
 * - 列表有硬上限（默认 10，最多 20），排序稳定（活动任务按到期时间正序；历史按到期时间倒序）；
 * - 取消必须精确命中 taskId，不做「最近一条」这类隐式选择，也不提供批量取消；
 *   是否取消由用户明确要求、模型据此调用工具决定——这一层不做语义消歧，只做作用域与参数校验；
 * - 跨作用域 / 不存在的 id 一律返回同一个中性的「没找到」，不泄露是否存在。
 */
import { TASK_STATUSES, TERMINAL_TASK_STATUSES } from '../../packages/companion/src/agent-loop.js';

/** 模型可见的工具名（顺序稳定）。 */
export const TASK_ADMIN_TOOL_NAMES = Object.freeze(['schedule_list', 'schedule_cancel']);

/** 只处理「用户明确要求的提醒」这一类任务。 */
export const REMINDER_TASK_KIND = 'scheduled';
export const REMINDER_INTENT = 'reminder';

/** 列表上限：默认 10，最多 20。 */
export const REMINDER_LIST_DEFAULT_LIMIT = 10;
export const REMINDER_LIST_MAX_LIMIT = 20;

/**
 * 允许的 status 过滤值：两个分组 + 既有任务状态枚举（从 AgentLoop 的 TASK_STATUSES 派生，
 * 因此 created / queued / due 这些内部状态也能精确查询，且不会与核心枚举漂移）。
 */
export const REMINDER_STATUS_FILTERS = Object.freeze(['all', 'active', 'history', ...TASK_STATUSES]);

/** 模型可见的 outcome 词汇。 */
export const REMINDER_OUTCOMES = Object.freeze([
  'pending', 'in-progress', 'unconfirmed', 'acknowledged', 'partially-acknowledged',
  'failed', 'canceled', 'expired',
]);

/** 取消失败时的稳定错误码。 */
export const REMINDER_ADMIN_ERRORS = Object.freeze({
  unavailable: 'unavailable',
  taskIdRequired: 'task-id-required',
  invalidTaskId: 'invalid-task-id',
  notFound: 'not-found',
  notCancelable: 'not-cancelable',
  storeFailed: 'store-failed',
  invalidFilter: 'invalid-filter',
});

const TERMINAL_SET = new Set(TERMINAL_TASK_STATUSES);
// 已经触发过、结果尚未确认：不再是「可以取消的待触发提醒」。
const FIRED_SET = new Set(['processing', 'delivery_pending', 'unknown']);

/** 内部状态 → 模型可见 outcome。sent 只代表平台回执确认，不代表对方已读。 */
const OUTCOME_BY_STATUS = Object.freeze({
  created: 'pending',
  queued: 'pending',
  due: 'pending',
  pending: 'pending',
  processing: 'in-progress',
  delivery_pending: 'unconfirmed',
  unknown: 'unconfirmed',
  sent: 'acknowledged',
  partial: 'partially-acknowledged',
  failed: 'failed',
  canceled: 'canceled',
  expired: 'expired',
});

/**
 * 只放行已知的内部原因码，并翻成一句人话；不认识的码直接丢掉（不外泄内部诊断）。
 */
const SAFE_REASON_BY_CODE = Object.freeze({
  'canceled-by-user': '你取消的',
  'canceled-by-caller': '已取消',
  'canceled-by-predicate': '已取消',
  'overdue-beyond-window': '超过时限没发出去',
  'proactive-overdue': '超过时限没发出去',
  'due-beyond-max-delay': '时间设置超出允许范围',
  'restored-in-flight': '重启前已触发，结果未确认',
  'restored-unknown': '重启前结果未确认',
  'restored-pending': '重启前结果未确认',
  'turn-completed': '结果未确认',
  'turn-aborted': '结果未确认',
  'batch-failed': '结果未确认',
  'duplicate-fire-suppressed': '结果未确认',
  'duplicate-queue-entry': '结果未确认',
  'delivery-pending': '结果未确认',
  'send-failed': '发送失败',
  'outcome-recorded': '已记录结果',
});

/** 可以安全执行的取消前提：只有还没触发的活动任务。 */
const CANCELABLE_SET = new Set(['created', 'queued', 'due', 'pending']);

const MAX_TASK_ID_LENGTH = 128;
const MAX_TITLE_LENGTH = 120;

function trimText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** 到期时间的安全投影：非法/越界/损坏的时间一律返回 null，绝不抛错。 */
function isoOf(ms) {
  // null / undefined / 空串 不是"1970 年"，而是"没有可用时间"。
  if (ms === null || ms === undefined || ms === '') return null;
  const value = Number(ms);
  if (!Number.isFinite(value)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toISOString();
  } catch {
    // 超出 Date 可表示范围（例如 ±8.64e15 之外）时 toISOString 会抛 RangeError。
    return null;
  }
}

/** 作用域内的一条提醒任务：同会话 + 同用户 + 用户明确要求的提醒。 */
function isScopedReminder(record, scope) {
  if (!record || typeof record !== 'object') return false;
  if (String(record.key ?? '') !== scope.key) return false;
  const input = record.input;
  if (!input || typeof input !== 'object') return false;
  if (input.kind !== REMINDER_TASK_KIND) return false;
  if (input.intent !== REMINDER_INTENT) return false;
  if (input.proactive === true) return false;
  const userId = input.userId === undefined || input.userId === null ? '' : String(input.userId);
  return userId === scope.userId;
}

/**
 * 任务记录 → 模型可见的一条提醒（白名单字段）。
 *
 * - 标题只取用户当时给的提醒标题/主题（task.input.topic / title），且有长度上限；
 *   不再回退到 input.text / sourceText —— 那是原始输入内容，没必要也不应该外露；
 * - `acknowledged` 只表示平台回执确认收下（task status = sent），**不代表对方已读**，
 *   更不代表内容被看过；unknown / delivery_pending 永远是未确认。
 */
function projectReminder(record) {
  const status = String(record.status ?? '');
  const outcome = OUTCOME_BY_STATUS[status] || 'unconfirmed';
  const input = record.input || {};
  const reasonCode = typeof record.reason === 'string' ? record.reason : '';
  const reminder = {
    taskId: String(record.taskId ?? record.id ?? ''),
    title: trimText(input.topic ?? input.title ?? '', MAX_TITLE_LENGTH),
    intent: typeof input.intent === 'string' ? input.intent : REMINDER_INTENT,
    dueAt: isoOf(record.dueAt),
    status,
    outcome,
    // 平台回执确认 ≠ 对方已读；这里只表达"平台收下了这条发送"。
    acknowledged: status === 'sent',
    // 用户视角的分组：还会触发的算 active；已经触发过或已经结束的（含结果未确认）都算 history。
    stage: CANCELABLE_SET.has(status) ? 'active' : 'history',
  };
  const safeReason = SAFE_REASON_BY_CODE[reasonCode];
  if (safeReason) reminder.reason = safeReason;
  return reminder;
}

function readLimit(value) {
  if (value === undefined || value === null || value === '') return REMINDER_LIST_DEFAULT_LIMIT;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return REMINDER_LIST_DEFAULT_LIMIT;
  return Math.min(REMINDER_LIST_MAX_LIMIT, Math.floor(number));
}

function readStatusFilter(value) {
  if (value === undefined || value === null || value === '') return 'all';
  const text = String(value).trim();
  return REMINDER_STATUS_FILTERS.includes(text) ? text : '';
}

/**
 * 读 task_id 参数（取消用）：区分「没给」「给了但格式非法」「给对了」。
 * 关键点：给了但非法时**不能**当成"没给"直接把查询放大成全部任务。
 */
function readTaskIdArg(value) {
  if (value === undefined || value === null) return { provided: false, valid: false, value: '' };
  if (typeof value !== 'string') return { provided: true, valid: false, value: '' };
  const text = value.trim();
  // 空白字符串等于"没说清是哪一条"：按"没给"处理（要用户补一个精确 id），
  // 而不是当成非法格式——但绝不会因此放大成"全部任务"。
  if (!text) return { provided: false, valid: false, value: '' };
  if (text.length > MAX_TASK_ID_LENGTH) return { provided: true, valid: false, value: '' };
  return { provided: true, valid: true, value: text };
}

/** 列表接受的 task_id 参数名（下划线写法为主，兼容驼峰别名）。 */
const LIST_TASK_ID_KEYS = Object.freeze(['task_id', 'taskId']);

/**
 * 读列表的 task_id 过滤（列表专用）：判断依据是**参数有没有真的出现过**，而不是值是否为空。
 *
 * 与取消不同：取消时"没给 id"是正常的（回 task-id-required 让模型去问），
 * 但列表是查询——只要调用方显式给了 task_id/taskId（哪怕是 null、空串、空白、
 * 非字符串、超长），就必须报 invalid-task-id；否则一次"给了但没给对"的过滤
 * 会悄悄退化成"列出这条会话的全部提醒"，正是要禁止的查询放大。
 *
 * @param {unknown} args 工具参数
 * @returns {{supplied:boolean, valid:boolean, value:string}}
 */
function readListTaskIdArg(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { supplied: false, valid: false, value: '' };
  }
  const suppliedKey = LIST_TASK_ID_KEYS.find((key) => Object.prototype.hasOwnProperty.call(args, key));
  if (!suppliedKey) return { supplied: false, valid: false, value: '' };
  const raw = args[suppliedKey];
  if (typeof raw !== 'string') return { supplied: true, valid: false, value: '' };
  const text = raw.trim();
  if (!text || text.length > MAX_TASK_ID_LENGTH) return { supplied: true, valid: false, value: '' };
  return { supplied: true, valid: true, value: text };
}

/**
 * 每个 loop 的取消持久化证据（进程内瞬态，只在内存里，**不落第二份盘**）：
 * taskId → 'durable' | 'unverified'。
 *
 * 用途：适配器是"每轮新建"的，如果上一轮 cancelTask 落盘失败，这一轮重复取消时
 * 绝不能因为内存里状态已是 canceled 就谎称"已持久化成功"。
 */
const DURABILITY_BY_LOOP = new WeakMap();

function durabilityStore(loop) {
  const target = loop && (typeof loop === 'object' || typeof loop === 'function') ? loop : null;
  if (!target) return null;
  let store = DURABILITY_BY_LOOP.get(target);
  if (!store) {
    store = new Map();
    DURABILITY_BY_LOOP.set(target, store);
  }
  return store;
}

function markDurability(loop, taskId, durable) {
  const store = durabilityStore(loop);
  if (store) store.set(String(taskId), durable ? 'durable' : 'unverified');
}

/**
 * 一条「已取消」记录能不能当作「已持久化」：
 * 1. 本进程内取消过的：按当时的落盘结果（persisted === true 才算已持久化）；
 * 2. 否则看 loop 自己的诊断：出现过 record-write-failed 就仍然算未确认；
 * 3. 都没有（例如从既有台账恢复出来的墓碑）：以台账持久化为准，可以幂等。
 */
function canceledDurability(loop, taskId) {
  const store = durabilityStore(loop);
  const tracked = store?.get(String(taskId));
  if (tracked) return tracked;
  const diagnostics = typeof loop?.scheduledDiagnostics === 'function' ? loop.scheduledDiagnostics() : [];
  const writeFailed = Array.isArray(diagnostics) && diagnostics.some((entry) => (
    entry && entry.code === 'record-write-failed' && String(entry.taskId ?? '') === String(taskId)
  ));
  return writeFailed ? 'unverified' : 'durable';
}

/** 状态过滤：active/history 是分组，其余按精确 status 匹配。 */
function matchesStatus(reminder, filter) {
  if (filter === 'all') return true;
  if (filter === 'active') return reminder.stage === 'active';
  if (filter === 'history') return reminder.stage === 'history';
  return reminder.status === filter;
}

/** 模型可见的工具定义（与 schedule_create 同一套 OpenAI function schema 形状）。 */
export const TASK_ADMIN_TOOL_SCHEMAS = Object.freeze([
  Object.freeze({
    type: 'function',
    function: Object.freeze({
      name: 'schedule_list',
      description: '列出这段私聊里已有的提醒及其结果，用来回答「我有哪些提醒」「那个提醒怎么样了」「取消了没」。用户问到提醒时必须先调用本工具，按返回的真实状态回答，不要凭记忆猜。outcome=sent 只代表平台回执确认，不代表对方已读。返回内容含 taskId，取消前可以用它确认是哪一条。',
      parameters: Object.freeze({
        type: 'object',
        additionalProperties: false,
        properties: Object.freeze({
          status: Object.freeze({
            type: 'string',
            enum: REMINDER_STATUS_FILTERS,
            description: '只看某个状态或分组：all（默认）/ active（还没到点）/ history（已有结果）/ 具体状态',
          }),
          task_id: Object.freeze({ type: 'string', minLength: 1, maxLength: MAX_TASK_ID_LENGTH, description: '只看某一条提醒（可选）' }),
          limit: Object.freeze({ type: 'integer', minimum: 1, maximum: REMINDER_LIST_MAX_LIMIT, description: `最多返回几条，默认 ${REMINDER_LIST_DEFAULT_LIMIT}，上限 ${REMINDER_LIST_MAX_LIMIT}` }),
        }),
      }),
    }),
  }),
  Object.freeze({
    type: 'function',
    function: Object.freeze({
      name: 'schedule_cancel',
      description: '取消某一条还没到点的提醒。只有用户明确要求取消时才调用；必须传 task_id（来自 schedule_list 或本轮创建结果）。用户没说清是哪一条时，先用 schedule_list 看一眼并问一句确认，然后等对方回答；不要猜、不要取消全部、也不要默认挑最近那条。',
      parameters: Object.freeze({
        type: 'object',
        additionalProperties: false,
        properties: Object.freeze({
          task_id: Object.freeze({ type: 'string', minLength: 1, maxLength: MAX_TASK_ID_LENGTH, description: '要取消的提醒任务 ID（必须与列表里的完全一致）' }),
        }),
        required: Object.freeze(['task_id']),
      }),
    }),
  }),
]);

/**
 * 造一个「当前这一轮」的提醒管理适配器。
 *
 * @param {object} opts
 * @param {object} opts.loop        AgentLoop（或兼容实现：taskStates/cancelTask）
 * @param {{key?:string,userId?:string|number}} [opts.scope] 可信作用域（私聊会话 key + 用户身份）
 * @returns {{tools: ReadonlyArray<object>, list: Function, cancel: Function, execute: Function}}
 */
export function createReminderAdmin({ loop, scope } = {}) {
  const key = typeof scope?.key === 'string' ? scope.key.trim() : '';
  const userId = scope?.userId === undefined || scope?.userId === null ? '' : String(scope.userId).trim();
  const scoped = Boolean(key) && Boolean(userId);
  const available = scoped && typeof loop?.taskStates === 'function' && typeof loop?.cancelTask === 'function';

  const recordsOf = () => {
    const states = loop.taskStates();
    return Array.isArray(states) ? states : [];
  };

  const findScoped = (taskId) => recordsOf()
    .filter((record) => isScopedReminder(record, { key, userId }))
    .find((record) => String(record.taskId ?? record.id ?? '') === taskId) || null;

  /** 列出当前会话里这个用户的提醒（活动 + 历史），有上限、排序稳定。 */
  function list(args = {}) {
    if (!available) return { ok: false, error: REMINDER_ADMIN_ERRORS.unavailable };
    const filter = readStatusFilter(args?.status);
    if (!filter) return { ok: false, error: REMINDER_ADMIN_ERRORS.invalidFilter, allowed: REMINDER_STATUS_FILTERS };
    const limit = readLimit(args?.limit);
    const only = readListTaskIdArg(args);
    // 显式给了 task_id 但格式不对：明确报错，绝不把查询放大成"全部任务"。
    if (only.supplied && !only.valid) return { ok: false, error: REMINDER_ADMIN_ERRORS.invalidTaskId };

    const reminders = recordsOf()
      .filter((record) => isScopedReminder(record, { key, userId }))
      .map(projectReminder)
      .filter((reminder) => matchesStatus(reminder, filter))
      .filter((reminder) => (only.valid ? reminder.taskId === only.value : true));

    // 稳定排序：活动任务按到期时间正序（最快到期的在前），历史按结束/到期时间倒序（最近的在最前）。
    const active = reminders.filter((reminder) => reminder.stage === 'active')
      .sort((left, right) => {
        const delta = (Date.parse(left.dueAt || '') || 0) - (Date.parse(right.dueAt || '') || 0);
        return delta || left.taskId.localeCompare(right.taskId);
      });
    const history = reminders.filter((reminder) => reminder.stage === 'history')
      .sort((left, right) => {
        const delta = (Date.parse(right.dueAt || '') || 0) - (Date.parse(left.dueAt || '') || 0);
        return delta || left.taskId.localeCompare(right.taskId);
      });
    const ordered = [...active, ...history];
    return {
      ok: true,
      count: Math.min(ordered.length, limit),
      total: ordered.length,
      limit,
      truncated: ordered.length > limit,
      status: filter,
      reminders: ordered.slice(0, limit),
    };
  }

  /**
   * 取消一条提醒。只接受精确 taskId（不做「最近一条」这类隐式选择）。
   * 重复取消已取消的提醒是幂等的——但只在"持久化确实成功"时才算成功；
   * 上一次落盘失败的话，重复取消必须继续如实报 store-failed。
   */
  function cancel(args = {}) {
    if (!available) return { ok: false, error: REMINDER_ADMIN_ERRORS.unavailable };
    const arg = readTaskIdArg(args?.task_id ?? args?.taskId);
    if (!arg.provided) return { ok: false, error: REMINDER_ADMIN_ERRORS.taskIdRequired };
    if (!arg.valid) return { ok: false, error: REMINDER_ADMIN_ERRORS.invalidTaskId };
    const taskId = arg.value;
    const record = findScoped(taskId);
    // 跨作用域、别人会话、不存在：同一个中性回答，不泄露是否存在。
    if (!record) return { ok: false, error: REMINDER_ADMIN_ERRORS.notFound };
    const status = String(record.status ?? '');
    if (status === 'canceled') {
      // 重复取消：用户可见的幂等结果。持久化证据不足时不许谎称成功。
      if (canceledDurability(loop, taskId) !== 'durable') {
        return {
          ok: false,
          error: REMINDER_ADMIN_ERRORS.storeFailed,
          taskId,
          status,
          outcome: 'canceled',
          alreadyCanceled: true,
          persisted: false,
        };
      }
      return { ok: true, taskId, status, outcome: 'canceled', alreadyCanceled: true, persisted: true };
    }
    if (FIRED_SET.has(status) || TERMINAL_SET.has(status) || !CANCELABLE_SET.has(status)) {
      // 已经触发过或已经结束：保留真实状态，不复活、不重发、不假装能取消。
      return {
        ok: false,
        error: REMINDER_ADMIN_ERRORS.notCancelable,
        taskId,
        status,
        outcome: OUTCOME_BY_STATUS[status] || 'unconfirmed',
      };
    }
    const result = loop.cancelTask(taskId, { reason: 'canceled-by-user', actor: 'qq-host' });
    if (!result || result.ok !== true) {
      // 并发下被别人改过状态：如实报告当前状态，不猜。
      return {
        ok: false,
        error: result?.reason === 'unknown-task' ? REMINDER_ADMIN_ERRORS.notFound : REMINDER_ADMIN_ERRORS.notCancelable,
        taskId,
        status: result?.status ?? null,
      };
    }
    // 只有 persisted === true 才算"已经持久化"；undefined / false 都按未确认处理。
    const durable = result.persisted === true;
    markDurability(loop, taskId, durable);
    if (!durable) {
      // 落盘失败：内存里可能已经变了，但绝不能对用户声称「永久取消成功」。
      return {
        ok: false,
        error: REMINDER_ADMIN_ERRORS.storeFailed,
        taskId,
        status: result.status ?? 'canceled',
        outcome: 'canceled',
        persisted: false,
      };
    }
    return { ok: true, taskId, status: 'canceled', outcome: 'canceled', alreadyCanceled: false, persisted: true };
  }

  function execute(name, args) {
    if (name === 'schedule_list') return list(args);
    if (name === 'schedule_cancel') return cancel(args);
    return { ok: false, error: 'unknown-tool', name: String(name ?? '') };
  }

  return { tools: TASK_ADMIN_TOOL_SCHEMAS, list, cancel, execute, scope: { key, userId }, available };
}


export default createReminderAdmin;
