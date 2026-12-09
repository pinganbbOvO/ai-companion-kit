import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import { Memory } from '../../../packages/companion/src/memory.js';
import { parseRelativeReminder } from '../../../packages/companion/src/actions.js';
import { Humanizer, normalizeDeliveryReceipt } from '../../../packages/companion/src/humanize.js';
import { Brain } from '../../../packages/companion/src/brain.js';
import { TailWindowAdapter } from '../../../packages/companion/src/memory/tail-window-adapter.js';
import {
  Role, PERSONA_CORE_SECTIONS, PERSONA_CORE_ORDER, PERSONA_CORE_MAX_CHARS,
} from '../../../packages/companion/src/role.js';
import {
  handleBatch, createTurnJournal, splitTurnBatch, flattenBatchEntries, attachWindowEventIdentity, requeueSegment, readDelivery,
  readPersonaExtra, readPersonaCoreSections, MAX_PERSONA_CORE_SECTIONS,
  readMemoryRetrievalConfig, createMemoryRetriever, MEMORY_RETRIEVAL_ADAPTER,
  identityReplyFor, naturalGreetingFor, affectionReplyFor, dailyStatusReplyFor, recoverPollutedReply,
  createOneBotStatusHandler, createOneBotOptions, projectOneBotStatus,
  ONEBOT_STATUS_JOURNAL_TYPE, ONEBOT_STATUS_FIELDS,
} from '../qq.js';
import { OneBot } from '../../../packages/companion/src/transport-onebot.js';

function createHarness({ brainReplies, scheduledFile }) {
  const deliveries = [];
  const memoryTurns = [];
  const histories = new Map();
  const brain = {
    replies: [...brainReplies],
    async reply() {
      const reply = this.replies.shift();
      if (!reply) throw new Error('fake brain exhausted');
      return reply;
    },
    remember() {},
  };
  const bot = {
    async setTyping() {},
    async send(key, text) {
      deliveries.push({ key, text });
      return { ok: true };
    },
  };
  const human = {
    async say(text, { send } = {}) {
      const parts = Array.isArray(text) ? text : [text];
      for (const part of parts) await send?.(part);
      return { sent: parts.length, failed: 0, parts };
    },
  };
  const memory = {
    recentHistory: (key) => histories.get(key) || [],
    recentTurns: () => memoryTurns,
    logTurn: (turn) => memoryTurns.push({ ...turn, t: Date.now() }),
    touch() {},
  };
  const waker = { wake() {} };
  const loop = new AgentLoop({
    scheduledFile,
    onTurn: async (batch, { signal, loop: activeLoop }) => {
      const items = batch.flatMap((entry) => Array.isArray(entry?.items) ? entry.items : [entry]);
      await handleBatch({
        bot,
        brain,
        human,
        memory,
        waker,
        histories,
        loop: activeLoop,
        followupConfig: { enabled: true, maxPerDay: 10 },
        latestUserMessages: new Map(),
        userMessageSequences: new Map(),
      }, items, signal);
    },
  });
  return { loop, deliveries, memoryTurns };
}

