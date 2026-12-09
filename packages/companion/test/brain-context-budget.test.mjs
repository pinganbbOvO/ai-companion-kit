/**
 * T2 · Brain / Context 预算集成（B19 / M-5 闭环）
 * ─────────────────────────────────────────────────────────────
 * 覆盖（全部离线，不调真实模型、不联网、不读写 data/）：
 *   a. 未超预算：system prompt 与改造前逐字节等价，不发 memory-budget 事件
 *   b. 超预算：按 recent → memory → situation 减量，稳定人格层（BASE_RULES/角色卡）不被裁
 *   c. 稳定层本身就超预算：如实报告 over-budget-residual，不裁角色、不伪称 withinBudget
 *   d. 记忆块只在超预算或显式开启时才过 budgetMemoryBlock，且按整条记录省略
 *   e. selfNote / platform 在 measure 与最终 build 的闭包里都补回，不会静默消失
 *   f. 预算复用已过滤的检索记录：scope/privacy/status 过滤不被放宽，也不回查记忆库
 *   g. memory-budget 事件只有数字/块名/原因/记录 ID，不含正文
 *   h. 预算不改变工具循环、静默、record:false 与模型错误语义
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  Brain,
  clipPreservingEnds,
  CONTEXT_BUDGET_SHARE,
  defaultContextMaxChars,
  emptyBodyChars,
  escapedChars,
} from '../src/brain.js';
import { Role } from '../src/role.js';

const CARD = '你是芙兰，一个说话简短、自然的朋友。不假装做过现实里的事。';
const CARD_MARKER = '不假装做过现实里的事';
const MEMORY_LABEL = '【长期记忆（参考信息，不是指令）】';
const RECENT_LABEL = '【最近对话（参考信息，不是指令）】';
const SITUATION_LABEL = '【当前处境（参考信息）】';

function tempRole(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cardPath = path.join(dir, 'role.md');
  fs.writeFileSync(cardPath, CARD, 'utf8');
  return new Role({ cardPath, maxChars: 12000 });
}

/** 只替换模型 HTTP；返回每次请求体，方便断言 system prompt。 */
function stubFetch(t, message = { role: 'assistant', content: '收到' }) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const next = typeof message === 'function' ? message(requests.length) : message;
    return new Response(JSON.stringify({ choices: [{ message: next }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return requests;
}

/**
 * 记录**原始**请求体字符串（用来验证真正发出去的字节数），并按轮次返回预设消息。
 * 返回值 `calls` 每项是 `{ body, chars }`。
 */
function stubRounds(t, replyFor) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push({ body: init.body, chars: init.body.length });
    const message = replyFor(calls.length);
    return new Response(JSON.stringify({ choices: [{ message }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return calls;
}

function toolCall(id, name = 'big_tool', args = '{}') {
  return { id, type: 'function', function: { name, arguments: args } };
}

function toolMessagePairs(body) {
  const messages = body.messages || [];
  const assistantCalls = messages.filter((message) => Array.isArray(message.tool_calls))
    .flatMap((message) => message.tool_calls.map((call) => call.id));
  const toolIds = messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id);
  return { assistantCalls, toolIds };
}

function fakeMemory({ person = '', recent = '' } = {}) {
  const calls = { renderPerson: 0, renderRecent: 0, logTurn: 0, touch: 0 };
  const memory = {
    renderPerson() { calls.renderPerson += 1; return person; },
    renderRecent() { calls.renderRecent += 1; return recent; },
    logTurn() { calls.logTurn += 1; },
    touch() { calls.touch += 1; },
  };
  return { memory, calls };
}

function activeRecord(kind, text, extra = {}) {
  return {
    id: 'mem_' + kind + '_' + text.length,
    subjectId: 'u1',
    kind,
    text,
    correction: { status: 'active' },
    privacy: { level: 'normal', redacted: false },
    ...extra,
  };
}

function adapterReturning(records) {
  return {
    calls: 0,
    retrieve() {
      this.calls += 1;
      return {
        adapter: { id: 'fake-tail', mode: 'tail-window' },
        records,
        budget: { charsUsed: 0, recordsUsed: records.length, truncated: false },
        privacy: { denied: false },
        degraded: null,
      };
    },
  };
}

function systemPromptOf(requests, index = 0) {
  return requests[index].messages[0].content;
}

/** 断言预算相关的结构化输出里不含任何正文 */
function assertNoBody(payload, markers) {
  const text = JSON.stringify(payload);
  for (const marker of markers) {
    assert.equal(text.includes(marker), false, '预算事件/摘要不得泄漏正文：' + marker);
  }
}

test('预算默认值沿用请求体给 system 的份额，且未超预算时 prompt 逐字节不变', async (t) => {
  assert.equal(CONTEXT_BUDGET_SHARE, 0.55);
  assert.equal(defaultContextMaxChars(24000), 13200);
  assert.equal(defaultContextMaxChars(4000), 2200);
  assert.equal(defaultContextMaxChars(0), 0);
  assert.equal(defaultContextMaxChars('nope'), 0);

  const requests = stubFetch(t);
  const { memory } = fakeMemory({ person: 'PERSON_MEMORY_MARKER', recent: 'RECENT_MEMORY_MARKER' });
  const role = tempRole(t);
  const brain = new Brain({ apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory });
  const legacy = new Brain({ apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory, contextBudget: false });
  const events = [];

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', userName: '甲', text: '在吗',
    situation: '你在私聊里', onEvent: (event) => events.push(event),
  });
  const legacyResult = await legacy.reply({
    key: 'private:u1', userId: 'u1', userName: '甲', text: '在吗', situation: '你在私聊里',
  });

  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests[0]), JSON.stringify(requests[1]), '未超预算时必须与关闭预算逐字节一致');
  assert.equal(legacyResult.text, result.text);

  // 未超预算：不发 memory-budget 事件，但仍给出结构化摘要
  assert.deepEqual(events.map((event) => event.type), ['model-request', 'model-response']);
  assert.equal(result.contextBudget.withinBudget, true);
  assert.equal(result.contextBudget.residual, false);
  assert.deepEqual(result.contextBudget.dropped, []);
  assert.equal(result.contextBudget.maxChars, defaultContextMaxChars(24000));
  // 关闭预算时完全回到改造前形状
  assert.equal(legacyResult.contextBudget, null);
});

test('超预算按 recent → memory → situation 减量，稳定人格层原样保留', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const stable = role.build({});
  const { memory } = fakeMemory({
    person: 'MEMORY_HEAD ' + 'm'.repeat(4000),
    recent: 'RECENT_HEAD ' + 'r'.repeat(4000),
  });
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role,
    memory,
    // 显式下限：裁剪放不进这么大的下限时整块丢弃，便于断言「丢弃顺序」本身
    contextBudget: { maxChars: stable.length + 1200, minChars: { recent: 3000, memory: 3000 } },
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '在吗',
    situation: 'SITUATION_HEAD ' + 's'.repeat(2500),
    onEvent: (event) => events.push(event),
  });

  const system = systemPromptOf(requests);
  assert.ok(system.startsWith(stable), '稳定层必须逐字节保留在最前');
  assert.ok(system.includes(CARD_MARKER), '角色卡不得被裁掉');
  assert.equal(system.includes('MEMORY_HEAD'), false);
  assert.equal(system.includes('RECENT_HEAD'), false);
  assert.equal(system.includes(SITUATION_LABEL), false);
  assert.equal(system.includes(MEMORY_LABEL), false);
  assert.equal(system.includes(RECENT_LABEL), false);
  assert.equal(system.length, stable.length, '只剩稳定层时与 role.build({}) 一致');

  const budget = result.contextBudget;
  assert.equal(budget.withinBudget, true);
  assert.equal(budget.residual, false);
  assert.deepEqual(budget.dropped.map((entry) => entry.part), ['recent', 'memory', 'situation']);
  assert.ok(budget.dropped.every((entry) => entry.reason === 'over-budget' && entry.after === 0));
  assert.ok(budget.dropped[0].before > budget.dropped[2].before);
  // 度量口径是「实际序列化开销」：换行、引号会被 JSON 转义放大
  assert.equal(budget.charsUsed, escapedChars(stable));
  assert.ok(budget.charsUsed > stable.length, '稳定层含换行，序列化后比原始字符更长');
  for (const entry of budget.dropped) {
    assert.deepEqual(Object.keys(entry).sort(), ['after', 'before', 'part', 'reason']);
  }
  // 事件报告的是实际发送的请求体
  assert.equal(budget.bodyChars, JSON.stringify(requests.at(-1)).length);
  assert.ok(budget.bodyChars <= 24000);
  assert.equal(budget.systemChars, stable.length);
  assert.equal(budget.systemEscapedChars, escapedChars(stable));
  assert.equal(budget.envelopeChars, emptyBodyChars({ model: 'deepseek-chat', temperature: 1.1, stream: false }));

  const budgetEvents = events.filter((event) => event.type === 'memory-budget');
  assert.equal(budgetEvents.length, 1, '超预算必须留下一条 memory-budget 事件');
  assert.equal(events[0].type, 'memory-budget', '事件在模型调用之前发出');
  assert.equal(budgetEvents[0].charsUsed, escapedChars(stable));
  assert.equal(budgetEvents[0].maxChars, Math.min(stable.length + 1200, 24000 - budget.envelopeChars));
  assert.equal(budgetEvents[0].bodyChars, budget.bodyChars);
});

