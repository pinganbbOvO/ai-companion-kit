/**
 * 离线验收/故障框架（T4）。
 *
 * 设计边界：
 * - 真实组件：Brain、Role、Memory、AgentLoop、Inbox、ConversationWindow、
 *   Humanizer、QQ `handleBatch` 及其公开守卫/工具/投递解析。
 * - 只替换外部边界：模型 HTTP（fetch）、QQ 传输（bot.send/setTyping）、
 *   观察落盘（journal sink）。
 * - 只用临时目录和合成输入；不读 `examples/flandre/data/`，不访问外网，
 *   不发真实 QQ 消息，不启动产品服务。
 *
 * 契约来源：`docs/flandre-execution-plan.md` §4.4。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Brain } from '../../packages/companion/src/brain.js';
import { Memory } from '../../packages/companion/src/memory.js';
import { Role } from '../../packages/companion/src/role.js';
import { Humanizer, normalizeDeliveryReceipt } from '../../packages/companion/src/humanize.js';
import { Waker } from '../../packages/companion/src/wake.js';
import { AgentLoop } from '../../packages/companion/src/agent-loop.js';
import { ConversationWindow } from '../../packages/companion/src/conversation-window.js';
import { createModelStub } from './model-stub.mjs';
import { safeError, safeLabel, safeText, sanitizeValue } from './safe.mjs';
import { getScenario } from './scenarios.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OFFLINE_BASE_URL = 'http://offline.invalid/v1';
const DEFAULT_OWNER_ID = 'owner-1';
const DEFAULT_ROLE_CARD = [
  '你是芙兰，一个说话简短、自然的朋友。',
  '不假装做过现实里的事；被问是不是 AI 时如实说明。',
  '对方去忙时表示尊重，不追问。',
].join('\n');
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export const ACCEPTANCE_VERSION = 1;

/** 参数/框架错误（runner 退出码 2）。 */
export class FrameworkError extends Error {
  constructor(code, detail = '') {
    super(detail || code);
    this.name = 'FrameworkError';
    this.code = code;
    this.kind = 'framework';
  }
}

/** 场景断言/超时（runner 退出码 1）。 */
export class ScenarioError extends Error {
  constructor(code, detail = '') {
    super(detail || code);
    this.name = 'ScenarioError';
    this.code = code;
    this.kind = 'scenario';
  }
}

let activeHarness = null;

function offlineFetchBlocked(target) {
  const error = new Error('offline acceptance blocked a non-stub fetch');
  error.code = 'OFFLINE_FETCH_BLOCKED';
  error.target = String(target).slice(0, 80);
  return error;
}

function createClock(now) {
  const base = typeof now === 'function' ? now : () => Date.now();
  let offset = 0;
  const clock = {
    now: () => Number(base()) + offset,
    iso: () => new Date(clock.now()).toISOString(),
    advance(ms) {
      const step = Number(ms);
      if (Number.isFinite(step)) offset += step;
      return clock.now();
    },
  };
  return clock;
}

function createJournal(clock) {
  const events = [];
  let seq = 0;
  return {
    events,
    record(event) {
      seq += 1;
      const entry = { seq, at: clock.iso(), ...(event && typeof event === 'object' ? event : {}) };
      events.push(entry);
      return entry;
    },
  };
}

