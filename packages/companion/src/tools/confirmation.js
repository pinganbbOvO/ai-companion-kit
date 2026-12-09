/**
 * 确认 broker（E0 / T7）
 * ─────────────────────────────────────────────────────────────
 * 一次确认只绑定一个 (tool, argsDigest)，只能消费一次；拒绝/过期/不匹配都不能重试。
 * 只保存工具名、风险、参数摘要与状态；不保存确认文本、正文或凭据。
 */

import crypto from 'node:crypto';

export const CONFIRMATION_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  DENIED: 'denied',
  EXPIRED: 'expired',
  CONSUMED: 'consumed',
  UNKNOWN: 'unknown',
});

export const CONFIRMATION_ERROR = Object.freeze({
  UNKNOWN: 'confirmation-unknown',
  ALREADY_RESOLVED: 'confirmation-already-resolved',
  EXPIRED: 'confirmation-expired',
  NOT_RESOLVED: 'confirmation-not-resolved',
  DENIED: 'confirmation-denied',
  MISMATCH: 'confirmation-mismatch',
  ALREADY_CONSUMED: 'confirmation-consumed',
});

export const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;

const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const RISK_VALUES = new Set(['read-only', 'reversible', 'confirm', 'high-risk', 'unknown']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeIntent(intent) {
  if (!isPlainObject(intent)) throw new TypeError('intent must be a plain object');
  const tool = typeof intent.tool === 'string' ? intent.tool.trim() : '';
  if (!TOOL_NAME_RE.test(tool)) throw new TypeError('intent.tool must be a short tool name');
  const risk = typeof intent.risk === 'string' && RISK_VALUES.has(intent.risk) ? intent.risk : 'unknown';
  const argsDigest = typeof intent.argsDigest === 'string' ? intent.argsDigest.trim().toLowerCase() : '';
  if (!SHA256_RE.test(argsDigest)) throw new TypeError('intent.argsDigest must be a sha256 hex digest');
  return Object.freeze({ tool, risk, argsDigest });
}

function snapshot(record) {
  return Object.freeze({
    id: record.id,
    tool: record.tool,
    risk: record.risk,
    argsDigest: record.argsDigest,
    status: record.status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    resolvedAt: record.resolvedAt,
    consumedAt: record.consumedAt,
  });
}

/**
 * @param {{now?:() => number, ttlMs?:number, idFactory?:() => string, maxHistory?:number}} options
 */
export function createConfirmationBroker({
  now = Date.now,
  ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
  idFactory = () => crypto.randomUUID(),
  maxHistory = 100,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new TypeError('ttlMs must be a positive integer');
  if (typeof idFactory !== 'function') throw new TypeError('idFactory must be a function');
  if (!Number.isInteger(maxHistory) || maxHistory < 1) throw new TypeError('maxHistory must be a positive integer');

  const records = new Map();
  const history = [];

  function remember(entry) {
    const record = Object.freeze({ ...entry });
    history.push(record);
    if (history.length > maxHistory) history.shift();
    return record;
  }

  function expire(id) {
    const record = records.get(id);
    if (!record || record.status !== CONFIRMATION_STATUS.PENDING) return false;
    const at = now();
    if (at < record.expiresAt) return false;
    record.status = CONFIRMATION_STATUS.EXPIRED;
    record.resolvedAt = at;
    remember({
      at,
      action: 'expired',
      id: record.id,
      tool: record.tool,
      risk: record.risk,
      argsDigest: record.argsDigest,
    });
    return true;
  }

  function request(intent) {
    const clean = normalizeIntent(intent);
    const id = idFactory();
    if (typeof id !== 'string' || !TOOL_NAME_RE.test(id)) {
      throw new TypeError('idFactory must return a short id');
    }
    if (records.has(id)) throw new Error('confirmation id already exists');
    const at = now();
    const record = {
      id,
      tool: clean.tool,
      risk: clean.risk,
      argsDigest: clean.argsDigest,
      status: CONFIRMATION_STATUS.PENDING,
      createdAt: at,
      expiresAt: at + ttlMs,
      resolvedAt: null,
      consumedAt: null,
    };
    records.set(id, record);
    remember({
      at,
      action: 'request',
      id,
      tool: record.tool,
      risk: record.risk,
      argsDigest: record.argsDigest,
    });
    return snapshot(record);
  }

  function resolve(id, decision) {
    const record = records.get(id);
    if (!record) {
      return { ok: false, status: CONFIRMATION_STATUS.UNKNOWN, code: CONFIRMATION_ERROR.UNKNOWN };
    }
    expire(id);
    if (record.status !== CONFIRMATION_STATUS.PENDING) {
      return {
        ok: false,
        status: record.status,
        code: record.status === CONFIRMATION_STATUS.EXPIRED
          ? CONFIRMATION_ERROR.EXPIRED
          : CONFIRMATION_ERROR.ALREADY_RESOLVED,
      };
    }
    const approved = decision === true || (isPlainObject(decision) && decision.approved === true);
    const at = now();
    record.status = approved ? CONFIRMATION_STATUS.APPROVED : CONFIRMATION_STATUS.DENIED;
    record.resolvedAt = at;
    remember({
      at,
      action: record.status,
      id: record.id,
      tool: record.tool,
      risk: record.risk,
      argsDigest: record.argsDigest,
    });
    return { ok: true, status: record.status, id: record.id, tool: record.tool };
  }

  function consume(id, binding = {}) {
    const record = records.get(id);
    if (!record) {
      return { ok: false, status: CONFIRMATION_STATUS.UNKNOWN, code: CONFIRMATION_ERROR.UNKNOWN };
    }
    expire(id);
    if (record.status === CONFIRMATION_STATUS.EXPIRED) {
      return { ok: false, status: CONFIRMATION_STATUS.EXPIRED, code: CONFIRMATION_ERROR.EXPIRED };
    }
    if (record.status === CONFIRMATION_STATUS.DENIED) {
      return { ok: false, status: CONFIRMATION_STATUS.DENIED, code: CONFIRMATION_ERROR.DENIED };
    }
    if (record.status === CONFIRMATION_STATUS.PENDING) {
      return { ok: false, status: CONFIRMATION_STATUS.PENDING, code: CONFIRMATION_ERROR.NOT_RESOLVED };
    }
    if (record.status === CONFIRMATION_STATUS.CONSUMED) {
      return { ok: false, status: CONFIRMATION_STATUS.CONSUMED, code: CONFIRMATION_ERROR.ALREADY_CONSUMED };
    }
    const tool = typeof binding.tool === 'string' ? binding.tool.trim() : '';
    const argsDigest = typeof binding.argsDigest === 'string' ? binding.argsDigest.trim().toLowerCase() : '';
    if (tool !== record.tool || argsDigest !== record.argsDigest) {
      return { ok: false, status: CONFIRMATION_STATUS.APPROVED, code: CONFIRMATION_ERROR.MISMATCH };
    }
    const at = now();
    record.status = CONFIRMATION_STATUS.CONSUMED;
    record.consumedAt = at;
    remember({
      at,
      action: 'consume',
      id: record.id,
      tool: record.tool,
      risk: record.risk,
      argsDigest: record.argsDigest,
    });
    return { ok: true, status: CONFIRMATION_STATUS.CONSUMED, id: record.id, tool: record.tool };
  }

  function pending() {
    const nowAt = now();
    for (const id of records.keys()) expire(id);
    return [...records.values()]
      .filter((record) => record.status === CONFIRMATION_STATUS.PENDING && record.expiresAt > nowAt)
      .map(snapshot);
  }

  function audit() {
    return history.slice();
  }

  return Object.freeze({ request, resolve, consume, pending, audit });
}
