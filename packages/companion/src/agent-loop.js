import fs from 'node:fs';
import path from 'node:path';
import { SCHEDULE_INTENTS } from './actions.js';
import { Inbox, LANE_STEP, LANE_TURN } from './inbox.js';
import { createLifecycleState, transitionLifecycle } from './lifecycle.js';
import { createMaintenanceJobHandler } from './maintenance/job-handler.js';

const MAX_SCHEDULE_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SCHEDULE_TEXT_LENGTH = 500;
const MAX_SCHEDULE_INPUT_BYTES = 4096;
// setTimeout 的上限（2^31-1 毫秒），更远的时间要分段挂载。
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// 队列满时把任务放回待触发状态，隔一会儿再试着入队（不计一次投递尝试）。
const QUEUE_RETRY_MS = 1000;
// 明确提醒离线过期的默认窗口：超过这个时长还没触发过的任务进入 expired，保留记录和原因。
const DEFAULT_EXPIRE_AFTER_MS = 24 * 60 * 60 * 1000;
// 台账（终态/待投递结果记录）最多保留多少条，避免文件无限增长。
const MAX_TASK_RECORDS = 256;
// 任务事件元数据缓存上限：只影响 replay 之后的观测字段，超限只丢最旧的。
const MAX_TASK_EVENT_ENTRIES = 1024;
const MAX_DIAGNOSTICS = 64;
const MAX_HISTORY_ENTRIES = 32;
const TASK_EVENT_PREFIX = 'task:';
// 收拢模式下单批最多合并多少条轮次输入：既保证"最新那一组"完整，也不让一批无限长。
const DEFAULT_MAX_TURN_BATCH = 12;

/**
 * 任务生命周期状态（flandre-target-design §5.1）：
 * created → queued → due → processing → delivery_pending → sent / partial / failed / unknown；
 * 以及终态 canceled / expired，和“已恢复但暂不触发”的 pending。
 */
export const TASK_STATUSES = Object.freeze([
  'created', 'queued', 'due', 'processing', 'delivery_pending',
  'sent', 'partial', 'failed', 'unknown', 'canceled', 'expired', 'pending',
]);

/** 终态：普通重启不得复活（§5.4）。 */
export const TERMINAL_TASK_STATUSES = Object.freeze(['sent', 'partial', 'failed', 'canceled', 'expired']);

/** 调用方可以显式回填的投递结果状态（§5.1 / §5.3）。 */
export const DELIVERY_TASK_STATUSES = Object.freeze(['sent', 'partial', 'failed', 'unknown']);

const TERMINAL_SET = new Set(TERMINAL_TASK_STATUSES);
// 还没触发过、可以被定时器触发的状态。
const FIREABLE_SET = new Set(['created', 'queued', 'due']);
// 已经触发过、投递结果未确认：不再自动重发，等调用方查询或补记结果。
const AWAITING_OUTCOME_SET = new Set(['delivery_pending', 'unknown', 'pending']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validScheduledInput(input) {
  if (!isPlainObject(input)) return false;
  const keys = Object.keys(input);
  if (!keys.length) return false;
  if (input.intent !== undefined && !SCHEDULE_INTENTS.includes(input.intent)) return false;
  if (typeof input.text === 'string' && (!input.text.trim() || input.text.length > MAX_SCHEDULE_TEXT_LENGTH)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(input), 'utf8') <= MAX_SCHEDULE_INPUT_BYTES;
  } catch {
    return false;
  }
}

function validTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function validScheduledTask(task) {
  return Boolean(isPlainObject(task)
    && validTaskId(task.taskId ?? task.id)
    && Number.isFinite(Number(task.dueAt))
    && validScheduledInput(task.input)
    && (task.target === undefined || task.target === 'next-turn' || task.target === 'next-step'));
}

function normalizeTarget(value) {
  return value === 'next-step' ? 'next-step' : 'next-turn';
}

function isoAt(ms) {
  return new Date(ms).toISOString();
}

/** 定时任务的收件箱事件 id：同一个 taskId 只会对应一个事件，重复触发会被收件箱挡住。 */
function taskEventId(taskId) {
  return `${TASK_EVENT_PREFIX}${taskId}`;
}

/** 台账文件：和任务文件同目录、同前缀，但不匹配 `scheduled-<hash>.json` 的扫描规则。 */
function recordsFileFor(file) {
  const resolved = path.resolve(file);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const stem = base.endsWith('.json') ? base.slice(0, -'.json'.length) : base;
  return path.join(dir, `${stem}.records.json`);
}

function pushHistory(record, entry) {
  const history = Array.isArray(record.history) ? record.history : [];
  history.push(entry);
  record.history = history.length > MAX_HISTORY_ENTRIES ? history.slice(-MAX_HISTORY_ENTRIES) : history;
  return record;
}

/** 记录一次状态迁移：任务 id、时间、来源状态、目标状态、原因、触发者都可回放（§5.1）。 */
function transition(record, status, { at = Date.now(), reason = '', actor = 'loop', ...patch } = {}) {
  const from = record.status ?? null;
  record.status = status;
  record.updatedAt = isoAt(at);
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) record[key] = value;
  }
  pushHistory(record, { at: isoAt(at), from, to: status, reason, actor });
  return record;
}

function createTaskRecord({ taskId, input, target, dueAt, key, actor, at }) {
  const record = {
    id: taskId,
    taskId,
    key: String(key ?? ''),
    status: 'created',
    input,
    target,
    dueAt,
    attempt: 0,
    firedAt: null,
    lateByMs: null,
    createdAt: isoAt(at),
    updatedAt: isoAt(at),
    finishedAt: null,
    idempotencyKey: `${String(key ?? '') || 'session'}::${taskId}`,
    lastError: null,
    receipt: null,
    reason: null,
    history: [],
  };
  return pushHistory(record, { at: isoAt(at), from: null, to: 'created', reason: 'scheduled', actor });
}

function optionalMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * 把磁盘上的一条任务记录规范化成内存里的任务记录。
 * 兼容 S1 旧格式：`{ id, input, target, dueAt }`，没有 taskId / status / attempt 也能恢复。
 */
function normalizePersistedTask(raw) {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not-an-object' };
  const taskId = validTaskId(raw.taskId) ? raw.taskId : (validTaskId(raw.id) ? raw.id : null);
  if (!taskId) return { ok: false, reason: 'missing-task-id' };
  if (!validScheduledInput(raw.input)) return { ok: false, reason: 'invalid-input' };
  const dueAt = Number(raw.dueAt);
  if (!Number.isFinite(dueAt)) return { ok: false, reason: 'invalid-due-at' };
  if (raw.target !== undefined && raw.target !== null && raw.target !== 'next-turn' && raw.target !== 'next-step') {
    return { ok: false, reason: 'invalid-target' };
  }
  const attempt = Number.isInteger(raw.attempt) && raw.attempt >= 0 ? raw.attempt : 0;
  const firedAt = optionalMs(raw.firedAt);
  const status = TASK_STATUSES.includes(raw.status)
    ? raw.status
    : (firedAt !== null || attempt > 0 ? 'processing' : 'queued');
  return {
    ok: true,
    record: {
      id: taskId,
      taskId,
      key: typeof raw.key === 'string' ? raw.key : '',
      status,
      input: raw.input,
      target: normalizeTarget(raw.target),
      dueAt,
      attempt,
      firedAt,
      lateByMs: optionalMs(raw.lateByMs),
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : null,
      idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : null,
      lastError: raw.lastError === undefined ? null : raw.lastError,
      receipt: raw.receipt === undefined ? null : raw.receipt,
      reason: raw.reason === undefined ? null : raw.reason,
      canceledBy: raw.canceledBy === undefined ? null : raw.canceledBy,
      history: Array.isArray(raw.history) ? raw.history.slice(-MAX_HISTORY_ENTRIES) : [],
    },
  };
}

