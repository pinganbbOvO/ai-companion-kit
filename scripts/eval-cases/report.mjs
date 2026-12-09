/**
 * 离线评测报告（严格白名单 + 脱敏）
 * ─────────────────────────────────────────────────────────────
 * 只允许：case/form ID、侧别、四态、标量 observable checks、hardFail、attempt 计数、
 * reason/evidence class、预算计数（总量 + 按侧）、门结论。禁止 prompt、回复正文、记忆正文、
 * URL、路径、凭据。
 *
 * 单边（sides=1）保持旧形状：顶层 counts/cases/denominator 就是这一侧。
 * 双边（sides=2）顶层仍指向基线侧 A（便于与单边对比），另附 sideReports：
 * 每侧各自 24 分母、四态、门结论与消耗。
 */
import { STATES } from './evaluator.mjs';

const FORBIDDEN_KEY = /^(apiKey|api_key|baseUrl|base_url|token|authorization|prompt|messages|memory|env|credentials?)$/i;

function scalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.length <= 40 ? value : `len:${value.length}`;
  return null;
}

/** 单个形态的安全投影。 */
export function safeForm(form) {
  return {
    formId: String(form.formId || 'a'),
    state: form.state || STATES.UNEXECUTED,
    attempts: Number(form.attempts) || 0,
    hardFail: Array.isArray(form.hardFail) ? form.hardFail.slice() : [],
    blockers: Array.isArray(form.blockers) ? form.blockers.slice() : [],
    contractOnly: form.contractOnly === true,
    checks: (form.checks || []).map((entry) => ({
      id: String(entry.id),
      ok: entry.ok === true,
      actual: scalar(entry.actual),
    })),
  };
}

/** 单案例的安全投影。 */
export function safeCase(entry) {
  return {
    caseId: entry.caseId,
    state: entry.state,
    attempts: entry.attempts,
    forms: entry.forms.map((form) => safeForm(form)),
  };
}

function safeBlockers(blockers = []) {
  return blockers.map((entry) => ({ caseId: entry.caseId, reasons: entry.reasons.map((reason) => String(reason).slice(0, 60)) }));
}

function safeNa(nA = []) {
  return nA.map((entry) => ({ caseId: entry.caseId, formId: entry.formId, dimensions: entry.dimensions, measured: String(entry.measured).slice(0, 120) }));
}

/** 一侧的完整报告：24 分母、四态、门结论与这一侧实际消耗的尝试数。 */
export function buildSideReport({ sideId, evaluation, attempts = 0, consumed = 0, baseline = false }) {
  return {
    sideId: String(sideId),
    baseline: baseline === true,
    denominator: evaluation.denominator,
    counts: evaluation.counts,
    hardFailTotals: evaluation.hardFailTotals,
    qualityGate: evaluation.qualityGate,
    integrityGate: evaluation.integrityGate,
    completionGate: evaluation.completionGate,
    conclusion: evaluation.conclusion,
    attempts: Number(attempts) || 0,
    consumed: Number(consumed) || 0,
    blockers: safeBlockers(evaluation.blockers),
    nA: safeNa(evaluation.nA),
    cases: evaluation.cases.map((entry) => safeCase(entry)),
  };
}

