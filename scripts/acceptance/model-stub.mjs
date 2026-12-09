/**
 * 模型边界桩：只替换 HTTP fetch，不替换 Brain。
 *
 * Brain 仍然负责组装 prompt、工具循环、控制行解析、错误分类和记忆写回；
 * 这里只按脚本返回 OpenAI-compatible 的 `/chat/completions` 响应，或模拟
 * 超时/断网/5xx。所有请求 URL 必须是 `http://offline.invalid/`，否则由
 * harness 直接拒绝，保证不会访问外网或真实模型。
 */

function abortError() {
  const error = new Error('scripted model request aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

/** Node 的 `AbortSignal.timeout()` reason 是 DOMException(TimeoutError)；
 *  fetch 通常按 signal.reason 拒绝。保留 reason 才能让 Brain/QQ 正确区分
 *  「模型超时」与「用户取消」，而不是把两者都当成 AbortError。 */
function signalReason(signal) {
  const reason = signal?.reason;
  if (reason && typeof reason === 'object' && typeof reason.name === 'string') return reason;
  return abortError();
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signalReason(signal)); return; }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signalReason(signal));
    };
    const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function networkError() {
  const error = new TypeError('fetch failed');
  error.cause = { code: 'ECONNRESET' };
  return error;
}

function normalizeEntry(entry) {
  if (typeof entry === 'string') return { text: entry };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError('scripted model entry must be a string or object');
  }
  return { ...entry };
}

function responsePayload(entry) {
  const calls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];
  const message = { role: 'assistant', content: entry.text ?? '' };
  if (calls.length) {
    message.tool_calls = calls.map((call, index) => ({
      id: typeof call.id === 'string' && call.id ? call.id : `offline-call-${index + 1}`,
      type: 'function',
      function: {
        name: String(call.name || ''),
        arguments: JSON.stringify(call.args ?? {}),
      },
    }));
    if (entry.text === undefined) message.content = null;
  }
  return {
    id: 'offline-chatcmpl',
    object: 'chat.completion',
    model: 'offline-stub',
    choices: [{
      index: 0,
      message,
      finish_reason: calls.length ? 'tool_calls' : 'stop',
    }],
  };
}

/**
 * @param {{ replies?: Array<any>, now?: () => number }} [opts]
 */
export function createModelStub({ replies = [], now = () => Date.now() } = {}) {
  let queue = replies.map(normalizeEntry);
  const requests = [];
  const attempts = [];

  function nextEntry() {
    if (!queue.length) {
      const error = new Error('scripted model reply exhausted');
      error.code = 'SCRIPTED_MODEL_EXHAUSTED';
      throw error;
    }
    const entry = queue[0];
    const times = Math.max(1, Math.floor(Number(entry.times) || 1));
    if (times > 1) queue[0] = { ...entry, times: times - 1 };
    else queue.shift();
    return entry;
  }

  async function fetchImpl(url, init = {}) {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const index = requests.length;
    requests.push({ index, url: String(url), body, at: now() });
    let entry;
    try {
      entry = nextEntry();
    } catch (error) {
      attempts.push({ index, kind: 'exhausted' });
      throw error;
    }
    const kind = entry.hang ? 'hang' : (entry.network ? 'network' : (entry.httpStatus ? 'http' : 'response'));
    attempts.push({ index, kind });

    if (entry.delayMs) await sleep(Number(entry.delayMs), init.signal);

    if (entry.hang) {
      return new Promise((resolve, reject) => {
        const signal = init.signal;
        if (signal?.aborted) { reject(signalReason(signal)); return; }
        const onAbort = () => reject(signalReason(signal));
        signal?.addEventListener?.('abort', onAbort, { once: true });
      });
    }
    if (entry.network) throw networkError();
    if (entry.httpStatus) {
      const status = Number(entry.httpStatus);
      const text = String(entry.body ?? 'offline error');
      return {
        ok: false,
        status,
        text: async () => text,
        json: async () => ({ error: { message: text } }),
      };
    }

    const payload = responsePayload(entry);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  }

  return {
    fetch: fetchImpl,
    requests,
    attempts,
    reset(next = []) {
      queue = next.map(normalizeEntry);
    },
    clearLog() {
      requests.length = 0;
      attempts.length = 0;
    },
    remaining() {
      return queue.length;
    },
  };
}