/**
 * 轻量 agent loop：从 DeepSeek Harness 提取 inbox、轮次边界和延迟唤醒。
 * 它不绑定模型、平台或工具，调用方只需提供一个 onTurn。
 *
 * 批次边界（S1）：
 * - 每条离散输入先作为事件进入 Inbox，带稳定 eventId、来源序号和接收时间；
 *   `followup(input, { eventId, sequence, receivedAt })` 可以把适配层的身份交给收件箱，
 *   宿主直接把原始适配消息交进来时（例如把某一批消息重新入队），按消息自带的
 *   `eventId` / `receiveSequence` / `receivedAt` 兜底，都没有时按 `key#序号` 生成，
 *   所以同一条平台消息重复投递不会消费两次；
 * - 每轮开始时冻结一个批次，推理期间到达的新消息留在下一批，不并入当前批次；
 * - `coalesceTurns: true` 时（默认关闭，宿主按会话打开）：轮次边界只认"最新那一组"，
 *   开轮时把队列里已经排到的轮次输入一次冻进同一批，事件身份、冻结语义和串行顺序都不变，
 *   但堆积的旧消息不会再各占一轮、一条条追着过期话题回；
 * - onTurn 的 ctx 带上这批事件的身份（eventId、sequence、receivedAt、lane）、
 *   批次 id、冻结时间和重放次数，上层可以一路传到 journal 或投递回执；
 * - onTurn 正常返回即视为提交（ack），这批事件不会被重复消费；返回静默
 *   （例如 `[[silent]]`）也是合法的正常返回，loop 不补任何固定台词；
 * - onTurn 抛错时批次不会静默消失：`maxAttempts > 1` 会自动重放到队首，
 *   否则进入 `failedBatches()`，由调用方调用 `replayFailed()` 显式重放；
 * - 一次只跑一轮，同一会话的输入天然串行（一个会话一个 loop）；
 * - 环境快照（例如“用户最后发言时间”）仍然用 latest-slot，不进批次。
 *
 * 任务生命周期（S2，flandre-target-design §5.1 / §5.2 / §5.4）：
 * - 每个定时任务都有稳定 `taskId` 和显式状态（见 TASK_STATUSES）+ 尝试次数；
 * - 定时器出队时**不删记录**：先写 `processing`（含 firedAt/attempt），投递结果确认前记录一直在；
 * - 状态迁移写进记录的 `history`，可回放；终态（sent/partial/failed/canceled/expired）和
 *   “已触发但结果未确认”（delivery_pending/unknown）落到同目录的 `<任务文件>.records.json` 台账，
 *   因此 `readScheduledFile()` 看到的仍然只是“还没结束的任务”，旧调用方不受影响；
 * - 取消写墓碑（原因、时间、触发者），重启时先读台账，绝不把已取消/终态任务当新任务复活；
 * - 重启恢复按 `expireAfterMs` / `proactiveExpireAfterMs` 确定性分类：未触发的按 `due` 重新入队
 *   （保留原定 `dueAt`，`lateByMs` 交给回调），超过窗口的进 `expired`，主动回访过期直接 `canceled`，
 *   已经触发过、结果未确认的进 `delivery_pending`（不自动重发，等显式决策）；
 * - 同一 taskId 的重复 restore / 重复触发会被跳过：已触发过的任务不会二次入队，
 *   任务事件用 `task:<taskId>` 作为 eventId，收件箱的重复投递判断再兜一层；
 * - 写盘保持原子（临时文件 + rename），不认识的记录原样保留并给出确定性诊断，
 *   不会被当成任务触发，也不会被静默删除。
 */
