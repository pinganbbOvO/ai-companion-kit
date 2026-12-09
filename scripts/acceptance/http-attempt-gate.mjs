/**
 * 模型端点 HTTP 尝试硬上限门（P1-03a 可复用组件）
 * ─────────────────────────────────────────────────────────────
 * 后续 24 案例评测（P1-03b）与现有 A/B 脚本共用同一套「每次真实 HTTP 尝试前」的授权判定：
 *   1. 端点：只放行与已授权 endpoint 规范化后完全一致的请求（协议 / 主机 / 端口 / 路径 / 查询）；
 *   2. 预算：端点核对通过后、调用 transport 之前**同步**预占一次额度；预占发生在
 *      `await` 之前，因此同一事件循环里的并发调用不可能一起越过上限；
 *   3. 重定向：强制 `redirect: 'error'`；若 transport 仍返回 url 指向别处的响应，按失败处理，
 *      避免自动重定向把请求带出已授权模型端点；
 *   4. 消耗：成功、HTTP 错误、网络错误、超时与 Brain 内部重试都各算一次——只要 transport
 *      可能真的发出请求，就先计入；
 *   5. 脱敏：门自身抛出的错误只带固定消息与 code，不包含 URL、凭据或原始错误对象；
 *      transport 抛出的错误原样向上抛，由调用方既有的脱敏逻辑处理。
 *
 * 只做门禁，不做评测编排：场景、报告与停止策略仍由调用方负责。
 */

export const HTTP_GATE_ERROR = Object.freeze({
  ENDPOINT: 'MODEL_HTTP_ENDPOINT_BLOCKED',
  BUDGET: 'MODEL_HTTP_BUDGET_EXHAUSTED',
  REDIRECT: 'MODEL_HTTP_REDIRECT_BLOCKED',
});

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/** 只接受字符串或 URL；其它输入一律视为不可判定（返回 null）。 */
function toUrl(value) {
  if (typeof value === 'string') {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  }
  if (value instanceof URL) return new URL(value.href);
  return null;
}

/**
 * 端点规范化：HTTP(S)、主机非空、不含凭据，忽略 fragment。
 * 规范化后完全相等才算同一个端点；协议降级、换端口、加查询串都算越界。
 */
function endpointKey(value) {
  const url = toUrl(value);
  if (!url) return null;
  if (!ALLOWED_PROTOCOLS.has(url.protocol) || !url.hostname) return null;
  if (url.username || url.password) return null;
  url.hash = '';
  return url.href;
}

/** 门禁错误：固定类别 + 固定消息，不携带 URL / 凭据 / 原始错误。 */
function gateError(code, message) {
  const error = new Error(message);
  error.name = 'HttpAttemptGateError';
  error.code = code;
  return error;
}

/** 响应的最终 URL：没有该字段（合成 transport）不据此判断；有但不可解析则按越界处理。 */
function responseKey(response) {
  const value = response?.url;
  if (typeof value !== 'string' || value === '') return null;
  return endpointKey(value) ?? 'invalid-response-url';
}

/**
 * 创建门禁。返回的 `fetch` 可直接装到 `globalThis.fetch`，也可交给需要 fetch 的调用方。
 *
 * @param {{
 *   endpoint: string|URL,
 *   maxAttempts: number,
 *   transport?: (input: any, init: object) => Promise<any>,
 * }} options
 * @returns {{
 *   fetch: (input: any, init?: object) => Promise<any>,
 *   consumed: number,
 *   remaining: number,
 *   exhausted: boolean,
 *   statuses: () => Array<number|'ERR'>,
 *   snapshot: () => {maxAttempts: number, consumed: number, remaining: number, statuses: Array<number|'ERR'>},
 * }}
 */
export function createHttpAttemptGate({ endpoint, maxAttempts, transport = globalThis.fetch } = {}) {
  const authorized = endpointKey(endpoint);
  if (!authorized) throw new TypeError('endpoint 必须是合法的 HTTP(S) 地址，且不能包含凭据');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new TypeError('maxAttempts 必须是正整数');
  if (typeof transport !== 'function') throw new TypeError('transport 必须是可调用的 fetch');

  let consumed = 0;
  const statuses = [];

  async function gatedFetch(input, init) {
    if (endpointKey(input) !== authorized) {
      throw gateError(HTTP_GATE_ERROR.ENDPOINT, '请求不是已授权的模型端点，已拦截');
    }
    if (consumed >= maxAttempts) {
      throw gateError(HTTP_GATE_ERROR.BUDGET, `已达到 ${maxAttempts} 次 HTTP 尝试上限，评估停止`);
    }
    // 同步预占：在 await 之前完成，重试与并发调用都只能在自己的额度内出发。
    consumed += 1;
    const base = init && typeof init === 'object' ? init : {};
    const requestInit = { ...base, redirect: 'error' };
    let response;
    try {
      response = await transport(input, requestInit);
    } catch (error) {
      statuses.push('ERR');
      throw error;
    }
    const status = Number(response?.status);
    statuses.push(Number.isInteger(status) && status > 0 ? status : 'ERR');
    const finalKey = responseKey(response);
    if (finalKey !== null && finalKey !== authorized) {
      throw gateError(HTTP_GATE_ERROR.REDIRECT, '模型响应越过了已授权端点，评估已中止');
    }
    return response;
  }

  return {
    fetch: gatedFetch,
    get consumed() { return consumed; },
    get remaining() { return Math.max(0, maxAttempts - consumed); },
    get exhausted() { return consumed >= maxAttempts; },
    statuses() { return statuses.slice(); },
    snapshot() {
      return {
        maxAttempts,
        consumed,
        remaining: Math.max(0, maxAttempts - consumed),
        statuses: statuses.slice(),
      };
    },
  };
}
