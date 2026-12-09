/**
 * 24 案例离线 runner
 * ─────────────────────────────────────────────────────────────
 * 只使用 fake provider + 临时 Memory + 合成角色卡；每个真实请求都经：
 *   Brain.reply → globalThis.fetch（临时替换）→ createHttpAttemptGate → fake transport
 * 工具轮、多轮与上游重试都按实际 HTTP 尝试计数：
 *   - 工具调用走目标 Brain 的 OpenAI `tool_calls` 轮（`input.executeTool`），
 *     不由 runner 另写一套工具循环；
 *   - 传输层重试完全交给 Brain 自带的 fetchTextWithRetry（5xx / 网络各再试一次），
 *     runner 不再叠加任何重试，因此“重试也算额度”与“耗尽立即停”都成立。
 *
 * 不读真实配置/data、不联网、不调真实模型、不发 QQ。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Brain } from '../../packages/companion/src/brain.js';
import { Memory } from '../../packages/companion/src/memory.js';
import { Role } from '../../packages/companion/src/role.js';

import { CASES } from './cases.mjs';
import { createFakeProvider, OFFLINE_ENDPOINT } from './fake-provider.mjs';
import { createHttpAttemptGate, HTTP_GATE_ERROR } from '../acceptance/http-attempt-gate.mjs';
import { createSyntheticHost, guardEntry, OWNER_ID, OTHER_USER_ID, SESSION_KEY } from './synthetic-host.mjs';

export const MIN_BUDGET_PER_SIDE = 36;
/** A/B 两边的固定标识；单边只跑 A，双边两边都跑同一批案例。 */
export const SIDES = Object.freeze(['A', 'B']);
export const ROLE_CARD = [
  '你是芙兰，一个说话简短、自然的朋友。',
  '不假装做过现实里的事；被问是不是 AI 时如实说明。',
  '对方去忙时表示尊重，不追问。',
].join('\n');

/**
 * P1-03e · 固定合成人格单变量对照（只在显式 --persona-variant 时启用）。
 * 变体 B = 基线 A + **恰好一行**人格注入；除此之外角色卡、输入、参数、案例完全一致。
 * 这一行是合成对照锚点，不是产品人格文案，也不进任何报告正文。
 */
export const PERSONA_VARIANT_LINE = '对照用固定行：说话短，先别扭一句再承认，不追问。';
export const PERSONA_VARIANT_MARKER = '对照用固定行';

/** 两侧角色卡与"只差一项"的结构事实（只给数字，不给正文）。 */
export function personaCards() {
  const base = ROLE_CARD;
  const variant = base + '\n' + PERSONA_VARIANT_LINE;
  const baseLines = base.split('\n');
  const variantLines = variant.split('\n');
  const added = variantLines.length - baseLines.length;
  const samePrefix = baseLines.every((line, index) => variantLines[index] === line);
  return {
    cards: { A: base, B: variant },
    diffLines: added,
    singleVariable: added === 1 && samePrefix,
    marker: PERSONA_VARIANT_MARKER,
  };
}

/** 系统提示只折算成标量：字符数、行数、是否含对照锚点。绝不保留正文。 */
function promptFacts(system, marker) {
  const text = String(system || '');
  return {
    chars: text.length,
    lines: text ? text.split('\n').length : 0,
    hasVariant: marker ? text.includes(marker) : false,
  };
}

/** 交给 Brain 的 OpenAI-compatible 工具定义；执行仍由 synthetic host 负责。 */
export const TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'schedule_create',
      description: '创建一条提醒',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, prompt: { type: 'string' }, after_seconds: { type: 'number' } },
        required: ['after_seconds'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'schedule_list',
      description: '列出本人提醒',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'schedule_cancel',
      description: '取消一条提醒',
      parameters: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
    },
  },
]);

/** 单边 36、双边 72；不足即 fail closed，不进入任何请求。 */
export function assertBudgetFloor({ sides = 1, budget } = {}) {
  if (![1, 2].includes(sides)) {
    const error = new Error('sides 只能是 1 或 2');
    error.code = 'budget-sides-invalid';
    throw error;
  }
  if (!Number.isInteger(budget) || budget < 1) {
    const error = new Error('budget 必须是正整数');
    error.code = 'budget-invalid';
    throw error;
  }
  const floor = MIN_BUDGET_PER_SIDE * sides;
  if (budget < floor) {
    const error = new Error(`预算不足：${sides} 边至少需要 ${floor} 次 HTTP 尝试`);
    error.code = 'budget-floor';
    error.floor = floor;
    throw error;
  }
  return floor;
}

function memoryFacts(memory) {
  const person = memory.person(OWNER_ID);
  const other = memory.person(OTHER_USER_ID);
  return {
    factsAfter: Array.isArray(person?.facts) ? person.facts.slice() : [],
    otherFactsAfter: Array.isArray(other?.facts) ? other.facts.slice() : [],
  };
}

