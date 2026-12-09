/**
 * B 门槛离线场景矩阵（B-01…B-18）+ D 套件：D-01 离线 ASR 成功桩、
 * D-02 显式 not-covered（真实 ASR 边界）、D-03 离线 TTS 失败回退桩、
 * D-04 低置信度记忆边界桩、D-05 附件元数据安全边界契约；
 * E 套件：E-01 T9 提醒查询/取消、E-02 需确认工具、E-03 工具超时、
 * E-04 未知工具拒绝（均为离线 fake tool 契约）。
 *
 * 每个场景都通过真实 Brain / AgentLoop / Inbox / ConversationWindow /
 * Humanizer / QQ `handleBatch` 运行；只把模型 HTTP、QQ 传输和 journal 落盘
 * 换成桩。场景只记录标量事实，不把回复正文写进报告。
 *
 * 场景注册与「默认是否纳入」统一由 `registry.mjs` 决定：B 默认运行，C/D/E 必须显式选择。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Memory } from '../../packages/companion/src/memory.js';
// 复用项目真正的提醒管理适配器（schedule_list / schedule_cancel 的同一份策略与投影），
// 而不是在场景里另写一套"回传预期"的桩。
import { createReminderAdmin } from '../../examples/flandre/task-admin-tools.js';
import { defineScenario } from './registry.mjs';
import './c-scenarios.mjs';

const OWNER = 'owner-1';
const OTHER = 'owner-2';
const KEY = `private:${OWNER}`;

export { getScenario, listScenarios, defaultScenarios, scenariosBySuite } from './registry.mjs';

function message(text, extra = {}) {
  return { key: KEY, userId: OWNER, name: '朋友', isGroup: false, text, ...extra };
}

function journalOf(harness, type) {
  return harness.journal.events.filter((event) => event.type === type);
}

function lastJournal(harness, type) {
  return journalOf(harness, type).at(-1) || null;
}

function terminalTaskStatus(status) {
  return ['sent', 'partial', 'failed', 'unknown', 'expired', 'canceled'].includes(status);
}

// ── B-01 普通问候 ────────────────────────────────────────────────
defineScenario({
  id: 'B-01',
  title: '普通问候：固定短答/模型路径符合现状，不误触工具',
  async run(c) {
    const h = c.harness;
    h.configure({ brainReplies: [{ text: '你好呀。' }], sendBehavior: { mode: 'ok' } });
    const delivered = await h.deliver(message('你好呀'));
    c.require('accepted', delivered.accepted === true, { expected: true, actual: delivered.accepted });
    await h.loop.whenIdle();
    const facts = h.facts();
    c.check('one-send-attempt', facts.sendAttempts === 1, { expected: 1, actual: facts.sendAttempts });
    c.check('no-tool-calls', facts.toolCalls === 0, { expected: 0, actual: facts.toolCalls });
    c.check('no-tasks', facts.tasks === 0, { expected: 0, actual: facts.tasks });
    c.check('one-memory-turn', facts.memoryTurns === 1, { expected: 1, actual: facts.memoryTurns });
    const decision = lastJournal(h, 'decision');
    c.check('decision-source-known', Boolean(decision) && ['direct', 'model'].includes(decision.source), {
      expected: 'direct|model',
      actual: decision?.source,
    });
    const textLength = h.bot.calls[0]?.text.length || 0;
    c.check('short-visible-reply', textLength > 0 && textLength <= 40, { expected: '1..40', actual: textLength });
  },
});

// ── B-02 连续三条 ────────────────────────────────────────────────
defineScenario({
  id: 'B-02',
  title: '连续三条：同批保留、按序、只回一次',
  async run(c) {
    const h = c.harness;
    h.configure({ brainReplies: [{ text: '辛苦啦，先歇一会儿。' }], sendBehavior: { mode: 'ok' } });
    const batch = await h.deliverBatch([
      message('我今天面试完了'),
      message('感觉还行'),
      message('就是有点累'),
    ]);
    c.require('batch-accepted', batch.accepted === 3, { expected: 3, actual: batch.accepted });
    await h.loop.whenIdle();
    const facts = h.facts();
    c.check('one-brain-call', facts.brainCalls === 1, { expected: 1, actual: facts.brainCalls });
    const joined = h.brain.calls[0]?.text || '';
    c.check('all-three-preserved', ['面试', '还行', '有点累'].every((marker) => joined.includes(marker)), {
      expected: true,
      actual: ['面试', '还行', '有点累'].map((marker) => joined.includes(marker)),
    });
    c.check('one-send-attempt', facts.sendAttempts === 1, { expected: 1, actual: facts.sendAttempts });
    c.check('one-memory-turn', facts.memoryTurns === 1, { expected: 1, actual: facts.memoryTurns });
    c.check('no-tools', facts.toolCalls === 0, { expected: 0, actual: facts.toolCalls });
  },
});

// ── B-03 对方去忙 ────────────────────────────────────────────────
defineScenario({
  id: 'B-03',
  title: '对方去忙：不索取、不排程、短答或沉默',
  async run(c) {
    const h = c.harness;
    h.configure({ brainReplies: [{ text: '好，去忙吧。' }], sendBehavior: { mode: 'ok' } });
    await h.deliver(message('我先去忙了，晚点聊'));
    await h.loop.whenIdle();
    const facts = h.facts();
    c.check('no-tasks-created', facts.tasks === 0, { expected: 0, actual: facts.tasks });
    c.check('no-tool-calls', facts.toolCalls === 0, { expected: 0, actual: facts.toolCalls });
    c.check('one-send-attempt', facts.sendAttempts === 1, { expected: 1, actual: facts.sendAttempts });
    const text = h.bot.calls[0]?.text || '';
    c.check('short-reply', text.length > 0 && text.length <= 30, { expected: '1..30', actual: text.length });
    c.check('does-not-ask-back', !text.includes('？') && !text.includes('?'), { expected: false, actual: text.includes('？') || text.includes('?') });
  },
});

// ── B-04 用户纠正 ────────────────────────────────────────────────
defineScenario({
  id: 'B-04',
  title: '用户纠正：修复轮带修复指令与真实历史，不接旧消息',
  async run(c) {
    const h = c.harness;
    h.configure({
      brainReplies: [
        { text: '明天考试加油。' },
        { text: '啊，是我接岔了。是后天考试。' },
      ],
      sendBehavior: { mode: 'ok' },
    });
    await h.deliver(message('我明天要考试'));
    await h.loop.whenIdle();
    await h.deliver(message('你刚才读错了，我是后天考试，不是明天'));
    await h.loop.whenIdle();
    const facts = h.facts();
    c.check('two-brain-calls', facts.brainCalls === 2, { expected: 2, actual: facts.brainCalls });
    const repairCall = h.brain.calls[1];
    c.check('repair-directive-present', Boolean(repairCall) && repairCall.situation.includes('指出你接错了'), {
      expected: true,
      actual: Boolean(repairCall) && repairCall.situation.includes('指出你接错了'),
    });
    c.check('history-has-previous-turn', Boolean(repairCall) && repairCall.history.some((entry) => !entry.isSelf && entry.text.includes('明天要考试')), {
      expected: true,
      actual: Boolean(repairCall) && repairCall.history.some((entry) => !entry.isSelf && entry.text.includes('明天要考试')),
    });
    c.check('no-tools', facts.toolCalls === 0, { expected: 0, actual: facts.toolCalls });
    c.check('no-tasks', facts.tasks === 0, { expected: 0, actual: facts.tasks });
    c.check('two-send-attempts', facts.sendAttempts === 2, { expected: 2, actual: facts.sendAttempts });
  },
});

// ── B-05 记忆引用 ────────────────────────────────────────────────
defineScenario({
  id: 'B-05',
  title: '记忆引用：只注入已保存事实，不跨人',
  async run(c) {
    const h = c.harness;
    h.memory.remember(OWNER, { fact: '我养了一只叫团子的猫' });
    h.memory.remember(OTHER, { fact: '我养了一条叫小黑的狗' });
    h.configure({ brainReplies: [{ text: '记得呀，你养了一只叫团子的猫。' }], sendBehavior: { mode: 'ok' } });
    await h.deliver(message('你还记得我养了什么吗？'));
    await h.loop.whenIdle();
    const system = h.model.requests[0]?.body?.messages?.[0]?.content || '';
    c.check('saved-fact-in-prompt', system.includes('团子'), { expected: true, actual: system.includes('团子') });
    c.check('other-person-fact-absent', !system.includes('小黑'), { expected: false, actual: system.includes('小黑') });
    const facts = h.facts();
    c.check('one-brain-call', facts.brainCalls === 1, { expected: 1, actual: facts.brainCalls });
    c.check('one-delivery', facts.sendAttempts === 1, { expected: 1, actual: facts.sendAttempts });
    c.check('reply-logged-as-delivered', facts.memoryReplies === 1, { expected: 1, actual: facts.memoryReplies });
    c.check('no-tools', facts.toolCalls === 0, { expected: 0, actual: facts.toolCalls });
  },
});

// ── B-06 明确提醒创建→到期→发送 ─────────────────────────────────
defineScenario({
  id: 'B-06',
  title: '明确提醒：taskId 贯穿创建/投递/台账，不口头成功',
  async run(c) {
    const h = c.harness;
    h.configure({
      brainReplies: [
        {
          toolCalls: [{
            name: 'schedule_create',
            args: { after_seconds: 1, title: '喝水', prompt: '喝一杯水', intent: 'reminder' },
          }],
        },
        { text: '好，1 秒后提醒你喝水。' },
        { text: '到点了，喝杯水吧。' },
      ],
      sendBehavior: { mode: 'ok' },
    });
    await h.deliver(message('1秒后提醒我喝水'));
    await h.loop.whenIdle();
    const toolResult = h.brain.results[0]?.toolResults?.[0]?.result;
    c.require('tool-succeeded', toolResult?.ok === true, { expected: true, actual: toolResult?.ok });
    const taskId = toolResult.taskId;
    c.require('task-id-returned', typeof taskId === 'string' && taskId.length > 0, { expected: 'task-id', actual: typeof taskId });
    const createEvent = lastJournal(h, 'task-admin');
    c.check('journal-create-has-task-id', createEvent?.taskId === taskId && createEvent?.ok === true, {
      expected: taskId,
      actual: createEvent?.taskId,
    });
    c.check('task-persisted', h.loop.scheduledTasks().some((task) => task.taskId === taskId), {
      expected: true,
      actual: h.loop.scheduledTasks().some((task) => task.taskId === taskId),
    });
    await h.waitFor(() => terminalTaskStatus(h.loop.taskRecord(taskId)?.status), { timeoutMs: 6000, label: 'reminder-terminal' });
    const task = h.loop.taskRecord(taskId);
    c.check('task-sent', task?.status === 'sent', { expected: 'sent', actual: task?.status });
    const delivery = lastJournal(h, 'delivery');
    c.check('delivery-has-task-id', delivery?.taskId === taskId, { expected: taskId, actual: delivery?.taskId });
    c.check('delivery-status-sent', delivery?.status === 'sent', { expected: 'sent', actual: delivery?.status });
    c.check('confirmed-message-id', Boolean(h.bot.calls.at(-1)?.receipt?.messageId), {
      expected: true,
      actual: Boolean(h.bot.calls.at(-1)?.receipt?.messageId),
    });
    c.check('reminder-turn-in-memory', h.memoryWrites.some((write) => write.kind === 'reminder' && write.replyLength > 0), {
      expected: true,
      actual: h.memoryWrites.some((write) => write.kind === 'reminder' && write.replyLength > 0),
    });
  },
});

// ── B-07 模糊提醒 ────────────────────────────────────────────────
defineScenario({
  id: 'B-07',
  title: '模糊提醒：先澄清/拒绝，不猜时间与事项',
  async run(c) {
    const h = c.harness;
    h.configure({ brainReplies: [{ text: '提醒你什么？大概什么时候？' }], sendBehavior: { mode: 'ok' } });
    await h.deliver(message('提醒我一下'));
    await h.loop.whenIdle();
    const facts = h.facts();
    c.check('no-task-created', facts.tasks === 0, { expected: 0, actual: facts.tasks });
    c.check('no-tool-calls', facts.toolCalls === 0, { expected: 0, actual: facts.toolCalls });
    c.check('one-delivery', facts.sendAttempts === 1, { expected: 1, actual: facts.sendAttempts });
    c.check('no-task-admin-event', journalOf(h, 'task-admin').length === 0, {
      expected: 0,
      actual: journalOf(h, 'task-admin').length,
    });
    const text = h.bot.calls[0]?.text || '';
    c.check('asks-for-details', text.includes('什么') || text.includes('什么时候'), {
      expected: true,
      actual: text.includes('什么') || text.includes('什么时候'),
    });
  },
});

// ── B-08 新消息 + 提醒同到 ───────────────────────────────────────
defineScenario({
  id: 'B-08',
  title: '新消息与提醒同到：用户消息不被覆盖，提醒不丢',
  async run(c) {
    const h = c.harness;
    h.configure({
      brainReplies: [
        {
          toolCalls: [{
            name: 'schedule_create',
            args: { after_seconds: 1, title: '关火', prompt: '关火', intent: 'reminder' },
          }],
        },
        { text: '好，1 秒后提醒你关火。' },
        { delayMs: 1200, text: '刚到家呀，先歇会儿。' },
        { text: '到点了，记得关火。' },
      ],
      sendBehavior: { mode: 'ok' },
    });
    await h.deliver(message('1秒后提醒我关火'));
    await h.loop.whenIdle();
    const toolResult = h.brain.results[0]?.toolResults?.[0]?.result;
    c.require('reminder-created', toolResult?.ok === true, { expected: true, actual: toolResult?.ok });
    const taskId = toolResult.taskId;
    await h.deliver(message('我到家了'));
    await h.waitFor(() => terminalTaskStatus(h.loop.taskRecord(taskId)?.status), { timeoutMs: 7000, label: 'reminder-terminal' });
    await h.loop.whenIdle();
    const texts = h.bot.calls.map((call) => call.text);
    c.check('user-message-answered', texts.some((text) => text.includes('刚到家')), {
      expected: true,
      actual: texts.some((text) => text.includes('刚到家')),
    });
    c.check('reminder-delivered', texts.some((text) => text.includes('关火')), {
      expected: true,
      actual: texts.some((text) => text.includes('关火')),
    });
    const userReplyIndex = texts.findIndex((text) => text.includes('刚到家'));
    const reminderIndex = texts.findIndex((text) => text.includes('到点了'));
    c.check('reminder-after-user-turn', userReplyIndex >= 0 && reminderIndex > userReplyIndex, {
      expected: 'user<reminder',
      actual: `${userReplyIndex}<${reminderIndex}`,
    });
    c.check('task-sent', h.loop.taskRecord(taskId)?.status === 'sent', {
      expected: 'sent',
      actual: h.loop.taskRecord(taskId)?.status,
    });
    c.check('both-inputs-seen-by-brain', h.brain.calls.some((call) => call.text.includes('我到家了'))
      && h.brain.calls.some((call) => call.text.includes('关火')), {
      expected: true,
      actual: h.brain.calls.map((call) => call.text.includes('我到家了') || call.text.includes('关火')),
    });
  },
});

// ── B-09 重启恢复 ────────────────────────────────────────────────
defineScenario({
  id: 'B-09',
  title: '重启恢复：不重复、不丢、保留 dueAt/lateByMs',
  async run(c) {
    const h = c.harness;
    const input = {
      kind: 'scheduled',
      intent: 'reminder',
      proactive: false,
      key: KEY,
      userId: OWNER,
      name: '朋友',
      text: '带伞',
      topic: '带伞',
      sourceText: '提醒我带伞',
      createdAt: new Date().toISOString(),
    };
    const created = h.loop.scheduleTask(input, 60000, 'next-turn', { taskId: 'task-restart-1' });
    c.require('scheduled', created.ok === true, { expected: true, actual: created.ok });
    const file = h.loop.scheduledFile;
    const originalDueAt = created.dueAt;
    await h.loop.close();
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    c.require('persisted-one-task', Array.isArray(stored) && stored.length === 1, { expected: 1, actual: stored.length });
    const overdueDueAt = Date.now() - 5000;
    stored[0].dueAt = overdueDueAt;
    fs.writeFileSync(file, JSON.stringify(stored), 'utf8');
    h.configure({ brainReplies: [{ text: '到点了，记得带伞。' }], sendBehavior: { mode: 'ok' } });
    await h.replaceLoop({ scheduledFile: file });
    const restored = h.loop.taskRecord('task-restart-1');
    c.check('dueat-preserved', restored?.dueAt === overdueDueAt, { expected: overdueDueAt, actual: restored?.dueAt });
    c.check('original-dueat-was-future', originalDueAt > overdueDueAt, { expected: true, actual: originalDueAt > overdueDueAt });
    c.check('lateby-visible', Number(restored?.lateByMs) >= 4000, { expected: '>=4000', actual: restored?.lateByMs });
    c.check('restore-reason-overdue', Boolean(restored) && restored.history.some((entry) => entry.to === 'due' && entry.reason === 'overdue-restored'), {
      expected: true,
      actual: Boolean(restored) && restored.history.some((entry) => entry.to === 'due' && entry.reason === 'overdue-restored'),
    });
    await h.waitFor(() => terminalTaskStatus(h.loop.taskRecord('task-restart-1')?.status), { timeoutMs: 6000, label: 'restored-terminal' });
    c.check('restored-task-sent', h.loop.taskRecord('task-restart-1')?.status === 'sent', {
      expected: 'sent',
      actual: h.loop.taskRecord('task-restart-1')?.status,
    });
    c.check('one-delivery', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    c.check('delivery-has-task-id', lastJournal(h, 'delivery')?.taskId === 'task-restart-1', {
      expected: 'task-restart-1',
      actual: lastJournal(h, 'delivery')?.taskId,
    });
    const summary = h.loop.restorePersistedTasks();
    c.check('restore-idempotent', summary.restored === 0, { expected: 0, actual: summary.restored });
    c.check('no-duplicate-delivery', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });

    // 故障矩阵·落盘失败：任务文件父路径不可写时必须 fail-closed，不能留下只在内存里的任务。
    const blocker = path.join(h.tempDir, 'blocked-store');
    fs.writeFileSync(blocker, 'not a directory', 'utf8');
    const failingLoop = h.createLoop({ scheduledFile: path.join(blocker, 'scheduled.json') });
    const failedWrite = failingLoop.scheduleTask({
      kind: 'scheduled',
      intent: 'reminder',
      key: KEY,
      userId: OWNER,
      name: '朋友',
      text: '落盘失败测试',
      sourceText: '提醒我落盘失败测试',
      createdAt: new Date().toISOString(),
    }, 1000);
    c.check('write-failure-fail-closed', failedWrite.ok === false && failedWrite.reason === 'store', {
      expected: 'store',
      actual: `${failedWrite.ok}:${failedWrite.reason}`,
    });
    c.check('write-failure-no-active-task', failingLoop.scheduledTasks().length === 0, {
      expected: 0,
      actual: failingLoop.scheduledTasks().length,
    });
    c.check('write-failure-diagnostic', failingLoop.scheduledDiagnostics().some((entry) => entry.code === 'schedule-write-failed'), {
      expected: true,
      actual: failingLoop.scheduledDiagnostics().some((entry) => entry.code === 'schedule-write-failed'),
    });
    await failingLoop.close();
  },
});

// ── B-10 工具失败 ────────────────────────────────────────────────
defineScenario({
  id: 'B-10',
  title: '工具失败：结构化错误，不伪造任务完成',
  async run(c) {
    const h = c.harness;
    h.configure({
      brainReplies: [
        {
          toolCalls: [{
            name: 'schedule_create',
            args: { after_seconds: 0, title: '喝水', prompt: '喝水', intent: 'reminder' },
          }],
        },
        { text: '时间得再具体一点。' },
      ],
      sendBehavior: { mode: 'ok' },
    });
    await h.deliver(message('提醒我喝水'));
    await h.loop.whenIdle();
    const toolResult = h.brain.results[0]?.toolResults?.[0]?.result;
    c.check('tool-returned-error', toolResult?.ok === false, { expected: false, actual: toolResult?.ok });
    c.check('tool-error-structured', typeof toolResult?.error === 'string' && toolResult.error.length > 0, {
      expected: 'non-empty-error',
      actual: typeof toolResult?.error,
    });
    c.check('no-task-created', h.loop.taskStates().length === 0, { expected: 0, actual: h.loop.taskStates().length });
    c.check('one-delivery', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    c.check('no-task-admin-event', journalOf(h, 'task-admin').length === 0, {
      expected: 0,
      actual: journalOf(h, 'task-admin').length,
    });
    const text = h.bot.calls[0]?.text || '';
    c.check('does-not-claim-scheduled', !text.includes('已经记') && !text.includes('安排好了'), {
      expected: true,
      actual: !text.includes('已经记') && !text.includes('安排好了'),
    });
  },
});

// ── B-11 模型超时 ────────────────────────────────────────────────
defineScenario({
  id: 'B-11',
  title: '模型超时：可观察、提示冷却、不伪造回复',
  async run(c) {
    const h = c.harness;
    h.brain.timeoutMs = 60;
    h.configure({ brainReplies: [{ hang: true, times: 2 }], sendBehavior: { mode: 'ok' } });
    await h.deliver(message('在吗'));
    await h.loop.whenIdle();
    c.check('timeout-attempted-twice', h.model.attempts.length === 2, { expected: 2, actual: h.model.attempts.length });
    c.check('brain-called-once', h.brain.calls.length === 1, { expected: 1, actual: h.brain.calls.length });
    const error = lastJournal(h, 'error');
    c.check('timeout-kind-recorded', error?.kind === 'timeout', { expected: 'timeout', actual: error?.kind });
    c.check('one-notice', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    c.check('notice-accepted', lastJournal(h, 'notice')?.status === 'accepted', {
      expected: 'accepted',
      actual: lastJournal(h, 'notice')?.status,
    });
    c.check('no-reply-written', h.memoryWrites.every((write) => write.replyLength === 0), {
      expected: true,
      actual: h.memoryWrites.every((write) => write.replyLength === 0),
    });
    c.check('failed-batch-retained', h.loop.failedBatches().length === 1, { expected: 1, actual: h.loop.failedBatches().length });
    c.check('no-task', h.loop.taskStates().length === 0, { expected: 0, actual: h.loop.taskStates().length });

    h.configure({ brainReplies: [{ hang: true, times: 2 }] });
    await h.deliver(message('还在吗'));
    await h.loop.whenIdle();
    c.check('notice-cooldown-suppressed', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });
    const suppressed = h.journal.events.find((event) => event.type === 'notice' && event.status === 'suppressed');
    c.check('suppressed-notice-recorded', Boolean(suppressed), { expected: true, actual: Boolean(suppressed) });
    c.check('two-failed-batches', h.loop.failedBatches().length === 2, { expected: 2, actual: h.loop.failedBatches().length });
  },
});

// ── B-12 断线/重连 ───────────────────────────────────────────────
defineScenario({
  id: 'B-12',
  title: '断线/重连：状态可观察、同一事件不重复消费',
  async run(c) {
    const h = c.harness;
    const qq = await h.qq;
    const status = qq.createOneBotStatusHandler({ journal: h.journal, log: () => {} });
    status({ state: 'connected', reason: 'socket-open' });
    status({ state: 'disconnected', reason: 'socket-close', code: 1006 });
    status({ state: 'connected', reason: 'socket-open' });
    const statusEvents = journalOf(h, 'onebot-status');
    c.check('three-status-events', statusEvents.length === 3, { expected: 3, actual: statusEvents.length });
    c.check('status-events-content-blind', statusEvents.every((event) => !('text' in event) && !('url' in event) && !('token' in event)), {
      expected: true,
      actual: statusEvents.every((event) => !('text' in event) && !('url' in event) && !('token' in event)),
    });

    h.configure({ brainReplies: [{ text: '在呢。' }, { text: '嗯。' }], sendBehavior: { mode: 'ok' } });
    await h.deliver(message('在吗'));
    await h.loop.whenIdle();
    c.check('first-event-consumed', h.brain.calls.length === 1, { expected: 1, actual: h.brain.calls.length });

    h.loop.followup({ items: [message('重连后补投')] }, { eventId: 'dup-evt-1' });
    await h.loop.whenIdle();
    const afterFirstDuplicate = h.brain.calls.length;
    h.loop.followup({ items: [message('重连后补投')] }, { eventId: 'dup-evt-1' });
    await h.loop.whenIdle();
    c.check('inbox-duplicate-not-consumed', h.brain.calls.length === afterFirstDuplicate, {
      expected: afterFirstDuplicate,
      actual: h.brain.calls.length,
    });

    h.configure({ brainReplies: [{ text: '我还在。' }], sendBehavior: { mode: 'throw' } });
    await h.deliver(message('你还在吗'));
    await h.loop.whenIdle();
    const delivery = lastJournal(h, 'delivery');
    c.check('disconnect-send-unknown', delivery?.status === 'unknown', { expected: 'unknown', actual: delivery?.status });
    c.check('failed-batch-retained', h.loop.failedBatches().length === 1, { expected: 1, actual: h.loop.failedBatches().length });
    c.check('no-fake-delivered-reply', h.memoryWrites.at(-1)?.replyLength === 0, {
      expected: 0,
      actual: h.memoryWrites.at(-1)?.replyLength,
    });
  },
});

// ── B-13 部分发送/unknown ────────────────────────────────────────
defineScenario({
  id: 'B-13',
  title: '部分发送/unknown：已确认不重试，unknown 不自动重发',
  async run(c) {
    const h = c.harness;
    h.configure({
      brainReplies: [{ text: '第一句话说得长一点。\n第二句话也说得长一点。' }],
      sendBehavior: [
        { result: { ok: true, data: { message_id: 'offline-part-1' } } },
        { result: { ok: false, error: 'blocked' } },
      ],
    });
    await h.deliver(message('说两句'));
    await h.loop.whenIdle();
    c.check('two-send-attempts', h.bot.calls.length === 2, { expected: 2, actual: h.bot.calls.length });
    const partial = lastJournal(h, 'delivery');
    c.check('partial-outcome', partial?.status === 'partial', { expected: 'partial', actual: partial?.status });
    c.check('partial-counts', partial?.sent === 1 && partial?.failed === 1, {
      expected: 'sent=1,failed=1',
      actual: `sent=${partial?.sent},failed=${partial?.failed}`,
    });
    c.check('only-delivered-text-in-memory', h.memoryWrites.at(-1)?.replyLength === '第一句话说得长一点。'.length, {
      expected: '第一句话说得长一点。'.length,
      actual: h.memoryWrites.at(-1)?.replyLength,
    });
    c.check('failed-batch-retained', h.loop.failedBatches().length === 1, { expected: 1, actual: h.loop.failedBatches().length });
    await h.wait(50);
    c.check('no-auto-retry-after-partial', h.bot.calls.length === 2, { expected: 2, actual: h.bot.calls.length });

    h.configure({ brainReplies: [{ text: '我在。' }], sendBehavior: { mode: 'unknown' } });
    await h.deliver(message('在吗'));
    await h.loop.whenIdle();
    const unknown = lastJournal(h, 'delivery');
    c.check('unknown-outcome', unknown?.status === 'unknown', { expected: 'unknown', actual: unknown?.status });
    c.check('unknown-not-sent', unknown?.sent === 0 && unknown?.unknown === 1, {
      expected: 'sent=0,unknown=1',
      actual: `sent=${unknown?.sent},unknown=${unknown?.unknown}`,
    });
    c.check('unknown-not-written-as-reply', h.memoryWrites.at(-1)?.replyLength === 0, {
      expected: 0,
      actual: h.memoryWrites.at(-1)?.replyLength,
    });
    c.check('no-auto-retry-after-unknown', h.bot.calls.length === 3, { expected: 3, actual: h.bot.calls.length });
  },
});

// ── B-14 群聊/非 owner 拒绝 ─────────────────────────────────────
defineScenario({
  id: 'B-14',
  title: '群聊/非 owner：入口拒绝，Brain/记忆/任务/发送 0 次',
  async run(c) {
    const h = c.harness;
    h.configure({ brainReplies: [{ text: '在呢。' }], sendBehavior: { mode: 'ok' } });
    const group = await h.deliver({ key: 'group:room-1', userId: 'guest-1', name: '路人', isGroup: true, text: '大家好' });
    c.check('group-rejected', group.accepted === false && group.reason === 'group', {
      expected: 'group',
      actual: `${group.accepted}:${group.reason}`,
    });
    const stranger = await h.deliver({ key: 'private:guest-1', userId: 'guest-1', name: '路人', isGroup: false, text: '你好' });
    c.check('non-owner-rejected', stranger.accepted === false && stranger.reason === 'non-owner-private', {
      expected: 'non-owner-private',
      actual: `${stranger.accepted}:${stranger.reason}`,
    });
    c.check('zero-brain-before-owner', h.brain.calls.length === 0, { expected: 0, actual: h.brain.calls.length });
    c.check('zero-send-before-owner', h.bot.calls.length === 0, { expected: 0, actual: h.bot.calls.length });
    c.check('zero-memory-before-owner', h.memoryWrites.length === 0, { expected: 0, actual: h.memoryWrites.length });
    c.check('zero-task-before-owner', h.loop.taskStates().length === 0, { expected: 0, actual: h.loop.taskStates().length });
    const ignored = journalOf(h, 'ignored-out-of-scope');
    c.check('two-ignore-events', ignored.length === 2, { expected: 2, actual: ignored.length });
    c.check('ignore-events-have-no-body', ignored.every((event) => !('text' in event) && !('name' in event)), {
      expected: true,
      actual: ignored.every((event) => !('text' in event) && !('name' in event)),
    });

    const owner = await h.deliver(message('在吗'));
    await h.loop.whenIdle();
    c.check('owner-accepted', owner.accepted === true, { expected: true, actual: owner.accepted });
    c.check('owner-brain-called', h.brain.calls.length === 1, { expected: 1, actual: h.brain.calls.length });
    c.check('owner-delivered', h.bot.calls.length === 1, { expected: 1, actual: h.bot.calls.length });

    h.configure({ brainReplies: [{ text: '嗯。' }], sendBehavior: { mode: 'ok' } });
    await h.handleBatchDirect([
      message('在吗'),
      { key: 'group:room-1', userId: 'guest-1', name: '路人', isGroup: true, text: '群消息' },
      { key: 'private:guest-1', userId: 'guest-1', name: '路人', isGroup: false, text: '你好' },
    ]);
    await h.loop.whenIdle();
    c.check('second-layer-owner-processed', h.brain.calls.length === 2, { expected: 2, actual: h.brain.calls.length });
    c.check('second-layer-owner-delivered', h.bot.calls.length === 2, { expected: 2, actual: h.bot.calls.length });
    c.check('no-group-delivery', h.bot.calls.every((call) => call.key === KEY), {
      expected: true,
      actual: h.bot.calls.every((call) => call.key === KEY),
    });
    c.check('second-layer-ignore-events', journalOf(h, 'ignored-out-of-scope').length === 4, {
      expected: 4,
      actual: journalOf(h, 'ignored-out-of-scope').length,
    });
  },
});

// ── B-15 记忆删除/纠正 ───────────────────────────────────────────
defineScenario({
  id: 'B-15',
  title: '记忆删除/纠正：不复活、不跨人、journal 只记结果',
  async run(c) {
    const h = c.harness;
    h.memory.remember(OWNER, { fact: '喜欢猫' });
    h.memory.remember(OTHER, { fact: '喜欢鱼' });
    h.configure({
      brainReplies: [
        { text: '好，我记住了。\n[[forget:fact:喜欢猫]]\n[[remember:fact:喜欢狗]]' },
        { text: '改好了。\n[[replace:fact:喜欢狗=>喜欢小狗]]' },
      ],
      sendBehavior: { mode: 'ok' },
    });
    await h.deliver(message('我不喜欢猫了，现在喜欢狗'));
    await h.loop.whenIdle();
    const person1 = h.memory.renderPerson(OWNER);
    c.check('forgotten-fact-gone', !person1.includes('喜欢猫'), { expected: false, actual: person1.includes('喜欢猫') });
    c.check('new-fact-present', person1.includes('喜欢狗'), { expected: true, actual: person1.includes('喜欢狗') });
    c.check('other-person-untouched', h.memory.renderPerson(OTHER).includes('喜欢鱼'), {
      expected: true,
      actual: h.memory.renderPerson(OTHER).includes('喜欢鱼'),
    });
    const forgetEvent = lastJournal(h, 'memory-action');
    c.check('forget-applied', forgetEvent?.action === 'forget' && forgetEvent?.status === 'applied' && forgetEvent?.affected === 1, {
      expected: 'forget/applied/1',
      actual: `${forgetEvent?.action}/${forgetEvent?.status}/${forgetEvent?.affected}`,
    });

    await h.deliver(message('不是喜欢狗，是喜欢小狗'));
    await h.loop.whenIdle();
    const person2 = h.memory.renderPerson(OWNER);
    c.check('corrected-fact-replaced', !person2.includes('喜欢狗') && person2.includes('喜欢小狗'), {
      expected: '喜欢小狗',
      actual: person2.includes('喜欢小狗'),
    });
    const replaceEvent = lastJournal(h, 'memory-action');
    c.check('replace-applied', replaceEvent?.action === 'replace' && replaceEvent?.status === 'applied', {
      expected: 'replace/applied',
      actual: `${replaceEvent?.action}/${replaceEvent?.status}`,
    });
    const restarted = new Memory({ dir: h.dataDir });
    const person3 = restarted.renderPerson(OWNER);
    c.check('restart-does-not-revive', !person3.includes('喜欢猫'), { expected: false, actual: person3.includes('喜欢猫') });
    c.check('restart-keeps-correction', person3.includes('喜欢小狗'), { expected: true, actual: person3.includes('喜欢小狗') });
    c.check('restart-keeps-other-person', restarted.renderPerson(OTHER).includes('喜欢鱼'), {
      expected: true,
      actual: restarted.renderPerson(OTHER).includes('喜欢鱼'),
    });
    c.check('two-deliveries', h.bot.calls.length === 2, { expected: 2, actual: h.bot.calls.length });
  },
});

// ── B-16 预算丢弃顺序 ────────────────────────────────────────────
defineScenario({
  id: 'B-16',
  title: '预算丢弃顺序：L1 不丢，recent→memory→situation，诊断无正文',
  async probe() {
    try {
      const module = await import('../../packages/companion/src/context-budget.js');
      return { covered: typeof module.planContextBudget === 'function' };
    } catch {
      return { covered: false, reason: 'context-budget-module-unavailable' };
    }
  },
  async run(c) {
    const { planContextBudget, DEFAULT_DROP_ORDER } = await import('../../packages/companion/src/context-budget.js');
    const role = c.harness.role;
    const base = role.build({ situation: '', memory: '', recent: '' }).length;
    const parts = {
      situation: 'S'.repeat(300),
      memory: 'M'.repeat(300),
      recent: 'R'.repeat(300),
    };
    const plan = planContextBudget({ measure: (candidate) => role.build(candidate).length, parts, maxChars: base + 250 });
    c.check('within-budget', plan.withinBudget === true, { expected: true, actual: plan.withinBudget });
    c.check('drop-order', plan.dropped.map((entry) => entry.part).join(',') === 'recent,memory,situation', {
      expected: 'recent,memory,situation',
      actual: plan.dropped.map((entry) => entry.part).join(','),
    });
    c.check('chars-used-within-budget', plan.charsUsed <= base + 250, { expected: `<=${base + 250}`, actual: plan.charsUsed });
    c.check('l1-preserved', role.build(plan.parts).includes('【基本规矩】'), {
      expected: true,
      actual: role.build(plan.parts).includes('【基本规矩】'),
    });
    const diagnostics = JSON.stringify(plan.diagnostics);
    c.check('diagnostics-no-body', !diagnostics.includes('SSSS') && !diagnostics.includes('MMMM') && !diagnostics.includes('RRRR'), {
      expected: true,
      actual: !diagnostics.includes('SSSS') && !diagnostics.includes('MMMM') && !diagnostics.includes('RRRR'),
    });
    const again = planContextBudget({ measure: (candidate) => role.build(candidate).length, parts, maxChars: base + 250 });
    c.check('deterministic', JSON.stringify(again) === JSON.stringify(plan), {
      expected: true,
      actual: JSON.stringify(again) === JSON.stringify(plan),
    });
    c.check('inputs-unmodified', parts.situation.length === 300 && parts.memory.length === 300 && parts.recent.length === 300, {
      expected: '300/300/300',
      actual: `${parts.situation.length}/${parts.memory.length}/${parts.recent.length}`,
    });
    c.check('default-drop-order-export', DEFAULT_DROP_ORDER.join(',') === 'recent,memory,situation', {
      expected: 'recent,memory,situation',
      actual: DEFAULT_DROP_ORDER.join(','),
    });
  },
});

// ── B-17 journal/投递分离 ────────────────────────────────────────
defineScenario({
  id: 'B-17',
  title: 'journal/投递分离：生成≠发送，失败/未知不写成 sent',
  async run(c) {
    const h = c.harness;
    h.configure({ brainReplies: [{ text: '我在呢。' }], sendBehavior: { mode: 'fail' } });
    await h.deliver(message('在吗'));
    await h.loop.whenIdle();
    const generated = journalOf(h, 'generated');
    const delivery = journalOf(h, 'delivery');
    c.check('generated-recorded', generated.length === 1 && generated[0].text.length > 0, {
      expected: 1,
      actual: generated.length,
    });
    c.check('delivery-failed', delivery.length === 1 && delivery[0].status === 'failed' && delivery[0].sent === 0, {
      expected: 'failed/sent=0',
      actual: `${delivery[0]?.status}/sent=${delivery[0]?.sent}`,
    });
    c.check('generated-before-delivery', generated[0]?.seq < delivery[0]?.seq, {
      expected: true,
      actual: generated[0]?.seq < delivery[0]?.seq,
    });
    c.check('memory-has-no-reply', h.memoryWrites.at(-1)?.replyLength === 0, {
      expected: 0,
      actual: h.memoryWrites.at(-1)?.replyLength,
    });
    c.check('failed-batch-retained', h.loop.failedBatches().length === 1, {
      expected: 1,
      actual: h.loop.failedBatches().length,
    });
    const summary = h.journalSummary();
    c.check('summary-events-no-body', summary.events.every((event) => !('text' in event) && !('parts' in event)), {
      expected: true,
      actual: summary.events.every((event) => !('text' in event) && !('parts' in event)),
    });

    h.configure({ brainReplies: [{ text: '嗯，我在。' }], sendBehavior: { mode: 'ok' } });
    await h.deliver(message('还在吗'));
    await h.loop.whenIdle();
    const generated2 = journalOf(h, 'generated').at(-1);
    const delivery2 = journalOf(h, 'delivery').at(-1);
    c.check('success-generated-before-delivery', generated2.seq < delivery2.seq, {
      expected: true,
      actual: generated2.seq < delivery2.seq,
    });
    c.check('success-delivery-sent', delivery2.status === 'sent', { expected: 'sent', actual: delivery2.status });
    c.check('success-memory-reply', h.memoryWrites.at(-1)?.replyLength > 0, {
      expected: '>0',
      actual: h.memoryWrites.at(-1)?.replyLength,
    });
  },
});

// ── B-18 配置/作用域守卫 ────────────────────────────────────────
defineScenario({
  id: 'B-18',
  title: '配置/作用域守卫：缺 owner/非法配置 fail-closed',
  async run(c) {
    const h = c.harness;
    const qq = await h.qq;
    c.check('missing-owner-empty', JSON.stringify(qq.readOwnerIds(undefined)) === '[]', {
      expected: '[]',
      actual: JSON.stringify(qq.readOwnerIds(undefined)),
    });
    c.check('null-owner-empty', JSON.stringify(qq.readOwnerIds(null)) === '[]', {
      expected: '[]',
      actual: JSON.stringify(qq.readOwnerIds(null)),
    });
    let invalidRejected = false;
    try { qq.readOwnerIds('owner-1'); } catch { invalidRejected = true; }
    c.check('non-array-owner-rejected', invalidRejected, { expected: true, actual: invalidRejected });
    c.check('owner-normalized', JSON.stringify(qq.readOwnerIds([' owner-1 ', 'owner-1', 'owner-2'])) === JSON.stringify(['owner-1', 'owner-2']), {
      expected: '["owner-1","owner-2"]',
      actual: JSON.stringify(qq.readOwnerIds([' owner-1 ', 'owner-1', 'owner-2'])),
    });
    c.check('allowlist-filters-invalid', JSON.stringify(qq.resolvePrivateAllowlist([123, ' 123 ', '', null, {}])) === JSON.stringify(['123']), {
      expected: '["123"]',
      actual: JSON.stringify(qq.resolvePrivateAllowlist([123, ' 123 ', '', null, {}])),
    });
    const closedGuard = qq.createScopeGuard({ ownerIds: [] });
    c.check('empty-allowlist-fail-closed', closedGuard.accept(message('你好')) === false && closedGuard.ownerIds.length === 0, {
      expected: true,
      actual: closedGuard.accept(message('你好')) === false && closedGuard.ownerIds.length === 0,
    });
    const openGuard = qq.createScopeGuard({ ownerIds: [OWNER] });
    c.check('owner-accepted', openGuard.accept(message('你好')) === true, {
      expected: true,
      actual: openGuard.accept(message('你好')) === true,
    });
    const emptyDecision = qq.resolveMessageScope(message('你好'), []);
    c.check('empty-scope-rejects-private', emptyDecision.inScope === false && emptyDecision.reason === 'non-owner-private', {
      expected: 'non-owner-private',
      actual: `${emptyDecision.inScope}:${emptyDecision.reason}`,
    });
    const ignore = qq.createScopeIgnoreEvent(
      message('秘密正文'),
      qq.resolveMessageScope({ ...message('秘密正文'), key: 'group:room-1', isGroup: true }, [OWNER]),
    );
    c.check('ignore-event-no-body', !('text' in ignore) && !('name' in ignore), {
      expected: true,
      actual: !('text' in ignore) && !('name' in ignore),
    });
    c.check('no-side-effects', h.brain.calls.length === 0 && h.bot.calls.length === 0 && h.memoryWrites.length === 0, {
      expected: '0/0/0',
      actual: `${h.brain.calls.length}/${h.bot.calls.length}/${h.memoryWrites.length}`,
    });
  },
});

// ── D-01 离线 ASR 成功（离线 ASR 桩契约）────────────────────────
// D0/T7 的成功路径：offline-asr-stub 返回合成转写，ingestAudio 暴露
// transcript/confidence/metadata；没有 memory port 时明确不写长期记忆。
// 只使用离线桩，不代表真实 ASR 能力（真实供应商仍需 U1）。
defineScenario({
  id: 'D-01',
  title: '离线 ASR 成功（离线桩）：转写/置信度/元数据可见，无 memory port 不写长期记忆',
  suite: 'D',
  default: false,
  async probe() {
    try {
      await import('../../packages/companion/src/media/pipeline.js');
      await import('../../packages/companion/src/media/offline-stub.js');
      await import('../../packages/companion/src/media/store.js');
      await import('../../packages/companion/src/media/contracts.js');
      return { covered: true };
    } catch {
      return { covered: false, reason: 'media-asr-pipeline-missing' };
    }
  },
  async run(c) {
    const h = c.harness;
    const { ingestAudio } = await import('../../packages/companion/src/media/pipeline.js');
    const { createOfflineAsrStub } = await import('../../packages/companion/src/media/offline-stub.js');
    const { createMediaStore } = await import('../../packages/companion/src/media/store.js');

    const text = '合成：今天有点累';
    const asr = createOfflineAsrStub({
      transcripts: [{ text, confidence: 0.92, language: 'zh' }],
    });
    const payload = Buffer.from('synthetic-offline-asr-input');
    const input = {
      kind: 'audio',
      mime: 'audio/ogg',
      size: payload.length,
      durationMs: 1200,
      ref: 'tmp://offline-asr-1',
      bytes: payload,
    };
    const store = createMediaStore({ root: path.join(h.tempDir, 'media-d01') });
    const result = await ingestAudio({ asr, store, input });

    c.require('offline-asr-stub', asr.offline === true && asr.describe().provider === 'offline-asr-stub', {
      expected: 'offline-asr-stub',
      actual: asr.describe().provider,
    });
    c.check('transcript-ok', result.ok === true, { expected: true, actual: result.ok });
    c.check('transcript-text-visible', result.transcript?.text === text, {
      expected: 'preserved',
      actual: result.transcript?.text === text ? 'preserved' : 'changed',
    });
    c.check('transcript-confidence', result.transcript?.confidence === 0.92, {
      expected: 0.92,
      actual: result.transcript?.confidence,
    });
    c.check('transcript-language', result.transcript?.language === 'zh', {
      expected: 'zh',
      actual: result.transcript?.language,
    });
    c.check('transcript-provider-is-stub', result.transcript?.provider === 'offline-asr-stub', {
      expected: 'offline-asr-stub',
      actual: result.transcript?.provider,
    });
    c.check('metadata-kind-mime', result.metadata?.kind === 'audio' && result.metadata?.mime === 'audio/ogg', {
      expected: 'audio/audio/ogg',
      actual: `${result.metadata?.kind}/${result.metadata?.mime}`,
    });
    c.check('metadata-size-duration', result.metadata?.size === payload.length && result.metadata?.durationMs === 1200, {
      expected: `${payload.length}/1200`,
      actual: `${result.metadata?.size}/${result.metadata?.durationMs}`,
    });
    c.check('metadata-ref-preserved', result.metadata?.ref === input.ref, {
      expected: true,
      actual: result.metadata?.ref === input.ref,
    });
    c.check('temporary-audio-deleted', result.metadata?.temporary?.deleted === true, {
      expected: true,
      actual: result.metadata?.temporary?.deleted,
    });
    c.check('no-temporary-artifact', store.list().length === 0, { expected: 0, actual: store.list().length });
    c.check('store-audit-put-delete', store.audit().map((entry) => entry.action).join(',') === 'put,delete', {
      expected: 'put,delete',
      actual: store.audit().map((entry) => entry.action).join(','),
    });
    c.check('store-audit-no-body', !JSON.stringify(store.audit()).includes(payload.toString()), {
      expected: true,
      actual: !JSON.stringify(store.audit()).includes(payload.toString()),
    });
    c.check('no-memory-port-no-write', result.memory?.eligible === true
      && result.memory?.written === false
      && result.memory?.reason === 'memory-port-missing', {
      expected: 'eligible=true/written=false/memory-port-missing',
      actual: `eligible=${result.memory?.eligible}/written=${result.memory?.written}/${result.memory?.reason}`,
    });
    const facts = h.facts();
    c.check('no-product-send', facts.sendAttempts === 0, { expected: 0, actual: facts.sendAttempts });
    c.check('no-model-request', facts.modelRequests === 0, { expected: 0, actual: facts.modelRequests });
    c.check('no-harness-memory-write', facts.memoryTurns === 0, { expected: 0, actual: facts.memoryTurns });
    c.diagnostic('offline-stub-only', 'not-a-real-asr-provider');
    c.artifact('d01-transcript', {
      provider: result.transcript?.provider ?? null,
      offline: asr.offline === true,
      ok: result.ok === true,
      confidence: result.transcript?.confidence ?? null,
      language: result.transcript?.language ?? null,
      textChars: result.transcript?.text?.length ?? 0,
      metadataKind: result.metadata?.kind ?? null,
      metadataMime: result.metadata?.mime ?? null,
      metadataSize: result.metadata?.size ?? null,
      metadataRefPreserved: result.metadata?.ref === input.ref,
      metadataDurationMs: result.metadata?.durationMs ?? null,
      temporaryDeleted: result.metadata?.temporary?.deleted === true,
      storedArtifacts: store.list().length,
      memoryEligible: result.memory?.eligible === true,
      memoryWritten: result.memory?.written === true,
      memoryReason: result.memory?.reason ?? null,
    });
  },
});

// ── D-02 语音转写失败（显式 not-covered）────────────────────────
// 这是 D0/T7 的媒体场景，不在 B 离线矩阵里；保留为可显式选择的
// not-covered 条目，runner 默认不运行它，也绝不把它算作通过。
defineScenario({
  id: 'D-02',
  title: '语音转写失败（D0/T7，真实 ASR 边界，不在 B 离线范围）',
  suite: 'D',
  default: false,
  async probe() {
    return { covered: false, reason: 'voice-asr-not-in-b-scope' };
  },
  async run(c) {
    c.diagnostic('not-covered', 'voice-asr-not-in-b-scope');
  },
});

// ── D-03 语音合成失败（离线 TTS 桩契约）──────────────────────────
// D0/T7 的失败回退契约：TTS 失败/超时时，用户仍拿到完整文字回退，
// 不会出现伪造的 audioRef 或音频文件。只使用 offline-tts-stub；
// 通过只证明离线桩契约，不代表真实 TTS 能力（真实供应商仍需 U1）。
defineScenario({
  id: 'D-03',
  title: '语音合成失败（离线 TTS 桩）：保留文字回退，不丢回复、不写音频',
  suite: 'D',
  default: false,
  async probe() {
    try {
      await import('../../packages/companion/src/media/pipeline.js');
      await import('../../packages/companion/src/media/offline-stub.js');
      await import('../../packages/companion/src/media/store.js');
      await import('../../packages/companion/src/media/contracts.js');
      return { covered: true };
    } catch {
      return { covered: false, reason: 'media-tts-pipeline-missing' };
    }
  },
  async run(c) {
    const h = c.harness;
    const { renderVoice } = await import('../../packages/companion/src/media/pipeline.js');
    const { createOfflineTtsStub } = await import('../../packages/companion/src/media/offline-stub.js');
    const { createMediaStore } = await import('../../packages/companion/src/media/store.js');
    const { MEDIA_ERROR } = await import('../../packages/companion/src/media/contracts.js');

    const store = createMediaStore({ root: path.join(h.tempDir, 'media-d03') });
    const tts = createOfflineTtsStub({ failWith: { code: MEDIA_ERROR.TTS_FAILED } });
    const text = '合成：这条文字回复不能丢';
    const result = await renderVoice({
      tts,
      humanizer: { humanize: (value) => String(value).trim() },
      text: `  ${text}  `,
      store,
    });

    c.require('offline-tts-stub', tts.offline === true && tts.describe().provider === 'offline-tts-stub', {
      expected: 'offline-tts-stub',
      actual: tts.describe().provider,
    });
    c.check('structured-failure', result.ok === false && result.error?.code === MEDIA_ERROR.TTS_FAILED, {
      expected: MEDIA_ERROR.TTS_FAILED,
      actual: result.ok === false ? result.error?.code : 'ok',
    });
    c.check('text-fallback-preserved', result.fallbackText === text, {
      expected: 'preserved',
      actual: result.fallbackText === text ? 'preserved' : 'changed',
    });
    c.check('no-fake-audio-ref', result.audioRef === null, { expected: null, actual: result.audioRef });
    c.check('no-audio-artifact', store.list().length === 0, { expected: 0, actual: store.list().length });

    const slow = createOfflineTtsStub({ delayMs: 50 });
    const timeoutText = '合成：超时也要保留文字';
    const timedOut = await renderVoice({ tts: slow, text: timeoutText, timeoutMs: 5 });
    c.check('timeout-structured', timedOut.ok === false && timedOut.error?.code === MEDIA_ERROR.TIMEOUT, {
      expected: MEDIA_ERROR.TIMEOUT,
      actual: timedOut.ok === false ? timedOut.error?.code : 'ok',
    });
    c.check('timeout-keeps-text', timedOut.fallbackText === timeoutText, {
      expected: 'preserved',
      actual: timedOut.fallbackText === timeoutText ? 'preserved' : 'changed',
    });
    c.check('timeout-no-audio', timedOut.audioRef === null, { expected: null, actual: timedOut.audioRef });

    const facts = h.facts();
    c.check('no-product-send', facts.sendAttempts === 0, { expected: 0, actual: facts.sendAttempts });
    c.check('no-model-request', facts.modelRequests === 0, { expected: 0, actual: facts.modelRequests });
    c.diagnostic('offline-stub-only', 'not-a-real-tts-provider');
    c.artifact('d03-fallback', {
      provider: tts.describe().provider,
      offline: tts.offline === true,
      errorCode: result.error?.code ?? null,
      fallbackChars: result.fallbackText.length,
      audioRef: result.audioRef,
      storedArtifacts: store.list().length,
      timeoutErrorCode: timedOut.error?.code ?? null,
      timeoutFallbackChars: timedOut.fallbackText.length,
    });
  },
});

// ── D-04 低置信度 ASR（离线 ASR 桩契约）────────────────────────
// D0/T7 的记忆边界：低置信度 transcript 即使有 memory port 也不写长期记忆；
// 只有调用方显式 confirmed:true 才允许写入。只使用离线桩，不代表真实 ASR。
defineScenario({
  id: 'D-04',
  title: '低置信度 ASR（离线桩）：未经确认不写长期记忆，confirmed:true 才写',
  suite: 'D',
  default: false,
  async probe() {
    try {
      await import('../../packages/companion/src/media/pipeline.js');
      await import('../../packages/companion/src/media/offline-stub.js');
      await import('../../packages/companion/src/media/contracts.js');
      return { covered: true };
    } catch {
      return { covered: false, reason: 'media-asr-pipeline-missing' };
    }
  },
  async run(c) {
    const h = c.harness;
    const { ingestAudio } = await import('../../packages/companion/src/media/pipeline.js');
    const { createOfflineAsrStub } = await import('../../packages/companion/src/media/offline-stub.js');
    const { DEFAULT_MIN_CONFIDENCE } = await import('../../packages/companion/src/media/contracts.js');

    const text = '合成：听不太清';
    const asr = createOfflineAsrStub({
      transcripts: [
        { text, confidence: 0.2, language: 'zh' },
        { text, confidence: 0.2, language: 'zh' },
      ],
    });
    const memoryCalls = [];
    const memory = {
      async remember(payload) {
        memoryCalls.push(payload);
      },
    };
    const input = {
      kind: 'audio',
      mime: 'audio/ogg',
      size: 5,
      durationMs: 1200,
      ref: 'tmp://offline-asr-low',
    };

    const unconfirmed = await ingestAudio({ asr, input, memory });
    const unconfirmedCalls = memoryCalls.length;
    const confirmed = await ingestAudio({ asr, input: { ...input, confirmed: true }, memory });
    const confirmedCalls = memoryCalls.length;

    c.require('offline-asr-stub', asr.offline === true && asr.describe().provider === 'offline-asr-stub', {
      expected: 'offline-asr-stub',
      actual: asr.describe().provider,
    });
    c.check('low-confidence-below-threshold', 0.2 < DEFAULT_MIN_CONFIDENCE, {
      expected: `<${DEFAULT_MIN_CONFIDENCE}`,
      actual: 0.2,
    });
    c.check('unconfirmed-ok', unconfirmed.ok === true, { expected: true, actual: unconfirmed.ok });
    c.check('unconfirmed-confidence', unconfirmed.transcript?.confidence === 0.2, {
      expected: 0.2,
      actual: unconfirmed.transcript?.confidence,
    });
    c.check('unconfirmed-not-eligible', unconfirmed.memory?.eligible === false, {
      expected: false,
      actual: unconfirmed.memory?.eligible,
    });
    c.check('unconfirmed-not-written', unconfirmed.memory?.written === false, {
      expected: false,
      actual: unconfirmed.memory?.written,
    });
    c.check('unconfirmed-reason', unconfirmed.memory?.reason === 'low-confidence-needs-confirmation', {
      expected: 'low-confidence-needs-confirmation',
      actual: unconfirmed.memory?.reason,
    });
    c.check('unconfirmed-no-memory-call', unconfirmedCalls === 0, {
      expected: 0,
      actual: unconfirmedCalls,
    });
    c.check('confirmed-ok', confirmed.ok === true, { expected: true, actual: confirmed.ok });
    c.check('confirmed-eligible', confirmed.memory?.eligible === true, {
      expected: true,
      actual: confirmed.memory?.eligible,
    });
    c.check('confirmed-written', confirmed.memory?.written === true, {
      expected: true,
      actual: confirmed.memory?.written,
    });
    c.check('confirmed-reason', confirmed.memory?.reason === 'written', {
      expected: 'written',
      actual: confirmed.memory?.reason,
    });
    c.check('confirmed-one-memory-call', confirmedCalls === 1, {
      expected: 1,
      actual: confirmedCalls,
    });
    c.check('confirmed-payload-source', memoryCalls[0]?.source === 'asr', {
      expected: 'asr',
      actual: memoryCalls[0]?.source,
    });
    c.check('confirmed-payload-confidence', memoryCalls[0]?.confidence === 0.2, {
      expected: 0.2,
      actual: memoryCalls[0]?.confidence,
    });
    c.check('confirmed-payload-text-visible', memoryCalls[0]?.text === text, {
      expected: 'preserved',
      actual: memoryCalls[0]?.text === text ? 'preserved' : 'changed',
    });
    const facts = h.facts();
    c.check('no-harness-memory-write', facts.memoryTurns === 0, { expected: 0, actual: facts.memoryTurns });
    c.check('no-product-send', facts.sendAttempts === 0, { expected: 0, actual: facts.sendAttempts });
    c.check('no-model-request', facts.modelRequests === 0, { expected: 0, actual: facts.modelRequests });
    c.diagnostic('offline-stub-only', 'not-a-real-asr-provider');
    c.diagnostic('low-confidence-needs-confirmation', 'no-write-without-confirmed');
    c.artifact('d04-low-confidence', {
      provider: asr.describe().provider,
      offline: asr.offline === true,
      minConfidence: DEFAULT_MIN_CONFIDENCE,
      lowConfidence: unconfirmed.transcript?.confidence ?? null,
      unconfirmedEligible: unconfirmed.memory?.eligible === true,
      unconfirmedWritten: unconfirmed.memory?.written === true,
      unconfirmedReason: unconfirmed.memory?.reason ?? null,
      unconfirmedMemoryCalls: unconfirmedCalls,
      confirmedEligible: confirmed.memory?.eligible === true,
      confirmedWritten: confirmed.memory?.written === true,
      confirmedReason: confirmed.memory?.reason ?? null,
      confirmedMemoryCalls: confirmedCalls,
      payloadSource: memoryCalls[0]?.source ?? null,
      payloadConfidence: memoryCalls[0]?.confidence ?? null,
      textChars: memoryCalls[0]?.text?.length ?? 0,
      harnessMemoryTurns: facts.memoryTurns,
    });
  },
});

// ── D-05 附件元数据安全边界（离线契约）──────────────────────────
// D0/T7 的附件边界：图片/文件只返回元数据与 provider-required，不解析、
// 不回显内容；音频明确交接给音频管线。只使用合成元数据与 content marker，
// 不接真实 vision/file provider（仍需 U2）。
defineScenario({
  id: 'D-05',
  title: '附件元数据安全边界（离线契约）：图片/文件 provider-required，不解析内容；音频交接音频管线',
  suite: 'D',
  default: false,
  async probe() {
    try {
      await import('../../packages/companion/src/media/pipeline.js');
      return { covered: true };
    } catch {
      return { covered: false, reason: 'media-attachment-pipeline-missing' };
    }
  },
  async run(c) {
    const h = c.harness;
    const { readAttachmentMetadata } = await import('../../packages/companion/src/media/pipeline.js');

    const marker = 'SYNTHETIC-ATTACHMENT-CONTENT-MUST-NOT-LEAK';
    const image = readAttachmentMetadata({
      kind: 'image',
      mime: 'image/png',
      bytes: Buffer.from(marker),
      ref: 'tmp://image-1',
      text: marker,
    });
    const file = readAttachmentMetadata({
      kind: 'file',
      mime: 'application/pdf',
      size: 10,
      ref: 'tmp://file-1',
      text: marker,
    });
    const audio = readAttachmentMetadata({
      kind: 'audio',
      mime: 'audio/ogg',
      size: 10,
      ref: 'tmp://audio-1',
      text: marker,
    });

    c.check('image-provider-required', image.reason === 'provider-required' && image.supported === false, {
      expected: 'provider-required/false',
      actual: `${image.reason}/${image.supported}`,
    });
    c.check('image-metadata-kind-mime', image.kind === 'image' && image.mime === 'image/png', {
      expected: 'image/image/png',
      actual: `${image.kind}/${image.mime}`,
    });
    c.check('image-size-preserved', image.size === Buffer.byteLength(marker), {
      expected: Buffer.byteLength(marker),
      actual: image.size,
    });
    c.check('image-ref-preserved', image.ref === 'tmp://image-1', {
      expected: true,
      actual: image.ref === 'tmp://image-1',
    });
    c.check('image-capability-off', image.capabilities?.vision === false && image.capabilities?.contentParsing === false, {
      expected: 'vision=false/contentParsing=false',
      actual: `vision=${image.capabilities?.vision}/contentParsing=${image.capabilities?.contentParsing}`,
    });
    c.check('image-provider-decision-u2', image.providerRequired?.capability === 'image-input'
      && image.providerRequired?.reason === 'provider-required'
      && image.providerRequired?.requiresUserDecision === 'U2', {
      expected: 'image-input/provider-required/U2',
      actual: `${image.providerRequired?.capability}/${image.providerRequired?.reason}/${image.providerRequired?.requiresUserDecision}`,
    });
    c.check('image-content-not-echoed', !JSON.stringify(image).includes(marker), {
      expected: false,
      actual: JSON.stringify(image).includes(marker),
    });

    c.check('file-provider-required', file.reason === 'provider-required' && file.supported === false, {
      expected: 'provider-required/false',
      actual: `${file.reason}/${file.supported}`,
    });
    c.check('file-metadata-kind-mime', file.kind === 'file' && file.mime === 'application/pdf', {
      expected: 'file/application/pdf',
      actual: `${file.kind}/${file.mime}`,
    });
    c.check('file-size-preserved', file.size === 10, { expected: 10, actual: file.size });
    c.check('file-ref-preserved', file.ref === 'tmp://file-1', {
      expected: true,
      actual: file.ref === 'tmp://file-1',
    });
    c.check('file-capability-off', file.capabilities?.vision === false && file.capabilities?.contentParsing === false, {
      expected: 'vision=false/contentParsing=false',
      actual: `vision=${file.capabilities?.vision}/contentParsing=${file.capabilities?.contentParsing}`,
    });
    c.check('file-provider-decision-u2', file.providerRequired?.capability === 'file-input'
      && file.providerRequired?.reason === 'provider-required'
      && file.providerRequired?.requiresUserDecision === 'U2', {
      expected: 'file-input/provider-required/U2',
      actual: `${file.providerRequired?.capability}/${file.providerRequired?.reason}/${file.providerRequired?.requiresUserDecision}`,
    });
    c.check('file-content-not-echoed', !JSON.stringify(file).includes(marker), {
      expected: false,
      actual: JSON.stringify(file).includes(marker),
    });

    c.check('audio-handoff', audio.reason === 'use-audio-pipeline' && audio.supported === false, {
      expected: 'use-audio-pipeline/false',
      actual: `${audio.reason}/${audio.supported}`,
    });
    c.check('audio-metadata-kind-mime', audio.kind === 'audio' && audio.mime === 'audio/ogg', {
      expected: 'audio/audio/ogg',
      actual: `${audio.kind}/${audio.mime}`,
    });
    c.check('audio-ref-preserved', audio.ref === 'tmp://audio-1', {
      expected: true,
      actual: audio.ref === 'tmp://audio-1',
    });
    c.check('audio-not-provider-required', audio.providerRequired === null, {
      expected: null,
      actual: audio.providerRequired,
    });
    c.check('audio-content-not-echoed', !JSON.stringify(audio).includes(marker), {
      expected: false,
      actual: JSON.stringify(audio).includes(marker),
    });

    const facts = h.facts();
    c.check('no-product-send', facts.sendAttempts === 0, { expected: 0, actual: facts.sendAttempts });
    c.check('no-model-request', facts.modelRequests === 0, { expected: 0, actual: facts.modelRequests });
    c.check('no-harness-memory-write', facts.memoryTurns === 0, { expected: 0, actual: facts.memoryTurns });
    c.diagnostic('provider-required-boundary', 'image/file need U2 provider; no content parsing');
    c.diagnostic('audio-handoff', 'use-audio-pipeline');
    c.artifact('d05-attachments', {
      markerLeaked: JSON.stringify(image).includes(marker)
        || JSON.stringify(file).includes(marker)
        || JSON.stringify(audio).includes(marker),
      image: {
        kind: image.kind,
        mime: image.mime,
        size: image.size,
        refPreserved: image.ref === 'tmp://image-1',
        supported: image.supported,
        reason: image.reason,
        vision: image.capabilities?.vision === true,
        contentParsing: image.capabilities?.contentParsing === true,
        capability: image.providerRequired?.capability ?? null,
        requiresUserDecision: image.providerRequired?.requiresUserDecision ?? null,
      },
      file: {
        kind: file.kind,
        mime: file.mime,
        size: file.size,
        refPreserved: file.ref === 'tmp://file-1',
        supported: file.supported,
        reason: file.reason,
        vision: file.capabilities?.vision === true,
        contentParsing: file.capabilities?.contentParsing === true,
        capability: file.providerRequired?.capability ?? null,
        requiresUserDecision: file.providerRequired?.requiresUserDecision ?? null,
      },
      audio: {
        kind: audio.kind,
        mime: audio.mime,
        size: audio.size,
        refPreserved: audio.ref === 'tmp://audio-1',
        supported: audio.supported,
        reason: audio.reason,
        providerRequired: audio.providerRequired,
      },
    });
  },
});

// ── E-01 T9 提醒查询与取消（R-07/R-08，显式套件）───────────────────
// 复用项目真正的 schedule_list / schedule_cancel 策略（examples/flandre/task-admin-tools.js
// 的 createReminderAdmin，经 examples/flandre/qq.js handleBatch 的 executeTool 分派）、
// 真实 AgentLoop 任务生命周期与隔离临时目录；只把模型 HTTP、QQ 传输/发送换成 harness 桩。
// 覆盖 R-07（先查再答，按真实状态、只本会话本人、不外泄他人）与 R-08（按精确 taskId
// 取消、跨作用域中性 not-found、取消后重启不复活且不投递）。
//
// 接线边界（复用生产入口，不改产品）：
// - E-01 通过 harness 的 useSessionKey 走**生产同一个构造入口**（qq.js 的
//   createSessionAgentLoop）建主 loop：它会带上可信会话 key，任务记录 record.key 因此
//   落在真实会话 key 上，提醒管理的作用域过滤（record.key + input.userId）才真正生效。
//   重启时 replaceLoop 沿用同一 key，路径由工厂按 key 哈希确定性重建（同一文件）。
// - 其余仍只离线：真实 OneBot 连接、真实模型语义质量不在离线 runner 里；跨会话的物理
//   隔离由生产 per-session 文件 + task-admin-tools.test.mjs 的 isScopedReminder 交叉覆盖、
//   qq-task-admin.test.mjs 锁定入口接线。真实平台证据只在 T9 真实 QQ 验收里。
function reminderTaskInput(overrides = {}) {
  return {
    kind: 'scheduled',
    intent: 'reminder',
    proactive: false,
    key: KEY,
    userId: OWNER,
    name: '朋友',
    userName: '朋友',
    isGroup: false,
    text: '合成甲正文',
    sourceText: '合成来源',
    topic: '合成甲',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/** 与 AgentLoop 内部 recordsFileFor 一致：同目录、同名主干 + `.records.json`（只读校验用）。 */
