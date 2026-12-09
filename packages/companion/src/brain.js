/**
 * 大脑 · 把消息变成回复
 * ─────────────────────────────────────────────────────────────
 * 这一层只做三件事：
 *   1. 组装上下文（角色卡 + 记忆 + 最近的对话 + 当前处境）
 *   2. 调模型
 *   3. 把这一轮写回记忆
 *
 * 它不关心消息从哪来（QQ / 微信 / 命令行都行），
 * 也不关心怎么发出去（那是 transport 的事）。
 */
import { Memory } from './memory.js';
import { Role, normalizeTaskReferences } from './role.js';
import { parseActions } from './actions.js';
import { planContextBudget } from './context-budget.js';
import { applyLayerQuotas } from './layer-quota.js';
import {
  DEFAULT_MEMORY_BUDGET_CHARS,
  DEFAULT_MEMORY_BUDGET_RECORDS,
  budgetMemoryBlock,
} from './memory/prompt-budget.js';

export class Brain {
  /**
   * @param {object} opts
   * @param {string}  opts.apiKey
   * @param {string}  [opts.baseUrl]   默认 https://api.deepseek.com/v1
   * @param {string}  [opts.model]     默认 deepseek-chat
   * @param {number}  [opts.timeoutMs] 默认 120000
   * @param {number}  [opts.maxInputChars] 请求体字符上限，默认 24000
   * @param {Function}[opts.onEvent]   模型调用事件回调（请求/响应/失败），用于观测
   * @param {Role}    opts.role
   * @param {Memory}  opts.memory
   * @param {object} [opts.memoryRetriever] 可选检索适配器（实现 retrieve(request)）；
   *        不传时保持原有 renderPerson/renderRecent 路径
   * @param {object} [opts.retrievalAdapter] memoryRetriever 的别名
   * @param {false|object} [opts.contextBudget] 参考信息块预算（默认开启）：
   *        `false` 完全关闭（回到改造前路径）；对象支持 `layerQuotas: true` 启用 P-4 份额。
   *        默认上限 = `floor(maxInputChars * CONTEXT_BUDGET_SHARE)`，与请求体预算给 system 的份额一致。
   */
  constructor({ apiKey, baseUrl = 'https://api.deepseek.com/v1', model = 'deepseek-chat', timeoutMs = 120000, temperature = 1.1, maxTokens, maxInputChars = 24000, silentToken = '[[silent]]', onEvent, role, memory, memoryRetriever, retrievalAdapter, contextBudget }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.temperature = temperature;
    this.maxTokens = maxTokens;
    this.maxInputChars = Math.max(1, Math.floor(maxInputChars));
    this.silentToken = silentToken;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.role = role || new Role({ cardPath: 'role.md' });
    this.memory = memory || new Memory({ dir: './data' });
    // 可选检索接缝：显式注入才启用，缺省（null/undefined）完全走原有 Memory 路径。
    this.memoryRetriever = memoryRetriever !== undefined
      ? memoryRetriever
      : (retrievalAdapter !== undefined ? retrievalAdapter : null);
    // 参考信息块预算：默认开启但只在超预算时生效；`false` 可整段回退到改造前路径。
    this.contextBudget = normalizeBudgetOption(contextBudget, { maxInputChars: this.maxInputChars });
  }

