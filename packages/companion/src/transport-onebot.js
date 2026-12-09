/**
 * 传输层 · OneBot v11 适配
 * ─────────────────────────────────────────────────────────────
 * OneBot v11 是一个被广泛实现的机器人协议：
 *   NapCat / Lagrange / LLOneBot / go-cqhttp / SnowLuma 都实现了它。
 *
 * 这一层负责：
 *   - 连上 OneBot 的 WebSocket，收消息
 *   - 把 OneBot 的原始事件翻译成统一格式
 *   - 提供「发消息」「发图」「正在输入」等动作
 *
 * 如果你想接别的平台（微信/Telegram/自研），照着这个接口再写一个就行。
 */

/** 把 OneBot 消息段数组拼成纯文本 */
function segsToText(segs) {
  if (!Array.isArray(segs)) return String(segs || '');
  const out = [];
  for (const s of segs) {
    if (!s) continue;
    switch (s.type) {
      case 'text': out.push(s.data?.text || ''); break;
      case 'at': out.push('@' + (s.data?.qq || '')); break;
      case 'image': out.push('[图片]'); break;
      case 'face': out.push('[表情]'); break;
      case 'reply': break;   // 引用单独处理
      default: break;
    }
  }
  return out.join('').trim();
}

/** 从消息段里找引用 */
function findReply(segs) {
  if (!Array.isArray(segs)) return null;
  for (const s of segs) if (s?.type === 'reply') return String(s.data?.id || '');
  return null;
}

/**
 * 传输层错误的稳定分类：
 *   explicit-failure   平台明确拒绝（拿到了响应，且响应说失败）
 *   transport-unknown  没有可用回执（超时/中断/断线/读不到响应）——平台可能已经收到
 * 上层只能把后者当 unknown，绝不能当 failed 去重试。
 */
export const ONEBOT_ERROR_CATEGORIES = Object.freeze({
  EXPLICIT_FAILURE: 'explicit-failure',
  TRANSPORT_UNKNOWN: 'transport-unknown',
});

/** 机器可读的错误码；只有 explicit-failure 属于"明确失败"，其余都是"没有回执"。 */
export const ONEBOT_ERROR_CODES = Object.freeze({
  EXPLICIT_FAILURE: 'explicit-failure',
  TIMEOUT: 'transport-timeout',
  ABORT: 'transport-abort',
  RESET: 'transport-reset',
  NETWORK: 'transport-network',
  UNKNOWN: 'transport-unknown',
});

/**
 * 连接状态事件（S2 可观测性）：
 *   事件类型固定为 'onebot.status'，state 只可能是下面四个之一。
 *   connecting   一次连接尝试开始（每次尝试只发一条，不会循环刷）
 *   connected    WebSocket open
 *   disconnected WebSocket close，随后按既有 5 秒节奏重连
 *   error        socket error（随后通常还会有一条 disconnected）
 */
export const ONEBOT_STATUS_EVENT = 'onebot.status';
export const ONEBOT_STATUS_STATES = Object.freeze(['connecting', 'connected', 'disconnected', 'error']);
export const ONEBOT_STATUS_REASONS = Object.freeze({
  CONNECTING: 'attempt-started',
  CONNECTED: 'socket-open',
  DISCONNECTED: 'socket-close',
  ERROR: 'socket-error',
});

/** 既有的重连节奏：状态事件只报告它，不改变它。 */
export const ONEBOT_RECONNECT_DELAY_MS = 5000;

/**
 * 消息查询（get_msg）的只读结果词表。这是对账原语：
 * 永远不发送、不重试、不改任务，只回答「这条消息到底存不存在」。
 *
 *   confirmed  平台确认这条消息存在（附带有限元数据）
 *   not-found  平台明确说没有这条消息
 *   failed     平台明确拒绝这次查询（不是「不存在」）
 *   unknown    没拿到可用答案（超时/断线/无法分类）——绝不能当成 failed
 *   invalid    调用方给的 message id 不合法（根本不会发请求）
 */