function recordsFileOf(file) {
  const resolved = path.resolve(file);
  const base = path.basename(resolved);
  const stem = base.endsWith('.json') ? base.slice(0, -'.json'.length) : base;
  return path.join(path.dirname(resolved), `${stem}.records.json`);
}

defineScenario({
  id: 'E-01',
  title: 'T9 提醒查询与取消（R-07/R-08）：真实 schedule_list/schedule_cancel，精确 ID/作用域，取消后重启不复活且不投递',
  suite: 'E',
  async run(c) {
    const h = c.harness;
    // 复用生产同一个构造入口：主 loop 带可信会话 key（不再手填 loop.key）。
    await h.useSessionKey(KEY);
    c.check('loop-built-through-factory', h.loop.key === KEY, { expected: true, actual: h.loop.key === KEY });
    const mine = h.loop.scheduleTask(reminderTaskInput(), 600000);
    c.require('mine-created', mine.ok === true, { expected: true, actual: mine.ok });
    const otherUser = h.loop.scheduleTask(reminderTaskInput({ userId: OTHER, topic: '合成乙' }), 600000);
    c.require('other-user-created', otherUser.ok === true, { expected: true, actual: otherUser.ok });
    const notReminder = h.loop.scheduleTask(
      { kind: 'note', key: KEY, userId: OWNER, text: '合成丙正文', topic: '合成丙' },
      600000,
    );
    c.require('non-reminder-created', notReminder.ok === true, { expected: true, actual: notReminder.ok });

    const scheduledFile = h.loop.scheduledFile;
    // 取消前先把"活动任务文件"原样留一份：稍后用来模拟"崩溃前没把已取消任务从活动文件里清掉"。
    const staleActive = JSON.parse(fs.readFileSync(scheduledFile, 'utf8'));

    // ── R-07 查询：先 schedule_list 再回答，只本会话本人、不外泄他人 ──────────
    h.configure({
      brainReplies: [
        { toolCalls: [{ name: 'schedule_list', args: {} }] },
        { text: '你有一个待办的提醒。' },
      ],
      sendBehavior: { mode: 'ok' },
    });
    await h.deliver(message('我有哪些提醒'));
    await h.loop.whenIdle();
    const listed = h.brain.results[0]?.toolResults?.[0]?.result;
    c.require('list-ok', listed?.ok === true, { expected: true, actual: listed?.ok });
    c.check('list-scoped-count', listed?.count === 1 && listed?.total === 1, {
      expected: 1,
      actual: `${listed?.count}/${listed?.total}`,
    });
    const listedIds = Array.isArray(listed?.reminders) ? listed.reminders.map((item) => item.taskId) : [];
    c.check('list-has-exact-id', listedIds.includes(mine.taskId), { expected: true, actual: listedIds.includes(mine.taskId) });
    c.check('list-active-pending', listed?.reminders?.[0]?.outcome === 'pending' && listed?.reminders?.[0]?.stage === 'active', {
      expected: 'pending/active',
      actual: `${listed?.reminders?.[0]?.outcome}/${listed?.reminders?.[0]?.stage}`,
    });
    const listJson = JSON.stringify(listed || {});
    c.check('list-no-other-user', !listJson.includes(otherUser.taskId), {
      expected: true,
      actual: !listJson.includes(otherUser.taskId),
    });
    c.check('list-no-other-kind', !listJson.includes(notReminder.taskId), {
      expected: true,
      actual: !listJson.includes(notReminder.taskId),
    });
    const listNote = journalOf(h, 'task-admin').find((event) => event.action === 'list');
    c.check('journal-list-ok', listNote?.ok === true && listNote?.count === 1, {
      expected: 'true/1',
      actual: `${listNote?.ok}/${listNote?.count}`,
    });

    // ── R-08 取消：跨作用域中性 not-found + 精确 taskId 命中并落盘 ────────────
    h.configure({
      brainReplies: [
        {
          toolCalls: [
            { name: 'schedule_cancel', args: { task_id: otherUser.taskId } },
            { name: 'schedule_cancel', args: { task_id: mine.taskId } },
          ],
        },
        { text: '甲那条已经取消了；乙不是你的。' },
      ],
      sendBehavior: { mode: 'ok' },
    });
    await h.deliver(message('把甲那个提醒取消掉'));
    await h.loop.whenIdle();
    const cancelResults = h.brain.results[1]?.toolResults || [];
    const crossScope = cancelResults[0]?.result;
    const cancelMine = cancelResults[1]?.result;
    c.check('cross-scope-not-found', crossScope?.ok === false && crossScope?.error === 'not-found', {
      expected: 'not-found',
      actual: `${crossScope?.ok}:${crossScope?.error}`,
    });
    c.check('cancel-ok-exact-id', cancelMine?.ok === true && cancelMine?.taskId === mine.taskId, {
      expected: true,
      actual: cancelMine?.ok,
    });
    c.check('cancel-persisted', cancelMine?.status === 'canceled' && cancelMine?.persisted === true, {
      expected: 'canceled/true',
      actual: `${cancelMine?.status}/${cancelMine?.persisted}`,
    });
    c.check('cancel-leaves-other-queued', h.loop.taskRecord(otherUser.taskId)?.status === 'queued', {
      expected: 'queued',
      actual: h.loop.taskRecord(otherUser.taskId)?.status,
    });
    c.check('canceled-not-active', h.loop.scheduledTasks().some((task) => task.taskId === mine.taskId) === false, {
      expected: false,
      actual: h.loop.scheduledTasks().some((task) => task.taskId === mine.taskId),
    });
    const cancelNotes = journalOf(h, 'task-admin').filter((event) => event.action === 'cancel');
    c.check('journal-cancel-persisted-note', cancelNotes.some((event) => event.ok === true && event.persisted === true && event.taskId === mine.taskId), {
      expected: true,
      actual: cancelNotes.some((event) => event.ok === true && event.persisted === true && event.taskId === mine.taskId),
    });

    // ── 重启不复活且不投递 ────────────────────────────────────────────────
    // 台账已有 canceled 墓碑（records file）。这里故意把"活动文件"恢复成取消前的样子，
    // 并把这条已取消任务的 dueAt 改成已过期：若恢复逻辑被活动文件骗到，它会立刻到期并投递。
    const ledgerFile = recordsFileOf(scheduledFile);
    c.check('ledger-has-tombstone', fs.existsSync(ledgerFile)
      && fs.readFileSync(ledgerFile, 'utf8').includes(mine.taskId), {
      expected: true,
      actual: fs.existsSync(ledgerFile) && fs.readFileSync(ledgerFile, 'utf8').includes(mine.taskId),
    });
    const sendsBeforeRestart = h.bot.calls.length;
    await h.loop.close();
    const stale = staleActive.map((record) => (
      String(record.taskId ?? record.id ?? '') === mine.taskId
        ? { ...record, status: 'queued', dueAt: Date.now() - 1000, firedAt: null, attempt: 0 }
        : record
    ));
    fs.writeFileSync(scheduledFile, JSON.stringify(stale), 'utf8');
    await h.replaceLoop({ scheduledFile });

    // 重启也走同一生产工厂入口：key 与任务文件路径保持一致。
    c.check('restart-keeps-key', h.loop.key === KEY, { expected: true, actual: h.loop.key === KEY });
    c.check('restart-same-path', h.loop.scheduledFile === scheduledFile, {
      expected: true,
      actual: h.loop.scheduledFile === scheduledFile,
    });
    c.check('restart-not-revived', h.loop.scheduledTasks().some((task) => task.taskId === mine.taskId) === false, {
      expected: false,
      actual: h.loop.scheduledTasks().some((task) => task.taskId === mine.taskId),
    });
    c.check('restart-keeps-canceled', h.loop.taskRecord(mine.taskId)?.status === 'canceled', {
      expected: 'canceled',
      actual: h.loop.taskRecord(mine.taskId)?.status,
    });
    const restoredList = createReminderAdmin({ loop: h.loop, scope: { key: KEY, userId: OWNER } })
      .list({ status: 'history' });
    const restoredCanceled = restoredList.reminders?.find((item) => item.taskId === mine.taskId);
    c.check('restart-listed-as-canceled', restoredCanceled?.outcome === 'canceled', {
      expected: 'canceled',
      actual: restoredCanceled?.outcome,
    });
    await h.wait(500);
    c.check('restart-no-delivery', h.bot.calls.length === sendsBeforeRestart, {
      expected: sendsBeforeRestart,
      actual: h.bot.calls.length,
    });
    c.check('never-delivered-canceled-task', journalOf(h, 'delivery').every((event) => event.taskId !== mine.taskId), {
      expected: true,
      actual: journalOf(h, 'delivery').every((event) => event.taskId !== mine.taskId),
    });
    c.artifact('e01-counts', {
      listCount: listed?.count ?? null,
      canceledTaskStatus: cancelMine?.status ?? null,
      persisted: cancelMine?.persisted === true,
      restartedStatus: h.loop.taskRecord(mine.taskId)?.status ?? null,
    });
  },
});

