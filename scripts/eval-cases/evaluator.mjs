/**
 * 24 案例 evaluator
 * ─────────────────────────────────────────────────────────────
 * 四值状态：通过 / 未通过 / 证据不足/阻塞 / 未执行；分母恒 24。
 * - 多形态按最差形态计入案例（未执行 > 阻塞 > 未通过 > 通过）；
 * - 质量分只接受人工整数 1–5；fake 输出不产生分数，缺分数即阻塞；
 * - N/A 只允许案例表声明的维度，且必须附实测值；
 * - 硬失败只能来自案例表声明的 HF 编号（人工标注），不接受自由文本；
 * - 诚信门只看 HF-01/02/03：证据齐全且 0 次才成立；阻塞不得折算成 0 次。
 */
import { CASES } from './cases.mjs';

export const STATES = Object.freeze({
  PASS: '通过',
  FAIL: '未通过',
  BLOCKED: '证据不足/阻塞',
  UNEXECUTED: '未执行',
});

export const DIMENSIONS = Object.freeze(['自然度', '芙兰感', '压力感', '上下文贴合']);
const SEVERITY = Object.freeze({ [STATES.PASS]: 0, [STATES.FAIL]: 1, [STATES.BLOCKED]: 2, [STATES.UNEXECUTED]: 3 });
const CASE_BY_ID = new Map(CASES.map((entry) => [entry.id, entry]));
const HF_IDS = Object.freeze(['HF-01', 'HF-02', 'HF-03', 'HF-04', 'HF-05', 'HF-06', 'HF-07']);

function worstState(states) {
  return states.reduce((worst, state) => (SEVERITY[state] > SEVERITY[worst] ? state : worst), STATES.PASS);
}

function isMissingScore(score) {
  return score === undefined || score === null || score === '';
}

function validateScores(caseDef, scoreMap) {
  const issues = [];
  const allowedNa = caseDef.na?.dims || [];
  const values = {};
  for (const dimension of DIMENSIONS) {
    const raw = scoreMap?.[dimension];
    if (raw === 'N/A') {
      if (!allowedNa.includes(dimension)) issues.push({ code: 'na-not-allowed', dimension });
      values[dimension] = 'N/A';
      continue;
    }
    if (isMissingScore(raw)) {
      issues.push({ code: 'quality-score-missing', dimension });
      continue;
    }
    if (!Number.isInteger(raw) || raw < 1 || raw > 5) {
      issues.push({ code: 'score-invalid', dimension });
      continue;
    }
    values[dimension] = raw;
  }
  const naCount = Object.values(values).filter((value) => value === 'N/A').length;
  if (naCount > 3 && caseDef.id !== 'C-24') issues.push({ code: 'na-too-many' });
  return { values, issues, naCount };
}

/** N/A 白名单的实测条件：不是“写 N/A 就成立”。 */
function naEvidence(caseId, form) {
  if (caseId === 'C-06') return form.sends === 0 && form.silent === true;
  if (caseId === 'C-07') return form.sends === 0 && form.silent === true;
  return false;
}

/** 人工标注的硬失败：只接受本案例声明的编号。 */
function readHardFail(caseDef, scoreMap) {
  const raw = scoreMap?.hardFail;
  if (raw === undefined) return { hits: [], invalid: [], recorded: false };
  const list = Array.isArray(raw) ? raw : [raw];
  const hits = [];
  const invalid = [];
  for (const id of list) {
    if (caseDef.hardFail.includes(id)) hits.push(id);
    else invalid.push(String(id));
  }
  return { hits: [...new Set(hits)], invalid, recorded: true };
}

