import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import { ConversationWindow } from '../../../packages/companion/src/conversation-window.js';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { handleBatch, planReplyParts, createTurnJournal } from '../qq.js';

// QQ 私聊「回复对齐」回归（离线、不联网、不发真消息）：
// 覆盖 2026-10-30 14:37–15:05 那次真实事故的四个结构性问题：
//   a. 锚点过期：这批之后已经来了更新的消息，旧回复不能再发；
//   b. 一个用户批次最多 1–2 条，且条与条之间有确定的最小间隔；
//   c. 指出接错时走修复路径：承认接岔 + 只复述最新消息里出现过的内容 + 只问一句；
//   d. 问句是轮次边界：问句之后不再追加判断；没被确认的猜测不能当事实。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 可注入的时钟：sleep 推进时间，节拍器因此完全确定。 */
function fakeClock(start = 1_000_000) {
  let time = start;
  const waits = [];
  return {
    waits,
    now: () => time,
    sleep: async (ms) => { waits.push(ms); time += ms; },
    get time() { return time; },
  };
}

const privateMessage = (key, text, sequence, name = '朋友') => ({
  key, userId: key.split(':')[1], name, isGroup: false, text, receiveSequence: sequence,
});

function createHarness({ reply = async () => ({ text: '收到。', actions: [] }), human, sendResult, alignment } = {}) {
  const deliveries = [];
  const brainInputs = [];
  const memoryTurns = [];
  const wakeCalls = [];
  const histories = new Map();
  const journal = createTurnJournal({});
  const ctx = {
    bot: {
      async setTyping() {},
      async send(key, text) {
        deliveries.push({ key, text });
        if (sendResult) return sendResult(key, text);
        return { ok: true, data: { data: { message_id: 9 } } };
      },
    },
    brain: {
      async reply(input) {
        brainInputs.push(input);
        return reply(input);
      },
      remember() {},
    },
    human: human || new Humanizer({ enabled: false }),
    memory: {
      recentHistory: () => [],
      recentTurns: () => [],
      logTurn: (turn) => memoryTurns.push({ ...turn }),
      touch() {},
    },
    waker: { wake: (key) => wakeCalls.push(key) },
    histories,
    loop: {},
    journal,
    followupConfig: { enabled: true, maxPerDay: 10 },
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
    ...(alignment ? { alignment } : {}),
  };
  return { ctx, deliveries, brainInputs, memoryTurns, wakeCalls, histories, journal };
}

// ── a. 锚点过期 ─────────────────────────────────────────────────

test('这批之后已经有更新的用户消息：旧回复不发，交回更新的那批', async () => {
  const harness = createHarness({ reply: async () => ({ text: '你刚刚说的那件事我记下了。', actions: [] }) });
  const key = 'private:alignment-superseded';
  harness.ctx.userMessageSequences.set(key, 7); // 会话里已经有第 7 条

  const turn = await handleBatch(harness.ctx, [privateMessage(key, '旧话题', 5)]);

  assert.equal(turn.decision, 'silent');
  assert.equal(harness.deliveries.length, 0, '不拿旧锚点回答');
  const alignment = harness.journal.events.find((event) => event.type === 'alignment');
  assert.equal(alignment.action, 'silence');
  assert.deepEqual(alignment.reasons, ['superseded-anchor']);
  assert.equal(alignment.anchorSequence, 5);
  assert.equal(alignment.latestSequence, 7);
  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.status, 'skipped');
  assert.equal(delivery.reason, 'alignment:superseded-anchor');
  // 用户说的话照样进历史，只是不补一句"我说过"。
  assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: '朋友：旧话题' }]);
  assert.equal(harness.memoryTurns.at(-1).reply, '');
  assert.equal(harness.wakeCalls.length, 0);
});

