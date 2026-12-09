/**
 * 验收报告 schema、汇总和退出码。
 *
 * 报告只包含标量事实与结构化状态；不包含回复正文、用户原话、记忆正文、
 * 工具原始结果或错误 message。`sanitizeValue` 是最后一道兜底。
 */
import { sanitizeValue, safeLabel, safeText } from './safe.mjs';
import { ALL_SUITES } from './registry.mjs';

export const REPORT_SCHEMA_VERSION = 2;

/** 真实 QQ 人工清单：单列、离线 runner 永不执行；步骤生成器只做 dry-run。 */
export const REAL_QQ_CHECKLIST = Object.freeze({
  path: 'scripts/acceptance/real-qq-checklist.md',
  generator: 'scripts/acceptance/real-qq-checklist.mjs',
  items: 10,
  executed: false,
  note: 'requires U5 authorization and a real QQ/OneBot environment; offline stubs are not platform acceptance',
});

export const SUITE_ORDER = ALL_SUITES;

export function summarizeResults(results = []) {
  const summary = {
    selected: results.length,
    passed: 0,
    failed: 0,
    notCovered: 0,
    steps: 0,
    failedSteps: 0,
  };
  for (const result of results) {
    if (result.status === 'passed') summary.passed += 1;
    else if (result.status === 'not-covered') summary.notCovered += 1;
    else summary.failed += 1;
    const steps = Array.isArray(result.steps) ? result.steps : [];
    summary.steps += steps.length;
    summary.failedSteps += steps.filter((step) => step.ok !== true).length;
  }
  return summary;
}

/**
 * 按套件分别计数：B/C/D 各自 selected/passed/failed/notCovered/steps。
 * 只有实际运行的场景才出现在对应套件里；未运行的套件 `selected=0`。
 */
export function summarizeBySuite(results = []) {
  const bySuite = {};
  for (const suite of SUITE_ORDER) {
    bySuite[suite] = {
      selected: 0, passed: 0, failed: 0, notCovered: 0, steps: 0, failedSteps: 0,
    };
  }
  for (const result of results) {
    const suite = SUITE_ORDER.includes(result.suite) ? result.suite : 'other';
    if (!bySuite[suite]) {
      bySuite[suite] = { selected: 0, passed: 0, failed: 0, notCovered: 0, steps: 0, failedSteps: 0 };
    }
    const bucket = bySuite[suite];
    bucket.selected += 1;
    if (result.status === 'passed') bucket.passed += 1;
    else if (result.status === 'not-covered') bucket.notCovered += 1;
    else bucket.failed += 1;
    const steps = Array.isArray(result.steps) ? result.steps : [];
    bucket.steps += steps.length;
    bucket.failedSteps += steps.filter((step) => step.ok !== true).length;
  }
  return bySuite;
}

/**
 * 0=全部通过；1=有失败或未覆盖；2=参数/框架错误。
 * not-covered 永远不是通过。
 */
export function decideExitCode(results = [], { frameworkError = false } = {}) {
  if (frameworkError) return 2;
  if (results.some((result) => result.status === 'failed')) return 1;
  if (results.some((result) => result.status === 'not-covered')) return 1;
  if (!results.length) return 2;
  return 0;
}

export function buildReport({
  results = [],
  startedAt = new Date().toISOString(),
  finishedAt = new Date().toISOString(),
  mode = 'offline',
  frameworkError = null,
  selection = null,
} = {}) {
  const summary = summarizeResults(results);
  const bySuite = summarizeBySuite(results);
  const exitCode = decideExitCode(results, { frameworkError: Boolean(frameworkError) });
  const scenarios = results.map((result) => ({
    id: safeLabel(result.id || '', 40),
    suite: SUITE_ORDER.includes(result.suite) ? result.suite : 'other',
    title: safeText(result.title || '', 120),
    status: result.status,
    ok: result.ok === true,
    durationMs: Number.isFinite(Number(result.durationMs)) ? Number(result.durationMs) : 0,
    steps: Array.isArray(result.steps) ? result.steps : [],
    diagnostics: Array.isArray(result.diagnostics) ? result.diagnostics : [],
    artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
    facts: result.facts || {},
  }));

  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    acceptanceVersion: 1,
    mode,
    startedAt,
    finishedAt,
    node: process.version,
    selection: selection || null,
    totals: summary,
    bySuite,
    exitCode,
    scenarios,
    notCovered: scenarios.filter((scenario) => scenario.status === 'not-covered').map((scenario) => scenario.id),
    realQqManualChecklist: { ...REAL_QQ_CHECKLIST },
    ...(frameworkError ? { frameworkError: sanitizeValue(frameworkError) } : {}),
  };
  return sanitizeValue(report);
}