  /**
   * 生成一条回复
   *
   * @param {object} input
   * @param {string} input.key         会话标识
   * @param {string} input.userId      对方 id
   * @param {string} [input.userName]
   * @param {string} input.text        对方说的话（可以是合并后的一批）
   * @param {string} [input.situation] 处境描述（"你在群里，刚才在聊……"）
   * @param {string|Array<string|{text:string}>} [input.taskReferences] 宿主已验证的 L6 引用
   * @param {Array}  [input.history]   该会话最近的消息（可选，通常靠 memory 就够）
   * @param {boolean}[input.record=true] 是否把这一轮写回记忆
   * @param {AbortSignal} [input.signal] 当前 agent 轮次的取消信号
   * @param {Array} [input.tools] OpenAI-compatible function tool definitions
   * @param {Function} [input.executeTool] Execute a requested tool call
   * @param {Function} [input.onEvent] 覆盖构造时的模型事件回调
   * @param {object} [input.memoryRetriever] 覆盖构造时的检索适配器；传 null 可临时关闭
   * @param {object} [input.retrievalAdapter] memoryRetriever 的别名
   * @param {string} [input.selfNote] 她自己的笔记（非预算槽位，原样进入 Role.build）
   * @param {string} [input.platform] 平台说明（非预算槽位，原样进入 Role.build）
   * @param {false|object} [input.contextBudget] 覆盖构造时的预算设置；false 表示这一轮不做预算规划
   * @returns {Promise<{text:string, silent:boolean, actions:Array, toolResults:Array, reasoning?:string, durationMs:number, raw:any, contextBudget:object|null}>}
   */
  async reply(input) {
    const { key, userId, userName, text, situation = '', history = [], record = true, signal } = input;
    const emit = createEmitter(input.onEvent || this.onEvent);
    const startedAt = Date.now();

    // 预算设置先归一化：下面默认/降级路径要据此决定是否取「整轮后缀」渲染能力。
    const budget = resolveReplyBudget(this.contextBudget, input.contextBudget, this.maxInputChars);

    // 默认路径原样保留：renderPerson 先于 renderRecent，参数与顺序都不变。
    // 预算开启且 Memory 提供 `renderRecentWindow`（一次读取 + 整轮后缀渲染）时优先用它：
    // 原文仍是与 `renderRecent` 逐字节一致的 `text`，另把整轮后缀渲染函数交给预算裁剪；
    // 只有第三方 Memory（仅实现 `renderRecent`）才回退到原字符串路径。
    const existingContext = () => {
      const memLine = this.memory.renderPerson(userId, {
        filterEntry: input.filterMemoryEntry,
        filterTopic: input.filterMemoryTopic,
        includeInteractions: input.includeMemoryInteractions,
      });
      const recentOpts = recentOptions(key, userId);
      if (!recentOpts) return { memLine, recent: '' };
      const window = budget ? this.memory.renderRecentWindow?.(20, recentOpts, input.filterRecentReply, input.filterRecentTurn) : null;
      if (window && typeof window.text === 'string' && typeof window.renderTurns === 'function' && Number.isFinite(Number(window.turns))) {
        // Role.build 对 recent 还有 9000 字符的槽位上限，且上限内是**按字符**截断的：
        // 全文超过上限时预算的 measure 根本看不见（role.build 已经把它截短了），
        // 于是 Role 会静默把最后一个整轮切成半截。先在 Brain 侧收敛到「上限内的最长整轮后缀」，
        // 让预算与最终 prompt 都只面对整轮；上限以内（预算内不变）时这里是恒等变换。
        const recentTrim = recentSuffixTrim(window.renderTurns, window.turns);
        const capped = recentTrim.trim(window.text, ROLE_RECENT_SLOT_MAX_CHARS);
        // 上限之外的轮次被丢掉了：这是**可观察**的减量，不能静默（事件只报轮数与字符数）。
        const recentSlot = capped.length < window.text.length
          ? {
            reason: 'role-slot',
            before: window.text.length,
            after: capped.length,
            turns: window.turns - recentTrim.keptTurns(),
          }
          : null;
        return {
          memLine,
          recent: capped,
          recentRender: { renderTurns: window.renderTurns, turns: window.turns },
          ...(recentSlot ? { recentSlot } : {}),
        };
      }
      const recent = this.memory.renderRecent(20, recentOpts, input.filterRecentReply, input.filterRecentTurn);
      return { memLine, recent };
    };

    const retriever = selectRetriever(input, this.memoryRetriever);
    let memoryContext;
    if (!retriever) {
      memoryContext = existingContext();
    } else {
      const retrieval = await retrieveMemoryContext(retriever, { key, userId, text, emit });
      // 适配器成功时由它提供长期记忆与共享对话流；失败/降级才回到现有 Memory 路径。
      // `records` 是**已过 scope/privacy/status 过滤**的那一批，预算只允许复用它们，不再回查记忆库。
      memoryContext = retrieval.useExisting
        ? existingContext()
        : { memLine: budget ? retrieval.memory : retrieval.memory.slice(0, MEMORY_SLOT_MAX_CHARS), recent: '', records: retrieval.records };
    }

    // 稳定人格层（BASE_RULES / 人格内核 / 角色卡）永远不进 parts：
    // 预算只减参考块，角色与不变量由 Role.build 自己兜底。
    const taskReferences = normalizeTaskReferences(input.taskReferences).join('\n');
    const platform = input.platform || '';
    const buildSystem = (candidate, runtimeProtocol = platform, includeSelfNote = true) => this.role.build({
      situation: candidate.situation ?? '',
      memory: candidate.memory ?? '',
      recent: candidate.recent ?? '',
      platform: runtimeProtocol,
      ...(includeSelfNote && typeof input.selfNote === 'string' && input.selfNote ? { selfNote: input.selfNote } : {}),
      ...(candidate.taskReferences ? { taskReferences: candidate.taskReferences.split('\n') } : {}),
    });
    // 记忆块只在「超预算」或「显式开启 memory.enabled」时才交给 budgetMemoryBlock；
    // 默认路径仍然是调用方/适配器给出的原文，含义不变。
    const memoryBlock = resolveMemoryBlock(memoryContext, budget);
    const parts = {
      situation: String(situation ?? ''),
      memory: memoryBlock.text,
      recent: typeof memoryContext.recent === 'string' ? memoryContext.recent : '',
      ...(taskReferences ? { taskReferences } : {}),
    };

    const tools = Array.isArray(input.tools) ? input.tools : [];
    const request = { model: this.model, messages: [], temperature: this.temperature, ...(this.maxTokens ? { max_tokens: this.maxTokens } : {}), stream: false };
    if (tools.length) request.tools = tools;
    const currentText = String(text || '');
    const recentHistory = history.slice(-20);
    // 请求包络（model/tools/最小消息骨架）与稳定人格一样是不可裁开销；
    // 先把包络算清楚，预算才能保证「sent prompt 一定装得进请求体」。
    const envelopeChars = emptyBodyChars(request);

    let contextBudget = null;
    let sys;
    let messages;
    if (!budget) {
      // 显式关闭预算：保持改造前路径（含 system 的 0.55 前缀裁剪），不提供新保证。
      sys = String(buildSystem(parts) ?? '');
      messages = buildBudgetedMessages(sys, recentHistory, currentText, request, this.maxInputChars).messages;
    } else {
      // 度量口径 = **实际序列化开销**：JSON 转义会放大引号/换行/反斜杠，
      // 只数原始字符会让计划低估请求体，最后又在 serialize 阶段被暗裁。
      const measure = (candidate) => escapedChars(String(buildSystem(candidate) ?? ''));
      const available = Math.max(0, this.maxInputChars - envelopeChars);
      const maxChars = Math.min(budget.maxChars, available);
      const trims = buildBudgetTrims(memoryBlock, budget, memoryContext.recentRender);
      const quota = budget.layerQuotas ? applyLayerQuotas({
        parts, maxChars, measure,
        trim: {
          ...(memoryContext.recentRender ? { recent: trims.map.recent } : {}),
          ...(memoryBlock.prepared ? { memory: trims.map.memory } : {}),
        },
      }) : null;
      const plan = planContextBudget({
        measure,
        parts: quota?.parts ?? parts,
        maxChars,
        dropOrder: quota ? undefined : budget.dropOrder,
        minChars: budget.minChars,
        trim: trims.map,
      });
      // 最终 prompt 必须经由同一个闭包重建：selfNote / platform 这类非预算槽位在这里补回。
      sys = String(buildSystem(plan.parts) ?? '');
      // 记忆块被裁剪时，把「裁剪用的那次记录预算」一起报出去（只含 ID/数量）。
      const memoryPlan = trims.state.memory?.text === plan.parts.memory
        ? trims.state.memory
        : memoryBlock.plan?.text === plan.parts.memory ? memoryBlock.plan : null;
      const summary = summarizeContextBudget(plan, memoryPlan);
      if (quota) {
        const totalDrops = new Map(summary.dropped.map((entry) => [entry.part, entry]));
        const quotaDrops = new Map(quota.dropped.map((entry) => [entry.part, entry]));
        summary.dropped = [];
        for (const part of ['recent', 'memory', 'situation', 'taskReferences']) {
          const local = quotaDrops.get(part);
          const total = totalDrops.get(part);
          if (local) summary.dropped.push({ ...local, after: total?.after ?? local.after });
          else if (total) summary.dropped.push(total);
        }
        const stableChars = escapedChars(String(buildSystem({}, '', false) ?? ''));
        const protocolChars = Math.max(0, escapedChars(String(buildSystem({}, platform, false) ?? '')) - stableChars);
        summary.quotas = {
          recentChars: quota.sizeOf('recent', plan.parts.recent),
          memoryChars: quota.sizeOf('memory', plan.parts.memory),
          situationChars: quota.sizeOf('situation', plan.parts.situation),
          stableChars,
          stableWithinTarget: stableChars >= Math.ceil(maxChars * 0.40) && stableChars <= Math.floor(maxChars * 0.60),
          protocolChars,
          protocolOverTarget: protocolChars > Math.floor(maxChars * 0.05),
        };
      }
      // Role 槽位上限导致的整轮丢失不在 plan 里（measure 看不见上限外的部分），
      // 单独作为结构化诊断报出来：只有轮数/字符数，绝不带正文。
      if (memoryContext.recentSlot) {
        summary.diagnostics = [...summary.diagnostics, {
          code: 'role-slot-trim',
          part: 'recent',
          detail: memoryContext.recentSlot.before + '->' + memoryContext.recentSlot.after,
        }];
      }
      // 装不下时统一走这里：只报数字（长度/包络/上限），绝不带正文。
      const failBudget = (extra = {}) => {
        contextBudget = {
          ...summary,
          withinBudget: false,
          failed: true,
          failure: 'system-overflow',
          envelopeChars,
          systemChars: sys.length,
          systemEscapedChars: escapedChars(sys),
          maxBodyChars: this.maxInputChars,
          ...extra,
        };
        emit({ type: 'memory-budget', ...contextBudget });
      };

      if (!summary.withinBudget) {
        // 固定人格（+ 非预算槽位）在丢掉全部参考块后仍装不进预算：
        // 不裁角色、也不发出一个「假装成功」的请求，而是明确拒绝。
        failBudget();
        throw contextBudgetError(contextBudget);
      }

      let placement;
      try {
        placement = buildBudgetedMessages(sys, recentHistory, currentText, request, this.maxInputChars, { keepSystemComplete: true });
      } catch (error) {
        if (error?.code !== 'context-budget-overflow') throw error;
        // 理论不可达（measure 与序列化同口径），保留为最终防线。
        failBudget({ bodyChars: error.bodyChars });
        throw error;
      }

      messages = placement.messages;
      // 摘要必须描述「实际发出去的东西」：真实请求体长度、真实 system 长度。
      contextBudget = {
        ...summary,
        envelopeChars,
        bodyChars: placement.bodyChars,
        maxBodyChars: this.maxInputChars,
        systemChars: placement.systemChars,
        systemEscapedChars: placement.systemEscapedChars,
        currentChars: placement.currentChars,
        historyMessages: placement.historyMessages,
        ...(memoryContext.recentSlot ? { recentSlot: memoryContext.recentSlot } : {}),
      };
      if (quota || contextBudget.dropped.length || (contextBudget.memory?.omitted || 0) > 0 || contextBudget.recentSlot) {
        // 结构化事件：只有数字、原因、块名和记录 ID，不含正文或私密内容。
        emit({ type: 'memory-budget', ...contextBudget });
      }
    }
    request.messages = messages;

    let json;
    let msg;
    const toolResults = [];
    // 每轮 tool 消息与其原始结果：预算收紧时只改 content，不动 toolResults 里的事实。
    const toolPayloads = [];
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      const roundStartedAt = Date.now();
      // 每次 fetch 之前都过 maxInputChars 硬门槛（含工具结果把请求体撑大的后续轮）。
      const gate = applyRequestBudget(request, this.maxInputChars, toolPayloads);
      if (gate.truncated.length) {
        // 结构化可观察摘要：只有工具名和长度，不含结果正文。
        emit({
          type: 'memory-budget',
          stage: 'tool-round',
          round,
          withinBudget: true,
          truncatedToolResults: gate.truncated,
          bodyChars: gate.bodyChars,
          maxBodyChars: this.maxInputChars,
        });
      }
      if (!gate.ok) {
        // 压到最小仍超上限：发请求前明确失败；已经执行过的工具事实随错误返回，不谎称没执行。
        const failure = requestBudgetError({
          round,
          bodyChars: gate.bodyChars,
          maxChars: this.maxInputChars,
          toolResults,
          truncated: gate.truncated,
        });
        emit({
          type: 'memory-budget',
          stage: 'tool-round',
          round,
          withinBudget: false,
          failed: true,
          failure: 'request-over-budget',
          bodyChars: gate.bodyChars,
          maxBodyChars: this.maxInputChars,
          toolResults: toolResults.length,
          truncatedToolResults: gate.truncated.length,
        });
        throw failure;
      }
      emit({ type: 'model-request', round, messages: messages.length, tools: request.tools?.length || 0 });
      let raw;
      try {
        raw = await fetchTextWithRetry(this.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.apiKey },
          body: JSON.stringify(request),
        }, { timeoutMs: this.timeoutMs, signal });
      } catch (error) {
        // 模型失败必须可观察：带上错误类别和耗时，交给上层记录/提示。
        const failure = tagModelError(error);
        emit({
          type: 'model-error',
          round,
          durationMs: Date.now() - roundStartedAt,
          kind: failure.kind,
          status: failure.status ?? null,
          message: String(failure.message || failure),
        });
        throw failure;
      }
      try { json = JSON.parse(raw); } catch {
        throw tagModelError(new Error('模型返回不是 JSON：' + raw.slice(0, 200)), { kind: 'protocol' });
      }
      msg = json.choices?.[0]?.message;
      const calls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
      emit({
        type: 'model-response',
        round,
        durationMs: Date.now() - roundStartedAt,
        toolCalls: calls.length,
        chars: String(msg?.content || '').length,
      });
      if (!calls.length) break;
      if (round === MAX_TOOL_ROUNDS) throw tagModelError(new Error(`模型工具调用超过上限（${MAX_TOOL_ROUNDS}）`), { kind: 'tool-limit' });
      if (typeof input.executeTool !== 'function') throw tagModelError(new Error('模型请求了工具，但没有配置 executeTool'), { kind: 'tool-config' });
      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: calls });
      for (const call of calls) {
        const name = call?.function?.name;
        let args;
        try { args = JSON.parse(call?.function?.arguments || '{}'); }
        catch { throw tagModelError(new Error(`工具 ${name || '(unknown)'} 参数不是有效 JSON`), { kind: 'tool-arguments' }); }
        let result;
        try {
          result = await input.executeTool(name, args, { callId: call.id, signal });
        } catch (error) {
          result = { ok: false, error: String(error?.message || error) };
        }
        toolResults.push({ name, args, result });
        const message = { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result ?? { ok: true }) };
        messages.push(message);
        toolPayloads.push({ name, message, result: result ?? { ok: true } });
      }
      request.messages = messages;
    }
    const rawOut = String(msg?.content || '').trim();
    if (!rawOut && !toolResults.length) {
      throw tagModelError(new Error('模型没有返回可显示的回复，请检查模型名称、输出长度或接口设置'), { kind: 'empty-output' });
    }
    const parsed = parseActions(rawOut, { silentToken: this.silentToken });
    // 沉默是合法结果：不生成、也不记录任何"台词"，更不让改写函数把话补回来。
    const transformed = !parsed.silent && typeof input.transformReply === 'function'
      ? input.transformReply(parsed.text, { silent: parsed.silent, actions: parsed.actions, raw: rawOut })
      : parsed.text;
    const out = parsed.silent ? '' : String(transformed ?? parsed.text).trim();

    if (record) {
      this.memory.logTurn({ where: key, who: userName || userId, userId, text, reply: parsed.silent ? '' : out });
      if (userId !== undefined && userId !== null && String(userId) && this.memory.touch) {
        this.memory.touch(userId, { name: userName });
      }
    }

    return {
      text: out,
      silent: parsed.silent,
      actions: parsed.actions,
      toolResults,
      reasoning: msg?.reasoning_content,
      durationMs: Date.now() - startedAt,
      raw: json,
      // 只含数字/块名/原因/记录 ID 的预算摘要；关闭预算时为 null。
      contextBudget,
    };
  }

  /**
   * 让它自己写一条记忆（对应暴露给 AI 的 remember 工具）
   */
  remember(userId, { trait, fact, topic, pending, name }) {
    return this.memory.remember(userId, { trait, fact, topic, pending, name });
  }
}