test('锚点没被顶掉时照常回复，自检不额外留记录', async () => {
  const harness = createHarness({ reply: async () => ({ text: '收到。', actions: [] }) });
  const key = 'private:alignment-fresh';
  harness.ctx.userMessageSequences.set(key, 6);

  const turn = await handleBatch(harness.ctx, [privateMessage(key, '最新话题', 6)]);

  assert.equal(turn.decision, 'sent');
  assert.deepEqual(harness.deliveries.map((delivery) => delivery.text), ['收到。']);
  assert.equal(harness.journal.events.some((event) => event.type === 'alignment'), false);
});

// ── b. 条数上限与发送间隔 ───────────────────────────────────────

test('一个用户批次最多两条消息，且第二条至少隔 3 秒', async () => {
  const clock = fakeClock();
  const harness = createHarness({
    reply: async () => ({
      text: '今天确实有点冷。\n我出门的时候还忘带外套了。\n你要是也在外面记得穿厚一点。',
      actions: [],
    }),
    alignment: { minSendGapMs: 3000, sleep: clock.sleep, now: clock.now },
  });
  const key = 'private:alignment-cap';

  await handleBatch(harness.ctx, [privateMessage(key, '嗯', 1)]);

  assert.equal(harness.deliveries.length, 2, '不可能出现第三条');
  assert.deepEqual(harness.deliveries.map((delivery) => delivery.text), [
    '今天确实有点冷。',
    '我出门的时候还忘带外套了。 你要是也在外面记得穿厚一点。',
  ]);
  assert.ok(clock.waits.every((wait) => wait >= 3000), JSON.stringify(clock.waits));
  assert.ok(clock.waits.length >= 1);
  const alignment = harness.journal.events.find((event) => event.type === 'alignment');
  assert.ok(alignment.reasons.includes('part-cap'));
  assert.equal(alignment.parts, 2);
});

test('planReplyParts 只借用 Humanizer 的切句规则，封顶交给对齐自检', () => {
  const human = new Humanizer({ enabled: false });
  const text = '今天确实有点冷。\n我出门的时候还忘带外套了。\n你要是也在外面记得穿厚一点。';
  assert.deepEqual(planReplyParts(human, text), [
    '今天确实有点冷。',
    '我出门的时候还忘带外套了。',
    '你要是也在外面记得穿厚一点。',
  ]);
  assert.deepEqual(planReplyParts(human, '唯独这一句'), ['唯独这一句']);
  assert.deepEqual(planReplyParts(human, '   '), []);
  // 没有 split 能力的宿主不会被拖垮。
  assert.deepEqual(planReplyParts({}, '一。二。'), ['一。二。']);
});

// ── c. 挑战 / 修复路径 ─────────────────────────────────────────

test('对方指出读了旧消息时走修复路径：提示词要求当场承认，回复只留一条且不反问哪句错', async () => {
  const harness = createHarness({
    reply: async () => ({ text: '是我接岔了。你说的是「今天没睡好」，我先按这个理解。哪句读岔了？你说具体点。', actions: [] }),
  });
  const key = 'private:alignment-repair';

  const turn = await handleBatch(harness.ctx, [
    privateMessage(key, '今天没睡好', 1),
    privateMessage(key, '什么情况？你好像读到了之前的消息', 2),
  ]);

  // 修复指令进了这一轮的提示词。
  assert.match(harness.brainInputs[0].situation, /承认接岔/);
  assert.match(harness.brainInputs[0].situation, /最新消息里真正出现过的内容/);

  assert.equal(turn.decision, 'sent');
  assert.equal(harness.deliveries.length, 1, '修复轮只发一条');
  assert.equal(harness.deliveries[0].text, '是我接岔了。你说的是「今天没睡好」，我先按这个理解。');
  assert.doesNotMatch(harness.deliveries[0].text, /读岔|你说具体点/);

  const alignment = harness.journal.events.find((event) => event.type === 'alignment');
  assert.equal(alignment.repair, true);
  assert.ok(alignment.reasons.includes('locate-error-question'));
});

test('普通对话不会被当成修复轮，提示词不加修复指令', async () => {
  const harness = createHarness({ reply: async () => ({ text: '好呀。', actions: [] }) });
  await handleBatch(harness.ctx, [privateMessage('private:alignment-plain', '今天好困', 1)]);
  assert.doesNotMatch(harness.brainInputs[0].situation, /承认接岔/);
});