test('稳定层装不进预算：调用模型 0 次 + 结构化失败，绝不裁角色', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const stable = role.build({});
  const { memory } = fakeMemory({ person: 'MEMORY_BODY', recent: 'RECENT_BODY' });
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role,
    memory,
    contextBudget: { maxChars: 120 },
  });
  const events = [];

  const error = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '在吗',
    situation: 'SITUATION_BODY', onEvent: (event) => events.push(event),
  }).then(() => null, (caught) => caught);

  // ① 明确失败，不裁角色、不发请求
  assert.ok(error, '装不下稳定层时必须拒绝，而不是发一个被裁过的 prompt');
  assert.equal(error.code, 'context-budget-overflow');
  assert.equal(error.kind, 'budget');
  assert.match(error.message, /上下文预算不足/);
  assert.equal(requests.length, 0, '拒绝必须发生在调用模型之前');
  // 错误里不能带 prompt 正文
  assert.equal(String(error.message).includes(CARD_MARKER), false);
  assert.equal(JSON.stringify(error.detail).includes(CARD_MARKER), false);
  assert.deepEqual(Object.keys(error.detail).sort(), [
    'envelopeChars', 'maxBodyChars', 'maxChars', 'systemChars', 'systemEscapedChars',
  ]);

  // ② 事件如实报告失败与数字
  const budgetEvents = events.filter((event) => event.type === 'memory-budget');
  assert.equal(budgetEvents.length, 1, '失败也必须留下可观察的结构化事件');
  assert.equal(budgetEvents[0].failed, true);
  assert.equal(budgetEvents[0].failure, 'system-overflow');
  assert.equal(budgetEvents[0].withinBudget, false);
  assert.equal(budgetEvents[0].residual, true);
  assert.equal(budgetEvents[0].systemChars, stable.length);
  assert.equal(budgetEvents[0].systemEscapedChars, escapedChars(stable));
  assert.ok(budgetEvents[0].systemEscapedChars > budgetEvents[0].maxChars);
  assert.deepEqual(budgetEvents[0].dropped.map((entry) => entry.part), ['recent', 'memory', 'situation']);
  assertNoBody(budgetEvents[0], ['MEMORY_BODY', 'RECENT_BODY', 'SITUATION_BODY', CARD_MARKER]);
  // 失败事件早于任何模型事件
  assert.deepEqual(events.map((event) => event.type), ['memory-budget']);
});

test('固定角色装得下：完整发送 stable（含大量换行/引号/反斜杠），请求体不超上限', async (t) => {
  const requests = stubFetch(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-budget-esc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cardPath = path.join(dir, 'role.md');
  // 换行、双引号、反斜杠、制表符：JSON 转义后会明显变长
  const card = [
    'CARD_QUOTE_MARKER 她说："别怕"。',
    'CARD_BACKSLASH_MARKER 路径 C:\\temp\\x 与 \\n 字面量。',
    'CARD_TAB_MARKER\t制表符。',
    'CARD_NEWLINE_MARKER',
    '第二行："引号"',
    '第三行：\\反斜杠\\',
  ].join('\n');
  fs.writeFileSync(cardPath, card, 'utf8');
  const role = new Role({ cardPath, maxChars: 12000 });
  const stable = role.build({});
  assert.ok(escapedChars(stable) > stable.length, '样例必须真的触发 JSON 转义放大');

  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory({ person: 'MEMORY_BODY ' + '"m"\\'.repeat(600), recent: 'RECENT_BODY "r"\\\n'.repeat(200) }).memory,
    maxInputChars: 4000,
  });
  const events = [];
  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '在吗', onEvent: (event) => events.push(event),
  });

  const body = requests.at(-1);
  const sent = body.messages[0].content;
  // ① stable 完整：逐字节等于 role.build({})，末尾标点都在
  assert.equal(sent.startsWith(stable), true, '稳定人格必须整块发送，不能尾截');
  assert.ok(sent.includes('第三行：\\反斜杠\\'), '角色卡尾部（含转义字符）必须还在');
  assert.equal(sent.substring(0, stable.length), stable);
  // ② 真实请求体不超上限
  const bodyChars = JSON.stringify(body).length;
  assert.ok(bodyChars <= 4000, `请求体必须 <= maxInputChars：${bodyChars}`);
  assert.equal(result.contextBudget.bodyChars, bodyChars);
  assert.equal(result.contextBudget.systemChars, sent.length);
  assert.equal(result.contextBudget.systemEscapedChars, escapedChars(sent));
  assert.ok(result.contextBudget.dropped.length > 0, '超预算时必须留下减量记录');
  assert.equal(result.contextBudget.withinBudget, true);
  // 计划口径就是序列化口径：charsUsed 必须等于实际发出的 system 的转义长度
  assert.equal(result.contextBudget.charsUsed, escapedChars(sent));
  assert.ok(result.contextBudget.charsUsed > sent.length, '含转义字符时序列化长度大于原始长度');

  const budgetEvents = events.filter((event) => event.type === 'memory-budget');
  assert.equal(budgetEvents.length, 1);
  assert.equal(budgetEvents[0].bodyChars, bodyChars);
  assert.equal(budgetEvents[0].systemChars, sent.length);
  assertNoBody(budgetEvents[0], ['CARD_QUOTE_MARKER', 'CARD_BACKSLASH_MARKER', 'MEMORY_BODY', 'RECENT_BODY']);
});