test('schedule_create tool path persists a 30 second reminder without legacy token parsing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-tool-reminder-'));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const key = 'private:tool-user';
  const deliveries = [];
  const histories = new Map();
  const memory = {
    recentHistory: () => histories.get(key) || [],
    recentTurns: () => [],
    logTurn() {},
    touch() {},
  };
  const loop = new AgentLoop({
    scheduledFile,
    onTurn: async () => {},
  });
  const brain = {
    async reply(options) {
      assert.equal(options.tools?.[0]?.function?.name, 'schedule_create');
      const result = await options.executeTool('schedule_create', {
        after_seconds: 30, intent: 'reminder', title: '吃饭', prompt: '去吃饭',
      });
      assert.equal(result.ok, true);
      return { text: '好的，30 秒后提醒你。', actions: [] };
    },
    remember() {},
  };
  const bot = { async send(k, text) { deliveries.push({ key: k, text }); return { ok: true }; } };
  const human = { async say(text, { send } = {}) { await send(text); return { sent: 1, failed: 0, parts: [text] }; } };
  try {
    await handleBatch({
      bot, brain, human, memory, histories, loop, waker: { wake() {} },
      followupConfig: { enabled: true, maxPerDay: 10 },
      latestUserMessages: new Map(), userMessageSequences: new Map(),
    }, [{ key, userId: 'tool-user', name: '朋友', isGroup: false, text: '30s后提醒我去吃饭', receiveSequence: 1 }]);
    assert.equal(deliveries.at(-1)?.text, '好的，30 秒后提醒你。');
    const stored = AgentLoop.readScheduledFile(scheduledFile);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].input.intent, 'reminder');
    assert.equal(stored[0].input.text, '去吃饭');
  } finally {
    await loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('schedule_create treats 爱爱 as a harmless pet nickname in an explicit reminder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-pet-nickname-'));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const key = 'private:pet-user';
  const calls = [];
  const histories = new Map();
  const memory = {
    recentHistory: () => histories.get(key) || [],
    recentTurns: () => [],
    logTurn() {},
    touch() {},
  };
  const loop = new AgentLoop({ scheduledFile, onTurn: async () => {} });
  const brain = {
    async reply(options) {
      assert.match(options.platform, /宠物名、昵称、人名本身不是敏感意图/);
      calls.push('schedule_create');
      return {
        text: '好呀，30 秒后提醒你陪爱爱散步。',
        actions: [],
        toolResults: [await options.executeTool('schedule_create', {
          after_seconds: 30,
          intent: 'reminder',
          title: '去爱爱',
          prompt: '提醒你去陪我的狗散步，它的名字叫爱爱',
        })],
      };
    },
    remember() {},
  };
  const deliveries = [];
  const bot = {
    async send(k, text) {
      deliveries.push({ key: k, text });
      return { ok: true };
    },
  };
  const human = {
    async say(text, { send } = {}) {
      await send(text);
      return { sent: 1, failed: 0, parts: [text] };
    },
  };

  try {
    await handleBatch({
      bot, brain, human, memory, histories, loop, waker: { wake() {} },
      followupConfig: { enabled: true, maxPerDay: 10 },
      latestUserMessages: new Map(), userMessageSequences: new Map(),
    }, [{
      key,
      userId: 'pet-user',
      name: '朋友',
      isGroup: false,
      text: '30s后提醒我去爱爱',
      receiveSequence: 1,
    }]);

    assert.deepEqual(calls, ['schedule_create']);
    assert.equal(deliveries.at(-1)?.text, '好呀，30 秒后提醒你陪爱爱散步。');
    const stored = AgentLoop.readScheduledFile(scheduledFile);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].input.intent, 'reminder');
    assert.equal(stored[0].input.topic, '去爱爱');
    assert.equal(stored[0].input.text, '提醒你去陪我的狗散步，它的名字叫爱爱');
  } finally {
    await loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('relative Chinese reminder parser only accepts explicit reminder shape and scheduler bounds', () => {
  assert.deepEqual(parseRelativeReminder('30s后提醒我去爱爱'), {
    delayMs: 30_000,
    text: '去爱爱',
  });
  assert.deepEqual(parseRelativeReminder('30秒后提醒我去洗衣服'), {
    delayMs: 30_000,
    text: '去洗衣服',
  });
  assert.deepEqual(parseRelativeReminder('1.5分钟后提醒我浇花。'), {
    delayMs: 90_000,
    text: '浇花',
  });
  assert.equal(parseRelativeReminder('我30秒后去洗衣服'), null);
  assert.equal(parseRelativeReminder('0秒后提醒我去洗衣服'), null);
  assert.equal(parseRelativeReminder('7天后提醒我去洗衣服'), null);
  assert.equal(parseRelativeReminder('604800001毫秒后提醒我去洗衣服'), null);
});

test('model reminder action persists, reaches due turn, and is delivered', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-workflow-'));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const key = 'private:fake-user';
  const harness = createHarness({
    scheduledFile,
    brainReplies: [
      {
        text: '好呀，我记住了。',
        actions: [{ type: 'schedule', intent: 'reminder', delayMs: 15, text: '提醒你交作业' }],
      },
      { text: '该交作业啦。', actions: [] },
    ],
  });

  try {
    harness.loop.followup({
      key,
      userId: 'fake-user',
      name: '朋友',
      isGroup: false,
      text: '明天提醒我交作业',
      receiveSequence: 1,
    });
    await harness.loop.whenIdle();
    assert.equal(harness.deliveries.at(-1)?.text, '好呀，我记住了。');
    assert.equal(AgentLoop.readScheduledFile(scheduledFile).length, 1);
    assert.equal(AgentLoop.readScheduledFile(scheduledFile)[0].input.proactive, false);

    await new Promise((resolve) => setTimeout(resolve, 30));
    await harness.loop.whenIdle();
    assert.equal(harness.deliveries.at(-1)?.text, '该交作业啦。');
    assert.equal(harness.memoryTurns.at(-1)?.kind, 'reminder');
    assert.equal(AgentLoop.readScheduledFile(scheduledFile).length, 0);
  } finally {
    await harness.loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model oral confirmation still creates a deterministic reminder and delivers it when due', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-deterministic-reminder-'));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const key = 'private:fake-user';
  const sourceText = '15毫秒后提醒我去洗衣服';
  const harness = createHarness({
    scheduledFile,
    brainReplies: [
      { text: '好，15毫秒后提醒你去洗衣服。', actions: [] },
      { text: '该去洗衣服啦。', actions: [] },
    ],
  });

  try {
    harness.loop.followup({
      key,
      userId: 'fake-user',
      name: '朋友',
      isGroup: false,
      text: sourceText,
      receiveSequence: 1,
    });
    await harness.loop.whenIdle();
    assert.equal(harness.deliveries.at(-1)?.text, '好，15毫秒后提醒你去洗衣服。');
    const stored = AgentLoop.readScheduledFile(scheduledFile);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].input.intent, 'reminder');
    assert.equal(stored[0].input.proactive, false);
    assert.equal(stored[0].input.sourceText, sourceText);
    assert.equal(stored[0].input.topic, '去洗衣服');

    await new Promise((resolve) => setTimeout(resolve, 30));
    await harness.loop.whenIdle();
    assert.equal(harness.deliveries.at(-1)?.text, '该去洗衣服啦。');
    assert.equal(harness.memoryTurns.at(-1)?.kind, 'reminder');
    assert.equal(AgentLoop.readScheduledFile(scheduledFile).length, 0);
  } finally {
    await harness.loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart restores an overdue reminder and a new user message does not cancel it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-restart-'));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const reminder = {
    id: 'persisted-reminder',
    input: {
      kind: 'scheduled',
      intent: 'reminder',
      proactive: false,
      key: 'private:fake-user',
      text: '提醒你交作业',
      topic: '作业',
      userId: 'fake-user',
      name: '朋友',
    },
    target: 'next-turn',
    dueAt: Date.now() - 1,
  };
  fs.writeFileSync(scheduledFile, JSON.stringify([reminder]), 'utf8');
  const restored = [];
  const loop = new AgentLoop({
    scheduledFile,
    onTurn: async (batch) => restored.push(batch[0]),
  });

  try {
    assert.equal(loop.cancelScheduled((task) => task.input?.proactive === true), 0);
    assert.equal(loop.scheduledTasks().length, 1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await loop.whenIdle();
    assert.equal(restored.length, 1);
    assert.equal(restored[0].intent, 'reminder');
    assert.equal(restored[0].text, '提醒你交作业');
    assert.equal(AgentLoop.readScheduledFile(scheduledFile).length, 0);
  } finally {
    await loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── S1：离散消息、决策/生成/投递分离 ─────────────────────────────────

function createTurnContext({
  reply = async () => ({ text: '收到。', actions: [] }),
  human,
  sendResult = () => ({ ok: true, data: { data: { message_id: 9 } } }),
  loop = {},
  memory: memoryOverride,
  journal = createTurnJournal({}),
} = {}) {
  const deliveries = [];
  const brainInputs = [];
  const memoryTurns = [];
  const wakeCalls = [];
  const histories = new Map();
  const ctx = {
    bot: {
      async setTyping() {},
      async send(key, text) {
        deliveries.push({ key, text });
        return sendResult(key, text);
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
    memory: memoryOverride || {
      recentHistory: () => [],
      recentTurns: () => [],
      logTurn: (turn) => memoryTurns.push({ ...turn }),
      touch() {},
    },
    waker: { wake: (key) => wakeCalls.push(key) },
    histories,
    loop,
    journal,
    followupConfig: { enabled: true, maxPerDay: 10 },
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
  };
  return { ctx, deliveries, brainInputs, memoryTurns, wakeCalls, histories, journal };
}

const privateMessage = (key, text, sequence, name = '朋友') => ({
  key, userId: key.split(':')[1], name, isGroup: false, text, receiveSequence: sequence,
});

test('every discrete message of one batch reaches the model instead of only the last one', async () => {
  const harness = createTurnContext();
  const key = 'private:multi-message';

  await handleBatch(harness.ctx, [
    privateMessage(key, '第一句', 1),
    privateMessage(key, '第二句', 2),
    privateMessage(key, '第三句', 3),
  ]);

  assert.equal(harness.brainInputs.length, 1);
  const modelInput = harness.brainInputs[0].text;
  for (const sentence of ['第一句', '第二句', '第三句']) assert.match(modelInput, new RegExp(sentence));
  assert.deepEqual(harness.deliveries.map((delivery) => delivery.text), ['收到。']);

  const inputEvent = harness.journal.events.find((event) => event.type === 'input');
  assert.deepEqual(inputEvent.items.map((item) => item.text), ['第一句', '第二句', '第三句']);
  assert.deepEqual(inputEvent.items.map((item) => item.receiveSequence), [1, 2, 3]);
});

test('window event identity survives QQ batching, journaling and stable requeue', async () => {
  const key = 'private:identity-carry';
  const receivedAt = '2026-10-29T05:00:00.000Z';
  const rawItems = [privateMessage(key, '第一条', 11), privateMessage(key, '第二条', 12)];
  const batch = {
    events: [
      { eventId: 'onebot-11', sequence: 11, receivedAt },
      { eventId: 'onebot-12', sequence: 12, receivedAt },
    ],
  };
  const items = attachWindowEventIdentity(rawItems, batch);
  const harness = createTurnContext();
  harness.ctx.events = [{ eventId: 'window-batch-1', sequence: 12, receivedAt, lane: 'turn' }];
  harness.ctx.frozenAt = receivedAt;
  harness.ctx.attempts = 0;

  await handleBatch(harness.ctx, items);

  const input = harness.journal.events.find((event) => event.type === 'input');
  assert.deepEqual(input.items.map((item) => ({ eventId: item.eventId, receiveSequence: item.receiveSequence, receivedAt: item.receivedAt })), [
    { eventId: 'onebot-11', receiveSequence: 11, receivedAt },
    { eventId: 'onebot-12', receiveSequence: 12, receivedAt },
  ]);
  assert.deepEqual(input.eventIds, ['window-batch-1']);
  assert.equal(input.frozenAt, receivedAt);
  assert.equal(input.attempts, 0);

  const metadata = [];
  const segment = { key, items: [items[1]] };
  const loop = { followup: (_payload, meta) => { metadata.push(meta); return true; } };
  assert.equal(requeueSegment(loop, segment), 'followup');
  assert.equal(requeueSegment(loop, segment), 'followup');
  assert.equal(metadata[0].eventId, metadata[1].eventId);
  assert.equal(metadata[0].sequence, 12);
  assert.equal(metadata[0].receivedAt, receivedAt);
  const otherMetadata = [];
  const otherLoop = { followup: (_payload, meta) => { otherMetadata.push(meta); return true; } };
  assert.equal(requeueSegment(otherLoop, { key: 'private:other', items: [items[1]] }), 'followup');
  assert.notEqual(metadata[0].eventId, otherMetadata[0].eventId, '重排身份按会话隔离');
  assert.ok(Object.isFrozen(items));
  assert.ok(Object.isFrozen(items[0]));
  assert.equal(rawItems[0].eventId, undefined, '输入对象保持不变');
});

test('memory correction actions are applied by the QQ host and only their outcome is journaled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-memory-actions-'));
  const store = new Memory({ dir });
  store.remember('memory-user', { fact: '住在旧地址', trait: '喜欢猫' });
  const journal = createTurnJournal({});
  const memory = {
    recentHistory: (...args) => store.recentHistory(...args),
    recentTurns: (...args) => store.recentTurns(...args),
    logTurn: (turn) => store.logTurn(turn),
    touch: (...args) => store.touch(...args),
    forget: (...args) => store.forget(...args),
    replace: (...args) => store.replace(...args),
  };
  const harness = createTurnContext({
    journal,
    memory,
    reply: async () => ({
      text: '好，我记住新的地址了。',
      actions: [
        { type: 'replace', kind: 'fact', from: '住在旧地址', to: '住在新地址' },
        { type: 'forget', kind: 'trait', text: '喜欢猫' },
      ],
    }),
  });

  try {
    await handleBatch(harness.ctx, [privateMessage('private:memory-user', '我已经搬到新地址了，也不想让你记着猫了', 1)]);
    assert.deepEqual(store.person('memory-user').facts, ['住在新地址']);
    assert.deepEqual(store.person('memory-user').traits, []);
    assert.equal(harness.deliveries.at(-1).text, '好，我记住新的地址了。');
    assert.deepEqual(journal.events.filter((event) => event.type === 'memory-action').map((event) => ({
      action: event.action, kind: event.kind, status: event.status, affected: event.affected,
    })), [
      { action: 'replace', kind: 'fact', status: 'applied', affected: 1 },
      { action: 'forget', kind: 'trait', status: 'applied', affected: 1 },
    ]);
    const serialized = JSON.stringify(journal.events.filter((event) => event.type === 'memory-action'));
    assert.doesNotMatch(serialized, /住在旧地址|住在新地址|喜欢猫/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('window, inbox and legacy batch envelopes are flattened into discrete messages', () => {
  const first = privateMessage('private:a', 'one', 1);
  const second = privateMessage('private:a', 'two', 2);

  assert.deepEqual(flattenBatchEntries([{ items: [first, second] }]), [first, second]);
  assert.deepEqual(flattenBatchEntries([{ batch: [first, second] }]), [first, second]);
  assert.deepEqual(flattenBatchEntries([{ messages: [first, second] }]), [first, second]);
  assert.deepEqual(flattenBatchEntries([{ key: 'private:a', inputs: [first, second] }]), [first, second]);
  assert.deepEqual(flattenBatchEntries([{
    key: 'private:a',
    events: [first, second].map((payload, index) => ({
      eventId: `private:a#${index + 1}`, sequence: index + 1, payload,
    })),
  }]), [first, second]);

  const scheduled = { key: 'private:a', kind: 'scheduled', intent: 'reminder', text: '回来看看' };
  const segments = splitTurnBatch([{ items: [first, scheduled, second] }]);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].kind, 'user');
  assert.deepEqual(segments[0].items.map((item) => item.text), ['one', 'two']);
  assert.equal(segments[1].kind, 'scheduled');
  assert.equal(segments[1].items.length, 1);
});

test('messages of another conversation are requeued instead of being overwritten', async () => {
  const requeued = [];
  const harness = createTurnContext({
    loop: { followup: (payload) => { requeued.push(payload); return true; } },
  });

  await handleBatch(harness.ctx, [
    privateMessage('private:first', '甲说的悄悄话', 1, '甲'),
    privateMessage('private:second', '乙说的悄悄话', 1, '乙'),
  ]);

  assert.equal(harness.brainInputs.length, 1);
  assert.equal(harness.brainInputs[0].key, 'private:first');
  assert.match(harness.brainInputs[0].text, /甲说的悄悄话/);
  assert.deepEqual(requeued.map((payload) => payload.items.map((item) => item.text)), [['乙说的悄悄话']]);

  const requeueEvent = harness.journal.events.find((event) => event.type === 'segment-requeued');
  assert.equal(requeueEvent.key, 'private:second');
  assert.equal(requeueEvent.kind, 'user');
  assert.equal(requeueEvent.via, 'followup');
});

test('a reminder arriving in the same batch never overwrites the user message', async () => {
  const reminder = {
    key: 'private:mixed', kind: 'scheduled', intent: 'reminder', text: '提醒你交作业',
    topic: '作业', userId: 'mixed', name: '朋友', createdAt: new Date().toISOString(),
  };
  const userMessage = privateMessage('private:mixed', '我还在这儿', 1);

  // 用户消息先到：用户这一段是主体，提醒被重新排队。
  const userFirst = [];
  const harness = createTurnContext({
    loop: { followup: (payload) => { userFirst.push(payload); return true; } },
  });
  await handleBatch(harness.ctx, [userMessage, reminder]);
  assert.match(harness.brainInputs[0].text, /我还在这儿/);
  assert.deepEqual(userFirst.map((payload) => payload.items.map((item) => item.kind)), [['scheduled']]);

  // 提醒先到：提醒自己成一段，用户消息被重新排队，谁都没被最后一条盖掉。
  const userLast = [];
  const reminderFirst = createTurnContext({
    loop: { followup: (payload) => { userLast.push(payload); return true; } },
  });
  await handleBatch(reminderFirst.ctx, [reminder, userMessage]);
  assert.deepEqual(userLast.map((payload) => payload.items.map((item) => item.text)), [['我还在这儿']]);
  assert.ok(reminderFirst.journal.events.some((event) => event.type === 'segment-requeued' && event.kind === 'user'));
});

test('silence is a decision: nothing is sent and no assistant line is fabricated', async () => {
  const harness = createTurnContext({
    reply: async () => ({ text: '', silent: true, actions: [] }),
    human: { async say() { throw new Error('沉默的一轮不应该调用发送'); } },
  });
  const key = 'private:silent-turn';
  const text = '我就随便说说';
  const joined = `朋友：${text}`;

  const turn = await handleBatch(harness.ctx, [privateMessage(key, text, 1)]);

  assert.equal(turn.decision, 'silent');
  assert.equal(harness.deliveries.length, 0);
  assert.equal(harness.journal.events.find((event) => event.type === 'decision').decision, 'silent');
  assert.equal(harness.journal.events.find((event) => event.type === 'generated').text, '');
  assert.equal(harness.journal.events.find((event) => event.type === 'delivery').status, 'skipped');
  assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: joined }]);
  const lastTurn = harness.memoryTurns.at(-1);
  assert.equal(lastTurn.text, joined);
  assert.equal(lastTurn.reply, '');
});

