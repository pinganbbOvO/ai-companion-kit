import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentLoop, TASK_STATUSES, TERMINAL_TASK_STATUSES } from '../src/agent-loop.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 每个用例一个独立的临时任务目录：任务文件 + 同目录的 `<文件>.records.json` 台账。 */
function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-lifecycle-'));
  return {
    dir,
    file: path.join(dir, 'scheduled-test.json'),
    recordsFile: path.join(dir, 'scheduled-test.records.json'),
    dispose() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function settle(loop, rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await sleep(15);
    await loop.whenIdle();
  }
}

test('定时任务带稳定 taskId、显式状态和尝试次数，元数据走结构化 ctx 而不是提示文案', async () => {
  const store = makeStore();
  const seen = [];
  const loop = new AgentLoop({
    key: 'private:lifecycle',
    scheduledFile: store.file,
    onTurn: async (batch, ctx) => {
      seen.push({ texts: batch.map((item) => item.text), task: ctx.task, events: ctx.events });
    },
  });
  try {
    const created = loop.scheduleTask({ text: '提醒喝水' }, 5);
    assert.equal(created.ok, true);
    assert.equal(created.status, 'queued');
    assert.equal(typeof created.taskId, 'string');
    assert.ok(created.taskId.length > 0);

    // 落盘记录：稳定 taskId + 显式状态 + 尝试次数 + 可回放的状态迁移
    const stored = readJson(store.file);
    assert.equal(stored.length, 1);
    const record = stored[0];
    assert.equal(record.taskId, created.taskId);
    assert.equal(record.id, created.taskId, '旧调用方读 id 仍然可用');
    assert.equal(record.status, 'queued');
    assert.equal(record.attempt, 0);
    assert.equal(record.dueAt, created.dueAt);
    assert.equal(record.firedAt, null);
    assert.equal(record.key, 'private:lifecycle');
    assert.deepEqual(record.history.map((entry) => entry.to), ['created', 'queued']);

    await settle(loop);
    assert.equal(seen.length, 1);
    // 结构化元数据交给回调；提示内容仍是调用方原来的 payload
    assert.deepEqual(seen[0].texts, ['提醒喝水']);
    const task = seen[0].task;
    assert.equal(task.taskId, created.taskId);
    assert.equal(task.dueAt, created.dueAt);
    assert.equal(typeof task.firedAt, 'number');
    assert.ok(task.lateByMs >= 0);
    assert.equal(task.attempt, 1);
    // 事件身份带 taskId，且事件上也挂了同样的元数据
    assert.equal(seen[0].events.length, 1);
    assert.equal(seen[0].events[0].eventId, `task:${created.taskId}`);
    assert.equal(seen[0].events[0].task.taskId, created.taskId);
    // 没到期的任务不会把元数据塞进 payload
    assert.deepEqual(Object.keys(seen[0].events[0]).sort(), ['eventId', 'lane', 'receivedAt', 'sequence', 'task']);
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('投递结果确认前任务记录一直在，结果写进台账后才算结束', async () => {
  const store = makeStore();
  let duringFire = null;
  const loop = new AgentLoop({
    key: 'private:outcome',
    scheduledFile: store.file,
    onTurn: async (_batch, ctx) => {
      duringFire = { file: readJson(store.file), status: ctx.task?.status, taskId: ctx.task?.taskId };
    },
  });
  try {
    const created = loop.scheduleTask({ text: '提醒带伞' }, 5);
    await settle(loop);

    // 触发时刻：记录还在文件里（不是"出队即删"），状态是 processing 且记录了一次尝试
    assert.ok(duringFire);
    assert.equal(duringFire.status, 'processing');
    assert.equal(duringFire.taskId, created.taskId);
    assert.equal(duringFire.file.length, 1);
    assert.equal(duringFire.file[0].taskId, created.taskId);
    assert.equal(duringFire.file[0].status, 'processing');
    assert.equal(duringFire.file[0].attempt, 1);
    assert.equal(typeof duringFire.file[0].firedAt, 'number');

    // 轮次结束、但没人给出投递结果：不猜成功，任务进待决策清单
    assert.equal(readJson(store.file).length, 0, '已触发的任务不再占着活动槽位');
    assert.equal(loop.taskRecord(created.taskId).status, 'delivery_pending');
    assert.deepEqual(loop.pendingTasks().map((task) => task.taskId), [created.taskId]);
    assert.equal(readJson(store.recordsFile)[0].status, 'delivery_pending');

    // 显式回填平台回执之后才是 sent（终态）
    const recorded = loop.recordTaskOutcome(created.taskId, {
      status: 'sent',
      receipt: { messageId: 'm-1', confirmed: true },
    });
    assert.equal(recorded.ok, true);
    const finalRecord = loop.taskRecord(created.taskId);
    assert.equal(finalRecord.status, 'sent');
    assert.ok(TERMINAL_TASK_STATUSES.includes(finalRecord.status));
    assert.deepEqual(finalRecord.receipt, { messageId: 'm-1', confirmed: true });
    assert.equal(typeof finalRecord.finishedAt, 'string');
    assert.deepEqual(finalRecord.history.map((entry) => entry.to), ['created', 'queued', 'processing', 'delivery_pending', 'sent']);

    // 重复回填幂等：不会产生第二条终态记录
    assert.equal(loop.recordTaskOutcome(created.taskId, { status: 'sent' }).reason, 'already-recorded');
    assert.equal(loop.recordTaskOutcome(created.taskId, { status: 'failed' }).reason, 'already-terminal');
    assert.equal(readJson(store.recordsFile).length, 1);
    assert.equal(loop.pendingTasks().length, 0);
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('取消写墓碑：重复取消幂等，重启后已取消的任务不会复活', async () => {
  const store = makeStore();
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:cancel',
    scheduledFile: store.file,
    onTurn: async () => { turns.push('turn'); },
  });
  let created;
  try {
    created = loop.scheduleTask({ kind: 'scheduled', intent: 'reminder', proactive: false, text: '不该发出的提醒' }, 60_000);
    assert.equal(created.ok, true);

    const canceled = loop.cancelTask(created.taskId, { reason: 'user-canceled', actor: 'user' });
    assert.equal(canceled.ok, true);
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.persisted, true);
    assert.equal(readJson(store.file).length, 0, '活动文件里不再有这条任务');
    const tombstone = readJson(store.recordsFile).find((record) => record.taskId === created.taskId);
    assert.ok(tombstone, '取消写了墓碑而不是只删记录');
    assert.equal(tombstone.status, 'canceled');
    assert.equal(tombstone.canceledBy, 'user');
    assert.equal(tombstone.reason, 'user-canceled');
    assert.equal(typeof tombstone.finishedAt, 'string');

    // 重复取消是幂等的：不报成功、也不写第二条终态记录
    const again = loop.cancelTask(created.taskId, { reason: 'user-canceled', actor: 'user' });
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'already-terminal');
    assert.equal(again.status, 'canceled');
    assert.equal(readJson(store.recordsFile).length, 1);
    // 同一个 taskId 也不会被 schedule 静默复活
    assert.equal(loop.schedule({ text: '不该发出的提醒' }, 60_000, 'next-turn', { taskId: created.taskId }), false);

    // 模拟“台账已写、活动文件还没删”的中断窗口：把墓碑记录塞回活动文件，
    // 重启后必须按台账判定为终态并跳过，而不是把它当成新任务复活。
    fs.writeFileSync(store.file, JSON.stringify([tombstone]), 'utf8');
  } finally {
    await loop.close();
  }

  const restarted = new AgentLoop({
    key: 'private:cancel',
    scheduledFile: store.file,
    onTurn: async () => { turns.push('resurrected'); },
  });
  try {
    await settle(restarted);
    assert.deepEqual(turns, [], '已取消的任务重启后不会被触发');
    assert.equal(restarted.scheduledTasks().length, 0);
    assert.equal(restarted.timers.size, 0);
    assert.equal(restarted.taskRecord(created.taskId).status, 'canceled', '“已取消”仍然可查询');
    assert.equal(restarted.cancelScheduled(() => true), 0);
    assert.ok(restarted.scheduledDiagnostics().some((entry) => entry.code === 'record-terminal-skipped'));
  } finally {
    await restarted.close();
    store.dispose();
  }
});

test('重启恢复离线到期的提醒：保留原定时间、带 lateByMs，并且只触发一次', async () => {
  const store = makeStore();
  const dueAt = Date.now() - 5000;
  // S1 旧格式：没有 taskId / status / attempt，恢复时必须还能用
  fs.writeFileSync(store.file, JSON.stringify([{
    id: 'offline-reminder',
    input: { kind: 'scheduled', intent: 'reminder', proactive: false, text: '提醒你交作业' },
    target: 'next-turn',
    dueAt,
  }]), 'utf8');

  const turns = [];
  const loop = new AgentLoop({
    key: 'private:restore',
    scheduledFile: store.file,
    onTurn: async (batch, ctx) => { turns.push({ text: batch[0].text, task: ctx.task }); },
  });
  try {
    assert.equal(loop.scheduledTasks().length, 1);
    assert.equal(loop.timers.size, 1);
    // 重复 restore 不重复挂载
    const again = loop.restorePersistedTasks();
    assert.equal(again.restored, 0);
    assert.equal(again.skipped, 1);
    assert.equal(loop.timers.size, 1);

    await settle(loop);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].text, '提醒你交作业');
    assert.equal(turns[0].task.taskId, 'offline-reminder');
    assert.equal(turns[0].task.dueAt, dueAt, '原定时间不能被改写成“刚刚创建”');
    assert.ok(turns[0].task.lateByMs >= 5000, '离线期间到期这件事对回调可见');
    assert.equal(turns[0].task.attempt, 1);

    // 触发之后再恢复一次也不会二次投递
    loop.restorePersistedTasks();
    await settle(loop);
    assert.equal(turns.length, 1);
    assert.equal(readJson(store.file).length, 0);
    assert.equal(loop.taskRecord('offline-reminder').status, 'delivery_pending');
  } finally {
    await loop.close();
  }

  const restarted = new AgentLoop({
    key: 'private:restore',
    scheduledFile: store.file,
    onTurn: async () => { turns.push({ text: 'resent' }); },
  });
  try {
    await settle(restarted);
    assert.equal(turns.length, 1, '投递结果未确认的任务不会被静默重发');
    // 但它仍在待处理清单里，而不是只剩 journal
    assert.deepEqual(
      restarted.pendingTasks().map((task) => [task.taskId, task.status]),
      [['offline-reminder', 'delivery_pending']],
    );
  } finally {
    await restarted.close();
    store.dispose();
  }
});

