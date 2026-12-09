import test from 'node:test';
import assert from 'node:assert/strict';
import { ConversationWindow } from '../src/conversation-window.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('同一会话连续三条消息全部保留，并各自带上事件身份', async () => {
  const flushes = [];
  const window = new ConversationWindow({
    windowMs: 20,
    maxItems: 12,
    onFlush: async (items, batch) => { flushes.push({ items, batch }); },
  });
  const key = 'private:window-one';
  window.push(key, { key, text: '第一句', receiveSequence: 11 }, { eligible: true });
  window.push(key, { key, text: '第二句', receiveSequence: 12 }, { eligible: true });
  window.push(key, { key, text: '第三句', receiveSequence: 13 }, { eligible: true });

  assert.equal(window.pending(key), 3);
  await sleep(40);
  await window.close();

  assert.equal(flushes.length, 1);
  assert.deepEqual(flushes[0].items.map((item) => item.text), ['第一句', '第二句', '第三句']);
  const events = flushes[0].batch.events;
  assert.deepEqual(events.map((event) => event.eventId), [
    'private:window-one#11', 'private:window-one#12', 'private:window-one#13',
  ]);
  assert.deepEqual(events.map((event) => event.sequence), [11, 12, 13]);
  for (const event of events) assert.match(event.receivedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(flushes[0].batch.batchId, /^private:window-one:w\d+$/);
  assert.equal(window.pending(key), 0);
});

test('重复投递的同一条消息只进入窗口一次', async () => {
  const flushes = [];
  const duplicates = [];
  const window = new ConversationWindow({
    windowMs: 10,
    onFlush: async (items) => { flushes.push(items.map((item) => item.text)); },
    onDuplicate: (identity) => duplicates.push(identity.eventId),
  });
  window.push('group:dup', { text: '在吗', receiveSequence: 5 }, { eligible: true });
  window.push('group:dup', { text: '在吗', receiveSequence: 5 }, { eligible: true });
  window.push('group:dup', { text: '带显式 id', eventId: 'dup-event' }, { eligible: true });
  window.push('group:dup', { text: '带显式 id', eventId: 'dup-event' }, { eligible: true });

  assert.equal(window.pending('group:dup'), 2);
  await sleep(30);
  await window.close();

  assert.deepEqual(flushes, [['在吗', '带显式 id']]);
  assert.deepEqual(duplicates, ['group:dup#5', 'dup-event']);
});

test('上一批处理期间到达的消息进入下一批，既不丢失也不并进当前批', async () => {
  const flushes = [];
  const window = new ConversationWindow({
    windowMs: 10,
    onFlush: async (items) => {
      flushes.push(items.map((item) => item.text));
      if (items[0].text === '第一批-1') {
        window.push('private:next-batch', { text: '第二批-1', receiveSequence: 3 }, { eligible: true });
        window.push('private:next-batch', { text: '第二批-2', receiveSequence: 4 }, { eligible: true });
      }
    },
  });
  window.push('private:next-batch', { text: '第一批-1', receiveSequence: 1 }, { eligible: true });
  window.push('private:next-batch', { text: '第一批-2', receiveSequence: 2 }, { eligible: true });

  await sleep(40);
  await window.close();

  assert.deepEqual(flushes, [['第一批-1', '第一批-2'], ['第二批-1', '第二批-2']]);
});

test('同一会话串行：上一批没处理完不会并发进入下一批', async () => {
  const order = [];
  let running = 0;
  let maxConcurrent = 0;
  const window = new ConversationWindow({
    windowMs: 5,
    maxItems: 1,
    onFlush: async (items) => {
      running += 1;
      maxConcurrent = Math.max(maxConcurrent, running);
      const label = items[0].text;
      order.push(`start:${label}`);
      await sleep(10);
      order.push(`end:${label}`);
      running -= 1;
    },
  });
  window.push('serial:one', { text: 'a', receiveSequence: 1 }, { eligible: true });
  window.push('serial:one', { text: 'b', receiveSequence: 2 }, { eligible: true });
  window.push('serial:one', { text: 'c', receiveSequence: 3 }, { eligible: true });

  await sleep(90);
  await window.close();

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
});

test('未命中唤醒条件的窗口仍然保留消息，只是走 onIgnore', async () => {
  const ignored = [];
  const window = new ConversationWindow({
    windowMs: 10,
    onFlush: async () => { assert.fail('不该调用 onFlush'); },
    onIgnore: async (items, batch) => { ignored.push({ count: items.length, batchId: batch.batchId }); },
  });
  window.push('group:quiet', { text: '普通闲聊', receiveSequence: 1 });
  window.push('group:quiet', { text: '还在闲聊', receiveSequence: 2 });

  await sleep(30);
  await window.close();

  assert.equal(ignored.length, 1);
  assert.equal(ignored[0].count, 2);
  assert.match(ignored[0].batchId, /^group:quiet:w\d+$/);
});