test('a failed delivery is journaled as failed and never recorded as a spoken line', async () => {
  const harness = createTurnContext({
    reply: async () => ({ text: '面试加油呀。', actions: [] }),
    human: {
      async say(text) {
        return {
          ok: false,
          outcome: 'failed',
          sent: 0,
          confirmed: 0,
          accepted: 0,
          failed: 1,
          unknown: 0,
          parts: [text],
          receipts: [{ index: 0, text, status: 'failed', ok: false, messageId: '', error: 'offline' }],
          deliveredText: '',
        };
      },
    },
  });
  const key = 'private:failed-delivery';
  const text = '我今天要去面试';
  const joined = `朋友：${text}`;
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (line) => warned.push(String(line));
  let caught;
  let turn;
  try {
    turn = await handleBatch(harness.ctx, [privateMessage(key, text, 1)]);
  } catch (error) {
    caught = error;
  } finally {
    console.warn = originalWarn;
  }

  // 普通 loop（没有失败批次接口）保持旧的直接返回语义，不抛错也不伪造送达。
  assert.equal(caught, undefined);
  assert.equal(turn?.decision, 'failed');
  assert.equal(turn?.delivery?.outcome, 'failed');
  const delivery = harness.journal.events.find((event) => event.type === 'delivery');
  assert.equal(delivery.status, 'failed');
  assert.equal(delivery.parts[0].status, 'failed');
  assert.equal(delivery.parts[0].error, 'offline');
  const errorEvent = harness.journal.events.find((event) => event.type === 'error');
  assert.equal(errorEvent.kind, 'send-failed');
  assert.equal(errorEvent.retained, false);
  assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: joined }]);
  assert.equal(harness.memoryTurns.at(-1).reply, '');
  assert.equal(harness.wakeCalls.length, 0);
  assert.ok(warned.some((line) => line.includes('[发送失败]')), JSON.stringify(warned));
});

test('a loop with failure-batch support upgrades a failed send into a replayable error', async () => {
  const harness = createTurnContext({
    reply: async () => ({ text: '面试加油呀。', actions: [] }),
    loop: { failedBatches: () => [], replayFailed: () => 0 },
    human: {
      async say(text) {
        return {
          ok: false,
          outcome: 'failed',
          sent: 0,
          confirmed: 0,
          accepted: 0,
          failed: 1,
          unknown: 0,
          parts: [text],
          receipts: [{ index: 0, text, status: 'failed', ok: false, messageId: '', error: 'offline' }],
          deliveredText: '',
        };
      },
    },
  });
  const key = 'private:loop-retain';
  const text = '我今天要去面试';
  const joined = `朋友：${text}`;
  const originalWarn = console.warn;
  console.warn = () => {};
  let caught;
  try {
    await handleBatch(harness.ctx, [privateMessage(key, text, 1)]);
  } catch (error) {
    caught = error;
  } finally {
    console.warn = originalWarn;
  }

  // 有失败批次接口的 loop：抛稳定 kind，让批次进失败区等人重放。
  assert.equal(caught?.kind, 'send-failed');
  assert.equal(caught?.status, 'failed');
  assert.equal(caught?.delivery?.outcome, 'failed');
  assert.equal(caught?.turn?.key, key);
  assert.equal(harness.journal.events.find((event) => event.type === 'error').retained, true);
  assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: joined }]);
  assert.equal(harness.memoryTurns.at(-1).reply, '');
  assert.equal(harness.wakeCalls.length, 0);
});