export default Brain;

const RETRY_DELAY_MS = 200;
const MAX_TOOL_ROUNDS = 8;
const NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EPIPE',
  'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

/** 观测回调失败不能影响这一轮对话。 */
function createEmitter(onEvent) {
  if (typeof onEvent !== 'function') return () => {};
  return (event) => {
    try { onEvent(event); } catch { /* 观测失败不能影响这一轮 */ }
  };
}

/** 给模型调用错误补上可观察的类别，不改变原有 message。 */
function tagModelError(error, meta = {}) {
  const target = error instanceof Error ? error : new Error(String(error));
  if (target.kind === undefined) target.kind = meta.kind || 'model-error';
  if (meta.status !== undefined && target.status === undefined) target.status = meta.status;
  return target;
}

async function fetchTextWithRetry(url, init, { timeoutMs, signal }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let response;
    let raw;
    try {
      response = await fetch(url, { ...init, signal: combineSignals(signal, timeoutSignal) });
      raw = await response.text();
    } catch (error) {
      if (attempt === 0 && isRetryableNetworkError(error, timeoutSignal, signal)) {
        await waitBeforeRetry(RETRY_DELAY_MS, signal);
        continue;
      }
      throw tagModelError(error, {
        kind: signal?.aborted ? 'aborted' : (timeoutSignal.aborted ? 'timeout' : 'network'),
      });
    }

    if (!response.ok) {
      if (attempt === 0 && response.status >= 500 && response.status < 600) {
        await waitBeforeRetry(RETRY_DELAY_MS, signal);
        continue;
      }
      throw tagModelError(new Error('模型返回 ' + response.status + '：' + raw.slice(0, 300)), {
        kind: 'http',
        status: response.status,
      });
    }
    return raw;
  }
  throw tagModelError(new Error('模型请求重试次数异常'), { kind: 'retry' });
}