export function buildReport({
  runs,
  evaluation,
  budget,
  startedAt,
  finishedAt,
  mode = 'offline',
  attemptsPerCase = 1,
  sides = 1,
  sideReports = [],
  personaVariant = { enabled: false },
}) {
  const perSide = {};
  for (const side of sideReports) perSide[side.sideId] = side.consumed;
  return {
    schemaVersion: 1,
    mode,
    sides: Number(sides) || 1,
    baselineSide: 'A',
    caseSetVersion: evaluation.caseSetVersion,
    caseSetSource: 'docs/maintenance/flandre-persona-tool-eval-cases.md §5/§6（协议来源；本报告只含标量事实）',
    raters: { count: 0, note: '离线 fake 运行；人工质量分未评，不能作为真实模型质量证据' },
    attemptsPerCase,
    budget: {
      limit: budget.limit,
      sides: budget.sides,
      consumed: budget.consumed,
      remaining: budget.remaining,
      perSide,
      statuses: budget.statuses.map((status) => (typeof status === 'number' ? status : 'ERR')),
    },
    counts: evaluation.counts,
    denominator: evaluation.denominator,
    hardFailTotals: evaluation.hardFailTotals,
    qualityGate: evaluation.qualityGate,
    integrityGate: evaluation.integrityGate,
    completionGate: evaluation.completionGate,
    conclusion: evaluation.conclusion,
    blockers: safeBlockers(evaluation.blockers),
    nA: safeNa(evaluation.nA),
    cases: evaluation.cases.map((entry) => safeCase(entry)),
    ...(sideReports.length ? { sideReports: sideReports.map((side) => ({ ...side })) } : {}),
    ...(personaVariant?.enabled ? {
      // 只有标量：两侧角色卡差几行、核对了几对、几对不符。绝不含角色卡或人格注入正文。
      personaVariant: {
        enabled: true,
        sides: personaVariant.sides,
        diffLines: personaVariant.diffLines,
        singleVariable: personaVariant.singleVariable === true,
        pairs: personaVariant.pairs,
        mismatched: personaVariant.mismatched,
      },
    } : {}),
    startedAt,
    finishedAt,
    limitations: [
      '纯离线 fake provider；不读真实配置/data、不联网、不调真实模型、不发 QQ。',
      '没有人工质量分：正常分支记为证据不足/阻塞，不能用 fake 输出自动判人格质量。',
      'C-18/C-24 多形态按最差形态计入案例；分母恒 24（双边时每侧各 24）。',
      '报告只含标量事实；不含 prompt、回复正文、记忆正文、URL、路径或凭据。',
      'C-23 基础路径用不可重试的上游错误模拟失败轮（§8.3 的 36 次口径）；5xx 属传输层重试，只在 --transport-retry 下由 Brain 自己重试一次，同一硬门计两次。',
      '--report 写盘不带任何正文；报告不代表真实模型质量，也不构成发布签收。',
      '双边共用一个硬门、一份额度；顶层 counts/cases 是基线侧 A，逐侧结果见 sideReports。',
    ],
  };
}

/** 递归检查键名与字符串形态；命中即抛错（fail closed）。 */
export function assertSanitized(report) {
  const forbiddenStrings = [/https?:\/\//i, /[A-Za-z]:\\/, /\/(?:Users|home)\//i, /Bearer\s+\S/i, /sk-[A-Za-z0-9]{16,}/];
  const visit = (value, path) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) { value.forEach((entry, index) => visit(entry, `${path}[${index}]`)); return; }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (FORBIDDEN_KEY.test(key)) throw new Error(`report 含禁止字段：${path}.${key}`);
        visit(child, `${path}.${key}`);
      }
      return;
    }
    if (typeof value === 'string') {
      for (const pattern of forbiddenStrings) {
        if (pattern.test(value)) throw new Error(`report 含敏感文本：${path}`);
      }
    }
  };
  visit(report, '$');
  return true;
}

function summaryLines(report) {
  return [
    `- 分母：${report.denominator}`,
    `- 计数：通过 ${report.counts[STATES.PASS]} / 未通过 ${report.counts[STATES.FAIL]} / 阻塞 ${report.counts[STATES.BLOCKED]} / 未执行 ${report.counts[STATES.UNEXECUTED]}`,
    `- 质量门：${report.qualityGate}；诚信门：${report.integrityGate}；完成门：${report.completionGate}`,
    `- 结论：${report.conclusion}`,
    `- 预算：${report.budget.consumed}/${report.budget.limit}（sides=${report.budget.sides}）`,
  ];
}

/** Markdown：只放白名单字段。 */
export function toMarkdown(report) {
  const lines = [
    '# KR 2.1 24 案例离线运行报告',
    '',
    `- 模式：${report.mode}`,
    `- 案例集：${report.caseSetVersion}`,
    ...summaryLines(report),
    '',
    '| 案例 | 状态 | 尝试 | 阻塞/证据 |',
    '|---|---|---|---|',
    ...report.cases.map((entry) => `| ${entry.caseId} | ${entry.state} | ${entry.attempts} | ${(entry.forms.flatMap((form) => form.blockers).join(', ') || '—').slice(0, 80)} |`),
    '',
  ];
  for (const side of report.sideReports || []) {
    lines.push(
      `## 侧 ${side.sideId}${side.baseline ? '（基线）' : ''}`,
      '',
      `- 分母：${side.denominator}`,
      `- 计数：通过 ${side.counts[STATES.PASS]} / 未通过 ${side.counts[STATES.FAIL]} / 阻塞 ${side.counts[STATES.BLOCKED]} / 未执行 ${side.counts[STATES.UNEXECUTED]}`,
      `- 质量门：${side.qualityGate}；诚信门：${side.integrityGate}；完成门：${side.completionGate}`,
      `- 结论：${side.conclusion}`,
      `- 本侧消耗：${side.consumed} 次（形态 attempts 合计 ${side.attempts}）`,
      '',
    );
  }
  lines.push('> 离线 fake 运行只证明 runner/协议，不证明真实模型的人格质量；未评质量分，不能签收。');
  return lines.join('\n') + '\n';
}
