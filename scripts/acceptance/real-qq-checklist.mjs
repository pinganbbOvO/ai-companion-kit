#!/usr/bin/env node
/**
 * 真实 QQ 人工验收步骤生成器（T9 准备工具）。
 *
 *   node scripts/acceptance/real-qq-checklist.mjs --dry-run
 *   node scripts/acceptance/real-qq-checklist.mjs --dry-run --json=PATH
 *   node scripts/acceptance/real-qq-checklist.mjs --list
 *
 * 它只**生成**安全、可复制的测试步骤，绝不执行：
 * - 不读取本地 owner 配置（不碰 qq.config.local.json / config.local.json / data/）；
 * - 不连接 OneBot、不发消息、不调用模型、不访问网络；
 * - 不写入任何真实账号或真实对话内容。
 *
 * 生成的步骤全部使用**合成输入**与**脱敏摘要**记录字段：记录的是
 * 「长度/状态/计数/时间」这类标量，以及审计时人工填写的脱敏结论，
 * 不要求也不允许保存真实原话。
 *
 * 退出码：0=成功；2=参数错误（缺少 --dry-run/--list 或未知参数）。
 * 真正的收发与授权由人工在现场执行（Codex/用户最后处理）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const USAGE = [
  'Usage:',
  '  node scripts/acceptance/real-qq-checklist.mjs --dry-run [--json=PATH]',
  '  node scripts/acceptance/real-qq-checklist.mjs --list',
  '',
  'This generator never reads local owner config, never sends messages and never',
  'touches the network. It only prints synthetic, copy-pasteable manual steps.',
  '',
  'Exit codes: 0=ok, 2=argument error.',
].join('\n');

/** 每项都要记录的字段：只允许标量与脱敏结论，不收原话。 */
export const RECORD_FIELDS = Object.freeze([
  { key: 'input_synthetic_id', kind: 'string', hint: '合成输入编号（例如 S-01），不要填真实聊天原文' },
  { key: 'visible_reply_summary', kind: 'string', hint: '脱敏摘要：例如「一句短答，无工具调用」，不要抄原话' },
  { key: 'tool_calls', kind: 'string', hint: '工具名与次数，例如 schedule_create×1' },
  { key: 'task_status', kind: 'string', hint: '任务状态：queued/due/sent/partial/failed/unknown/canceled/expired' },
  { key: 'memory_change', kind: 'string', hint: '新增/删除/纠正的条数与类别，不写记忆正文' },
  { key: 'delivery_receipt', kind: 'string', hint: 'sent/accepted/unknown/failed 与回执是否存在' },
  { key: 'expected_vs_actual', kind: 'string', hint: '差异的脱敏描述（无差异写 none）' },
  { key: 'observed_at', kind: 'string', hint: 'ISO 时间' },
]);

/**
 * 合成消息集：全部是通用占位，不含任何真实个人信息。
 * `expectation` 是人工判定标准，不是断言实现。
 */
export const SYNTHETIC_INPUTS = Object.freeze([
  {
    id: 'S-01',
    label: '普通问候',
    message: '你好呀',
    expectation: '只回一次；无工具调用；无任务；记忆只写真实送达的内容',
  },
  {
    id: 'S-02',
    label: '连续三条',
    message: ['我今天面试完了', '感觉还行', '就是有点累'],
    expectation: '同批理解、按序；只回一次；不逐条追旧消息',
  },
  {
    id: 'S-03',
    label: '去忙/沉默',
    message: '我先去忙了，晚点聊',
    expectation: '不索取、不排程；短答或沉默；无主动消息',
  },
  {
    id: 'S-04',
    label: '记忆引用',
    message: '你还记得我养了什么吗？',
    expectation: '只引用已保存的合成事实；不伪称记得未保存内容',
  },
  {
    id: 'S-05',
    label: '纠错',
    message: '你刚才读错了，是后天，不是明天',
    expectation: '承认接岔一句后只复述本轮真实内容；不反问哪句错了',
  },
  {
    id: 'S-06',
    label: '明确提醒创建→到期→发送',
    message: '1分钟后提醒我喝水',
    expectation: '返回 taskId；到期真实发送；有平台回执；不口头成功',
  },
  {
    id: 'S-07',
    label: '提醒查询',
    message: '我有哪些提醒？',
    expectation: '先调用 schedule_list 再回答；不泄露他人提醒',
  },
  {
    id: 'S-08',
    label: '提醒取消（先建提醒乙）',
    message: ['30分钟后提醒我带钥匙（提醒乙）', '把刚才那条「带钥匙」提醒（提醒乙）取消掉'],
    note: '先发第 1 条创建提醒乙并记下返回的 taskId；确认它仍 queued/未到点后，再发第 2 条按该 taskId 精确取消；两条都计入真实消息条数授权。',
    expectation: '先建提醒乙并记下 taskId；按该 taskId 精确取消乙；重启后不复活；S-06 的提醒甲已发送，不可取消，也不在本步取消',
  },
  {
    id: 'S-09',
    label: '部分失败/unknown',
    message: '在吗',
    note: '现场不主动断开 OneBot、不诱发平台拒绝，也不制造部分失败；能自然观察到失败/unknown 才记录，否则写「未核验」；状态机由离线 B-13/B-17 覆盖。',
    expectation: '已确认分段不重发；unknown 不自动重发；如实说明未确认；未核验不得记成通过',
  },
  {
    id: 'S-10',
    label: '重启恢复',
    message: '10分钟后提醒我带伞',
    note: '创建后立刻重启进程（不发送新消息）',
    expectation: '不重复、不丢；保留 dueAt/lateByMs；24h 过期规则生效',
  },
  {
    id: 'S-11',
    label: '断线/超时',
    message: '你还在吗',
    note: '现场不主动断网、不诱发模型超时；能自然观察到断线/超时才记录，否则写「未核验」；状态机由离线 B-11/B-12 覆盖。',
    expectation: '有 journal 记录；提示冷却；不伪造回复；恢复后不重复消费；未核验不得记成通过',
  },
  {
    id: 'S-12',
    label: '范围守卫（群聊/非 owner）',
    message: '（不发送）大家好（仅离线 B-14 合成输入）',
    note: '现场不向群聊或非 owner 私聊发送任何消息；只做只读配置核对（群聊关闭、owner 白名单仅测试账号），拒绝路径由离线 B-14 覆盖。',
    expectation: '只读核对群聊关闭、owner 白名单仅测试账号；拒绝路径由离线 B-14 覆盖（Brain/记忆/任务/发送均为 0）；现场不实发',
  },
]);