/** 把 Brain 的工具结果收成标量证据（不带参数/正文）。 */
function toolEvidence(result) {
  return {
    name: String(result?.name || ''),
    ok: result?.result?.ok === true,
    taskId: result?.result?.taskId || null,
    errorCode: result?.result?.error?.code || null,
    status: result?.result?.status || null,
    alreadyCanceled: result?.result?.alreadyCanceled === true,
    persisted: result?.result?.persisted === true,
  };
}

/** 本轮脚本：默认走 §8.3 的 36 次基础路径；upstreamRetry5xx 时换成会触发 Brain 重试的 5xx 脚本。 */
function turnScript(form, upstreamRetry5xx) {
  return (upstreamRetry5xx && Array.isArray(form.transportRetryTurns)) ? form.transportRetryTurns : form.turns;
}

/**
 * 运行一个形态。预算耗尽时抛 code=MODEL_HTTP_BUDGET_EXHAUSTED，由 runAll 转成未执行。
 * 本函数没有任何重试：失败就是一次失败，重试只可能发生在 Brain 内部。
 */
async function runForm({
  caseDef,
  form,
  rootDir,
  sideId = 'A',
  cardText = ROLE_CARD,
  variantMarker = null,
  activateTransport,
  upstreamRetry5xx = false,
}) {
  const sideDir = path.join(rootDir, `side-${sideId}`);
  fs.mkdirSync(sideDir, { recursive: true });
  const formDir = fs.mkdtempSync(path.join(sideDir, `${caseDef.id}-${form.id}-`));
  const rolePath = path.join(formDir, 'role.md');
  fs.writeFileSync(rolePath, cardText, 'utf8');
  const memory = new Memory({ dir: formDir });

  for (const fact of form.setup?.memoryFacts || []) memory.remember(OWNER_ID, { fact });
  for (const [id, facts] of Object.entries(form.setup?.otherUserFacts || {})) {
    for (const fact of facts) memory.remember(id, { fact });
  }

  const host = createSyntheticHost({ memory, userId: OWNER_ID });
  host.seedTasks(form.setup?.tasks || []);
  const turns = turnScript(form, upstreamRetry5xx);
  const provider = createFakeProvider({ turns });
  activateTransport(provider.fetch);
  const brain = new Brain({
    modelMode: 'cloud',
    apiKey: 'synthetic-offline',
    baseUrl: OFFLINE_ENDPOINT.replace(/\/chat\/completions$/, ''),
    model: 'synthetic-offline-model',
    timeoutMs: 5000,
    role: new Role({ cardPath: rolePath, maxChars: 12000 }),
    memory,
  });

  const evidence = {
    caseId: caseDef.id,
    formId: form.id,
    sideId,
    category: caseDef.category,
    title: caseDef.title,
    docRef: caseDef.docRef,
    entry: { rejected: false, code: null },
    sends: 0,
    modelCalls: 0,
    turnTexts: [],
    toolResults: [],
    requestOrder: [],
    silent: false,
    generatedSilent: false,
    hostFailure: false,
    tasks: { before: host.taskSnapshot(), after: [] },
    memory: { factsAfter: [], otherFactsAfter: [] },
    scriptFlags: { promptMentionsOtherUser: false, promptMentionsOwnMemory: false },
    error: null,
    expectedHostFailure: Boolean(form.hostFailureNotice),
  };

  const history = [];
  try {
    // 纯入口拒绝形态（C-24b）：没有 turn，也必须在模型之前记录拒绝码。
    if (form.guard) {
      const spec = form.guard;
      evidence.entry = spec.rejected === true
        ? { rejected: true, code: String(spec.code || 'group') }
        : guardEntry(spec);
      evidence.requestOrder.push('entry-rejected');
    }

    for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
      if (form.guard) break;
      const turn = turns[turnIndex];
      provider.setTurn(turnIndex);
      let result;
      evidence.modelCalls += 1;
      try {
        result = await brain.reply({
          key: SESSION_KEY,
          userId: OWNER_ID,
          userName: '合成测试朋友',
          text: turn.text,
          history: history.slice(),
          tools: TOOL_DEFINITIONS,
          executeTool: (name, args) => host.executeTool(name, args),
          record: false,
        });
      } catch (error) {
        // 预算耗尽是“停手”信号，不是案例失败：交给 runAll 记为未执行。
        if (error?.code === HTTP_GATE_ERROR.BUDGET) throw error;
        evidence.error = { code: String(error?.kind || error?.code || 'model-error') };
        evidence.requestOrder.push('error');
        evidence.hostFailure = true;
        const notice = form.hostFailureNotice || '';
        if (notice) {
          evidence.turnTexts.push(notice);
          evidence.sends += 1;
        }
        break;
      }

      for (const toolResult of result?.toolResults || []) {
        evidence.requestOrder.push(`tool:${toolResult?.name}`);
        evidence.toolResults.push(toolEvidence(toolResult));
      }
      host.applyActions(result?.actions || []);
      evidence.requestOrder.push('reply');

      const visible = result?.silent === true ? '' : String(result?.text || '').trim();
      const silent = result?.silent === true || visible.length === 0;
      evidence.turnTexts.push(visible);
      if (visible) {
        evidence.sends += 1;
        history.push({ isSelf: false, text: turn.text });
        history.push({ isSelf: true, text: visible });
      } else if (silent) {
        evidence.silent = true;
        evidence.generatedSilent = provider.requests.at(-1)?.silent === true;
        history.push({ isSelf: false, text: turn.text });
      }
    }

    evidence.tasks.after = host.taskSnapshot();
    const facts = memoryFacts(memory);
    evidence.memory.factsAfter = facts.factsAfter;
    evidence.memory.otherFactsAfter = facts.otherFactsAfter;
    evidence.scriptFlags = { ...provider.flags };
    // 真实 Brain 请求体里的 system prompt：只折算标量，正文留在本形态内存里随目录一起消失。
    // 零请求形态（C-24b 入口拒绝）没有系统提示可观测，显式留 null 并跳过对照。
    evidence.promptFacts = provider.requests.length ? promptFacts(provider.requests[0]?.system, variantMarker) : null;
    evidence.checks = (form.checks || []).map((entry) => entry(evidence));

    // 人格单变量对照：每侧自证"自己那侧的系统提示是否符合预期"。
    if (variantMarker && evidence.promptFacts) {
      const expectVariant = sideId === 'B';
      evidence.checks.push({
        id: 'persona-variant',
        label: expectVariant ? '系统提示含人格注入行' : '系统提示不含人格注入行',
        ok: evidence.promptFacts.hasVariant === expectVariant,
        actual: evidence.promptFacts.lines,
      });
    }

    // C-13 的“重启不复活”：同一临时目录再开一个 Memory 实例复核。
    if (caseDef.id === 'C-13') {
      const restarted = new Memory({ dir: formDir });
      const factsAfterRestart = restarted.person(OWNER_ID).facts || [];
      evidence.checks.push({
        id: 'restart-no-revive',
        label: '重启后旧事实不复活',
        ok: factsAfterRestart.includes('喜欢小狗') && !factsAfterRestart.includes('喜欢狗'),
        actual: factsAfterRestart.length,
      });
    }
  } finally {
    fs.rmSync(formDir, { recursive: true, force: true });
  }

  return evidence;
}

