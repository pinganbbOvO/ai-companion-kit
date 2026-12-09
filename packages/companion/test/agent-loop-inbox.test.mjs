import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../src/agent-loop.js';
import { ConversationWindow } from '../src/conversation-window.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('每轮开始时冻结批次，推理期间到达的新消息留到下一批', async () => {
  const turns = [];
  const frozenDuringInference = [];
  const loop = new AgentLoop({
    key: 'private:batch',
    onTurn: async (batch, ctx) => {
      turns.push({ turn: ctx.turn, step: ctx.step, ids: ctx.events.map((event) => event.eventId), texts: batch.map((item) => item.text) });
      if (ctx.turn === 1) {
        // 模拟模型生成期间用户又发来两条消息
        loop.followup({ text: '推理中-1' }, { sequence: 2 });
        loop.followup({ text: '推理中-2' }, { sequence: 3 });
        frozenDuringInference.push(batch.map((item) => item.text));
      }
    },
  });
  loop.followup({ text: '第一轮' }, { sequence: 1 });
  await loop.whenIdle();
  await loop.close();

  // 当前批次冻结之后不再变化；新消息按顺序排进后续轮次
  assert.deepEqual(frozenDuringInference, [['第一轮']]);
  assert.deepEqual(turns.map((turn) => turn.texts), [['第一轮'], ['推理中-1'], ['推理中-2']]);
  assert.deepEqual(turns.flatMap((turn) => turn.ids), [
    'private:batch#1', 'private:batch#2', 'private:batch#3',
  ]);
  assert.ok(turns.every((turn) => turn.step === 0));
});

test('成功提交后同一事件不会被重复消费', async () => {
  const consumed = [];
  const loop = new AgentLoop({
    onTurn: async (_batch, ctx) => {
      for (const event of ctx.events) consumed.push(event.eventId);
    },
  });
  loop.followup({ text: '只有一条' }, { eventId: 'evt-1' });
  await loop.whenIdle();
  // 平台层把同一条消息又投递了一次
  assert.equal(loop.followup({ text: '只有一条' }, { eventId: 'evt-1' }), true);
  await loop.whenIdle();
  await loop.close();

  assert.deepEqual(consumed, ['evt-1']);
});

test('模型失败时批次被保留并可重放，重放成功后不再留档', async () => {
  const attempts = [];
  let failing = true;
  const loop = new AgentLoop({
    key: 'private:replay',
    onTurn: async (_batch, ctx) => {
      attempts.push(ctx.events.map((event) => event.eventId));
      if (failing) throw new Error('模型超时');
    },
  });
  loop.followup({ text: '请回答' }, { sequence: 1 });
  await loop.whenIdle();

  assert.equal(attempts.length, 1, '默认不自动重试，避免无声刷新模型调用');
  assert.equal(loop.pendingEvents().length, 0);
  assert.equal(loop.failedBatches().length, 1);
  assert.deepEqual(loop.failedBatches()[0].events.map((event) => event.eventId), ['private:replay#1']);
  assert.equal(loop.failedBatches()[0].error, '模型超时');

  failing = false;
  assert.equal(loop.replayFailed(), 1);
  await loop.whenIdle();
  await loop.close();

  assert.deepEqual(attempts, [['private:replay#1'], ['private:replay#1']]);
  assert.equal(loop.failedBatches().length, 0);
});

test('maxAttempts 允许自动重放，重放次数用尽后留档', async () => {
  const outcomes = [];
  let calls = 0;
  const loop = new AgentLoop({
    key: 'private:retry',
    maxAttempts: 2,
    onTurn: async () => {
      calls += 1;
      throw new Error('仍然失败');
    },
    onError: (_error, meta) => { outcomes.push(meta.outcome); },
  });
  loop.followup({ text: 'x' }, { sequence: 1 });
  await loop.whenIdle();
  await loop.close();

  assert.equal(calls, 2, '一次自动重放 + 一次原始尝试');
  assert.deepEqual(outcomes, ['requeued', 'failed']);
});

test('同一会话串行处理，批次不会并发或乱序', async () => {
  const order = [];
  let running = 0;
  let maxConcurrent = 0;
  const loop = new AgentLoop({
    key: 'serial:one',
    onTurn: async (_batch, ctx) => {
      running += 1;
      maxConcurrent = Math.max(maxConcurrent, running);
      const id = ctx.events[0].eventId;
      order.push(`start:${id}`);
      await sleep(5);
      order.push(`end:${id}`);
      running -= 1;
    },
  });
  loop.followup({ text: 'a' }, { sequence: 1 });
  loop.followup({ text: 'b' }, { sequence: 2 });
  loop.followup({ text: 'c' }, { sequence: 3 });
  await loop.whenIdle();
  await loop.close();

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, [
    'start:serial:one#1', 'end:serial:one#1',
    'start:serial:one#2', 'end:serial:one#2',
    'start:serial:one#3', 'end:serial:one#3',
  ]);
});

