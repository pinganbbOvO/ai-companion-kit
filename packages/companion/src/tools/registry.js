/**
 * 工具注册表 / 风险分级 / 超时 / 审计（E0 / T7）
 * ─────────────────────────────────────────────────────────────
 * 只做进程内编排与权限门：不执行 shell、不访问网络、不接 phone/qzone。
 *
 * 参数边界：E0 只接受严格 JSON 值（null/boolean/有限 number/string/数组/普通对象）。
 * Buffer/TypedArray/undefined/NaN/Infinity/function/symbol/bigint/循环/Date/Map/Set/
 * 访问器属性一律拒绝，避免不同动作共享 digest。执行前把参数规范化为不可变快照，
 * 确认绑定与工具实际执行都使用同一份快照。
 *
 * 审计只记录工具名、风险、参数数量与摘要（sha256）、结果码、执行状态；
 * 不记录参数值/正文/密钥。外部字符串先做格式校验，非法值统一记为 invalid。
 *
 * 超时/取消：无副作用的工具可标记 not-completed 并允许安全重试；有副作用的工具
 * 只能标记 possibly-executed / outcome=unknown，不自动重试。本模块不提供重试。
 */

import crypto from 'node:crypto';

export const TOOL_RISK = Object.freeze({
  READ_ONLY: 'read-only',
  REVERSIBLE: 'reversible',
  CONFIRM: 'confirm',
  HIGH_RISK: 'high-risk',
});

export const TOOL_EXECUTION = Object.freeze({
  NOT_STARTED: 'not-started',
  COMPLETED: 'completed',
  NOT_COMPLETED: 'not-completed',
  POSSIBLY_EXECUTED: 'possibly-executed',
});

export const TOOL_ERROR = Object.freeze({
  INVALID_TOOL: 'invalid-tool',
  DUPLICATE_TOOL: 'duplicate-tool',
  UNKNOWN_TOOL: 'unknown-tool',
  INVALID_ARGS: 'invalid-args',
  NOT_ALLOWED_IN_SCHEDULED: 'not-allowed-in-scheduled',
  HIGH_RISK_DENIED: 'high-risk-denied',
  CONFIRMATION_REQUIRED: 'confirmation-required',
  CONFIRMATION_DENIED: 'confirmation-denied',
  CONFIRMATION_EXPIRED: 'confirmation-expired',
  CONFIRMATION_UNKNOWN: 'confirmation-unknown',
  CONFIRMATION_MISMATCH: 'confirmation-mismatch',
  CONFIRMATION_CONSUMED: 'confirmation-consumed',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  TOOL_ERROR: 'tool-error',
});

export const DEFAULT_TOOL_TIMEOUT_MS = 5000;
export const MAX_TOOL_TIMEOUT_MS = 60000;

