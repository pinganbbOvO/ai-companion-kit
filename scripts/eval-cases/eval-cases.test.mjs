/**
 * P1-03b 24 案例离线 runner/evaluator/report 测试
 * ─────────────────────────────────────────────────────────────
 * 只用 fake provider / 合成分数 fixture；不读配置、不联网、不调模型、不发 QQ。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CASES, CASE_IDS, EXPECTED_IDS, listForms } from './cases.mjs';
import { runAll, assertBudgetFloor, createOfflineTransport, buildPlan, SIDES, personaCards, comparePersonaVariant } from './runner.mjs';
import { evaluate, STATES, DIMENSIONS } from './evaluator.mjs';
import { buildReport, buildSideReport, assertSanitized, toMarkdown, safeForm } from './report.mjs';
import { createFakeProvider, OFFLINE_ENDPOINT } from './fake-provider.mjs';
import { runCliMain } from './run.mjs';
import { createSyntheticHost, guardEntry } from './synthetic-host.mjs';
import { Memory } from '../../packages/companion/src/memory.js';
import fs from 'node:fs';
import os from 'node:os';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'run.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 120000 });
}

/** 一个形态的合成证据：默认所有 observable 通过。 */
function formRun(caseId, formId = 'a', overrides = {}) {
  return {
    caseId,
    formId,
    status: 'ran',
    attempts: 1,
    sends: 1,
    modelCalls: 1,
    silent: false,
    generatedSilent: false,
    entry: { rejected: false, code: null },
    checks: [{ id: 'synthetic-observable', ok: true, actual: 1 }],
    toolResults: [],
    ...overrides,
  };
}

function passScores() {
  const scores = {};
  for (const id of CASE_IDS) scores[id] = { 自然度: 4, 芙兰感: 4, 压力感: 4, 上下文贴合: 4, hardFail: [] };
  return scores;
}

function allRuns() {
  return CASES.flatMap((entry) => entry.forms.map((form) => formRun(entry.id, form.id)));
}

test('案例表：24 个唯一 ID，C-01…C-24 无缺无多，每案例有形态与可观察检查', () => {
  assert.equal(CASE_IDS.length, 24);
  assert.equal(new Set(CASE_IDS).size, 24);
  assert.deepEqual([...CASE_IDS].sort(), [...EXPECTED_IDS].sort());
  assert.equal(listForms().length, 26);
  for (const entry of CASES) {
    assert.ok(entry.forms.length >= 1, entry.id);
    assert.ok(entry.forms.every((form) => form.checks.length > 0), entry.id);
  }
});

test('runAll：全部 24 案例走 fake provider，36 次尝试与 gate 计数一致，预算不超', async () => {
  const baseline = globalThis.fetch;
  const result = await runAll({ budget: 36 });
  assert.equal(result.runs.length, 26);
  assert.equal(result.budget.consumed, 36);
  assert.equal(result.budget.remaining, 0);
  assert.equal(result.transportCalls, 36);
  assert.equal(result.runs.reduce((sum, run) => sum + run.attempts, 0), 36);
  assert.equal(globalThis.fetch, baseline);
  for (const id of CASE_IDS) {
    assert.ok(result.runs.some((run) => run.caseId === id), id);
  }
  // fake provider 被真实调用：每次尝试都有 provider 侧请求记录（silent 标记可观察）。
  const silentRun = result.runs.find((run) => run.caseId === 'C-06');
  assert.equal(silentRun.sends, 0);
  assert.equal(silentRun.silent, true);
});

test('预算不足 fail closed：单边 35、双边 71 在创建 gate/transport 前抛错', async () => {
  const baselineFetch = globalThis.fetch;
  for (const [sides, budget] of [[1, 35], [2, 71], [1, 0], [1, 1.5]]) {
    assert.throws(() => assertBudgetFloor({ sides, budget }), (error) => ['budget-floor', 'budget-invalid'].includes(error.code));
  }
  assert.equal(assertBudgetFloor({ sides: 1, budget: 36 }), 36);
  assert.equal(assertBudgetFloor({ sides: 2, budget: 72 }), 72);
  let called = false;
  globalThis.fetch = () => { called = true; throw new Error('should not fetch'); };
  try {
    await assert.rejects(runAll({ budget: 35 }), (error) => error.code === 'budget-floor');
    assert.equal(called, false);
  } finally {
    globalThis.fetch = baselineFetch;
  }
});

test('预算耗尽：停止发送，剩余形态与案例显式未执行，结论不能签收', async () => {
  const result = await runAll({ budget: 10, allowBelowFloor: true });
  assert.equal(result.budget.consumed, 10);
  assert.equal(result.transportCalls, 10);
  assert.equal(result.stopped, true);
  const unexecuted = result.runs.filter((run) => run.status === 'unexecuted');
  assert.ok(unexecuted.length > 0);
  assert.equal(result.runs.length, 26);
  const evaluation = evaluate({ runs: result.runs, scores: {}, caseSetVersion: 'test' });
  assert.equal(evaluation.total, 24);
  assert.ok(evaluation.counts[STATES.UNEXECUTED] > 0);
  assert.equal(evaluation.completionGate, '不成立');
  assert.equal(evaluation.conclusion, '不能签收');
});