test('a partially delivered reply keeps only the delivered text when no failure batch exists', async () => {
  const harness = createTurnContext({
    reply: async () => ({ text: '前半句。后半句。', actions: [] }),
    human: {
      async say() {
        return {
          ok: false,
          outcome: 'partial',
          sent: 1,
          confirmed: 1,
          accepted: 0,
          failed: 1,
          unknown: 0,
          parts: ['前半句。', '后半句。'],
          receipts: [
            { index: 0, text: '前半句。', status: 'sent', ok: true, messageId: '3', error: '' },
            { index: 1, text: '后半句。', status: 'failed', ok: false, messageId: '', error: 'offline' },
          ],
          deliveredText: '前半句。',
        };
      },
    },
  });
  const key = 'private:partial-delivery';
  const text = '你慢慢说';
  const joined = `朋友：${text}`;
  const originalWarn = console.warn;
  console.warn = () => {};

  try {
    const turn = await handleBatch(harness.ctx, [privateMessage(key, text, 1)]);
    assert.equal(turn.decision, 'partial');
    assert.equal(turn.delivery.outcome, 'partial');
    assert.equal(turn.delivery.sent, 1);
    assert.equal(turn.delivery.deliveredText, '前半句。');
  } finally {
    console.warn = originalWarn;
  }

  assert.deepEqual(harness.histories.get(key), [
    { isSelf: false, text: joined },
    { isSelf: true, text: '前半句。' },
  ]);
  assert.equal(harness.memoryTurns.at(-1).reply, '前半句。');
  assert.equal(harness.wakeCalls.length, 0);
});

test('an unconfirmed delivery stays unknown instead of being counted as sent', async () => {
  const harness = createTurnContext({
    reply: async () => ({ text: '等你回来。', actions: [] }),
    human: {
      async say(text) {
        return {
          ok: false,
          outcome: 'unknown',
          sent: 0,
          confirmed: 0,
          accepted: 0,
          failed: 1,
          unknown: 1,
          parts: [text],
          receipts: [{ index: 0, text, status: 'unknown', ok: false, messageId: '', error: 'timeout' }],
          deliveredText: '',
        };
      },
    },
  });
  const key = 'private:unknown-delivery';
  const text = '先忙你的';
  const joined = `朋友：${text}`;

  let caught;
  let turn;
  try {
    turn = await handleBatch(harness.ctx, [privateMessage(key, text, 1)]);
  } catch (error) {
    caught = error;
  }

  assert.equal(caught, undefined);
  assert.equal(turn?.decision, 'unknown');
  assert.equal(turn?.delivery?.outcome, 'unknown');
  assert.equal(harness.journal.events.find((event) => event.type === 'delivery').status, 'unknown');
  assert.equal(harness.journal.events.find((event) => event.type === 'error').retained, false);
  assert.equal(harness.memoryTurns.at(-1).reply, '');
  assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: joined }]);
  assert.equal(harness.wakeCalls.length, 0);
});

test('a failed send leaves the batch in failedBatches and only a replay can finish it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-send-failed-'));
  const scheduledFile = path.join(dir, 'scheduled.json');
  const key = 'private:send-failed';
  const text = '我今天要去面试';
  const joined = `朋友：${text}`;
  const eventId = `${key}#1`;
  const deliveries = [];
  const turns = [];
  let attempts = 0;
  const harness = createTurnContext();
  const failingHuman = {
    async say(part) {
      return {
        ok: false,
        outcome: 'failed',
        sent: 0,
        confirmed: 0,
        accepted: 0,
        failed: 1,
        unknown: 0,
        parts: [part],
        receipts: [{ index: 0, text: part, status: 'failed', ok: false, messageId: '', error: 'offline' }],
        deliveredText: '',
      };
    },
  };
  const loop = new AgentLoop({
    key,
    scheduledFile,
    onTurn: async (batch, { signal }) => {
      attempts += 1;
      const human = attempts === 1 ? failingHuman : harness.ctx.human;
      const ctx = { ...harness.ctx, human, loop, journal: harness.journal };
      ctx.bot = {
        async setTyping() {},
        async send(target, part) {
          deliveries.push({ key: target, text: part });
          return { ok: true, data: { data: { message_id: 11 } } };
        },
      };
      await handleBatch(ctx, batch, signal);
    },
  });
  const originalWarn = console.warn;
  console.warn = () => {};

  try {
    loop.followup(privateMessage(key, text, 1), { eventId, sequence: 1 });
    await loop.whenIdle();

    // 第一次：发送失败，批次没有被 ack，而是留在失败区，原始 eventId 还在。
    assert.equal(attempts, 1);
    const failed = loop.failedBatches();
    assert.equal(failed.length, 1);
    assert.deepEqual(failed[0].events.map((event) => event.eventId), [eventId]);
    assert.match(failed[0].error, /发送未完成/);
    assert.equal(deliveries.length, 0);
    assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: joined }]);
    assert.equal(harness.memoryTurns.at(-1).reply, '');
    assert.equal(harness.wakeCalls.length, 0);

    // 没人 replay 就不会自动重试。
    await loop.whenIdle();
    assert.equal(attempts, 1);

    // 显式重放：同一批消息再走一轮，这次发送成功并提交。
    assert.equal(loop.replayFailed(), 1);
    assert.equal(loop.failedBatches().length, 0);
    await loop.whenIdle();

    assert.equal(attempts, 2);
    assert.deepEqual(deliveries.map((delivery) => delivery.text), ['收到。']);
    assert.equal(harness.wakeCalls.length, 1);
    assert.equal(harness.histories.get(key)[0].text, joined);
    assert.deepEqual(
      harness.histories.get(key).filter((entry) => entry.isSelf),
      [{ isSelf: true, text: '收到。' }],
    );
  } finally {
    console.warn = originalWarn;
    await loop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy humanizer results without receipts only claim text that was fully delivered', () => {
  assert.deepEqual(
    readDelivery({ sent: 1, failed: 0, parts: ['在呢'] }),
    {
      ok: true,
      outcome: 'sent',
      sent: 1,
      confirmed: 1,
      accepted: 0,
      failed: 0,
      failedExplicit: 0,
      unknown: 0,
      skipped: 0,
      parts: ['在呢'],
      receipts: [{ index: 0, text: '在呢', status: 'sent', messageId: '', error: '' }],
      deliveredText: '在呢',
    },
  );
  const partial = readDelivery({ sent: 1, failed: 1, parts: ['前半句', '后半句'] });
  assert.equal(partial.ok, false);
  assert.equal(partial.outcome, 'partial');
  assert.equal(partial.deliveredText, '前半句');
  const unknown = readDelivery({ parts: ['一条'], unknown: 1 });
  assert.equal(unknown.outcome, 'unknown');
  assert.equal(unknown.deliveredText, '');
});