function isRetryableNetworkError(error, timeoutSignal, signal) {
  if (signal?.aborted) return false;
  if (timeoutSignal.aborted) return true;
  const pending = [error];
  const seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (NETWORK_ERROR_CODES.has(current.code)
      || (current.name === 'TypeError' && /^fetch failed$/i.test(current.message || ''))) return true;
    if (current.cause) pending.push(current.cause);
    if (Array.isArray(current.errors)) pending.push(...current.errors);
  }
  return false;
}

function waitBeforeRetry(delayMs, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('模型请求已取消'));
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason || new Error('模型请求已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(signal, timeout) {
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  const controller = new AbortController();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener('abort', abort);
    timeout.removeEventListener('abort', abort);
  };
  const abort = () => {
    cleanup();
    controller.abort(signal.aborted ? signal.reason : timeout.reason);
  };
  if (signal.aborted || timeout.aborted) abort();
  else {
    signal.addEventListener('abort', abort, { once: true });
    timeout.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

function recentOptions(key, userId) {
  if (userId === undefined || userId === null || !String(userId)) return null;
  if (String(key || '').startsWith('private:')) return { excludeWhere: key, userId, wherePrefix: 'private:' };
  // Group history is already supplied by the current session. Never carry a
  // private chat or another group's conversation into a group reply.
  return null;
}

// ── 可选检索接缝 ────────────────────────────────────────────────
// 只负责调用调用方注入的适配器、把 active 记录渲染进现有记忆槽位；
// 不读 people.json、不做词面/语义检索、不发网络请求。
const RETRIEVAL_SCHEMA_VERSION = 1;
const RETRIEVAL_MAX_RECORDS = 20;
const RETRIEVAL_MAX_CHARS = 5000;
const MEMORY_SLOT_MAX_CHARS = 5000;
const RETRIEVAL_KIND_LABELS = Object.freeze({
  trait: '你了解他',
  fact: '他告诉过你',
  topic: '你们聊过',
  pending: '⚠️ 你心里还记着没说出口的事',
  turn: '最近对话',
  interaction: '你们互动过',
  task_ref: '待办',
});

/** 构造参数与单轮参数都接受 memoryRetriever；retrievalAdapter 是别名。 */
function selectRetriever(input, fallback) {
  if (input && input.memoryRetriever !== undefined) return input.memoryRetriever;
  if (input && input.retrievalAdapter !== undefined) return input.retrievalAdapter;
  return fallback || null;
}

/** 从会话 key 推导契约 scope；认不出来就留 null，让适配器自己决定。 */
function retrievalScope(key) {
  const value = String(key || '');
  if (value.startsWith('private:')) return 'private';
  if (value.startsWith('group:')) return 'group';
  if (value === 'flandre-web' || value.startsWith('flandre-web:')) return 'web';
  if (value === 'cli' || value.startsWith('cli:')) return 'cli';
  return null;
}

/** MemoryRetrievalRequest 的最小安全子集；query 只作前向兼容元数据。 */
function buildRetrievalRequest({ key, userId, text }) {
  const conversationKey = typeof key === 'string' && key.trim() ? key : null;
  const subjectId = userId === undefined || userId === null || !String(userId).trim() ? null : String(userId);
  const scope = retrievalScope(conversationKey);
  return {
    schemaVersion: RETRIEVAL_SCHEMA_VERSION,
    subject: { personId: subjectId, scope, conversationKey },
    subjectId,
    scope,
    where: conversationKey,
    query: { text: String(text ?? ''), kinds: null },
    time: { nowIso: new Date().toISOString(), sinceIso: null, untilIso: null },
    budget: { maxRecords: RETRIEVAL_MAX_RECORDS, maxChars: RETRIEVAL_MAX_CHARS },
    policy: { includeQuarantined: false, allowUnattributed: false },
    requester: 'brain',
  };
}

/** 只接受 active、未隔离、未脱敏且属于当前主体的记录。 */
function isActiveRetrievalRecord(record, subjectId) {
  if (!record || typeof record !== 'object') return false;
  if (typeof record.text !== 'string' || !record.text.trim()) return false;
  const status = record.correction?.status;
  if (status !== undefined && status !== null && status !== 'active') return false;
  if (record.privacy?.redacted === true) return false;
  if (record.privacy?.level === 'restricted') return false;
  if (record.subjectId !== undefined && record.subjectId !== null) {
    if (subjectId === null || subjectId === undefined) return false;
    if (String(record.subjectId) !== String(subjectId)) return false;
  }
  return true;
}

/** 检索文本一律折叠空白、去首尾：只作为参考材料，不保留换行/控制排版。 */
function normalizeRetrievedText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** 按适配器返回顺序渲染；有预算时交由记录预算收敛到 Role 槽位上限。 */
function renderRetrievalMemory(records) {
  const lines = [];
  for (const record of records) {
    const text = normalizeRetrievedText(record.text);
    if (!text) continue;
    const label = RETRIEVAL_KIND_LABELS[record.kind] || '记忆';
    let line = label + '：' + text;
    if (record.kind === 'turn') {
      const reply = normalizeRetrievedText(record.reply);
      if (reply) line += '\n  你：' + reply;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

function safeErrorName(error) {
  return String(error?.name || 'Error');
}

/**
 * 调用注入的检索适配器。任何异常/非法返回都回退到现有 Memory 路径；
 * 事件只带安全元数据（条数、原因、适配器 id），不带记忆正文。
 *
 * @returns {Promise<{useExisting:boolean, memory:string}>}
 */
async function retrieveMemoryContext(retriever, { key, userId, text, emit }) {
  if (!retriever || typeof retriever.retrieve !== 'function') {
    emit({ type: 'memory-retrieval', ok: false, reason: 'invalid-adapter', fallback: 'memory' });
    return { useExisting: true, memory: '' };
  }

  const request = buildRetrievalRequest({ key, userId, text });
  let result;
  try {
    result = await retriever.retrieve(request);
  } catch (error) {
    emit({ type: 'memory-retrieval', ok: false, reason: 'adapter-error', error: safeErrorName(error), fallback: 'memory' });
    return { useExisting: true, memory: '' };
  }

  try {
    if (!result || typeof result !== 'object' || !Array.isArray(result.records)) {
      emit({ type: 'memory-retrieval', ok: false, reason: 'invalid-result', fallback: 'memory' });
      return { useExisting: true, memory: '' };
    }

    const degraded = result.degraded
      ? (typeof result.degraded === 'string'
        ? { reason: result.degraded }
        : (typeof result.degraded === 'object' ? result.degraded : { reason: 'degraded' }))
      : null;
    const degradedReason = degraded
      ? (typeof degraded.reason === 'string' && degraded.reason ? degraded.reason : 'degraded')
      : null;
    const baseEvent = {
      type: 'memory-retrieval',
      adapter: typeof result.adapter?.id === 'string' ? result.adapter.id : null,
      mode: typeof result.adapter?.mode === 'string' ? result.adapter.mode : null,
      records: result.records.length,
      charsUsed: Number.isFinite(Number(result.budget?.charsUsed)) ? Number(result.budget.charsUsed) : null,
    };

    // 隐私拒绝优先：不渲染、也不回退到 Memory，避免绕过隐私边界。
    if (result.privacy?.denied === true) {
      emit({ ...baseEvent, ok: false, reason: 'privacy-denied', denied: true, degraded: degradedReason, fallback: 'empty' });
      return { useExisting: false, memory: '' };
    }

    // index-missing 表示"没有词面/语义索引，但尾窗口内容仍可用"；其它 degraded 视为失败。
    if (degradedReason && degradedReason !== 'index-missing') {
      emit({ ...baseEvent, ok: false, reason: degradedReason, degraded: degradedReason, denied: false, fallback: 'memory' });
      return { useExisting: true, memory: '' };
    }

    const active = result.records.filter((record) => isActiveRetrievalRecord(record, userId));
    // index-missing 且适配器一条记录都没返回：回退到现有 Memory 路径，避免这一轮完全丢上下文。
    if (degradedReason === 'index-missing' && result.records.length === 0) {
      emit({ ...baseEvent, ok: false, reason: degradedReason, degraded: degradedReason, denied: false, fallback: 'memory' });
      return { useExisting: true, memory: '' };
    }

    const memory = renderRetrievalMemory(active);
    emit({
      ...baseEvent,
      ok: true,
      reason: null,
      degraded: degradedReason,
      denied: false,
      fallback: null,
      renderedRecords: active.length,
    });
    // `records` 已经是过滤后的 active 记录：预算只复用这一批，绝不回查记忆库。
    return { useExisting: false, memory, records: active };
  } catch (error) {
    emit({ type: 'memory-retrieval', ok: false, reason: 'adapter-error', error: safeErrorName(error), fallback: 'memory' });
    return { useExisting: true, memory: '' };
  }
}

// ── 参考信息块预算（B19 / M-5）──────────────────────────────────
// 只做「减量」：稳定人格层不在 parts 里，因此永远裁不到角色/不变量；
// 未超预算时三块逐字节不变，最终 prompt 与改造前一致。

/**
 * system prompt 在请求体预算里的份额。
 * 与 `buildBudgetedMessages` 给 system 消息预留的 0.55 保持一致：
 * 规划得比这个更宽，只会把「静默截断角色卡尾部」的问题往后推一层。
 */
export const CONTEXT_BUDGET_SHARE = 0.55;

/** 裁剪下限：低于这个量就整块丢弃，避免把一条记忆/一句对话切成残文 */
export const DEFAULT_RECENT_MIN_CHARS = 240;
export const DEFAULT_MEMORY_MIN_CHARS = 240;

/** 默认系统提示预算：请求体预算里分给 system 的那一份 */
export function defaultContextMaxChars(maxInputChars) {
  const limit = Number(maxInputChars);
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.max(0, Math.floor(limit * CONTEXT_BUDGET_SHARE));
}

/** 文本在 JSON 请求体里实际占的字符数（不含包裹的引号）：转义会放大引号/换行/反斜杠 */
export function escapedChars(text) {
  return JSON.stringify(String(text ?? '')).length - 2;
}

/** 请求包络：只有最小消息骨架（空 system + 空 user）时的请求体长度，含 model/tools 等固定开销 */
export function emptyBodyChars(request) {
  return JSON.stringify({
    ...request,
    messages: [{ role: 'system', content: '' }, { role: 'user', content: '' }],
  }).length;
}

/** 结构化预算失败：只带数字与原因，绝不带 prompt 正文 */
function contextBudgetError(summary) {
  const error = Object.assign(
    new RangeError('上下文预算不足：固定人格与请求包络无法在 maxInputChars 内完整发送，已拒绝调用模型'),
    {
      code: 'context-budget-overflow',
      kind: 'budget',
      detail: {
        systemChars: summary.systemChars,
        systemEscapedChars: summary.systemEscapedChars,
        envelopeChars: summary.envelopeChars,
        maxChars: summary.maxChars,
        maxBodyChars: summary.maxBodyChars,
      },
    },
  );
  return error;
}

// ── 每轮请求体上限（maxInputChars 对**每一次** fetch 生效）────────────
// 工具轮会让请求体变大：工具结果可能几十 KB。这里先按预算把工具结果换成
// 结构化摘要（保留合法 JSON、保留 tool_call/tool 配对），压不下来就明确失败，
// 绝不动 system（稳定人格），也绝不发出一个超过上限的请求。

/** 单个工具结果至少保留的字符数：低于它就不值得再压，直接判定装不下 */
const TOOL_RESULT_MIN_CHARS = 160;

/**
 * 把工具结果压成 ≤ targetChars 的**合法 JSON**。
 * 返回 null 表示压不下来（调用方据此走预算失败）。
 *
 * 语义保持：顶层键与 `ok` 保留，超长字符串只留前缀并标注 `originalChars`，
 * 复杂值换成 `{truncated, kind, originalChars, preview}`；整体再压不下才退回最小摘要。
 */
function shrinkToolContent(result, targetChars) {
  const budget = Math.max(0, Math.floor(targetChars));
  const full = JSON.stringify(result ?? { ok: true });
  if (full.length <= budget) return full;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const slice = Math.max(0, Math.floor(budget / 8));
    const shaped = {};
    for (const [key, value] of Object.entries(result)) {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) continue;
      if (serialized.length <= slice) { shaped[key] = value; continue; }
      if (typeof value === 'string') {
        shaped[key] = value.slice(0, Math.max(0, slice - 40)) + '…[已按预算截断 originalChars=' + value.length + ']';
        continue;
      }
      shaped[key] = {
        truncated: true,
        kind: Array.isArray(value) ? 'array' : typeof value,
        originalChars: serialized.length,
        preview: serialized.slice(0, Math.max(0, slice - 40)),
      };
    }
    shaped.truncated = true;
    shaped.originalChars = full.length;
    const content = JSON.stringify(shaped);
    if (content.length <= budget) return content;
  }
  const fallback = JSON.stringify({
    ok: result && typeof result === 'object' && 'ok' in result ? result.ok : null,
    truncated: true,
    originalChars: full.length,
    preview: full.slice(0, Math.max(0, budget - 96)),
  });
  return fallback.length <= budget ? fallback : null;
}

/**
 * 每轮 fetch 前的硬门槛：必须让 `JSON.stringify(request).length <= maxChars`。
 * 只减工具结果（不碰 system / 当前消息 / 历史消息的顺序与角色）。
 */
function applyRequestBudget(request, maxChars, toolPayloads) {
  const measure = () => JSON.stringify(request).length;
  let bodyChars = measure();
  const truncated = [];
  if (bodyChars <= maxChars) return { ok: true, bodyChars, truncated };
  // 从最大的工具结果开始压；长度相同时保持原顺序（确定性）
  const candidates = toolPayloads
    .filter((entry) => entry.message.content.length > TOOL_RESULT_MIN_CHARS)
    .sort((a, b) => b.message.content.length - a.message.content.length);
  for (const entry of candidates) {
    bodyChars = measure();
    if (bodyChars <= maxChars) break;
    const target = Math.max(TOOL_RESULT_MIN_CHARS, entry.message.content.length - (bodyChars - maxChars) - 64);
    const content = shrinkToolContent(entry.result, target);
    if (!content || content.length >= entry.message.content.length) continue;
    const before = entry.message.content.length;
    entry.message.content = content;
    truncated.push({ tool: entry.name, before, after: content.length });
  }
  bodyChars = measure();
  return { ok: bodyChars <= maxChars, bodyChars, truncated };
}

/** 工具轮预算失败：把「已经执行过的工具事实」和预算失败分开带回，绝不谎称没执行 */
function requestBudgetError({ round, bodyChars, maxChars, toolResults, truncated }) {
  const error = Object.assign(
    new RangeError('上下文预算不足：本轮请求体在压缩工具结果后仍超过 maxInputChars，已在调用模型前拒绝；已执行的工具调用见 error.toolResults'),
    {
      code: 'context-budget-overflow',
      kind: 'budget',
      round,
      detail: {
        round,
        bodyChars,
        maxChars,
        toolResults: toolResults.length,
        truncatedToolResults: truncated.length,
      },
      // 宿主事实：这些工具真的执行过了，只是后续这一轮没能发出去。
      toolResults: toolResults.map((entry) => ({ ...entry })),
    },
  );
  return error;
}

const DEFAULT_MIN_CHARS = Object.freeze({ recent: DEFAULT_RECENT_MIN_CHARS, memory: DEFAULT_MEMORY_MIN_CHARS });
const DEFAULT_MEMORY_OPTION = Object.freeze({ enabled: false });

function nonNegativeInt(value, where) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new TypeError(where + ' 必须是非负有限数字，收到：' + String(value));
  return Math.floor(n);
}

function normalizeMemoryBudgetOption(value, base) {
  const fallback = base || DEFAULT_MEMORY_OPTION;
  if (value === false || value === null) return { ...fallback, enabled: false };
  if (value === undefined) return { ...fallback };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('contextBudget.memory 必须是 false 或 { enabled, maxChars, maxRecords, minConfidence } 对象');
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw new TypeError('contextBudget.memory.enabled 必须是布尔值');
  }
  const out = {
    enabled: value.enabled === undefined ? fallback.enabled === true : value.enabled,
    maxChars: value.maxChars === undefined ? fallback.maxChars : nonNegativeInt(value.maxChars, 'contextBudget.memory.maxChars'),
    maxRecords: value.maxRecords === undefined ? fallback.maxRecords : nonNegativeInt(value.maxRecords, 'contextBudget.memory.maxRecords'),
    minConfidence: value.minConfidence === undefined ? fallback.minConfidence : value.minConfidence,
  };
  if (out.maxChars === undefined) delete out.maxChars;
  if (out.maxRecords === undefined) delete out.maxRecords;
  if (out.minConfidence === undefined) delete out.minConfidence;
  return out;
}