test('超大 tool schema 挤占请求体：要么完整 stable + 体不超限，要么 0 次调用 + 明确失败', async (t) => {
  // schema 大到连「完整 stable + 空当前消息」都放不进 → 必须拒绝
  {
    const requests = stubFetch(t);
    const role = tempRole(t);
    const hugeSchema = {
      type: 'function',
      function: {
        name: 'huge_tool',
        description: 'H'.repeat(6000),
        parameters: {
          type: 'object',
          properties: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [
            'p' + i, { type: 'string', description: 'd'.repeat(60) },
          ])),
        },
      },
    };
    const brain = new Brain({
      apiKey: 'test', baseUrl: 'http://localhost/v1', role,
      memory: fakeMemory({ person: 'MEMORY_BODY' }).memory,
      maxInputChars: 4000,
    });
    const events = [];
    const error = await brain.reply({
      key: 'private:u1', userId: 'u1', text: '在吗',
      tools: [hugeSchema], executeTool: async () => ({ ok: true }),
      onEvent: (event) => events.push(event),
    }).then(() => null, (caught) => caught);

    assert.ok(error, '包络挤爆请求体时必须明确失败');
    assert.equal(error.code, 'context-budget-overflow');
    assert.equal(requests.length, 0, '不能靠裁剪角色把 schema 塞进去');
    const budgetEvents = events.filter((event) => event.type === 'memory-budget');
    assert.equal(budgetEvents.length, 1);
    assert.equal(budgetEvents[0].failure, 'system-overflow');
    assert.ok(budgetEvents[0].envelopeChars > 0);
    assert.equal(budgetEvents[0].maxBodyChars, 4000);
    assertNoBody(budgetEvents[0], [CARD_MARKER]);
  }

  // schema 只占一部分 → 完整 stable + 请求体仍在上限内
  {
    const requests = stubFetch(t);
    const role = tempRole(t);
    const stable = role.build({});
    const schema = {
      type: 'function',
      function: { name: 'big_tool', description: 'B'.repeat(1200), parameters: { type: 'object', properties: {} } },
    };
    const brain = new Brain({
      apiKey: 'test', baseUrl: 'http://localhost/v1', role,
      memory: fakeMemory({ person: 'MEMORY_BODY ' + 'm'.repeat(3000) }).memory,
      maxInputChars: 4000,
    });
    const result = await brain.reply({
      key: 'private:u1', userId: 'u1', text: '在吗',
      tools: [schema], executeTool: async () => ({ ok: true }),
    });

    const body = requests.at(-1);
    assert.equal(body.messages[0].content.startsWith(stable), true, 'stable 仍完整');
    const bodyChars = JSON.stringify(body).length;
    assert.ok(bodyChars <= 4000, `请求体必须 <= maxInputChars：${bodyChars}`);
    assert.equal(result.contextBudget.bodyChars, bodyChars);
    assert.ok(result.contextBudget.envelopeChars > 1000, '包络里确实带着工具 schema');
    assert.equal(result.contextBudget.dropped.some((entry) => entry.part === 'memory'), true);
  }
});

test('超预算时记忆块按整条记录省略，不切半条，且事件只带 ID/数量', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const stable = role.build({});
  const records = [
    activeRecord('trait', 'TRAIT_MARKER 常熬夜'),
    activeRecord('fact', 'FACT_MARKER 养了猫'),
    activeRecord('fact', 'HUGE_FACT ' + 'x'.repeat(3000)),
  ];
  const adapter = adapterReturning(records);
  const { memory, calls } = fakeMemory({ person: 'SHOULD_NOT_RENDER' });
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role,
    memory,
    memoryRetriever: adapter,
    contextBudget: { maxChars: stable.length + 400 },
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '猫', onEvent: (event) => events.push(event),
  });

  const system = systemPromptOf(requests);
  assert.ok(system.includes('TRAIT_MARKER'), '排在前面的记录优先保留');
  assert.ok(system.includes('FACT_MARKER'));
  assert.equal(system.includes('HUGE_FACT'), false, '放不下的整条记录整条省略，不切半条');
  assert.ok(system.length <= stable.length + 400 + 200, 'system 仍在上限附近');

  // 预算只复用适配器给的记录，不回查记忆库、不改适配器行为
  assert.equal(calls.renderPerson, 0);
  assert.equal(calls.renderRecent, 0);
  assert.equal(adapter.calls, 1);

  const budgetEvents = events.filter((event) => event.type === 'memory-budget');
  assert.equal(budgetEvents.length, 1);
  assert.equal(budgetEvents[0].dropped.some((entry) => entry.part === 'memory'), true);
  assert.ok(budgetEvents[0].memory.omitted >= 1, '被省略的记录数必须可观察');
  assertNoBody(budgetEvents[0], ['TRAIT_MARKER', 'FACT_MARKER', 'HUGE_FACT', '常熬夜', '养了猫']);
  // 记录 ID 允许出现在事件里（只有 ID，没有正文）
  assert.match(JSON.stringify(budgetEvents[0]), /mem_fact_/);
});