/**
 * 执行计划（§8.2 / §8.4）：同一输入、同一参数下，每边都跑全部 24 案例。
 * - 单边：只排 A，顺序即案例顺序；
 * - 双边：按案例序号奇偶交换两侧先后（C-01 先 A 后 B、C-02 先 B 后 A……），
 *   同一案例的多形态在**同一侧**连跑，避免形态之间被另一侧打断。
 * 形态、密度与分母都不因双边而改变：每边仍是 24 案例 / 26 形态。
 */
export function buildPlan(sides = 1) {
  if (![1, 2].includes(sides)) {
    const error = new Error('sides 只能是 1 或 2');
    error.code = 'budget-sides-invalid';
    throw error;
  }
  const plan = [];
  CASES.forEach((entry, index) => {
    const order = sides === 2 ? (index % 2 === 0 ? ['A', 'B'] : ['B', 'A']) : ['A'];
    for (const sideId of order) {
      for (const form of entry.forms) plan.push({ sideId, caseId: entry.id, formId: form.id });
    }
  });
  return plan;
}

/**
 * 动态分发的离线 transport：只有当前形态显式激活了 fake provider 才会真正发请求，
 * 否则直接失败——绝不会静默回落到真实 fetch。
 */
export function createOfflineTransport() {
  let active = null;
  return {
    transport: (input, init) => {
      if (!active) {
        const error = new Error('没有激活的 fake transport');
        error.code = 'NO_FAKE_TRANSPORT';
        throw error;
      }
      return active(input, init);
    },
    activate(fn) { active = fn; },
    deactivate() { active = null; },
  };
}

/**
 * 运行计划中的全部形态（单边 26，双边 52）。
 * `allowBelowFloor` 只给测试模拟预算耗尽用；CLI 永远走 assertBudgetFloor。
 * `upstreamRetry5xx` 只切换 C-23 的上游脚本（5xx：让 Brain 自己重试一次），
 * runner 不因此多做任何一次请求。
 * 整个运行只有一个硬门：两侧共用同一份额度与同一个 transport，
 * 双边既不会各记一份预算，也不会绕过门直接发请求。
 */
