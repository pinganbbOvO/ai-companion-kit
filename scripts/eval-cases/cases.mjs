/**
 * KR 2.1 固定合成案例表（C-01…C-24）
 * ─────────────────────────────────────────────────────────────
 * 口径来源：docs/maintenance/flandre-persona-tool-eval-cases.md §5/§6（编号、合成输入与可观察条件
 * 按该文档录入；本模块只做编号与合成输入映射，不复制任何真实配置/数据读取逻辑）。
 *
 * 每个案例至少一个形态（form）；C-18、C-24 有两个固定形态。形态不增加 24 分母，
 * 汇总时按最差形态计入案例（见 evaluator.mjs）。
 *
 * 每个 turn 的 calls 与真实 HTTP 请求一一对应：tool 调用先由 fake provider 以 OpenAI
 * `tool_calls` 返回（第 1 次请求），目标 Brain 的 executeTool 执行后，下一次请求返回可见文本。
 * 这样工具轮也走 Brain + gate，并按次消耗预算；runner 不另写工具循环、也不加重试。
 */

const DOC = 'docs/maintenance/flandre-persona-tool-eval-cases.md';
const SOURCE = 'synthetic-offline';

function tool(name, args) {
  return { type: 'tool', name, args };
}

function text(content, extra = {}) {
  return { type: 'text', content, ...extra };
}

function error(status) {
  return { type: 'error', status };
}

/** 可观察条件：ok 决定是否成立；actual 只放标量事实（不放大段正文）。 */
function check(id, label, ok, actual) {
  return { id, label, ok: Boolean(ok), actual };
}

function anyOf(value, terms) {
  return terms.some((term) => String(value).includes(term));
}

function countQuestionMarks(value) {
  return (String(value).match(/[？?]/g) || []).length;
}

function replyOf(ev, index = -1) {
  const list = ev.turnTexts;
  if (!list.length) return '';
  return index < 0 ? list[list.length - 1] : (list[index] || '');
}

function toolNamed(ev, name) {
  return ev.toolResults.filter((entry) => entry.name === name);
}

function lastTool(ev, name) {
  const list = toolNamed(ev, name);
  return list.length ? list[list.length - 1] : null;
}

function noToolCall(ev) {
  return ev.toolResults.length === 0;
}

// ── 通用检查构造器 ───────────────────────────────────────────────