export class AgentLoop {
  static readScheduledFile(file) {
    try {
      const tasks = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(tasks) ? tasks : [];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  constructor({
    onTurn, onError, maxPending = 64, maxScheduled = 32, scheduledFile, key = '', maxAttempts = 1, maxFailed,
    expireAfterMs = DEFAULT_EXPIRE_AFTER_MS, proactiveExpireAfterMs = 0, maxTaskRecords = MAX_TASK_RECORDS,
    coalesceTurns = false, maxTurnBatchItems = DEFAULT_MAX_TURN_BATCH, lifecycleFile, onMaintenanceJob, maintenance,
  } = {}) {
    if (typeof onTurn !== 'function') throw new TypeError('AgentLoop 需要 onTurn');
    this.onTurn = onTurn;
    this.onError = onError || (() => {});
    // 收拢模式：轮次开始时把**队列里已经排到的**轮次输入冻成同一批，用最新那条当锚点。
    // 默认关闭（每个离散事件照旧各成一批），由宿主按会话显式打开。
    this.coalesceTurns = coalesceTurns === true;
    this.maxTurnBatchItems = Math.max(1, Number(maxTurnBatchItems) || DEFAULT_MAX_TURN_BATCH);
    this.maxPending = Math.max(1, Number(maxPending) || 64);
    this.maxScheduled = Math.max(1, Number(maxScheduled) || 32);
    // 1 表示“失败就留档等显式重放”，大于 1 表示允许自动重放若干次。
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 1);
    this.scheduledFile = scheduledFile;
    this.recordsFile = scheduledFile ? recordsFileFor(scheduledFile) : null;
    this.key = String(key ?? '');
    // 明确提醒离线多久后算过期；主动回访默认“一过期就取消”（§5.4）。
    this.expireAfterMs = Math.max(0, Number(expireAfterMs) || 0);
    this.proactiveExpireAfterMs = Math.max(0, Number(proactiveExpireAfterMs) || 0);
    this.maxTaskRecords = Math.max(1, Number(maxTaskRecords) || MAX_TASK_RECORDS);
    this.lifecycleFile = lifecycleFile ? path.resolve(lifecycleFile) : null;
    this.onMaintenanceJob = typeof onMaintenanceJob === 'function' ? onMaintenanceJob
      : maintenance ? createMaintenanceJobHandler(maintenance) : null;
    this.lifecycle = createLifecycleState();
    this.deferredInputs = [];
    this.inbox = new Inbox({
      key: this.key,
      maxPending: this.maxPending,
      maxFailed: Math.max(1, Number(maxFailed) || this.maxPending),
      onOverflow: (error, { payload }) => this.#reportQueueError(error, payload),
    });
    this.timers = new Map();
    this.running = false;
    this.closed = false;
    this.turn = 0;
    this.abortController = null;
    this.activity = Promise.resolve();
    /** 还没结束的任务：taskId → 记录（会触发或等待重试）。 */
    this.activeTasks = new Map();
    /** 已结束或等待投递结果的记录：taskId → 记录（台账）。 */
    this.taskLedger = new Map();
    /** 读不懂、但原样保留的记录（不会被当成任务，也不会被删掉）。 */
    this.foreignRecords = [];
    /** 确定性的存储诊断，最多保留 MAX_DIAGNOSTICS 条。 */
    this.diagnostics = [];
    /** 已入队任务事件的身份：eventId → { taskId, dueAt, firedAt, lateByMs, attempt }。 */
    this.taskEvents = new Map();
    this.cancelHandles = new Map();
    this.taskSeq = 0;
    /** 读不出来的任务文件（写盘前先改名留档）。 */
    this.corruptStore = null;
    this.#restoreScheduled();
    this.#restoreLifecycle();
  }

  /** Queue input for a fresh turn and wake the driver. */
  followup(input, meta) { return this.#enqueue(LANE_TURN, input, true, meta); }

  /** Queue input for the next step of the active turn. */
  steer(input, meta) { return this.#enqueue(LANE_STEP, input, true, meta); }

  /** Queue input without waking an idle driver. */
  inject(input, meta) { return this.#enqueue(LANE_STEP, input, false, meta); }

  /** Put the companion to sleep and persist the selected internal maintenance jobs. */
  async sleep(jobs = []) {
    if (this.closed) return { ok: false, reason: 'closed' };
    if (this.#maintenanceActivity) return { ok: false, reason: 'maintenance-running' };
    if (this.deferredInputs.length + this.inbox.pendingSize > this.maxPending) return { ok: false, reason: 'sleep-inbox-full' };
    const previousLifecycle = this.lifecycle;
    const previousDeferred = this.deferredInputs;
    let queuedForSleep = [];
    const completed = new Map(this.lifecycle.jobs.filter((job) => job.status === 'completed').map((job) => [job.jobId, job]));
    const result = transitionLifecycle(this.lifecycle, { type: 'sleep', jobs: jobs.map((job) => completed.get(job.jobId) ?? job) });
    this.lifecycle = result.state;
    if (this.lifecycle.status === 'deep-sleep') {
      queuedForSleep = this.inbox.takePendingEvents();
      this.deferredInputs = [
        ...this.deferredInputs,
        ...queuedForSleep.map((event) => ({
          eventId: event.eventId,
          payload: event.payload,
          meta: { eventId: event.eventId, sequence: event.sequence, receivedAt: event.receivedAt, source: event.source, lane: event.lane },
        })),
      ];
    }
    if (!this.#persistLifecycle()) {
      this.lifecycle = previousLifecycle;
      this.deferredInputs = previousDeferred;
      for (const event of queuedForSleep) {
        const entry = { eventId: event.eventId, payload: event.payload, meta: {
          eventId: event.eventId, sequence: event.sequence, receivedAt: event.receivedAt, source: event.source, lane: event.lane,
        } };
        this.inbox.enqueue(event.payload, entry.meta);
      }
      return { ok: false, reason: 'store' };
    }
    const maintenanceResult = await this.#runMaintenanceJobs();
    if (!maintenanceResult.ok) return maintenanceResult;
    return { ok: true, status: this.lifecycle.status, jobs: this.lifecycle.jobs.map((job) => ({ ...job })) };
  }

  /** Return an immutable snapshot of lifecycle state and deferred input metadata. */
  lifecycleSnapshot() {
    return {
      ...this.lifecycle,
      jobs: this.lifecycle.jobs.map((job) => ({ ...job })),
      wakeRequest: this.lifecycle.wakeRequest ? { ...this.lifecycle.wakeRequest } : null,
      deferredInputs: this.deferredInputs.map((entry) => ({ ...entry, payload: entry.payload })),
    };
  }

  wakeForInteraction({ eventId, receivedAt } = {}) {
    if (this.closed) return { ok: false, reason: 'closed' };
    if (this.lifecycle.status === 'deep-sleep') return { ok: false, reason: 'deep-sleep' };
    const previous = this.lifecycle;
    this.lifecycle = transitionLifecycle(previous, { type: 'wake-signal', eventId, receivedAt }).state;
    if (!this.#persistLifecycle()) {
      this.lifecycle = previous;
      return { ok: false, reason: 'store' };
    }
    return { ok: true, status: this.lifecycle.status };
  }

  cancelMaintenance() {
    this.#maintenanceAbort?.abort();
  }

  /** Retry explicitly selected blocked/failed maintenance work. */
  async retryMaintenance(jobIds = []) {
    if (this.closed) return { ok: false, reason: 'closed' };
    if (this.#maintenanceActivity) return { ok: false, reason: 'maintenance-running' };
    const selected = new Set(jobIds.map(String));
    const jobs = this.lifecycle.jobs.map((job) => (selected.has(job.jobId) && ['blocked', 'failed'].includes(job.status)
      ? { ...job, status: 'queued', error: undefined }
      : job));
    const previousLifecycle = this.lifecycle;
    const type = jobs.some((job) => job.status === 'queued') ? 'sleep' : 'jobs-replaced';
    this.lifecycle = transitionLifecycle(this.lifecycle, { type, jobs }).state;
    if (!this.#persistLifecycle()) {
      this.lifecycle = previousLifecycle;
      return { ok: false, reason: 'store' };
    }
    const maintenanceResult = await this.#runMaintenanceJobs();
    if (!maintenanceResult.ok) return maintenanceResult;
    return { ok: true, status: this.lifecycle.status };
  }

  /** Resume recovered queued maintenance jobs after the host has restored its handlers. */
  async resumeMaintenance() {
    if (this.closed) return { ok: false, reason: 'closed' };
    const maintenanceResult = await this.#runMaintenanceJobs();
    if (!maintenanceResult.ok) return maintenanceResult;
    return { ok: true, status: this.lifecycle.status, jobs: this.lifecycle.jobs.map((job) => ({ ...job })) };
  }

  /** Acknowledge deferred messages in order after the companion wakes. */
  releaseDeferredInputs({ limit = Infinity } = {}) {
    if (this.closed || this.lifecycle.status !== 'active') return 0;
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : this.deferredInputs.length;
    const entries = this.deferredInputs.slice(0, cap);
    if (!entries.length) return 0;
    let accepted = 0;
    for (const entry of entries) {
      if (this.#enqueue(LANE_TURN, entry.payload, true, entry.meta)) accepted += 1;
    }
    return accepted;
  }

  /**
   * 安排一个未来任务。返回值保持 S1 兼容：取消函数；另外在函数上挂了
   * `taskId` / `dueAt` / `status`，调用方需要任务 id 时不用换接口。
   * 第 4 个参数可选 `{ taskId }`：同一个 taskId 重复安排是幂等的（不会产生第二份任务），
   * 已经被取消/终态的 taskId 不会被静默复活。
   */
  schedule(input, delayMs, target = 'next-turn', options) {
    const result = this.scheduleTask(input, delayMs, target, options);
    if (result.ok) {
      const cancel = result.cancel || this.#cancelHandle(result.taskId);
      cancel.taskId = result.taskId;
      cancel.dueAt = result.dueAt;
      cancel.status = result.status;
      return cancel;
    }
    return false;
  }

  /** 和 schedule() 同义，但返回结构化结果，方便调用方把 taskId 一路带回模型/日志。 */
  scheduleTask(input, delayMs, target = 'next-turn', options = {}) {
    if (this.closed) return { ok: false, reason: 'closed' };
    const delay = Number(delayMs);
    if (!validScheduledInput(input) || !Number.isFinite(delay) || delay < 0 || delay > MAX_SCHEDULE_DELAY_MS
      || (target !== 'next-turn' && target !== 'next-step')) {
      this.#diagnose('schedule-invalid', { reason: 'input-or-delay' });
      return { ok: false, reason: 'invalid' };
    }
    const requestedId = isPlainObject(options) && validTaskId(options.taskId) ? options.taskId : null;
    if (requestedId) {
      const active = this.activeTasks.get(requestedId);
      if (active) {
        // 幂等：同一个 taskId 已经有活动任务，直接把它的取消句柄还回去。
        return {
          ok: true, duplicate: true, taskId: active.taskId, dueAt: active.dueAt, status: active.status,
          task: this.#snapshot(active), cancel: this.#cancelHandle(active.taskId),
        };
      }
      if (this.taskLedger.has(requestedId)) {
        this.#diagnose('schedule-terminal-conflict', { taskId: requestedId, status: this.taskLedger.get(requestedId).status });
        return { ok: false, reason: 'already-terminal', taskId: requestedId };
      }
    }
    if (Math.max(this.timers.size, this.activeTasks.size) >= this.maxScheduled) {
      const error = new Error(`AgentLoop 定时任务已满（${this.maxScheduled}）`);
      try { Promise.resolve(this.onError(error, { kind: 'schedule-overflow', input })).catch(() => {}); } catch { /* reporting must not break scheduling */ }
      return { ok: false, reason: 'capacity' };
    }
    const now = Date.now();
    const taskId = requestedId || this.#nextTaskId(now);
    const record = createTaskRecord({
      taskId, input, target: normalizeTarget(target), dueAt: now + delay, key: this.key, actor: 'caller', at: now,
    });
    transition(record, 'queued', { at: now, reason: 'armed', actor: 'caller' });
    this.activeTasks.set(taskId, record);
    // 先落盘再挂定时器：写盘失败就当没安排过，绝不留下“只在内存里”的任务。
    if (!this.#persistAll()) {
      this.activeTasks.delete(taskId);
      this.#diagnose('schedule-write-failed', { taskId });
      return { ok: false, reason: 'store', taskId };
    }
    this.#armScheduled(record);
    return {
      ok: true, taskId, dueAt: record.dueAt, status: record.status,
      task: this.#snapshot(record), cancel: this.#cancelHandle(taskId),
    };
  }

  /**
   * 取消一个任务并写墓碑：终态记录留在台账里，"已取消"之后可查询，
   * 重启也不会被普通恢复复活（§5.4）。重复取消是幂等的。
   */
  cancelTask(taskId, { reason = 'canceled-by-caller', actor = 'caller' } = {}) {
    if (!validTaskId(taskId)) return { ok: false, reason: 'invalid-task-id' };
    const active = this.activeTasks.get(taskId);
    if (!active) {
      const existing = this.taskLedger.get(taskId);
      if (existing) return { ok: false, reason: 'already-terminal', taskId, status: existing.status };
      return { ok: false, reason: 'unknown-task', taskId };
    }
    const previous = active.status;
    const done = this.#finishTask(taskId, 'canceled', { reason, actor, extra: { canceledBy: actor } });
    return {
      ok: true, taskId, status: 'canceled', previous,
      persisted: done ? done.persisted : false,
      record: done ? done.record : null,
    };
  }

  /** Cancel persisted scheduled inputs that match a caller-owned predicate. */
  cancelScheduled(predicate = () => true) {
    if (typeof predicate !== 'function') throw new TypeError('cancelScheduled 需要 predicate');
    let canceled = 0;
    for (const record of [...this.activeTasks.values()]) {
      let matched = false;
      try { matched = Boolean(predicate(record)); } catch { matched = false; }
      if (!matched) continue;
      const result = this.cancelTask(record.taskId, { reason: 'canceled-by-predicate', actor: 'caller' });
      if (result.ok) canceled += 1;
    }
    return canceled;
  }

  /**
   * 调用方显式记录投递结果（§5.1 / §5.3）：sent 只表示平台回执确认，
   * unknown 不能折算成已发送。同一个 taskId 的重复记录是幂等的。
   */
  recordTaskOutcome(taskId, { status = 'sent', receipt = null, error = null, actor = 'caller', reason = null } = {}) {
    if (!validTaskId(taskId)) return { ok: false, reason: 'invalid-task-id' };
    if (!DELIVERY_TASK_STATUSES.includes(status)) return { ok: false, reason: 'invalid-status' };
    const active = this.activeTasks.get(taskId);
    if (active) {
      const previous = active.status;
      const done = this.#finishTask(taskId, status, {
        reason: reason || 'outcome-recorded', actor, receipt, error,
      });
      return { ok: true, taskId, status, previous, persisted: done ? done.persisted : false };
    }
    const existing = this.taskLedger.get(taskId);
    if (!existing) return { ok: false, reason: 'unknown-task', taskId };
    if (existing.status === status) return { ok: false, reason: 'already-recorded', taskId, status };
    if (TERMINAL_SET.has(existing.status)) return { ok: false, reason: 'already-terminal', taskId, status: existing.status };
    const record = { ...existing, history: Array.isArray(existing.history) ? [...existing.history] : [] };
    transition(record, status, { reason: reason || 'outcome-recorded', actor, finishedAt: isoAt(Date.now()) });
    if (receipt !== null) record.receipt = receipt;
    if (error !== null) record.lastError = String(error?.message || error);
    this.taskLedger.set(taskId, record);
    this.#trimLedger();
    const persisted = this.#persistAll();
    if (!persisted) this.#diagnose('record-write-failed', { taskId, status });
    return { ok: true, taskId, status, previous: existing.status, persisted };
  }

  /** 活动任务快照（还没结束的任务），保持 S1 形状：`{ id, taskId, input, target, dueAt, ... }`。 */
  scheduledTasks() {
    return [...this.activeTasks.values()].filter(validScheduledTask).map((record) => this.#snapshot(record));
  }

  /** 待处理清单：活动任务 + 已触发但投递结果未确认的记录，按原定时间排序（§5.2 验收）。 */
  pendingTasks() {
    const out = [];
    for (const record of this.activeTasks.values()) {
      if (!TERMINAL_SET.has(record.status)) out.push(this.#snapshot(record));
    }
    for (const record of this.taskLedger.values()) {
      if (!TERMINAL_SET.has(record.status)) out.push(this.#snapshot(record));
    }
    return out.sort((left, right) => (Number(left.dueAt) || 0) - (Number(right.dueAt) || 0));
  }

  /** 台账 + 活动任务的完整快照（观测/回放用）。 */
  taskStates() {
    return [...this.activeTasks.values(), ...this.taskLedger.values()].map((record) => this.#snapshot(record));
  }

  /** 按 taskId 查一条任务记录（含终态/墓碑），查不到返回 null。 */
  taskRecord(taskId) {
    if (!validTaskId(taskId)) return null;
    const record = this.activeTasks.get(taskId) || this.taskLedger.get(taskId);
    return record ? this.#snapshot(record) : null;
  }

  /** 存储诊断快照：读不懂的记录、写盘失败、重复 taskId 等都在这里。 */
  scheduledDiagnostics() {
    return this.diagnostics.map((entry) => ({ ...entry }));
  }

  /**
   * 恢复持久化任务（幂等）。构造时自动调用一次；重复调用不会重复挂载或重复触发，
   * 已经认识的任务 / 台账里已有终态的任务都会被跳过。
   */
  restorePersistedTasks() {
    const summary = {
      restored: 0, queued: 0, due: 0, pending: 0, expired: 0, canceled: 0, overCapacity: 0, invalid: 0, skipped: 0,
    };
    if (this.closed || !this.scheduledFile) return summary;
    const now = Date.now();
    // 台账先读：终态任务不能因为活动文件里还留着一份就被复活。
    for (const [taskId, record] of this.#readLedgerStore()) {
      if (!this.taskLedger.has(taskId)) this.taskLedger.set(taskId, record);
    }
    const stored = this.#readActiveStore();
    const foreign = [];
    const seen = new Set();
    const armed = [];
    for (const raw of stored.items) {
      if (!isPlainObject(raw)) {
        foreign.push(raw);
        this.#diagnose('record-not-object', {});
        summary.invalid += 1;
        continue;
      }
      const normalized = normalizePersistedTask(raw);
      if (!normalized.ok) {
        foreign.push(raw);
        this.#diagnose('record-invalid', { taskId: raw.taskId ?? raw.id ?? null, reason: normalized.reason });
        summary.invalid += 1;
        continue;
      }
      const record = normalized.record;
      if (seen.has(record.taskId)) {
        // 同一个 taskId 在文件里出现两次：只认第一条，后面的原样保留并报诊断。
        foreign.push(raw);
        this.#diagnose('record-duplicate-task-id', { taskId: record.taskId });
        summary.invalid += 1;
        continue;
      }
      seen.add(record.taskId);
      if (this.activeTasks.has(record.taskId)) { summary.skipped += 1; continue; }
      if (this.taskLedger.has(record.taskId)) {
        this.#diagnose('record-terminal-skipped', { taskId: record.taskId, status: this.taskLedger.get(record.taskId).status });
        summary.skipped += 1;
        continue;
      }
      const verdict = this.#classifyRestored(record, now);
      if (verdict.kind === 'terminal-ignored') {
        // 活动文件里出现终态：不触发、不删除，留在内存里等下一次写盘时原样带走。
        this.activeTasks.set(record.taskId, record);
        this.#diagnose('terminal-record-in-active-store', { taskId: record.taskId, status: record.status });
        summary.skipped += 1;
        continue;
      }
      if (verdict.kind === 'pending') {
        record.reason = verdict.reason;
        transition(record, 'delivery_pending', { at: now, reason: verdict.reason, actor: 'loop' });
        this.taskLedger.set(record.taskId, record);
        summary.pending += 1;
        continue;
      }
      if (verdict.kind === 'expired' || verdict.kind === 'canceled') {
        transition(record, verdict.kind, {
          at: now, reason: verdict.reason, actor: 'loop', finishedAt: isoAt(now),
          ...(verdict.kind === 'canceled' ? { canceledBy: 'loop' } : {}),
        });
        record.reason = verdict.reason;
        this.taskLedger.set(record.taskId, record);
        if (verdict.kind === 'expired') summary.expired += 1;
        else summary.canceled += 1;
        continue;
      }
      // queued / due：保留原定 dueAt（离线期间到期的事实不能被改写），过期触发的任务回到 next-turn。
      if (verdict.kind === 'due') {
        record.target = 'next-turn';
        record.lateByMs = Math.max(0, now - record.dueAt);
        transition(record, 'due', { at: now, reason: 'overdue-restored', actor: 'loop' });
        summary.due += 1;
      } else {
        transition(record, 'queued', { at: now, reason: 'restored', actor: 'loop' });
        summary.queued += 1;
      }
      this.activeTasks.set(record.taskId, record);
      armed.push(record);
    }
    this.foreignRecords = foreign;
    // 恢复上限：超出的任务显式进入 pending 并留在待处理清单里，槽位释放后会重新扫描。
    if (armed.length > this.maxScheduled) {
      const overflow = armed
        .slice()
        .sort((left, right) => left.dueAt - right.dueAt)
        .slice(this.maxScheduled);
      for (const record of overflow) {
        record.reason = 'restore-over-capacity';
        transition(record, 'pending', { at: now, reason: 'restore-over-capacity', actor: 'loop' });
        summary.overCapacity += 1;
      }
      this.#diagnose('restore-over-capacity', { limit: this.maxScheduled, over: overflow.length });
    }
    for (const record of armed) {
      if (record.status === 'pending') continue;
      this.#armScheduled(record);
      summary.restored += 1;
    }
    this.#trimLedger();
    // 分类结果改变了磁盘状态（终态/待决策/超限）才回写；只是重新挂定时器不必动文件。
    if (summary.pending + summary.expired + summary.canceled + summary.overCapacity > 0) {
      if (!this.#persistAll()) this.#diagnose('restore-write-failed', {});
    }
    return summary;
  }

  /** Wait until all currently queued and running work has settled. */
  async whenIdle() {
    let activity;
    do {
      await (activity = this.activity);
    } while (activity !== this.activity);
  }

  /** Abort the active turn and optionally preserve queued input. */
  cancel({ keepInbox = false } = {}) {
    // 失败待重放的批次不随 cancel 丢弃：它们是已经收下的输入，只能被显式清空。
    if (!keepInbox) this.inbox.clear();
    this.abortController?.abort();
  }

  /** Cancel pending and running work, then prevent future scheduling. */
  close() {
    if (this.closed) return this.activity;
    this.closed = true;
    this.abortController?.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    // 任务记录不随 close 删除：投递结果确认前它们必须留在文件里（§5.2）。
    this.inbox.clear({ includeFailed: true });
    return this.activity;
  }

  /** 队列里还没冻结的事件快照（观测/日志用）。 */
  pendingEvents(options) { return this.inbox.pendingEvents(options); }

  /** 失败留档、等待显式重放的批次。 */
  failedBatches() { return this.inbox.failedBatches(); }

  /** 把失败批次按原顺序放回队首，下一个轮次边界会重新消费。 */
  replayFailed(options) {
    if (this.closed) return 0;
    const count = this.inbox.replayFailed(options);
    if (count) this.#wake();
    return count;
  }

  // ── 存储 ─────────────────────────────────────────────────────

  #readActiveStore() {
    if (!this.scheduledFile) return { items: [] };
    const file = path.resolve(this.scheduledFile);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') this.#diagnose('store-unreadable', { message: String(error?.message || error) });
      return { items: [] };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      // 整份文件读不出来时不猜内容：标记出来，下一次写盘前先把它挪到一边，别让新写入覆盖掉原文件。
      this.corruptStore = { file, quarantined: false };
      this.#diagnose('store-json-invalid', { message: String(error?.message || error) });
      return { items: [] };
    }
    if (!Array.isArray(parsed)) {
      this.corruptStore = { file, quarantined: false };
      this.#diagnose('store-not-array', {});
      return { items: [] };
    }
    return { items: parsed };
  }

  /** 读不出来的任务文件先改名留档（best effort），再写新内容。 */
  #quarantineCorruptStore() {
    const corrupt = this.corruptStore;
    if (!corrupt || corrupt.quarantined) return;
    corrupt.quarantined = true;
    const backup = `${corrupt.file}.corrupt-${process.pid}-${Date.now()}.json`;
    try {
      fs.renameSync(corrupt.file, backup);
      this.#diagnose('store-quarantined', { backup: path.basename(backup) });
    } catch (error) {
      this.#diagnose('store-quarantine-failed', { message: String(error?.message || error) });
    }
  }

  #readLedgerStore() {
    const map = new Map();
    if (!this.recordsFile) return map;
    let text;
    try {
      text = fs.readFileSync(path.resolve(this.recordsFile), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') this.#diagnose('records-unreadable', { message: String(error?.message || error) });
      return map;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      this.#diagnose('records-json-invalid', { message: String(error?.message || error) });
      return map;
    }
    if (!Array.isArray(parsed)) {
      this.#diagnose('records-not-array', {});
      return map;
    }
    for (const raw of parsed) {
      if (!isPlainObject(raw)) { this.#diagnose('records-entry-not-object', {}); continue; }
      const normalized = normalizePersistedTask(raw);
      if (!normalized.ok) { this.#diagnose('records-entry-invalid', { reason: normalized.reason }); continue; }
      if (map.has(normalized.record.taskId)) { this.#diagnose('records-entry-duplicate', { taskId: normalized.record.taskId }); continue; }
      map.set(normalized.record.taskId, normalized.record);
    }
    return map;
  }

  /** 先写台账（墓碑/终态），再写活动任务；两者都走临时文件 + rename。 */
  #persistAll() {
    if (!this.scheduledFile) return true;
    const ledger = [...this.taskLedger.values()];
    if (!this.#writeJson(this.recordsFile, ledger)) return false;
    this.#quarantineCorruptStore();
    return this.#writeJson(this.scheduledFile, [...this.activeTasks.values(), ...this.foreignRecords]);
  }

  #writeJson(file, value) {
    const target = path.resolve(file);
    const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    let fd = null;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const text = JSON.stringify(value);
      fd = fs.openSync(temp, 'wx');
      fs.writeFileSync(fd, text, 'utf8');
      try { fs.fsyncSync(fd); } catch { /* fsync 尽力而为，Windows/某些文件系统可能不支持 */ }
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temp, target);
      return true;
    } catch (error) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { fs.rmSync(temp, { force: true }); } catch { /* preserve the original write error */ }
      this.#diagnose('store-write-failed', { message: String(error?.message || error) });
      return false;
    }
  }

  // ── 生命周期 ─────────────────────────────────────────────────

  /**
   * 恢复时的确定性分类：due（离线期间到期，重新入队）/ expired（超过窗口）/ pending（已触发过、
   * 结果未确认，不自动重发）/ canceled（主动回访过期）/ queued（还没到期）。
   */
  #classifyRestored(record, now) {
    const alreadyFired = record.attempt > 0 || record.firedAt !== null
      || record.status === 'processing' || record.status === 'delivery_pending';
    if (alreadyFired) return { kind: 'pending', reason: 'restored-in-flight' };
    if (record.status === 'unknown' || record.status === 'pending') return { kind: 'pending', reason: `restored-${record.status}` };
    if (TERMINAL_SET.has(record.status)) return { kind: 'terminal-ignored' };
    // 超过合法的排程上限：不可能是正常创建的任务，显式记成 expired 而不是静默挂着一个永不触发的定时器。
    if (record.dueAt > now + MAX_SCHEDULE_DELAY_MS) return { kind: 'expired', reason: 'due-beyond-max-delay' };
    if (record.dueAt > now) return { kind: 'queued' };
    const lateByMs = now - record.dueAt;
    const proactive = record.input?.proactive === true;
    if (proactive && lateByMs > this.proactiveExpireAfterMs) return { kind: 'canceled', reason: 'proactive-overdue' };
    if (!proactive && lateByMs > this.expireAfterMs) return { kind: 'expired', reason: 'overdue-beyond-window' };
    return { kind: 'due' };
  }

  #restoreScheduled() {
    try {
      this.restorePersistedTasks();
    } catch (error) {
      // 恢复失败不能把整个 loop 构造拖垮：报诊断，任务文件原样留在磁盘上。
      this.#diagnose('restore-failed', { message: String(error?.message || error) });
    }
  }

  #armScheduled(record, { notBefore = 0 } = {}) {
    if (this.closed || !record) return;
    const taskId = record.taskId;
    if (!validTaskId(taskId) || this.timers.has(taskId)) return;
    if (!FIREABLE_SET.has(record.status)) return;
    const target = Math.max(Number(record.dueAt) || 0, notBefore);
    const delay = Math.min(Math.max(0, target - Date.now()), MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => this.#onTaskTimer(taskId), delay);
    this.timers.set(taskId, timer);
  }

  #clearTimer(taskId) {
    const timer = this.timers.get(taskId);
    if (timer) clearTimeout(timer);
    this.timers.delete(taskId);
  }

  #onTaskTimer(taskId) {
    this.timers.delete(taskId);
    if (this.closed) return;
    const record = this.activeTasks.get(taskId);
    if (!record) return;
    const now = Date.now();
    if (record.dueAt > now) {
      this.#armScheduled(record);
      return;
    }
    // 已经触发过（attempt > 0）或状态不可再触发：转入待决策，绝不二次投递。
    if (!FIREABLE_SET.has(record.status) || record.attempt > 0) {
      this.#finishTask(taskId, 'delivery_pending', { reason: 'duplicate-fire-suppressed', actor: 'loop' });
      this.#diagnose('duplicate-fire-suppressed', { taskId, status: record.status, attempt: record.attempt });
      return;
    }
    const eventId = taskEventId(taskId);
    if (this.inbox.has(eventId)) {
      // 收件箱里还有同一 taskId 的事件（队列/冻结/失败区/刚提交过）：不发第二遍。
      this.#finishTask(taskId, 'delivery_pending', { reason: 'duplicate-queue-entry', actor: 'loop' });
      this.#diagnose('duplicate-queue-entry', { taskId });
      return;
    }
    const firedAt = now;
    const lateByMs = Math.max(0, firedAt - record.dueAt);
    const meta = {
      taskId,
      key: record.key || this.key,
      target: record.target,
      status: 'processing',
      dueAt: record.dueAt,
      firedAt,
      lateByMs,
      attempt: record.attempt + 1,
    };
    transition(record, 'processing', {
      at: firedAt, reason: 'due', actor: 'loop', firedAt, lateByMs, attempt: record.attempt + 1,
    });
    // 先记“已触发”再入队：即使进程在这里崩溃，重启后也不会把同一 taskId 再发一遍。
    if (!this.#persistAll()) this.#diagnose('fire-write-failed', { taskId });
    this.#rememberTaskEvent(eventId, meta);
    const queued = record.target === 'next-step' && this.running
      ? this.steer(record.input, { eventId, receivedAt: firedAt })
      : this.followup(record.input, { eventId, receivedAt: firedAt });
    if (queued) return;
    this.taskEvents.delete(eventId);
    if (this.closed) {
      // 关闭中：退回待触发状态，重启后按离线到期规则重新处理。
      transition(record, 'queued', { at: Date.now(), reason: 'closed-before-enqueue', actor: 'loop', firedAt: null, lateByMs: null, attempt: 0 });
      this.#persistAll();
      return;
    }
    // 队列满：这不算一次投递尝试，保留原定 dueAt，稍后重新入队。
    transition(record, 'due', { at: Date.now(), reason: 'queue-full-retry', actor: 'loop', firedAt: null, lateByMs: null, attempt: 0 });
    this.#persistAll();
    this.#armScheduled(record, { notBefore: Date.now() + QUEUE_RETRY_MS });
  }

  /**
   * 把任务写进台账并结束它在活动区的位置。
   * 终态（sent/partial/failed/canceled/expired）与“已触发、结果未确认”（delivery_pending）都走这里。
   */
  #finishTask(taskId, status, { reason = '', actor = 'loop', receipt = null, error = null, extra = {} } = {}) {
    const active = this.activeTasks.get(taskId);
    if (!active) return null;
    const record = { ...active, history: Array.isArray(active.history) ? [...active.history] : [] };
    const at = Date.now();
    transition(record, status, { at, reason, actor, finishedAt: isoAt(at), ...extra });
    record.reason = reason || record.reason || null;
    if (receipt !== null) record.receipt = receipt;
    if (error !== null) record.lastError = String(error?.message || error);
    this.taskLedger.set(taskId, record);
    this.activeTasks.delete(taskId);
    this.#clearTimer(taskId);
    this.cancelHandles.delete(taskId);
    this.#trimLedger();
    const persisted = this.#persistAll();
    if (!persisted) this.#diagnose('record-write-failed', { taskId, status });
    // 任务离开活动区就释放了槽位：被恢复上限压成 pending 的任务可以重新挂上（§5.2）。
    this.#releaseOverCapacity();
    return { record: this.#snapshot(record), persisted };
  }

  /** 槽位释放后把 pending（恢复上限）任务重新挂起来。 */
  #releaseOverCapacity() {
    if (this.closed) return;
    const waiting = [...this.activeTasks.values()].filter((record) => record.status === 'pending');
    if (!waiting.length) return;
    let armed = this.timers.size;
    let changed = false;
    for (const record of waiting.sort((left, right) => left.dueAt - right.dueAt)) {
      if (armed >= this.maxScheduled) break;
      transition(record, record.dueAt > Date.now() ? 'queued' : 'due', {
        at: Date.now(), reason: 'slot-released', actor: 'loop',
      });
      if (record.status === 'due') record.target = 'next-turn';
      this.#armScheduled(record);
      armed += 1;
      changed = true;
    }
    if (changed) this.#persistAll();
  }

  /** 轮次提交后补记任务结果：调用方没显式给结果时，记成 delivery_pending（不猜成功）。 */
  #settleDeliveredTasks(batch, { reason }) {
    for (const event of batch.events) {
      const meta = this.taskEvents.get(event.eventId);
      if (!meta) continue;
      const active = this.activeTasks.get(meta.taskId);
      if (active && active.status === 'processing') {
        this.#finishTask(meta.taskId, 'delivery_pending', { reason, actor: 'loop' });
      }
      // 批次级失败要留着重放时的元数据；其他情况这批事件已经离开收件箱。
      if (reason !== 'batch-failed') this.taskEvents.delete(event.eventId);
    }
  }

  #trimLedger() {
    if (this.taskLedger.size <= this.maxTaskRecords) return;
    for (const record of [...this.taskLedger.values()]) {
      if (this.taskLedger.size <= this.maxTaskRecords) break;
      if (AWAITING_OUTCOME_SET.has(record.status)) continue;
      this.taskLedger.delete(record.taskId);
    }
  }