test('step 事件在同一轮内消费，新轮次输入留到下一轮', async () => {
  const seen = [];
  const loop = new AgentLoop({
    key: 'private:step',
    onTurn: async (_batch, ctx) => {
      seen.push([ctx.turn, ctx.step, ctx.events.map((event) => event.eventId).join('+')]);
      if (ctx.turn === 1 && ctx.step === 0) loop.steer({ text: '工具结果' }, { sequence: 2 });
    },
  });
  loop.followup({ text: '第一轮' }, { sequence: 1 });
  await loop.whenIdle();
  await loop.close();

  assert.deepEqual(seen, [
    [1, 0, 'private:step#1'],
    [1, 1, 'private:step#2'],
  ]);
});

test('中断的批次按已消费处理，不会在失败区里复活', async () => {
  const loop = new AgentLoop({
    key: 'private:abort',
    onTurn: async (_batch, ctx) => new Promise((_resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  });
  loop.followup({ text: '要中断的' }, { sequence: 1 });
  loop.cancel();
  await loop.whenIdle();

  assert.equal(loop.failedBatches().length, 0);
  assert.equal(loop.pendingEvents().length, 0);
  await loop.close();
});

test('窗口批次交给 loop 后仍然是一条完整批次', async () => {
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:window-loop',
    onTurn: async (batch, ctx) => {
      turns.push({
        ids: ctx.events.map((event) => event.eventId),
        texts: batch[0].items.map((item) => item.text),
      });
    },
  });
  const window = new ConversationWindow({
    windowMs: 10,
    onFlush: async (items, batchEnvelope) => {
      loop.followup({ items }, {
        eventId: batchEnvelope.batchId,
        sequence: batchEnvelope.events.at(-1).sequence,
        receivedAt: batchEnvelope.frozenAt,
      });
    },
  });
  window.push('private:window-loop', { text: '一', receiveSequence: 1 }, { eligible: true });
  window.push('private:window-loop', { text: '二', receiveSequence: 2 }, { eligible: true });
  window.push('private:window-loop', { text: '三', receiveSequence: 3 }, { eligible: true });

  await sleep(30);
  await window.close();
  await loop.whenIdle();
  await loop.close();

  assert.equal(turns.length, 1);
  assert.equal(turns[0].ids.length, 1);
  assert.match(turns[0].ids[0], /^private:window-loop:w\d+$/);
  assert.deepEqual(turns[0].texts, ['一', '二', '三']);
});

test('onTurn ctx 带上每个事件的身份、序号、接收时间和冻结批次信息', async () => {
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:ctx',
    onTurn: async (batch, ctx) => {
      turns.push({
        step: ctx.step,
        batchId: ctx.batchId,
        frozenAt: ctx.frozenAt,
        attempts: ctx.attempts,
        events: ctx.events,
        texts: batch.map((item) => item.text),
      });
    },
  });
  // step 事件排在轮次事件前面，会和它一起冻成同一批
  loop.steer({ text: '工具结果' }, { eventId: 'tool-result-1', sequence: 10, receivedAt: '2026-10-29T01:02:03.000+08:00' });
  loop.followup({ text: '用户消息' }, { sequence: 11, receivedAt: 1761700000000 });
  await loop.whenIdle();
  await loop.close();

  assert.equal(turns.length, 1);
  assert.equal(turns[0].step, 0);
  assert.deepEqual(turns[0].texts, ['工具结果', '用户消息']);
  assert.deepEqual(turns[0].events.map((event) => event.eventId), ['tool-result-1', 'private:ctx#11']);
  assert.deepEqual(turns[0].events.map((event) => event.sequence), [10, 11]);
  assert.deepEqual(turns[0].events.map((event) => event.receivedAt), [
    new Date('2026-10-29T01:02:03.000+08:00').toISOString(),
    new Date(1761700000000).toISOString(),
  ]);
  assert.deepEqual(turns[0].events.map((event) => event.lane), ['step', 'turn']);
  assert.match(turns[0].batchId, /^private:ctx:b\d+$/);
  assert.match(turns[0].frozenAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(turns[0].attempts, 0);
});