const RISK_VALUES = new Set(Object.values(TOOL_RISK));
const NAME_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const CONFIRMATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_NAME_CHARS = 64;
const MAX_AUDIT_ENTRIES = 200;
const AUDIT_CODES = new Set([...Object.values(TOOL_ERROR), 'ok']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function toolError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidArgs(path, reason) {
  const error = new Error(reason);
  error.path = path;
  error.reason = reason;
  return error;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function encodeJsonValue(value, seen, path) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw invalidArgs(path, 'non-finite-number');
    if (Object.is(value, -0)) throw invalidArgs(path, 'negative-zero');
    return JSON.stringify(value);
  }
  if (type !== 'object') throw invalidArgs(path, `unsupported-${type}`);

  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    throw invalidArgs(path, 'binary-not-allowed');
  }
  if (seen.has(value)) throw invalidArgs(path, 'circular');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0) throw invalidArgs(path, 'symbol-key');
      const length = value.length;
      const parts = [];
      for (let index = 0; index < length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) throw invalidArgs(`${path}[${index}]`, 'sparse-array');
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          throw invalidArgs(`${path}[${index}]`, 'accessor');
        }
        parts.push(encodeJsonValue(descriptor.value, seen, `${path}[${index}]`));
      }
      if (Object.keys(value).length !== length) throw invalidArgs(path, 'array-extra-property');
      return `[${parts.join(',')}]`;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw invalidArgs(path, 'non-plain-object');
    if (Object.getOwnPropertySymbols(value).length > 0) throw invalidArgs(path, 'symbol-key');
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      if (key === '__proto__') throw invalidArgs(`${path}.${key}`, 'forbidden-key');
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        throw invalidArgs(`${path}.${key}`, 'accessor');
      }
      parts.push(`${JSON.stringify(key)}:${encodeJsonValue(descriptor.value, seen, `${path}.${key}`)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * 严格 JSON 规范化。成功时返回 canonical 文本与带域分离前缀的 sha256；
 * 失败时返回 {ok:false, code:'invalid-args', path, reason}，不包含参数值。
 */
export function canonicalizeArgs(args) {
  try {
    const canonical = encodeJsonValue(args, new WeakSet(), '$');
    return Object.freeze({
      ok: true,
      canonical,
      digest: sha256(`e0-json-v1\n${canonical}`),
    });
  } catch (error) {
    return Object.freeze({
      ok: false,
      code: TOOL_ERROR.INVALID_ARGS,
      path: redactPath(error?.path),
      reason: typeof error?.reason === 'string' ? error.reason : 'invalid-json',
    });
  }
}

/** 参数摘要：只暴露 sha256；非严格 JSON 返回 'unavailable'，绝不按长度/类型近似。 */
export function digestArgs(args) {
  const result = canonicalizeArgs(args);
  return result.ok ? result.digest : 'unavailable';
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function summarizeArgs(canonical, args) {
  if (!canonical.ok || !isPlainObject(args)) return Object.freeze({ count: 0, digest: 'unavailable' });
  return Object.freeze({ count: Object.keys(args).length, digest: canonical.digest });
}

function safeToolName(name) {
  return typeof name === 'string' && name.length <= MAX_NAME_CHARS && NAME_RE.test(name) ? name : 'invalid';
}

function safeConfirmationId(value) {
  return typeof value === 'string' && CONFIRMATION_ID_RE.test(value) ? value : 'invalid';
}

function redactPath(path) {
  return typeof path === 'string' ? path.replace(/\.[^.[\]]+/g, '.*') : '$';
}

function normalizeGateCode(code) {
  if (code === 'confirmation-not-resolved') return TOOL_ERROR.CONFIRMATION_REQUIRED;
  if (code === 'confirmation-already-resolved') return TOOL_ERROR.CONFIRMATION_CONSUMED;
  if (typeof code === 'string' && code.startsWith('confirmation-') && AUDIT_CODES.has(code)) return code;
  return TOOL_ERROR.CONFIRMATION_DENIED;
}

function normalizeTool(tool) {
  if (!isPlainObject(tool)) throw toolError(TOOL_ERROR.INVALID_TOOL, 'tool descriptor must be a plain object');
  const name = typeof tool.name === 'string' ? tool.name.trim() : '';
  if (!NAME_RE.test(name) || name.length > MAX_NAME_CHARS) {
    throw toolError(TOOL_ERROR.INVALID_TOOL, 'tool name must match [a-z][a-z0-9]*(.[_-][a-z0-9]+)*');
  }
  if (!isPlainObject(tool.schema)) throw toolError(TOOL_ERROR.INVALID_TOOL, 'tool schema must be a plain object');
  if (!RISK_VALUES.has(tool.risk)) throw toolError(TOOL_ERROR.INVALID_TOOL, 'tool risk is not recognized');
  if (typeof tool.execute !== 'function') throw toolError(TOOL_ERROR.INVALID_TOOL, 'tool execute must be a function');
  const timeoutMs = tool.timeoutMs === undefined ? DEFAULT_TOOL_TIMEOUT_MS : tool.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TOOL_TIMEOUT_MS) {
    throw toolError(TOOL_ERROR.INVALID_TOOL, `tool timeoutMs must be an integer between 1 and ${MAX_TOOL_TIMEOUT_MS}`);
  }
  return Object.freeze({
    name,
    schema: tool.schema,
    risk: tool.risk,
    requiresConfirmation: tool.requiresConfirmation === true
      || tool.risk === TOOL_RISK.CONFIRM
      || tool.risk === TOOL_RISK.HIGH_RISK,
    timeoutMs,
    sideEffect: tool.sideEffect === true,
    allowedInScheduled: tool.allowedInScheduled === true,
    execute: tool.execute,
  });
}

function summarizeTool(tool) {
  return Object.freeze({
    name: tool.name,
    risk: tool.risk,
    requiresConfirmation: tool.requiresConfirmation,
    timeoutMs: tool.timeoutMs,
    sideEffect: tool.sideEffect,
    allowedInScheduled: tool.allowedInScheduled,
  });
}

function copyAudit(entry) {
  return Object.freeze({
    ...entry,
    args: Object.freeze({ ...entry.args }),
  });
}

export class ToolRegistry {
  #tools = new Map();
  #audit = [];
  #now;
  #maxAudit;

  constructor({ now = Date.now, maxAudit = MAX_AUDIT_ENTRIES } = {}) {
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (!Number.isInteger(maxAudit) || maxAudit < 1) throw new TypeError('maxAudit must be a positive integer');
    this.#now = now;
    this.#maxAudit = maxAudit;
  }

  register(tool) {
    const descriptor = normalizeTool(tool);
    if (this.#tools.has(descriptor.name)) {
      throw toolError(TOOL_ERROR.DUPLICATE_TOOL, 'tool is already registered');
    }
    this.#tools.set(descriptor.name, descriptor);
    return summarizeTool(descriptor);
  }

  list() {
    return [...this.#tools.values()].map(summarizeTool);
  }

  audits() {
    return this.#audit.map(copyAudit);
  }

  #finish(base, outcome, startedAt, ctx, meta) {
    const code = AUDIT_CODES.has(outcome.code) ? outcome.code : TOOL_ERROR.TOOL_ERROR;
    const error = outcome.error
      ? {
        ...outcome.error,
        code,
        message: typeof outcome.error.message === 'string' ? outcome.error.message : 'tool execution failed',
      }
      : undefined;
    const durationMs = Math.max(0, this.#now() - startedAt);
    const audit = Object.freeze({
      tool: base.tool,
      risk: meta.risk,
      sideEffect: meta.sideEffect === true,
      args: meta.args,
      outcome: outcome.outcome,
      code,
      execution: meta.execution || TOOL_EXECUTION.NOT_STARTED,
      retryable: meta.retryable === true,
      durationMs,
      at: startedAt,
      ...(base.confirmationId ? { confirmationId: base.confirmationId } : {}),
    });
    this.#audit.push(audit);
    if (this.#audit.length > this.#maxAudit) this.#audit.shift();

    const sink = typeof ctx?.auditSink === 'function'
      ? ctx.auditSink
      : (typeof ctx?.auditSink?.record === 'function' ? ctx.auditSink.record.bind(ctx.auditSink) : null);
    if (sink) {
      try { sink(copyAudit(audit)); } catch { /* 审计失败不改变工具结果 */ }
    }

    return {
      ok: outcome.ok === true,
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(error ? { error } : {}),
      audit,
    };
  }

  async execute(name, args, ctx = {}) {
    const startedAt = this.#now();
    const descriptor = this.#tools.get(name);
    const base = { tool: descriptor ? descriptor.name : safeToolName(name) };
    if (!descriptor) {
      return this.#finish(base, {
        ok: false,
        outcome: 'error',
        code: TOOL_ERROR.UNKNOWN_TOOL,
        error: { code: TOOL_ERROR.UNKNOWN_TOOL, message: 'unknown tool' },
      }, startedAt, ctx, {
        risk: null,
        sideEffect: false,
        args: summarizeArgs({ ok: false }, null),
        execution: TOOL_EXECUTION.NOT_STARTED,
        retryable: false,
      });
    }

    if (!isPlainObject(args)) {
      return this.#finish(base, {
        ok: false,
        outcome: 'error',
        code: TOOL_ERROR.INVALID_ARGS,
        error: { code: TOOL_ERROR.INVALID_ARGS, message: 'tool arguments must be strict JSON objects' },
      }, startedAt, ctx, {
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        args: summarizeArgs({ ok: false }, null),
        execution: TOOL_EXECUTION.NOT_STARTED,
        retryable: false,
      });
    }

    const canonical = canonicalizeArgs(args);
    const argsSummary = summarizeArgs(canonical, args);
    if (!canonical.ok) {
      return this.#finish(base, {
        ok: false,
        outcome: 'error',
        code: TOOL_ERROR.INVALID_ARGS,
        error: { code: TOOL_ERROR.INVALID_ARGS, message: 'tool arguments must be strict JSON objects' },
      }, startedAt, ctx, {
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        args: argsSummary,
        execution: TOOL_EXECUTION.NOT_STARTED,
        retryable: false,
      });
    }
    const frozenArgs = deepFreeze(JSON.parse(canonical.canonical));

    if (ctx?.scheduled === true && descriptor.allowedInScheduled !== true) {
      return this.#finish(base, {
        ok: false,
        outcome: 'denied',
        code: TOOL_ERROR.NOT_ALLOWED_IN_SCHEDULED,
        error: { code: TOOL_ERROR.NOT_ALLOWED_IN_SCHEDULED, message: 'tool is not allowed in scheduled runs' },
      }, startedAt, ctx, {
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        args: argsSummary,
        execution: TOOL_EXECUTION.NOT_STARTED,
        retryable: false,
      });
    }

    if (descriptor.risk === TOOL_RISK.HIGH_RISK) {
      return this.#finish(base, {
        ok: false,
        outcome: 'denied',
        code: TOOL_ERROR.HIGH_RISK_DENIED,
        error: { code: TOOL_ERROR.HIGH_RISK_DENIED, message: 'high-risk tools are disabled in E0' },
      }, startedAt, ctx, {
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        args: argsSummary,
        execution: TOOL_EXECUTION.NOT_STARTED,
        retryable: false,
      });
    }

    const externalSignal = ctx?.signal;
    if (externalSignal && externalSignal.aborted === true) {
      return this.#finish(base, {
        ok: false,
        outcome: 'cancelled',
        code: TOOL_ERROR.CANCELLED,
        error: {
          code: TOOL_ERROR.CANCELLED,
          message: 'tool execution was cancelled before start',
          execution: TOOL_EXECUTION.NOT_STARTED,
          retryable: true,
        },
      }, startedAt, ctx, {
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        args: argsSummary,
        execution: TOOL_EXECUTION.NOT_STARTED,
        retryable: true,
      });
    }

    if (descriptor.requiresConfirmation) {
      const broker = ctx?.confirmations;
      const rawConfirmationId = typeof ctx?.confirmationId === 'string' ? ctx.confirmationId : '';
      if (rawConfirmationId) base.confirmationId = safeConfirmationId(rawConfirmationId);
      if (!rawConfirmationId || !broker || typeof broker.consume !== 'function') {
        return this.#finish(base, {
          ok: false,
          outcome: 'confirmation-required',
          code: TOOL_ERROR.CONFIRMATION_REQUIRED,
          error: { code: TOOL_ERROR.CONFIRMATION_REQUIRED, message: 'explicit confirmation is required' },
        }, startedAt, ctx, {
          risk: descriptor.risk,
          sideEffect: descriptor.sideEffect,
          args: argsSummary,
          execution: TOOL_EXECUTION.NOT_STARTED,
          retryable: false,
        });
      }
      if (!CONFIRMATION_ID_RE.test(rawConfirmationId)) {
        base.confirmationId = 'invalid';
        return this.#finish(base, {
          ok: false,
          outcome: 'denied',
          code: TOOL_ERROR.CONFIRMATION_UNKNOWN,
          error: { code: TOOL_ERROR.CONFIRMATION_UNKNOWN, message: 'confirmation id is invalid' },
        }, startedAt, ctx, {
          risk: descriptor.risk,
          sideEffect: descriptor.sideEffect,
          args: argsSummary,
          execution: TOOL_EXECUTION.NOT_STARTED,
          retryable: false,
        });
      }
      let gate;
      try {
        gate = broker.consume(rawConfirmationId, { tool: descriptor.name, argsDigest: argsSummary.digest });
      } catch {
        gate = { ok: false, code: TOOL_ERROR.CONFIRMATION_UNKNOWN };
      }
      if (!gate?.ok) {
        const code = normalizeGateCode(gate?.code);
        return this.#finish(base, {
          ok: false,
          outcome: 'denied',
          code,
          error: { code, message: 'confirmation was not granted for this exact action' },
        }, startedAt, ctx, {
          risk: descriptor.risk,
          sideEffect: descriptor.sideEffect,
          args: argsSummary,
          execution: TOOL_EXECUTION.NOT_STARTED,
          retryable: false,
        });
      }
    }

    const timeoutMs = Math.min(descriptor.timeoutMs, MAX_TOOL_TIMEOUT_MS);
    const controller = new AbortController();
    let timer = null;
    let onExternalAbort = null;
    let timeoutFailure = null;
    let cancelFailure = null;
    let settleReason = null;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (!settleReason) settleReason = 'timeout';
        timeoutFailure = toolError(TOOL_ERROR.TIMEOUT, 'tool timed out');
        controller.abort();
        reject(timeoutFailure);
      }, timeoutMs);
      timer.unref?.();
    });
    const cancellation = new Promise((resolve, reject) => {
      if (!externalSignal || typeof externalSignal.addEventListener !== 'function') return;
      onExternalAbort = () => {
        if (settleReason) return;
        settleReason = 'cancelled';
        cancelFailure = toolError(TOOL_ERROR.CANCELLED, 'tool execution was cancelled');
        controller.abort();
        reject(cancelFailure);
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    });

    try {
      const toolCtx = { ...(ctx && typeof ctx === 'object' ? ctx : {}) };
      delete toolCtx.confirmations;
      delete toolCtx.confirmationId;
      delete toolCtx.signal;
      const result = await Promise.race([
        Promise.resolve().then(() => descriptor.execute(frozenArgs, { ...toolCtx, signal: controller.signal })),
        timeout,
        cancellation,
      ]);
      return this.#finish(base, {
        ok: true,
        outcome: 'ok',
        code: 'ok',
        result,
      }, startedAt, ctx, {
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        args: argsSummary,
        execution: TOOL_EXECUTION.COMPLETED,
        retryable: false,
      });
    } catch {
      const execution = descriptor.sideEffect
        ? TOOL_EXECUTION.POSSIBLY_EXECUTED
        : TOOL_EXECUTION.NOT_COMPLETED;
      if (settleReason === 'timeout') {
        return this.#finish(base, {
          ok: false,
          outcome: descriptor.sideEffect ? 'unknown' : 'timeout',
          code: TOOL_ERROR.TIMEOUT,
          error: {
            code: TOOL_ERROR.TIMEOUT,
            message: descriptor.sideEffect
              ? 'tool timed out; execution state is unknown'
              : 'tool timed out before completion',
            execution,
            retryable: !descriptor.sideEffect,
          },
        }, startedAt, ctx, {
          risk: descriptor.risk,
          sideEffect: descriptor.sideEffect,
          args: argsSummary,
          execution,
          retryable: !descriptor.sideEffect,
        });
      }
      if (settleReason === 'cancelled') {
        return this.#finish(base, {
          ok: false,
          outcome: 'cancelled',
          code: TOOL_ERROR.CANCELLED,
          error: {
            code: TOOL_ERROR.CANCELLED,
            message: descriptor.sideEffect
              ? 'tool execution was cancelled; execution state is unknown'
              : 'tool execution was cancelled',
            execution,
            retryable: !descriptor.sideEffect,
          },
        }, startedAt, ctx, {
          risk: descriptor.risk,
          sideEffect: descriptor.sideEffect,
          args: argsSummary,
          execution,
          retryable: !descriptor.sideEffect,
        });
      }
      return this.#finish(base, {
        ok: false,
        outcome: 'error',
        code: TOOL_ERROR.TOOL_ERROR,
        error: {
          code: TOOL_ERROR.TOOL_ERROR,
          message: descriptor.sideEffect
            ? 'tool execution failed; execution state is unknown'
            : 'tool execution failed',
          execution,
          retryable: false,
        },
      }, startedAt, ctx, {
        risk: descriptor.risk,
        sideEffect: descriptor.sideEffect,
        args: argsSummary,
        execution,
        retryable: false,
      });
    } finally {
      clearTimeout(timer);
      if (onExternalAbort) externalSignal.removeEventListener?.('abort', onExternalAbort);
    }
  }
}