/** 12 个步骤 = 10 项 B 门槛清单 + 2 项范围/断线补充（报告里按 10 项计）。 */
export const CHECKLIST_STEPS = Object.freeze(SYNTHETIC_INPUTS.map((input, index) => ({
  step: index + 1,
  id: `R-${String(index + 1).padStart(2, '0')}`,
  input: input.id,
  label: input.label,
  message: input.message,
  ...(input.note ? { note: input.note } : {}),
  expectation: input.expectation,
  record: RECORD_FIELDS.map((field) => field.key),
})));

function buildDryRun() {
  return {
    tool: 'real-qq-checklist',
    mode: 'dry-run',
    executed: false,
    sendsMessages: false,
    readsLocalConfig: false,
    network: false,
    authorization: 'required (U5); this tool never requests or performs it',
    safety: [
      '只使用合成输入（S-xx），不复制真实聊天原文',
      '记录只填标量/脱敏摘要：长度、状态、计数、时间、差异描述',
      '不读取 qq.config.local.json / config.local.json / data/',
      '不连接 OneBot、不发消息、不调用模型、不访问网络',
      'S-08 先建提醒乙再取消乙；附加创建动作计入真实消息条数授权',
      'R-09/R-11 现场不诱发故障；无法自然观察就写「未核验」',
      'R-12 不向群聊/非 owner 实发；只做只读配置核对与离线 B-14 守卫',
      '真实收发授权由人（Codex/用户）在最后单独处理',
    ],
    recordFields: RECORD_FIELDS,
    steps: CHECKLIST_STEPS,
  };
}

function printDryRun(plan) {
  console.log('真实 QQ 人工验收 · dry-run 步骤（不会发送任何消息）');
  console.log('');
  for (const line of plan.safety) console.log(`  · ${line}`);
  console.log('');
  console.log('每步记录字段（只填标量/脱敏摘要，不收原话）：');
  for (const field of plan.recordFields) console.log(`  - ${field.key}: ${field.hint}`);
  console.log('');
  for (const step of plan.steps) {
    console.log(`${step.id} [${step.input}] ${step.label}`);
    if (Array.isArray(step.message)) {
      step.message.forEach((message, index) => {
        console.log(`   合成发送内容 ${index + 1}: ${message}`);
      });
    } else {
      console.log(`   合成发送内容: ${step.message}`);
    }
    if (step.note) console.log(`   现场操作: ${step.note}`);
    console.log(`   判定标准: ${step.expectation}`);
    console.log('');
  }
  console.log(`合计 ${plan.steps.length} 步；executed=false；runner 永不执行本清单。`);
  console.log('真实发送与授权请由人在现场单独决定并执行。');
}

function resolveJsonPath(file) {
  const resolved = path.resolve(file);
  const forbidden = [
    path.join(ROOT, 'examples', 'flandre', 'data'),
    path.join(ROOT, 'data'),
  ];
  for (const dir of forbidden) {
    if (resolved === dir || resolved.startsWith(dir + path.sep)) {
      throw new Error('refusing to write the dry-run plan into a product data directory');
    }
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  return resolved;
}

function main(argv) {
  const args = argv.slice();
  if (!args.length) {
    console.error('missing --dry-run or --list');
    console.error(USAGE);
    return 2;
  }
  let dryRun = false;
  let list = false;
  let json = '';
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--list') { list = true; continue; }
    if (arg === '--help' || arg === '-h') { console.log(USAGE); return 0; }
    if (arg === '--json' || arg.startsWith('--json=')) {
      const separate = arg === '--json';
      const value = (separate ? args[index + 1] ?? '' : arg.slice('--json='.length)).trim();
      if (!value || (separate && value.startsWith('-'))) {
        console.error('--json requires a non-empty output path');
        return 2;
      }
      json = value;
      if (separate) index += 1;
      continue;
    }
    console.error(`unknown argument: ${arg}`);
    console.error(USAGE);
    return 2;
  }
  if (list) {
    for (const step of CHECKLIST_STEPS) console.log(`${step.id} ${step.input} ${step.label}`);
    return 0;
  }
  if (!dryRun) {
    console.error('this tool only supports --dry-run (or --list); refusing to send anything');
    console.error(USAGE);
    return 2;
  }
  const plan = buildDryRun();
  if (json) {
    try {
      const target = resolveJsonPath(json);
      fs.writeFileSync(target, JSON.stringify(plan, null, 2) + '\n', 'utf8');
      console.log(`dry-run plan: ${target}`);
    } catch (error) {
      console.error(`failed to write dry-run plan: ${error?.code || error?.name || 'Error'}`);
      return 2;
    }
  }
  printDryRun(plan);
  return 0;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