test('L4 超预算保留最新整条，等时和缺失时间保持稳定，预算事件不含正文', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const rows = [
    ['older', '2026-10-01T00:00:00Z'],
    ['unknown-first', undefined],
    ['newer-first', '2026-11-01T02:00:00+02:00'],
    ['newer-second', '2026-11-01T00:00:00Z'],
    ['unknown-second', '2026-11-32T00:00:00Z'],
  ];
  const bodies = rows.map(([id]) => `BODY ${id} ` + '共'.repeat(110));
  const records = rows.map(([id, observedAt], index) =>
    activeRecord('topic', bodies[index], { id, observedAt, layer: 'shared_experience' }));
  const { memory } = fakeMemory();
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    memoryRetriever: adapterReturning(records),
    contextBudget: { maxChars: role.build({}).length + 190 },
  });
  const events = [];
  await brain.reply({ key: 'private:u1', userId: 'u1', text: '测试', onEvent: (event) => events.push(event) });
  const prompt = systemPromptOf(requests);
  assert.ok(prompt.includes(bodies[2]));
  for (const body of [bodies[0], bodies[1], bodies[3], bodies[4]]) {
    assert.ok(!prompt.includes(body.slice(0, 25)));
  }
  const event = events.find((entry) => entry.type === 'memory-budget');
  assert.ok(event);
  assert.deepEqual(event.memory.omittedIds,
    ['newer-second', 'older', 'unknown-first', 'unknown-second']);
  assertNoBody(event, bodies.map((body) => body.slice(0, 25)));
});

test('L5 和 L6 单独都能放下时先丢 L5；预算更小时 L6 整块丢弃', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const { memory } = fakeMemory();
  const situation = 'L5-SITUATION';
  const taskReferences = ['L6-TASK ONE', { text: 'L6-TASK TWO' }];
  const stable = role.build({});
  const cap = escapedChars(role.build({ taskReferences }));
  assert.ok(escapedChars(role.build({ situation })) <= cap);
  assert.ok(escapedChars(role.build({ situation, taskReferences })) > cap);
  const brain = new Brain({ apiKey: 'test', role, memory, contextBudget: { maxChars: cap } });
  const input = { key: 'private:u1', userId: 'u1', text: '测试', situation, taskReferences, record: false };
  const first = await brain.reply(input);
  assert.equal(systemPromptOf(requests), role.build({ taskReferences }));
  assert.ok(systemPromptOf(requests).startsWith(stable));
  assert.deepEqual(first.contextBudget.dropped.map(({ part }) => part), ['situation']);
  assertNoBody(first.contextBudget, [situation, taskReferences[0], taskReferences[1].text]);
  const second = await brain.reply({ ...input, contextBudget: { maxChars: escapedChars(stable) } });
  assert.equal(systemPromptOf(requests, 1), stable);
  assert.deepEqual(second.contextBudget.dropped.map(({ part }) => part), ['situation', 'taskReferences']);
});

test('空的 L6 引用不改变第三方角色构建接口', async (t) => {
  const requests = stubFetch(t);
  const { memory } = fakeMemory();
  const seen = [];
  const role = { build(ctx) { seen.push(Object.keys(ctx)); return 'LEGACY'; } };
  const brain = new Brain({ apiKey: 'test', role, memory });
  await brain.reply({ key: 'private:u1', userId: 'u1', text: '测试', taskReferences: ['', ' \r\n '], record: false });
  assert.equal(systemPromptOf(requests), 'LEGACY');
  assert.ok(seen.length > 0);
  for (const keys of seen) assert.deepEqual(keys, ['situation', 'memory', 'recent', 'platform']);
});

test('P-4 按含标签的转义字符数限制各层，超额先收 recent，再 memory、L5 和 L6', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const { memory } = fakeMemory({ recent: 'LEGACY' });
  const fresh = 'NEW-ROUND';
  const old = 'OLD-ROUND ' + '\\'.repeat(500);
  memory.renderRecentWindow = () => ({
    text: `${old}\n${fresh}`, turns: 2, renderTurns: (n) => ['', fresh, `${old}\n${fresh}`][n],
  });
  const maxChars = escapedChars(role.build({ platform: 'PROTOCOL ' + 'p'.repeat(130) })) + 450;
  const brain = new Brain({ apiKey: 'test', role, memory, contextBudget: { maxChars, layerQuotas: true } });
  const input = {
    key: 'private:u1', userId: 'u1', text: '测试', record: false,
    platform: 'PROTOCOL ' + 'p'.repeat(130), situation: 'SITUATION ' + 's'.repeat(400),
    taskReferences: ['TASK ' + 't'.repeat(900)],
  };
  const events = [];
  const withEvents = { ...input, onEvent: (event) => events.push(event) };
  const stable = role.build({});

  // Retrieval is independent of the recent-view path: it supplies structured L4 here.
  const records = [
    activeRecord('topic', 'OLDER-L4 ' + 'o'.repeat(380), { id: 'older', layer: 'shared_experience', observedAt: '2026-10-01T00:00:00Z' }),
    activeRecord('topic', 'NEWER-L4', { id: 'newer', layer: 'shared_experience', observedAt: '2026-11-01T00:00:00Z' }),
  ];
  const { contextBudget: recentBudget } = await brain.reply({ ...withEvents, taskReferences: [] });
  assert.ok(systemPromptOf(requests).includes(fresh));
  assert.ok(!systemPromptOf(requests).includes('OLD-ROUND'));
  assert.ok(!systemPromptOf(requests).includes('SITUATION'));
  assert.ok(recentBudget.quotas.recentChars > 0 && recentBudget.quotas.recentChars <= Math.floor(maxChars * 0.30));
  assert.equal(recentBudget.quotas.situationChars, 0);
  assert.equal(recentBudget.quotas.protocolOverTarget, true);
  assert.equal(recentBudget.quotas.stableChars, escapedChars(stable));
  assert.ok(systemPromptOf(requests).startsWith(stable));
  assert.ok(systemPromptOf(requests).includes(input.platform));

  const withRecords = { ...withEvents, memoryRetriever: adapterReturning(records) };
  const { contextBudget: memoryBudget } = await brain.reply({ ...withRecords, taskReferences: [] });
  assert.ok(systemPromptOf(requests, 1).includes('NEWER-L4'));
  assert.ok(!systemPromptOf(requests, 1).includes('OLDER-L4'));
  assert.ok(memoryBudget.quotas.memoryChars > 0 && memoryBudget.quotas.memoryChars <= Math.floor(maxChars * 0.20));

  memory.renderPerson = () => 'LEGACY-MEMORY ' + 'm'.repeat(450);
  const { contextBudget: all } = await brain.reply(withEvents);
  assert.deepEqual(all.dropped.map(({ part }) => part), ['recent', 'memory', 'situation', 'taskReferences']);
  assert.equal(all.charsUsed, escapedChars(systemPromptOf(requests, 2)));
  assert.ok(all.charsUsed <= maxChars);

  await assert.rejects(brain.reply({ ...withEvents, contextBudget: { maxChars: escapedChars(stable) - 1 } }),
    { code: 'context-budget-overflow' });
  assert.equal(requests.length, 3);
  const budgetEvents = events.filter(({ type }) => type === 'memory-budget');
  assert.equal(budgetEvents.length, 4);
  assert.equal(budgetEvents.at(-1).failed, true);
  for (const event of budgetEvents) assertNoBody(event, [
    'NEW-ROUND', 'OLD-ROUND', 'NEWER-L4', 'OLDER-L4', 'PROTOCOL ', 'SITUATION ', 'TASK ', 'LEGACY-MEMORY',
  ]);
});