export const ONEBOT_MESSAGE_QUERY_STATUSES = Object.freeze({
  CONFIRMED: 'confirmed',
  NOT_FOUND: 'not-found',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
  INVALID: 'invalid',
});

/** 明确表示「消息不存在」的 OneBot retcode；不同实现可以在这里追加。 */
export const ONEBOT_NOT_FOUND_RETCODES = Object.freeze([1404]);

/** 查询结果的字段（稳定、封闭；不包含响应正文）。 */
export const ONEBOT_MESSAGE_QUERY_FIELDS = Object.freeze([
  'status', 'ok', 'messageId', 'exists', 'userId', 'time', 'errorCode', 'category', 'retcode',
]);

/** message id 只接受 1..64 个可打印字符（不含空白/控制符）。 */
const MESSAGE_ID_MAX_CHARS = 64;
const MESSAGE_ID_PATTERN = /^[^\s\x00-\x1F\x7F]{1,64}$/u;
/** OneBot user_id 是数字；只保留安全字符集与长度。 */
const MESSAGE_USER_ID_PATTERN = /^\d{1,20}$/;
/** 时间戳上限：2100-01-01；超过就当成不可信数据。 */
const MESSAGE_TIME_MAX_MS = 4_102_444_800_000;
const MESSAGE_RETCODE_MIN = -(2 ** 31);
const MESSAGE_RETCODE_MAX = 2 ** 31 - 1;

/** socket 错误码只接受安全字符集，避免把任意错误文案带进状态事件。 */
const STATUS_CODE_PATTERN = /^[A-Z0-9_]{2,32}$/;

/**
 * 默认 WebSocket 工厂：仍然在第一次连接时才动态加载 ws（import-safe），
 * 找不到 ws 时回落到全局 WebSocket（Node 22+ / 浏览器）。
 */
async function defaultSocketFactory(url, options) {
  const { WebSocket } = await import('ws').catch(() => ({ WebSocket: globalThis.WebSocket }));
  return new WebSocket(url, options);
}

/** 从 socket 错误里取出安全的错误码；数字 errno 另走 code 字段。 */
function statusErrorCode(error) {
  const code = socketErrorCode(error);
  return STATUS_CODE_PATTERN.test(code) ? code : '';
}

/** 只接受 1..64 个可打印字符的 message id；其余一律视为不合法。 */
function normalizeMessageId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > MESSAGE_ID_MAX_CHARS || !MESSAGE_ID_PATTERN.test(id)) return '';
  return id;
}

/** user_id 只保留数字与长度上限；拿不到安全值就返回空串。 */
function boundedUserId(value) {
  let text = '';
  if (typeof value === 'number' && Number.isFinite(value)) text = String(Math.trunc(value));
  else if (typeof value === 'string') text = value.trim();
  return MESSAGE_USER_ID_PATTERN.test(text) ? text : '';
}

/** OneBot 的 time 是秒；转成毫秒并夹到可信范围，异常值返回 null。 */
function boundedMessageTime(value) {
  let seconds;
  if (typeof value === 'number') seconds = value;
  else if (typeof value === 'string' && /^\d{1,12}$/.test(value.trim())) seconds = Number(value.trim());
  else return null;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const ms = Math.trunc(seconds * 1000);
  return ms > 0 && ms <= MESSAGE_TIME_MAX_MS ? ms : null;
}

/** retcode 只保留有限整数并夹到 int32；其它类型返回 null。 */
function boundedRetcode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(Math.max(Math.trunc(value), MESSAGE_RETCODE_MIN), MESSAGE_RETCODE_MAX);
  }
  if (typeof value === 'string' && /^-?\d{1,10}$/.test(value.trim())) {
    return Math.min(Math.max(Number.parseInt(value.trim(), 10), MESSAGE_RETCODE_MIN), MESSAGE_RETCODE_MAX);
  }
  return null;
}

function safeTransportErrorCode(value) {
  return Object.values(ONEBOT_ERROR_CODES).includes(value) ? value : '';
}

