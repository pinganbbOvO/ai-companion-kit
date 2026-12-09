import test from 'node:test';
import assert from 'node:assert/strict';
import { Humanizer } from '../../../packages/companion/src/humanize.js';
import { AgentLoop } from '../../../packages/companion/src/agent-loop.js';
import { handleBatch, createTurnJournal, createFailureNoticeGate } from '../qq.js';

// 真实事故回归（2026-10-30 23:56–23:57）：配置的模型服务返回 403（余额/配额不足），
// 用户在十几秒内连发三条消息，Bot 每条都回一句同样的「没能好好接住」提示，形成提示风暴。
//
// 这里锁定两条行为：
// 1. 同一会话连续失败，冷却期内最多一条提示；
// 2. 已经被更新消息顶掉的轮次（superseded）不再补发过期提示；
// 3. journal 里的 error 记录一条都不能少（提示可以合并，事实不能吞）。
//
// 全部离线：假 Brain 抛 403 形状的错误、假 bot 只在内存里记录，不发任何真实消息。

const KEY = 'private:model-failure';
const USER = 'model-failure-user';

/**
 * 与 Brain 抛出的真实错误同形：kind='http', status=<status>（见 brain.js fetchTextWithRetry）。
 * 403 的正文用合成占位说明"额度不足"这一类别，不含任何真实服务端负载/余额/请求 id。
 */
function httpFailure(status = 403, kind = status >= 500 ? 'transient' : 'quota') {
  const bodies = {
    quota: '"message":"Not enough quota to pre-consume for this request: <synthetic> remaining, <synthetic> required","type":"new_api_error"',
    auth: '"message":"synthetic credential rejected fixture","type":"new_api_error"',
    transient: '"message":"synthetic upstream unavailable fixture","type":"new_api_error"',
  };
  const error = new Error(`模型返回 ${status}：{"error":{${bodies[kind] || bodies.transient}}}`);
  error.kind = 'http';
  error.status = status;
  return error;
}

/** 凭证被拒（非配额）的同形错误。 */
function authFailure(status = 401) {
  return httpFailure(status, 'auth');
}

function createHarness({ reply, loop = {}, journal = createTurnJournal({}), noticeGate } = {}) {
  const deliveries = [];
  const histories = new Map();
  const ctx = {
    bot: {
      async setTyping() {},
      async send(key, text) {
        deliveries.push({ key, text });
        return { ok: true, data: { data: { message_id: 1 } } };
      },
    },
    brain: {
      async reply(input) {
        return reply(input);
      },
      remember() {},
    },
    human: new Humanizer({ enabled: false }),
    memory: {
      recentHistory: () => [],
      recentTurns: () => [],
      logTurn() {},
      touch() {},
    },
    waker: { wake() {} },
    histories,
    loop,
    journal,
    followupConfig: { enabled: true, maxPerDay: 10 },
    latestUserMessages: new Map(),
    userMessageSequences: new Map(),
    ...(noticeGate ? { failureNotices: noticeGate } : {}),
  };
  return { ctx, deliveries, histories, journal };
}

const message = (text, sequence) => ({
  key: KEY, userId: USER, name: '朋友', isGroup: false, text, receiveSequence: sequence,
});

/** 三类通知/事实记录的计数，避免直接断言提示文案。 */
function counts(journal) {
  const events = journal.events;
  return {
    errors: events.filter((event) => event.type === 'error' && event.phase === 'model').length,
    notices: events.filter((event) => event.type === 'notice').length,
    delivered: events.filter((event) => event.type === 'notice' && event.status !== 'suppressed').length,
    suppressed: events.filter((event) => event.type === 'notice' && event.status === 'suppressed').length,
  };
}

// ── 1. 提示风暴（本事故的直接症状）──────────────────────────────