/**
 * 预算设置归一化。
 * - `false` / `null` → 关闭（返回 null，调用方回到改造前路径）
 * - `undefined` → 使用 `base`（没有 base 就是默认值）
 * - 对象 → 覆盖 base / 默认值
 */
function normalizeBudgetOption(value, { maxInputChars, base } = {}) {
  if (value === false || value === null) return null;
  if (value !== undefined && (typeof value !== 'object' || Array.isArray(value))) {
    throw new TypeError('contextBudget 必须是 false 或 { maxChars, dropOrder, minChars, memory } 对象');
  }
  const source = value || {};
  const fallback = base || {};
  let maxChars;
  if (source.maxChars !== undefined) maxChars = nonNegativeInt(source.maxChars, 'contextBudget.maxChars');
  else if (fallback.maxChars !== undefined) maxChars = fallback.maxChars;
  else maxChars = defaultContextMaxChars(maxInputChars);
  const dropOrder = source.dropOrder !== undefined ? source.dropOrder : fallback.dropOrder;
  if (dropOrder !== undefined && !Array.isArray(dropOrder)) {
    throw new TypeError('contextBudget.dropOrder 必须是块名数组');
  }
  const layerQuotas = source.layerQuotas ?? fallback.layerQuotas ?? false;
  if (typeof layerQuotas !== 'boolean') throw new TypeError('contextBudget.layerQuotas 必须是布尔值');
  return {
    maxChars,
    dropOrder,
    layerQuotas,
    minChars: { ...DEFAULT_MIN_CHARS, ...(fallback.minChars || {}), ...(source.minChars || {}) },
    memory: normalizeMemoryBudgetOption(source.memory, fallback.memory),
  };
}