function safeTransportCategory(value) {
  return Object.values(ONEBOT_ERROR_CATEGORIES).includes(value) ? value : '';
}

/**
 * 查询结果的唯一构造入口：字段封闭、取值有界。
 * exists 只可能是 true / false / null（null = 不知道）；
 * ok 只在「平台确认这条消息存在」（confirmed）时为 true。
 */
function messageQueryResult(status, fields = {}) {
  return {
    status,
    ok: status === ONEBOT_MESSAGE_QUERY_STATUSES.CONFIRMED,
    messageId: typeof fields.messageId === 'string' ? fields.messageId : '',
    exists: fields.exists === true ? true : (fields.exists === false ? false : null),
    userId: typeof fields.userId === 'string' ? fields.userId : '',
    time: Number.isFinite(fields.time) ? fields.time : null,
    errorCode: typeof fields.errorCode === 'string' ? fields.errorCode : '',
    category: typeof fields.category === 'string' ? fields.category : '',
    retcode: Number.isFinite(fields.retcode) ? fields.retcode : null,
  };
}


/** 错误文案上限：回执只需要一句能读的说明，不要整段响应。 */
const MAX_ERROR_CHARS = 200;
const REDACTED = '[已隐去]';

/**
 * 收集不该出现在错误文案里的取值：access token 与本次请求参数（消息正文等）。
 * 只用于把平台回显里的这些片段替换掉，不会被记录或发送到别处。
 */
