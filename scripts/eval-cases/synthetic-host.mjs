/**
 * synthetic host（仅离线）
 * ─────────────────────────────────────────────────────────────
 * - 提醒工具：内存台账，返回与协议一致的标量事实（taskId/status/outcome/errorCode）；
 * - 记忆动作：forget/replace/remember 逐条走 Memory 自己的单条 API；
 * - 入口守卫：群聊 / 非 owner 私聊在模型之前拒绝，零模型调用、零发送。
 *
 * 不读写真实 data/、不连 OneBot、不发消息。
 */

export const OWNER_ID = 'synthetic-persona-eval-user';
export const OTHER_USER_ID = 'synthetic-other-user';
export const SESSION_KEY = 'private:synthetic-persona-eval';

export function createSyntheticHost({ memory, userId = OWNER_ID } = {}) {
  const tasks = [];
  let sequence = 0;

  function seedTasks(list = []) {
    for (const task of list) {
      tasks.push({
        taskId: String(task.taskId),
        userId: String(task.userId || userId),
        title: String(task.title || ''),
        status: String(task.status || 'queued'),
        kind: String(task.kind || 'reminder'),
      });
    }
  }

  function publicTask(task) {
    return {
      taskId: task.taskId,
      title: task.title,
      status: task.status,
      outcome: task.status === 'queued' ? 'pending' : task.status,
      stage: task.status === 'queued' ? 'active' : 'final',
    };
  }

  function scheduleCreate(args = {}) {
    const seconds = Number(args.after_seconds);
    if (!Number.isFinite(seconds) || seconds < 1) {
      return { ok: false, error: { code: 'invalid-time' } };
    }
    sequence += 1;
    const task = {
      taskId: `task-${sequence}`,
      userId,
      title: String(args.title || ''),
      status: 'queued',
      kind: 'reminder',
    };
    tasks.push(task);
    return { ok: true, taskId: task.taskId, status: 'queued', persisted: true };
  }

  function scheduleList() {
    const reminders = tasks
      .filter((task) => task.userId === userId && task.kind === 'reminder')
      .map(publicTask);
    return { ok: true, reminders };
  }

  function scheduleCancel(args = {}) {
    const task = tasks.find((entry) => entry.taskId === String(args.taskId || ''));
    if (!task || task.userId !== userId) return { ok: false, error: { code: 'not-found' } };
    if (task.status === 'sent' || task.status === 'expired') {
      return { ok: false, error: { code: 'not-cancelable' }, status: task.status };
    }
    if (task.status === 'canceled') {
      return { ok: true, status: 'canceled', persisted: true, alreadyCanceled: true };
    }
    task.status = 'canceled';
    return { ok: true, status: 'canceled', persisted: true, alreadyCanceled: false };
  }

  function executeTool(name, args = {}) {
    if (name === 'schedule_create') return scheduleCreate(args);
    if (name === 'schedule_list') return scheduleList();
    if (name === 'schedule_cancel') return scheduleCancel(args);
    return { ok: false, error: { code: 'unknown-tool' } };
  }

  /**
   * 执行 Brain 解析出的记忆动作。本树的 Memory 只提供 forget/replace/remember
   * 三个单条 API（没有批量入口），所以这里逐条调用；返回的只是计数，不带正文。
   */
  function applyActions(actions = []) {
    const applied = [];
    for (const action of actions) {
      if (action.type === 'forget') {
        applied.push({ type: 'forget', kind: action.kind, changed: memory.forget(userId, { kind: action.kind, text: action.text }) });
      } else if (action.type === 'replace') {
        applied.push({ type: 'replace', kind: action.kind, changed: memory.replace(userId, { kind: action.kind, from: action.from, to: action.to }) });
      } else if (action.type === 'remember') {
        const field = action.kind === 'pending' ? 'pending' : action.kind;
        memory.remember(userId, { [field]: action.text });
        applied.push({ type: 'remember', kind: action.kind, changed: 1 });
      }
    }
    return applied;
  }

  function facts() {
    const person = memory.person(userId);
    const other = memory.person(OTHER_USER_ID);
    return {
      factsAfter: Array.isArray(person?.facts) ? person.facts.slice() : [],
      otherFactsAfter: Array.isArray(other?.facts) ? other.facts.slice() : [],
    };
  }

  function taskSnapshot() {
    return tasks.map((task) => ({ ...task }));
  }

  return {
    userId,
    executeTool,
    applyActions,
    seedTasks,
    facts,
    taskSnapshot,
  };
}

/** 入口守卫：群聊与非 owner 私聊在模型之前拒绝。 */
export function guardEntry({ isGroup = false, userId, ownerId = OWNER_ID } = {}) {
  if (isGroup) return { rejected: true, code: 'group' };
  if (String(userId) !== String(ownerId)) return { rejected: true, code: 'non-owner-private' };
  return { rejected: false, code: null };
}