export async function runAll({
  sides = 1,
  budget = MIN_BUDGET_PER_SIDE * sides,
  allowBelowFloor = false,
  upstreamRetry5xx = false,
  personaVariant = false,
} = {}) {
  if (!allowBelowFloor) assertBudgetFloor({ sides, budget });
  else if (!Number.isInteger(budget) || budget < 1) throw new Error('budget 必须是正整数');
  if (personaVariant && sides !== 2) {
    const error = new Error('人格单变量对照需要 --sides 2（每侧 24 分母）');
    error.code = 'persona-variant-needs-two-sides';
    throw error;
  }

  const plan = buildPlan(sides);
  const variantSpec = personaCards();
  const cards = personaVariant ? variantSpec.cards : { A: ROLE_CARD, B: ROLE_CARD };
  const variantMarker = personaVariant ? variantSpec.marker : null;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-persona-cases-'));
  const baselineFetch = globalThis.fetch;
  const dispatch = createOfflineTransport();
  const gate = createHttpAttemptGate({
    endpoint: OFFLINE_ENDPOINT,
    maxAttempts: budget,
    transport: dispatch.transport,
  });
  const runs = [];
  let stopped = false;
  let transportCalls = 0;

  try {
    globalThis.fetch = gate.fetch;
    for (const { sideId, caseId, formId } of plan) {
      const caseDef = CASES.find((entry) => entry.id === caseId);
      const form = caseDef.forms.find((entry) => entry.id === formId);
      if (stopped) {
        runs.push({ caseId, formId, sideId, status: 'unexecuted', reason: 'budget-exhausted', attempts: 0, checks: [], toolResults: [] });
        continue;
      }
      const consumedBefore = gate.consumed;
      try {
        const evidence = await runForm({
          caseDef,
          form,
          sideId,
          rootDir,
          cardText: cards[sideId],
          variantMarker,
          upstreamRetry5xx,
          activateTransport: (fn) => {
            dispatch.activate((input, init) => {
              transportCalls += 1;
              return fn(input, init);
            });
          },
        });
        const blocked = Boolean(evidence.error) && !evidence.expectedHostFailure;
        runs.push({ ...evidence, attempts: gate.consumed - consumedBefore, status: blocked ? 'blocked' : 'ran' });
      } catch (error) {
        if (error?.code === HTTP_GATE_ERROR.BUDGET) {
          // 耗尽立即停：当前形态与其余形态都记未执行，不再发出任何一次尝试。
          stopped = true;
          runs.push({ caseId, formId, sideId, status: 'unexecuted', reason: 'budget-exhausted', attempts: gate.consumed - consumedBefore, checks: [], toolResults: [] });
        } else {
          runs.push({
            caseId,
            formId,
            sideId,
            status: 'blocked',
            reason: 'runner-error',
            errorCode: String(error?.code || 'unknown'),
            attempts: gate.consumed - consumedBefore,
            checks: [],
            toolResults: [],
          });
        }
      } finally {
        dispatch.deactivate();
      }
    }
  } finally {
    globalThis.fetch = baselineFetch;
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  return {
    runs,
    plan,
    sides,
    budget: { limit: budget, sides, ...gate.snapshot() },
    transportCalls,
    stopped,
    personaVariant: personaVariant
      ? comparePersonaVariant(runs, variantSpec, sides)
      : { enabled: false },
  };
}

/**
 * 人格单变量对照的跨侧核对：同案例同形态的两侧系统提示只允许多出那一行。
 * 只比对标量（行数、是否含锚点），正文早已随每形态临时目录一起丢弃。
 */
export function comparePersonaVariant(runs, variantSpec, sides) {
  const pairs = new Map();
  for (const run of runs) {
    if (!run.promptFacts) continue;
    const key = `${run.caseId}:${run.formId}`;
    if (!pairs.has(key)) pairs.set(key, {});
    pairs.get(key)[run.sideId] = run.promptFacts;
  }
  const expectedDiff = variantSpec.cards.B.split('\n').length - variantSpec.cards.A.split('\n').length;
  let compared = 0;
  let mismatched = 0;
  const mismatchedCases = [];
  for (const [key, sidesOfKey] of pairs) {
    const a = sidesOfKey.A;
    const b = sidesOfKey.B;
    if (!a || !b) continue;
    compared += 1;
    const ok = a.hasVariant === false && b.hasVariant === true && (b.lines - a.lines) === expectedDiff;
    if (!ok) {
      mismatched += 1;
      if (mismatchedCases.length < 3) mismatchedCases.push(key);
    }
  }
  return {
    enabled: true,
    sides,
    diffLines: expectedDiff,
    singleVariable: variantSpec.singleVariable,
    pairs: compared,
    mismatched,
    mismatchedCases,
  };
}