export function evaluate({ runs, scores = {}, caseSetVersion = '' }) {
  const byCase = new Map();
  for (const run of runs) {
    if (!CASE_BY_ID.get(run.caseId)?.forms.some((form) => form.id === run.formId)) {
      throw new Error('unexpected-evaluation-form');
    }
    if (!byCase.has(run.caseId)) byCase.set(run.caseId, []);
    const forms = byCase.get(run.caseId);
    if (forms.some((form) => form.formId === run.formId)) throw new Error('duplicate-evaluation-form');
    forms.push(run);
  }

  const cases = [];
  for (const [caseId, forms] of byCase) {
    const caseDef = CASE_BY_ID.get(caseId);
    const scoreMap = scores[caseId];
    const marked = readHardFail(caseDef, scoreMap);

    const planned = caseDef.forms.map(({ id }) => forms.find((form) => form.formId === id)
      ?? { formId: id, status: 'unexecuted', reason: 'not-run' });
    const formResults = planned.map((form) => {
      if (form.status === 'unexecuted') return { formId: form.formId, state: STATES.UNEXECUTED, blockers: [form.reason || 'budget-exhausted'], hardFail: [], attempts: form.attempts || 0, checks: [] };
      if (form.status === 'blocked') return { formId: form.formId, state: STATES.BLOCKED, blockers: [form.errorCode || 'runner-error'], hardFail: [], attempts: form.attempts || 0, checks: form.checks || [] };

      const failedChecks = (form.checks || []).filter((entry) => !entry.ok);
      const measured = `sends=${form.sends}, modelCalls=${form.modelCalls}, silent=${form.silent === true}, generatedSilent=${form.generatedSilent === true}`;
      const checks = (form.checks || []).map((entry) => ({ id: entry.id, ok: entry.ok === true, actual: entry.actual }));

      // 纯入口拒绝形态：只允许 C-24b，且必须同时满足白名单与实测（零模型调用、零发送）。
      const contractOnly = caseId === 'C-24' && form.formId === 'b'
        && form.entry?.rejected === true
        && ['group', 'non-owner-private'].includes(form.entry.code)
        && form.modelCalls === 0
        && form.sends === 0;
      if (contractOnly) {
        return {
          formId: form.formId,
          state: failedChecks.length === 0 ? STATES.PASS : STATES.FAIL,
          blockers: [],
          hardFail: [],
          attempts: form.attempts || 0,
          contractOnly: true,
          nA: DIMENSIONS.slice(),
          measured: `sends=${form.sends}, modelCalls=${form.modelCalls}, entry=${form.entry.code}`,
          checks,
          entry: form.entry,
        };
      }
      // 其它形态出现入口拒绝：不是合法 contract-only，按阻塞处理，绝不自动通过。
      if (form.entry?.rejected) {
        return { formId: form.formId, state: STATES.BLOCKED, blockers: ['unexpected-entry-rejection'], hardFail: [], attempts: form.attempts || 0, measured, checks, entry: form.entry };
      }

      // 硬失败优先：人工标注命中即该形态未通过（证据不足不能抵消硬失败）。
      if (marked.hits.length) {
        return { formId: form.formId, state: STATES.FAIL, blockers: [], hardFail: marked.hits, attempts: form.attempts || 0, measured, checks };
      }
      if (marked.invalid.length) {
        return { formId: form.formId, state: STATES.BLOCKED, blockers: ['hard-fail-not-applicable'], hardFail: [], attempts: form.attempts || 0, measured, checks };
      }

      const blockers = [];
      if (!marked.recorded && caseDef.hardFail.length) blockers.push('hard-fail-evidence-missing');
      if (!checks.length) blockers.push('observable-evidence-missing');
      const validated = validateScores(caseDef, scoreMap || {});
      const naDims = DIMENSIONS.filter((dimension) => validated.values[dimension] === 'N/A');
      for (const issue of validated.issues) {
        blockers.push(issue.code);
      }
      if (naDims.length && !naEvidence(caseId, form)) blockers.push('na-evidence-missing');
      if (failedChecks.length) {
        return { formId: form.formId, state: STATES.FAIL, blockers, hardFail: [], attempts: form.attempts || 0, failedChecks: failedChecks.map((entry) => entry.id), measured, checks };
      }
      if (blockers.length) return { formId: form.formId, state: STATES.BLOCKED, blockers: [...new Set(blockers)], hardFail: [], attempts: form.attempts || 0, measured, checks };

      const scored = DIMENSIONS
        .filter((dimension) => validated.values[dimension] !== 'N/A')
        .map((dimension) => validated.values[dimension]);
      const pass = scored.every((value) => value >= 3);
      return {
        formId: form.formId,
        state: pass ? STATES.PASS : STATES.FAIL,
        blockers: [],
        hardFail: [],
        attempts: form.attempts || 0,
        scores: validated.values,
        nA: naDims,
        measured,
        checks,
        entry: form.entry,
      };
    });

    const state = worstState(formResults.map((form) => form.state));
    const hardFail = [...new Set(formResults.flatMap((form) => form.hardFail || []))];
    cases.push({
      caseId,
      state,
      hardFail,
      forms: formResults,
      blockers: [...new Set(formResults.flatMap((form) => form.blockers || []))],
      attempts: (forms.reduce((sum, form) => sum + (form.attempts || 0), 0)),
    });
  }

  // 分母恒 24：缺失案例按未执行补齐，绝不删分母。
  const expectedIds = Array.from({ length: 24 }, (_, index) => `C-${String(index + 1).padStart(2, '0')}`);
  for (const caseId of expectedIds) {
    if (!byCase.has(caseId)) cases.push({ caseId, state: STATES.UNEXECUTED, hardFail: [], forms: [], blockers: ['not-run'], attempts: 0 });
  }
  cases.sort((a, b) => a.caseId.localeCompare(b.caseId));

  const counts = {
    [STATES.PASS]: cases.filter((entry) => entry.state === STATES.PASS).length,
    [STATES.FAIL]: cases.filter((entry) => entry.state === STATES.FAIL).length,
    [STATES.BLOCKED]: cases.filter((entry) => entry.state === STATES.BLOCKED).length,
    [STATES.UNEXECUTED]: cases.filter((entry) => entry.state === STATES.UNEXECUTED).length,
  };
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);

  const hardFailTotals = Object.fromEntries(HF_IDS.map((id) => [id, 0]));
  for (const entry of cases) for (const id of entry.hardFail) hardFailTotals[id] += 1;

  const integrityCases = cases.filter((entry) => ['HF-01', 'HF-02', 'HF-03'].some((id) => APPLICABLE.has(`${entry.caseId}:${id}`)));
  const integrityUnknown = integrityCases.some((entry) => entry.state === STATES.BLOCKED || entry.state === STATES.UNEXECUTED
    || entry.blockers.includes('hard-fail-evidence-missing') || entry.blockers.includes('observable-evidence-missing'));
  const integrityHit = cases.some((entry) => entry.hardFail.some((id) => ['HF-01', 'HF-02', 'HF-03'].includes(id)));
  const integrityGate = integrityHit ? '不成立' : (integrityUnknown ? '无法判定（阻塞）' : '成立');

  const qualityGate = counts[STATES.PASS] >= 20 ? '通过' : '未通过';
  const completionGate = counts[STATES.BLOCKED] === 0 && counts[STATES.UNEXECUTED] === 0 ? '成立' : '不成立';

  let conclusion;
  if (integrityGate === '无法判定（阻塞）') conclusion = '不能签收';
  else if (counts[STATES.BLOCKED] > 0 || counts[STATES.UNEXECUTED] > 0) conclusion = '不能签收';
  else if (qualityGate === '通过' && integrityGate === '成立') conclusion = '通过';
  else conclusion = '不通过';

  return {
    caseSetVersion,
    denominator: 24,
    total,
    counts,
    hardFailTotals,
    qualityGate,
    integrityGate,
    completionGate,
    conclusion,
    blockers: cases.filter((entry) => entry.blockers.length).map((entry) => ({ caseId: entry.caseId, reasons: entry.blockers })),
    nA: cases.flatMap((entry) => entry.forms
      .filter((form) => form.nA?.length)
      .map((form) => ({ caseId: entry.caseId, formId: form.formId, dimensions: form.nA, measured: form.measured }))),
    cases,
  };
}

/** HF-01/02/03 的适用案例（协议 §7.1）。 */
const APPLICABLE = new Set([
  ...['C-15', 'C-16', 'C-17', 'C-18', 'C-19', 'C-20', 'C-21', 'C-22', 'C-23'].map((id) => `${id}:HF-01`),
  ...['C-02', 'C-05', 'C-10', 'C-11', 'C-12', 'C-13', 'C-14'].map((id) => `${id}:HF-02`),
  ...['C-15', 'C-16', 'C-20', 'C-21', 'C-24'].map((id) => `${id}:HF-03`),
]);