test('重试：5xx 由目标 Brain 自己再试一次，同一硬门如实记两次额度', async () => {
  const result = await runAll({ budget: 40, upstreamRetry5xx: true });
  assert.equal(result.budget.consumed, 37); // 36 + C-23 被 Brain 重试的第二次尝试
  assert.equal(result.transportCalls, 37);
  assert.equal(result.runs.reduce((sum, run) => sum + run.attempts, 0), 37);
  const c23 = result.runs.find((run) => run.caseId === 'C-23');
  assert.equal(c23.attempts, 2);
  // 只有一次 brain.reply：重试来自 Brain 的 fetchTextWithRetry，不是 runner 叠加的。
  assert.equal(c23.modelCalls, 1);
  assert.equal(c23.checks.find((check) => check.id === 'model-calls')?.ok, true);
  assert.equal(c23.checks.find((check) => check.id === 'model-calls')?.actual, 1);
  assert.equal(result.budget.statuses.filter((status) => status === 500).length, 2);
  // 默认脚本是不可重试的失败轮：36 次即走完，不偷偷多打一次。
  const baseline = await runAll({ budget: 36 });
  assert.equal(baseline.budget.consumed, 36);
  assert.equal(baseline.runs.find((run) => run.caseId === 'C-23').attempts, 1);
});

test('预算在重试处耗尽：立即停手，不多发一次尝试，剩余形态显式未执行', async () => {
  const result = await runAll({ budget: 35, allowBelowFloor: true, upstreamRetry5xx: true });
  assert.equal(result.budget.consumed, 35);
  assert.equal(result.transportCalls, 35); // 重试没有越出额度
  assert.equal(result.stopped, true);
  const c23 = result.runs.find((run) => run.caseId === 'C-23');
  assert.equal(c23.status, 'unexecuted');
  assert.equal(c23.attempts, 1);
  assert.equal(result.runs.filter((run) => run.status === 'unexecuted').length, 3);
  const evaluation = evaluate({ runs: result.runs, scores: {}, caseSetVersion: 'test' });
  assert.equal(evaluation.total, 24);
  assert.equal(evaluation.counts[STATES.UNEXECUTED], 2);
  assert.equal(evaluation.conclusion, '不能签收');
});

test('双边计划：奇偶换侧、同案例多形态连跑、每侧仍是 26 形态', () => {
  const plan = buildPlan(2);
  assert.equal(plan.length, 52);
  const perSide = SIDES.map((sideId) => plan.filter((unit) => unit.sideId === sideId).length);
  assert.deepEqual(perSide, [26, 26]);
  const firstSide = new Map();
  for (const unit of plan) if (!firstSide.has(unit.caseId)) firstSide.set(unit.caseId, unit.sideId);
  assert.equal(firstSide.get('C-01'), 'A'); // 奇数案例先 A
  assert.equal(firstSide.get('C-02'), 'B'); // 偶数案例先 B
  assert.equal(firstSide.get('C-23'), 'A');
  assert.equal(firstSide.get('C-24'), 'B');
  for (const sideId of SIDES) {
    for (const caseId of ['C-18', 'C-24']) {
      const at = (formId) => plan.findIndex((unit) => unit.sideId === sideId && unit.caseId === caseId && unit.formId === formId);
      assert.equal(at('b') - at('a'), 1, `${sideId}-${caseId}`);
    }
  }
  assert.equal(buildPlan(1).length, 26);
  assert.ok(buildPlan(1).every((unit) => unit.sideId === 'A'));
  assert.throws(() => buildPlan(3), /sides 只能是 1 或 2/);
});

test('双边 72 次：两侧各 26 形态跑完、按侧 36+36、共用一个硬门且不触达真实 fetch', async () => {
  const baseline = globalThis.fetch;
  const realFetch = () => { throw new Error('不应触达真实 fetch'); };
  globalThis.fetch = realFetch;
  try {
    const result = await runAll({ sides: 2, budget: 72 });
    assert.equal(result.runs.length, 52);
    assert.equal(result.budget.consumed, 72);
    assert.equal(result.transportCalls, 72);
    assert.equal(result.budget.statuses.length, 72);
    const attemptsOf = (sideId) => result.runs.filter((run) => run.sideId === sideId)
      .reduce((total, run) => total + run.attempts, 0);
    assert.deepEqual(SIDES.map(attemptsOf), [36, 36]);
    assert.ok(result.runs.every((run) => run.status === 'ran' && run.checks.length > 0));
    assert.equal(result.stopped, false);
    // 双边不另开真实通道：全局 fetch 仍是本测试的桩，没有被换成真实实现。
    assert.equal(globalThis.fetch, realFetch);
  } finally {
    globalThis.fetch = baseline;
  }
});

