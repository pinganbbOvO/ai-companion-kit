#!/usr/bin/env node
/**
 * KR 2.1 24 案例离线 CLI（P1-03b）
 * ─────────────────────────────────────────────────────────────
 * 只支持：
 *   --offline            用 deterministic fake provider 跑 C-01…C-24（默认 JSON）
 *   --self-test          跑协议自检 + 一次离线全量
 *   --budget <n>         HTTP 尝试上限；单边 <36 / 双边 <72 直接 fail closed（不会发请求）
 *   --sides <1|2>        执行边数：1 = 单边 26 形态；2 = A/B 各 26 形态，共用一个硬门
 *   --transport-retry    让 C-23 的上游返回 5xx，由 Brain 自己重试一次（同一硬门记两次）
 *   --persona-variant    固定合成人格单变量对照：B 侧角色卡只比 A 侧多一行人格注入（需 --sides 2）
 *   --markdown           输出安全 Markdown 报告
 *   --report <path>      额外写出报告文件（JSON 或 Markdown）
 *
 * 没有 --offline/--self-test 时：不读配置、不联网，打印用法并退出 2。
 * 真实模式未实现；不读取任何 config.local.json / data/。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CASE_IDS, CASE_SET_VERSION, EXPECTED_IDS } from './cases.mjs';
import { runAll, assertBudgetFloor, MIN_BUDGET_PER_SIDE, SIDES } from './runner.mjs';
import { evaluate, STATES, DIMENSIONS } from './evaluator.mjs';
import { buildReport, buildSideReport, assertSanitized, toMarkdown } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE = [
  '用法：node scripts/eval-cases/run.mjs --offline [--budget 36] [--sides 1|2] [--transport-retry] [--persona-variant] [--markdown] [--report <path>]',
  '      node scripts/eval-cases/run.mjs --self-test',
  '只接受离线 fake provider；--budget 单边至少 36、双边至少 72。',
  '--sides 2 按案例奇偶交换 A/B 先后，两侧共用同一个硬门与同一份额度。',
  '--persona-variant 只在 --sides 2 下可用：B 侧角色卡仅多一行固定合成人格注入，报告只给标量。',
  '--transport-retry 只切换 C-23 的上游脚本；重试由目标 Brain 自己发，runner 不重试。',
].join('\n');

function parseArgs(argv) {
  const options = { offline: false, selfTest: false, markdown: false, report: null, budget: MIN_BUDGET_PER_SIDE, sides: 1, transportRetry: false, personaVariant: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--offline') options.offline = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '--markdown') options.markdown = true;
    else if (arg === '--transport-retry') options.transportRetry = true;
    else if (arg === '--persona-variant') options.personaVariant = true;
    else if (arg === '--report') options.report = argv[++index] || null;
    else if (arg === '--budget') options.budget = Number(argv[++index]);
    else if (arg === '--sides') options.sides = Number(argv[++index]);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else return { error: `未知参数：${arg}` };
  }
  return options;
}

function protocolChecks() {
  const checks = [];
  const unique = new Set(CASE_IDS);
  const expected = new Set(EXPECTED_IDS);
  const duplicates = CASE_IDS.filter((id, index) => CASE_IDS.indexOf(id) !== index);
  const missing = EXPECTED_IDS.filter((id) => !unique.has(id));
  const extra = CASE_IDS.filter((id) => !expected.has(id));
  checks.push({ id: 'case-count', ok: CASE_IDS.length === 24, actual: CASE_IDS.length });
  checks.push({ id: 'case-duplicates', ok: duplicates.length === 0, actual: duplicates.length });
  checks.push({ id: 'case-missing', ok: missing.length === 0, actual: missing.length });
  checks.push({ id: 'case-extra', ok: extra.length === 0, actual: extra.length });
  checks.push({ id: 'denominator', ok: true, actual: 24 });
  return checks;
}

async function runOffline({ budget, sides, transportRetry = false, personaVariant = false }) {
  assertBudgetFloor({ sides, budget });
  const startedAt = new Date().toISOString();
  const result = await runAll({ budget, sides, upstreamRetry5xx: transportRetry, personaVariant });
  const sideIds = sides === 2 ? SIDES : ['A'];
  const evaluations = sideIds.map((sideId) => ({
    sideId,
    evaluation: evaluate({
      runs: result.runs.filter((run) => run.sideId === sideId),
      scores: {},
      caseSetVersion: CASE_SET_VERSION,
    }),
  }));
  const attemptsOf = (sideId) => result.runs
    .filter((run) => run.sideId === sideId)
    .reduce((total, run) => total + run.attempts, 0);
  // 按侧消耗必须能被形态 attempts 复算：它就是这些 attempts 的和，不是另记一份。
  const sideReports = sideIds.map((sideId, index) => buildSideReport({
    sideId,
    evaluation: evaluations[index].evaluation,
    attempts: attemptsOf(sideId),
    consumed: attemptsOf(sideId),
    baseline: sideId === 'A',
  }));
  const finishedAt = new Date().toISOString();
  const report = buildReport({
    runs: result.runs,
    evaluation: evaluations[0].evaluation,
    budget: result.budget,
    startedAt,
    finishedAt,
    mode: 'offline',
    attemptsPerCase: 1,
    sides,
    sideReports,
    personaVariant: result.personaVariant,
  });
  assertSanitized(report);
  return { report, invariants: buildInvariants({ result, evaluations, sides, budget, attemptsOf }), evaluations, result };
}

/** 与执行计划逐条对齐：顺序、侧别、形态都必须一致（耗尽后仍按计划补齐未执行）。 */
function matchesPlan(runs, plan) {
  return runs.length === plan.length
    && plan.every(({ sideId, caseId, formId }, index) => runs[index].sideId === sideId
      && runs[index].caseId === caseId
      && runs[index].formId === formId);
}

