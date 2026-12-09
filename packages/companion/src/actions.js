/**
 * 解析模型输出中的少量自主动作。
 *
 * 动作写在单独一行，执行后不会发给用户：
 *   [[schedule:60000:过一会儿回来看看]]
 *   [[schedule:60000:check-in:过一会儿回来看看]]
 *   [[remember:trait:他喜欢深夜聊天]]
 *   [[remember:pending:还没问完那件事]]
 *   [[forget:trait:他喜欢深夜聊天]]
 *   [[replace:fact:旧地址=>新地址]]
 *   [[silent]]
 */
export const MAX_SCHEDULE_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SCHEDULE_TEXT_LENGTH = 500;
export const SCHEDULE_INTENTS = Object.freeze(['follow-up', 'check-in', 'reminder']);

export const MEMORY_ACTION_KINDS = Object.freeze(['trait', 'fact', 'topic', 'pending']);
/** 与 Memory 的条目上限（160）保持一致；超过上限的 forget/replace 行按非法控制行处理。 */
export const MAX_MEMORY_ACTION_TEXT_LENGTH = 160;

const REMEMBER_PATTERN = /^\[\[remember:(trait|fact|topic|pending):([\s\S]+)\]\]$/;
const FORGET_PATTERN = /^\[\[forget:(trait|fact|topic|pending):([\s\S]+)\]\]$/;
const REPLACE_PATTERN = /^\[\[replace:(trait|fact|topic|pending):([\s\S]+?)=>([\s\S]+)\]\]$/;

/** 与 Memory.remember 的归一化保持一致，长度校验才有意义。 */
function normalizeMemoryActionText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function validMemoryActionText(value) {
  return Boolean(value) && value.length <= MAX_MEMORY_ACTION_TEXT_LENGTH;
}

const RELATIVE_REMINDER_PATTERN = /^\s*(\d+(?:\.\d+)?)\s*(毫秒|ms|s|秒|分钟|分|小时|时)\s*后\s*提醒我\s*(.+?)\s*[。！？!?]*\s*$/iu;
const RELATIVE_REMINDER_UNITS = Object.freeze({
  '毫秒': 1,
  ms: 1,
  s: 1000,
  '秒': 1000,
  '分钟': 60 * 1000,
  '分': 60 * 1000,
  '小时': 60 * 60 * 1000,
  '时': 60 * 60 * 1000,
});

/**
 * Parse an explicit Chinese relative-time reminder request.
 *
 * The anchored shape intentionally requires the message to start with the
 * relative time and contain "提醒我", so ordinary text such as
 * "我30秒后去洗衣服" is not treated as a reminder.
 */
export function parseRelativeReminder(raw) {
  const value = String(raw || '');
  const match = value.match(RELATIVE_REMINDER_PATTERN);
  if (!match) return null;
  const amount = Number(match[1]);
  const multiplier = RELATIVE_REMINDER_UNITS[match[2].toLowerCase()];
  const delayMs = Math.round(amount * multiplier);
  const text = match[3].trim();
  if (!Number.isFinite(delayMs) || delayMs < 1 || delayMs > MAX_SCHEDULE_DELAY_MS
    || !text || text.length > MAX_SCHEDULE_TEXT_LENGTH) return null;
  return { delayMs, text };
}

export function parseActions(raw, { silentToken = '[[silent]]' } = {}) {
  const lines = String(raw || '').split(/\r?\n/);
  const actions = [];
  const visible = [];

  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    if (text === silentToken) {
      actions.push({ type: 'silent' });
      continue;
    }

    if (text.startsWith('[[schedule:')) {
      let match = text.match(/^\[\[schedule:(\d{1,12}):([a-z-]{1,32}):([\s\S]*)\]\]$/);
      if (match || (match = text.match(/^\[\[schedule:(\d{1,12}):([\s\S]*)\]\]$/))) {
        const hasIntent = match.length === 4;
        const delayMs = Number(match[1]);
        const intent = hasIntent ? match[2] : 'follow-up';
        const taskText = (hasIntent ? match[3] : match[2]).trim();
        if (Number.isSafeInteger(delayMs) && delayMs > 0 && delayMs <= MAX_SCHEDULE_DELAY_MS
          && SCHEDULE_INTENTS.includes(intent) && taskText.length > 0 && taskText.length <= MAX_SCHEDULE_TEXT_LENGTH
          && !actions.some((action) => action.type === 'schedule')) {
          actions.push({ type: 'schedule', intent, delayMs, text: taskText });
        }
      }
      continue;
    }

    let match = text.match(REMEMBER_PATTERN);
    if (match) {
      // 保持原有 remember 行为：任何非空内容都接受，由 Memory 负责归一化和截断。
      actions.push({ type: 'remember', kind: match[1], text: match[2].trim() });
      continue;
    }

    match = text.match(FORGET_PATTERN);
    if (match) {
      const entry = normalizeMemoryActionText(match[2]);
      if (validMemoryActionText(entry)) {
        actions.push({ type: 'forget', kind: match[1], text: entry });
        continue;
      }
      visible.push(line);
      continue;
    }

    match = text.match(REPLACE_PATTERN);
    if (match) {
      const from = normalizeMemoryActionText(match[2]);
      const to = normalizeMemoryActionText(match[3]);
      if (validMemoryActionText(from) && validMemoryActionText(to)) {
        actions.push({ type: 'replace', kind: match[1], from, to });
        continue;
      }
      visible.push(line);
      continue;
    }

    visible.push(line);
  }

  const silent = actions.some((action) => action.type === 'silent');
  return {
    text: silent ? '' : visible.join('\n').trim(),
    silent,
    actions,
  };
}

export default parseActions;
