import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../src/agent-loop.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 收拢模式（coalesceTurns）回归：
// 一批消息在窗口关闭后才凑齐时，模型必须看到"最新那一组"，而不是排队最久的那条旧消息。

test('收拢模式：排队期间堆积的消息合成一批，锚定最新那条', async () => {
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:coalesce',
    coalesceTurns: true,
    onTurn: async (batch, ctx) => {
      turns.push({ ids: ctx.events.map((event) => event.eventId), texts: batch.map((item) => item.text) });
      if (ctx.turn === 1) {
        // 推理期间用户又连发三条：它们属于下一批，不能被塞进当前这一批。
        loop.followup({ text: '第二句' }, { sequence: 2 });
        loop.followup({ text: '第三句' }, { sequence: 3 });
        loop.followup({ text: '第四句' }, { sequence: 4 });
      }
    },
  });
  loop.followup({ text: '第一句' }, { sequence: 1 });
  await loop.whenIdle();
  await loop.close();

  assert.equal(turns.length, 2);
  // 第一批只含真正已到的那条（冻结语义不变）。
  assert.deepEqual(turns[0].texts, ['第一句']);
  // 第二批把排队的三条一次收拢，最新一条排在最后。
  assert.deepEqual(turns[1].texts, ['第二句', '第三句', '第四句']);
  assert.deepEqual(turns[1].ids, ['private:coalesce#2', 'private:coalesce#3', 'private:coalesce#4']);
});

test('收拢模式默认关闭：离散事件照旧各成一批', async () => {
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:no-coalesce',
    onTurn: async (batch) => {
      turns.push(batch.map((item) => item.text));
      if (turns.length === 1) {
        loop.followup({ text: 'b' }, { sequence: 2 });
        loop.followup({ text: 'c' }, { sequence: 3 });
      }
    },
  });
  loop.followup({ text: 'a' }, { sequence: 1 });
  await loop.whenIdle();
  await loop.close();

  assert.deepEqual(turns, [['a'], ['b'], ['c']]);
});

test('收拢模式仍然一次只跑一轮，同一会话严格串行', async () => {
  const order = [];
  let running = 0;
  let maxConcurrent = 0;
  const loop = new AgentLoop({
    key: 'private:coalesce-serial',
    coalesceTurns: true,
    onTurn: async (batch, ctx) => {
      running += 1;
      maxConcurrent = Math.max(maxConcurrent, running);
      order.push(`start:${ctx.turn}:${batch.map((item) => item.text).join('+')}`);
      await sleep(5);
      order.push(`end:${ctx.turn}`);
      running -= 1;
      if (ctx.turn === 1) {
        loop.followup({ text: 'b' }, { sequence: 3 });
        loop.followup({ text: 'c' }, { sequence: 4 });
      }
    },
  });
  loop.followup({ text: 'a' }, { sequence: 1 });
  loop.followup({ text: 'a2' }, { sequence: 2 });
  await loop.whenIdle();
  await loop.close();

  assert.equal(maxConcurrent, 1);
  // 第一轮开轮时只有 a 已到；推理期间到的 a2/b/c 合成第二轮，仍然串行。
  assert.deepEqual(order, [
    'start:1:a', 'end:1',
    'start:2:a2+b+c', 'end:2',
  ]);
});

test('收拢模式的单批条数有上限，多出来的留给下一轮', async () => {
  const batches = [];
  const loop = new AgentLoop({
    key: 'private:coalesce-cap',
    coalesceTurns: true,
    maxTurnBatchItems: 3,
    onTurn: async (batch) => { batches.push(batch.map((item) => item.text)); },
  });
  for (let index = 1; index <= 7; index += 1) loop.followup({ text: `m${index}` }, { sequence: index });
  await loop.whenIdle();
  await loop.close();

  // 第一轮只看到开轮时已排队的那条，之后每轮最多收拢 3 条。
  assert.deepEqual(batches, [['m1'], ['m2', 'm3', 'm4'], ['m5', 'm6', 'm7']]);
  assert.ok(batches.every((batch) => batch.length <= 3));
});

test('收拢模式下模型失败仍可重放：重放时把堆积的消息收成一批，每条只消费一次', async () => {
  const attempts = [];
  let failing = true;
  const loop = new AgentLoop({
    key: 'private:coalesce-replay',
    coalesceTurns: true,
    onTurn: async (batch, ctx) => {
      attempts.push(ctx.events.map((event) => event.eventId).join('+'));
      if (attempts.length === 1) loop.followup({ text: 'b' }, { sequence: 2 });
      if (failing) throw new Error('模型超时');
    },
  });
  loop.followup({ text: 'a' }, { sequence: 1 });
  await loop.whenIdle();

  assert.deepEqual(attempts, ['private:coalesce-replay#1', 'private:coalesce-replay#2']);
  assert.equal(loop.failedBatches().length, 2, '失败批次留在失败区，等显式重放');

  failing = false;
  assert.equal(loop.replayFailed(), 2);
  await loop.whenIdle();
  const failedAfter = loop.failedBatches().length;
  const pendingAfter = loop.pendingEvents().length;
  await loop.close();

  assert.equal(attempts[2], 'private:coalesce-replay#1+private:coalesce-replay#2', '重放把两条收成一批');
  assert.equal(attempts.length, 3);
  assert.equal(failedAfter, 0);
  assert.equal(pendingAfter, 0);
});

test('收拢模式下静默仍然合法：不补台词、不进失败区', async () => {
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:coalesce-silent',
    coalesceTurns: true,
    onTurn: async (batch, ctx) => {
      turns.push(batch.map((item) => item.text));
      if (ctx.turn === 1) {
        loop.followup({ text: '晚安' }, { sequence: 2 });
        loop.followup({ text: '睡了' }, { sequence: 3 });
      }
    },
    onError: () => { assert.fail('静默不该走错误分支'); },
  });
  loop.followup({ text: '我先躺会儿' }, { sequence: 1 });
  await loop.whenIdle();
  const after = { pending: loop.pendingEvents().length, failed: loop.failedBatches().length };
  await loop.close();

  assert.deepEqual(turns, [['我先躺会儿'], ['晚安', '睡了']]);
  assert.equal(after.pending, 0);
  assert.equal(after.failed, 0);
});

test('收拢模式下同一条平台消息重复投递不会被算进两批', async () => {
  const seen = [];
  const loop = new AgentLoop({
    key: 'private:coalesce-dup',
    coalesceTurns: true,
    onTurn: async (batch, ctx) => { seen.push(ctx.events.map((event) => event.eventId)); },
  });
  loop.followup({ text: '在吗' }, { eventId: 'evt-1' });
  loop.followup({ text: '在吗' }, { eventId: 'evt-1' });
  await loop.whenIdle();
  await loop.close();

  assert.deepEqual(seen, [['evt-1']]);
});
