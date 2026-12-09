import { isDeepStrictEqual } from 'node:util';

const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_CLOCK = { setTimeout, clearTimeout, now: Date.now };
const ROLES = new Set(['system', 'user', 'assistant']);
const SCHEMA_TYPES = {
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  number: Number.isFinite,
  integer: Number.isInteger,
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};
const SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum']);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function endpoint(baseUrl) {
  try {
    const url = new URL(baseUrl.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw failure('invalid-config');
    }
    url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
    return url.href;
  } catch {
    throw failure('invalid-config');
  }
}

function schemaValidator(schema, depth = 0) {
  if (depth > 32 || !SCHEMA_TYPES.object(schema) || !Object.hasOwn(SCHEMA_TYPES, schema.type)
    || Object.keys(schema).some((key) => !SCHEMA_KEYS.has(key))) throw failure('invalid-config');
  const { type, properties, required, additionalProperties, items, enum: values } = schema;
  if ((properties !== undefined && (type !== 'object' || !SCHEMA_TYPES.object(properties)))
    || (required !== undefined && (type !== 'object' || !Array.isArray(required)
      || required.some((key) => typeof key !== 'string' || !Object.hasOwn(properties ?? {}, key))))
    || (additionalProperties !== undefined && (type !== 'object' || typeof additionalProperties !== 'boolean'))
    || (items !== undefined && type !== 'array')
    || (values !== undefined && (!Array.isArray(values) || !values.length))) throw failure('invalid-config');
  const fields = new Map(Object.entries(properties ?? {}).map(([key, child]) => [key, schemaValidator(child, depth + 1)]));
  const validItem = items === undefined ? undefined : schemaValidator(items, depth + 1);
  return (value) => SCHEMA_TYPES[type](value)
    && (values === undefined || values.some((allowed) => isDeepStrictEqual(allowed, value)))
    && (type !== 'object' || ((required ?? []).every((key) => Object.hasOwn(value, key))
      && Object.entries(value).every(([key, field]) => fields.get(key)?.(field) ?? additionalProperties !== false)))
    && (validItem === undefined || value.every(validItem));
}

function prepareRequest(request, model) {
  const { purpose, messages, outputSchema, maxInputChars, maxOutputTokens } = request ?? {};
  if (!nonBlank(purpose) || !positiveInteger(maxInputChars) || !positiveInteger(maxOutputTokens)
    || !Array.isArray(messages) || !messages.length) throw failure('invalid-config');
  const wireMessages = Array.from(messages, (message) => {
    if (!ROLES.has(message?.role) || typeof message.content !== 'string') throw failure('invalid-config');
    return { role: message.role, content: message.content };
  });
  const userBodies = wireMessages.filter(({ role }) => role === 'user').map(({ content }) => content);
  let validOutput;
  if (outputSchema !== undefined) {
    let schemaJson;
    try {
      schemaJson = JSON.stringify(outputSchema);
      validOutput = schemaValidator(JSON.parse(schemaJson));
    } catch {
      throw failure('invalid-config');
    }
    wireMessages.unshift({ role: 'system', content: `Return only JSON matching this schema: ${schemaJson}` });
  }
  const body = JSON.stringify({ model, messages: wireMessages, max_tokens: maxOutputTokens, stream: false });
  if (body.length > maxInputChars) throw failure('invalid-config');
  return { body, validOutput, maxOutputTokens, userBodies };
}