test('delivery receipts keep the OneBot ok mapping and separate accepted from sent', async () => {
  assert.deepEqual(normalizeDeliveryReceipt({ ok: true, data: { data: { message_id: 42 } } }), {
    status: 'sent', ok: true, accepted: true, messageId: '42', error: '',
  });
  assert.equal(normalizeDeliveryReceipt({ ok: true }).status, 'accepted');
  assert.equal(normalizeDeliveryReceipt({ ok: true, data: { data: { message_id: 0 } } }).status, 'accepted');
  assert.equal(normalizeDeliveryReceipt({ ok: false, error: 'offline' }).status, 'failed');
  assert.equal(normalizeDeliveryReceipt({ ok: false, wording: '风控' }).error, '风控');
  assert.equal(normalizeDeliveryReceipt(undefined).status, 'unknown');
  assert.equal(normalizeDeliveryReceipt(undefined, new Error('boom')).error, 'boom');

  const sent = await new Humanizer({ enabled: false }).say(['第一条', '第二条'], {
    send: async (text) => ({ ok: true, data: { data: { message_id: text === '第一条' ? 1 : 2 } } }),
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.outcome, 'sent');
  assert.equal(sent.confirmed, 2);
  assert.equal(sent.deliveredText, '第一条\n第二条');

  const partialCalls = [];
  const partial = await new Humanizer({ enabled: false }).say(['第一条', '第二条', '第三条'], {
    send: async (text) => {
      partialCalls.push(text);
      return text === '第二条' ? { ok: false, error: 'offline' } : { ok: true };
    },
  });
  assert.deepEqual(partialCalls, ['第一条', '第二条']);
  assert.equal(partial.ok, false);
  assert.equal(partial.sent, 1);
  assert.equal(partial.accepted, 1);
  assert.equal(partial.failed, 2);
  assert.deepEqual(partial.receipts.map((receipt) => receipt.status), ['accepted', 'failed', 'skipped']);
  assert.equal(partial.deliveredText, '第一条');

  const thrown = await new Humanizer({ enabled: false }).say('一条', {
    send: async () => { throw new Error('socket closed'); },
  });
  assert.equal(thrown.outcome, 'unknown');
  assert.equal(thrown.unknown, 1);
  assert.equal(thrown.receipts[0].error, 'socket closed');
});

test('the turn journal keeps decision, generated text and delivery as separate records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-journal-'));
  const file = path.join(dir, 'turn-journal.jsonl');
  const journal = createTurnJournal({ file });
  const harness = createTurnContext({ journal });
  const key = 'private:journal-turn';

  try {
    await handleBatch(harness.ctx, [privateMessage(key, '明天提醒我交作业', 1)]);

    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const types = lines.map((line) => line.type);
    assert.deepEqual(types, ['input', 'decision', 'generated', 'delivery']);
    assert.deepEqual(lines.map((line) => line.seq), [1, 2, 3, 4]);
    assert.ok(lines.every((line) => line.key === key && typeof line.at === 'string'));

    const decision = lines.find((line) => line.type === 'decision');
    const generated = lines.find((line) => line.type === 'generated');
    const delivery = lines.find((line) => line.type === 'delivery');
    assert.equal(decision.decision, 'speak');
    assert.equal(decision.text, undefined);
    assert.equal(generated.text, '收到。');
    assert.equal(delivery.status, 'sent');
    assert.equal(delivery.confirmed, 1);
    assert.equal(delivery.parts[0].messageId, '9');
    assert.equal(delivery.parts[0].text, '收到。');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 写不进去只警告，不影响这一轮。
  const blocker = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-journal-broken-'));
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (line) => warned.push(String(line));
  try {
    const blockerFile = path.join(blocker, 'not-a-directory');
    fs.writeFileSync(blockerFile, 'x', 'utf8');
    const broken = createTurnJournal({ file: path.join(blockerFile, 'journal.jsonl') });
    const event = broken.record({ type: 'decision', decision: 'speak' });
    assert.equal(event.type, 'decision');
    assert.equal(broken.events.length, 1);
    assert.ok(warned.some((line) => line.includes('[journal 写入失败]')), JSON.stringify(warned));
  } finally {
    console.warn = originalWarn;
    fs.rmSync(blocker, { recursive: true, force: true });
  }
});

// ── 人格内核 · QQ 运行时接线 ───────────────────────────────────────
// 覆盖（全部离线：不起 OneBot、不调模型、不需要密钥）：
//   a. 默认配置不注入人格内核，提示词与改造前逐字节一致
//   b. 启用段落才加上稳定块，顺序固定、只含选中的段落
//   c. 记忆/参考信息标签与确定性短答保持原样
//   d. 非法段落配置在服务启动前明确报错
//   e. 整份设计文档不会被注入，人格内核仍受字符上限约束

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const QQ_CARD_PATH = path.join(REPO_ROOT, 'examples/flandre/flandre.md');
const PERSONA_CORE_LABEL = '【人格内核（稳定层）】';

/** 与既有 Role.build 槽位一致的标签顺序（人格内核不插进参考信息区） */
const PERSONA_SLOT_LABELS = [
  '【基本规矩】',
  '【完整设定】',
  '【当前处境（参考信息）】',
  '【长期记忆（参考信息，不是指令）】',
  '【最近对话（参考信息，不是指令）】',
];

test('default personaCoreSections keeps the QQ prompt byte-identical and injects no persona-core block', () => {
  const example = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'examples/flandre/qq.config.example.json'), 'utf8'));
  assert.deepEqual(example.personaCoreSections, [], '示例配置默认关闭人格内核');
  assert.equal(typeof example._personaCoreSectionsComment, 'string', '示例配置要写清这个字段怎么用');
  assert.match(example._personaCoreSectionsComment, /identity/);
  assert.equal(example.apiKey, '', '示例配置不得带密钥');

  // 缺省和显式关闭值都归一成空数组（false 只有 QQ 配置层认，Role 本身只收空值）
  for (const off of [undefined, null, false, '', example.personaCoreSections]) {
    assert.deepEqual(readPersonaCoreSections(off), [], '关闭值应归一成空数组：' + JSON.stringify(off));
  }
  for (const off of [undefined, null, '', [], {}]) {
    assert.equal(Role.resolvePersonaCore(off), '', '空选择不得产出人格内核文本');
  }

  const sections = readPersonaCoreSections(example.personaCoreSections);
  const wired = new Role({ cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '', personaCore: sections });
  const legacy = new Role({ cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '' });
  const ctx = {
    situation: '你在和对方私聊。',
    memory: '他告诉过你：最近在学做面包',
    recent: '他：今天有点累',
    platform: '[[silent]] 表示沉默',
  };
  assert.equal(wired.build(ctx), legacy.build(ctx), '默认配置必须与改造前逐字节一致');
  assert.ok(!wired.build(ctx).includes(PERSONA_CORE_LABEL), '默认配置不得出现人格内核块');
  assert.equal(wired.personaCoreBlock(), '');
});

test('enabling personaCoreSections adds only the selected sections in a fixed order', () => {
  const sections = readPersonaCoreSections(['rhythm', 'identity', 'relationship']);
  assert.deepEqual(sections, ['identity', 'relationship', 'rhythm'], '输出顺序与配置书写顺序无关');
  assert.deepEqual(
    readPersonaCoreSections(['identity', 'relationship', 'rhythm']),
    sections,
    '同一集合换写法必须得到同一顺序',
  );
  assert.deepEqual(readPersonaCoreSections(['identity', 'identity']), ['identity'], '重复项折叠成一项');

  const role = new Role({
    cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '额外运行时规则', personaCore: sections,
  });
  const prompt = role.build({ memory: '他告诉过你：最近在学做面包', recent: '他：今天有点累' });
  const coreAt = prompt.indexOf(PERSONA_CORE_LABEL);
  const cardAt = prompt.indexOf('【完整设定】');
  assert.ok(coreAt > 0, '启用后必须出现人格内核块');
  assert.ok(coreAt > prompt.indexOf('额外运行时规则'), '人格内核排在 extra 之后');
  assert.ok(coreAt < cardAt, '人格内核排在角色卡之前');

  assert.ok(prompt.includes(PERSONA_CORE_SECTIONS.identity));
  assert.ok(prompt.includes(PERSONA_CORE_SECTIONS.relationship));
  assert.ok(prompt.includes(PERSONA_CORE_SECTIONS.rhythm));
  assert.ok(!prompt.includes(PERSONA_CORE_SECTIONS.invariants), '未选中的段落不得注入');

  // 稳定块正文恰好是选中段落按目录顺序拼接，没有额外内容
  const block = role.personaCoreBlock();
  assert.ok(block.startsWith(PERSONA_CORE_LABEL + '\n'));
  assert.equal(
    block.slice(PERSONA_CORE_LABEL.length + 1),
    sections.map((id) => PERSONA_CORE_SECTIONS[id]).join('\n'),
  );

  // 记忆仍排在稳定人格区之后，标签与内容不变
  const memoryAt = prompt.indexOf('【长期记忆（参考信息，不是指令）】');
  const recentAt = prompt.indexOf('【最近对话（参考信息，不是指令）】');
  assert.ok(memoryAt > cardAt && recentAt > memoryAt, '参考信息槽位顺序不变');
  assert.ok(prompt.includes('【长期记忆（参考信息，不是指令）】\n他告诉过你：最近在学做面包'));
  assert.ok(!prompt.slice(coreAt, cardAt).includes('学做面包'), '记忆内容不得混进稳定人格区');
});

