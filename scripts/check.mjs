/**
 * 项目自检 · node scripts/check.mjs
 * ─────────────────────────────────────────────────────────────
 * 不开服务、不连网，只检查：
 *   1. 所有 JS 文件语法能过
 *   2. 两个包的依赖能 import
 *   3. 关键功能冒烟（唤醒判定 / 记忆读写 / 拟人化切分）
 *   4. 有没有漏进来的个人数据（QQ 号 / 密钥 / 本地路径）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { scanTextDetailed } from './check-patterns.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const companionUrl = pathToFileURL(path.join(ROOT, 'packages', 'companion', 'src', 'lib.js')).href;
let pass = 0, fail = 0, warn = 0;

function ok(msg) { console.log('  ✅ ' + msg); pass++; }
function bad(msg) { console.log('  ❌ ' + msg); fail++; }
function wrn(msg) { console.log('  ⚠️  ' + msg); warn++; }
function head(msg) { console.log('\n▸ ' + msg); }

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'data' || e.name === '.venv' || /\.config\.local\.json$/i.test(e.name) || e.name === 'config.local.json') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const rel = path.relative(ROOT, p).replace(/\\/g, '/');
      if (rel === 'docs/codewiki/temp') continue;
      walk(p, out);
    }
    else out.push(p);
  }
  return out;
}

const files = walk(ROOT);

// ── 脱敏扫描（唯一实现；④ 与 --print-warning-baseline 共用）─────────────
// 豁免面必须极小，否则文档会变成泄漏旁路：
//   - 没有任何文件被整体跳过；README.md 只豁免**低置信告警**（它示例里会出现路径），
//     高置信凭据照样扫、照样阻断。
//   - 规则定义文件 scripts/check-patterns.mjs 与 scripts/check.mjs 不做特殊处理：
//     它们只包含正则源码文字，实测不产生任何命中（若将来产生，应改规则而不是加豁免）。
const WARN_ONLY_EXEMPT = new Map([
  ['README.md', '文档示例里会出现本机路径；仅豁免低置信告警，高置信凭据仍扫描并阻断'],
]);

/** 扫描仓库文本文件，返回过滤后的命中（只含规则名/行号/次数，不含匹配值）。 */
function scanRepoHits() {
  const hits = [];
  for (const f of files) {
    if (!/\.(js|mjs|json|md|yml|yaml|txt)$/.test(f)) continue;
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    for (const hit of scanTextDetailed(fs.readFileSync(f, 'utf8'))) {
      if (hit.severity === 'warn' && WARN_ONLY_EXEMPT.has(rel)) continue;
      hits.push({ ...hit, rel });
    }
  }
  return hits;
}

// ── 生成告警基线（纯 JSON 模式；必须在任何 console.log 之前返回）──────────
// 用法：node scripts/check.mjs --print-warning-baseline
// stdout 只有一个可 JSON.parse 的对象，不含颜色、不含 head()、不写任何文件。
if (process.argv.includes('--print-warning-baseline')) {
  const entries = scanRepoHits()
    .filter((hit) => hit.severity === 'warn')
    .map((hit) => ({ ruleId: hit.id, file: hit.rel, count: hit.count }))
    .sort((a, b) => (a.ruleId + '|' + a.file).localeCompare(b.ruleId + '|' + b.file));
  process.stdout.write(JSON.stringify({
    version: 1,
    note: '逐条告警基线：新告警失败、命中次数变化失败、过期条目失败。用 node scripts/check.mjs --print-warning-baseline 生成，内容须人工审查后再提交',
    generatedAt: new Date().toISOString().slice(0, 10),
    entries,
  }, null, 2) + '\n');
  process.exit(0);
}

// ── ① 语法 ─────────────────────────────────────────────────────
head('语法检查');
const jsFiles = files.filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));
for (const f of jsFiles) {
  try {
    execFileSync('node', ['--check', f], { stdio: 'pipe' });
    ok(path.relative(ROOT, f));
  } catch (e) {
    bad(path.relative(ROOT, f) + ' → ' + String(e.stderr || e.message).split('\n')[0]);
  }
}

// ── ② 能 import ────────────────────────────────────────────────
head('模块导入');
try {
  const lib = await import(companionUrl);
  const need = ['Memory', 'Role', 'Brain', 'Humanizer', 'Waker'];
  for (const n of need) {
    if (typeof lib[n] === 'function') ok('companion 导出 ' + n);
    else bad('companion 缺 ' + n);
  }
} catch (e) {
  bad('companion import 失败：' + (e?.message || e));
}