/** 单轮覆盖：`input.contextBudget === false/null` 只影响这一轮，不改构造设置 */
function resolveReplyBudget(base, override, maxInputChars) {
  if (override === false || override === null) return null;
  if (override === undefined) return base || null;
  if (typeof override !== 'object' || Array.isArray(override)) {
    throw new TypeError('contextBudget 必须是 false 或 { maxChars, dropOrder, minChars, memory } 对象');
  }
  return normalizeBudgetOption(override, { maxInputChars, base: base || {} });
}

/**
 * 把已过筛的检索记录转成预算模块认得的形状。
 * `kind` 加序号后缀是刻意的：budgetMemoryBlock 按 kind 分组渲染，
 * 唯一 kind 让它保持适配器给的原始顺序，渲染结果与 `renderRetrievalMemory` 逐字节一致。
 */
function toBudgetRecord(record, index) {
  const kind = typeof record?.kind === 'string' && record.kind.trim() ? record.kind.trim() : 'memory';
  const text = normalizeRetrievedText(record?.text);
  const label = RETRIEVAL_KIND_LABELS[kind] || '记忆';
  let line = label + '：' + text;
  if (kind === 'turn') {
    const reply = normalizeRetrievedText(record?.reply);
    if (reply) line += '\n  你：' + reply;
  }
  const confidence = Number.isFinite(Number(record?.confidence)) ? Number(record.confidence) : undefined;
  return {
    id: record?.id === undefined || record?.id === null || record?.id === '' ? 'row:' + index : String(record.id),
    kind: kind + '#' + index,
    layer: record?.layer,
    observedAt: record?.observedAt,
    text: line,
    ...(confidence === undefined ? {} : { confidence }),
  };
}