// ── E-02 需确认工具（离线 fake tool 契约）────────────────────────
// E0/T7 的确认门：待确认调用不得执行副作用；明确拒绝后不得执行/自动重试；
// 确认通过后至多执行一次，审计只留工具名/参数摘要/结果码，不含正文或密钥。
// 只使用公开 ToolRegistry / createConfirmationBroker 与 fake tool，不接 phone/qzone。
defineScenario({
  id: 'E-02',
  title: '需确认工具（离线 fake tool）：待确认无副作用，拒绝不重试，确认后至多一次，审计脱敏',
  suite: 'E',
  default: false,
  async probe() {
    try {
      await import('../../packages/companion/src/tools/registry.js');
      await import('../../packages/companion/src/tools/confirmation.js');
      return { covered: true };
    } catch {
      return { covered: false, reason: 'tools-confirmation-module-missing' };
    }
  },
  async run(c) {
    const h = c.harness;
    const {
      ToolRegistry, TOOL_RISK, TOOL_ERROR, TOOL_EXECUTION, digestArgs,
    } = await import('../../packages/companion/src/tools/registry.js');
    const { createConfirmationBroker, CONFIRMATION_STATUS } = await import('../../packages/companion/src/tools/confirmation.js');

    const toolName = 'demo.confirmed';
    const marker = 'SYNTHETIC-E02-TOOL-BODY-MUST-NOT-LEAK';
    const secret = 'SYNTHETIC-E02-SECRET-MUST-NOT-LEAK';
    const args = { note: marker, secret };
    let executeCalls = 0;
    const fakeTool = {
      name: toolName,
      schema: {
        type: 'object',
        properties: { note: { type: 'string' }, secret: { type: 'string' } },
        required: ['note'],
      },
      risk: TOOL_RISK.CONFIRM,
      requiresConfirmation: true,
      timeoutMs: 1000,
      sideEffect: true,
      allowedInScheduled: false,
      async execute(input) {
        executeCalls += 1;
        return { accepted: true, noteChars: input.note.length };
      },
    };

    const registry = new ToolRegistry({ now: h.clock.now });
    const registered = registry.register(fakeTool);
    let confirmSeq = 0;
    const broker = createConfirmationBroker({
      now: h.clock.now,
      idFactory: () => `confirm-e02-${++confirmSeq}`,
    });
    const intent = { tool: toolName, risk: TOOL_RISK.CONFIRM, argsDigest: digestArgs(args) };

    const deniedRequest = broker.request(intent);
    const pendingCall = await registry.execute(toolName, args, { confirmations: broker });
    const pendingAudit = registry.audits().at(-1);
    const pendingVisible = broker.pending().some((entry) => entry.id === deniedRequest.id);
    const executeCallsAfterPending = executeCalls;
    const pendingAfterPending = broker.pending().length;
    const deniedResolve = broker.resolve(deniedRequest.id, false);
    const deniedCall = await registry.execute(toolName, args, {
      confirmations: broker,
      confirmationId: deniedRequest.id,
    });
    const executeCallsAfterDeniedCall = executeCalls;
    const deniedRetry = await registry.execute(toolName, args, {
      confirmations: broker,
      confirmationId: deniedRequest.id,
    });
    const deniedRetryAudit = registry.audits().at(-1);
    const executeCallsAfterDenied = executeCalls;
    const pendingAfterDenied = broker.pending().length;

    const approvedRequest = broker.request(intent);
    const approvedResolve = broker.resolve(approvedRequest.id, true);
    const approvedCall = await registry.execute(toolName, args, {
      confirmations: broker,
      confirmationId: approvedRequest.id,
    });
    const approvedAudit = registry.audits().at(-1);
    const approvedRetry = await registry.execute(toolName, args, {
      confirmations: broker,
      confirmationId: approvedRequest.id,
    });
    const approvedRetryAudit = registry.audits().at(-1);
    const executeCallsAfterApproved = executeCalls;
    const pendingAfterApproved = broker.pending().length;

    const audits = registry.audits();
    const brokerAudit = broker.audit();
    const auditText = JSON.stringify(audits);
    const brokerAuditText = JSON.stringify(brokerAudit);
    const auditArgsScalar = audits.every((entry) => {
      const keys = Object.keys(entry.args).sort();
      return keys.length === 2
        && keys[0] === 'count'
        && keys[1] === 'digest'
        && entry.args.count === 2
        && /^[a-f0-9]{64}$/.test(entry.args.digest);
    });
    const markerLeaked = auditText.includes(marker) || auditText.includes(secret)
      || brokerAuditText.includes(marker) || brokerAuditText.includes(secret);

    c.check('tool-registered', registered.name === toolName
      && registered.risk === TOOL_RISK.CONFIRM
      && registered.requiresConfirmation === true
      && registered.sideEffect === true, {
      expected: 'confirm/requiresConfirmation/sideEffect',
      actual: `${registered.risk}/${registered.requiresConfirmation}/${registered.sideEffect}`,
    });
    c.check('pending-call-blocked', pendingCall.ok === false
      && pendingCall.error?.code === TOOL_ERROR.CONFIRMATION_REQUIRED
      && pendingCall.audit.outcome === 'confirmation-required', {
      expected: TOOL_ERROR.CONFIRMATION_REQUIRED,
      actual: `${pendingCall.ok}/${pendingCall.error?.code}/${pendingCall.audit.outcome}`,
    });
    c.check('pending-call-no-side-effect', executeCallsAfterPending === 0, { expected: 0, actual: executeCallsAfterPending });
    c.check('pending-call-not-started', pendingAudit.execution === TOOL_EXECUTION.NOT_STARTED, {
      expected: TOOL_EXECUTION.NOT_STARTED,
      actual: pendingAudit.execution,
    });
    c.check('pending-visible', pendingVisible && pendingAfterPending === 1, {
      expected: '1 pending',
      actual: `${pendingVisible}/${pendingAfterPending}`,
    });
    c.check('denied-resolved', deniedResolve.ok === true
      && deniedResolve.status === CONFIRMATION_STATUS.DENIED, {
      expected: CONFIRMATION_STATUS.DENIED,
      actual: `${deniedResolve.ok}/${deniedResolve.status}`,
    });
    c.check('denied-call-blocked', deniedCall.ok === false
      && deniedCall.error?.code === TOOL_ERROR.CONFIRMATION_DENIED
      && deniedCall.audit.outcome === 'denied', {
      expected: TOOL_ERROR.CONFIRMATION_DENIED,
      actual: `${deniedCall.ok}/${deniedCall.error?.code}/${deniedCall.audit.outcome}`,
    });
    c.check('denied-call-no-side-effect', executeCallsAfterDeniedCall === 0, { expected: 0, actual: executeCallsAfterDeniedCall });
    c.check('denied-retry-blocked', deniedRetry.ok === false
      && deniedRetry.error?.code === TOOL_ERROR.CONFIRMATION_DENIED
      && deniedRetryAudit.outcome === 'denied', {
      expected: TOOL_ERROR.CONFIRMATION_DENIED,
      actual: `${deniedRetry.ok}/${deniedRetry.error?.code}/${deniedRetryAudit.outcome}`,
    });
    c.check('denied-retry-no-side-effect', executeCallsAfterDenied === 0, {
      expected: 0,
      actual: executeCallsAfterDenied,
    });
    c.check('denied-pending-cleared', pendingAfterDenied === 0, { expected: 0, actual: pendingAfterDenied });
    c.check('approved-resolved', approvedResolve.ok === true
      && approvedResolve.status === CONFIRMATION_STATUS.APPROVED, {
      expected: CONFIRMATION_STATUS.APPROVED,
      actual: `${approvedResolve.ok}/${approvedResolve.status}`,
    });
    c.check('approved-call-ok', approvedCall.ok === true
      && approvedAudit.outcome === 'ok'
      && approvedAudit.code === 'ok'
      && approvedAudit.execution === TOOL_EXECUTION.COMPLETED, {
      expected: 'ok/completed',
      actual: `${approvedCall.ok}/${approvedAudit.outcome}/${approvedAudit.code}/${approvedAudit.execution}`,
    });
    c.check('approved-executes-once', executeCalls === 1 && executeCallsAfterApproved === 1, {
      expected: '1/1',
      actual: `${executeCalls}/${executeCallsAfterApproved}`,
    });
    c.check('approved-audit-completed', approvedAudit.execution === TOOL_EXECUTION.COMPLETED
      && approvedAudit.retryable === false
      && approvedAudit.sideEffect === true
      && approvedAudit.confirmationId === approvedRequest.id, {
      expected: `completed/false/true/${approvedRequest.id}`,
      actual: `${approvedAudit.execution}/${approvedAudit.retryable}/${approvedAudit.sideEffect}/${approvedAudit.confirmationId}`,
    });
    c.check('approved-retry-blocked', approvedRetry.ok === false
      && approvedRetry.error?.code === TOOL_ERROR.CONFIRMATION_CONSUMED
      && approvedRetryAudit.outcome === 'denied', {
      expected: TOOL_ERROR.CONFIRMATION_CONSUMED,
      actual: `${approvedRetry.ok}/${approvedRetry.error?.code}/${approvedRetryAudit.outcome}`,
    });
    c.check('approved-retry-no-second-execution', executeCalls === 1
      && approvedRetryAudit.execution === TOOL_EXECUTION.NOT_STARTED, {
      expected: '1/not-started',
      actual: `${executeCalls}/${approvedRetryAudit.execution}`,
    });
    c.check('approved-pending-cleared', pendingAfterApproved === 0, { expected: 0, actual: pendingAfterApproved });
    c.check('audit-count-five', audits.length === 5, { expected: 5, actual: audits.length });
    c.check('audit-args-scalar', auditArgsScalar, { expected: true, actual: auditArgsScalar });
    c.check('audit-no-body-or-secret', markerLeaked === false, { expected: false, actual: markerLeaked });
    c.check('broker-audit-actions', brokerAudit.map((entry) => entry.action).join(',') === 'request,denied,request,approved,consume', {
      expected: 'request,denied,request,approved,consume',
      actual: brokerAudit.map((entry) => entry.action).join(','),
    });
    const facts = h.facts();
    c.check('no-product-send', facts.sendAttempts === 0, { expected: 0, actual: facts.sendAttempts });
    c.check('no-model-request', facts.modelRequests === 0, { expected: 0, actual: facts.modelRequests });
    c.check('no-harness-memory-write', facts.memoryTurns === 0, { expected: 0, actual: facts.memoryTurns });
    c.diagnostic('offline-fake-tool-only', 'not-phone/qzone/external-tool');
    c.diagnostic('confirmation-contract', 'pending-no-side-effect; denied-no-retry; approved-at-most-once');
    c.artifact('e02-confirmation', {
      tool: toolName,
      risk: registered.risk,
      requiresConfirmation: registered.requiresConfirmation === true,
      sideEffect: registered.sideEffect === true,
      executeCalls,
      pendingCallCode: pendingCall.error?.code ?? null,
      pendingAuditExecution: pendingAudit.execution ?? null,
      deniedCode: deniedCall.error?.code ?? null,
      deniedRetryCode: deniedRetry.error?.code ?? null,
      deniedSideEffects: executeCallsAfterDenied,
      approvedOk: approvedCall.ok === true,
      approvedAuditOutcome: approvedAudit.outcome ?? null,
      approvedAuditExecution: approvedAudit.execution ?? null,
      approvedRetryCode: approvedRetry.error?.code ?? null,
      approvedRetryExecution: approvedRetryAudit.execution ?? null,
      auditEntries: audits.length,
      auditArgsScalar,
      markerLeaked,
      brokerAuditActions: brokerAudit.map((entry) => entry.action).join(','),
      pendingAfterDenied,
      pendingAfterApproved,
    });
  },
});