test('冻结批次不可变：批次、事件身份和原文列表都冻结，晚到的消息只进下一批', async () => {
  const flushes = [];
  const window = new ConversationWindow({
    windowMs: 1,
    onFlush: async (items, batch) => {
      flushes.push({ items, batch });
      // 处理这一批的时候用户又说话了：只能进下一批，不能改写这一批
      window.push('private:frozen', { text: '晚到的', receiveSequence: 2 }, { eligible: true });
      await sleep(5);
    },
  });
  window.push('private:frozen', { text: '第一批', receiveSequence: 1 }, { eligible: true });

  await sleep(40);
  await window.close();

  assert.equal(flushes.length, 2);
  const [first, second] = flushes;
  assert.ok(Object.isFrozen(first.batch), '批次信封要冻结');
  assert.ok(Object.isFrozen(first.batch.events), '批次事件列表要冻结');
  assert.ok(first.batch.events.every((event) => Object.isFrozen(event)), '每条事件身份要冻结');
  assert.ok(Object.isFrozen(first.items), '交给上层的原文列表要冻结');
  assert.equal(first.batch.events.length, 1);
  assert.deepEqual(first.items.map((item) => item.text), ['第一批']);
  assert.deepEqual(second.items.map((item) => item.text), ['晚到的']);
  assert.deepEqual(second.batch.events.map((event) => event.eventId), ['private:frozen#2']);

  // 冻结之后调用方改不动已经交出的上下文，也不会波及窗口内部状态
  assert.throws(() => { first.batch.events[0].eventId = 'tampered'; }, TypeError);
  assert.throws(() => { first.batch.batchId = 'tampered'; }, TypeError);
  assert.throws(() => { first.items.push({ text: '篡改' }); }, TypeError);
});

test('关闭时还没到计时器的待处理消息照常交出，不丢', async () => {
  const flushed = [];
  const ignored = [];
  const window = new ConversationWindow({
    windowMs: 60_000,
    onFlush: async (items, batch) => { flushed.push({ texts: items.map((item) => item.text), batch }); },
    onIgnore: async (items) => { ignored.push(items.map((item) => item.text)); },
  });
  window.push('private:closing', { text: '未到计时器-1', receiveSequence: 1 }, { eligible: true });
  window.push('private:closing', { text: '未到计时器-2', receiveSequence: 2 }, { eligible: true });
  window.push('private:closing-quiet', { text: '不该接话', receiveSequence: 1 });

  assert.equal(window.pending('private:closing'), 2);
  await window.close();

  assert.deepEqual(flushed.map((entry) => entry.texts), [['未到计时器-1', '未到计时器-2']]);
  assert.deepEqual(ignored, [['不该接话']]);
  assert.deepEqual(window.pendingKeys(), []);
});

test('关闭之后到达的消息会显式报告，不静默丢弃', async () => {
  const drops = [];
  const window = new ConversationWindow({
    windowMs: 5,
    onFlush: async () => { assert.fail('关闭之后不该再成批'); },
    onDrop: (reason, meta) => { drops.push([reason, meta.key, meta.item.text]); },
  });
  await window.close();
  await window.push('private:after-close', { text: '关掉之后才到', receiveSequence: 1 }, { eligible: true });

  assert.deepEqual(drops, [['closed', 'private:after-close', '关掉之后才到']]);
  assert.equal(window.pending('private:after-close'), 0);
});

test('同一 eventId 在批次交出之后重复投递不会再次消费', async () => {
  const flushes = [];
  const duplicates = [];
  const window = new ConversationWindow({
    windowMs: 5,
    onFlush: async (_items, batch) => { flushes.push(batch.events.map((event) => event.eventId)); },
    onDuplicate: (identity) => { duplicates.push(identity.eventId); },
  });
  window.push('private:redeliver', { text: '一', eventId: 'onebot-77' }, { eligible: true });

  await sleep(20);
  // 平台把同一条消息又投递了一次，此时上一批早就交出去了
  window.push('private:redeliver', { text: '一', eventId: 'onebot-77' }, { eligible: true });
  await sleep(20);
  await window.close();

  assert.deepEqual(flushes, [['onebot-77']]);
  assert.deepEqual(duplicates, ['onebot-77']);
  assert.equal(window.pending('private:redeliver'), 0);
});