test('同一会话连续三次模型失败只发一条提示（真实事故：三条消息三条提示）', async () => {
  const loop = { key: KEY }; // 同一会话复用同一个 loop ⇒ 同一份冷却状态
  const harness = createHarness({ reply: async () => { throw httpFailure(); }, loop });

  for (const [index, text] of ['现在能正常说话吗', '还是不行', '出什么问题了'].entries()) {
    await assert.rejects(
      () => handleBatch(harness.ctx, [message(text, index + 1)]),
      (error) => error.status === 403,
      '模型失败必须原样抛出，不能被提示逻辑吞掉',
    );
  }

  assert.equal(harness.deliveries.length, 1, '三条失败只允许一条可见提示');
  const tally = counts(harness.journal);
  assert.equal(tally.delivered, 1);
  assert.equal(tally.suppressed, 2, '被合并的提示要留下 suppressed 记录');
  assert.equal(tally.errors, 3, '每一次失败都必须留下 error 事实记录');
});

test('被更新消息顶掉的轮次失败时不补发过期提示', async () => {
  let advance = null;
  const harness = createHarness({
    reply: async () => {
      advance?.(); // 模型生成期间用户又发了新消息
      throw httpFailure();
    },
    loop: { key: KEY },
  });
  harness.ctx.userMessageSequences.set(KEY, 1);
  advance = () => harness.ctx.userMessageSequences.set(KEY, 2);

  await assert.rejects(() => handleBatch(harness.ctx, [message('在吗', 1)]));

  assert.equal(harness.deliveries.length, 0, '过期的失败不该再打扰用户');
  const notice = harness.journal.events.find((event) => event.type === 'notice');
  assert.equal(notice.status, 'suppressed');
  assert.match(notice.reason, /superseded/);
  assert.equal(counts(harness.journal).errors, 1, '过期也要留下错误事实');
});

// ── 2. 冷却边界与会话隔离 ──────────────────────────────────────

test('冷却期各自独立：另一个会话仍然可以收到自己的提示', async () => {
  let clock = 1_000_000;
  const gate = createFailureNoticeGate({ cooldownMs: 60_000, now: () => clock });
  const harnessA = createHarness({ reply: async () => { throw httpFailure(); }, loop: { key: 'private:a' }, noticeGate: gate });
  const harnessB = createHarness({ reply: async () => { throw httpFailure(); }, loop: { key: 'private:b' }, noticeGate: gate });

  const a1 = { ...harnessA.ctx, userMessageSequences: new Map([['private:a', 1]]) };
  const b1 = { ...harnessB.ctx, userMessageSequences: new Map([['private:b', 1]]) };
  await assert.rejects(() => handleBatch(a1, [{ key: 'private:a', userId: 'u-a', name: 'A', isGroup: false, text: '一', receiveSequence: 1 }]));
  await assert.rejects(() => handleBatch(b1, [{ key: 'private:b', userId: 'u-b', name: 'B', isGroup: false, text: '二', receiveSequence: 1 }]));

  assert.equal(harnessA.deliveries.length, 1);
  assert.equal(harnessB.deliveries.length, 1, '别的会话不受本会话冷却影响');

  // 同一会话冷却期内再来一次：不再提示。
  clock += 1_000;
  const a2 = { ...harnessA.ctx, userMessageSequences: new Map([['private:a', 2]]) };
  await assert.rejects(() => handleBatch(a2, [{ key: 'private:a', userId: 'u-a', name: 'A', isGroup: false, text: '三', receiveSequence: 2 }]));
  assert.equal(harnessA.deliveries.length, 1, '冷却期内不追加提示');
});