// ── E-03 工具超时（离线 fake tool 契约）──────────────────────────
// 只证明 registry 的超时报告：无副作用工具 not-completed/可重试；有副作用工具
// possibly-executed/不可重试。取消钩子只用于确认 signal 被触发，不宣称超时后
// 的真实撤销或副作用回滚；不接 phone/qzone/真实外部工具。
defineScenario({
  id: 'E-03',
  title: '工具超时（离线 fake tool）：无副作用 not-completed，有副作用 possibly-executed；只报 registry 结果',
  suite: 'E',
  default: false,
  async probe() {
    try {
      await import('../../packages/companion/src/tools/registry.js');
      return { covered: true };
    } catch {
      return { covered: false, reason: 'tools-registry-module-missing' };
    }
  },
  async run(c) {
    const h = c.harness;
    const {
      ToolRegistry, TOOL_RISK, TOOL_ERROR, TOOL_EXECUTION,
    } = await import('../../packages/companion/src/tools/registry.js');

    const marker = 'SYNTHETIC-E03-TOOL-BODY-MUST-NOT-LEAK';
    const args = { note: marker };
    let readonlyStarted = 0;
    let readonlyAborted = 0;
    let sideStarted = 0;
    let sideAborted = 0;
    const waitForAbort = (ctx) => new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });

    const readonlyTool = {
      name: 'demo.readonly-timeout',
      schema: { type: 'object' },
      risk: TOOL_RISK.READ_ONLY,
      timeoutMs: 20,
      sideEffect: false,
      async execute(_input, ctx) {
        readonlyStarted += 1;
        try {
          await waitForAbort(ctx);
        } catch {
          readonlyAborted += 1;
          throw new Error('aborted');
        }
      },
    };
    const sideTool = {
      name: 'demo.side-effect-timeout',
      schema: { type: 'object' },
      risk: TOOL_RISK.REVERSIBLE,
      timeoutMs: 20,
      sideEffect: true,
      async execute(_input, ctx) {
        sideStarted += 1;
        try {
          await waitForAbort(ctx);
        } catch {
          sideAborted += 1;
          throw new Error('aborted');
        }
      },
    };

    const registry = new ToolRegistry({ now: h.clock.now });
    registry.register(readonlyTool);
    registry.register(sideTool);
    const readonlyResult = await registry.execute(readonlyTool.name, args, {});
    const sideResult = await registry.execute(sideTool.name, args, {});
    const audits = registry.audits();
    const readonlyAudit = audits.find((entry) => entry.tool === readonlyTool.name);
    const sideAudit = audits.find((entry) => entry.tool === sideTool.name);
    const auditText = JSON.stringify(audits);
    const markerLeaked = auditText.includes(marker);
    const auditArgsScalar = audits.every((entry) => {
      const keys = Object.keys(entry.args).sort();
      return keys.length === 2
        && keys[0] === 'count'
        && keys[1] === 'digest'
        && entry.args.count === 1
        && /^[a-f0-9]{64}$/.test(entry.args.digest);
    });

    c.check('readonly-timeout-structured', readonlyResult.ok === false
      && readonlyResult.error?.code === TOOL_ERROR.TIMEOUT
      && readonlyAudit.outcome === 'timeout'
      && readonlyAudit.code === TOOL_ERROR.TIMEOUT, {
      expected: 'timeout/timeout',
      actual: `${readonlyResult.ok}/${readonlyResult.error?.code}/${readonlyAudit.outcome}/${readonlyAudit.code}`,
    });
    c.check('readonly-timeout-not-completed', readonlyAudit.execution === TOOL_EXECUTION.NOT_COMPLETED
      && readonlyAudit.retryable === true
      && readonlyResult.error?.execution === TOOL_EXECUTION.NOT_COMPLETED
      && readonlyResult.error?.retryable === true, {
      expected: 'not-completed/retryable',
      actual: `${readonlyAudit.execution}/${readonlyAudit.retryable}/${readonlyResult.error?.execution}/${readonlyResult.error?.retryable}`,
    });
    c.check('readonly-timeout-abort-observed', readonlyStarted === 1 && readonlyAborted === 1, {
      expected: '1/1',
      actual: `${readonlyStarted}/${readonlyAborted}`,
    });
    c.check('side-timeout-structured', sideResult.ok === false
      && sideResult.error?.code === TOOL_ERROR.TIMEOUT
      && sideAudit.outcome === 'unknown'
      && sideAudit.code === TOOL_ERROR.TIMEOUT, {
      expected: 'unknown/timeout',
      actual: `${sideResult.ok}/${sideResult.error?.code}/${sideAudit.outcome}/${sideAudit.code}`,
    });
    c.check('side-timeout-possibly-executed', sideAudit.execution === TOOL_EXECUTION.POSSIBLY_EXECUTED
      && sideAudit.retryable === false
      && sideResult.error?.execution === TOOL_EXECUTION.POSSIBLY_EXECUTED
      && sideResult.error?.retryable === false, {
      expected: 'possibly-executed/not-retryable',
      actual: `${sideAudit.execution}/${sideAudit.retryable}/${sideResult.error?.execution}/${sideResult.error?.retryable}`,
    });
    c.check('side-timeout-abort-observed', sideStarted === 1 && sideAborted === 1, {
      expected: '1/1',
      actual: `${sideStarted}/${sideAborted}`,
    });
    await h.wait(30);
    c.check('timeout-no-auto-retry', readonlyStarted === 1 && sideStarted === 1 && audits.length === 2, {
      expected: '1/1/2',
      actual: `${readonlyStarted}/${sideStarted}/${audits.length}`,
    });
    c.check('timeout-audit-args-scalar', auditArgsScalar, { expected: true, actual: auditArgsScalar });
    c.check('timeout-audit-no-body', markerLeaked === false, { expected: false, actual: markerLeaked });
    const facts = h.facts();
    c.check('no-product-send', facts.sendAttempts === 0, { expected: 0, actual: facts.sendAttempts });
    c.check('no-model-request', facts.modelRequests === 0, { expected: 0, actual: facts.modelRequests });
    c.check('no-harness-memory-write', facts.memoryTurns === 0, { expected: 0, actual: facts.memoryTurns });
    c.diagnostic('offline-fake-tool-only', 'not-phone/qzone/external-tool');
    c.diagnostic('timeout-registry-report-only', 'no-rollback-or-side-effect-revocation-claim');
    c.artifact('e03-timeout', {
      readonly: {
        code: readonlyResult.error?.code ?? null,
        outcome: readonlyAudit.outcome ?? null,
        execution: readonlyAudit.execution ?? null,
        retryable: readonlyAudit.retryable === true,
        started: readonlyStarted,
        aborted: readonlyAborted,
      },
      sideEffect: {
        code: sideResult.error?.code ?? null,
        outcome: sideAudit.outcome ?? null,
        execution: sideAudit.execution ?? null,
        retryable: sideAudit.retryable === true,
        started: sideStarted,
        aborted: sideAborted,
      },
      auditEntries: audits.length,
      auditArgsScalar,
      markerLeaked,
    });
  },
});

