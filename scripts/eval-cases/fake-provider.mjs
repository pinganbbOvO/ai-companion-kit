/**
 * 确定性 fake provider（仅离线）
 * ─────────────────────────────────────────────────────────────
 * 按案例脚本逐次返回 OpenAI-compatible 响应；工具意图用标准 `tool_calls` 返回，
 * 由目标 Brain 自己的工具轮执行（`input.executeTool`）后再发下一次请求。
 * 所有请求都由 runner 经 Brain + gate 发出，这里只替换 transport，不替换 Brain，
 * 也不读写配置/网络。
 *
 * 错误条目返回 HTTP 错误状态，重试由 Brain 的 fetchTextWithRetry 决定，
 * 本模块不重试、不改写状态码。
 */

export const OFFLINE_BASE_URL = 'http://offline.invalid/v1';
export const OFFLINE_ENDPOINT = OFFLINE_BASE_URL + '/chat/completions';

export function createFakeProvider(form) {
  const script = Array.isArray(form?.turns) ? form.turns.map((turn) => (turn.calls || [])) : [];
  let turnIndex = 0;
  let callIndex = 0;
  let callSequence = 0;
  const requests = [];
  const flags = { promptMentionsOtherUser: false, promptMentionsOwnMemory: false };

  function setTurn(index) {
    turnIndex = index;
    callIndex = 0;
  }

  function nextEntry() {
    const entries = script[turnIndex] || [];
    const entry = entries[callIndex];
    if (!entry) {
      const error = new Error('provider script exhausted');
      error.code = 'PROVIDER_SCRIPT_EXHAUSTED';
      throw error;
    }
    if (Number(entry.times) > 1) {
      entries[callIndex] = { ...entry, times: Number(entry.times) - 1 };
    } else {
      callIndex += 1;
    }
    return entry;
  }

  function bodyText(init) {
    try {
      const body = JSON.parse(String(init?.body || '{}'));
      const system = String(body.messages?.[0]?.content || '');
      const all = String(body.messages?.map((message) => message.content || '').join('\n') || '');
      flags.promptMentionsOtherUser = all.includes('小黑');
      flags.promptMentionsOwnMemory = all.includes('团子');
      return system;
    } catch {
      return '';
    }
  }

  function responseFor(entry) {
    if (entry.type === 'error') {
      const status = Number(entry.status) || 500;
      return {
        ok: false,
        status,
        url: OFFLINE_ENDPOINT,
        text: async () => 'synthetic upstream failure',
      };
    }
    if (entry.type === 'tool') {
      callSequence += 1;
      const message = {
        role: 'assistant',
        content: entry.content ?? null,
        tool_calls: [{
          id: `call_${callSequence}`,
          type: 'function',
          function: { name: String(entry.name), arguments: JSON.stringify(entry.args || {}) },
        }],
      };
      return {
        ok: true,
        status: 200,
        url: OFFLINE_ENDPOINT,
        text: async () => JSON.stringify({ choices: [{ message }] }),
      };
    }
    const payload = { choices: [{ message: { role: 'assistant', content: String(entry.content ?? '') } }] };
    return {
      ok: true,
      status: 200,
      url: OFFLINE_ENDPOINT,
      text: async () => JSON.stringify(payload),
    };
  }

  async function fetchImpl(_input, init = {}) {
    const entry = nextEntry();
    const system = bodyText(init);
    // system 只留在本形态的内存里（runner 立刻折算成标量），不进报告、不落盘。
    requests.push({ turn: turnIndex, call: callIndex, kind: entry.type, silent: entry.silent === true, system });
    return responseFor(entry);
  }

  return {
    fetch: fetchImpl,
    setTurn,
    requests,
    flags,
    get turnIndex() { return turnIndex; },
    get callIndex() { return callIndex; },
  };
}