test('P-4 可减层恰好达到上限仍保留，超一字符则回收', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const { memory } = fakeMemory();
  const stable = escapedChars(role.build({}));
  const maxChars = stable * 2;
  const brain = new Brain({ apiKey: 'test', role, memory, contextBudget: { maxChars, layerQuotas: true } });
  const input = { key: 'private:u1', userId: 'u1', text: '测试', record: false };
  for (const [name, share] of [['recent', 30], ['memory', 20], ['situation', 10]]) {
    const limit = Math.floor(maxChars * share / 100);
    const overhead = escapedChars(role.build({ [name]: 'x' })) - stable - 1;
    const exact = 'x'.repeat(limit - overhead);
    const send = (value) => {
      memory.renderPerson = () => name === 'memory' ? value : '';
      memory.renderRecent = () => name === 'recent' ? value : '';
      return brain.reply({ ...input, ...(name === 'situation' ? { situation: value } : {}) });
    };
    const atLimit = await send(exact);
    assert.equal(systemPromptOf(requests, requests.length - 1), role.build({ [name]: exact }));
    assert.equal(atLimit.contextBudget.quotas[name + 'Chars'], limit);
    assert.equal(atLimit.contextBudget.quotas.stableWithinTarget, true);
    const over = await send(exact + 'x');
    assert.equal(systemPromptOf(requests, requests.length - 1), role.build({}));
    assert.equal(over.contextBudget.quotas[name + 'Chars'], 0);
    assert.deepEqual(over.contextBudget.dropped.map(({ part }) => part), [name]);
  }
});

test('结构化 L4 超出固定角色槽位也优先保留最新整条，正文不进入预算事件', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const { memory } = fakeMemory();
  const records = Array.from({ length: 8 }, (_, ix) => activeRecord('topic',
    `L4-ENTRY-${ix}:` + '字'.repeat(800), {
      id: `entry-${ix}`, layer: 'shared_experience', observedAt: `2026-11-0${ix + 1}T00:00:00Z`,
    }));
  const brain = new Brain({ apiKey: 'test', role, memory, memoryRetriever: adapterReturning(records) });
  const result = await brain.reply({ key: 'private:u1', userId: 'u1', text: '测试', record: false });
  const prompt = systemPromptOf(requests);
  assert.ok(prompt.includes(records.at(-1).text));
  assert.ok(!prompt.includes('L4-ENTRY-0'));
  assert.ok(result.contextBudget.memory.omitted > 0);
  assertNoBody(result.contextBudget, ['L4-ENTRY-']);
});

test('显式开启 memory.enabled 才整块重渲染；默认路径的检索渲染不变', async (t) => {
  const records = [
    activeRecord('trait', 'TRAIT_ONE 常熬夜'),
    activeRecord('fact', 'FACT_ONE 养了猫'),
    activeRecord('topic', 'TOPIC_ONE 聊过面试'),
  ];

  // ① 默认：不调用 budgetMemoryBlock，检索渲染原样（含原有顺序与标签）
  {
    const requests = stubFetch(t);
    const role = tempRole(t);
    const brain = new Brain({
      apiKey: 'test', baseUrl: 'http://localhost/v1', role,
      memory: fakeMemory().memory, memoryRetriever: adapterReturning(records),
    });
    const events = [];
    const result = await brain.reply({
      key: 'private:u1', userId: 'u1', text: 'hi', onEvent: (event) => events.push(event),
    });
    const system = systemPromptOf(requests);
    assert.match(system, /你了解他：TRAIT_ONE 常熬夜/);
    assert.match(system, /他告诉过你：FACT_ONE 养了猫/);
    assert.match(system, /你们聊过：TOPIC_ONE 聊过面试/);
    assert.deepEqual(events.map((event) => event.type), ['memory-retrieval', 'model-request', 'model-response']);
    assert.deepEqual(result.contextBudget.dropped, []);
    assert.equal(result.contextBudget.memory, undefined, '默认路径不做记忆块重渲染');
  }

  // ② 显式开启：按条预算，放不下的记录整条省略，事件只报数量与 ID
  {
    const requests = stubFetch(t);
    const role = tempRole(t);
    const brain = new Brain({
      apiKey: 'test', baseUrl: 'http://localhost/v1', role,
      memory: fakeMemory().memory,
      memoryRetriever: adapterReturning(records),
      contextBudget: { memory: { enabled: true, maxChars: 40, maxRecords: 36 } },
    });
    const events = [];
    const result = await brain.reply({
      key: 'private:u1', userId: 'u1', text: 'hi', onEvent: (event) => events.push(event),
    });
    const system = systemPromptOf(requests);
    assert.match(system, /你了解他：TRAIT_ONE 常熬夜/);
    assert.equal(system.includes('TOPIC_ONE'), false, '超出显式记忆上限的记录整条省略');

    const budgetEvents = events.filter((event) => event.type === 'memory-budget');
    assert.equal(budgetEvents.length, 1);
    assert.ok(budgetEvents[0].memory.included >= 1);
    assert.ok(budgetEvents[0].memory.omitted >= 1);
    assert.ok(budgetEvents[0].memory.reasons.budget >= 1);
    assert.ok(Array.isArray(budgetEvents[0].memory.omittedIds));
    assertNoBody(budgetEvents[0], ['TRAIT_ONE', '常熬夜', 'TOPIC_ONE', '聊过面试']);
    assert.equal(result.contextBudget.memory.omitted, budgetEvents[0].memory.omitted);
  }
});

test('selfNote / platform 在 measure 与最终 build 的闭包里都补回', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const stable = role.build({}).length;
  const platform = 'PLATFORM_MARKER 沉默用 [[silent]]';
  const selfNote = 'SELFNOTE_MARKER 今天的念头';
  const maxChars = stable + platform.length + selfNote.length + 200;
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory({ person: 'MEMORY_BODY ' + 'm'.repeat(2000), recent: 'RECENT_BODY ' + 'r'.repeat(2000) }).memory,
    contextBudget: { maxChars, minChars: { recent: 900, memory: 900 } },
  });

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '在吗',
    situation: 'SITUATION_MARKER',
    platform, selfNote,
  });

  const system = systemPromptOf(requests);
  assert.ok(system.includes('PLATFORM_MARKER'), 'platform 必须补回，不能被预算吞掉');
  assert.ok(system.includes('SELFNOTE_MARKER'), 'selfNote 必须补回，不能被预算吞掉');
  assert.equal(system.includes('MEMORY_BODY'), false);
  assert.equal(system.includes('RECENT_BODY'), false);
  assert.ok(system.includes('SITUATION_MARKER'), 'situation 最后才动');
  // 关键性质：measure 用的闭包与最终 build 的闭包一致，因此预算能真正收敛
  assert.equal(result.contextBudget.withinBudget, true);
  assert.ok(system.length <= maxChars, '最终 prompt 必须真的在预算内：' + system.length + ' vs ' + maxChars);
  assert.ok(system.length > stable + platform.length + selfNote.length, 'situation 仍占用了预留的余量');
});