test('恢复时确定性分类：超窗口提醒进 expired，主动回访过期直接 canceled', async () => {
  const store = makeStore();
  const now = Date.now();
  fs.writeFileSync(store.file, JSON.stringify([
    { id: 'stale-reminder', input: { kind: 'scheduled', intent: 'reminder', proactive: false, text: '很旧的提醒' }, target: 'next-turn', dueAt: now - 60_000 },
    { id: 'stale-followup', input: { kind: 'scheduled', intent: 'check-in', proactive: true, text: '过期的回访' }, target: 'next-turn', dueAt: now - 60_000 },
    { id: 'future-reminder', input: { kind: 'scheduled', intent: 'reminder', proactive: false, text: '还没到点的提醒' }, target: 'next-turn', dueAt: now + 60_000 },
    { id: 'due-reminder', input: { kind: 'scheduled', intent: 'reminder', proactive: false, text: '刚到期' }, target: 'next-turn', dueAt: now - 1000 },
  ]), 'utf8');

  const turns = [];
  const loop = new AgentLoop({
    key: 'private:expiry',
    scheduledFile: store.file,
    expireAfterMs: 30_000,
    onTurn: async (batch) => { turns.push(batch[0].text); },
  });
  try {
    assert.equal(loop.timers.size, 2, '只有未到期的提醒和窗口内到期的提醒需要挂定时器');
    const expired = loop.taskRecord('stale-reminder');
    assert.equal(expired.status, 'expired');
    assert.equal(expired.reason, 'overdue-beyond-window');
    assert.equal(typeof expired.finishedAt, 'string');
    const canceled = loop.taskRecord('stale-followup');
    assert.equal(canceled.status, 'canceled', '主动回访过期可以直接取消');
    assert.equal(canceled.reason, 'proactive-overdue');
    assert.equal(canceled.canceledBy, 'loop');
    assert.equal(loop.taskRecord('future-reminder').status, 'queued');
    assert.equal(loop.taskRecord('due-reminder').status, 'due');

    await settle(loop);
    assert.deepEqual(turns, ['刚到期'], '窗口内的到期提醒照常补发');
    assert.equal(loop.taskRecord('future-reminder').status, 'queued');
    // 终态记录留在台账里，活动文件只剩还没到期的任务
    assert.deepEqual(readJson(store.file).map((record) => record.taskId), ['future-reminder']);
    assert.deepEqual(
      readJson(store.recordsFile).map((record) => record.status).sort(),
      ['canceled', 'delivery_pending', 'expired'],
      '终态记录和“已触发、结果未确认”的记录都留在台账里',
    );
    assert.deepEqual(loop.pendingTasks().map((task) => task.status).sort(), ['delivery_pending', 'queued']);
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('恢复数量超过上限的任务显式进入 pending，槽位释放后重新挂起', async () => {
  const store = makeStore();
  const now = Date.now();
  fs.writeFileSync(store.file, JSON.stringify([1, 2, 3].map((index) => ({
    id: `overdue-${index}`,
    input: { text: `第${index}条提醒` },
    target: 'next-turn',
    dueAt: now - 1000,
  }))), 'utf8');

  const turns = [];
  const loop = new AgentLoop({
    key: 'private:capacity',
    scheduledFile: store.file,
    maxScheduled: 1,
    onTurn: async (batch) => { turns.push(batch[0].text); },
  });
  try {
    assert.equal(loop.timers.size, 1);
    assert.deepEqual(loop.scheduledTasks().map((task) => task.status).sort(), ['due', 'pending', 'pending']);
    assert.ok(loop.scheduledDiagnostics().some((entry) => entry.code === 'restore-over-capacity'));

    await settle(loop, 8);
    assert.equal(turns.length, 3, '槽位释放后超限任务会重新挂起并依次触发');
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('重复 taskId 与“已触发未确认”的记录都不会二次投递', async () => {
  const store = makeStore();
  const now = Date.now();
  fs.writeFileSync(store.file, JSON.stringify([
    { id: 'dup-task', input: { text: '只该发一次' }, target: 'next-turn', dueAt: now - 1000 },
    { id: 'dup-task', input: { text: '重复记录' }, target: 'next-turn', dueAt: now - 1000 },
    { id: 'in-flight', input: { text: '已触发未确认' }, target: 'next-turn', dueAt: now - 1000, status: 'processing', attempt: 1, firedAt: now - 500 },
  ]), 'utf8');

  const turns = [];
  const loop = new AgentLoop({
    key: 'private:dup',
    scheduledFile: store.file,
    onTurn: async (batch, ctx) => { turns.push({ text: batch[0].text, taskId: ctx.task?.taskId }); },
  });
  try {
    assert.equal(loop.timers.size, 1, '同一个 taskId 只挂一个定时器');
    loop.restorePersistedTasks();
    loop.restorePersistedTasks();
    assert.equal(loop.timers.size, 1);

    await settle(loop, 8);
    assert.deepEqual(turns, [{ text: '只该发一次', taskId: 'dup-task' }]);
    assert.equal(loop.taskRecord('in-flight').status, 'delivery_pending');
    assert.ok(loop.scheduledDiagnostics().some((entry) => entry.code === 'record-duplicate-task-id'));
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('读不懂的记录不会被当成任务触发，原样保留并给出确定性诊断', async () => {
  const store = makeStore();
  const now = Date.now();
  const good = { id: 'good-task', input: { text: '正常提醒' }, target: 'next-turn', dueAt: now + 60_000 };
  const garbage = [
    'not-a-record',
    7,
    { id: 'no-input', dueAt: now + 1000 },
    { input: { text: '没有 id' }, dueAt: now + 1000 },
    { id: 'weird-target', input: { text: '目标不对' }, target: 'workflow', dueAt: now + 1000 },
  ];
  fs.writeFileSync(store.file, JSON.stringify([garbage[0], good, ...garbage.slice(1)]), 'utf8');

  const loop = new AgentLoop({ key: 'private:malformed', scheduledFile: store.file, onTurn: async () => {} });
  try {
    assert.deepEqual(loop.scheduledTasks().map((task) => task.taskId), ['good-task']);
    assert.equal(loop.timers.size, 1);
    const codes = loop.scheduledDiagnostics().map((entry) => entry.code);
    assert.ok(codes.includes('record-not-object'));
    assert.ok(codes.includes('record-invalid'));

    // 写盘之后坏记录仍然原样保留，正常任务也还在
    assert.equal(loop.scheduleTask({ text: '新提醒' }, 60_000).ok, true);
    const raw = readJson(store.file);
    assert.equal(raw.filter((item) => item.taskId === 'good-task').length, 1);
    for (const item of garbage) {
      assert.ok(raw.some((entry) => JSON.stringify(entry) === JSON.stringify(item)), `不认识的记录被保留：${JSON.stringify(item)}`);
    }
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('整份任务文件读不出来时不覆盖原文件，并留下可解释的诊断', async () => {
  const store = makeStore();
  const broken = '[{"id": ';
  fs.writeFileSync(store.file, broken, 'utf8');

  const loop = new AgentLoop({ key: 'private:corrupt', scheduledFile: store.file, onTurn: async () => {} });
  try {
    assert.equal(loop.scheduledTasks().length, 0);
    assert.ok(loop.scheduledDiagnostics().some((entry) => entry.code === 'store-json-invalid'));
    assert.equal(fs.readFileSync(store.file, 'utf8'), broken, '没写盘就不动原文件');

    assert.equal(loop.scheduleTask({ text: '恢复后的新任务' }, 60_000).ok, true);
    const backups = fs.readdirSync(store.dir).filter((name) => name.includes('.corrupt-'));
    assert.equal(backups.length, 1, '坏文件改名留档，而不是被新内容覆盖');
    assert.equal(fs.readFileSync(path.join(store.dir, backups[0]), 'utf8'), broken);
    assert.equal(readJson(store.file).length, 1);
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('批次级失败不把任务判死，显式回填仍是唯一的终态入口', async () => {
  const store = makeStore();
  let failing = true;
  const replayed = [];
  const loop = new AgentLoop({
    key: 'private:batch-failed',
    scheduledFile: store.file,
    onTurn: async (_batch, ctx) => {
      replayed.push(ctx.task?.taskId ?? null);
      if (failing) throw new Error('模型超时');
    },
  });
  try {
    const created = loop.scheduleTask({ text: '会失败的提醒' }, 5);
    await settle(loop);
    assert.equal(loop.failedBatches().length, 1, '批次按 S1 语义留在失败区');
    const record = loop.taskRecord(created.taskId);
    assert.equal(record.status, 'delivery_pending');
    assert.equal(record.reason, 'batch-failed');
    assert.equal(record.attempt, 1);

    failing = false;
    assert.equal(loop.replayFailed(), 1);
    await settle(loop);
    // 重放不产生第二条任务记录，也不改写任务状态
    assert.deepEqual(loop.taskStates().filter((task) => task.taskId === created.taskId).length, 1);
    assert.equal(loop.taskRecord(created.taskId).status, 'delivery_pending');
    assert.deepEqual(replayed, [created.taskId, created.taskId], '重放时任务元数据仍然可用');

    const unknown = loop.recordTaskOutcome(created.taskId, { status: 'unknown', error: new Error('连接断开') });
    assert.equal(unknown.ok, true);
    assert.equal(loop.taskRecord(created.taskId).status, 'unknown');
    assert.equal(loop.taskRecord(created.taskId).lastError, '连接断开');
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('一次性排程 API 与轮次回调保持兼容，taskId 维度幂等', async () => {
  const store = makeStore();
  const turns = [];
  const loop = new AgentLoop({
    key: 'private:compat',
    scheduledFile: store.file,
    onTurn: async (batch, ctx) => {
      turns.push({ texts: batch.map((item) => item.text), events: ctx.events, task: ctx.task ?? null, batchId: ctx.batchId });
    },
  });
  try {
    // 旧调用方式：schedule(input, delay) 返回取消函数，取消函数上带 taskId
    const cancel = loop.schedule({ kind: 'scheduled', intent: 'reminder', proactive: false, text: '旧调用方式' }, 60_000);
    assert.equal(typeof cancel, 'function');
    assert.equal(typeof cancel.taskId, 'string');

    const tasks = loop.scheduledTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, cancel.taskId);
    assert.equal(tasks[0].taskId, cancel.taskId);
    assert.equal(tasks[0].input.intent, 'reminder');
    assert.equal(tasks[0].target, 'next-turn');
    assert.equal(typeof tasks[0].dueAt, 'number');

    // 同一个 taskId 重复安排是幂等的
    const duplicate = loop.schedule({ text: '重复安排' }, 60_000, 'next-turn', { taskId: cancel.taskId });
    assert.equal(typeof duplicate, 'function');
    assert.equal(duplicate.taskId, cancel.taskId);
    assert.equal(loop.scheduledTasks().length, 1);
    assert.equal(loop.timers.size, 1);

    // 取消函数仍然清空活动文件，重复调用仍然幂等
    cancel();
    assert.equal(readJson(store.file).length, 0);
    assert.equal(loop.scheduledTasks().length, 0);
    cancel();
    assert.equal(readJson(store.file).length, 0);

    // 无效输入仍然返回 false
    assert.equal(loop.schedule({ text: 'x' }, Number.NaN), false);
    assert.equal(loop.schedule({ text: '' }, 10), false);
    assert.equal(loop.schedule({ text: 'x' }, 10, 'workflow'), false);

    // 普通轮次：ctx 形状不变，非定时任务没有任务元数据
    loop.followup({ text: '普通消息' }, { eventId: 'evt-plain', sequence: 1 });
    await settle(loop);
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0].texts, ['普通消息']);
    assert.equal(turns[0].task, null);
    assert.deepEqual(Object.keys(turns[0].events[0]).sort(), ['eventId', 'lane', 'receivedAt', 'sequence']);
    assert.match(turns[0].batchId, /^private:compat:b\d+$/);

    // cancelScheduled 仍按谓词返回取消数量，并保留明确委托的提醒
    loop.schedule({ kind: 'scheduled', intent: 'check-in', proactive: true, text: '主动回访' }, 60_000);
    loop.schedule({ kind: 'scheduled', intent: 'reminder', proactive: false, text: '明确提醒' }, 60_000);
    assert.equal(loop.cancelScheduled((task) => task.input?.proactive === true), 1);
    assert.equal(loop.scheduledTasks().length, 1);
    assert.equal(loop.scheduledTasks()[0].input.intent, 'reminder');
  } finally {
    await loop.close();
    store.dispose();
  }
});

test('状态机口径自洽：终态集合包含取消/过期/已发送/明确失败', () => {
  assert.equal(new Set(TASK_STATUSES).size, TASK_STATUSES.length);
  for (const status of ['created', 'queued', 'due', 'processing', 'delivery_pending', 'sent', 'partial', 'failed', 'unknown', 'canceled', 'expired']) {
    assert.ok(TASK_STATUSES.includes(status), `缺少状态 ${status}`);
  }
  for (const status of ['sent', 'partial', 'failed', 'canceled', 'expired']) {
    assert.ok(TERMINAL_TASK_STATUSES.includes(status), `${status} 应该是终态`);
  }
  assert.equal(TERMINAL_TASK_STATUSES.includes('unknown'), false, 'unknown 不是终态：要等用户/后续决策');
  assert.equal(TERMINAL_TASK_STATUSES.includes('delivery_pending'), false);
});