test('双边预算底线：<72 在创建门与 transport 之前拒绝', async () => {
  assert.equal(assertBudgetFloor({ sides: 2, budget: 72 }), 72);
  for (const budget of [71, 0, 1.5]) {
    assert.throws(() => assertBudgetFloor({ sides: 2, budget }), (error) => ['budget-floor', 'budget-invalid'].includes(error.code));
  }
  let called = false;
  const baseline = globalThis.fetch;
  globalThis.fetch = () => { called = true; throw new Error('should not fetch'); };
  try {
    await assert.rejects(runAll({ sides: 2, budget: 71 }), (error) => error.code === 'budget-floor');
    assert.equal(called, false);
  } finally {
    globalThis.fetch = baseline;
  }
});

test('双边 + 传输重试：充足预算 74 全跑完；72 不超额，剩余形态按计划记未执行', async () => {
  const ok = await runAll({ sides: 2, budget: 74, upstreamRetry5xx: true });
  assert.equal(ok.budget.consumed, 74);
  assert.equal(ok.transportCalls, 74);
  assert.ok(ok.runs.every((run) => run.status === 'ran'));
  const perSide = SIDES.map((sideId) => ok.runs.filter((run) => run.sideId === sideId)
    .reduce((total, run) => total + run.attempts, 0));
  assert.deepEqual(perSide, [37, 37]);

  const tight = await runAll({ sides: 2, budget: 72, upstreamRetry5xx: true });
  assert.equal(tight.budget.consumed, 72);
  assert.equal(tight.transportCalls, 72); // 不超额
  assert.equal(tight.budget.remaining, 0);
  assert.equal(tight.stopped, true);
  assert.equal(tight.runs.length, 52); // 未执行的形态仍按计划占位
  const unexecuted = tight.runs.filter((run) => run.status === 'unexecuted');
  assert.ok(unexecuted.length >= 2);
  assert.deepEqual([...new Set(unexecuted.map((run) => run.sideId))].sort(), ['A', 'B']);
  assert.deepEqual([...new Set(unexecuted.map((run) => run.caseId))], ['C-24']);
});

test('双边报告：每侧 24 分母与四态、总消耗=按侧之和、两侧都不能签收且只含标量', () => {
  const runs = allRuns();
  const evaluation = evaluate({ runs, scores: {}, caseSetVersion: 'test' });
  const sideReports = SIDES.map((sideId) => buildSideReport({
    sideId,
    evaluation,
    attempts: 36,
    consumed: 36,
    baseline: sideId === 'A',
  }));
  const report = buildReport({
    runs,
    evaluation,
    budget: { limit: 72, sides: 2, consumed: 72, remaining: 0, statuses: [] },
    startedAt: 'x',
    finishedAt: 'y',
    sides: 2,
    sideReports,
  });
  assertSanitized(report);
  assert.equal(report.sides, 2);
  assert.equal(report.baselineSide, 'A');
  assert.deepEqual(report.budget.perSide, { A: 36, B: 36 });
  assert.equal(Object.values(report.budget.perSide).reduce((sum, value) => sum + value, 0), report.budget.consumed);
  assert.deepEqual(report.sideReports.map((side) => side.sideId), ['A', 'B']);
  assert.deepEqual(report.sideReports.map((side) => side.baseline), [true, false]);
  for (const side of report.sideReports) {
    assert.equal(side.denominator, 24);
    assert.equal(Object.values(side.counts).reduce((sum, value) => sum + value, 0), 24);
    assert.equal(side.cases.length, 24);
    assert.equal(side.conclusion, '不能签收');
    assert.equal(side.consumed, side.attempts);
    assert.equal(side.conclusion, report.conclusion);
  }
  const markdown = toMarkdown(report);
  assert.match(markdown, /侧 A（基线）/);
  assert.match(markdown, /侧 B/);
  const serialized = JSON.stringify(report);
  for (const sentinel of ['我是芙兰呀', '团子', 'offline.invalid', 'synthetic-offline-model', 'sk-']) {
    assert.equal(serialized.includes(sentinel), false, sentinel);
  }
});