function sensitiveValues(params, token) {
  const values = [];
  if (typeof token === 'string' && token.length >= 3) values.push(token);
  const walk = (value, depth) => {
    if (depth > 2) return;
    if (typeof value === 'string') {
      if (value.length >= 4) values.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  walk(params, 0);
  return values;
}

/** 把敏感片段替换掉并压成一行；绝不把请求体或 token 带进错误字段。 */
function safeErrorText(value, secrets) {
  let text = value === undefined || value === null ? '' : String(value);
  if (!text) return '';
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join(REDACTED);
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > MAX_ERROR_CHARS ? text.slice(0, MAX_ERROR_CHARS) + '…' : text;
}

/** 取出 socket 层错误码（undici 会把真正的 code 放在 cause 里）。 */
function socketErrorCode(error) {
  if (typeof error?.code === 'string' && error.code) return error.code;
  if (typeof error?.cause?.code === 'string' && error.cause.code) return error.cause.code;
  return '';
}

/**
 * 把 fetch / 读取响应体时的异常折算成"没有可用回执"的分类。
 * 这些情况平台可能已经收到消息，所以只能是 unknown，绝不能记成 failed。
 */
function classifyTransportFailure(error) {
  const name = typeof error?.name === 'string' ? error.name : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  // undici 有时把真正的中断原因包在 cause 里（TypeError: fetch failed）。
  const causeName = typeof error?.cause?.name === 'string' ? error.cause.name : '';
  const causeMessage = typeof error?.cause?.message === 'string' ? error.cause.message : '';
  const code = socketErrorCode(error);
  if (name === 'TimeoutError' || causeName === 'TimeoutError'
    || /timeout|timed out/i.test(name) || /timeout|timed out/i.test(message) || /timeout|timed out/i.test(causeMessage)) {
    return { errorCode: ONEBOT_ERROR_CODES.TIMEOUT, reason: '请求超时，没有收到 OneBot 响应' };
  }
  if (name === 'AbortError' || causeName === 'AbortError'
    || /aborted|abort/i.test(name) || /aborted|abort/i.test(causeName)) {
    return { errorCode: ONEBOT_ERROR_CODES.ABORT, reason: '请求被中断，没有收到 OneBot 响应' };
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || /socket hang up|reset by peer|connection reset/i.test(message)) {
    return { errorCode: ONEBOT_ERROR_CODES.RESET, reason: '连接被重置，没有收到 OneBot 响应' };
  }
  if (/^E[A-Z0-9_]{2,24}$/.test(code) || name === 'TypeError' || /fetch failed|network|socket/i.test(message)) {
    return { errorCode: ONEBOT_ERROR_CODES.NETWORK, reason: '网络错误，没有收到 OneBot 响应' };
  }
  return { errorCode: ONEBOT_ERROR_CODES.UNKNOWN, reason: '发送异常，没有收到 OneBot 响应' };
}

export class OneBot {
  /** 第几次连接尝试（从 1 开始）；只用于状态事件，不参与重连节奏。 */
  #attempt = 0;

  /**
   * @param {object} opts
   * @param {string} opts.wsUrl       例如 ws://127.0.0.1:3001
   * @param {string} [opts.httpUrl]   例如 http://127.0.0.1:3000（发消息用）
   * @param {string} [opts.accessToken] HTTP API access token
   * @param {string} [opts.wsAccessToken] WebSocket access token; defaults to accessToken
   * @param {(msg:object)=>void} [opts.onMessage]
   * @param {boolean} [opts.autoConnect=true] 是否立刻建立 WebSocket（离线测试置 false）
   * @param {(status:object)=>void} [opts.onStatus] 连接状态回调（只收结构化、有界的事件）
   * @param {(url:string, options:object)=>object|Promise<object>} [opts.createSocket]
   *        自定义 WebSocket 工厂；缺省在第一次连接时动态加载 ws（离线测试用）
   */
  constructor({
    wsUrl, httpUrl, accessToken = '', wsAccessToken = accessToken, onMessage,
    autoConnect = true, onStatus, createSocket,
  }) {
    if (onStatus !== undefined && onStatus !== null && typeof onStatus !== 'function') {
      throw new TypeError('OneBot: onStatus must be a function or null');
    }
    if (createSocket !== undefined && createSocket !== null && typeof createSocket !== 'function') {
      throw new TypeError('OneBot: createSocket must be a function or null');
    }
    this.wsUrl = wsUrl;
    this.httpUrl = (httpUrl || '').replace(/\/+$/, '');
    this.accessToken = accessToken;
    this.wsAccessToken = wsAccessToken;
    this.onMessage = onMessage;
    this.onStatus = typeof onStatus === 'function' ? onStatus : null;
    this.createSocket = typeof createSocket === 'function' ? createSocket : null;
    this.selfId = '';
    this.ws = null;
    this.connected = false;
    this.heartbeat = null;
    if (autoConnect !== false) this.#connect();
  }

  #headers(token = this.accessToken) {
    const h = {};
    if (token) h.authorization = 'Bearer ' + token;
    return h;
  }

  /**
   * 发一条连接状态事件：字段封闭、有界、不含 token / URL / 请求体 / 消息正文 /
   * 堆栈 / socket 对象。回调抛错被吞掉，绝不影响重连调度与消息处理。
   * 没有 onStatus 时什么都不做（既有调用方行为不变）。
   */
  #status(state, fields = {}) {
    const callback = this.onStatus;
    if (typeof callback !== 'function') return null;
    const event = Object.freeze({
      type: ONEBOT_STATUS_EVENT,
      state,
      reason: typeof fields.reason === 'string' ? fields.reason : '',
      code: Number.isFinite(fields.code) ? Math.trunc(fields.code) : null,
      errorCode: typeof fields.errorCode === 'string' && STATUS_CODE_PATTERN.test(fields.errorCode) ? fields.errorCode : '',
      attempt: Number.isFinite(this.#attempt) ? this.#attempt : 0,
      connected: this.connected === true,
      retryInMs: Number.isFinite(fields.retryInMs) ? Math.max(0, Math.trunc(fields.retryInMs)) : 0,
      at: new Date().toISOString(),
    });
    try {
      callback(event);
    } catch {
      // 状态回调是观察者：它失败不能影响连接、重连或消息处理。
    }
    return event;
  }

  #createSocket() {
    const options = { headers: this.#headers(this.wsAccessToken) };
    if (typeof this.createSocket === 'function') return this.createSocket(this.wsUrl, options);
    return defaultSocketFactory(this.wsUrl, options);
  }

  async #connect() {
    this.#attempt = Math.min(this.#attempt + 1, Number.MAX_SAFE_INTEGER);
    this.#status('connecting', { reason: ONEBOT_STATUS_REASONS.CONNECTING });
    let sock;
    try {
      sock = await this.#createSocket();
    } catch (error) {
      // 连接根本建不起来：只报告，不额外调度重连（保持既有行为）。
      this.#status('error', {
        reason: ONEBOT_STATUS_REASONS.ERROR,
        code: Number.isFinite(error?.errno) ? error.errno : null,
        errorCode: statusErrorCode(error),
      });
      throw error;
    }
    this.ws = sock;

    sock.on?.('open', () => {
      this.connected = true;
      this.#status('connected', { reason: ONEBOT_STATUS_REASONS.CONNECTED });
      console.log('[onebot] 已连接 ' + this.wsUrl);
      clearInterval(this.heartbeat);
      // SnowLuma drops quiet half-open sockets after roughly 90 seconds.
      // Keep the protocol connection alive without creating chat traffic.
      this.heartbeat = setInterval(() => {
        if (this.ws !== sock || !this.connected) return;
        try {
          if (typeof sock.ping === 'function') sock.ping();
        } catch { /* close handler will schedule a reconnect */ }
      }, 30000);
      this.heartbeat.unref?.();
    });
    sock.on?.('close', (code) => {
      this.connected = false;
      clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.#status('disconnected', {
        reason: ONEBOT_STATUS_REASONS.DISCONNECTED,
        code: Number.isFinite(code) ? code : null,
        retryInMs: ONEBOT_RECONNECT_DELAY_MS,
      });
      console.log('[onebot] 断开，5 秒后重连');
      setTimeout(() => this.#connect(), ONEBOT_RECONNECT_DELAY_MS);
    });
    sock.on?.('error', (e) => {
      this.#status('error', {
        reason: ONEBOT_STATUS_REASONS.ERROR,
        code: Number.isFinite(e?.errno) ? e.errno : null,
        errorCode: statusErrorCode(e),
      });
      console.log('[onebot] 出错 ' + (e?.message || e));
    });
    sock.on?.('message', (data) => {
      let ev;
      try { ev = JSON.parse(String(data)); } catch { return; }
      this.#handle(ev);
    });
  }

  #handle(ev) {
    if (ev.post_type === 'meta_event' && ev.meta_event_type === 'lifecycle') {
      this.selfId = String(ev.self_id || '');
      return;
    }
    if (ev.post_type !== 'message') return;
    if (ev.self_id) this.selfId = String(ev.self_id);

    const isGroup = ev.message_type === 'group';
    const segs = ev.message;
    const replyId = findReply(segs);
    // 有没有 @ 我
    const atMe = Array.isArray(segs) && segs.some((s) => s?.type === 'at' && String(s.data?.qq) === this.selfId);

    const msg = {
      key: isGroup ? 'group:' + ev.group_id : 'private:' + ev.user_id,
      isGroup,
      groupId: isGroup ? String(ev.group_id) : '',
      userId: String(ev.user_id),
      name: String(ev.sender?.card || ev.sender?.nickname || ev.user_id),
      text: segsToText(segs),
      raw: segs,
      isAtMe: atMe,
      isQuoteMe: false,   // 需要额外查询被引用消息的发送者，见 resolveQuote
      replyTo: replyId,
      messageId: String(ev.message_id || ''),
      time: (ev.time || Math.floor(Date.now() / 1000)) * 1000,
      // OneBot message_id is the adapter's stable identity. Keep it separate
      // from the local receive sequence so redelivery can be deduplicated.
      eventId: ev.message_id ? `onebot:${String(ev.message_id)}` : undefined,
      receivedAt: new Date((ev.time || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    };
    this.onMessage?.(msg);
  }

  /**
   * 调 OneBot 的 HTTP API。
   *
   * 返回结构向后兼容（ok / error / data），失败时额外带上机器可读分类：
   *   errorCode  explicit-failure | transport-timeout | transport-abort |
   *              transport-reset | transport-network | transport-unknown
   *   category   explicit-failure（平台明确拒绝）| transport-unknown（没有可用回执）
   *   retcode    平台原始 retcode（有就保留，没有是 null）
   *   httpStatus 收到的 HTTP 状态码（一个响应都没收到是 0）
   *
   * 只有"拿到平台响应且它明确说失败"才是 explicit-failure；超时、中断、连接重置、
   * 读不到响应都记 transport-unknown——这时平台可能已经收到消息，调用方只能按未知处理。
   * 错误文案里的 access token 与请求参数（消息正文等）会被替换掉，不会外泄。
   */
  async api(action, params = {}) {
    if (!this.httpUrl) return { ok: false, error: '没配 httpUrl' };
    let response;
    try {
      response = await fetch(this.httpUrl + '/' + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.#headers() },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      return this.#unknownReceipt(error, params);
    }
    let text = '';
    try {
      text = await response.text();
    } catch (error) {
      // 响应头到了、正文没读完：同样是"没有可用回执"，不是平台明确拒绝。
      return this.#unknownReceipt(error, params);
    }
    let payload;
    try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    if (!response.ok || payload?.status === 'failed') {
      return this.#explicitReceipt(response, payload, params);
    }
    return { ok: true, data: payload, error: payload.message || payload.wording };
  }

  /** 没有可用响应时的回执：ok=false，但分类是 unknown，上层不得据此重试。 */
  #unknownReceipt(error, params) {
    const classified = classifyTransportFailure(error);
    const secrets = sensitiveValues(params, this.accessToken);
    const code = socketErrorCode(error);
    const suffix = /^E[A-Z0-9_]{2,24}$/.test(code) ? '（' + code + '）' : '';
    return {
      ok: false,
      data: null,
      error: safeErrorText(classified.reason + suffix, secrets) || classified.reason,
      errorCode: classified.errorCode,
      category: ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN,
      retcode: null,
      httpStatus: 0,
    };
  }

  /** 平台明确拒绝时的回执：保留 retcode 与平台文案（已脱敏）。 */
  #explicitReceipt(response, payload, params) {
    const secrets = sensitiveValues(params, this.accessToken);
    const wording = safeErrorText(payload?.wording || payload?.message || '', secrets);
    const rawRetcode = payload?.retcode;
    const retcode = typeof rawRetcode === 'number' && Number.isFinite(rawRetcode)
      ? rawRetcode
      : (typeof rawRetcode === 'string' && rawRetcode.trim() ? rawRetcode.trim() : null);
    return {
      ok: false,
      data: payload,
      error: wording || 'OneBot 拒绝了这次发送',
      errorCode: ONEBOT_ERROR_CODES.EXPLICIT_FAILURE,
      category: ONEBOT_ERROR_CATEGORIES.EXPLICIT_FAILURE,
      retcode,
      httpStatus: Number(response?.status) || 0,
    };
  }

  /** 发一条纯文本 */
  send(key, text, { atUserId } = {}) {
    const isGroup = key.startsWith('group:');
    const id = key.split(':')[1];
    let message = String(text);
    if (atUserId) message = '[CQ:at,qq=' + atUserId + '] ' + message;
    return isGroup
      ? this.api('send_group_msg', { group_id: id, message })
      : this.api('send_private_msg', { user_id: id, message });
  }

  /** 发一张图（本地文件或 URL） */
  sendImage(key, file) {
    const isGroup = key.startsWith('group:');
    const id = key.split(':')[1];
    const message = '[CQ:image,file=' + file + ']';
    return isGroup
      ? this.api('send_group_msg', { group_id: id, message })
      : this.api('send_private_msg', { user_id: id, message });
  }

  /**
   * 「正在输入…」
   * OneBot 扩展接口，部分实现支持（SnowLuma 是 set_input_status）
   */
  async setTyping(key, on) {
    const isGroup = key.startsWith('group:');
    const id = key.split(':')[1];
    return this.api('set_input_status', isGroup
      ? { group_id: id, event_type: on ? 1 : 0 }
      : { user_id: id, event_type: on ? 1 : 0 });
  }

  /**
   * 只读查询一条已知 message id（OneBot get_msg），用于对账「未知投递」。
   *
   * 这是查询/对账原语：不发送、不重试、不改任务、不碰投递分类与 onStatus。
   * 结果字段封闭（见 ONEBOT_MESSAGE_QUERY_FIELDS），不含消息正文、CQ 码、
   * token、URL、socket 或任意响应正文；所有字符串/数字都有长度与范围上限。
   *
   * @param {string} messageId 已知的 OneBot message id
   * @returns {Promise<{status:string, ok:boolean, messageId:string, exists:boolean|null,
   *   userId:string, time:number|null, errorCode:string, category:string, retcode:number|null}>}
   */
  async queryMessage(messageId) {
    const id = normalizeMessageId(messageId);
    if (!id) return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.INVALID);
    let result;
    try {
      result = await this.api('get_msg', { message_id: id });
    } catch {
      // api() 已经吞掉传输异常；这里兜底，查询绝不把异常抛给宿主。
      return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN, { messageId: id });
    }
    if (!result || result.ok !== true) return this.#queryFailure(result, id);

    const body = result.data;
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || !Object.prototype.hasOwnProperty.call(body, 'data')) {
      // HTTP 200 但响应体不是 OneBot 信封：无法对账，只能记 unknown。
      return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN, { messageId: id });
    }
    const payload = body.data;
    if (payload === null || payload === undefined) {
      // 平台明确回答了，但没有这条消息的数据。
      return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND, { messageId: id, exists: false });
    }
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      // 数据形状不可信：不猜「存在」，也不猜「不存在」。
      return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN, { messageId: id });
    }
    return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.CONFIRMED, {
      messageId: id,
      exists: true,
      userId: boundedUserId(payload.sender?.user_id ?? payload.user_id),
      time: boundedMessageTime(payload.time),
    });
  }

  /** 把 api() 的失败折算成查询状态：明确不存在 → not-found，没答案 → unknown。 */
  #queryFailure(result, id) {
    const retcode = boundedRetcode(result?.retcode);
    const httpStatus = Number(result?.httpStatus);
    const errorCode = safeTransportErrorCode(result?.errorCode);
    const category = safeTransportCategory(result?.category);

    if ((retcode !== null && ONEBOT_NOT_FOUND_RETCODES.includes(retcode)) || httpStatus === 404) {
      return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.NOT_FOUND, { messageId: id, exists: false, retcode });
    }
    if (category === ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN || errorCode.startsWith('transport-')) {
      return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN, {
        messageId: id,
        errorCode,
        category: ONEBOT_ERROR_CATEGORIES.TRANSPORT_UNKNOWN,
      });
    }
    if (category === ONEBOT_ERROR_CATEGORIES.EXPLICIT_FAILURE || errorCode === ONEBOT_ERROR_CODES.EXPLICIT_FAILURE) {
      return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.FAILED, {
        messageId: id,
        errorCode: ONEBOT_ERROR_CODES.EXPLICIT_FAILURE,
        category: ONEBOT_ERROR_CATEGORIES.EXPLICIT_FAILURE,
        retcode,
      });
    }
    // 无法分类（例如没配 httpUrl）：只能记 unknown，绝不能当 failed。
    return messageQueryResult(ONEBOT_MESSAGE_QUERY_STATUSES.UNKNOWN, { messageId: id });
  }

  /** 查一条消息是谁发的（用来判断引用的是不是我） */
  async whoSent(messageId) {
    const r = await this.api('get_msg', { message_id: messageId });
    return r.ok ? String(r.data?.data?.user_id || '') : '';
  }
}

export { segsToText };
export default OneBot;