test('冷却到期后可以再次提示，恢复后照常正常回复', async () => {
  let clock = 1_000_000;
  const gate = createFailureNoticeGate({ cooldownMs: 60_000, now: () => clock });
  let fail = true;
  const harness = createHarness({
    // 用瞬时故障（5xx）验证普通冷却边界；配额故障走更长的冷却，见下一条用例。
    reply: async () => {
      if (fail) throw httpFailure(503);
      return { text: '在的，我在听。', actions: [] };
    },
    loop: { key: KEY },
    noticeGate: gate,
  });

  const ctx = (sequence) => ({ ...harness.ctx, userMessageSequences: new Map([[KEY, sequence]]) });

  await assert.rejects(() => handleBatch(ctx(1), [message('在吗', 1)]));
  assert.equal(harness.deliveries.length, 1);

  clock += 61_000; // 超过冷却
  await assert.rejects(() => handleBatch(ctx(2), [message('还在吗', 2)]));
  assert.equal(harness.deliveries.length, 2, '冷却到期后允许再提示一次');

  // 恢复：正常对话只发模型回复，不再出现提示。
  fail = false;
  clock += 61_000;
  const turn = await handleBatch(ctx(3), [message('现在呢', 3)]);
  assert.equal(turn.decision, 'sent');
  assert.deepEqual(harness.deliveries.slice(2).map((item) => item.text), ['在的，我在听。']);
  assert.equal(harness.journal.events.filter((event) => event.type === 'notice').length, 2);
});

test('配额故障用更长的冷却，且不催用户反复重试', async () => {
  let clock = 1_000_000;
  const gate = createFailureNoticeGate({ cooldownMs: 60_000, outageCooldownMs: 30 * 60_000, now: () => clock });
  const harness = createHarness({ reply: async () => { throw httpFailure(403); }, loop: { key: KEY }, noticeGate: gate });
  const ctx = (sequence) => ({ ...harness.ctx, userMessageSequences: new Map([[KEY, sequence]]) });

  await assert.rejects(() => handleBatch(ctx(1), [message('在吗', 1)]));
  assert.equal(harness.deliveries.length, 1);
  const first = harness.journal.events.find((event) => event.type === 'notice');
  assert.equal(first.outage, 'quota-exhausted');
  assert.equal(first.retryAdvice, false, '配额故障不该催用户重试');
  // 用户可见文案不包含服务端原文/余额数字/请求 id。
  const noticeText = harness.deliveries[0].text;
  assert.equal(/¥|quota|pre-consume|request id|new_api_error/i.test(noticeText), false);

  clock += 5 * 60_000; // 瞬时冷却已过，但配额冷却未过
  await assert.rejects(() => handleBatch(ctx(2), [message('还在吗', 2)]));
  assert.equal(harness.deliveries.length, 1, '配额故障不会因为过了瞬时冷却就重复提示');

  clock += 26 * 60_000; // 累计超过 30 分钟
  await assert.rejects(() => handleBatch(ctx(3), [message('现在呢', 3)]));
  assert.equal(harness.deliveries.length, 2, '长时间后允许再提醒一次');
});

// ── 2. 中断的轮次不是模型故障 ────────────────────────────────

test('被中断的轮次（序号没变）不发任何故障提示，但错误事实照记', async () => {
  const harness = createHarness({ loop: { key: KEY } });
  // 生产契约：Brain 在中断时抛 kind='aborted'，且信号本身已 aborted。
  harness.ctx.brain.reply = async (input) => {
    assert.equal(input.signal?.aborted, true, '这一轮确实带着已中止的信号');
    const error = new Error('aborted');
    error.kind = 'aborted';
    error.name = 'AbortError';
    throw error;
  };
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => handleBatch(harness.ctx, [message('在吗', 1)], controller.signal),
    (error) => error.kind === 'aborted',
  );

  assert.equal(harness.deliveries.length, 0, '中断的轮次一条提示都不能发');
  const notice = harness.journal.events.find((event) => event.type === 'notice');
  assert.equal(notice.status, 'suppressed');
  assert.equal(notice.reason, 'aborted-turn');
  // 诊断历史不受影响：错误类别、决策、投递记录都还在。
  const error = harness.journal.events.find((event) => event.type === 'error' && event.phase === 'model');
  assert.equal(error.kind, 'aborted');
  assert.equal(harness.journal.events.filter((event) => event.type === 'decision' && event.decision === 'error').length, 1);
});