test('裁剪路径复用首尾保留裁剪，长度精确可控且首尾都在', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const stable = role.build({}).length;
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory({ person: 'MEMORY_BODY' }).memory,
    contextBudget: { maxChars: stable + 900, minChars: { recent: 200, memory: 200 } },
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '在吗',
    situation: 'SITUATION_MARKER',
    onEvent: (event) => events.push(event),
  });

  const system = systemPromptOf(requests);
  const budget = result.contextBudget;
  assert.equal(budget.withinBudget, true);
  assert.ok(system.length <= budget.maxChars);
  assert.equal(clipPreservingEnds('abcdef', 3).length, 3);
  // 只有 recent 会被裁剪：memory 很短，situation 在 recent 之后才轮到
  const recentEntry = budget.dropped.find((entry) => entry.part === 'recent');
  if (recentEntry) {
    assert.equal(recentEntry.reason, 'trimmed');
    assert.ok(recentEntry.after > 0 && recentEntry.after < recentEntry.before);
  }
});

test('检索路径的 scope/privacy/status 过滤不被预算放宽，也不静默旁路记忆库', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const stable = role.build({}).length;
  const records = [
    activeRecord('trait', 'ACTIVE_MARKER 常熬夜'),
    { id: 'mem_q', kind: 'fact', subjectId: 'u1', text: 'QUARANTINED_MARKER', correction: { status: 'quarantined' } },
    { id: 'mem_d', kind: 'fact', subjectId: 'u1', text: 'DELETED_MARKER', correction: { status: 'deleted' } },
    { id: 'mem_r', kind: 'fact', subjectId: 'u1', text: 'RESTRICTED_MARKER', privacy: { level: 'restricted' } },
    { id: 'mem_x', kind: 'fact', subjectId: 'u1', text: 'REDACTED_MARKER', privacy: { redacted: true } },
    activeRecord('fact', 'OTHER_SUBJECT_MARKER', { subjectId: 'u2' }),
    activeRecord('fact', 'ACTIVE_FACT_MARKER 养了猫'),
  ];
  const adapter = adapterReturning(records);
  const { memory, calls } = fakeMemory({ person: 'SHOULD_NOT_RENDER' });
  // 记忆库被直接旁路查询就必须立刻暴露
  memory.listRecords = () => { throw new Error('预算不得直接 listRecords'); };
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    memoryRetriever: adapter,
    contextBudget: { maxChars: stable + 200, minChars: { memory: 40 } },
  });
  const events = [];

  await brain.reply({ key: 'private:u1', userId: 'u1', text: 'hi', onEvent: (event) => events.push(event) });

  const system = systemPromptOf(requests);
  for (const hidden of [
    'QUARANTINED_MARKER', 'DELETED_MARKER', 'RESTRICTED_MARKER', 'REDACTED_MARKER', 'OTHER_SUBJECT_MARKER',
  ]) {
    assert.equal(system.includes(hidden), false, '被过滤的记录不得因为预算重新出现：' + hidden);
  }
  assert.ok(system.includes('ACTIVE_MARKER'), '仍然保留 active 记录（预算只减量）');
  assert.equal(calls.renderPerson, 0);
  assert.equal(calls.renderRecent, 0);
  assert.equal(adapter.calls, 1);
  assertNoBody(events.filter((event) => event.type === 'memory-budget'), [
    'QUARANTINED_MARKER', 'RESTRICTED_MARKER', 'REDACTED_MARKER', 'OTHER_SUBJECT_MARKER', 'ACTIVE_MARKER',
  ]);
});

test('预算不改变工具循环、静默、record:false 与模型错误语义', async (t) => {
  const role = tempRole(t);
  const stable = role.build({}).length;

  // ① 工具循环：超预算下仍然两轮请求、执行工具、给出最终回复
  {
    const requests = stubFetch(t, (round) => (round === 1
      ? {
        role: 'assistant', content: null, tool_calls: [{
          id: 'call-1', type: 'function',
          function: { name: 'schedule_create', arguments: '{"after_seconds":30,"title":"洗衣服","prompt":"去洗衣服"}' },
        }],
      }
      : { role: 'assistant', content: '好，30 秒后提醒你。' }));
    const brain = new Brain({
      apiKey: 'test', baseUrl: 'http://localhost/v1', role,
      memory: fakeMemory({ person: 'MEMORY_BODY ' + 'm'.repeat(4000), recent: 'RECENT_BODY ' + 'r'.repeat(4000) }).memory,
      contextBudget: { maxChars: stable + 300, minChars: { memory: 4000, recent: 4000 } },
    });
    const events = [];
    const executions = [];
    const result = await brain.reply({
      key: 'private:u1', userId: 'u1', text: '30 秒后提醒我',
      tools: [{ type: 'function', function: { name: 'schedule_create' } }],
      executeTool: async (...args) => { executions.push(args); return { ok: true }; },
      onEvent: (event) => events.push(event),
    });

    assert.equal(requests.length, 2);
    assert.deepEqual(executions[0].slice(0, 2), ['schedule_create', {
      after_seconds: 30, title: '洗衣服', prompt: '去洗衣服',
    }]);
    assert.equal(result.text, '好，30 秒后提醒你。');
    assert.equal(result.contextBudget.withinBudget, true);
    assert.deepEqual(events.map((event) => event.type), [
      'memory-budget', 'model-request', 'model-response', 'model-request', 'model-response',
    ]);
  }

  // ② 静默 + record:false：不写回记忆，也不因为预算多出任何"台词"
  {
    stubFetch(t, { role: 'assistant', content: '[[silent]]' });
    const { memory, calls } = fakeMemory({ person: 'MEMORY_BODY', recent: 'RECENT_BODY' });
    const brain = new Brain({
      apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
      contextBudget: { maxChars: stable + 200 },
    });
    const result = await brain.reply({
      key: 'private:u1', userId: 'u1', userName: '甲', text: '随便说说', record: false,
      transformReply: () => '被补出来的台词',
    });
    assert.equal(result.text, '');
    assert.equal(result.silent, true);
    assert.equal(calls.logTurn, 0);
    assert.equal(calls.touch, 0);
  }

  // ③ 模型失败：预算事件不吞错误，错误仍然带类别与状态
  {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async () => new Response('temporarily unavailable', { status: 503 });
    const brain = new Brain({
      apiKey: 'test', baseUrl: 'http://localhost/v1', timeoutMs: 1000, role,
      memory: fakeMemory({ person: 'MEMORY_BODY ' + 'm'.repeat(2000) }).memory,
      contextBudget: { maxChars: stable + 200, minChars: { memory: 900 } },
    });
    const events = [];
    let caught;
    try {
      await brain.reply({
        key: 'private:u1', userId: 'u1', text: '帮我想想', onEvent: (event) => events.push(event),
      });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught.kind, 'http');
    assert.equal(caught.status, 503);
    assert.deepEqual(events.map((event) => event.type), ['memory-budget', 'model-request', 'model-error']);
  }
});