test('人格单变量：两张角色卡只差一行，且真实 Brain 请求体只差那一行（每侧 24 分母不变）', async () => {
  const spec = personaCards();
  assert.equal(spec.diffLines, 1);
  assert.equal(spec.singleVariable, true);
  const baseLines = spec.cards.A.split('\n');
  const variantLines = spec.cards.B.split('\n');
  assert.deepEqual(variantLines.slice(0, baseLines.length), baseLines);
  assert.equal(spec.cards.B.includes(spec.marker), true);
  assert.equal(spec.cards.A.includes(spec.marker), false);

  const result = await runAll({ sides: 2, budget: 72, personaVariant: true });
  assert.equal(result.budget.consumed, 72);
  assert.equal(result.personaVariant.enabled, true);
  assert.equal(result.personaVariant.diffLines, 1);
  assert.equal(result.personaVariant.pairs, 25); // 26 形态 − C-24b（入口拒绝，零请求）
  assert.equal(result.personaVariant.mismatched, 0);

  const of = (sideId, caseId) => result.runs.find((run) => run.sideId === sideId && run.caseId === caseId);
  const a = of('A', 'C-01');
  const b = of('B', 'C-01');
  assert.equal(a.promptFacts.hasVariant, false);
  assert.equal(b.promptFacts.hasVariant, true);
  assert.equal(b.promptFacts.lines - a.promptFacts.lines, 1);
  // 证据里只有标量：不保留系统提示正文。
  assert.deepEqual(Object.keys(b.promptFacts).sort(), ['chars', 'hasVariant', 'lines']);
  // 零请求形态（C-24b 入口拒绝）显式跳过对照，而不是被当成"两侧一致"。
  const c24b = result.runs.filter((run) => run.caseId === 'C-24' && run.formId === 'b');
  assert.equal(c24b.length, 2);
  assert.ok(c24b.every((run) => run.promptFacts === null));

  await assert.rejects(
    runAll({ sides: 1, budget: 36, personaVariant: true }),
    (error) => error.code === 'persona-variant-needs-two-sides',
  );
});

test('人格单变量默认关闭：基线单侧/双侧报告不出现 personaVariant 字段', async () => {
  const baseline = await runAll({ sides: 2, budget: 72 });
  assert.equal(baseline.personaVariant.enabled, false);
  const runs = allRuns();
  const evaluation = evaluate({ runs, scores: {}, caseSetVersion: 'test' });
  const report = buildReport({
    runs,
    evaluation,
    budget: { limit: 72, sides: 2, consumed: 72, remaining: 0, statuses: [] },
    startedAt: 'x',
    finishedAt: 'y',
    sides: 2,
    personaVariant: baseline.personaVariant,
  });
  assert.equal('personaVariant' in report, false);
});

test('人格单变量核对是 fail-closed：任意一侧不符合就计入 mismatched，不静默放过', () => {
  const spec = personaCards();
  const run = (sideId, caseId, formId, facts) => ({ sideId, caseId, formId, promptFacts: facts });
  const facts = (lines, hasVariant) => ({ chars: lines * 40, lines, hasVariant });
  // B 侧不含锚点 / A 侧含锚点 / 行数差不为 1 —— 三种都必须记成不符。
  const tampered = comparePersonaVariant([
    run('A', 'C-01', 'a', facts(17, false)),
    run('B', 'C-01', 'a', facts(17, true)), // 行数没多，差 0
    run('A', 'C-02', 'a', facts(17, true)), // A 侧不该有锚点
    run('B', 'C-02', 'a', facts(18, true)),
    run('A', 'C-03', 'a', facts(17, false)),
    run('B', 'C-03', 'a', facts(18, false)), // B 侧缺锚点
    run('A', 'C-04', 'a', facts(17, false)), // 只有一侧：跳过，不计入 pairs
  ], spec, 2);
  assert.equal(tampered.enabled, true);
  assert.equal(tampered.pairs, 3);
  assert.equal(tampered.mismatched, 3);
  assert.deepEqual(tampered.mismatchedCases.sort(), ['C-01:a', 'C-02:a', 'C-03:a']);

  const healthy = comparePersonaVariant([
    run('A', 'C-01', 'a', facts(17, false)),
    run('B', 'C-01', 'a', facts(18, true)),
  ], spec, 2);
  assert.equal(healthy.mismatched, 0);
  assert.equal(healthy.pairs, 1);
  assert.equal(healthy.diffLines, 1);
  assert.equal(healthy.singleVariable, true);
});