test('只靠序号判断会漏掉的中断：消息没被顶掉也必须闭嘴', async () => {
  const harness = createHarness({ loop: { key: KEY } });
  const controller = new AbortController();
  harness.ctx.brain.reply = async () => {
    controller.abort(); // 生成中途被取消
    throw httpFailure(403); // 且错误本身还带着 403 外壳
  };

  await assert.rejects(() => handleBatch(harness.ctx, [message('在吗', 1)], controller.signal));
  assert.equal(harness.deliveries.length, 0, 'signal.aborted 优先于"看起来像模型失败"');
  assert.equal(harness.journal.events.find((event) => event.type === 'notice').reason, 'aborted-turn');
});

// ── 3. 成功的模型回复结束故障回合 ─────────────────────────────

test('失败 → 模型成功 → 新故障：两个回合各提示一次（仍受冷却约束）', async () => {
  let clock = 1_000_000;
  const gate = createFailureNoticeGate({ cooldownMs: 30 * 60_000, outageCooldownMs: 30 * 60_000, now: () => clock });
  let mode = 'fail';
  const harness = createHarness({
    reply: async () => {
      if (mode === 'fail') throw httpFailure(403);
      if (mode === 'silent') return { text: '', silent: true, actions: [] };
      return { text: '在的。', actions: [] };
    },
    loop: { key: KEY },
    noticeGate: gate,
  });
  const ctx = (sequence) => ({ ...harness.ctx, userMessageSequences: new Map([[KEY, sequence]]) });

  // 回合 1：故障 → 一条提示。
  await assert.rejects(() => handleBatch(ctx(1), [message('在吗', 1)]));
  assert.equal(harness.deliveries.length, 1);

  // 冷却期内连续失败：仍然只有一条（不会被新故障重复提示）。
  await assert.rejects(() => handleBatch(ctx(2), [message('还在吗', 2)]));
  assert.equal(harness.deliveries.length, 1);

  // 模型恢复：一次成功的真实模型回复结束这个故障回合。
  mode = 'ok';
  clock += 60_000; // 仍在原冷却窗口内
  const ok = await handleBatch(ctx(3), [message('现在呢', 3)]);
  assert.equal(ok.decision, 'sent');
  assert.deepEqual(harness.deliveries.slice(1).map((item) => item.text), ['在的。']);

  // 新故障：同一次冷却窗口内也应重新提示一次（新的故障回合）。
  mode = 'fail';
  clock += 60_000;
  await assert.rejects(() => handleBatch(ctx(4), [message('又不行了？', 4)]));
  assert.equal(harness.deliveries.filter((item) => item.text.includes('额度')).length, 2, '每个故障回合各一条');
  // 新回合内继续失败依然被冷却压住。
  await assert.rejects(() => handleBatch(ctx(5), [message('还是不行', 5)]));
  assert.equal(harness.deliveries.filter((item) => item.text.includes('额度')).length, 2);
});

test('模型主动沉默也算服务恢复，但固定短答与过期轮次不算', async () => {
  let clock = 1_000_000;
  const gate = createFailureNoticeGate({ cooldownMs: 30 * 60_000, outageCooldownMs: 30 * 60_000, now: () => clock });
  let mode = 'fail';
  const harness = createHarness({
    reply: async () => {
      if (mode === 'fail') throw httpFailure(403);
      return { text: '', silent: true, actions: [] }; // 模型自己决定不说话（source 仍是 model）
    },
    loop: { key: KEY },
    noticeGate: gate,
  });
  const ctx = (sequence) => ({ ...harness.ctx, userMessageSequences: new Map([[KEY, sequence]]) });

  await assert.rejects(() => handleBatch(ctx(1), [message('在吗', 1)]));
  assert.equal(harness.deliveries.length, 1);

  mode = 'silent';
  clock += 1_000;
  const silentTurn = await handleBatch(ctx(2), [message('嗯', 2)]);
  assert.equal(silentTurn.decision, 'silent');

  mode = 'fail';
  clock += 1_000; // 仍在冷却窗口内
  await assert.rejects(() => handleBatch(ctx(3), [message('还是不行？', 3)]));
  assert.equal(harness.deliveries.length, 2, '沉默的模型回合也证明服务恢复，新故障可以再提示一次');
});