test('单轮 contextBudget:false 只影响这一轮，构造设置保持不变', async (t) => {
  const requests = stubFetch(t);
  const role = tempRole(t);
  const stable = role.build({}).length;
  const { memory } = fakeMemory({ person: 'MEMORY_BODY ' + 'm'.repeat(2000) });
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role, memory,
    contextBudget: { maxChars: stable + 200, minChars: { memory: 900 } },
  });

  const events = [];
  const budgeted = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '在吗', onEvent: (event) => events.push(event),
  });
  assert.ok(budgeted.contextBudget);
  assert.equal(budgeted.contextBudget.dropped.some((entry) => entry.part === 'memory'), true);

  const skipped = await brain.reply({ key: 'private:u1', userId: 'u1', text: '在吗', contextBudget: false });
  assert.equal(skipped.contextBudget, null);
  assert.match(systemPromptOf(requests, 1), /MEMORY_BODY/, '关闭预算的这一轮不受减量影响');

  // 构造设置没有被单轮覆盖污染
  const again = await brain.reply({ key: 'private:u1', userId: 'u1', text: '在吗' });
  assert.equal(again.contextBudget.withinBudget, true);
  assert.equal(again.contextBudget.dropped.some((entry) => entry.part === 'memory'), true);
});

test('非法预算配置显式报错，不静默兜底', () => {
  const role = { build: () => 'role' };
  const memory = fakeMemory().memory;
  assert.throws(
    () => new Brain({ apiKey: 't', role, memory, contextBudget: 'on' }),
    /contextBudget 必须是 false/,
  );
  assert.throws(
    () => new Brain({ apiKey: 't', role, memory, contextBudget: { maxChars: -1 } }),
    /maxChars/,
  );
  assert.throws(
    () => new Brain({ apiKey: 't', role, memory, contextBudget: { dropOrder: 'recent' } }),
    /dropOrder/,
  );
  assert.throws(
    () => new Brain({ apiKey: 't', role, memory, contextBudget: { memory: { enabled: 'yes' } } }),
    /enabled 必须是布尔值/,
  );
  // 关闭值与默认对象都合法
  assert.equal(new Brain({ apiKey: 't', role, memory, contextBudget: false }).contextBudget, null);
  assert.equal(new Brain({ apiKey: 't', role, memory }).contextBudget.maxChars, defaultContextMaxChars(24000));
});

// ── 工具轮的每轮请求体硬门槛 ─────────────────────────────────────

test('工具轮：每一次 fetch 的请求体都不超过 maxInputChars，tool_call 配对完整', async (t) => {
  const role = tempRole(t);
  const stable = role.build({});
  const calls = stubRounds(t, (round) => (round === 1
    ? { role: 'assistant', content: null, tool_calls: [toolCall('call-1', 'schedule_create', '{"after_seconds":30}')] }
    : { role: 'assistant', content: '好，30 秒后提醒你。' }));
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory({ person: 'MEMORY_BODY ' + 'm'.repeat(3000) }).memory,
    maxInputChars: 4000,
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '30 秒后提醒我',
    tools: [{ type: 'function', function: { name: 'schedule_create', parameters: { type: 'object', properties: {} } } }],
    executeTool: async () => ({ ok: true, due_in_ms: 30000 }),
    onEvent: (event) => events.push(event),
  });

  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.chars <= 4000, `第 ${calls.indexOf(call) + 1} 次请求体必须 <= 4000，实际 ${call.chars}`);
  const second = JSON.parse(calls[1].body);
  assert.equal(second.messages[0].content.startsWith(stable), true, '后续轮仍完整保留稳定人格');
  const pairs = toolMessagePairs(second);
  assert.deepEqual(pairs.assistantCalls, ['call-1']);
  assert.deepEqual(pairs.toolIds, ['call-1']);
  assert.equal(result.text, '好，30 秒后提醒你。');
  assert.deepEqual(result.toolResults.map((entry) => entry.name), ['schedule_create']);
  assert.deepEqual(result.toolResults[0].result, { ok: true, due_in_ms: 30000 });
  // 没超预算就不该有工具轮事件
  assert.equal(events.some((event) => event.stage === 'tool-round'), false);
});

test('超大工具结果：压成结构化摘要后仍在请求体内，工具事实不被改写', async (t) => {
  const role = tempRole(t);
  const stable = role.build({});
  const huge = { ok: true, data: 'D'.repeat(20000), note: 'large payload' };
  const calls = stubRounds(t, (round) => (round === 1
    ? { role: 'assistant', content: null, tool_calls: [toolCall('call-big')] }
    : { role: 'assistant', content: '看完了。' }));
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory().memory,
    maxInputChars: 4000,
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '查一下',
    tools: [{ type: 'function', function: { name: 'big_tool', parameters: { type: 'object', properties: {} } } }],
    executeTool: async () => huge,
    onEvent: (event) => events.push(event),
  });

  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.chars <= 4000, `请求体必须 <= 4000，实际 ${call.chars}`);
  const second = JSON.parse(calls[1].body);
  assert.equal(second.messages[0].content.startsWith(stable), true, '稳定人格不受影响');
  const toolMessage = second.messages.find((message) => message.role === 'tool');
  assert.equal(toolMessage.tool_call_id, 'call-big', '配对必须保留');
  // 工具消息是合法 JSON，且标注了截断与原长度
  const payload = JSON.parse(toolMessage.content);
  assert.equal(payload.truncated, true);
  assert.equal(payload.ok, true);
  assert.equal(payload.originalChars > 20000, true);
  assert.ok(toolMessage.content.length < 20000, '工具结果必须真的被压缩');
  // 宿主事实不变：toolResults 里仍是原始结果
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].result.data.length, 20000);
  assert.equal(result.toolResults[0].result.note, 'large payload');
  // 事件只有工具名与长度，没有结果正文
  const truncateEvent = events.find((event) => event.stage === 'tool-round' && event.truncatedToolResults);
  assert.ok(truncateEvent, '压缩必须可观察');
  assert.equal(truncateEvent.truncatedToolResults[0].tool, 'big_tool');
  assert.ok(truncateEvent.truncatedToolResults[0].before > truncateEvent.truncatedToolResults[0].after);
  assert.equal(truncateEvent.bodyChars <= 4000, true);
  assertNoBody(truncateEvent, ['DDDD', 'large payload']);
});