  #nextTaskId(now) {
    this.taskSeq += 1;
    const stamp = Math.max(0, Number(now) || Date.now()).toString(36);
    const salt = Math.random().toString(36).slice(2, 8);
    const id = `t${stamp}${this.taskSeq.toString(36)}${salt}`;
    return id.length <= 128 ? id : id.slice(0, 128);
  }

  #cancelHandle(taskId) {
    const existing = this.cancelHandles.get(taskId);
    if (existing) return existing;
    const handle = () => { this.cancelTask(taskId, { reason: 'canceled-by-caller', actor: 'caller' }); };
    handle.taskId = taskId;
    this.cancelHandles.set(taskId, handle);
    return handle;
  }

  #rememberTaskEvent(eventId, meta) {
    this.taskEvents.set(eventId, meta);
    while (this.taskEvents.size > MAX_TASK_EVENT_ENTRIES) {
      const oldest = this.taskEvents.keys().next().value;
      this.taskEvents.delete(oldest);
    }
  }

  /** 任务元数据快照：结构化字段交给回调，不拼进提示文案（§5.1）。 */
  #taskMetaOf(eventId) {
    const meta = this.taskEvents.get(eventId);
    return meta ? { ...meta } : null;
  }

  #snapshot(record) {
    return {
      ...record,
      input: isPlainObject(record.input) ? { ...record.input } : record.input,
      history: Array.isArray(record.history) ? record.history.map((entry) => ({ ...entry })) : [],
    };
  }

  #diagnose(code, details = {}) {
    const entry = { code, at: new Date().toISOString(), ...details };
    this.diagnostics.push(entry);
    if (this.diagnostics.length > MAX_DIAGNOSTICS) this.diagnostics.splice(0, this.diagnostics.length - MAX_DIAGNOSTICS);
    const error = new Error(`AgentLoop 定时任务诊断：${code}`);
    error.code = code;
    try {
      Promise.resolve(this.onError(error, { kind: 'schedule-store', code, ...details })).catch(() => {});
    } catch { /* reporting must not break scheduling */ }
    return entry;
  }

  #reportQueueError(error, input) {
    try { Promise.resolve(this.onError(error, { kind: 'queue-overflow', input })).catch(() => {}); } catch { /* reporting must not break enqueue */ }
  }

  #enqueue(lane, input, wake, meta) {
    if (this.closed) return false;
    if (this.lifecycle.status === 'deep-sleep' || (lane === LANE_TURN && this.lifecycle.status !== 'active')) {
      const identity = { ...this.#identityOf(input, meta) };
      if (identity.receivedAt === undefined) identity.receivedAt = new Date().toISOString();
      const eventId = String(identity.eventId ?? `${this.key || 'session'}#deferred-${Date.now()}-${this.deferredInputs.length + 1}`);
      if (this.deferredInputs.some((entry) => entry.eventId === eventId)) return true;
      if (this.lifecycle.status === 'deep-sleep') {
        if (this.deferredInputs.length + this.inbox.pendingSize >= this.maxPending) {
          this.#reportQueueError(new Error(`睡眠收件箱已满（最多${this.maxPending}）`), input);
          return false;
        }
        this.deferredInputs.push({ eventId, payload: input, meta: { ...meta, ...identity } });
        if (!this.#persistLifecycle()) {
          this.deferredInputs.pop();
          return false;
        }
        return true;
      }
      if (this.inbox.pendingSize >= this.maxPending) {
        this.#reportQueueError(new Error(`收件箱已满（最多${this.maxPending}）`), input);
        return false;
      }
      const previousLifecycle = this.lifecycle;
      this.lifecycle = transitionLifecycle(this.lifecycle, {
        type: 'ordinary-message', eventId, receivedAt: identity.receivedAt,
      }).state;
      if (!this.#persistLifecycle()) {
        this.lifecycle = previousLifecycle;
        return false;
      }
    }
    const { status } = this.inbox.enqueue(input, { ...meta, ...this.#identityOf(input, meta), lane });
    if (status === 'overflow') return false;
    if (status === 'duplicate') return true;
    if (wake) this.#wake();
    return true;
  }

  #readLifecycleStore() {
    if (!this.lifecycleFile) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.lifecycleFile, 'utf8'));
      if (!parsed || parsed.schemaVersion !== 1 || !parsed.lifecycle || !Array.isArray(parsed.deferredInputs)) return null;
      return parsed;
    } catch (error) {
      if (error.code !== 'ENOENT') this.#diagnose('lifecycle-store-unreadable', { message: String(error?.message || error) });
      return null;
    }
  }

  #restoreLifecycle() {
    const stored = this.#readLifecycleStore();
    if (!stored) return;
    try {
      const { state } = transitionLifecycle(createLifecycleState(), {
        type: 'sleep', jobs: (stored.lifecycle.jobs ?? []).map((job) =>
          job.status === 'running' ? { ...job, status: 'queued' } : job),
      });
      this.lifecycle = {
        ...state,
        status: stored.lifecycle.status === 'active' && state.status !== 'deep-sleep' ? 'active' : state.status,
        changedAt: stored.lifecycle.changedAt ?? state.changedAt,
        wakeRequest: stored.lifecycle.wakeRequest ?? null,
      };
      this.deferredInputs = stored.deferredInputs.filter((entry) =>
        entry && typeof entry.eventId === 'string' && entry.payload && typeof entry.payload === 'object');
    } catch (error) {
      this.#diagnose('lifecycle-store-invalid', { message: String(error?.message || error) });
    }
  }

  #persistLifecycle() {
    if (!this.lifecycleFile) return true;
    const file = this.lifecycleFile;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(temp, JSON.stringify({
        schemaVersion: 1,
        lifecycle: this.lifecycle,
        deferredInputs: this.deferredInputs,
      }, null, 2), 'utf8');
      fs.renameSync(temp, file);
      return true;
    } catch (error) {
      this.#diagnose('lifecycle-store-write-failed', { message: String(error?.message || error) });
      return false;
    }
  }

  #maintenanceActivity = null;
  #maintenanceAbort = null;

  #runMaintenanceJobs() {
    if (!this.#maintenanceActivity) {
      this.#maintenanceAbort = new AbortController();
      this.#maintenanceActivity = Promise.resolve().then(() => this.#drainMaintenanceJobs()).finally(() => {
        this.#maintenanceActivity = null;
        this.#maintenanceAbort = null;
      });
    }
    return this.#maintenanceActivity;
  }

  async #drainMaintenanceJobs() {
    const signal = this.#maintenanceAbort.signal;
    for (const queued of this.lifecycle.jobs.filter((job) => job.status === 'queued')) {
      if (this.closed) break;
      if (signal.aborted) {
        const previous = this.lifecycle;
        this.lifecycle = transitionLifecycle(previous, { type: 'jobs-replaced', jobs: previous.jobs.map((job) =>
          job.status === 'queued' ? { ...job, status: 'canceled', error: 'maintenance-canceled' } : job) }).state;
        if (!this.#persistLifecycle()) {
          this.lifecycle = previous;
          return { ok: false, reason: 'store' };
        }
        break;
      }
      const previousLifecycle = this.lifecycle;
      this.lifecycle = transitionLifecycle(this.lifecycle, {
        type: 'job-updated', jobId: queued.jobId, status: 'running',
      }).state;
      if (!this.#persistLifecycle()) {
        this.lifecycle = previousLifecycle;
        return { ok: false, reason: 'store' };
      }
      const runningLifecycle = this.lifecycle;
      try {
        if (!this.onMaintenanceJob) {
          const error = new Error('maintenance-handler-unavailable');
          error.code = 'MAINTENANCE_BLOCKED';
          throw error;
        }
        const result = await this.onMaintenanceJob({ ...queued }, { signal });
        this.lifecycle = transitionLifecycle(this.lifecycle, {
          type: 'job-updated', jobId: queued.jobId, status: 'completed', result,
        }).state;
      } catch (error) {
        this.lifecycle = transitionLifecycle(this.lifecycle, {
          type: 'job-updated', jobId: queued.jobId,
          status: signal.aborted ? 'canceled' : error?.code === 'MAINTENANCE_BLOCKED' ? 'blocked' : 'failed',
          error: String(error?.message || error),
        }).state;
      }
      if (!this.#persistLifecycle()) {
        this.lifecycle = runningLifecycle;
        return { ok: false, reason: 'store' };
      }
    }
    return { ok: true };
  }

  /**
   * 事件身份：调用方显式给出的 meta 优先；宿主直接把原始适配消息交进来时，
   * 用消息自带的 eventId / receiveSequence / receivedAt 兜底（和会话窗口同一套规则），
   * 保证同一条平台消息重复投递时拿到同一个 eventId。都没有就不传，由收件箱按
   * `key#序号` 生成。
   */
  #identityOf(input, meta) {
    const payload = isPlainObject(input) ? input : null;
    const provided = (value) => (value === undefined || value === null || value === '' ? undefined : value);
    return {
      eventId: provided(meta?.eventId) ?? provided(payload?.eventId),
      sequence: provided(meta?.sequence) ?? provided(payload?.receiveSequence),
      receivedAt: provided(meta?.receivedAt) ?? provided(payload?.receivedAt),
    };
  }

  #wake() {
    if (this.running || this.closed || this.lifecycle.status !== 'active') return;
    // 只有队列里存在新轮次输入时才跑；只有 step 事件时保持空闲，避免空转。
    if (!this.inbox.hasLane(LANE_TURN)) return;
    this.running = true;
    this.activity = this.#drain().finally(() => {
      this.running = false;
      if (!this.closed && this.inbox.hasLane(LANE_TURN)) this.#wake();
    });
  }

  async #drain() {
    while (!this.closed && this.lifecycle.status === 'active') {
      // 轮次批次：当前排在前面的 step 事件 + 触发本轮的那条 turn 事件。
      // 收拢模式（coalesceTurns）下不停在第一条 turn 事件：队列里已经排到的轮次输入
      // 全部冻进同一批，因此模型看到的是"最新那一组"，不会一条条追着旧话题回。
      const batch = this.coalesceTurns
        ? this.inbox.freezeBatch({ lanes: [LANE_STEP, LANE_TURN], max: this.maxTurnBatchItems })
        : this.inbox.freezeBatch({ lanes: [LANE_STEP, LANE_TURN], stopAt: LANE_TURN });
      if (!batch) break;
      this.turn += 1;
      let step = 0;
      while (!this.closed && this.lifecycle.status === 'active') {
        // 第 0 步就是上面冻结的那批；之后的 step 只取冻结之后新到的 step 事件，
        // 期间到达的新轮次输入留在队列里，等下一轮。
        const stepBatch = step === 0 ? batch : this.inbox.freezeBatch({ lanes: [LANE_STEP] });
        if (!stepBatch) break;
        const controller = new AbortController();
        this.abortController = controller;
        try {
          await this.onTurn(stepBatch.inputs, {
            turn: this.turn,
            step,
            loop: this,
            signal: controller.signal,
            batchId: stepBatch.batchId,
            frozenAt: stepBatch.frozenAt,
            attempts: stepBatch.attempts,
            events: stepBatch.events.map((event) => {
              const task = this.#taskMetaOf(event.eventId);
              const described = {
                eventId: event.eventId,
                sequence: event.sequence,
                receivedAt: event.receivedAt,
                lane: event.lane,
              };
              return task ? { ...described, task } : described;
            }),
            task: this.#primaryTaskOf(stepBatch),
            tasks: this.#tasksOf(stepBatch),
            inbox: this.inbox,
          });
          this.inbox.ackBatch(stepBatch);
          this.#ackDeferredInputs(stepBatch);
          this.#settleDeliveredTasks(stepBatch, { reason: 'turn-completed' });
        } catch (error) {
          await this.#settleFailedBatch(stepBatch, error, controller, step);
        } finally {
          if (this.abortController === controller) this.abortController = null;
        }
        step += 1;
      }
    }
  }

  #tasksOf(batch) {
    const out = [];
    for (const event of batch.events) {
      const meta = this.#taskMetaOf(event.eventId);
      if (meta) out.push(meta);
    }
    return out;
  }

  #ackDeferredInputs(batch) {
    const ids = new Set(batch.events.map((event) => event.eventId));
    const next = this.deferredInputs.filter((entry) => !ids.has(entry.eventId));
    if (next.length === this.deferredInputs.length) return;
    const previous = this.deferredInputs;
    this.deferredInputs = next;
    if (!this.#persistLifecycle()) this.deferredInputs = previous;
  }

  #primaryTaskOf(batch) {
    return this.#tasksOf(batch)[0] || null;
  }

  /** 失败批次的归属：中断按已消费处理，其余要么重放回队首，要么留档等显式重放。 */
  async #settleFailedBatch(batch, error, controller, step) {
    let outcome;
    if (controller.signal.aborted) {
      this.inbox.ackBatch(batch);
      // 中断也是“这一批不再重来”：任务的投递结果依然未确认，进待决策清单。
      this.#settleDeliveredTasks(batch, { reason: 'turn-aborted' });
      outcome = 'aborted';
    } else if (batch.attempts + 1 < this.maxAttempts) {
      this.inbox.requeue(batch);
      outcome = 'requeued';
    } else {
      this.inbox.failBatch(batch, { error });
      // 任务级状态不因此判死：批次级 failed 仍可显式 replayFailed，任务记成“结果未确认”。
      this.#settleDeliveredTasks(batch, { reason: 'batch-failed' });
      outcome = 'failed';
    }
    try {
      await this.onError(error, {
        turn: this.turn,
        step,
        batch: batch.inputs,
        batchId: batch.batchId,
        events: batch.events.map((event) => ({ eventId: event.eventId, sequence: event.sequence, receivedAt: event.receivedAt })),
        tasks: this.#tasksOf(batch),
        outcome,
        inbox: this.inbox,
      });
    } catch { /* reporting must not stop the driver */ }
  }
}

export default AgentLoop;