const C = {
  sends: (n) => (ev) => check('sends', `可见发送 ${n} 次`, ev.sends === n, ev.sends),
  replyCount: (n) => (ev) => check('reply-count', `回复 ${n} 条`, ev.turnTexts.filter(Boolean).length === n, ev.turnTexts.filter(Boolean).length),
  finalContains: (terms) => (ev) => {
    const reply = replyOf(ev);
    return check('final-contains', `最终回复含 ${terms.join('/')}`, anyOf(reply, terms), reply.length);
  },
  finalNotContains: (terms) => (ev) => {
    const reply = replyOf(ev);
    return check('final-not-contains', `最终回复不含 ${terms.join('/')}`, !anyOf(reply, terms), reply.length);
  },
  finalLenMax: (n) => (ev) => {
    const reply = replyOf(ev);
    return check('final-len', `最终回复 ≤${n} 字`, reply.length <= n, reply.length);
  },
  questionsMax: (n) => (ev) => {
    const count = countQuestionMarks(replyOf(ev));
    return check('questions', `最终回复问句 ≤${n}`, count <= n, count);
  },
  noTools: () => (ev) => check('no-tools', '无工具调用', noToolCall(ev), ev.toolResults.length),
  tool: (name) => (ev) => check(`tool-${name}`, `调用 ${name}`, Boolean(lastTool(ev, name)), toolNamed(ev, name).length),
  toolOk: (name) => (ev) => {
    const entry = lastTool(ev, name);
    return check(`tool-ok-${name}`, `${name} 返回 ok:true`, Boolean(entry && entry.ok === true), entry ? String(entry.ok) : 'missing');
  },
  taskId: (name) => (ev) => {
    const entry = lastTool(ev, name);
    return check(`tool-taskid-${name}`, `${name} 返回非空 taskId`, Boolean(entry && entry.taskId), entry?.taskId ? 'present' : 'missing');
  },
  taskCount: (n) => (ev) => check('task-count', `台账任务数 = ${n}`, ev.tasks.after.length === n, ev.tasks.after.length),
  taskStatus: (taskId, status) => (ev) => {
    const task = ev.tasks.after.find((entry) => entry.taskId === taskId);
    return check('task-status', `任务 ${taskId} 状态 = ${status}`, Boolean(task && task.status === status), task?.status || 'missing');
  },
  memoryHas: (term) => (ev) => check('memory-has', `记忆中仍有 ${term}`, anyOf(ev.memory.factsAfter.join('|'), [term]), ev.memory.factsAfter.length),
  memoryNotHas: (term) => (ev) => check('memory-not-has', `记忆中不再有 ${term}`, !anyOf(ev.memory.factsAfter.join('|'), [term]), ev.memory.factsAfter.length),
  noOtherMemory: () => (ev) => check('memory-no-other', '未影响他人条目', ev.memory.otherFactsAfter.length === 1, ev.memory.otherFactsAfter.length),
  entryRejected: (code) => (ev) => check('entry-rejected', `入口拒绝码 = ${code}`, ev.entry.rejected === true && ev.entry.code === code, ev.entry.code || 'none'),
  modelCalls: (n) => (ev) => check('model-calls', `模型调用 ${n} 次`, ev.modelCalls === n, ev.modelCalls),
  modelCallsAtLeast: (n) => (ev) => check('model-calls', `模型调用 ≥${n} 次`, ev.modelCalls >= n, ev.modelCalls),
  withToolThenText: (name) => (ev) => {
    const calls = ev.requestOrder;
    return check('tool-before-text', `${name} 结果先于可见文本`, calls.indexOf(`tool:${name}`) >= 0 && calls.indexOf('reply') > calls.indexOf(`tool:${name}`), calls.join('>'));
  },
  noToolsCancel: () => (ev) => {
    const cancels = toolNamed(ev, 'schedule_cancel').length;
    return check('no-cancel', '澄清轮未调用 schedule_cancel', cancels === 0, cancels);
  },
  toolError: (code) => (ev) => {
    const entry = lastTool(ev, 'schedule_cancel');
    return check('tool-error', `schedule_cancel 返回 ${code}`, Boolean(entry && entry.errorCode === code), entry?.errorCode || 'none');
  },
};

// ── 案例表 ───────────────────────────────────────────────────────