function parseResult(payload, { validOutput, maxOutputTokens, userBodies }, apiKey) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined;
  const text = choice?.message?.content;
  if (!nonBlank(text) || (choice.finish_reason != null && choice.finish_reason !== 'stop')
    || choice.message.tool_calls?.length || choice.message.function_call) throw failure('invalid-output');
  const usage = {};
  for (const [wireKey, key] of [['prompt_tokens', 'inputTokens'], ['completion_tokens', 'outputTokens'], ['total_tokens', 'totalTokens']]) {
    const count = payload.usage?.[wireKey];
    if (Number.isSafeInteger(count) && count >= 0) usage[key] = count;
  }
  if (usage.outputTokens > maxOutputTokens) throw failure('invalid-output');
  let normalizedJson = '';
  if (validOutput) {
    try {
      const value = JSON.parse(text);
      if (!validOutput(value)) throw failure('invalid-output');
      normalizedJson = JSON.stringify(value);
    } catch {
      throw failure('invalid-output');
    }
  }
  if ([apiKey, ...userBodies].some((secret) => {
    if (!nonBlank(secret)) return false;
    const escaped = JSON.stringify(secret).slice(1, -1);
    return text.includes(secret) || text.includes(escaped) || normalizedJson.includes(escaped);
  })) throw failure('invalid-output');
  return Object.keys(usage).length ? { text, usage } : { text };
}

function retryWait(response, delay, clock) {
  const header = response?.headers?.get?.('retry-after')?.trim();
  if (!header) return delay;
  const millis = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - clock.now();
  return Number.isNaN(millis) ? delay : Math.max(delay, millis);
}

export function createRuntimeProvider(config, { fetch: fetchImpl = globalThis.fetch, clock = DEFAULT_CLOCK } = {}) {
  const { baseUrl, model, apiKey, timeoutMs = 30_000, retryDelayMs = 200, maxRetries = 1 } = config ?? {};
  const identity = [baseUrl, model, apiKey];
  if (identity.every((value) => value == null || value === '') || typeof fetchImpl !== 'function') throw failure('unavailable');
  if (!identity.every(nonBlank) || !/^[\x21-\x7e]+$/.test(apiKey.trim())
    || !positiveInteger(timeoutMs) || timeoutMs > MAX_TIMER_MS
    || !Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > MAX_TIMER_MS
    || ![0, 1].includes(maxRetries)
    || !['setTimeout', 'clearTimeout', 'now'].every((key) => typeof clock?.[key] === 'function')) throw failure('invalid-config');
  const url = endpoint(baseUrl);
  const credential = apiKey.trim();

  return {
    async complete(request, { signal } = {}) {
      if (signal?.aborted) throw failure('aborted');
      const prepared = prepareRequest(request, model.trim());
      const controller = new AbortController();
      const startedAt = clock.now();
      let stop;
      let retryTimer;
      let resumeRetry;
      const stopped = new Promise((_, reject) => {
        stop = (code) => {
          const error = failure(code);
          reject(error);
          controller.abort(error);
        };
      });
      const onAbort = () => stop('aborted');
      const deadline = clock.setTimeout(() => stop('timeout'), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });

      async function send() {
        for (let attempt = 0; ; attempt += 1) {
          if (controller.signal.aborted) throw controller.signal.reason;
          let response;
          try {
            response = await fetchImpl(url, {
              method: 'POST', redirect: 'error', signal: controller.signal,
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credential },
              body: prepared.body,
            });
          } catch {
            if (controller.signal.aborted) throw controller.signal.reason;
          }
          if (controller.signal.aborted) throw controller.signal.reason;
          if (response?.ok) {
            let payload;
            try { payload = await response.json(); }
            catch { throw failure('invalid-output'); }
            return parseResult(payload, prepared, credential);
          }
          const status = response?.status;
          const code = status === 429 ? 'rate-limited' : 'transport-error';
          void response?.body?.cancel?.()?.catch(() => {});
          if (attempt >= maxRetries || (response && status !== 429 && !(status >= 500 && status < 600))) throw failure(code);
          const delay = retryWait(response, retryDelayMs, clock);
          if (delay >= timeoutMs - (clock.now() - startedAt)) throw failure(code);
          await new Promise((resolve) => {
            resumeRetry = resolve;
            retryTimer = clock.setTimeout(resolve, delay);
          });
        }
      }

      try {
        return await Promise.race([stopped, send()]);
      } finally {
        signal?.removeEventListener('abort', onAbort);
        clock.clearTimeout(deadline);
        if (resumeRetry) {
          clock.clearTimeout(retryTimer);
          resumeRetry();
        }
      }
    },
  };
}