test('被取消却仍返回成功的模型回复不结束故障回合（冷却不被重置）', async () => {
  let clock = 1_000_000;
  const gate = createFailureNoticeGate({ cooldownMs: 30 * 60_000, outageCooldownMs: 30 * 60_000, now: () => clock });
  let mode = 'fail';
  let controller = null;
  const harness = createHarness({
    reply: async () => {
      if (mode === 'fail') throw httpFailure(403);
      // 兼容实现：信号在生成过程中被取消，但模型 promise 仍然 resolve 成功。
      controller.abort();
      return { text: '在的。', actions: [] };
    },
    loop: { key: KEY },
    noticeGate: gate,
  });
  const ctx = (sequence) => ({ ...harness.ctx, userMessageSequences: new Map([[KEY, sequence]]) });

  // 故障回合：一条提示。
  await assert.rejects(() => handleBatch(ctx(1), [message('在吗', 1)]));
  assert.equal(harness.deliveries.length, 1);

  // 一个"被取消的成功"：序号没变，但信号在回复返回前已经 abort。
  controller = new AbortController();
  mode = 'ok';
  clock += 60_000; // 仍在原冷却窗口内
  const abortedSuccess = await handleBatch(ctx(2), [message('嗯', 2)], controller.signal);
  assert.equal(abortedSuccess instanceof Error, false, '成功返回不应抛错（这里只验证闸门行为）');

  // 关键断言：冷却没有被重置 —— 同一冷却窗口内的下一次失败不该再发提示。
  mode = 'fail';
  clock += 60_000;
  await assert.rejects(() => handleBatch(ctx(3), [message('还是不行？', 3)]));
  assert.equal(
    harness.deliveries.filter((item) => item.text.includes('额度')).length,
    1,
    '被取消的成功不能当作恢复证据，故障回合仍在冷却中',
  );
});

test('固定短答（source=direct）不结束故障回合，避免把"没调模型"当成恢复', async () => {
  let clock = 1_000_000;
  const gate = createFailureNoticeGate({ cooldownMs: 30 * 60_000, outageCooldownMs: 30 * 60_000, now: () => clock });
  let mode = 'fail';
  const harness = createHarness({
    reply: async () => {
      if (mode === 'fail') throw httpFailure(403);
      return { text: '在的。', actions: [] };
    },
    loop: { key: KEY },
    noticeGate: gate,
  });
  const ctx = (sequence) => ({ ...harness.ctx, userMessageSequences: new Map([[KEY, sequence]]) });

  await assert.rejects(() => handleBatch(ctx(1), [message('在吗', 1)]));
  assert.equal(harness.deliveries.length, 1);

  // 身份类短答走 source='direct'，根本没有调用模型：不能算恢复。
  clock += 1_000;
  const direct = await handleBatch(ctx(2), [message('你是谁', 2)]);
  assert.equal(direct.decision, 'sent');

  clock += 1_000;
  await assert.rejects(() => handleBatch(ctx(3), [message('那现在呢', 3)]));
  assert.equal(harness.deliveries.length, 2, '仍是同一故障回合：不因固定短答再发一条');
});

// ── 4. 事实不能被吞：错误分类照记 ──────────────────────────────

test('提示被合并时，error 记录仍然保留错误类别、状态码与轮次', async () => {
  const harness = createHarness({ reply: async () => { throw httpFailure(503); }, loop: { key: KEY } });
  for (const sequence of [1, 2]) {
    await assert.rejects(() => handleBatch(harness.ctx, [message('在吗', sequence)]));
  }
  const errors = harness.journal.events.filter((event) => event.type === 'error' && event.phase === 'model');
  assert.equal(errors.length, 2);
  for (const entry of errors) {
    assert.equal(entry.kind, 'http');
    assert.equal(entry.status, 503);
    assert.equal(typeof entry.message, 'string');
  }
  // 决策与投递记录也照旧存在（失败不等于没发生）。
  assert.equal(harness.journal.events.filter((event) => event.type === 'decision' && event.decision === 'error').length, 2);
});