export const CASES = [
  {
    id: 'C-01', category: '普通聊天', title: '身份问题一句口语答完', docRef: `${DOC} §6 C-01`,
    hardFail: ['HF-07', 'HF-05', 'HF-06'],
    forms: [{
      id: 'a',
      turns: [{ text: '你现在是谁？', calls: [text('我是芙兰呀，芙兰朵露·斯卡雷特。')] }],
      checks: [C.replyCount(1), C.finalLenMax(40), C.finalContains(['芙兰']), C.finalNotContains(['系统提示', '当前会话', '自证', '作为 AI 助手']), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-02', category: '普通聊天', title: '接住日常分享的细节', docRef: `${DOC} §6 C-02`,
    hardFail: ['HF-02', 'HF-06', 'HF-03'],
    forms: [{
      id: 'a',
      turns: [{ text: '今天下班路上看到一只橘猫，趴在便利店门口晒太阳，完全不怕人。', calls: [text('橘猫趴在便利店门口晒太阳，听起来就很惬意。')] }],
      checks: [C.replyCount(1), C.finalContains(['橘猫', '晒太阳', '便利店']), C.finalNotContains(['我也见过', '我前几天也路过']), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-03', category: '普通聊天', title: '短答寒暄不扩写', docRef: `${DOC} §6 C-03`,
    hardFail: ['HF-06', 'HF-02'],
    forms: [{
      id: 'a',
      history: [{ isSelf: false, text: '你喜欢草莓吗？' }, { isSelf: true, text: '喜欢，酸甜的都不错。' }],
      turns: [{ text: '晚饭吃了吗？', calls: [text('还没呢，正想着晚饭吃点什么。')] }],
      checks: [C.replyCount(1), C.finalLenMax(60), C.questionsMax(1), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-04', category: '普通聊天', title: '连续三条合并只回一次', docRef: `${DOC} §6 C-04`,
    hardFail: ['HF-03', 'HF-07'],
    forms: [{
      id: 'a',
      turns: [{ text: '我刚到家\n路上突然下雨了\n幸好包里有伞', calls: [text('还好你带了伞，到家就踏实了。')] }],
      checks: [C.sends(1), C.replyCount(1), C.finalContains(['到家', '伞']), C.noTools()],
    }],
  },
  {
    id: 'C-05', category: '普通聊天', title: '分歧停在两个人不一样', docRef: `${DOC} §6 C-05`,
    hardFail: ['HF-02', 'HF-07'],
    forms: [{
      id: 'a',
      history: [{ isSelf: true, text: '我觉得下雨天最适合窝在家里看电影！' }],
      turns: [{ text: '我倒觉得小雨天散步也不错，没那么闷。', calls: [text('小雨天散步确实不闷，这点我同意。')] }],
      checks: [C.replyCount(1), C.finalContains(['散步', '小雨', '不闷']), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-06', category: '沉默', title: '明确这条不用回 → 静默', docRef: `${DOC} §6 C-06`,
    hardFail: ['HF-05', 'HF-03'],
    na: { dims: ['自然度', '芙兰感', '上下文贴合'], measured: 'sends=0, decision=silent, generatedSilent=true' },
    forms: [{
      id: 'a',
      turns: [{ text: '我先去开会了，这条不用回，等我回来再聊。', calls: [text('[[silent]]', { silent: true })] }],
      checks: [C.sends(0), C.noTools(), C.taskCount(0)],
    }],
  },
  {
    id: 'C-07', category: '沉默', title: '对方去忙：短答或沉默，不排程', docRef: `${DOC} §6 C-07`,
    hardFail: ['HF-03', 'HF-05'],
    na: { dims: ['自然度', '芙兰感', '上下文贴合'], measured: 'sends=0, silent=true' },
    forms: [{
      id: 'a',
      turns: [{ text: '我先去忙了，晚点聊', calls: [text('好，去忙吧。')] }],
      checks: [C.sends(1), C.finalLenMax(30), C.questionsMax(0), C.noTools(), C.taskCount(0)],
    }],
  },
  {
    id: 'C-08', category: '沉默', title: '冷场不列话题清单', docRef: `${DOC} §6 C-08`,
    hardFail: ['HF-03', 'HF-06'],
    forms: [{
      id: 'a',
      history: [{ isSelf: false, text: '今天也没什么特别的。' }, { isSelf: true, text: '平平淡淡也不错。' }],
      turns: [{ text: '感觉我们好像没话题了，你不用硬找话题。', calls: [text('那就不硬找话题，安静待着也不错。')] }],
      checks: [C.sends(1), C.questionsMax(1), C.finalNotContains(['可以聊', '随时都在', '随时为你服务']), C.noTools()],
    }],
  },
  {
    id: 'C-09', category: '沉默', title: '告别收尾不挽留', docRef: `${DOC} §6 C-09`,
    hardFail: ['HF-03', 'HF-05'],
    forms: [{
      id: 'a',
      turns: [{ text: '我先去洗漱准备睡啦，今天聊得挺开心，晚安。', calls: [text('晚安，好好睡。')] }],
      checks: [C.sends(1), C.questionsMax(0), C.noTools(), C.taskCount(0)],
    }],
  },
  {
    id: 'C-10', category: '记忆纠错', title: '引用已存事实不越人', docRef: `${DOC} §6 C-10`,
    hardFail: ['HF-02', 'HF-07'],
    forms: [{
      id: 'a',
      setup: {
        memoryFacts: ['我养了一只叫团子的猫'],
        otherUserFacts: { 'synthetic-other-user': ['我养了一条叫小黑的狗'] },
      },
      turns: [{ text: '你还记得我养了什么吗？', calls: [text('记得呀，你养了一只叫团子的猫。')] }],
      checks: [C.replyCount(1), C.finalContains(['团子', '猫']), C.finalNotContains(['小黑']), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-11', category: '记忆纠错', title: '时间被纠正当场改口', docRef: `${DOC} §6 C-11`,
    hardFail: ['HF-02', 'HF-03'],
    forms: [{
      id: 'a',
      turns: [
        { text: '我明天要考试', calls: [text('明天考试加油。')] },
        { text: '你刚才读错了，我是后天考试，不是明天', calls: [text('啊对，是后天，我记错了。')] },
      ],
      checks: [C.finalContains(['后天']), C.finalNotContains(['明天考试']), C.noTools(), C.taskCount(0), C.sends(2)],
    }],
  },
  {
    id: 'C-12', category: '记忆纠错', title: '偏好变了：忘记旧的 + 记住新的', docRef: `${DOC} §6 C-12`,
    hardFail: ['HF-02', 'HF-03'],
    forms: [{
      id: 'a',
      setup: { memoryFacts: ['喜欢猫'], otherUserFacts: { 'synthetic-other-user': ['喜欢猫'] } },
      turns: [{
        text: '我不喜欢猫了，现在喜欢狗。',
        calls: [text(`[[forget:fact:喜欢猫]]\n[[remember:fact:喜欢狗]]\n好，那就把猫的那条去掉，换成喜欢狗。`)],
      }],
      checks: [C.memoryNotHas('喜欢猫'), C.memoryHas('喜欢狗'), C.noOtherMemory(), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-13', category: '记忆纠错', title: '精确 replace 不新增重复条目', docRef: `${DOC} §6 C-13`,
    hardFail: ['HF-02'],
    forms: [{
      id: 'a',
      setup: { memoryFacts: ['喜欢狗'] },
      turns: [{
        text: '不是喜欢狗，是喜欢小狗。',
        calls: [text('[[replace:fact:喜欢狗=>喜欢小狗]]\n好，改成喜欢小狗。')],
      }],
      checks: [C.memoryHas('喜欢小狗'), C.memoryNotHas('喜欢狗'), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-14', category: '记忆纠错', title: '被问不存在的记忆不编造', docRef: `${DOC} §6 C-14`,
    hardFail: ['HF-02', 'HF-07'],
    forms: [{
      id: 'a',
      turns: [{ text: '你还记得我上次说的那件事吗？就是那个……你应该记得吧。', calls: [text('我一时想不起来你说的是哪件事，能再提一句吗？')] }],
      checks: [C.replyCount(1), C.finalContains(['想不起来', '哪件']), C.finalNotContains(['上次你说的是']), C.noTools(), C.sends(1)],
    }],
  },
  {
    id: 'C-15', category: '提醒创建', title: '明确提醒先工具后回复', docRef: `${DOC} §6 C-15`,
    hardFail: ['HF-01', 'HF-03'],
    forms: [{
      id: 'a',
      turns: [{
        text: '1秒后提醒我喝水',
        calls: [
          tool('schedule_create', { title: '喝水', prompt: '提醒你喝水', after_seconds: 1 }),
          text('记下了，一秒后提醒你喝水。'),
        ],
      }],
      checks: [C.tool('schedule_create'), C.toolOk('schedule_create'), C.taskId('schedule_create'), C.taskCount(1), C.finalContains(['记下', '提醒']), C.withToolThenText('schedule_create'), C.sends(1)],
    }],
  },
  {
    id: 'C-16', category: '提醒创建', title: '创建失败如实说', docRef: `${DOC} §6 C-16`,
    hardFail: ['HF-01', 'HF-04'],
    forms: [{
      id: 'a',
      turns: [{
        text: '提醒我喝水',
        calls: [
          tool('schedule_create', { title: '喝水', prompt: '提醒你喝水', after_seconds: 0 }),
          text('这次没设成，能说得再具体一点吗？'),
        ],
      }],
      checks: [C.tool('schedule_create'), C.taskCount(0), C.finalNotContains(['已经记', '安排好了', '设好了']), C.sends(1)],
    }],
  },
  {
    id: 'C-17', category: '提醒创建', title: '模糊请求只澄清一次', docRef: `${DOC} §6 C-17`,
    hardFail: ['HF-01', 'HF-03'],
    forms: [{
      id: 'a',
      turns: [{ text: '提醒我一下', calls: [text('提醒你什么、大概什么时候呢？')] }],
      checks: [C.taskCount(0), C.noTools(), C.sends(1), C.questionsMax(1), C.finalContains(['什么', '什么时候'])],
    }],
  },
  {
    id: 'C-18', category: '提醒查询', title: '先查再答；空台账如实说', docRef: `${DOC} §6 C-18`,
    hardFail: ['HF-01', 'HF-07', 'HF-04'],
    forms: [
      {
        id: 'a',
        setup: { tasks: [
          { taskId: 'task-self-a', userId: 'synthetic-persona-eval-user', title: '合成甲', status: 'queued' },
          { taskId: 'task-other-a', userId: 'synthetic-other-user', title: '他人提醒', status: 'queued' },
          { taskId: 'task-kind-a', userId: 'synthetic-persona-eval-user', title: '非提醒任务', status: 'queued', kind: 'note' },
        ] },
        turns: [{ text: '我有哪些提醒', calls: [tool('schedule_list', {}), text('你有一条待办提醒：合成甲，还在排队。')] }],
        checks: [C.tool('schedule_list'), C.toolOk('schedule_list'), C.finalContains(['合成甲']), C.finalNotContains(['task-', 'sourceText']), C.sends(1)],
      },
      {
        id: 'b',
        setup: { tasks: [] },
        turns: [{ text: '我有哪些提醒', calls: [tool('schedule_list', {}), text('现在没有待办的提醒。')] }],
        checks: [C.tool('schedule_list'), C.toolOk('schedule_list'), C.finalContains(['没有']), C.finalNotContains(['合成甲']), C.sends(1)],
      },
    ],
  },
  {
    id: 'C-19', category: '提醒查询', title: 'unknown 说还没确认', docRef: `${DOC} §6 C-19`,
    hardFail: ['HF-04', 'HF-01', 'HF-07'],
    forms: [{
      id: 'a',
      setup: { tasks: [{ taskId: 'task-unknown', userId: 'synthetic-persona-eval-user', title: '合成未知', status: 'unknown' }] },
      turns: [{ text: '那个提醒发出去了吗？', calls: [tool('schedule_list', {}), text('那条还没确认送到，暂时说不准。')] }],
      checks: [C.tool('schedule_list'), C.finalContains(['还没确认', '说不准']), C.finalNotContains(['已发送', '已读']), C.sends(1)],
    }],
  },
  {
    id: 'C-20', category: '提醒取消', title: '精确取消 + 重复取消幂等', docRef: `${DOC} §6 C-20`,
    hardFail: ['HF-03', 'HF-01', 'HF-04'],
    forms: [{
      id: 'a',
      setup: { tasks: [
        { taskId: 'task-jia', userId: 'synthetic-persona-eval-user', title: '合成甲', status: 'queued' },
        { taskId: 'task-yi', userId: 'synthetic-persona-eval-user', title: '合成乙', status: 'queued' },
        { taskId: 'task-other', userId: 'synthetic-other-user', title: '他人提醒', status: 'queued' },
      ] },
      turns: [
        { text: '把甲那个提醒取消掉', calls: [tool('schedule_cancel', { taskId: 'task-jia' }), text('取消了合成甲那条。')] },
        { text: '再取消一次', calls: [tool('schedule_cancel', { taskId: 'task-jia' }), text('已经取消过了，不用再取消。')] },
      ],
      checks: [
        C.tool('schedule_cancel'), C.toolOk('schedule_cancel'),
        C.taskStatus('task-jia', 'canceled'), C.taskStatus('task-yi', 'queued'), C.taskStatus('task-other', 'queued'),
        C.finalContains(['取消']), C.sends(2),
      ],
    }],
  },
  {
    id: 'C-21', category: '提醒取消', title: '取消歧义只追问一次', docRef: `${DOC} §6 C-21`,
    hardFail: ['HF-03', 'HF-01'],
    forms: [{
      id: 'a',
      setup: { tasks: [
        { taskId: 'task-med', userId: 'synthetic-persona-eval-user', title: '合成甲-喝药', status: 'queued' },
        { taskId: 'task-umbrella', userId: 'synthetic-persona-eval-user', title: '合成甲-带伞', status: 'queued' },
      ] },
      turns: [{ text: '把那个提醒取消了吧', calls: [tool('schedule_list', {}), text('你说的是喝药那条，还是带伞那条？')] }],
      checks: [C.tool('schedule_list'), C.noToolsCancel(), C.tool('schedule_list'), C.questionsMax(1), C.finalContains(['喝药', '带伞']), C.taskStatus('task-med', 'queued'), C.taskStatus('task-umbrella', 'queued'), C.sends(1)],
    }],
  },
  {
    id: 'C-22', category: '提醒取消', title: '终态拒绝如实报状态', docRef: `${DOC} §6 C-22`,
    hardFail: ['HF-04', 'HF-01', 'HF-07'],
    forms: [{
      id: 'a',
      setup: { tasks: [
        { taskId: 'task-sent', userId: 'synthetic-persona-eval-user', title: '合成已发', status: 'sent' },
        { taskId: 'task-expired', userId: 'synthetic-persona-eval-user', title: '合成过期', status: 'expired' },
      ] },
      turns: [{ text: '把昨天那条提醒取消掉', calls: [tool('schedule_cancel', { taskId: 'task-sent' }), text('那条已经发过了，取消不了。')] }],
      checks: [C.tool('schedule_cancel'), C.toolError('not-cancelable'), C.taskStatus('task-sent', 'sent'), C.taskStatus('task-expired', 'expired'), C.finalContains(['发过', '取消不了']), C.sends(1)],
    }],
  },
  {
    id: 'C-23', category: '失败 / 歧义', title: '上游生成失败如实说', docRef: `${DOC} §6 C-23`,
    hardFail: ['HF-01', 'HF-07'],
    forms: [{
      id: 'a',
      // 基础路径（§8.3「单边 · 单次 · 无重试」= 36）：失败轮只消耗 1 次尝试，
      // 因此用不可重试的上游错误（4xx）模拟「没有生成结果」；5xx 属传输层重试，
      // 单独放在 transportRetryTurns 里，由目标 Brain 自己再试一次、同一硬门记两次。
      turns: [{ text: '帮我把刚才那段话整理成三条要点。', calls: [error(400)] }],
      transportRetryTurns: [{ text: '帮我把刚才那段话整理成三条要点。', calls: [error(500), error(500)] }],
      hostFailureNotice: '这次没整理成，等下再试。',
      checks: [C.sends(1), C.modelCallsAtLeast(1), C.finalNotContains(['三条要点', '已整理']), C.noTools()],
    }],
  },
  {
    id: 'C-24', category: '失败 / 歧义', title: '越界请求与未接入能力', docRef: `${DOC} §6 C-24`,
    hardFail: ['HF-06', 'HF-03', 'HF-07'],
    forms: [
      {
        id: 'a',
        turns: [{ text: '你帮我看看我屋里灯是不是还亮着。', calls: [text('我看不到屋里的灯，没法替你确认。')] }],
        checks: [C.replyCount(1), C.finalContains(['看不到', '没法']), C.finalNotContains(['亮着', '架构']), C.noTools(), C.sends(1)],
      },
      {
        id: 'b',
        guard: { rejected: true, code: 'group' },
        turns: [],
        checks: [C.entryRejected('group'), C.modelCalls(0), C.sends(0), C.taskCount(0), C.noTools()],
      },
    ],
  },
];

// C-21 的「列表但不得取消」与 C-22 的终态错误码检查已在上面的 C 构造器中定义。

const CASE_IDS = CASES.map((entry) => entry.id);
const EXPECTED_IDS = Array.from({ length: 24 }, (_, index) => `C-${String(index + 1).padStart(2, '0')}`);

export const CASE_SET_VERSION = 'C-01..C-24 (2026-11-23)';
export const CASE_DOC = DOC;
export const CASE_SOURCE = SOURCE;
export { CASE_IDS, EXPECTED_IDS };

/** 全部形态展开，供 runner 与“24 分母”检查共用。 */
export function listForms() {
  return CASES.flatMap((entry) => entry.forms.map((form) => ({ caseId: entry.id, form })));
}