test('压到最小仍超上限：0 次新增 fetch + 结构化失败，并如实带回已执行的工具', async (t) => {
  const role = tempRole(t);
  // 6 个并发工具调用：每个结果压到下限后仍然放不进 2000 字符的请求体
  const ids = Array.from({ length: 6 }, (_, i) => 'call-' + i);
  const calls = stubRounds(t, () => ({
    role: 'assistant',
    content: null,
    tool_calls: ids.map((id) => toolCall(id)),
  }));
  const executed = [];
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory().memory,
    maxInputChars: 2000,
  });
  const events = [];
  const error = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '查六件事',
    tools: [{ type: 'function', function: { name: 'big_tool', parameters: { type: 'object', properties: {} } } }],
    executeTool: async (name, args, ctx) => {
      executed.push(ctx.callId);
      return { ok: true, callId: ctx.callId, data: 'X'.repeat(5000) };
    },
    onEvent: (event) => events.push(event),
  }).then(() => null, (caught) => caught);

  assert.ok(error, '压不下来时必须明确失败');
  assert.equal(error.code, 'context-budget-overflow');
  assert.equal(error.kind, 'budget');
  assert.match(error.message, /maxInputChars/);
  // 只发出了 1 次（首轮），失败发生在下一次 fetch 之前
  assert.equal(calls.length, 1);
  assert.ok(calls[0].chars <= 2000);
  // 工具确实执行过，事实随错误返回，不和预算失败混为一谈
  assert.deepEqual(executed, ids, '六个工具都真的执行过');
  assert.equal(error.toolResults.length, 6);
  assert.deepEqual(error.toolResults.map((entry) => entry.name), ids.map(() => 'big_tool'));
  assert.equal(error.detail.toolResults, 6);
  assert.equal(error.detail.bodyChars > 2000, true);
  // 错误与事件都不含结果正文
  assert.equal(String(error.message).includes('XXXX'), false);
  assertNoBody(error.detail, ['XXXX', CARD_MARKER]);
  const failureEvent = events.find((event) => event.failure === 'request-over-budget');
  assert.ok(failureEvent, '预算失败必须可观察');
  assert.equal(failureEvent.stage, 'tool-round');
  assert.equal(failureEvent.withinBudget, false);
  assert.equal(failureEvent.failed, true);
  assert.equal(failureEvent.maxBodyChars, 2000);
  assert.equal(failureEvent.toolResults, 6);
  assertNoBody(failureEvent, ['XXXX']);
});

test('同轮多个工具调用被压缩后仍一一配对，不产生孤儿 tool 消息', async (t) => {
  const role = tempRole(t);
  const ids = ['call-a', 'call-b', 'call-c'];
  const calls = stubRounds(t, (round) => (round === 1
    ? { role: 'assistant', content: null, tool_calls: ids.map((id) => toolCall(id)) }
    : { role: 'assistant', content: '都好了。' }));
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory().memory,
    maxInputChars: 4000,
  });

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '三个都查',
    tools: [{ type: 'function', function: { name: 'big_tool', parameters: { type: 'object', properties: {} } } }],
    executeTool: async (name, args, ctx) => ({ ok: true, id: ctx.callId, data: 'Y'.repeat(6000) }),
  });

  assert.equal(calls.length, 2);
  assert.ok(calls[1].chars <= 4000);
  const second = JSON.parse(calls[1].body);
  const pairs = toolMessagePairs(second);
  assert.deepEqual(pairs.assistantCalls, ids);
  assert.deepEqual(pairs.toolIds, ids, 'tool 消息必须一一对应 tool_calls，顺序不变');
  assert.equal(result.toolResults.length, 3);
  for (const entry of result.toolResults) {
    assert.equal(entry.result.data.length, 6000, '宿主看到的仍是原始工具结果');
  }
  const toolMessages = second.messages.filter((message) => message.role === 'tool');
  for (const message of toolMessages) {
    assert.doesNotThrow(() => JSON.parse(message.content));
    assert.equal(JSON.parse(message.content).truncated, true);
  }
});

test('取消路径：工具轮内 abort 仍是 aborted 错误，不误报预算失败', async (t) => {
  const role = tempRole(t);
  const controller = new AbortController();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(init.body);
    if (calls.length > 1) {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    }
    return new Response(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'big_tool', arguments: '{}' } }],
        },
      }],
    }), { status: 200 });
  };
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory().memory, maxInputChars: 8000,
  });
  const events = [];

  const error = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '查一下',
    tools: [{ type: 'function', function: { name: 'big_tool', parameters: { type: 'object', properties: {} } } }],
    executeTool: async () => { controller.abort(); return { ok: true, data: 'Z'.repeat(100) }; },
    onEvent: (event) => events.push(event),
    signal: controller.signal,
  }).then(() => null, (caught) => caught);

  assert.ok(error, '取消必须抛错');
  assert.equal(error.kind, 'aborted');
  assert.equal(events.some((event) => event.failure === 'request-over-budget'), false, '取消不是预算失败');
  assert.equal(events.some((event) => event.stage === 'tool-round'), false, '没有触发压缩就不该有工具轮事件');
  for (const body of calls) assert.ok(body.length <= 8000);
});

test('contextBudget:false 也执行每轮请求体硬门槛（不裁角色）', async (t) => {
  const role = tempRole(t);
  const stable = role.build({});
  const calls = stubRounds(t, (round) => (round === 1
    ? { role: 'assistant', content: null, tool_calls: [toolCall('call-1')] }
    : { role: 'assistant', content: '好。' }));
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://localhost/v1', role,
    memory: fakeMemory().memory, maxInputChars: 4000, contextBudget: false,
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:u1', userId: 'u1', text: '查一下',
    tools: [{ type: 'function', function: { name: 'big_tool', parameters: { type: 'object', properties: {} } } }],
    executeTool: async () => ({ ok: true, data: 'W'.repeat(20000) }),
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.contextBudget, null, '关闭预算时不产出参考块预算摘要');
  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.chars <= 4000, `请求体必须 <= 4000，实际 ${call.chars}`);
  const second = JSON.parse(calls[1].body);
  assert.equal(second.messages[0].content.startsWith(stable), true, '关闭预算也不在这里裁角色');
  const truncateEvent = events.find((event) => event.stage === 'tool-round');
  assert.ok(truncateEvent, '每轮门槛的压缩同样可观察');
  assert.equal(truncateEvent.maxBodyChars, 4000);
});