test('宿主直接交进原始适配消息时，消息自带的事件身份同样生效且不重复消费', async () => {
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:adapter',
    onTurn: async (_batch, ctx) => {
      turns.push(ctx.events.map((event) => ({ eventId: event.eventId, sequence: event.sequence, receivedAt: event.receivedAt })));
    },
  });
  const message = {
    key: 'private:adapter',
    userId: '10001',
    text: '在吗',
    receiveSequence: 21,
    receivedAt: '2026-10-29T09:10:11.000Z',
  };
  loop.followup(message);
  await loop.whenIdle();
  // 平台把同一条消息又投递了一次：eventId 相同，不能再被消费一遍
  loop.followup({ ...message });
  await loop.whenIdle();
  await loop.close();

  assert.deepEqual(turns, [[{
    eventId: 'private:adapter#21',
    sequence: 21,
    receivedAt: '2026-10-29T09:10:11.000Z',
  }]]);
});

test('失败留档期间的重复投递不会变成第二份，重放也只消费一次', async () => {
  const consumed = [];
  const loop = new AgentLoop({
    key: 'private:failed-dup',
    onTurn: async (_batch, ctx) => {
      consumed.push(ctx.events.map((event) => event.eventId));
      throw new Error('模型超时');
    },
  });
  loop.followup({ text: '请回答' }, { eventId: 'evt-fail' });
  await loop.whenIdle();
  assert.equal(loop.failedBatches().length, 1);

  assert.equal(loop.followup({ text: '请回答' }, { eventId: 'evt-fail' }), true);
  await loop.whenIdle();
  assert.equal(loop.pendingEvents().length, 0, '重复投递不能重新排队');
  assert.equal(loop.failedBatches().length, 1, '重复投递不能变成失败区里的第二份');
  assert.equal(loop.failedBatches()[0].events.length, 1);

  assert.equal(loop.replayFailed(), 1);
  await loop.whenIdle();
  const failedAfterReplay = loop.failedBatches().length;
  await loop.close();

  assert.deepEqual(consumed, [['evt-fail'], ['evt-fail']]);
  assert.equal(failedAfterReplay, 1, '重放后再失败仍然只留一份');
});

test('静默是合法返回：照常提交事件，loop 不补台词也不重试', async () => {
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:silent',
    onTurn: async (batch, ctx) => {
      // 模型/上层决定不说话（例如 [[silent]]）：正常返回就是这一轮的结论
      turns.push({ texts: batch.map((item) => item.text), ids: ctx.events.map((event) => event.eventId) });
    },
    onError: () => { assert.fail('静默不该走错误分支'); },
  });
  loop.followup({ text: '晚安' }, { eventId: 'evt-silent', sequence: 1 });
  await loop.whenIdle();

  const afterSilent = { pending: loop.pendingEvents().length, failed: loop.failedBatches().length };
  await loop.close();

  assert.deepEqual(turns.map((turn) => turn.texts), [['晚安']]);
  assert.deepEqual(turns[0].ids, ['evt-silent']);
  assert.equal(afterSilent.pending, 0);
  assert.equal(afterSilent.failed, 0, '静默被当成失败会重放，等于替模型补台词');
});

test('onTurn 抛错不会被伪装成成功：批次进失败区，错误原样上报', async () => {
  const reported = [];
  const loop = new AgentLoop({
    key: 'private:error',
    onTurn: async () => { throw new Error('模型超时'); },
    onError: (error, meta) => { reported.push({ message: error.message, outcome: meta.outcome, batchId: meta.batchId }); },
  });
  loop.followup({ text: '在吗' }, { sequence: 1 });
  await loop.whenIdle();
  const failed = loop.failedBatches();
  await loop.close();

  assert.equal(reported.length, 1);
  assert.equal(reported[0].message, '模型超时');
  assert.equal(reported[0].outcome, 'failed');
  assert.match(reported[0].batchId, /^private:error:b\d+$/);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].error, '模型超时');
  assert.equal(failed[0].attempts, 1);
});

test('ctx.events 只是快照：改写它不会改到收件箱里的批次归属', async () => {
  const loop = new AgentLoop({
    key: 'private:snapshot',
    onTurn: async (_batch, ctx) => {
      ctx.events.push({ eventId: 'injected', sequence: 999, receivedAt: 'x', lane: 'turn' });
      ctx.events.length = 0;
    },
  });
  loop.followup({ text: '一' }, { sequence: 1 });
  await loop.whenIdle();
  await loop.close();

  assert.equal(loop.inbox.pendingSize, 0);
  assert.equal(loop.inbox.has('private:snapshot#1'), true, '真实事件按原身份提交');
  assert.equal(loop.inbox.has('injected'), false, '快照里塞进来的假事件不会进收件箱');
});