function buildInvariants({ result, evaluations, sides, budget, attemptsOf }) {
  const invariants = protocolChecks();
  const sideIds = sides === 2 ? SIDES : ['A'];
  const suffixOf = (sideId) => (sides === 2 ? `:${sideId}` : '');
  invariants.push({ id: 'plan-order', ok: matchesPlan(result.runs, result.plan), actual: result.runs.length });
  const totalAttempts = result.runs.reduce((total, form) => total + form.attempts, 0);
  invariants.push({
    id: 'budget-attempts-match',
    ok: totalAttempts === result.transportCalls && totalAttempts === result.budget.consumed && totalAttempts <= budget,
    actual: totalAttempts,
  });
  for (const [index, sideId] of sideIds.entries()) {
    const suffix = suffixOf(sideId);
    const sideRuns = result.runs.filter((run) => run.sideId === sideId);
    const sidePlan = result.plan.filter((unit) => unit.sideId === sideId);
    const executed = sideRuns.filter((run) => run.status === 'ran');
    const everyFormHasChecks = executed.length === sidePlan.length
      && sidePlan.every((unit, at) => executed[at].caseId === unit.caseId
        && executed[at].formId === unit.formId
        && executed[at].checks.length > 0);
    const noFailedChecks = executed.every((form) => (form.checks || []).every((check) => check.ok !== false));
    const evaluation = evaluations[index].evaluation;
    invariants.push({ id: `forms-complete${suffix}`, ok: sideRuns.length === sidePlan.length && matchesPlan(sideRuns, sidePlan), actual: sideRuns.length });
    invariants.push({ id: `observable-checks-present${suffix}`, ok: everyFormHasChecks, actual: executed.length });
    invariants.push({ id: `all-observables${suffix}`, ok: everyFormHasChecks && noFailedChecks, actual: executed.length });
    invariants.push({
      id: `counts-sum-24${suffix}`,
      ok: Object.values(evaluation.counts).reduce((sum, value) => sum + value, 0) === 24,
      actual: evaluation.total,
    });
    invariants.push({
      id: `side-attempts${suffix}`,
      ok: attemptsOf(sideId) === sideRuns.reduce((total, run) => total + run.attempts, 0),
      actual: attemptsOf(sideId),
    });
  }
  if (sides === 2) {
    const summed = sideIds.reduce((total, sideId) => total + attemptsOf(sideId), 0);
    invariants.push({ id: 'side-attempts-sum', ok: summed === totalAttempts, actual: summed });
  }
  if (result.personaVariant?.enabled) {
    // 结构：两张角色卡只差一行；观测：真实 Brain 请求体里确实只差那一行。
    invariants.push({
      id: 'persona-variant-single-diff',
      ok: result.personaVariant.singleVariable === true && result.personaVariant.diffLines === 1,
      actual: result.personaVariant.diffLines,
    });
    invariants.push({
      id: 'persona-variant-observed',
      ok: result.personaVariant.mismatched === 0 && result.personaVariant.pairs > 0,
      actual: result.personaVariant.pairs,
    });
  }
  return invariants;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.error) { console.error(options.error); console.error(USAGE); return 2; }
  if (options.help) { console.log(USAGE); return 0; }
  if (!options.offline && !options.selfTest) {
    console.error('拒绝执行：只支持 --offline 或 --self-test；不会读取真实配置或联网。');
    console.error(USAGE);
    return 2;
  }
  if (![1, 2].includes(options.sides)) { console.error('--sides 只能是 1 或 2'); return 2; }
  if (options.personaVariant && options.sides !== 2) {
    // 单变量对照要两侧各一份 24 分母，单侧没有可比对象：入口处就拒绝，不发任何请求。
    console.error('拒绝执行：--persona-variant 只在 --sides 2 下可用（每侧 24 分母才有对照）。');
    return 2;
  }
  try {
    assertBudgetFloor({ sides: options.sides, budget: options.budget });
  } catch (error) {
    console.error(`拒绝执行：${error.message}`);
    return 2;
  }

  const { report, invariants } = await runOffline({
    budget: options.budget,
    sides: options.sides,
    transportRetry: options.transportRetry,
    personaVariant: options.personaVariant,
  });
  const output = options.markdown ? toMarkdown(report) : JSON.stringify({ invariants, report }, null, 2);
  if (options.report) {
    fs.writeFileSync(path.resolve(options.report), output, 'utf8');
  }
  console.log(output);
  const ok = invariants.every((entry) => entry.ok);
  return ok ? 0 : 1;
}

/**
 * CLI 入口：把 main 的返回码与意外失败都收成一个退出码。
 * 意外失败也必须是非 0 退出，不能看起来像“跑完了”。
 */
async function runCliMain(argv) {
  try {
    return await main(argv);
  } catch (error) {
    console.error(`离线运行失败：${String(error?.code || error?.message || 'unknown')}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  runCliMain(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

export { parseArgs, runOffline, protocolChecks, runCliMain, DIMENSIONS, STATES };
export default main;