function createBot({ clock, sendBehavior }) {
  const calls = [];
  let behavior = normalizeSendBehavior(sendBehavior);
  let messageSeq = 0;

  const bot = {
    calls,
    get confirmed() {
      return calls.filter((call) => call.receipt && ['sent', 'accepted'].includes(call.receipt.status));
    },
    async setTyping() {},
    async send(key, text) {
      const index = calls.length;
      const spec = resolveSendBehavior(behavior, { index, key, text, clock });
      const call = {
        index,
        key: String(key ?? ''),
        at: clock.now(),
        text: String(text ?? ''),
        mode: spec.mode || 'custom',
      };
      calls.push(call);
      if (spec.throw) {
        call.thrown = safeError(spec.throw);
        call.receipt = normalizeDeliveryReceipt(null, spec.throw);
        throw spec.throw;
      }
      const result = spec.result;
      call.receipt = normalizeDeliveryReceipt(result);
      call.result = {
        ok: result && typeof result === 'object' ? result.ok : result,
        hasMessageId: Boolean(call.receipt.messageId),
      };
      return result;
    },
    reset(next) {
      behavior = normalizeSendBehavior(next);
    },
  };

  function okResult() {
    messageSeq += 1;
    return { ok: true, data: { message_id: `offline-msg-${messageSeq}` } };
  }

  function normalizeSendBehavior(value) {
    if (value === undefined || value === null) return { kind: 'mode', mode: 'ok' };
    if (typeof value === 'function') return { kind: 'function', fn: value };
    if (Array.isArray(value)) return { kind: 'script', queue: value.map(normalizeSendSpec) };
    return normalizeSendSpec(value);
  }

  function normalizeSendSpec(value) {
    if (typeof value === 'string') return { mode: value };
    if (!value || typeof value !== 'object') return { mode: 'ok' };
    if (value.result !== undefined || value.throw !== undefined) {
      return {
        mode: value.mode || 'custom',
        ...(value.result !== undefined ? { result: value.result } : {}),
        ...(value.throw !== undefined ? { throw: value.throw instanceof Error ? value.throw : new Error(String(value.throw)) } : {}),
      };
    }
    if (value.mode) return { mode: value.mode, result: value.result };
    return { mode: 'ok' };
  }

  function resolveSendBehavior(current, context) {
    if (current.kind === 'function') {
      return normalizeSendSpec(current.fn(context) ?? { mode: 'ok' });
    }
    if (current.kind === 'script') {
      if (!current.queue.length) {
        const error = new Error('acceptance send script exhausted');
        error.code = 'SEND_SCRIPT_EXHAUSTED';
        throw error;
      }
      return resolveMode(current.queue.shift(), context);
    }
    return resolveMode(current, context);
  }

  function resolveMode(spec, context) {
    const mode = spec.mode || 'ok';
    if (mode === 'custom') return spec;
    if (mode === 'ok') return { mode, result: okResult() };
    if (mode === 'accepted') return { mode, result: { ok: true } };
    if (mode === 'fail') return { mode, result: { ok: false, error: 'blocked' } };
    if (mode === 'unknown') {
      return {
        mode,
        result: { ok: false, errorCode: 'transport-timeout', category: 'transport-unknown', error: 'timeout' },
      };
    }
    if (mode === 'throw') {
      const error = new Error('transport disconnected');
      error.code = 'ECONNRESET';
      return { mode, throw: error };
    }
    return { mode, result: okResult() };
  }

  return bot;
}

function createMemory(dataDir, writes) {
  const memory = new Memory({ dir: dataDir });
  const rawLogTurn = memory.logTurn.bind(memory);
  memory.logTurn = (turn = {}) => {
    writes.push({
      where: safeLabel(turn.where || '', 40),
      userId: turn.userId === undefined || turn.userId === null ? null : safeLabel(turn.userId, 40),
      textLength: String(turn.text || '').length,
      replyLength: String(turn.reply || '').length,
      kind: turn.kind ? safeLabel(turn.kind, 32) : null,
    });
    return rawLogTurn(turn);
  };
  return memory;
}

class RecordingBrain extends Brain {
  constructor(options) {
    super(options);
    this.calls = [];
    this.results = [];
  }

  async reply(input = {}) {
    this.calls.push({
      key: String(input.key || ''),
      userId: input.userId === undefined || input.userId === null ? null : String(input.userId),
      text: String(input.text || ''),
      situation: String(input.situation || ''),
      history: Array.isArray(input.history)
        ? input.history.map((entry) => ({ isSelf: Boolean(entry?.isSelf), text: String(entry?.text || '') }))
        : [],
      tools: Array.isArray(input.tools) ? input.tools.length : 0,
      record: input.record !== false,
    });
    const result = await super.reply(input);
    this.results.push(result);
    return result;
  }
}