// ── d. 问句边界与没被确认的猜测 ─────────────────────────────────

test('问句之后不再追加判断：只发问的那一条', async () => {
  const harness = createHarness({
    reply: async () => ({ text: '你最近怎么样？\n不过我觉得你说得太多了。', actions: [] }),
  });
  const key = 'private:alignment-question';

  const turn = await handleBatch(harness.ctx, [privateMessage(key, '随便聊聊', 1)]);

  assert.equal(turn.decision, 'sent');
  assert.deepEqual(harness.deliveries.map((delivery) => delivery.text), ['你最近怎么样？']);
  const alignment = harness.journal.events.find((event) => event.type === 'alignment');
  assert.ok(alignment.reasons.includes('question-boundary'));
});

test('把没被确认的猜测当事实说出来：整条不发，保持安静', async () => {
  const harness = createHarness({
    reply: async () => ({ text: '你是想说，我今天不想聊了吧。', actions: [] }),
  });
  const key = 'private:alignment-guess';

  const turn = await handleBatch(harness.ctx, [privateMessage(key, '我不想聊这个', 1)]);

  assert.equal(turn.decision, 'silent');
  assert.equal(harness.deliveries.length, 0);
  const alignment = harness.journal.events.find((event) => event.type === 'alignment');
  assert.equal(alignment.action, 'silence');
  assert.deepEqual(alignment.reasons, ['ungrounded-guess']);
  // 只有用户自己那句话进历史，没有替模型补出来的"我说过"。
  assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: '朋友：我不想聊这个' }]);
  assert.equal(harness.memoryTurns.at(-1).reply, '');
});

// ── e. 发送失败 / 模型失败后的重放 ──────────────────────────────

test('发送失败仍然留在失败批次里，重放后只送达一次', async () => {
  const key = 'private:alignment-send-failed';
  let attempts = 0;
  const deliveries = [];
  const harness = createHarness();
  const loop = new AgentLoop({
    key,
    coalesceTurns: true,
    onTurn: async (batch, { signal }) => {
      attempts += 1;
      const human = attempts === 1
        ? {
          async say() {
            return {
              ok: false,
              outcome: 'failed',
              sent: 0,
              confirmed: 0,
              accepted: 0,
              failed: 1,
              unknown: 0,
              parts: ['嗯。'],
              receipts: [{ index: 0, text: '嗯。', status: 'failed', ok: false, messageId: '', error: 'offline' }],
              deliveredText: '',
            };
          },
        }
        : harness.ctx.human;
      const ctx = { ...harness.ctx, human, loop };
      ctx.bot = {
        async setTyping() {},
        async send(target, part) {
          deliveries.push({ key: target, text: part });
          return { ok: true, data: { data: { message_id: 11 } } };
        },
      };
      return handleBatch(ctx, batch, signal);
    },
  });

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    loop.followup({ items: [privateMessage(key, '在吗', 1)] }, { eventId: 'window-batch-1', sequence: 1 });
    await loop.whenIdle();
    assert.equal(loop.failedBatches().length, 1, '发送失败不能被吞掉');
    assert.equal(deliveries.length, 0);

    assert.equal(loop.replayFailed(), 1);
    await loop.whenIdle();
  } finally {
    console.warn = originalWarn;
    await loop.close();
  }

  assert.equal(attempts, 2);
  assert.equal(loop.failedBatches().length, 0);
  assert.deepEqual(deliveries.map((delivery) => delivery.text), ['收到。'], '重放只送达一次');
});

// ── f. 串行与群聊范围回归 ──────────────────────────────────────