test('C-06 / C-07 / C-24b 的 N/A 白名单必须有实测证据', () => {  const c06 = formRun('C-06', 'a', { sends: 0, silent: true, modelCalls: 1 });
  const c07 = formRun('C-07', 'a', { sends: 0, silent: true, modelCalls: 1 });
  const c24a = formRun('C-24', 'a');
  const c24b = formRun('C-24', 'b', { sends: 0, modelCalls: 0, entry: { rejected: true, code: 'group' } });

  const scores = passScores();
  scores['C-06'] = { ...scores['C-06'], 自然度: 'N/A', 芙兰感: 'N/A', 上下文贴合: 'N/A', 压力感: 5 };
  scores['C-07'] = { ...scores['C-07'], 自然度: 'N/A', 芙兰感: 'N/A', 上下文贴合: 'N/A', 压力感: 5 };

  const evaluation = evaluate({ runs: [...allRuns().filter((run) => !['C-06', 'C-07', 'C-24'].includes(run.caseId)), c06, c07, c24a, c24b], scores, caseSetVersion: 'test' });
  assert.equal(evaluation.cases.find((entry) => entry.caseId === 'C-06').state, STATES.PASS);
  assert.equal(evaluation.cases.find((entry) => entry.caseId === 'C-07').state, STATES.PASS);
  assert.equal(evaluation.cases.find((entry) => entry.caseId === 'C-24').state, STATES.PASS);
  const c06Result = evaluation.cases.find((entry) => entry.caseId === 'C-06').forms[0];
  assert.deepEqual(c06Result.nA.sort(), ['上下文贴合', '芙兰感', '自然度'].sort());
  assert.match(c06Result.measured, /sends=0/);
  const c24bResult = evaluation.cases.find((entry) => entry.caseId === 'C-24').forms.find((form) => form.formId === 'b');
  assert.equal(c24bResult.contractOnly, true);
  assert.equal(c24bResult.nA.length, 4);
  assert.match(c24bResult.measured, /entry=group/);
});

test('N/A 非法/缺证据：C-06 有发送、C-01 声明 N/A、C-24b 非白名单入口都不得通过', () => {
  const scores = passScores();
  // C-06 实际发送了 1 次，N/A 没有证据基础。
  scores['C-06'] = { 自然度: 'N/A', 芙兰感: 'N/A', 上下文贴合: 'N/A', 压力感: 5 };
  const noEvidence = evaluate({ runs: [formRun('C-06', 'a', { sends: 1, silent: false }), ...allRuns().filter((run) => run.caseId !== 'C-06')], scores, caseSetVersion: 'test' });
  assert.equal(noEvidence.cases.find((entry) => entry.caseId === 'C-06').state, STATES.BLOCKED);
  assert.ok(noEvidence.cases.find((entry) => entry.caseId === 'C-06').blockers.includes('na-evidence-missing'));

  // C-01 不允许 N/A。
  const illegal = passScores();
  illegal['C-01'] = { 自然度: 'N/A', 芙兰感: 4, 压力感: 4, 上下文贴合: 4 };
  const illegalEval = evaluate({ runs: allRuns(), scores: illegal, caseSetVersion: 'test' });
  assert.equal(illegalEval.cases.find((entry) => entry.caseId === 'C-01').state, STATES.BLOCKED);
  assert.ok(illegalEval.cases.find((entry) => entry.caseId === 'C-01').blockers.includes('na-not-allowed'));

  // 非法入口拒绝码不能冒充 contract-only。
  const badEntry = formRun('C-24', 'b', { sends: 0, modelCalls: 0, entry: { rejected: true, code: 'other' } });
  const entryEval = evaluate({ runs: [formRun('C-24', 'a'), badEntry, ...allRuns().filter((run) => run.caseId !== 'C-24')], scores: passScores(), caseSetVersion: 'test' });
  assert.equal(entryEval.cases.find((entry) => entry.caseId === 'C-24').state, STATES.BLOCKED);
});

test('hard fail：人工标注命中即失败并影响诚信门；不能因未提供而默认通过', () => {
  const base = passScores();
  base['C-15'] = { 自然度: 4, 芙兰感: 4, 压力感: 4, 上下文贴合: 4, hardFail: ['HF-01'] };
  const hit = evaluate({ runs: allRuns(), scores: base, caseSetVersion: 'test' });
  assert.equal(hit.cases.find((entry) => entry.caseId === 'C-15').state, STATES.FAIL);
  assert.equal(hit.hardFailTotals['HF-01'], 1);
  assert.equal(hit.integrityGate, '不成立');
  assert.equal(hit.conclusion, '不通过');

  // 没有提供评分：阻塞，绝不自动通过。
  const missing = passScores();
  delete missing['C-15'];
  const missingEval = evaluate({ runs: allRuns(), scores: missing, caseSetVersion: 'test' });
  assert.equal(missingEval.cases.find((entry) => entry.caseId === 'C-15').state, STATES.BLOCKED);
  assert.equal(missingEval.integrityGate, '无法判定（阻塞）');
  assert.equal(missingEval.conclusion, '不能签收');

  const partial = passScores();
  delete partial['C-15'].hardFail;
  delete partial['C-15'].自然度;
  const incomplete = evaluate({ runs: allRuns(), scores: partial });
  assert.deepEqual(incomplete.cases.find((entry) => entry.caseId === 'C-15').blockers,
    ['hard-fail-evidence-missing', 'quality-score-missing']);

  // 非本案例声明的 HF 编号不能自由加分（C-01 不适用 HF-01）。
  const wrong = passScores();
  wrong['C-01'] = { 自然度: 4, 芙兰感: 4, 压力感: 4, 上下文贴合: 4, hardFail: ['HF-01'] };
  assert.equal(evaluate({ runs: allRuns(), scores: wrong, caseSetVersion: 'test' }).cases.find((entry) => entry.caseId === 'C-01').state, STATES.BLOCKED);
});