/**
 * 创建一个隔离的离线验收 harness。
 *
 * @param {{
 *   now?: () => number,
 *   seed?: number,
 *   tempDir?: string,
 *   brainReplies?: Array<any>,
 *   sendBehavior?: any,
 *   fetchImpl?: (url: string, init: object) => Promise<any>,
 *   brainTimeoutMs?: number,
 *   ownerId?: string,
 *   roleCard?: string,
 *   maxInputChars?: number,
 *   keepTemp?: boolean
 * }} [options]
 * @returns {object} { loop, brain, bot, human, memory, journal, clock, cleanup, ... }
 */
export function createHarness(options = {}) {
  if (activeHarness) throw new FrameworkError('harness-active', 'another acceptance harness is still open');
  const {
    now = () => Date.now(),
    seed = 1,
    tempDir: providedTempDir,
    brainReplies = [],
    sendBehavior = { mode: 'ok' },
    fetchImpl,
    brainTimeoutMs = 5000,
    ownerId = DEFAULT_OWNER_ID,
    roleCard = DEFAULT_ROLE_CARD,
    maxInputChars = 24000,
    keepTemp = false,
  } = options;

  const clock = createClock(now);
  const ownsTemp = !providedTempDir;
  const tempDir = providedTempDir ? path.resolve(providedTempDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-acceptance-'));
  fs.mkdirSync(tempDir, { recursive: true });
  const dataDir = path.join(tempDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const rolePath = path.join(tempDir, 'role.md');
  fs.writeFileSync(rolePath, roleCard, 'utf8');

  const model = createModelStub({ replies: brainReplies, now: clock.now });
  const originalFetch = globalThis.fetch;
  const effectiveFetch = typeof fetchImpl === 'function' ? fetchImpl : model.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (!target.startsWith(OFFLINE_BASE_URL)) throw offlineFetchBlocked(target);
    return effectiveFetch(target, init);
  };

  const journal = createJournal(clock);
  const memoryWrites = [];
  const memory = createMemory(dataDir, memoryWrites);
  const role = new Role({ cardPath: rolePath, maxChars: 12000 });
  const modelEvents = [];
  const brain = new RecordingBrain({
    apiKey: 'offline-acceptance',
    baseUrl: OFFLINE_BASE_URL,
    model: 'offline-stub',
    role,
    memory,
    timeoutMs: brainTimeoutMs,
    maxInputChars,
    onEvent: (event) => {
      modelEvents.push({
        type: safeLabel(event?.type || '', 40),
        round: Number.isFinite(Number(event?.round)) ? Number(event.round) : null,
        kind: event?.kind ? safeLabel(event.kind, 40) : null,
        status: Number.isFinite(Number(event?.status)) ? Number(event.status) : null,
        chars: Number.isFinite(Number(event?.chars)) ? Number(event.chars) : null,
        toolCalls: Number.isFinite(Number(event?.toolCalls)) ? Number(event.toolCalls) : null,
      });
    },
  });
  const human = new Humanizer({ enabled: false });
  const waker = new Waker({ names: ['芙兰'], ownerIds: [ownerId], probability: 0 });
  const bot = createBot({ clock, sendBehavior });
  const histories = new Map();
  const latestUserMessages = new Map();
  const userMessageSequences = new Map();
  const loops = [];
  const loopErrors = [];
  const windowErrors = [];
  const windowDuplicates = [];
  const windowDrops = [];
  const defaultKey = `private:${ownerId}`;

  let qqPromise = null;
  let guard = null;
  let window = null;
  let mainLoop = null;
  let mainSessionKey = '';
  let closed = false;

  function reportLoopError(error, meta) {
    loopErrors.push({ ...safeError(error), metaKind: meta?.kind ? safeLabel(meta.kind, 40) : null });
  }

  async function getQQ() {
    if (!qqPromise) {
      qqPromise = import(pathToFileURL(path.join(ROOT, 'examples', 'flandre', 'qq.js')).href);
    }
    return qqPromise;
  }

  function currentLoop() {
    if (!mainLoop) throw new FrameworkError('loop-missing');
    return mainLoop;
  }

  function buildContext(meta = {}) {
    return {
      bot,
      brain,
      human,
      memory,
      waker,
      histories,
      loop: meta.loop || currentLoop(),
      followupConfig: { enabled: true, maxPerDay: 10 },
      latestUserMessages,
      userMessageSequences,
      journal,
      turn: meta.turn ?? null,
      step: meta.step ?? null,
      batchId: meta.batchId ?? null,
      frozenAt: meta.frozenAt ?? null,
      attempts: Number.isFinite(meta.attempts) ? meta.attempts : null,
      events: Array.isArray(meta.events) ? meta.events : [],
      task: meta.task ?? null,
      tasks: Array.isArray(meta.tasks) ? meta.tasks : [],
      alignment: { sleep: async () => {}, now: () => Date.now() },
      scope: { ownerIds: [ownerId] },
    };
  }

  function makeOnTurn() {
    return async (batch, meta = {}) => {
      const qq = await getQQ();
      return qq.handleBatch(buildContext(meta), batch, meta.signal);
    };
  }

  function createLoop({ scheduledFile = path.join(dataDir, 'scheduled.json') } = {}) {
    const loop = new AgentLoop({
      scheduledFile,
      coalesceTurns: true,
      maxPending: 16,
      maxScheduled: 16,
      maxAttempts: 1,
      expireAfterMs: ONE_DAY_MS,
      proactiveExpireAfterMs: 0,
      onTurn: makeOnTurn(),
      onError: reportLoopError,
    });
    loops.push(loop);
    return loop;
  }

  /**
   * 用生产同一个构造入口（qq.js 的 `createSessionAgentLoop`）把主 loop 换成一个
   * 带可信会话 key 的 loop，并记住该 key 供重启时复用。E 套件用它来真正复用生产接线，
   * 不再手填 `loop.key`；B/C 套件仍用默认 loop（key 为空），行为不变。
   */
  async function useSessionKey(key) {
    const sessionKey = String(key ?? '');
    if (!sessionKey.trim()) throw new FrameworkError('missing-session-key');
    const qq = await getQQ();
    if (typeof qq.createSessionAgentLoop !== 'function') throw new FrameworkError('session-loop-factory-missing');
    if (mainLoop) { try { await mainLoop.close(); } catch { /* replacing must not mask result */ } }
    mainSessionKey = sessionKey;
    mainLoop = qq.createSessionAgentLoop({
      key: sessionKey,
      dataDir,
      wake: { maxPendingTurns: 16, maxScheduledTasks: 16, maxBatchItems: 12 },
      onError: reportLoopError,
      onTurn: makeOnTurn(),
    });
    loops.push(mainLoop);
    return mainLoop;
  }

  async function ensureGuard() {
    if (!guard) {
      const qq = await getQQ();
      guard = qq.createScopeGuard({ ownerIds: [ownerId], journal });
    }
    return guard;
  }

  async function ensureWindow() {
    if (!window) {
      window = new ConversationWindow({
        windowMs: 15,
        maxItems: 12,
        onFlush: async (items, batch) => {
          const sequence = Math.max(0, ...batch.events.map((event) => Number(event.sequence) || 0));
          currentLoop().followup({ items }, {
            eventId: batch.batchId,
            sequence: sequence || undefined,
            receivedAt: batch.frozenAt,
          });
        },
        onError: (error, meta) => {
          windowErrors.push({ ...safeError(error), key: safeLabel(meta?.key || '', 40) });
        },
        onDuplicate: (identity) => {
          windowDuplicates.push({ eventId: safeLabel(identity?.eventId || '', 60) });
        },
        onDrop: (reason, meta) => {
          windowDrops.push({ reason: safeLabel(reason || '', 40), key: safeLabel(meta?.key || '', 40) });
        },
      });
    }
    return window;
  }

  function normalizeMessage(input = {}) {
    const key = String(input.key || defaultKey);
    return {
      key,
      userId: input.userId === undefined || input.userId === null ? null : String(input.userId),
      name: String(input.name || '朋友'),
      isGroup: input.isGroup === true,
      text: String(input.text || ''),
      ...(input.eventId ? { eventId: String(input.eventId) } : {}),
      ...(input.receivedAt ? { receivedAt: String(input.receivedAt) } : {}),
    };
  }

  async function deliver(message) {
    const qqGuard = await ensureGuard();
    const win = await ensureWindow();
    const msg = normalizeMessage(message);
    if (!qqGuard.accept(msg)) {
      const ignored = journal.events.at(-1);
      return { accepted: false, reason: ignored?.reason || 'out-of-scope', sequence: null };
    }
    const sequence = (userMessageSequences.get(msg.key) || 0) + 1;
    userMessageSequences.set(msg.key, sequence);
    msg.receiveSequence = sequence;
    msg.receivedAt = msg.receivedAt || clock.iso();
    latestUserMessages.set(msg.key, clock.now());
    await win.push(msg.key, msg, {
      eligible: true,
      eventId: msg.eventId || `${msg.key}#${sequence}`,
      sequence,
      receivedAt: msg.receivedAt,
    });
    await win.flush(msg.key);
    return { accepted: true, sequence, key: msg.key };
  }

  async function deliverBatch(messages = []) {
    const qqGuard = await ensureGuard();
    const win = await ensureWindow();
    const accepted = [];
    const rejected = [];
    for (const input of messages) {
      const msg = normalizeMessage(input);
      if (!qqGuard.accept(msg)) {
        rejected.push({ key: msg.key, reason: journal.events.at(-1)?.reason || 'out-of-scope' });
        continue;
      }
      const sequence = (userMessageSequences.get(msg.key) || 0) + 1;
      userMessageSequences.set(msg.key, sequence);
      msg.receiveSequence = sequence;
      msg.receivedAt = msg.receivedAt || clock.iso();
      latestUserMessages.set(msg.key, clock.now());
      accepted.push(msg);
    }
    const keys = new Set(accepted.map((msg) => msg.key));
    for (const msg of accepted) {
      await win.push(msg.key, msg, {
        eligible: true,
        eventId: msg.eventId || `${msg.key}#${msg.receiveSequence}`,
        sequence: msg.receiveSequence,
        receivedAt: msg.receivedAt,
      });
    }
    for (const key of keys) await win.flush(key);
    return { accepted: accepted.length, rejected, keys: [...keys] };
  }

  async function handleBatchDirect(entries) {
    const qq = await getQQ();
    const list = Array.isArray(entries) ? entries : [entries];
    const prepared = list.map((entry) => {
      if (entry && typeof entry === 'object' && entry.kind === 'scheduled') return entry;
      const msg = normalizeMessage(entry);
      const sequence = (userMessageSequences.get(msg.key) || 0) + 1;
      userMessageSequences.set(msg.key, sequence);
      msg.receiveSequence = sequence;
      msg.receivedAt = msg.receivedAt || clock.iso();
      latestUserMessages.set(msg.key, clock.now());
      return msg;
    });
    const meta = {
      loop: currentLoop(),
      turn: null,
      step: 0,
      batchId: `direct:${journal.events.length}`,
      frozenAt: clock.iso(),
      attempts: 0,
      events: [],
      task: null,
      tasks: [],
    };
    return qq.handleBatch(buildContext(meta), prepared, undefined);
  }

  async function replaceLoop({ scheduledFile } = {}) {
    const previous = currentLoop();
    const target = scheduledFile || previous.scheduledFile;
    await previous.close();
    if (mainSessionKey) {
      // 带可信 key 的主 loop（E 套件）：重启沿用同一 key，路径由工厂按 key 哈希确定性重建。
      const qq = await getQQ();
      mainLoop = qq.createSessionAgentLoop({
        key: mainSessionKey,
        dataDir,
        wake: { maxPendingTurns: 16, maxScheduledTasks: 16, maxBatchItems: 12 },
        onError: reportLoopError,
        onTurn: makeOnTurn(),
      });
      loops.push(mainLoop);
    } else {
      mainLoop = createLoop({ scheduledFile: target });
    }
    return mainLoop;
  }

  async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 10, label = 'condition' } = {}) {
    const started = Date.now();
    while (Date.now() - started <= timeoutMs) {
      let ok = false;
      try { ok = Boolean(await predicate()); } catch { ok = false; }
      if (ok) return true;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new ScenarioError('wait-timeout', label);
  }

  function taskSummary() {
    return currentLoop().taskStates().map((task) => ({
      taskId: safeLabel(task.taskId || '', 60),
      status: safeLabel(task.status || '', 32),
      dueAt: Number.isFinite(Number(task.dueAt)) ? Number(task.dueAt) : null,
      lateByMs: Number.isFinite(Number(task.lateByMs)) ? Number(task.lateByMs) : null,
      attempt: Number.isFinite(Number(task.attempt)) ? Number(task.attempt) : null,
      reason: task.reason ? safeLabel(task.reason, 40) : null,
      historyCount: Array.isArray(task.history) ? task.history.length : 0,
    }));
  }

  function deliverySummary() {
    const statusCounts = {};
    for (const call of bot.calls) {
      const status = call.receipt?.status || 'unknown';
      statusCounts[status] = (statusCounts[status] || 0) + 1;
    }
    return {
      attempts: bot.calls.length,
      confirmed: bot.calls.filter((call) => call.receipt && ['sent', 'accepted'].includes(call.receipt.status)).length,
      statusCounts,
      keys: [...new Set(bot.calls.map((call) => safeLabel(call.key, 40)))],
    };
  }

  function journalSummary() {
    const counts = {};
    const events = [];
    for (const event of journal.events) {
      const type = safeLabel(event.type || 'unknown', 40);
      counts[type] = (counts[type] || 0) + 1;
      const entry = { seq: event.seq, type };
      for (const key of [
        'status', 'outcome', 'decision', 'kind', 'phase', 'action', 'ok', 'sent',
        'confirmed', 'accepted', 'failed', 'unknown', 'taskId', 'taskStatus',
        'reason', 'source', 'silent', 'recorded', 'affected', 'retained',
      ]) {
        if (event[key] !== undefined) entry[key] = sanitizeValue(event[key]);
      }
      events.push(entry);
    }
    return { counts, events };
  }

  function facts() {
    const tasks = currentLoop().taskStates();
    const toolCalls = brain.results.reduce((total, result) => total + (Array.isArray(result.toolResults) ? result.toolResults.length : 0), 0);
    const toolErrors = brain.results.reduce((total, result) => total + (Array.isArray(result.toolResults)
      ? result.toolResults.filter((entry) => entry?.result?.ok === false).length
      : 0), 0);
    return {
      modelRequests: model.requests.length,
      modelAttempts: model.attempts.length,
      brainCalls: brain.calls.length,
      toolCalls,
      toolErrors,
      sendAttempts: bot.calls.length,
      deliveries: bot.calls.filter((call) => call.receipt && ['sent', 'accepted'].includes(call.receipt.status)).length,
      memoryTurns: memoryWrites.length,
      memoryReplies: memoryWrites.filter((write) => write.replyLength > 0).length,
      tasks: tasks.length,
      journalEvents: journal.events.length,
      loopErrors: loopErrors.length,
      windowErrors: windowErrors.length,
      windowDuplicates: windowDuplicates.length,
    };
  }

  function configure(next = {}) {
    if (next.brainReplies !== undefined) model.reset(next.brainReplies);
    if (next.sendBehavior !== undefined) bot.reset(next.sendBehavior);
  }

  async function cleanup({ keepArtifacts = false } = {}) {
    if (closed) return;
    closed = true;
    try { if (window) await window.close(); } catch { /* close must not mask scenario result */ }
    for (const loop of loops) {
      try { await loop.close(); } catch { /* best effort */ }
    }
    globalThis.fetch = originalFetch;
    if (activeHarness === harness) activeHarness = null;
    if (ownsTemp && !keepArtifacts && !keepTemp) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
    }
  }

  mainLoop = createLoop();

  const harness = {
    version: ACCEPTANCE_VERSION,
    seed,
    tempDir,
    dataDir,
    ownerId,
    defaultKey,
    clock,
    model,
    brain,
    bot,
    human,
    memory,
    role,
    journal,
    modelEvents,
    memoryWrites,
    loopErrors,
    windowErrors,
    windowDuplicates,
    windowDrops,
    get loop() { return currentLoop(); },
    get qq() { return getQQ(); },
    get closed() { return closed; },
    deliver,
    deliverBatch,
    handleBatchDirect,
    createLoop,
    useSessionKey,
    replaceLoop,
    waitFor,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0))),
    configure,
    cleanup,
    facts,
    taskSummary,
    deliverySummary,
    journalSummary,
  };

  activeHarness = harness;
  return harness;
}