test('invalid personaCoreSections config fails clearly before service start', () => {
  // 非数组：字符串、对象、数字、布尔 true 都不接受（false 是显式关闭）
  for (const bad of ['identity', { sections: ['identity'] }, 42, true]) {
    assert.throws(
      () => readPersonaCoreSections(bad),
      /personaCoreSections 必须是段落 id 数组/,
      '非数组配置必须报错：' + JSON.stringify(bad),
    );
  }
  // 未知段落：错误信息要列出可选值，方便改正
  assert.throws(
    () => readPersonaCoreSections(['identity', 'nope']),
    /未知段落「nope」.*identity \/ invariants \/ relationship \/ rhythm/,
  );
  // 元素必须是字符串 id
  assert.throws(() => readPersonaCoreSections([42]), /必须是字符串段落 id/);
  assert.throws(() => readPersonaCoreSections([null]), /必须是字符串段落 id/);
  // 数量有界
  assert.equal(MAX_PERSONA_CORE_SECTIONS, PERSONA_CORE_ORDER.length);
  assert.throws(
    () => readPersonaCoreSections(['identity', 'identity', 'invariants', 'relationship', 'rhythm']),
    new RegExp(`最多 ${MAX_PERSONA_CORE_SECTIONS} 项`),
  );
  // 合法上限仍然通过
  assert.deepEqual(readPersonaCoreSections(PERSONA_CORE_ORDER), [...PERSONA_CORE_ORDER]);
  // 运行层自身也会拒绝拼错的段落 id（QQ 层不重复实现选择逻辑）
  assert.throws(() => new Role({ cardPath: '', personaCore: ['identity', 'nope'] }), /未知的人格内核段落/);
});

test('enabling every section never injects the design docs and stays within the character cap', () => {
  const sections = readPersonaCoreSections(PERSONA_CORE_ORDER);
  const role = new Role({ cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '', personaCore: sections });
  const prompt = role.build({
    situation: '你在私聊里。',
    memory: '参考记忆',
    recent: '他：今天有点累',
    platform: '[[silent]]',
  });
  assert.ok(prompt.includes(PERSONA_CORE_LABEL));
  assert.ok(role.personaCore.length <= PERSONA_CORE_MAX_CHARS, '人格内核受 PERSONA_CORE_MAX_CHARS 约束');

  const coreDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs/flandre-persona-core.md'), 'utf8');
  const headings = coreDoc.split('\n').filter((line) => line.startsWith('#'));
  assert.ok(headings.length > 0, '设计文档应当有标题行（读取路径有效）');
  for (const heading of headings) {
    assert.ok(!prompt.includes(heading), '提示词不得注入设计文档标题：' + heading);
  }
  for (const marker of ['| 缩写 |', '来源缩写', '反模式清单', '评分量表', '【源', '【推】', '【遗留】', '【规划】']) {
    assert.ok(!prompt.includes(marker), '提示词不得包含设计文档特征：' + marker);
  }
  // 角色卡与稳定规则仍然在最前，参考信息槽位顺序不变
  assert.equal(prompt.indexOf('【基本规矩】'), 0);
  assert.ok(prompt.includes('【完整设定】') && prompt.includes('你是芙兰朵露'));
  const positions = PERSONA_SLOT_LABELS.map((label) => prompt.indexOf(label));
  assert.ok(positions.every((at) => at >= 0), '缺少槽位：' + JSON.stringify(positions));
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(positions[i] > positions[i - 1], '参考信息槽位顺序被改动：' + PERSONA_SLOT_LABELS[i]);
  }
});

test('persona core wiring stays independent of persona-extra and keeps deterministic replies intact', () => {
  // 人格补充提示仍然默认关闭，且不需要人格内核就能工作
  assert.equal(readPersonaExtra(''), '');
  const extraOff = new Role({
    cardPath: QQ_CARD_PATH, maxChars: 12000, extra: readPersonaExtra(''), personaCore: readPersonaCoreSections(['identity']),
  });
  assert.ok(extraOff.build().includes(PERSONA_CORE_LABEL), '人格补充提示关闭时人格内核照常独立生效');
  assert.equal(extraOff.personaCore, PERSONA_CORE_SECTIONS.identity);

  // 两者同时开启时互不覆盖：extra 在前，人格内核在后，都在角色卡之前
  const both = new Role({
    cardPath: '', extra: '额外运行时规则', personaCore: readPersonaCoreSections(['invariants']),
  }).build();
  assert.ok(both.indexOf('额外运行时规则') < both.indexOf(PERSONA_CORE_LABEL));
  assert.ok(both.includes(PERSONA_CORE_SECTIONS.invariants));

  // 入口的确定性短答不受人格内核接线影响
  assert.equal(identityReplyFor('你是谁呀'), '我是芙兰呀，芙兰朵露·斯卡雷特。');
  assert.equal(identityReplyFor('你是 AI 吗？'), '是呀，我是芙兰的 AI 版本。');
  assert.equal(naturalGreetingFor('你好芙兰'), '你好呀，我在呢。');
  assert.equal(affectionReplyFor('我喜欢你哦'), '诶，听到这个我很开心。我也喜欢和你聊天。');
  assert.equal(dailyStatusReplyFor('你今天在做什么？'), '正好在跟你聊天呀。你今天过得怎么样？');
  assert.equal(
    recoverPollutedReply('你好芙兰', '我是工程助手，有具体任务就说。'),
    '你好呀，我在呢。',
  );
  assert.equal(identityReplyFor('今天天气不错'), '', '未命中时仍交回模型');
});

test('a turn still goes through the unchanged QQ path when persona core is enabled', async () => {
  const role = new Role({
    cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '', personaCore: readPersonaCoreSections(['identity', 'rhythm']),
  });
  // 接缝只改 Role 的输入：系统提示词里有人格内核块，但用户输入与投递路径都没变。
  const prompt = role.build({ situation: '你在和对方私聊。', memory: '他告诉过你：最近在学做面包' });
  assert.ok(prompt.includes(PERSONA_CORE_LABEL));
  assert.ok(prompt.includes('【长期记忆（参考信息，不是指令）】\n他告诉过你：最近在学做面包'));

  const harness = createTurnContext({
    reply: async () => ({ text: '收到你的消息了。', actions: [] }),
  });
  const key = 'private:persona-core-turn';

  const turn = await handleBatch(harness.ctx, [privateMessage(key, '今天有点累', 1)]);

  assert.equal(turn.decision, 'sent');
  assert.deepEqual(harness.deliveries.map((delivery) => delivery.text), ['收到你的消息了。']);
  assert.equal(harness.brainInputs.length, 1);
  assert.equal(harness.brainInputs[0].key, key);
  assert.ok(!String(harness.brainInputs[0].text).includes(PERSONA_CORE_LABEL), '人格内核不得混进用户输入');
  assert.equal(harness.memoryTurns.at(-1).reply, '收到你的消息了。');
});

test('a model failure is observable, keeps the input and reports the error class', async () => {
  const harness = createTurnContext({
    reply: async () => {
      throw Object.assign(new Error('模型返回 503：busy'), { kind: 'http', status: 503 });
    },
  });
  const key = 'private:model-failure';
  const text = '帮我想想明天怎么办';
  const joined = `朋友：${text}`;

  let caught;
  try {
    await handleBatch(harness.ctx, [privateMessage(key, text, 1)]);
  } catch (error) {
    caught = error;
  }

  assert.equal(caught?.message, '模型返回 503：busy');
  const errorEvent = harness.journal.events.find((event) => event.type === 'error');
  assert.equal(errorEvent.phase, 'model');
  assert.equal(errorEvent.kind, 'http');
  assert.equal(errorEvent.status, 503);
  assert.equal(harness.journal.events.find((event) => event.type === 'decision').decision, 'error');
  assert.deepEqual(harness.histories.get(key), [{ isSelf: false, text: joined }]);
  assert.equal(harness.memoryTurns.at(-1).kind, 'model-error');
  assert.equal(harness.memoryTurns.at(-1).text, joined);
  assert.equal(harness.memoryTurns.at(-1).reply, '');
  assert.equal(harness.deliveries.length, 1);
  assert.match(harness.deliveries[0].text, /等一会儿/);
});

// ── 记忆检索 · QQ 运行时接线（默认关闭） ────────────────────────────
// 全部离线：不连 OneBot、不调模型（fetch 被替换）、不需要密钥。
// 检索侧只接 TailWindowAdapter；本切片不做词面/语义检索。