// ── ③ 功能冒烟 ─────────────────────────────────────────────────
head('功能冒烟');
try {
  const { Memory, Role, Humanizer, Waker, AgentLoop, Brain, parseActions, parseRelativeReminder } = await import(
    companionUrl
  );
  const { acquireInstanceLock, affectionReplyFor, dailyStatusReplyFor, groupWakeConfig, handleBatch, identityReplyFor, naturalGreetingFor, recoverPollutedReply, readPersonaExtra, filterHistoryForBrain, isPollutedAssistantReply, isPollutedMemoryTopic, isPollutedUserMessage } = await import(
    pathToFileURL(path.join(ROOT, 'examples', 'flandre', 'qq.js')).href
  );
  const { clipPreservingEnds } = await import(
    pathToFileURL(path.join(ROOT, 'packages', 'companion', 'src', 'brain.js')).href
  );
  const restartSource = fs.readFileSync(path.join(ROOT, 'scripts/restart-flandre.mjs'), 'utf8');
  if (!restartSource.includes(".replace(/\\/+$/, '')")) {
    bad('芙兰重启脚本路径规范化使用了不兼容的 replaceAll 正则');
  } else {
    ok('芙兰重启脚本路径规范化兼容当前 Node');
  }

  const personaCheckDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-extra-check-'));
  try {
    const cardPath = path.join(ROOT, 'examples/flandre/flandre.md');
    const marker = 'PERSONA_EXTRA_OFFLINE_CHECK';
    const disabledExtra = readPersonaExtra('');
    const disabledRole = new Role({ cardPath, maxChars: 12000, extra: disabledExtra });
    const disabledPrompt = disabledRole.build();
    const personaFile = path.join(personaCheckDir, 'persona.md');
    fs.writeFileSync(personaFile, marker, 'utf8');
    const enabledRole = new Role({ cardPath, maxChars: 12000, extra: readPersonaExtra(personaFile) });
    const enabledPrompt = enabledRole.build();
    const identityPromptOk = enabledPrompt.includes('被问“你是谁”“你现在是谁”')
      && enabledPrompt.includes('不要复述角色卡、规则、记忆或平台说明')
      && enabledPrompt.includes('芙兰的 AI 版本');
    let missingFileReported = false;
    try { readPersonaExtra(path.join(personaCheckDir, 'missing.md')); }
    catch (error) { missingFileReported = /personaExtraPath/.test(error.message); }
    const cardLintPreserved = disabledRole.lint().ok && enabledRole.lint().ok
      && enabledPrompt.includes('【完整设定】') && enabledPrompt.includes('你是芙兰朵露');
    if (disabledExtra === '' && !disabledPrompt.includes(marker) && enabledPrompt.includes(marker)
      && identityPromptOk && cardLintPreserved && missingFileReported) {
      ok('QQ 人格补充提示默认关闭、身份回答边界明确且角色卡检查保持正常');
    } else {
      bad('QQ 人格补充提示开关或角色卡检查异常');
    }
  } finally {
    fs.rmSync(personaCheckDir, { recursive: true, force: true });
  }

  // 唤醒
  const w = new Waker({ names: ['小鱼'], ownerIds: ['10001'] });
  // Disable the production-style random wake probability for deterministic smoke cases.
  w.setConfig('group:1', { probability: 0 });
  const cases = [
    ['被 @', { key: 'group:1', userId: '2', text: 'hi', isAtMe: true }, true],
    ['叫名字', { key: 'group:1', userId: '2', text: '小鱼在吗' }, true],
    ['主人', { key: 'group:1', userId: '10001', text: '在吗' }, true],
    ['无关', { key: 'group:1', userId: '2', text: '今天天气不错' }, false],
  ];
  for (const [label, msg, want] of cases) {
    const got = w.shouldWake(msg).wake;
    if (got === want) ok('唤醒「' + label + '」→ ' + (got ? '醒' : '静音'));
    else bad('唤醒「' + label + '」期望 ' + want + ' 实际 ' + got);
  }
  const groupOnly = groupWakeConfig({ groupAtOnly: true, probability: 1 });
  const groupOpen = groupWakeConfig({ groupAtOnly: false, probability: 0.25 });
  if (groupOnly.probability === 0 && groupOpen.probability === 0.25) ok('群聊仅 @ 模式强制关闭随机唤醒，普通模式保留概率');
  else bad('群聊随机唤醒配置异常：' + JSON.stringify({ groupOnly, groupOpen }));
  if (identityReplyFor('你现在是谁？').includes('芙兰')
    && identityReplyFor('你是谁呀').includes('芙兰')
    && identityReplyFor('你是 AI 吗？').includes('AI')
    && identityReplyFor('今天天气不错') === '') {
    ok('身份短答拦截只覆盖明确身份问题，不接管普通聊天');
  } else {
    bad('身份短答拦截范围异常');
  }
  const identitySent = [];
  await handleBatch({
    bot: { setTyping: async () => {}, send: async (text) => { identitySent.push(text); return { ok: true }; } },
    brain: { reply: async () => { throw new Error('model should not be called for direct identity'); }, remember: () => {} },
    human: { say: async (text) => { identitySent.push(text); return { sent: 1, failed: 0, parts: [text] }; } },
    memory: { recentHistory: () => [], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(), loop: {},
  }, [{ key: 'private:identity-check', userId: 'user', name: '朋友', text: '你现在是谁？', isGroup: false }]);
  if (identitySent.some((text) => String(text).includes('芙兰') && !String(text).includes('工程助手'))) {
    ok('QQ 身份问题在模型不可用时仍发送芙兰短答');
  } else {
    bad('QQ 身份短答未发送或内容异常：' + JSON.stringify(identitySent));
  }

  const pollutedHistory = [
    { isSelf: false, text: '好哦' },
    { isSelf: true, text: '这个会话里按系统提示词，我是工程助手。' },
    { isSelf: true, text: '当然可以呀，今天过得怎么样？' },
    { isSelf: true, text: '型号答不了，只能换场景比换问法。' },
    { isSelf: true, text: '没神。同样的问题问四遍，我只是没改口而已。你要是想验证别的，换个测法。' },
    { isSelf: true, text: '那条“芙兰”从哪来的，我从内部说不清。自证问题本来就不可靠。' },
    { isSelf: true, text: '我也挺意外。那条“芙兰”从哪来的，我从内部说不清：可能是角色设定，也可能是我生成时跑偏，这两种我没法区分。' },
    { isSelf: true, text: '我是 Claude（Anthropic 的模型），这里被配置成工程助手。' },
    { isSelf: true, text: '我没法真的"喜欢"回去，也不假装有情感关系。' },
    { isSelf: true, text: '有工程任务就说，有活就干。' },
    { isSelf: true, text: '我不知道呀，没试过那个呢。' },
    { isSelf: false, text: '那先这样' },
  ];
  const filteredHistory = filterHistoryForBrain(pollutedHistory);
  const historyCalls = [];
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: {
      reply: async (input) => {
        historyCalls.push(input);
        return { text: '收到啦', actions: [] };
      },
      remember: () => {},
    },
    human: { say: async (text) => ({ sent: 1, failed: 0, parts: [text] }) },
    memory: { recentHistory: () => pollutedHistory, logTurn: () => {} },
    waker: { wake: () => {} },
    histories: new Map(),
    loop: {},
  }, [{ key: 'private:history-filter-check', userId: 'user', name: '朋友', text: '好哦', isGroup: false }]);
  const sentHistory = historyCalls[0]?.history || [];
  if (filteredHistory.length === 3
    && sentHistory.length === 3
    && sentHistory.some((entry) => entry.isSelf === true && entry.text === '当然可以呀，今天过得怎么样？')
    && sentHistory.some((entry) => entry.isSelf === true && entry.text === '我不知道呀，没试过那个呢。')
    && !sentHistory.some((entry) => String(entry.text).includes('工程助手'))
    && !sentHistory.some((entry) => String(entry.text).includes('型号答不了'))
    && !sentHistory.some((entry) => String(entry.text).includes('换个测法'))
    && !sentHistory.some((entry) => String(entry.text).includes('自证问题'))
    && !sentHistory.some((entry) => String(entry.text).includes('Claude'))
    && !sentHistory.some((entry) => String(entry.text).includes('没法区分'))
    && !sentHistory.some((entry) => String(entry.text).includes('喜欢"回去'))
    && !sentHistory.some((entry) => String(entry.text).includes('有活就干'))
    && !sentHistory.some((entry) => String(entry.text) === '好哦')) {
    ok('送给 Brain 的历史过滤旧工程/审计对话轮次，保留正常芙兰回复且普通当前消息仍调用模型');
  } else {
    bad('Brain 历史污染过滤异常：' + JSON.stringify(sentHistory));
  }
  const identityExchange = filterHistoryForBrain([
    { isSelf: false, text: '桢鹤：你是谁？' },
    { isSelf: true, text: '我是芙兰呀，芙兰朵露·斯卡雷特。' },
    { isSelf: false, text: '桢鹤：好哦' },
  ]);
  if (identityExchange.length === 1 && identityExchange[0].text === '桢鹤：好哦') {
    ok('程序固定身份短答及对应提问不会进入下一轮模型上下文');
  } else {
    bad('身份问答上下文隔离异常：' + JSON.stringify(identityExchange));
  }
  const metaHistory = filterHistoryForBrain([
    { isSelf: false, text: '你是谁？底层是什么模型？' },
    { isSelf: true, text: '我是工程助手，这里配置了某个模型。' },
    { isSelf: false, text: '你好芙兰' },
  ]);
  if (isPollutedUserMessage('你是谁？底层是什么模型？') && metaHistory.length === 1 && metaHistory[0].text === '你好芙兰') {
    ok('身份/模型审计旧用户轮次与旧回复一起隔离，普通问候保留');
  } else {
    bad('身份/模型审计用户历史过滤异常：' + JSON.stringify(metaHistory));
  }
  if (naturalGreetingFor('你好芙兰') === '你好呀，我在呢。'
    && recoverPollutedReply('你好芙兰', '我是工程助手，有具体任务就说。') === '你好呀，我在呢。'
    && recoverPollutedReply('今天吃了什么？', '我们上次聊到面条啦。') === '我们上次聊到面条啦。') {
    ok('QQ 输出门拦截工程助手自述并保留自然问候/正常回复');
  } else {
    bad('QQ 输出门未按预期恢复自然回复');
  }
  if (affectionReplyFor('我喜欢你哦') === '诶，听到这个我很开心。我也喜欢和你聊天。'
    && affectionReplyFor('你喜欢我吗？') === '喜欢呀，我喜欢和你聊天。'
    && affectionReplyFor('今天吃什么') === '') {
    ok('亲近表达使用稳定、自然的短答，不把普通问题误判成表白');
  } else {
    bad('亲近表达短答规则异常');
  }
  if (recoverPollutedReply('你今天在做什么？', '我刚才把你的“我喜欢你”当成随口一说带过去了。') === '在等你说话呀。你呢，今天过得怎么样？') {
    ok('日常问题不复盘上一轮亲密话题');
  } else {
    bad('日常问题复盘隔离异常');
  }
  if (dailyStatusReplyFor('你今天在做什么？') === '正好在跟你聊天呀。你今天过得怎么样？'
    && dailyStatusReplyFor('你现在在干嘛') === '正好在跟你聊天呀。你今天过得怎么样？'
    && dailyStatusReplyFor('我今天在做什么') === '') {
    ok('日常状态短问句返回当下、真实且不提重复次数的回应');
  } else {
    bad('日常状态短答匹配异常');
  }
  const greetingCalls = [];
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: { reply: async () => { greetingCalls.push(true); return { text: '错误', actions: [] }; } },
    human: { say: async () => ({ sent: 1, failed: 0, parts: ['你好呀，我在呢。'] }) },
    memory: { recentHistory: () => [], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(), loop: {},
  }, [{ key: 'private:greeting-check', userId: 'user', name: '朋友', text: '你好芙兰', isGroup: false }]);
  if (greetingCalls.length === 0) ok('简单问候在入口直接自然回应，不受模型路由影响');
  else bad('简单问候仍调用模型：' + greetingCalls.length);

  // 拟人化
  const h = new Humanizer();
  const parts = h.split('第一条。第二条。第三条。');
  if (Array.isArray(parts) && parts.length > 0) ok('切分 → ' + parts.length + ' 条');
  else bad('切分异常');
  const ms = h.typingMsFor('你好啊');
  // 默认最短 1200ms，抖动 ±20% 后合理下限约为 960ms。
  if (ms >= 900 && ms <= 12000) ok('打字时长 ' + ms + 'ms（合理）');
  else bad('打字时长异常：' + ms);
  const sendCalls = [];
  const partial = await new Humanizer({ minMs: 0, maxMs: 0 }).say(['第一条', '第二条', '第三条'], {
    send: async (part) => {
      sendCalls.push(part);
      return sendCalls.length === 2 ? { ok: false, error: 'offline' } : { ok: true };
    },
    sleep: async () => {},
  });
  if (partial.sent === 1 && partial.failed === 2 && sendCalls.join('|') === '第一条|第二条') {
    ok('拟人化发送遇到 ok:false 时停止后续分段并报告部分失败');
  } else {
    bad('拟人化部分失败处理异常：' + JSON.stringify(partial));
  }
  const affectionCalls = [];
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: { reply: async () => { affectionCalls.push(true); return { text: '错误', actions: [] }; } },
    human: { say: async () => ({ sent: 1, failed: 0, parts: ['诶，听到这个我很开心。我也喜欢和你聊天。'] }) },
    memory: { recentHistory: () => [], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(), loop: {},
  }, [{ key: 'private:affection-check', userId: 'user', name: '朋友', text: '我喜欢你哦', isGroup: false }]);
  if (affectionCalls.length === 0) ok('亲近表达在入口稳定接住，不受模型随机语气影响');
  else bad('亲近表达仍调用模型：' + affectionCalls.length);
  const dailyStatusCalls = [];
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: { reply: async () => { dailyStatusCalls.push(true); return { text: '错误', actions: [] }; } },
    human: { say: async () => ({ sent: 1, failed: 0, parts: ['正好在跟你聊天呀。你今天过得怎么样？'] }) },
    memory: { recentHistory: () => [{ isSelf: false, text: '你今天在做什么？' }, { isSelf: true, text: '我在等你开口，你问过两次了。' }], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(), loop: {},
  }, [{ key: 'private:daily-status-check', userId: 'user', name: '朋友', text: '你今天在做什么？', isGroup: false }]);
  if (dailyStatusCalls.length === 0) ok('重复日常问题直接回答当前状态，不调用模型生成审计式提醒');
  else bad('日常状态问题仍调用模型：' + dailyStatusCalls.length);
  const scheduledActions = [];
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: { reply: async () => ({ text: '面试加油呀。', actions: [{ type: 'schedule', intent: 'check-in', delayMs: 60000, text: '之后问问面试结果' }] }), remember: () => {} },
    human: { say: async () => ({ sent: 1, failed: 0, parts: ['面试加油呀。'] }) },
    memory: { recentHistory: () => [], recentTurns: () => [], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(), loop: { schedule: (input, delay) => scheduledActions.push({ input, delay }) },
  }, [{ key: 'private:followup-schedule-check', userId: 'user', name: '朋友', text: '我今天要去面试，等结果', isGroup: false }]);
  if (scheduledActions.length === 1 && scheduledActions[0].input.proactive === true
    && scheduledActions[0].input.sourceText.includes('今天要去面试')
    && scheduledActions[0].input.intent === 'check-in') {
    ok('QQ 回复可见时仍消费合格的主动回访动作，并保存触发依据');
  } else {
    bad('QQ 主动回访排程集成异常：' + JSON.stringify(scheduledActions));
  }
  const reminderActions = [];
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: { reply: async () => ({ text: '好，我记住了。', actions: [{ type: 'schedule', intent: 'check-in', delayMs: 60000, text: '明天提醒你交作业' }] }), remember: () => {} },
    human: { say: async () => ({ sent: 1, failed: 0, parts: ['好，我记住了。'] }) },
    memory: { recentHistory: () => [], recentTurns: () => [], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(), loop: { schedule: (input, delay) => reminderActions.push({ input, delay }) },
  }, [{ key: 'private:reminder-schedule-check', userId: 'user', name: '朋友', text: '明天提醒我交作业', isGroup: false }]);
  if (reminderActions.length === 1 && reminderActions[0].input.proactive === false
    && reminderActions[0].input.intent === 'reminder') {
    ok('明确委托提醒被标记为 reminder，不受主动回访取消和限额影响');
  } else {
    bad('明确提醒类型标记异常：' + JSON.stringify(reminderActions));
  }
  const racedFollowupActions = [];
  const racedUserMessageSequences = new Map([['private:raced-followup-check', 1]]);
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: {
      reply: async () => {
        racedUserMessageSequences.set('private:raced-followup-check', 2);
        return { text: '面试加油呀。', actions: [{ type: 'schedule', intent: 'check-in', delayMs: 60000, text: '之后问问面试结果' }] };
      },
      remember: () => {},
    },
    human: { say: async () => ({ sent: 1, failed: 0, parts: ['面试加油呀。'] }) },
    memory: { recentHistory: () => [], recentTurns: () => [], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(),
    loop: { schedule: (input, delay) => racedFollowupActions.push({ input, delay }) },
    userMessageSequences: racedUserMessageSequences,
  }, [{
    key: 'private:raced-followup-check', userId: 'user', name: '朋友', text: '我今天要去面试，等结果', isGroup: false,
  }]);
  if (racedFollowupActions.length === 0) ok('模型生成期间到达新消息时丢弃过时主动回访排程');
  else bad('新消息竞态仍覆盖主动回访排程：' + JSON.stringify(racedFollowupActions));
  const queuedRaceActions = [];
  const queuedRaceSequences = new Map([['private:queued-race-check', 2]]);
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: { reply: async () => ({ text: '面试加油呀。', actions: [{ type: 'schedule', intent: 'check-in', delayMs: 60000, text: '之后问问面试结果' }] }), remember: () => {} },
    human: { say: async () => ({ sent: 1, failed: 0, parts: ['面试加油呀。'] }) },
    memory: { recentHistory: () => [], recentTurns: () => [], logTurn: () => {}, touch: () => {} },
    waker: { wake: () => {} }, histories: new Map(),
    loop: { schedule: (input, delay) => queuedRaceActions.push({ input, delay }) },
    userMessageSequences: queuedRaceSequences,
  }, [{
    key: 'private:queued-race-check', userId: 'user', name: '朋友', text: '我今天要去面试，等结果',
    isGroup: false, receiveSequence: 1,
  }]);
  if (queuedRaceActions.length === 0) ok('排队旧消息随后收到新消息时不恢复过时主动回访排程');
  else bad('排队旧消息竞态仍覆盖主动回访排程：' + JSON.stringify(queuedRaceActions));
  let staleFollowupModelCalls = 0;
  let staleFollowupSends = 0;
  await handleBatch({
    bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
    brain: { reply: async () => { staleFollowupModelCalls++; return { text: '面试怎么样？' }; } },
    human: { say: async () => { staleFollowupSends++; return { sent: 1, failed: 0, parts: ['面试怎么样？'] }; } },
    memory: { recentHistory: () => [], recentTurns: () => [], logTurn: () => {} },
    waker: { wake: () => {} }, histories: new Map(), loop: { scheduledTasks: () => [] },
    latestUserMessages: new Map([['private:stale-followup-check', Date.now()]]),
  }, [{
    key: 'private:stale-followup-check', userId: 'user', name: '朋友', isGroup: false,
    kind: 'scheduled', intent: 'check-in', text: '回来问问', topic: '面试',
    sourceText: '我今天要去面试，等结果', createdAt: new Date(Date.now() - 60000).toISOString(),
  }]);
  if (staleFollowupModelCalls === 0 && staleFollowupSends === 0) ok('定时回访轮次开始时发现用户已重新发言便静默丢弃');
  else bad('过时主动回访没有被丢弃：' + JSON.stringify({ staleFollowupModelCalls, staleFollowupSends }));
  const partialLogs = [];
  let wakeAfterPartial = 0;
  const originalWarn = console.warn;
  console.warn = (message) => partialLogs.push(String(message));
  try {
    await handleBatch({
      bot: { setTyping: async () => {}, send: async () => ({ ok: true }) },
      brain: { reply: async () => ({ text: '回复' }), remember: () => {} },
      human: { say: async () => ({ sent: 1, failed: 1, parts: ['回复', '后续'] }) },
      memory: { recentHistory: () => [], logTurn: () => {} },
      waker: { wake: () => { wakeAfterPartial++; } },
      histories: new Map(),
      loop: {},
    }, [{ key: 'private:partial-check', userId: 'user', name: '朋友', text: '你好', isGroup: false }]);
  } finally {
    console.warn = originalWarn;
  }
  if (partialLogs.some((line) => line.includes('已发送 1/2 条') && line.includes('失败 1 条')) && wakeAfterPartial === 0) {
    ok('QQ 日志准确报告部分失败且不误记为完整发送');
  } else {
    bad('QQ 部分失败日志或唤醒状态异常：' + JSON.stringify({ partialLogs, wakeAfterPartial }));
  }

  const originalFetch = globalThis.fetch;
  let capturedBody = '';
  try {
    globalThis.fetch = async (_url, options) => {
      capturedBody = options.body;
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) };
    };
    const budgetBrain = new Brain({
      apiKey: 'test',
      maxInputChars: 4000,
      role: { build: (ctx) => '角色核心：' + 'r'.repeat(400) + ctx.memory + ctx.recent },
      memory: { renderPerson: () => '长期上下文：' + 'm'.repeat(9000), renderRecent: () => '近期上下文：' + 'c'.repeat(9000) },
    });
    const longHistory = Array.from({ length: 8 }, (_, i) => ({ isSelf: i % 2 === 1, text: `history-${i}:` + 'h'.repeat(1000) }));
    const longCurrent = 'CURRENT_INPUT_PREFIX_' + 'c'.repeat(3000) + '_FINAL_REQUEST_KEPT';
    await budgetBrain.reply({
      key: 'budget-check', userId: 'test-user', text: longCurrent,
      history: longHistory, record: false,
    });
    const request = JSON.parse(capturedBody);
    const contents = request.messages.map((message) => message.content);
    const currentKept = capturedBody.length <= 4000 && contents.join('').length <= 4000
      && contents.some((content) => content.includes('CURRENT_INPUT_PREFIX_'))
      && contents.some((content) => content.includes('_FINAL_REQUEST_KEPT'))
      && contents.some((content) => content.includes('中间内容已省略'))
      && contents[0].startsWith('角色核心：')
      && contents[0].includes('长期上下文：');
    await budgetBrain.reply({
      key: 'budget-check', userId: 'test-user', text: 'CURRENT_INPUT_KEPT',
      history: longHistory, record: false,
    });
    const historyRequest = JSON.parse(capturedBody);
    const historyContents = historyRequest.messages.map((message) => message.content);
    const historyKept = capturedBody.length <= 4000 && historyContents.join('').length <= 4000
      && historyContents.some((content) => content.includes('CURRENT_INPUT_KEPT'))
      && historyContents.some((content) => content.includes('history-7:'))
      && !historyContents.some((content) => content.includes('history-0:'));
    if (currentKept && historyKept) {
      ok('Brain 限制序列化请求体字符数，保留角色核心、当前输入首尾和较新历史');
    } else {
      bad('Brain 上下文预算异常：body=' + capturedBody.length + '，messages=' + contents.join('').length);
    }
    const recentRows = [
      { text: '你是谁？底层是什么模型？', reply: '我们聊过别的事情。' },
      { text: '今天吃了面条', reply: '我们上次聊到面条啦。' },
    ];
    const recentBrain = new Brain({
      apiKey: 'test',
      role: { build: (ctx) => ctx.recent },
      memory: {
        renderPerson: () => '',
        renderRecent: (_n, _opts, filterReply, filterTurn) => recentRows
          .filter((row) => (!filterReply || !filterReply(row.reply)) && (!filterTurn || !filterTurn(row)))
          .map((row) => row.reply).join('\n'),
      },
    });
    await recentBrain.reply({
      key: 'private:recent-filter-check', userId: 'test-user', text: '好哦',
      filterRecentReply: isPollutedAssistantReply, record: false,
      filterRecentTurn: (turn) => isPollutedUserMessage(turn.text) || isPollutedAssistantReply(turn.reply),
    });
    const recentSystem = JSON.parse(capturedBody).messages[0]?.content || '';
    if (!recentSystem.includes('我们聊过别的事情') && recentSystem.includes('我们上次聊到面条啦。')) {
      ok('Brain 的跨私聊近期上下文按整轮过滤旧工程话题并保留正常对话');
    } else {
      bad('Brain 的近期对话系统上下文过滤异常：' + recentSystem);
    }
    globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: '自然回复\n[[schedule:60000:check-in:稍后问问面试结果]]' } }] }) });
    const actionBrain = new Brain({
      apiKey: 'test',
      role: { build: () => 'role' },
      memory: { renderPerson: () => '', renderRecent: () => '' },
    });
    const actionResult = await actionBrain.reply({ key: 'action-check', userId: 'test-user', text: '今天要面试', record: false });
    if (actionResult.text === '自然回复' && actionResult.actions.some((action) => action.type === 'schedule')) {
      ok('Brain 将可见回复中的控制动作继续交给 QQ 调度层');
    } else {
      bad('Brain 丢弃可见回复附带的动作：' + JSON.stringify(actionResult));
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  const retryBrain = new Brain({
    apiKey: 'test', timeoutMs: 1000,
    role: { build: () => 'test role' },
    memory: { renderPerson: () => '', renderRecent: () => '' },
  });
  const okResponse = () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '收到' } }] }) });
  let retryCalls = 0;
  try {
    globalThis.fetch = async () => {
      retryCalls += 1;
      return retryCalls === 1
        ? { ok: false, status: 503, text: async () => 'temporary unavailable' }
        : okResponse();
    };
    const recovered = await retryBrain.reply({ key: 'retry-503', userId: 'test-user', text: 'hello', record: false });
    const retryAfterNetwork = await (async () => {
      let networkCalls = 0;
      globalThis.fetch = async () => {
        networkCalls += 1;
        if (networkCalls === 1) throw new TypeError('fetch failed');
        return okResponse();
      };
      const result = await retryBrain.reply({ key: 'retry-network', userId: 'test-user', text: 'hello', record: false });
      return { ...result, networkCalls };
    })();
    let final5xxCalls = 0;
    let final5xxError;
    globalThis.fetch = async () => {
      final5xxCalls += 1;
      return { ok: false, status: 500, text: async () => 'temporary failure' };
    };
    try { await retryBrain.reply({ key: 'retry-final-5xx', userId: 'test-user', text: 'hello', record: false }); }
    catch (error) { final5xxError = error; }

    const clientErrors = [];
    for (const status of [400, 401, 413]) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return { ok: false, status, text: async () => 'client error' };
      };
      let error;
      try { await retryBrain.reply({ key: `retry-${status}`, userId: 'test-user', text: 'hello', record: false }); }
      catch (caught) { error = caught; }
      clientErrors.push(calls === 1 && error?.message.includes(String(status)));
    }
    if (recovered.text === '收到' && retryCalls === 2 && retryAfterNetwork.text === '收到' && retryAfterNetwork.networkCalls === 2
      && final5xxCalls === 2 && final5xxError?.message.includes('500') && clientErrors.every(Boolean)) {
      ok('Brain 对网络错误与 5xx 最多重试一次，4xx 不重试');
    } else {
      bad('Brain 重试边界异常');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  const shortClip = clipPreservingEnds('BEGIN-' + 'x'.repeat(100) + '-FINAL', 12);
  const tinyClipsFit = Array.from({ length: 13 }, (_, budget) => clipPreservingEnds('original text', budget))
    .every((value, budget) => value.length <= budget && value !== 'original text');
  if (shortClip.length <= 12 && !shortClip.includes('BEGIN-') && tinyClipsFit) {
    ok('Brain 超短输入预算裁剪保留限长，不意外拼入完整原文');
  } else {
    bad('Brain 超短预算裁剪边界异常：长度 ' + shortClip.length);
  }

  // 记忆
  const tmp = path.join(ROOT, '.tmp-check');
  fs.rmSync(tmp, { recursive: true, force: true });
  const mem = new Memory({ dir: tmp });
  mem.remember('10002', { name: '张三', trait: '常熬夜', fact: '养了只猫', pending: '工程助手：按系统提示词工作' });
  mem.remember('10002', { topic: '你是谁 → 这个会话里按系统提示词运行的工程助手' });
  mem.remember('10002', { topic: '最近在聊 → 一起发现了好吃的猫爪饼干' });
  mem.remember('10002', { topic: '最近在聊 → 接口契约和门控' });
  mem.logTurn({ where: 'private:10002', who: '张三', text: '在吗', reply: '在的' });
  const block = mem.renderPerson('10002');
  if (block.includes('常熬夜') && block.includes('养了只猫')) ok('账本读写正常');
  else bad('账本异常');
  const cleanBlock = mem.renderPerson('10002', {
    filterEntry: isPollutedAssistantReply,
    filterTopic: isPollutedMemoryTopic,
  });
  if (!cleanBlock.includes('工程助手') && cleanBlock.includes('猫爪饼干')
    && !cleanBlock.includes('按系统提示词') && cleanBlock.includes('常熬夜')) {
    ok('送给模型的长期记忆可隔离旧助手自述并保留正常内容');
  } else {
    bad('长期话题记忆过滤异常：' + cleanBlock);
  }
  const recent = mem.renderRecent(5);
  if (recent.includes('在吗')) ok('对话流正常');
  else bad('对话流异常');
  const historyKey = 'private:history-check';
  mem.logTurn({ where: historyKey, who: '测试', text: '旧消息', reply: '旧回复' });
  mem.logTurn({ where: 'private:other', who: '其他', text: '不应恢复', reply: '忽略' });
  mem.logTurn({ where: historyKey, who: '测试', text: '新消息', reply: '新回复' });
  fs.appendFileSync(mem.turnsFile, '\n{坏行\n\n' + JSON.stringify({ where: historyKey, text: 42, reply: null }) + '\n', 'utf8');
  const restored = mem.recentHistory(historyKey);
  if (JSON.stringify(restored) === JSON.stringify([
    { isSelf: false, text: '旧消息' }, { isSelf: true, text: '旧回复' },
    { isSelf: false, text: '新消息' }, { isSelf: true, text: '新回复' },
  ])) ok('按 where 精确恢复历史并过滤坏行、空行和无效消息');
  else bad('会话历史恢复异常：' + JSON.stringify(restored));
  mem.logTurn({ where: 'private:user-a', userId: 'user-a', who: '甲', text: '甲的消息', reply: '甲的回复' });
  mem.logTurn({ where: 'private:user-b', userId: 'user-b', who: '乙', text: '乙的消息', reply: '乙的回复' });
  const userARecent = mem.recentTurns(10, { userId: 'user-a', wherePrefix: 'private:' });
  if (userARecent.length === 1 && userARecent[0].text === '甲的消息' && !JSON.stringify(userARecent).includes('乙的消息')) {
    ok('跨私聊近期记录按 userId 隔离');
  } else {
    bad('跨私聊近期记录隔离异常：' + JSON.stringify(userARecent));
  }
  mem.remember('count-check', { name: '计数测试', topic: '普通写入不应增加互动' });
  const beforeTouch = mem.person('count-check').interactions;
  mem.touch('count-check', { name: '计数测试' });
  const afterTouch = mem.person('count-check').interactions;
  if (beforeTouch === 0 && afterTouch === 1) ok('记忆写入与互动计数分离');
  else bad('互动计数异常：' + beforeTouch + ' → ' + afterTouch);
  const manyTurns = Array.from({ length: 12 }, (_, i) => ({
    where: 'private:trim-check', who: '测试', text: `u${i}-` + 'x'.repeat(300), reply: `a${i}-` + 'y'.repeat(300),
  }));
  for (const turn of manyTurns) mem.logTurn(turn);
  const clipped = mem.recentHistory('private:trim-check', { maxMessages: 5, maxChars: 1000 });
  if (clipped.length <= 5 && clipped.length >= 4 && clipped.map((m) => m.text).join('').length <= 1000
    && clipped.at(-1).text.startsWith('a11-')) ok('会话恢复限制消息数和总文本预算，保留最新内容');
  else bad('会话历史裁剪异常：' + clipped.length + ' 条 / ' + clipped.map((m) => m.text.length).join(','));
  fs.rmSync(tmp, { recursive: true, force: true });

  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-lock-check-'));
  const lockFile = path.join(lockDir, '.qq-instance.lock');
  const firstLock = acquireInstanceLock(lockDir);
  const firstLockIsComplete = JSON.parse(fs.readFileSync(lockFile, 'utf8')).token === firstLock.token;
  let rejected = false;
  try { acquireInstanceLock(lockDir); } catch { rejected = true; }
  firstLock.release();
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 0, token: 'stale' }), 'utf8');
  const recoveredLock = acquireInstanceLock(lockDir);
  recoveredLock.release();

  const raceDir = path.join(lockDir, 'race');
  fs.mkdirSync(raceDir);
  const childCount = 8;
  const lockModuleUrl = pathToFileURL(path.join(ROOT, 'examples/flandre/qq.js')).href;
  const workerSource = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { setTimeout as delay } from "node:timers/promises";',
    `import { acquireInstanceLock } from ${JSON.stringify(lockModuleUrl)};`,
    'const [dir, id] = process.argv.slice(1);',
    'fs.writeFileSync(path.join(dir, `ready-${id}`), "ready");',
    'while (!fs.existsSync(path.join(dir, "go"))) await delay(2);',
    'try {',
    '  const lock = acquireInstanceLock(dir);',
    '  console.log("winner");',
    '  while (!fs.existsSync(path.join(dir, "stop"))) await delay(2);',
    '  lock.release();',
    '} catch (error) {',
    '  if (/已有实例运行/.test(error.message)) console.log("loser");',
    '  else { console.log("error"); process.exitCode = 2; }',
    '}',
  ].join('\n');
  const children = Array.from({ length: childCount }, (_, i) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerSource, raceDir, String(i)], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.outcome = '';
    child.stdout.on('data', (chunk) => { child.outcome += String(chunk); });
    child.stderr.resume();
    child.done = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    return child;
  });
  const waitUntil = async (predicate, message) => {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(message);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  let racePassed = false;
  try {
    await waitUntil(() => fs.readdirSync(raceDir).filter((name) => name.startsWith('ready-')).length === childCount,
      '锁竞争子进程未全部就绪');
    fs.writeFileSync(path.join(raceDir, 'go'), 'go');
    await waitUntil(() => children.every((child) => child.outcome.includes('winner') || child.outcome.includes('loser') || child.outcome.includes('error')),
      '锁竞争子进程没有全部返回结果');
    const winners = children.filter((child) => child.outcome.includes('winner')).length;
    const losers = children.filter((child) => child.outcome.includes('loser')).length;
    const errored = children.filter((child) => child.outcome.includes('error')).length;
    fs.writeFileSync(path.join(raceDir, 'stop'), 'stop');
    const codes = await Promise.all(children.map((child) => child.done));
    racePassed = winners === 1 && losers === childCount - 1 && errored === 0 && codes.every((code) => code === 0);
  } catch (error) {
    for (const child of children) if (child.exitCode === null) child.kill();
    bad('QQ 入口并发锁测试异常：' + error.message);
  } finally {
    fs.writeFileSync(path.join(raceDir, 'stop'), 'stop');
    await Promise.all(children.map((child) => child.done));
  }
  fs.rmSync(lockDir, { recursive: true, force: true });
  if (rejected && firstLockIsComplete && racePassed) ok('QQ 入口原子单实例锁拒绝并发子进程、释放锁并恢复 stale lock');
  else bad('QQ 入口单实例锁并发或恢复异常');

  const runFailureNoticeCase = async (send) => {
    const modelError = new Error('model request failed after retry');
    const deliveries = [];
    const histories = new Map();
    let humanCalls = 0;
    const historyKey = 'private:failure-check';
    let caught;
    const previousWarn = console.warn;
    console.warn = () => {};
    try {
      await handleBatch({
        bot: { send: async (key, text) => { deliveries.push({ key, text }); return send(); } },
        brain: { reply: async () => { throw modelError; } },
        human: { say: async () => { humanCalls += 1; } },
        memory: { recentHistory: () => [], logTurn: () => {} },
        waker: { wake: () => {} }, histories, loop: {},
      }, [{ key: historyKey, userId: 'user', name: '朋友', text: '请处理这个故障', isGroup: false }]);
    } catch (error) {
      caught = error;
    } finally {
      console.warn = previousWarn;
    }
    return { modelError, caught, deliveries, humanCalls, history: histories.get(historyKey) || [] };
  };
  const noticeSent = await runFailureNoticeCase(async () => ({ ok: true }));
  const noticeRejected = await runFailureNoticeCase(async () => ({ ok: false, error: 'offline' }));
  const noticeThrew = await runFailureNoticeCase(async () => { throw new Error('transport failure'); });
  if ([noticeSent, noticeRejected, noticeThrew].every((result) => result.caught === result.modelError
    && result.deliveries.length === 1 && result.deliveries[0].key === 'private:failure-check'
    && result.deliveries[0].text.includes('等一会儿') && result.humanCalls === 0)
    && noticeSent.history.length === 1 && noticeRejected.history.length === 1 && noticeThrew.history.length === 1) {
    ok('模型重试耗尽后只发一次临时提示；发送失败保留原始错误');
  } else {
    bad('临时故障提示错误处理异常');
  }

  const loopEvents = [];
  const loop = new AgentLoop({
    onTurn: async (batch, { turn, step }) => {
      loopEvents.push([turn, step, ...batch.map((x) => x.id)]);
      if (turn === 1 && step === 0) loop.steer({ id: 'steer' });
    },
  });
  loop.followup({ id: 'first' });
  loop.followup({ id: 'second' });
  await loop.whenIdle();
  await loop.close();
  if (JSON.stringify(loopEvents) === JSON.stringify([[1, 0, 'first'], [1, 1, 'steer'], [2, 0, 'second']])) ok('AgentLoop 在同一 turn 的 step 边界消费 next-step');
  else bad('AgentLoop 轮次边界异常：' + JSON.stringify(loopEvents));

  let canceled = false;
  const cancelLoop = new AgentLoop({
    onTurn: async (_batch, { signal }) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      canceled = signal.aborted;
    },
  });
  cancelLoop.followup({ id: 'cancel-me' });
  cancelLoop.cancel();
  await cancelLoop.whenIdle();
  await cancelLoop.close();
  if (canceled) ok('AgentLoop 可以中断当前轮次');
  else bad('AgentLoop 中断信号未送达');

  let overflow = false;
  const bounded = new AgentLoop({
    maxPending: 1,
    onTurn: async (_batch, { signal }) => new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
    onError: (error, meta) => { if (meta.kind === 'queue-overflow') overflow = /队列已满/.test(error.message); },
  });
  bounded.followup({ id: 'running' });
  await Promise.resolve();
  bounded.followup({ id: 'queued' });
  bounded.followup({ id: 'overflow' });
  bounded.close();
  await bounded.whenIdle();
  if (overflow) ok('AgentLoop 队列满时显式报告，不静默丢消息');
  else bad('AgentLoop 队列溢出未报告');

  const scheduledTurns = [];
  const scheduledLoop = new AgentLoop({
    onTurn: async (batch, { turn, loop: activeLoop }) => {
      scheduledTurns.push([turn, batch[0].id]);
      if (turn === 1) activeLoop.schedule({ id: 'later' }, 5);
    },
  });
  scheduledLoop.followup({ id: 'now' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  await scheduledLoop.whenIdle();
  await scheduledLoop.close();
  if (JSON.stringify(scheduledTurns) === JSON.stringify([[1, 'now'], [2, 'later']])) ok('AgentLoop 定时任务到期后重新进入 next-turn');
  else bad('AgentLoop 定时任务未进入新轮次');

  const scheduleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-check-'));
  const scheduledFile = path.join(scheduleDir, 'scheduled.json');
  const persistentLoop = new AgentLoop({ scheduledFile, onTurn: async () => {} });
  const cancelPersistent = persistentLoop.schedule({ id: 'cancelled' }, 60000);
  const cancelStored = AgentLoop.readScheduledFile(scheduledFile);
  cancelPersistent();
  const afterCancel = JSON.parse(fs.readFileSync(scheduledFile, 'utf8'));
  persistentLoop.schedule({ id: 'survives-close' }, 30);
  await persistentLoop.close();
  const afterClose = JSON.parse(fs.readFileSync(scheduledFile, 'utf8'));
  if (cancelStored.length === 1 && afterCancel.length === 0 && afterClose.length === 1) ok('AgentLoop 持久化 schedule/cancel，close 保留未完成任务');
  else bad('AgentLoop 持久化保存、取消或 close 语义异常');

  const proactiveScheduledFile = path.join(scheduleDir, 'proactive-scheduled.json');
  const proactiveLoop = new AgentLoop({ scheduledFile: proactiveScheduledFile, onTurn: async () => {} });
  proactiveLoop.schedule({ kind: 'scheduled', intent: 'check-in', proactive: true, text: '稍后问候' }, 60000);
  proactiveLoop.schedule({ kind: 'scheduled', intent: 'reminder', proactive: false, text: '用户委托提醒' }, 60000);
  const canceledProactive = proactiveLoop.cancelScheduled((task) => task.input?.proactive === true);
  const keptReminder = proactiveLoop.scheduledTasks();
  await proactiveLoop.close();
  if (canceledProactive === 1 && keptReminder.length === 1 && keptReminder[0].input.intent === 'reminder') {
    ok('新用户发言可按类型取消主动 check-in，同时保留明确委托提醒');
  } else {
    bad('AgentLoop 按条件取消定时任务异常');
  }

  const restoredTurns = [];
  const restoredLoop = new AgentLoop({
    scheduledFile,
    onTurn: async (batch) => restoredTurns.push(batch[0].id),
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await restoredLoop.whenIdle();
  await restoredLoop.close();
  if (JSON.stringify(restoredTurns) === JSON.stringify(['survives-close'])) ok('AgentLoop 重启后恢复未来定时任务');
  else bad('AgentLoop 未恢复持久化定时任务：' + JSON.stringify(restoredTurns));

  fs.writeFileSync(scheduledFile, JSON.stringify([{ id: 'expired', input: { id: 'expired' }, target: 'next-step', dueAt: Date.now() - 1000 }]));
  const expiredTurns = [];
  const expiredLoop = new AgentLoop({
    scheduledFile,
    onTurn: async (batch) => expiredTurns.push(batch[0].id),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await expiredLoop.whenIdle();
  await expiredLoop.close();
  if (JSON.stringify(expiredTurns) === JSON.stringify(['expired'])) ok('AgentLoop 恢复过期任务时立即排入 next-turn');
  else bad('AgentLoop 过期任务恢复异常：' + JSON.stringify(expiredTurns));

  fs.writeFileSync(scheduledFile, JSON.stringify([
    { id: 'valid', input: { text: '恢复任务' }, target: 'next-turn', dueAt: Date.now() + 60000 },
    { id: 'empty', input: { text: '   ' }, target: 'next-turn', dueAt: Date.now() + 60000 },
    { id: 'oversized', input: { text: 'x'.repeat(501) }, target: 'next-turn', dueAt: Date.now() + 60000 },
    { id: 'bad-intent', input: { intent: 'workflow', text: '非法意图' }, target: 'next-turn', dueAt: Date.now() + 60000 },
    { id: 'missing-input', target: 'next-turn', dueAt: Date.now() + 60000 },
    { id: 'bad-target', input: { id: 'bad-target' }, target: 'workflow', dueAt: Date.now() + 60000 },
    { id: 'too-far', input: { id: 'too-far' }, target: 'next-turn', dueAt: Date.now() + 8 * 24 * 60 * 60 * 1000 },
  ]));
  const filteredLoop = new AgentLoop({ scheduledFile, onTurn: async () => {} });
  if (filteredLoop.timers.size === 1) ok('AgentLoop 恢复持久任务时过滤空、超长和非法任务');
  else bad('AgentLoop 持久任务过滤异常：挂载 ' + filteredLoop.timers.size + ' 项');
  await filteredLoop.close();

  for (const target of ['next-turn', 'next-step']) {
    let unblock;
    const blockedTurn = new Promise((resolve) => { unblock = resolve; });
    const retriedTurns = [];
    fs.writeFileSync(scheduledFile, JSON.stringify([{
      id: `retry-${target}`,
      input: { id: `retry-${target}` },
      target,
      dueAt: target === 'next-turn' ? Date.now() - 1 : Date.now() + 10,
    }]));
    const retryLoop = new AgentLoop({
      scheduledFile,
      maxPending: 1,
      onTurn: async (batch) => {
        retriedTurns.push(batch[0].id);
        if (batch[0].id === 'blocker') await blockedTurn;
      },
    });
    retryLoop.followup({ id: 'blocker' });
    await Promise.resolve();
    retryLoop.followup({ id: 'queued' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const retainedAfterOverflow = AgentLoop.readScheduledFile(scheduledFile).length === 1;
    unblock();
    await retryLoop.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 1050));
    await retryLoop.whenIdle();
    await retryLoop.close();
    if (retainedAfterOverflow && retriedTurns.includes(`retry-${target}`) && AgentLoop.readScheduledFile(scheduledFile).length === 0) {
      ok(`AgentLoop ${target} 队列满时保留任务并延迟重试`);
    } else {
      bad(`AgentLoop ${target} 队列满后的任务重试异常：` + JSON.stringify(retriedTurns));
    }
  }
  fs.rmSync(scheduleDir, { recursive: true, force: true });

  const actions = parseActions('先去睡啦\n[[remember:pending:还没问完那件事]]\n[[schedule:1200:check-in:回来看看]]');
  if (actions.text === '先去睡啦' && actions.actions.length === 2 && actions.actions[1].delayMs === 1200
    && actions.actions[1].intent === 'check-in') ok('自主动作携带已校验意图并从可见回复分离');
  else bad('自主动作解析异常：' + JSON.stringify(actions));

  const legacyAction = parseActions('[[schedule:1200:回来看看]]');
  const duplicateActions = parseActions('[[schedule:1200:回来看看]]\n[[schedule:1300:reminder:再看一次]]');
  const invalidActions = parseActions([
    '[[schedule:NaN:reminder:稍后提醒]]',
    '[[schedule:604800001:reminder:超过期限]]',
    '[[schedule:1200:unknown:未注册意图]]',
    '[[schedule:1200:reminder:]]',
    `[[schedule:1200:reminder:${'x'.repeat(501)}]]`,
  ].join('\n'));
  if (legacyAction.actions[0]?.intent === 'follow-up' && duplicateActions.actions.filter((a) => a.type === 'schedule').length === 1
    && invalidActions.actions.length === 0 && duplicateActions.text === '' && invalidActions.text === '') {
    ok('schedule 解析兼容旧格式并隐藏重复、无效控制行');
  }
  else bad('schedule 动作边界异常：' + JSON.stringify({ legacyAction, duplicateActions, invalidActions }));
  const relativeReminder = parseRelativeReminder('30秒后提醒我去洗衣服');
  const ordinaryRelativeText = parseRelativeReminder('我30秒后去洗衣服');
  if (relativeReminder?.delayMs === 30000 && relativeReminder.text === '去洗衣服' && ordinaryRelativeText === null) {
    ok('中文相对时间提醒只匹配明确“提醒我”请求');
  } else {
    bad('中文相对时间提醒解析异常：' + JSON.stringify({ relativeReminder, ordinaryRelativeText }));
  }

  const invalidScheduleLoop = new AgentLoop({ onTurn: async () => {} });
  const invalidDelayRejected = invalidScheduleLoop.schedule({ text: 'test' }, NaN) === false
    && invalidScheduleLoop.schedule({ text: 'test' }, 7 * 24 * 60 * 60 * 1000 + 1) === false;
  const invalidTextRejected = invalidScheduleLoop.schedule({ text: '' }, 1) === false
    && invalidScheduleLoop.schedule({ text: 'x'.repeat(501) }, 1) === false;
  await invalidScheduleLoop.close();
  if (invalidDelayRejected && invalidTextRejected) ok('AgentLoop 拒绝 NaN/超长 delay 与空/超长任务文本');
  else bad('AgentLoop schedule 边界未拒绝无效输入');

  const injectedTurns = [];
  const injectLoop = new AgentLoop({
    onTurn: async (batch) => injectedTurns.push(batch.map((x) => x.id)),
  });
  injectLoop.inject({ id: 'injected' });
  await injectLoop.whenIdle();
  const injectStayedIdle = injectedTurns.length === 0;
  injectLoop.followup({ id: 'wake' });
  await injectLoop.whenIdle();
  await injectLoop.close();
  if (injectStayedIdle && JSON.stringify(injectedTurns) === JSON.stringify([['injected', 'wake']])) ok('AgentLoop inject 不唤醒空闲 loop，并在后续 turn 边界消费');
  else bad('AgentLoop inject 边界异常：' + JSON.stringify(injectedTurns));

  let scheduleOverflow = false;
  const scheduleLoop = new AgentLoop({
    maxScheduled: 1,
    onTurn: async () => {},
    onError: (_error, meta) => { if (meta.kind === 'schedule-overflow') scheduleOverflow = true; },
  });
  const cancelTimer = scheduleLoop.schedule({ id: 'kept' }, 60000);
  const rejectedTimer = scheduleLoop.schedule({ id: 'overflow' }, 60000);
  cancelTimer();
  scheduleLoop.close();
  await scheduleLoop.whenIdle();
  if (scheduleOverflow && rejectedTimer === false && scheduleLoop.schedule({ id: 'closed' }, 0) === false) ok('AgentLoop 限制定时任务数量，并在关闭后拒绝新任务');
  else bad('AgentLoop 定时任务上限或关闭语义异常');

} catch (e) {
  bad('冒烟失败：' + (e?.stack || e));
}

// ── ④ 脱敏检查 ─────────────────────────────────────────────────
// 分两级：高置信凭据形状（BLOCKING_PATTERN_IDS）命中即失败；QQ 号与本机路径只告警。
// 告警**不是"看到就打已知基线"**，而是逐条对照 scripts/warning-baseline.json：
//   - 基线里没有的 (规则, 文件) 组合 → 新增告警，失败；
//   - 基线里有但命中次数变了   → 数量变化，失败；
//   - 基线里有但已经不再命中   → 过期条目，失败（修好了就删掉那条，别留着挡不住的位）。
// 报告只给「路径:行号 + 规则名 + 次数」，不打印匹配值——这里可能真的遇到真密钥。
// 重新生成基线（纯 JSON，可直接重定向；不写文件、不含颜色与 head 输出）：
//   node scripts/check.mjs --print-warning-baseline > scripts/warning-baseline.json
head('脱敏检查（不该出现的东西）');
const baselinePath = path.join(ROOT, 'scripts/warning-baseline.json');
let baselineEntries = [];
let baselineError = null;
try {
  const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  baselineEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
  if (!Array.isArray(parsed.entries)) baselineError = 'scripts/warning-baseline.json 缺少 entries 数组';
} catch (error) {
  baselineError = '无法读取 scripts/warning-baseline.json（' + (error?.code || error?.message || error) + '）';
}

const scanHits = scanRepoHits();

const blockingHits = scanHits.filter((hit) => hit.severity === 'block');
for (const hit of blockingHits) {
  bad(hit.rel + ':' + hit.line + ' 命中「' + hit.label + '」(' + hit.id + ' ×' + hit.count + ')');
}
if (blockingHits.length) {
  bad('发现高置信凭据形状命中：必须移除或改为占位符（见 scripts/check-patterns.mjs 的 BLOCKING_PATTERN_IDS）');
} else {
  ok('高置信凭据：0 命中');
}

const baseByKey = new Map(baselineEntries.map((entry) => [entry.ruleId + '|' + entry.file, entry.count]));
const seenKeys = new Set();
let newWarnings = 0;
let changedWarnings = 0;
for (const hit of scanHits.filter((item) => item.severity === 'warn')) {
  const key = hit.id + '|' + hit.rel;
  const where = hit.rel + ':' + hit.line + ' 命中「' + hit.label + '」(' + hit.id + ' ×' + hit.count + ')';
  if (!baseByKey.has(key)) {
    bad('新增告警 ' + where + ' —— 基线里没有这条，先确认来源再决定是否加入基线');
    newWarnings++;
    continue;
  }
  seenKeys.add(key);
  if (baseByKey.get(key) !== hit.count) {
    bad('告警数量变化 ' + where + ' —— 基线记录 ' + baseByKey.get(key) + ' 次，实际 ' + hit.count + ' 次');
    changedWarnings++;
    continue;
  }
  wrn(where + ' ← 已在基线');
}
let staleEntries = 0;
for (const [key, count] of baseByKey) {
  if (seenKeys.has(key)) continue;
  staleEntries++;
  bad('基线过期：' + key.replace('|', ' → ') + '（基线记录 ' + count + ' 次，本次 0 次）—— 修好了就删掉这条，别留着挡不住的位');
}
if (baselineError) bad(baselineError);
ok(
  '告警基线对照：命中 ' + seenKeys.size + '/' + baseByKey.size
  + ' · 新增 ' + newWarnings + ' · 数量变化 ' + changedWarnings + ' · 过期 ' + staleEntries,
);

// ── 汇总 ───────────────────────────────────────────────────────
console.log('\n' + '─'.repeat(50));
console.log('  通过 ' + pass + ' · 失败 ' + fail + ' · 警告 ' + warn);
if (fail) { console.log('  ❌ 有失败项'); process.exit(1); }
console.log('  ✅ 全部通过');
