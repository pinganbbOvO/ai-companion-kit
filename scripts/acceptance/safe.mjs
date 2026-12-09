/**
 * 验收报告的脱敏/标量工具。
 *
 * 验收 JSON 只允许出现：计数、状态码、布尔值、任务 id、时长。
 * 回复正文、用户原话、记忆正文、工具原始结果、错误 message、昵称、URL、
 * token、长数字串都不允许进入报告。这里做最后一道兜底，而不是唯一一道：
 * 场景本身也只记录标量事实。
 */

const MAX_STRING = 48;
const MAX_ARRAY = 50;
const MAX_DEPTH = 8;

const SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{20,}/g, '[redacted-key]'],
  [/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]'],
  [/\b\d{10,11}\b/g, '[redacted-number]'],
  [/https?:\/\/[^\s"']+/gi, '[redacted-url]'],
];

/** 报告里不允许作为键出现的字段（正文/原始载荷/身份信息）。 */
const FORBIDDEN_KEYS = new Set([
  'text', 'reply', 'content', 'message', 'prompt', 'body', 'raw',
  'transcript', 'nickname', 'userName', 'who', 'url', 'token',
  'authorization', 'apiKey', 'error', 'stack', 'cause',
]);

function redactPatterns(value) {
  let text = String(value);
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text;
}

/**
 * 把任意字符串压成可安全进报告的单行短标签。
 * - 超过 48 字符 → 只留长度；
 * - 含中文且超过 12 字符 → 只留长度（避免把回复/记忆正文带进报告）；
 * - 命中密钥/长数字/URL → 先替换再截断。
 */
export function safeLabel(value, max = MAX_STRING) {
  let text = redactPatterns(value).replace(/\s+/g, ' ').trim();
  if (/[\u4e00-\u9fff]/.test(text) && text.length > 12) return `[redacted-cjk:${text.length}]`;
  if (text.length > max) return `${text.slice(0, max)}…[len=${text.length}]`;
  return text;
}

/** 报告里允许原样保留的中文元数据键（标题、步骤名）；它们不是正文。 */
const SAFE_TEXT_KEYS = new Set(['title', 'name', 'note']);

/**
 * 只做密钥/长数字/URL 替换和长度截断，不做中文正文判定。
 * 仅用于我们自己编写的标题/步骤名等元数据。
 */
export function safeText(value, max = 120) {
  let text = redactPatterns(value).replace(/\s+/g, ' ').trim();
  if (text.length > max) return `${text.slice(0, max)}…[len=${text.length}]`;
  return text;
}

/**
 * 只保留标量/短数组/浅对象。正文类键直接丢弃，字符串走 safeLabel；
 * `title` / `name` 这类元数据键允许保留中文（只做截断与密钥替换）。
 * @param {unknown} value
 * @param {number} [depth]
 * @param {string} [key] 当前键名（用于区分元数据与正文）
 * @returns {unknown}
 */
export function sanitizeValue(value, depth = 0, key = '') {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const limit = key === 'title' ? 120 : (key === 'note' ? 160 : 80);
    return SAFE_TEXT_KEYS.has(key) ? safeText(value, limit) : safeLabel(value);
  }
  if (depth >= MAX_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((entry) => sanitizeValue(entry, depth + 1, key));
  if (typeof value === 'object') {
    const out = {};
    for (const [entryKey, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(entryKey)) continue;
      out[safeLabel(entryKey, 32)] = sanitizeValue(entry, depth + 1, entryKey);
    }
    return out;
  }
  return null;
}

/**
 * 错误只保留机器可读字段，绝不带 message/stack。
 * @param {unknown} error
 */
export function safeError(error) {
  if (!error || typeof error !== 'object') return { errorName: 'Error' };
  const out = { errorName: safeLabel(error.name || 'Error', 40) };
  if (typeof error.kind === 'string' && error.kind) out.kind = safeLabel(error.kind, 40);
  if (Number.isFinite(Number(error.status))) out.status = Number(error.status);
  if (typeof error.code === 'string' && error.code) out.code = safeLabel(error.code, 60);
  if (typeof error.message === 'string') out.messageLength = error.message.length;
  return out;
}

/** 检查一段已序列化的报告里是否出现给定标记（测试用）。 */
export function containsMarker(value, markers = []) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return markers.filter((marker) => marker && raw.includes(marker));
}