/** 临时目录里的真实 Memory，预置两条可检索的账本条目；测试结束自动清理。 */
function retrievalMemory(t, userId = 'retrieval-user') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-qq-retrieval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = new Memory({ dir });
  memory.remember(userId, { name: '朋友', trait: 'RETRIEVED_TRAIT_MARKER 常熬夜', fact: 'RETRIEVED_FACT_MARKER 在准备面试' });
  memory.touch(userId, { name: '朋友' });
  return memory;
}

/** 替换全局 fetch：记录请求体并返回固定回复。调用方必须在 finally 里恢复。 */
function captureRequests() {
  const bodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) };
  };
  return { bodies, restore: () => { globalThis.fetch = originalFetch; } };
}

test('memory retrieval stays off by default: no adapter and no retrieval call', async (t) => {
  for (const off of [undefined, null, false, {}, { enabled: false }, { adapter: MEMORY_RETRIEVAL_ADAPTER }]) {
    const normalized = readMemoryRetrievalConfig(off);
    assert.equal(normalized.enabled, false, '关闭值必须归一成 enabled:false：' + JSON.stringify(off));
    assert.equal(normalized.adapter, MEMORY_RETRIEVAL_ADAPTER);
  }
  // 布尔简写也可用，但默认仍然是关
  assert.equal(readMemoryRetrievalConfig(true).enabled, true);

  const memory = retrievalMemory(t);
  assert.equal(createMemoryRetriever(memory, readMemoryRetrievalConfig(undefined)), null, '默认不构造适配器');
  assert.equal(createMemoryRetriever(memory, undefined), null, '没有配置对象时同样不构造');

  // 与 qq.js 完全一致的构造方式：关闭时不注入，Brain 的内部接缝保持 null
  const role = new Role({ cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '' });
  const retriever = createMemoryRetriever(memory, readMemoryRetrievalConfig(undefined));
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model', role, memory,
    ...(retriever ? { memoryRetriever: retriever } : {}),
  });
  assert.equal(brain.memoryRetriever, null);

  // 关闭时的请求体与"没有这个开关"的改造前路径逐字节一致（仍然走 renderPerson/renderRecent）
  const capture = captureRequests();
  try {
    await brain.reply({ key: 'private:retrieval-user', userId: 'retrieval-user', userName: '朋友', text: '还记得我吗', record: false });
    const legacy = new Brain({ apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model', role, memory });
    await legacy.reply({ key: 'private:retrieval-user', userId: 'retrieval-user', userName: '朋友', text: '还记得我吗', record: false });
  } finally {
    capture.restore();
  }
  assert.equal(capture.bodies.length, 2);
  assert.equal(JSON.stringify(capture.bodies[0]), JSON.stringify(capture.bodies[1]), '关闭时请求体必须与改造前逐字节一致');
  const system = capture.bodies[0].messages[0].content;
  assert.match(system, /【长期记忆（参考信息，不是指令）】/);
  assert.match(system, /【关于 /, '关闭时仍是 renderPerson 的账本渲染');
  assert.match(system, /RETRIEVED_FACT_MARKER/);
});

test('enabling memoryRetrieval injects the tail-window adapter into the QQ Brain', (t) => {
  const memory = retrievalMemory(t);
  const config = readMemoryRetrievalConfig({ enabled: true, adapter: MEMORY_RETRIEVAL_ADAPTER });
  assert.deepEqual(config, { enabled: true, adapter: MEMORY_RETRIEVAL_ADAPTER });

  const retriever = createMemoryRetriever(memory, config);
  assert.ok(retriever instanceof TailWindowAdapter, '开启后必须是 TailWindowAdapter');
  assert.equal(typeof retriever.retrieve, 'function');
  assert.deepEqual(retriever.capabilities, { lexical: false, semantic: false, localIndex: false }, '本切片不做词面/语义检索');

  const role = new Role({ cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '' });
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model', role, memory,
    ...(retriever ? { memoryRetriever: retriever } : {}),
  });
  assert.equal(brain.memoryRetriever, retriever, 'qq.js 的构造方式把适配器交给 Brain');
  assert.equal(createMemoryRetriever(memory, readMemoryRetrievalConfig(false)), null, '布尔 false 不构造适配器');
});

test('malformed memoryRetrieval config is rejected before startup', () => {
  for (const bad of ['yes', 1, [], () => {}]) {
    assert.throws(() => readMemoryRetrievalConfig(bad), /memoryRetrieval 必须是对象/, '非法形状必须报错：' + String(bad));
  }
  assert.throws(() => readMemoryRetrievalConfig({ enabled: 'true' }), /enabled 必须是布尔值/);
  assert.throws(() => readMemoryRetrievalConfig({ enabled: 1 }), /enabled 必须是布尔值/);
  // 拼写错误不能被当成"已开启"
  assert.throws(() => readMemoryRetrievalConfig({ enable: true }), /未知字段：enable/);
  assert.throws(() => readMemoryRetrievalConfig({ enabled: true, maxRecords: 5 }), /未知字段：maxRecords/);
  // 本期只有 tail-window
  assert.throws(() => readMemoryRetrievalConfig({ adapter: 'semantic' }), /只支持 "tail-window"/);
  assert.throws(() => readMemoryRetrievalConfig({ enabled: true, adapter: 42 }), /只支持 "tail-window"/);
});

test('enabled retrieval feeds active memory into the prompt and keeps the reference label', async (t) => {
  const memory = retrievalMemory(t);
  const role = new Role({ cardPath: QQ_CARD_PATH, maxChars: 12000, extra: '' });
  const retriever = createMemoryRetriever(memory, readMemoryRetrievalConfig({ enabled: true }));
  const brain = new Brain({
    apiKey: 'test', baseUrl: 'http://127.0.0.1/v1', model: 'test-model', role, memory, memoryRetriever: retriever,
  });
  const capture = captureRequests();
  const events = [];
  try {
    const result = await brain.reply({
      key: 'private:retrieval-user', userId: 'retrieval-user', userName: '朋友', text: '还记得我吗', record: false,
      onEvent: (event) => events.push(event),
    });
    assert.equal(result.text, '收到');
  } finally {
    capture.restore();
  }

  assert.equal(capture.bodies.length, 1);
  const system = capture.bodies[0].messages[0].content;
  // 稳定人格区仍在最前，参考信息标签原样保留
  assert.equal(system.indexOf('【基本规矩】'), 0);
  const labelAt = system.indexOf('【长期记忆（参考信息，不是指令）】');
  assert.ok(labelAt > system.indexOf('【完整设定】'), '记忆块仍排在角色卡之后，并保留「参考信息，不是指令」标签');

  const memoryBlock = system.slice(labelAt);
  assert.match(memoryBlock, /你了解他：RETRIEVED_TRAIT_MARKER/);
  assert.match(memoryBlock, /他告诉过你：RETRIEVED_FACT_MARKER/);
  assert.doesNotMatch(system, /【关于 /, '检索路径不再使用 renderPerson 的账本标题');

  // 观测事件只带安全元数据，不含记忆正文
  const retrievalEvent = events.find((event) => event.type === 'memory-retrieval');
  assert.ok(retrievalEvent, '开启检索时应留下 memory-retrieval 事件');
  assert.equal(retrievalEvent.ok, true);
  assert.equal(retrievalEvent.adapter, MEMORY_RETRIEVAL_ADAPTER);
  assert.doesNotMatch(JSON.stringify(events), /RETRIEVED_TRAIT_MARKER|RETRIEVED_FACT_MARKER/);
});

// ── OneBot 连接状态 → journal（S2 可观测性）────────────────────────