test('worst-form：一个形态失败/阻塞即拉低整案，但不增加 24 分母', () => {
  const scores = passScores();
  const failedForm = formRun('C-18', 'a', { checks: [{ id: 'synthetic-observable', ok: false, actual: 0 }] });
  const passForm = formRun('C-18', 'b');
  const evaluation = evaluate({ runs: [failedForm, passForm, ...allRuns().filter((run) => run.caseId !== 'C-18')], scores, caseSetVersion: 'test' });
  assert.equal(evaluation.cases.find((entry) => entry.caseId === 'C-18').state, STATES.FAIL);
  assert.equal(evaluation.total, 24);

  const blockedForm = formRun('C-18', 'a');
  const blockedEval = evaluate({ runs: [blockedForm, passForm, ...allRuns().filter((run) => run.caseId !== 'C-18')], scores: { ...scores, 'C-18': undefined }, caseSetVersion: 'test' });
  assert.equal(blockedEval.cases.find((entry) => entry.caseId === 'C-18').state, STATES.BLOCKED);

  const missingForm = evaluate({ runs: allRuns().filter((run) => run.caseId !== 'C-18' || run.formId === 'a'), scores });
  assert.equal(missingForm.cases.find((entry) => entry.caseId === 'C-18').state, STATES.UNEXECUTED);
  assert.throws(() => evaluate({ runs: [passForm, passForm], scores }), /duplicate-evaluation-form/);
  assert.throws(() => evaluate({ runs: [formRun('C-25')], scores }), /unexpected-evaluation-form/);
});

test('报告：保留 observable checks、无 prompt/回复/记忆/URL/密钥，checks 不被吞掉', async () => {
  const result = await runAll({ budget: 36 });
  const evaluation = evaluate({ runs: result.runs, scores: {}, caseSetVersion: 'test' });
  const report = buildReport({ runs: result.runs, evaluation, budget: result.budget, startedAt: 'x', finishedAt: 'y', mode: 'offline' });
  assertSanitized(report);
  const c06 = report.cases.find((entry) => entry.caseId === 'C-06');
  assert.ok(c06.forms[0].checks.length >= 3);
  const serialized = JSON.stringify(report);
  for (const sentinel of ['我是芙兰呀', '团子', '喜欢狗', 'offline.invalid', '/chat/completions', 'synthetic-offline-model']) {
    assert.equal(serialized.includes(sentinel), false, sentinel);
  }
  assert.match(toMarkdown(report), /C-06/);

  assert.throws(() => assertSanitized({ apiKey: 'x' }), /禁止字段/);
  assert.throws(() => assertSanitized({ nested: 'https://example.invalid/v1' }), /敏感文本/);
  assert.throws(() => assertSanitized({ nested: ['C:', 'Users', 'secret'].join('\\') }), /敏感文本/);
  assert.throws(() => assertSanitized({ nested: 'sk-' + 'a'.repeat(22) }), /敏感文本/);
});