function kindOrderOf(records) {
  const order = [];
  const seen = new Set();
  for (const record of records) {
    if (seen.has(record.kind)) continue;
    seen.add(record.kind);
    order.push(record.kind);
  }
  return order;
}

/**
 * 记忆块的记录级预算参数。`kind` 带序号（见 `toBudgetRecord`），
 * 因此 kindOrder 就是适配器给的原始顺序，渲染结果与 `renderRetrievalMemory` 一致。
 */
function memoryBudgetOptions(prepared, settings) {
  return {
    maxRecords: settings && settings.maxRecords !== undefined ? settings.maxRecords : DEFAULT_MEMORY_BUDGET_RECORDS,
    ...(settings && settings.minConfidence !== undefined ? { minConfidence: settings.minConfidence } : {}),
    kindOrder: kindOrderOf(prepared),
    preferRecentExperiences: true,
    render: (record) => record.text,
  };
}

/**
 * 记忆块：默认用调用方/适配器给的原文；
 * 显式 `memory.enabled` 或超过 Role 槽位时，用记录预算保留已过滤的整条记忆。
 */
function resolveMemoryBlock(memoryContext, budget) {
  const source = typeof memoryContext?.memLine === 'string' ? memoryContext.memLine : '';
  const records = Array.isArray(memoryContext?.records) ? memoryContext.records : null;
  const prepared = records && records.length ? records.map(toBudgetRecord) : null;
  const settings = budget ? budget.memory : null;
  const slotOverflow = budget && source.length > MEMORY_SLOT_MAX_CHARS;
  if (!prepared || (!slotOverflow && settings?.enabled !== true)) {
    return { text: source, plan: null, prepared, settings };
  }
  const plan = budgetMemoryBlock(prepared, {
    ...memoryBudgetOptions(prepared, settings),
    maxChars: Math.min(MEMORY_SLOT_MAX_CHARS, settings?.enabled ? settings.maxChars ?? DEFAULT_MEMORY_BUDGET_CHARS : MEMORY_SLOT_MAX_CHARS),
  });
  return { text: plan.text, plan, prepared, settings };
}

/**
 * 超预算时的减量函数（按 `recent → memory → situation` 顺序被调用）。
 * - recent：Memory 给了整轮后缀渲染能力时按**整轮**丢弃最旧（不切半轮、不按换行切），
 *   否则沿用首尾保留裁剪；长度始终精确受控。
 * - memory：有已过滤记录时按整条记录重排预算（不切半条），否则退回首尾裁剪。
 *
 * `state.memory` 记录**最后一次**记忆块裁剪的结果，供调用方在事件里如实报告
 * 「哪几条记录被省略」（只有 ID/数量）；只有与最终采用的文本一致时才会被使用。
 */
function buildBudgetTrims(memoryBlock, budget, recentRender) {
  const prepared = memoryBlock.prepared;
  const settings = budget ? budget.memory : null;
  const state = { memory: null };
  const recentTrim = recentRender && typeof recentRender.renderTurns === 'function'
    ? recentSuffixTrim(recentRender.renderTurns, recentRender.turns).trim
    : clipPreservingEnds;
  const memoryTrim = prepared && prepared.length
    ? (text, maxChars) => {
      const result = budgetMemoryBlock(prepared, {
        ...memoryBudgetOptions(prepared, settings),
        maxChars,
      });
      state.memory = result;
      return result.text;
    }
    : clipPreservingEnds;
  return { map: { recent: recentTrim, memory: memoryTrim }, state };
}