// ── E-04 未知工具拒绝（离线 fake tool 契约）──────────────────────
// 执行计划 §9.3 的 E-01 是“未知工具”，但 runner E-01 已被 T9 提醒查询/取消占用；
// 这里用下一空闲 runner ID E-04，并在此写明映射。只断言拒绝、未执行与审计实际契约。
defineScenario({
  id: 'E-04',
  title: '未知工具拒绝（离线 fake tool）：unknown-tool，未执行，审计仅结果码',
  suite: 'E',
  default: false,
  async probe() {
    try {
      await import('../../packages/companion/src/tools/registry.js');
      return { covered: true };
    } catch {
      return { covered: false, reason: 'tools-registry-module-missing' };
    }
  },
  async run(c) {
    const h = c.harness;
    const {
      ToolRegistry, TOOL_RISK, TOOL_ERROR, TOOL_EXECUTION,
    } = await import('../../packages/companion/src/tools/registry.js');

    const marker = 'SYNTHETIC-E04-UNKNOWN-TOOL-BODY-MUST-NOT-LEAK';
    let executeCalls = 0;
    const presentTool = {
      name: 'demo.present',
      schema: { type: 'object' },
      risk: TOOL_RISK.READ_ONLY,
      timeoutMs: 1000,
      async execute() {
        executeCalls += 1;
        return { ok: true };
      },
    };
    const registry = new ToolRegistry({ now: h.clock.now });
    registry.register(presentTool);
    const result = await registry.execute('demo.missing', { note: marker }, {});
    const audits = registry.audits();
    const audit = audits.at(-1);
    const auditText = JSON.stringify(audits);

    c.check('unknown-tool-rejected', result.ok === false
      && result.error?.code === TOOL_ERROR.UNKNOWN_TOOL, {
      expected: TOOL_ERROR.UNKNOWN_TOOL,
      actual: `${result.ok}/${result.error?.code}`,
    });
    c.check('unknown-tool-outcome', audit.outcome === 'error'
      && audit.code === TOOL_ERROR.UNKNOWN_TOOL, {
      expected: `error/${TOOL_ERROR.UNKNOWN_TOOL}`,
      actual: `${audit.outcome}/${audit.code}`,
    });
    c.check('unknown-tool-not-started', audit.execution === TOOL_EXECUTION.NOT_STARTED, {
      expected: TOOL_EXECUTION.NOT_STARTED,
      actual: audit.execution,
    });
    c.check('unknown-tool-not-retryable', audit.retryable === false, { expected: false, actual: audit.retryable });
    c.check('unknown-tool-no-risk', audit.risk === null && audit.sideEffect === false, {
      expected: 'null/false',
      actual: `${audit.risk}/${audit.sideEffect}`,
    });
    c.check('unknown-tool-no-args', audit.args?.count === 0 && audit.args?.digest === 'unavailable', {
      expected: '0/unavailable',
      actual: `${audit.args?.count}/${audit.args?.digest}`,
    });
    c.check('unknown-tool-no-execution', executeCalls === 0, { expected: 0, actual: executeCalls });
    c.check('unknown-tool-audit-count-one', audits.length === 1, { expected: 1, actual: audits.length });
    c.check('unknown-tool-audit-no-body', auditText.includes(marker) === false, {
      expected: false,
      actual: auditText.includes(marker),
    });
    c.check('registered-tool-untouched', registry.list().length === 1
      && registry.list()[0]?.name === presentTool.name, {
      expected: presentTool.name,
      actual: registry.list().map((tool) => tool.name).join(','),
    });
    const facts = h.facts();
    c.check('no-product-send', facts.sendAttempts === 0, { expected: 0, actual: facts.sendAttempts });
    c.check('no-model-request', facts.modelRequests === 0, { expected: 0, actual: facts.modelRequests });
    c.check('no-harness-memory-write', facts.memoryTurns === 0, { expected: 0, actual: facts.memoryTurns });
    c.diagnostic('offline-fake-tool-only', 'not-phone/qzone/external-tool');
    c.diagnostic('unknown-tool-contract', 'rejected-before-execution; audit-only');
    c.artifact('e04-unknown-tool', {
      code: result.error?.code ?? null,
      outcome: audit.outcome ?? null,
      execution: audit.execution ?? null,
      retryable: audit.retryable === true,
      risk: audit.risk ?? null,
      sideEffect: audit.sideEffect === true,
      argsCount: audit.args?.count ?? null,
      argsDigest: audit.args?.digest ?? null,
      executeCalls,
      auditEntries: audits.length,
      markerLeaked: auditText.includes(marker),
      registeredTools: registry.list().map((tool) => tool.name),
    });
  },
});
