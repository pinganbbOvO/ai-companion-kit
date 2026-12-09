import test from 'node:test';
import assert from 'node:assert/strict';
import { Brain } from '../src/brain.js';

test('Brain sends OpenAI tools, executes tool_calls, and continues to a final answer', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests = [];
  const replies = [
    { role: 'assistant', content: null, tool_calls: [{
      id: 'call-1',
      type: 'function',
      function: { name: 'schedule_create', arguments: '{"after_seconds":30,"intent":"reminder","title":"洗衣服","prompt":"去洗衣服"}' },
    }] },
    { role: 'assistant', content: '好，30 秒后提醒你。' },
  ];
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: replies.shift() }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const executions = [];
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role: { build: () => 'role' },
    memory: { renderPerson: () => '', renderRecent: () => '', logTurn() {}, touch() {} },
  });

  const result = await brain.reply({
    key: 'private:test',
    userId: 'test',
    text: '30 秒后提醒我去洗衣服',
    tools: [{ type: 'function', function: { name: 'schedule_create' } }],
    executeTool: async (...args) => { executions.push(args); return { ok: true }; },
  });

  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].tools, [{ type: 'function', function: { name: 'schedule_create' } }]);
  assert.equal(requests[1].messages.at(-2).tool_calls[0].id, 'call-1');
  assert.equal(requests[1].messages.at(-1).role, 'tool');
  assert.deepEqual(executions[0].slice(0, 2), ['schedule_create', {
    after_seconds: 30, intent: 'reminder', title: '洗衣服', prompt: '去洗衣服',
  }]);
  assert.equal(result.text, '好，30 秒后提醒你。');
  assert.deepEqual(result.toolResults, [{
    name: 'schedule_create',
    args: { after_seconds: 30, intent: 'reminder', title: '洗衣服', prompt: '去洗衣服' },
    result: { ok: true },
  }]);
});

test('Brain returns tool errors to the model and rejects malformed arguments', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const bodies = [];
  const replies = [
    { role: 'assistant', content: null, tool_calls: [{
      id: 'call-bad', type: 'function',
      function: { name: 'schedule_create', arguments: '{broken' },
    }] },
  ];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: replies.shift() }] }), { status: 200 });
  };
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role: { build: () => 'role' },
    memory: { renderPerson: () => '', renderRecent: () => '', logTurn() {} },
  });
  await assert.rejects(brain.reply({
    key: 'private:test', userId: 'test', text: '提醒我', tools: [{}], executeTool() {},
  }), /参数不是有效 JSON/);
  assert.equal(bodies.length, 1);
});

function stubFetch(t, messages) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    const message = typeof messages === 'function' ? messages(calls.length) : messages.shift();
    return new Response(JSON.stringify({ choices: [{ message }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  return calls;
}

test('Brain keeps a silent turn empty and never records an assistant line', async (t) => {
  stubFetch(t, [{ role: 'assistant', content: '[[silent]]' }]);
  const turns = [];
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role: { build: () => 'role' },
    memory: {
      renderPerson: () => '',
      renderRecent: () => '',
      logTurn: (turn) => turns.push({ ...turn }),
      touch() {},
    },
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:silent',
    userId: 'user',
    userName: '朋友',
    text: '我就随便说说',
    // 改写函数不能在沉默的一轮里补出一句台词。
    transformReply: () => '被补出来的台词',
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.text, '');
  assert.equal(result.silent, true);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, '我就随便说说');
  assert.equal(turns[0].reply, '');
  assert.ok(result.durationMs >= 0);
  assert.deepEqual(events.map((event) => event.type), ['model-request', 'model-response']);
  assert.ok(Number.isFinite(events[1].durationMs));
});

test('Brain leaves memory to the host when record is false', async (t) => {
  stubFetch(t, [{ role: 'assistant', content: '收到。' }]);
  let logCalls = 0;
  let touchCalls = 0;
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role: { build: () => 'role' },
    memory: {
      renderPerson: () => '',
      renderRecent: () => '',
      logTurn() { logCalls += 1; },
      touch() { touchCalls += 1; },
    },
  });

  const result = await brain.reply({
    key: 'private:deferred', userId: 'user', userName: '朋友', text: '在吗', record: false,
  });

  assert.equal(result.text, '收到。');
  assert.equal(logCalls, 0);
  assert.equal(touchCalls, 0);
});

test('Brain tags model failures and reports them as observable events', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('temporarily unavailable', { status: 503 });
  };
  let logCalls = 0;
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    timeoutMs: 1000,
    role: { build: () => 'role' },
    memory: { renderPerson: () => '', renderRecent: () => '', logTurn() { logCalls += 1; } },
  });
  const events = [];

  let caught;
  try {
    await brain.reply({
      key: 'private:failure', userId: 'user', text: '帮我想想', onEvent: (event) => events.push(event),
    });
  } catch (error) {
    caught = error;
  }

  assert.equal(calls, 2);
  assert.match(caught.message, /503/);
  assert.equal(caught.kind, 'http');
  assert.equal(caught.status, 503);
  assert.equal(logCalls, 0);
  assert.deepEqual(events.map((event) => event.type), ['model-request', 'model-error']);
  assert.equal(events[1].kind, 'http');
  assert.equal(events[1].status, 503);
  assert.ok(Number.isFinite(events[1].durationMs));
});

test('Brain reports tool rounds before asking for the visible reply', async (t) => {
  const replies = [
    { role: 'assistant', content: null, tool_calls: [{
      id: 'call-1', type: 'function',
      function: { name: 'schedule_create', arguments: '{"after_seconds":30,"title":"吃饭","prompt":"去吃饭"}' },
    }] },
    { role: 'assistant', content: '好，30 秒后提醒你。' },
  ];
  stubFetch(t, replies);
  const brain = new Brain({
    apiKey: 'test',
    baseUrl: 'http://localhost/v1',
    role: { build: () => 'role' },
    memory: { renderPerson: () => '', renderRecent: () => '', logTurn() {}, touch() {} },
  });
  const events = [];

  const result = await brain.reply({
    key: 'private:tools',
    userId: 'user',
    text: '30 秒后提醒我去吃饭',
    tools: [{ type: 'function', function: { name: 'schedule_create' } }],
    executeTool: async () => ({ ok: true, due_in_ms: 30000 }),
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.text, '好，30 秒后提醒你。');
  assert.deepEqual(result.toolResults.map((entry) => entry.name), ['schedule_create']);
  assert.deepEqual(
    events.map((event) => [event.type, event.round]),
    [['model-request', 0], ['model-response', 0], ['model-request', 1], ['model-response', 1]],
  );
  assert.deepEqual(events.filter((event) => event.type === 'model-response').map((event) => event.toolCalls), [1, 0]);
});