function withTimeout(promise, timeoutMs) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new ScenarioError('scenario-timeout')), timeoutMs);
  });
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function createScenarioContext(harness, steps, diagnostics, artifacts) {
  const check = (name, condition, options = {}) => {
    const ok = Boolean(condition);
    const step = { name: safeText(name, 80), ok };
    if (options.expected !== undefined) step.expected = sanitizeValue(options.expected);
    if (options.actual !== undefined) step.actual = sanitizeValue(options.actual);
    if (options.code) step.code = safeLabel(options.code, 60);
    steps.push(step);
    return ok;
  };
  const require = (name, condition, options = {}) => {
    if (!check(name, condition, options)) {
      throw new ScenarioError('assertion-failed', safeLabel(name, 80));
    }
    return true;
  };
  const diagnostic = (code, detail) => {
    const entry = { code: safeLabel(code, 80) };
    if (detail !== undefined) entry.detail = sanitizeValue(detail);
    diagnostics.push(entry);
    return entry;
  };
  const artifact = (kind, value) => {
    artifacts.push({ kind: safeLabel(kind, 40), value: sanitizeValue(value) });
    return artifacts.at(-1);
  };
  return { harness, check, require, diagnostic, artifact };
}

/**
 * 运行一个场景。返回结构固定：{ id, ok, status, steps, diagnostics, artifacts, facts }。
 *
 * @param {string} id
 * @param {{ harness: object, scenarioOptions?: object }} options
 */