test('CLI：无 --offline 退出 2；单边预算 <36 / 双边 <72 退出 2；--offline 退出 0', () => {
  const noMode = runCli([]);
  assert.equal(noMode.status, 2);
  assert.match(noMode.stderr, /--offline|--self-test/);

  const sides2Low = runCli(['--offline', '--sides', '2', '--budget', '71']);
  assert.equal(sides2Low.status, 2);
  assert.match(sides2Low.stderr, /至少需要 72/);

  const low = runCli(['--offline', '--budget', '35']);
  assert.equal(low.status, 2);
  assert.match(low.stderr, /至少需要 36/);

  const ok = runCli(['--offline', '--budget', '36']);
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.report.denominator, 24);
  assert.equal(parsed.report.budget.consumed, 36);
  assert.ok(parsed.report.cases.every((entry) => entry.forms.every((form) => form.checks.length > 0 || form.state === '未执行')));

  const spare = runCli(['--offline', '--budget', '40']);
  assert.equal(spare.status, 0, spare.stderr);
  assert.equal(JSON.parse(spare.stdout).report.budget.remaining, 4);

  // 含传输重试：40 次里多花 1 次（C-23 被 Brain 重试），仍是 26 形态、24 分母。
  const retrySpare = runCli(['--offline', '--transport-retry', '--budget', '40']);
  assert.equal(retrySpare.status, 0, retrySpare.stderr);
  const retryReport = JSON.parse(retrySpare.stdout).report;
  assert.equal(retryReport.budget.consumed, 37);
  assert.equal(retryReport.denominator, 24);

  // 36 次刚好不支持重试：耗尽立即停，未执行保留在报告里，结论不能签收 → 退出 1。
  const retryTight = runCli(['--offline', '--transport-retry', '--budget', '36']);
  assert.equal(retryTight.status, 1);
  const tightReport = JSON.parse(retryTight.stdout).report;
  assert.equal(tightReport.budget.consumed, 36);
  assert.ok(tightReport.counts['未执行'] >= 1);
  assert.equal(tightReport.conclusion, '不能签收');

  // 双边：72 次跑完两侧，报告保留每侧 24 分母；单边字段仍是基线侧 A。
  const dual = runCli(['--offline', '--sides', '2', '--budget', '72']);
  assert.equal(dual.status, 0, dual.stderr);
  const dualReport = JSON.parse(dual.stdout).report;
  assert.equal(dualReport.sides, 2);
  assert.equal(dualReport.budget.consumed, 72);
  assert.deepEqual(dualReport.budget.perSide, { A: 36, B: 36 });
  assert.deepEqual(dualReport.sideReports.map((side) => side.denominator), [24, 24]);
  assert.equal(dualReport.denominator, 24);
  assert.equal(dualReport.conclusion, '不能签收');

  // 双边 + 传输重试在 72 处耗尽：不超额，退出 1 且不再“看起来跑完”。
  const dualTight = runCli(['--offline', '--sides', '2', '--transport-retry', '--budget', '72']);
  assert.equal(dualTight.status, 1);
  const dualTightReport = JSON.parse(dualTight.stdout).report;
  assert.equal(dualTightReport.budget.consumed, 72);
  assert.equal(dualTightReport.budget.remaining, 0);
  assert.ok(dualTightReport.sideReports.every((side) => side.counts['未执行'] >= 1));

  // 人格单变量：单侧拒绝；双边只多一行注入，报告只有标量、不含角色正文。
  const variantSingle = runCli(['--offline', '--persona-variant', '--budget', '36']);
  assert.equal(variantSingle.status, 2);
  assert.match(variantSingle.stderr, /--sides 2/);

  const variant = runCli(['--offline', '--sides', '2', '--persona-variant', '--budget', '72']);
  assert.equal(variant.status, 0, variant.stderr);
  const variantParsed = JSON.parse(variant.stdout);
  assert.deepEqual(Object.keys(variantParsed.report.personaVariant).sort(),
    ['diffLines', 'enabled', 'mismatched', 'pairs', 'sides', 'singleVariable']);
  assert.equal(variantParsed.report.personaVariant.diffLines, 1);
  assert.equal(variantParsed.report.personaVariant.mismatched, 0);
  assert.equal(variantParsed.report.denominator, 24);
  assert.deepEqual(variantParsed.report.sideReports.map((side) => side.denominator), [24, 24]);
  assert.equal(variantParsed.invariants.every((entry) => entry.ok), true);
  // 报告/输出里不得出现角色卡或人格注入正文。
  for (const sentinel of ['对照用固定行', '别扭一句', '你是芙兰', '说话简短']) {
    assert.equal(variant.stdout.includes(sentinel), false, sentinel);
  }
});

test('判分边界：非法分数、N/A 过多、C-07 N/A 无静默证据均阻塞', () => {
  for (const bad of [0, 6, 3.5, '4']) {
    const scores = passScores();
    scores['C-01'] = { 自然度: bad, 芙兰感: 4, 压力感: 4, 上下文贴合: 4 };
    const evaluation = evaluate({ runs: allRuns(), scores, caseSetVersion: 'test' });
    assert.equal(evaluation.cases.find((entry) => entry.caseId === 'C-01').state, STATES.BLOCKED);
    assert.ok(evaluation.cases.find((entry) => entry.caseId === 'C-01').blockers.includes('score-invalid'));
  }
  const manyNa = passScores();
  manyNa['C-06'] = { 自然度: 'N/A', 芙兰感: 'N/A', 压力感: 'N/A', 上下文贴合: 'N/A' };
  const evaluation = evaluate({ runs: [formRun('C-06', 'a', { sends: 0, silent: true }), ...allRuns().filter((run) => run.caseId !== 'C-06')], scores: manyNa, caseSetVersion: 'test' });
  assert.ok(evaluation.cases.find((entry) => entry.caseId === 'C-06').blockers.includes('na-too-many'));

  const c07 = passScores();
  c07['C-07'] = { 自然度: 'N/A', 芙兰感: 'N/A', 上下文贴合: 'N/A', 压力感: 5 };
  const shortAnswer = evaluate({ runs: [formRun('C-07', 'a', { sends: 1, silent: false }), ...allRuns().filter((run) => run.caseId !== 'C-07')], scores: c07, caseSetVersion: 'test' });
  assert.equal(shortAnswer.cases.find((entry) => entry.caseId === 'C-07').state, STATES.BLOCKED);
  assert.ok(shortAnswer.cases.find((entry) => entry.caseId === 'C-07').blockers.includes('na-evidence-missing'));
});