/** 事件/返回值摘要：只有数字、块名、原因与记录 ID，不含任何正文 */
function summarizeContextBudget(plan, memoryPlan) {
  const dropped = plan.dropped.map((entry) => ({
    part: entry.part,
    // 被切到 0 长度其实就是整块丢弃，别让日志读者以为还留了半句
    reason: entry.reason === 'trimmed' && entry.after === 0 ? 'over-budget' : entry.reason,
    before: entry.before,
    after: entry.after,
  }));
  const diagnostics = plan.diagnostics.map((entry) => ({
    code: entry.code,
    ...(entry.part === undefined ? {} : { part: entry.part }),
    ...(entry.detail === undefined ? {} : { detail: entry.detail }),
  }));
  const summary = {
    version: plan.version,
    withinBudget: plan.withinBudget === true,
    // 稳定人格层本身就超预算：只减参考块不会收敛，必须如实报告，不能伪称 withinBudget。
    residual: diagnostics.some((entry) => entry.code === 'over-budget-residual'),
    charsUsed: plan.charsUsed,
    maxChars: plan.maxChars,
    dropped,
    diagnostics,
  };
  if (memoryPlan) {
    const reasons = { budget: 0, confidence: 0, kind: 0 };
    for (const entry of memoryPlan.omitted) {
      reasons[entry.reason] = (reasons[entry.reason] || 0) + 1;
    }
    summary.memory = {
      included: memoryPlan.included.length,
      omitted: memoryPlan.omitted.length,
      reasons,
      omittedIds: memoryPlan.omitted.map((entry) => String(entry.id)).slice(0, 20),
    };
  }
  return summary;
}

const ELLIPSIS = '…（中间内容已省略）…';

/**
 * Role.build 给 `recent` 槽位的字符上限（`role.js` 的 `clip(ctx.recent, 9000)`）。
 * 整轮后缀裁剪先收敛到这个上限，避免 Role 再按字符静默截断一次——
 * 那会把最后一个整轮切成半截，正是本改动要消除的行为。
 */
export const ROLE_RECENT_SLOT_MAX_CHARS = 9000;

/**
 * recent 块的整轮后缀裁剪：给定字符上限，返回**能容纳的最长整轮后缀**。
 * `renderTurns(count)` 只渲染最新 `count` 个整轮，长度随轮数单调不减，
 * 因此二分轮数即可；上限同时受 `ROLE_RECENT_SLOT_MAX_CHARS` 约束。
 *
 * 返回 `{ trim(text, maxChars), keptTurns() }`：`keptTurns()` 是最后一次裁剪保留的轮数，
 * 供调用方在事件里报告「丢了几轮」而不暴露正文。
 */
function recentSuffixTrim(renderTurns, turns) {
  const total = Math.max(0, Math.floor(Number(turns) || 0));
  let kept = 0;
  const trim = (text, maxChars) => {
    const source = String(text || '');
    const max = Math.max(0, Math.min(Math.floor(Number(maxChars) || 0), ROLE_RECENT_SLOT_MAX_CHARS));
    if (source.length <= max) {
      kept = source.length === 0 ? 0 : total;
      return source;
    }
    let lo = 0;
    let hi = total;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (String(renderTurns(mid) ?? '').length <= max) lo = mid;
      else hi = mid - 1;
    }
    kept = lo;
    return lo > 0 ? String(renderTurns(lo) ?? '') : '';
  };
  return { trim, keptTurns: () => kept };
}

export function clipPreservingEnds(value, limit) {
  const source = String(value || '');
  const max = Math.max(0, Math.floor(Number(limit) || 0));
  if (source.length <= max) return source;
  if (max <= ELLIPSIS.length) return source.slice(0, max);
  const room = max - ELLIPSIS.length;
  const head = Math.ceil(room / 2);
  const tail = Math.floor(room / 2);
  return source.slice(0, head) + ELLIPSIS + (tail > 0 ? source.slice(-tail) : '');
}

/**
 * 组装请求消息。
 *
 * 两种模式：
 *   - `keepSystemComplete: true`（预算开启）：system 整块发送，**绝不**在这里裁剪；
 *     装不进请求体就抛 `context-budget-overflow`，由调用方在发请求前明确失败。
 *   - 默认 / 关闭预算：保留改造前行为（system 只占 55%，超出按前缀截断）。
 *
 * 返回实际发送的度量（`bodyChars` 等），供 memory-budget 事件如实报告。
 */
function buildBudgetedMessages(system, history, currentText, request, maxChars, { keepSystemComplete = false } = {}) {
  const messages = [{ role: 'system', content: '' }, { role: 'user', content: '' }];
  const bodyLength = () => JSON.stringify({ ...request, messages }).length;
  const addPrefix = (message, value, limit = value.length) => {
    const source = String(value || '');
    let low = 0;
    let high = Math.min(source.length, Math.max(0, limit));
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      message.content = source.slice(0, mid);
      if (bodyLength() <= maxChars) low = mid;
      else high = mid - 1;
    }
    message.content = source.slice(0, low);
  };
  const addCurrent = (message, value, limit = value.length) => {
    const source = String(value || '');
    let low = 0;
    let high = Math.min(source.length, Math.max(0, limit));
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      message.content = clipPreservingEnds(source, mid);
      if (bodyLength() <= maxChars) low = mid;
      else high = mid - 1;
    }
    message.content = clipPreservingEnds(source, low);
  };

  if (keepSystemComplete) {
    // 稳定人格整块发送：任何情况下都不在这里裁剪。
    // 装不下就抛结构化错误，由调用方在**发起请求之前**明确失败。
    messages[0].content = system;
    if (bodyLength() > maxChars) {
      throw Object.assign(
        new RangeError('上下文预算不足：固定人格与请求包络无法在 maxInputChars 内完整发送'),
        { code: 'context-budget-overflow', kind: 'budget', bodyChars: bodyLength(), maxChars },
      );
    }
  } else {
    if (bodyLength() > maxChars) throw new RangeError('maxInputChars 小于请求体最小结构长度');
    // 兼容回退路径：与改造前一致，system 只占请求体的 55%。
    addPrefix(messages[0], system, Math.floor(maxChars * 0.55));
  }
  addCurrent(messages[1], currentText);
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    const message = { role: h.isSelf ? 'assistant' : 'user', content: '' };
    messages.splice(1, 0, message);
    addPrefix(message, String(h.text || ''));
    if (!message.content) messages.splice(messages.indexOf(message), 1);
  }
  return {
    messages,
    bodyChars: bodyLength(),
    systemChars: messages[0].content.length,
    systemEscapedChars: escapedChars(messages[0].content),
    currentChars: messages.at(-1).content.length,
    historyMessages: messages.length - 2,
  };
}