export async function runScenario(id, { harness, scenarioOptions } = {}) {
  if (!harness || typeof harness.cleanup !== 'function') throw new FrameworkError('missing-harness');
  const scenario = getScenario(id);
  if (!scenario) throw new FrameworkError('unknown-scenario', String(id || ''));
  if (scenarioOptions) harness.configure(scenarioOptions);

  let probe = { covered: true };
  if (typeof scenario.probe === 'function') {
    try {
      probe = await scenario.probe();
    } catch {
      probe = { covered: false, reason: 'probe-failed' };
    }
  }
  if (probe && probe.covered === false) {
    return {
      id: scenario.id,
      suite: scenario.suite,
      title: scenario.title,
      status: 'not-covered',
      ok: false,
      durationMs: 0,
      steps: [],
      diagnostics: [{ code: 'not-covered', detail: sanitizeValue(probe.reason || 'unsupported') }],
      artifacts: [],
      facts: harness.facts(),
    };
  }

  const steps = [];
  const diagnostics = [];
  const artifacts = [];
  const context = createScenarioContext(harness, steps, diagnostics, artifacts);
  const startedAt = Date.now();
  let failure = null;
  let productLogs = 0;

  // 产品入口会往 console 打正文片段（例如收到的消息）。验收输出不允许
  // 把正文带到终端/CI 日志里，因此场景执行期间静默产品日志，只记条数。
  const originalConsole = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => { productLogs += 1; };
  console.warn = () => { productLogs += 1; };
  console.error = () => { productLogs += 1; };
  try {
    await withTimeout(Promise.resolve().then(() => scenario.run(context)), scenario.timeoutMs || 20000);
  } catch (error) {
    failure = error;
    if (error instanceof ScenarioError) diagnostics.push({ code: safeLabel(error.code, 60) });
    else diagnostics.push({ code: 'scenario-error', ...safeError(error) });
  } finally {
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
  }

  if (!steps.length && !failure) diagnostics.push({ code: 'no-checks' });
  const ok = !failure && steps.length > 0 && steps.every((step) => step.ok);

  artifacts.push({ kind: 'journal', value: harness.journalSummary() });
  artifacts.push({ kind: 'tasks', value: harness.taskSummary() });
  artifacts.push({ kind: 'delivery', value: harness.deliverySummary() });

  return {
    id: scenario.id,
    suite: scenario.suite,
    title: scenario.title,
    status: ok ? 'passed' : 'failed',
    ok,
    durationMs: Date.now() - startedAt,
    steps,
    diagnostics,
    artifacts,
    facts: { ...harness.facts(), productLogs },
  };
}

export default createHarness;