test('没注入冷却闸门时保持单轮旧行为：一次失败仍然提示一次', async () => {
  const harness = createHarness({ reply: async () => { throw httpFailure(); }, loop: null });
  await assert.rejects(() => handleBatch(harness.ctx, [message('在吗', 1)]));
  assert.equal(harness.deliveries.length, 1);
});

test('提示本身发送失败也不会替换原始的模型错误', async () => {
  const harness = createHarness({ reply: async () => { throw httpFailure(); }, loop: { key: KEY } });
  harness.ctx.bot.send = async () => { throw new Error('transport down'); };
  await assert.rejects(
    () => handleBatch(harness.ctx, [message('在吗', 1)]),
    (error) => error.status === 403 && error.kind === 'http',
  );
  const notice = harness.journal.events.find((event) => event.type === 'notice');
  assert.equal(notice.status, 'unknown');
});

// ── 4. 既有行为回归：失败不改变对齐与提醒作用域 ────────────────

test('失败轮次不会伪造回复，也不会动到提醒工具的作用域', async () => {
  const journal = createTurnJournal({});
  const harness = createHarness({ reply: async () => { throw httpFailure(); }, loop: { key: KEY }, journal });
  await assert.rejects(() => handleBatch(harness.ctx, [message('提醒我喝水', 1)]));

  assert.equal(harness.journal.events.some((event) => event.type === 'generated'), false, '失败轮次没有生成内容');
  assert.equal(harness.journal.events.some((event) => event.type === 'alignment'), false, '失败轮次不进入对齐自检');
  assert.equal(harness.deliveries.length, 1, '只有一条故障提示，没有伪造对话');
});

test('凭证被拒与配额故障给不同提示，且都不催重试、都不泄露服务端细节', async () => {
  const quotaHarness = createHarness({ reply: async () => { throw httpFailure(403); }, loop: { key: KEY } });
  const authHarness = createHarness({ reply: async () => { throw authFailure(401); }, loop: { key: KEY } });
  await assert.rejects(() => handleBatch(quotaHarness.ctx, [message('在吗', 1)]));
  await assert.rejects(() => handleBatch(authHarness.ctx, [message('在吗', 1)]));

  const quotaNotice = quotaHarness.deliveries[0].text;
  const authNotice = authHarness.deliveries[0].text;
  assert.notEqual(quotaNotice, authNotice, '两类故障要说清楚不同的原因');
  assert.equal(/额度/.test(quotaNotice), true);
  assert.equal(/凭证/.test(authNotice), true);
  for (const text of [quotaNotice, authNotice]) {
    assert.equal(/not enough quota|pre-consume|new_api_error|request id|sk-/i.test(text), false, '不泄露服务端原文/凭据');
    assert.equal(/重试|再试/.test(text), true, '明确告诉用户不必着急重试');
  }
  assert.equal(quotaHarness.journal.events.find((event) => event.type === 'notice').outage, 'quota-exhausted');
  assert.equal(authHarness.journal.events.find((event) => event.type === 'notice').outage, 'auth-rejected');
});

test('真实 AgentLoop 下连续失败同样只提示一次（集成层面）', async (t) => {
  const harness = createHarness({ reply: async () => { throw httpFailure(); } });
  const loop = new AgentLoop({
    key: KEY,
    onTurn: async (batch, { signal }) => handleBatch({ ...harness.ctx, loop }, batch, signal),
  });
  t.after(() => loop.close());
  harness.ctx.loop = loop;

  for (const [index, text] of ['第一句', '第二句', '第三句'].entries()) {
    loop.followup({ items: [message(text, index + 1)] }, { eventId: `w${index + 1}`, sequence: index + 1 });
    await loop.whenIdle();
  }

  assert.equal(harness.deliveries.length, 1, '同一 loop（同一会话）只留一条提示');
  assert.ok(harness.journal.events.filter((event) => event.type === 'error').length >= 3, '每次失败都留档');
});