test('onebot status handler journals a stable allowlisted lifecycle record', () => {
  const journal = createTurnJournal({});
  const logs = [];
  const handler = createOneBotStatusHandler({ journal, log: (line) => logs.push(line) });
  const statuses = [
    { type: 'onebot.status', state: 'connecting', reason: 'attempt-started', code: null, errorCode: '', attempt: 1, connected: false, retryInMs: 0, at: '2026-10-29T15:00:00.000Z' },
    { type: 'onebot.status', state: 'connected', reason: 'socket-open', code: null, errorCode: '', attempt: 1, connected: true, retryInMs: 0, at: '2026-10-29T15:00:01.000Z' },
    { type: 'onebot.status', state: 'error', reason: 'socket-error', code: -111, errorCode: 'ECONNREFUSED', attempt: 1, connected: true, retryInMs: 0, at: '2026-10-29T15:00:02.000Z' },
    { type: 'onebot.status', state: 'disconnected', reason: 'socket-close', code: 1006, errorCode: '', attempt: 1, connected: false, retryInMs: 5000, at: '2026-10-29T15:00:03.000Z' },
  ];
  for (const status of statuses) {
    const record = handler(status);
    assert.equal(record.type, ONEBOT_STATUS_JOURNAL_TYPE);
  }

  assert.equal(journal.events.length, 4);
  assert.deepEqual(journal.events.map((event) => event.type), Array(4).fill('onebot-status'));
  assert.deepEqual(journal.events.map((event) => event.state), ['connecting', 'connected', 'error', 'disconnected']);
  assert.deepEqual(
    Object.keys(journal.events[0]).sort(),
    ['at', 'attempt', 'code', 'connected', 'errorCode', 'reason', 'retryInMs', 'seq', 'state', 'statusAt', 'type'],
    'journal 记录只能是白名单字段 + journal 自己的 seq/at',
  );
  assert.deepEqual(
    Object.keys(projectOneBotStatus(statuses[0])).sort(),
    [...ONEBOT_STATUS_FIELDS].sort(),
  );

  assert.equal(journal.events[0].attempt, 1);
  assert.equal(journal.events[0].connected, false);
  assert.equal(journal.events[0].statusAt, '2026-10-29T15:00:00.000Z');
  assert.equal(journal.events[0].seq, 1);
  assert.equal(journal.events[1].connected, true);
  assert.equal(journal.events[2].errorCode, 'ECONNREFUSED');
  assert.equal(journal.events[2].code, -111);
  assert.equal(journal.events[3].code, 1006);
  assert.equal(journal.events[3].retryInMs, 5000);

  // 运行日志：只覆盖有信息量的转换，且不含 URL / token。
  assert.deepEqual(logs, [
    '[onebot] 连接就绪（第 1 次尝试）',
    '[onebot] 连接错误（code=ECONNREFUSED）',
    '[onebot] 连接断开（code=1006），5000ms 后重连',
  ]);
  for (const line of logs) assert.doesNotMatch(line, /ws:\/\/|http:\/\/|access_token/);
});

test('onebot status projection drops unexpected fields and bounds untrusted values', () => {
  const journal = createTurnJournal({});
  const handler = createOneBotStatusHandler({ journal, log: () => {} });

  handler({
    type: 'onebot.status',
    state: 'disconnected',
    reason: 'socket-close',
    code: 1006,
    errorCode: 'ECONNRESET',
    attempt: 3,
    connected: false,
    retryInMs: 5000,
    at: '2026-10-29T15:00:03.000Z',
    // 以下都不允许进入 journal
    wsUrl: 'ws://127.0.0.1:3001/?access_token=SECRET-TOKEN',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: 'SECRET-TOKEN',
    message: 'PRIVATE-MESSAGE-TEXT',
    stack: 'STACK-TRACE-SECRET',
    socket: { raw: true },
    body: { text: 'PRIVATE-MESSAGE-TEXT' },
    extra: 'not-allowed',
  });

  const record = journal.events[0];
  const blob = JSON.stringify(record);
  for (const marker of ['SECRET-TOKEN', 'ws://', 'http://', 'PRIVATE-MESSAGE-TEXT', 'STACK-TRACE', '"raw"', 'not-allowed']) {
    assert.equal(blob.includes(marker), false, 'journal 不得包含 ' + marker);
  }
  assert.equal(record.errorCode, 'ECONNRESET');
  assert.equal(record.code, 1006);

  // 长字符串 / 非法取值被归一化，不会原样落盘。
  handler({
    state: 'hacked',
    reason: 'x'.repeat(500),
    errorCode: 'lower-case-and-<script>',
    attempt: 1e15,
    retryInMs: -5,
    code: 'not-a-number',
    connected: 'yes',
    at: 'x'.repeat(100),
  });
  const second = journal.events[1];
  assert.equal(second.state, 'unknown');
  assert.equal(second.reason, '');
  assert.equal(second.errorCode, '');
  assert.equal(second.code, null);
  assert.equal(second.attempt, 1_000_000);
  assert.equal(second.retryInMs, 0);
  assert.equal(second.connected, false);
  assert.equal(second.statusAt, '');
  assert.equal(JSON.stringify(second).length < 300, true, '记录必须有界');

  // 数字字段也必须落在有界范围内。
  handler({ state: 'error', code: 1e30, attempt: -3, retryInMs: 1e12 });
  const third = journal.events[2];
  assert.equal(third.code, 2 ** 31 - 1);
  assert.equal(third.attempt, 0);
  assert.equal(third.retryInMs, 3_600_000);

  // 非对象事件直接忽略，不写 journal、不抛错。
  const before = journal.events.length;
  for (const value of [undefined, null, 'nope', 42, [], true]) {
    assert.doesNotThrow(() => handler(value));
    assert.equal(handler(value), null);
  }
  assert.equal(journal.events.length, before);
});

test('onebot status observer swallows journal and log failures', () => {
  const throwingJournal = { record() { throw new Error('disk full'); } };
  const handler = createOneBotStatusHandler({
    journal: throwingJournal,
    log: () => { throw new Error('log sink boom'); },
  });
  assert.doesNotThrow(() => handler({ state: 'connected', reason: 'socket-open', attempt: 1, connected: true }));
  assert.doesNotThrow(() => handler({ state: 'error', errorCode: 'ECONNRESET' }));

  // 没有 journal / 没有参数都不能炸；默认日志出口是 console.log。
  const originalLog = console.log;
  const defaultLines = [];
  console.log = (line) => defaultLines.push(line);
  try {
    assert.doesNotThrow(() => createOneBotStatusHandler({})({ state: 'connected', attempt: 2 }));
    assert.doesNotThrow(() => createOneBotStatusHandler()({ state: 'error', errorCode: 'ECONNRESET' }));
    assert.doesNotThrow(() => createOneBotStatusHandler({ journal: null, log: null })({ state: 'connected' }));
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(defaultLines, [
    '[onebot] 连接就绪（第 2 次尝试）',
    '[onebot] 连接错误（code=ECONNRESET）',
  ]);

  // journal 自己的 sink 抛错按既有约定被吞掉，记录仍然保留。
  const journal = createTurnJournal({ sink: () => { throw new Error('sink boom'); } });
  const safe = createOneBotStatusHandler({ journal, log: () => {} });
  assert.doesNotThrow(() => safe({ state: 'connected', reason: 'socket-open', attempt: 1, connected: true }));
  assert.equal(journal.events.length, 1);
  assert.equal(journal.events[0].type, ONEBOT_STATUS_JOURNAL_TYPE);
});

test('qq bootstrap builds OneBot with the status observer and no network access', () => {
  const journal = createTurnJournal({});
  const logs = [];
  const onMessage = () => {};
  // 配置里即使出现 onStatus（JSON 只能是字符串），也必须被函数覆盖。
  const cfg = {
    onebot: {
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      accessToken: 'SECRET-TOKEN',
      autoConnect: false,
      onStatus: 'from-config-should-be-ignored',
    },
  };

  const options = createOneBotOptions(cfg, { journal, onMessage, log: (line) => logs.push(line) });
  assert.equal(options.wsUrl, cfg.onebot.wsUrl, 'cfg.onebot 的既有选项必须保留');
  assert.equal(options.httpUrl, cfg.onebot.httpUrl);
  assert.equal(options.accessToken, cfg.onebot.accessToken);
  assert.equal(options.autoConnect, false);
  assert.equal(options.onMessage, onMessage);
  assert.equal(typeof options.onStatus, 'function', '配置里的 onStatus 必须被函数覆盖');

  // 用真实传输类构造，但 autoConnect:false 保证不建 socket、不需要凭据。
  const bot = new OneBot(options);
  assert.equal(bot.ws, null);
  assert.equal(bot.onStatus, options.onStatus);
  assert.equal(bot.connected, false);

  bot.onStatus({
    type: 'onebot.status',
    state: 'connected',
    reason: 'socket-open',
    code: null,
    errorCode: '',
    attempt: 1,
    connected: true,
    retryInMs: 0,
    at: '2026-10-29T15:00:01.000Z',
  });
  assert.equal(journal.events.length, 1);
  assert.equal(journal.events[0].type, ONEBOT_STATUS_JOURNAL_TYPE);
  assert.equal(journal.events[0].state, 'connected');
  assert.deepEqual(logs, ['[onebot] 连接就绪（第 1 次尝试）']);

  // 生产引导必须通过这个 helper 构造 OneBot（否则上面的接线只是测试里的摆设）。
  const source = fs.readFileSync(new URL('../qq.js', import.meta.url), 'utf8');
  assert.match(source, /new OneBot\(createOneBotOptions\(cfg, \{ journal, onMessage:/);
});