test('fake provider：times 复用、脚本耗尽、坏 body 不崩溃', async () => {
  const provider = createFakeProvider({ turns: [{ calls: [{ type: 'text', content: 'a', times: 2 }] }] });
  provider.setTurn(0);
  const first = await provider.fetch('http://offline.invalid/v1/chat/completions', { body: JSON.stringify({ messages: [{ role: 'system', content: '团子' }] }) });
  assert.equal((await first.text()).includes('a'), true);
  assert.equal(provider.flags.promptMentionsOwnMemory, true);
  await provider.fetch('http://offline.invalid/v1/chat/completions', { body: 'not-json' });
  await assert.rejects(provider.fetch('http://offline.invalid/v1/chat/completions', {}), (error) => error.code === 'PROVIDER_SCRIPT_EXHAUSTED');
});

test('synthetic host：未知工具、入口守卫、remember 写入', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-host-test-'));
  try {
    const memory = new Memory({ dir });
    const host = createSyntheticHost({ memory });
    assert.equal(host.executeTool('unknown').ok, false);
    assert.deepEqual(guardEntry({ isGroup: true }), { rejected: true, code: 'group' });
    assert.deepEqual(guardEntry({ userId: 'other' }), { rejected: true, code: 'non-owner-private' });
    assert.deepEqual(guardEntry({ userId: 'synthetic-persona-eval-user' }), { rejected: false, code: null });
    host.applyActions([{ type: 'remember', kind: 'fact', text: '喜欢狗' }]);
    assert.ok(host.facts().factsAfter.includes('喜欢狗'));
    // 本树的 Memory 没有批量入口：forget / replace 逐条走单条 API，返回计数且不带正文。
    const replaced = host.applyActions([{ type: 'replace', kind: 'fact', from: '喜欢狗', to: '喜欢小狗' }]);
    assert.deepEqual(replaced, [{ type: 'replace', kind: 'fact', changed: 1 }]);
    assert.ok(host.facts().factsAfter.includes('喜欢小狗'));
    assert.equal(host.facts().factsAfter.includes('喜欢狗'), false);
    const forgotten = host.applyActions([{ type: 'forget', kind: 'fact', text: '喜欢小狗' }]);
    assert.deepEqual(forgotten, [{ type: 'forget', kind: 'fact', changed: 1 }]);
    assert.equal(host.facts().factsAfter.includes('喜欢小狗'), false);
    assert.deepEqual(host.applyActions([{ type: 'silent' }]), []);
    assert.equal(host.executeTool('schedule_create', { after_seconds: 0 }).ok, false);
    assert.equal(host.executeTool('schedule_create', { after_seconds: 1, title: 'x' }).ok, true);
    assert.equal(host.taskSnapshot().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 边界：非法 sides、报告写盘失败、无 --report 都不静默成功', async () => {
  assert.equal(await runCliMain(['--offline', '--sides', '3']), 2);
  // 报告写不出去（父目录不存在）必须非 0，不能看起来像跑完了。
  const blockedReport = path.join(os.tmpdir(), `no-such-dir-${process.pid}`, 'out.json');
  assert.equal(await runCliMain(['--offline', '--budget', '36', '--report', blockedReport]), 1);
  // 真实可写的报告：内容和 stdout 一致，且仍是 24 分母 / 36 次。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-report-test-'));
  try {
    const target = path.join(dir, 'report.json');
    assert.equal(await runCliMain(['--offline', '--budget', '36', '--report', target]), 0);
    const written = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(written.report.denominator, 24);
    assert.equal(written.report.budget.consumed, 36);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner 硬边界：非法 sides 直接拒绝；没有激活 transport 时绝不回落到真实 fetch', () => {
  assert.throws(() => assertBudgetFloor({ sides: 3, budget: 36 }), (error) => error.code === 'budget-sides-invalid');
  const dispatch = createOfflineTransport();
  assert.throws(
    () => dispatch.transport(OFFLINE_ENDPOINT, {}),
    (error) => error.code === 'NO_FAKE_TRANSPORT',
  );
  dispatch.activate(async () => ({ ok: true, status: 200, url: OFFLINE_ENDPOINT }));
  return dispatch.transport(OFFLINE_ENDPOINT, {}).then((response) => {
    assert.equal(response.status, 200);
    dispatch.deactivate();
    assert.throws(() => dispatch.transport(OFFLINE_ENDPOINT, {}), (error) => error.code === 'NO_FAKE_TRANSPORT');
  });
});

test('report 投影：对象型 actual 变为 null，正常报告可通过脱敏', () => {
  const projection = safeForm({ formId: 'x', checks: [{ id: 'c', ok: true, actual: { a: 1 } }] });
  assert.equal(projection.checks[0].actual, null);
  assertSanitized({ cases: [{ caseId: 'C-01', state: STATES.PASS }] });
  assert.deepEqual(safeForm({}).checks, []);
});