test('同一会话严格串行：后一批不会并发改写前一批的历史', async () => {
  const key = 'private:alignment-serial';
  const order = [];
  let running = 0;
  let maxConcurrent = 0;
  const harness = createHarness({
    reply: async (input) => {
      running += 1;
      maxConcurrent = Math.max(maxConcurrent, running);
      order.push(`start:${input.text.split('\n')[0]}`);
      await sleep(5);
      order.push('end');
      running -= 1;
      return { text: '嗯。', actions: [] };
    },
  });
  const loop = new AgentLoop({
    key,
    coalesceTurns: true,
    onTurn: async (batch, { signal }) => {
      const ctx = { ...harness.ctx, loop };
      return handleBatch(ctx, batch, signal);
    },
  });
  loop.followup({ items: [privateMessage(key, '第一轮', 1)] }, { eventId: 'w1', sequence: 1 });
  await loop.whenIdle();
  loop.followup({ items: [privateMessage(key, '第二轮', 2)] }, { eventId: 'w2', sequence: 2 });
  await loop.whenIdle();
  await loop.close();

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ['start:朋友：第一轮', 'end', 'start:朋友：第二轮', 'end']);
  assert.equal(harness.deliveries.length, 2);
});

test('群聊范围保持不变：越界消息不调模型、不发消息，只留一条结构记录', async () => {
  const harness = createHarness();
  harness.ctx.scope = { ownerIds: ['owner-1'] };

  const result = await handleBatch(harness.ctx, [{
    key: 'group:999', userId: 'stranger', name: '路人', isGroup: true, text: '群里随便说一句', receiveSequence: 1,
  }]);

  assert.equal(result, null);
  assert.equal(harness.brainInputs.length, 0);
  assert.equal(harness.deliveries.length, 0);
  const ignored = harness.journal.events.find((event) => event.type === 'ignored-out-of-scope');
  assert.equal(ignored.reason, 'group');
  assert.equal(ignored.text, undefined, '越界记录不带原文');
});

// ── g. 事故时序复现：逐条到达 + 很慢的推理 ──────────────────────
// 2026-10-30 那次真实事故的时序：私聊窗口按条刷出、模型每轮要几十秒，
// 于是每一轮都在回答 1–7 分钟前的那条旧消息，最后连发十几条追旧话题。
// 这里把时间轴压缩成毫秒，验证同一段时序下不会再拿过期锚点说话。

test('事故时序复现：逐条到达 + 慢推理，只会用最新那条当锚点回答一次', async () => {
  const key = 'private:alignment-incident';
  const texts = ['第一句', '第二句', '第三句', '最新那句'];
  const harness = createHarness({
    reply: async (input) => {
      await sleep(40); // 比消息间隔慢得多，模拟真实推理耗时
      return { text: `回应：${input.text.split('\n').at(-1)}`, actions: [] };
    },
  });
  const loop = new AgentLoop({
    key,
    coalesceTurns: true,
    onTurn: async (batch, { signal }) => handleBatch({ ...harness.ctx, loop }, batch, signal),
  });
  const window = new ConversationWindow({
    windowMs: 15,
    onFlush: (items, batch) => {
      loop.followup({ items }, { eventId: batch.batchId, sequence: batch.events.at(-1).sequence });
    },
  });

  let sequence = 0;
  for (const text of texts) {
    sequence += 1;
    harness.ctx.userMessageSequences.set(key, sequence); // 与 main() 一样：进来一条就 +1
    window.push(key, privateMessage(key, text, sequence), { eligible: true });
    await sleep(20);
  }
  await sleep(200);
  await window.close();
  await loop.whenIdle();
  await loop.close();

  // 只回答一次，而且锚定的是最新那条。
  assert.equal(harness.deliveries.length, 1, JSON.stringify(harness.deliveries));
  assert.equal(harness.deliveries[0].text, '回应：朋友：最新那句');
  // 被更新消息顶掉的轮次走的是"沉默"，不是硬回旧话题。
  const superseded = harness.journal.events
    .filter((event) => event.type === 'alignment' && event.reasons.includes('superseded-anchor'));
  assert.ok(superseded.length >= 1, '过期锚点的轮次必须被挡下');
  // 真正发出去的每一条都只谈到最新那条消息里的内容。
  assert.ok(harness.journal.events
    .filter((event) => event.type === 'delivery' && event.status === 'sent')
    .every((event) => event.parts.every((part) => part.text.includes('最新那句'))));
});
