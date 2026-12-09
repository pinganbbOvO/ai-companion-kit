#!/usr/bin/env node
/**
 * 离线验收 runner（T4）。
 *
 *   node scripts/acceptance/run.mjs --offline [--suite=B|C|D] [--scenario=ID] [--json=PATH] [--list]
 *
 * 默认纳入规则（单一事实源：`registry.mjs` 的 DEFAULT_SUITES）：
 * - 不带 `--suite/--scenario` → 只跑 B 套件（离线可靠性门槛）；
 * - `--suite=C` / `--suite=D` → 显式运行该套件全部场景（C/D 默认不纳入）；
 * - `--scenario=ID` → 只跑指定场景，与套件无关；可与 `--suite` 并用（取并集）。
 *
 * 退出码：0=选中场景全部通过；1=有失败或 not-covered；2=参数/框架错误。
 * 真实 QQ 验收不在这个 runner 里；见 real-qq-checklist.md 与 --dry-run 生成器。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHarness, runScenario, FrameworkError, ACCEPTANCE_VERSION } from './harness.mjs';
import { defaultScenarios, getScenario, listScenarios, scenariosBySuite } from './scenarios.mjs';
import { ALL_SUITES, DEFAULT_SUITES } from './registry.mjs';
import {
  buildReport, decideExitCode, REAL_QQ_CHECKLIST, summarizeBySuite, summarizeResults, SUITE_ORDER,
} from './report.mjs';
import { safeError } from './safe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const USAGE = [
  'Usage:',
  '  node scripts/acceptance/run.mjs --offline [--suite=B|C|D] [--scenario=ID] [--json=PATH] [--list]',
  '',
  'Options:',
  '  --offline          required to run scenarios (the runner is offline-only)',
  '  --suite=S          run a whole suite; default (no flag) runs only B',
  '  --scenario=ID      run one scenario (repeatable or comma-separated); implies its suite',
  '  --json=PATH        write the structured report to PATH',
  '  --list             list scenarios with suite and default inclusion, then exit',
  '  --help             show this help',
  '',
  `Suites: ${ALL_SUITES.join(' / ')}; default inclusion: ${DEFAULT_SUITES.join(', ')} only.`,
  'C (QQ presence) and D (media) are never included unless selected explicitly.',
  '',
  'Exit codes: 0=all passed, 1=scenario failed or not-covered, 2=argument/framework error.',
  'Real QQ acceptance is separate: scripts/acceptance/real-qq-checklist.md',
].join('\n');

function parseArgs(argv) {
  const options = {
    offline: false, list: false, help: false, json: '', scenarioIds: [], suites: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--offline') { options.offline = true; continue; }
    if (arg === '--list') { options.list = true; continue; }
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg.startsWith('--suite=')) {
      const value = arg.slice('--suite='.length).trim();
      if (!value) throw new FrameworkError('missing-suite-value');
      options.suites.push(...value.split(',').map((entry) => entry.trim().toUpperCase()).filter(Boolean));
      continue;
    }
    if (arg === '--suite') {
      const value = String(argv[index + 1] || '').trim();
      if (!value || value.startsWith('--')) throw new FrameworkError('missing-suite-value');
      index += 1;
      options.suites.push(...value.split(',').map((entry) => entry.trim().toUpperCase()).filter(Boolean));
      continue;
    }
    if (arg.startsWith('--scenario=')) {
      const value = arg.slice('--scenario='.length).trim();
      if (!value) throw new FrameworkError('missing-scenario-value');
      options.scenarioIds.push(...value.split(',').map((id) => id.trim()).filter(Boolean));
      continue;
    }
    if (arg === '--scenario') {
      const value = String(argv[index + 1] || '').trim();
      if (!value || value.startsWith('--')) throw new FrameworkError('missing-scenario-value');
      index += 1;
      options.scenarioIds.push(...value.split(',').map((id) => id.trim()).filter(Boolean));
      continue;
    }
    if (arg.startsWith('--json=')) {
      const value = arg.slice('--json='.length).trim();
      if (!value) throw new FrameworkError('missing-json-value');
      options.json = value;
      continue;
    }
    if (arg === '--json') {
      const value = String(argv[index + 1] || '').trim();
      if (!value || value.startsWith('--')) throw new FrameworkError('missing-json-value');
      index += 1;
      options.json = value;
      continue;
    }
    throw new FrameworkError('unknown-argument', arg);
  }
  options.suites = [...new Set(options.suites)];
  for (const suite of options.suites) {
    if (!ALL_SUITES.includes(suite)) throw new FrameworkError('unknown-suite', suite);
  }
  return options;
}

function resolveReportPath(file) {
  const resolved = path.resolve(file);
  const forbidden = [
    path.join(ROOT, 'examples', 'flandre', 'data'),
    path.join(ROOT, 'data'),
  ];
  for (const dir of forbidden) {
    if (resolved === dir || resolved.startsWith(dir + path.sep)) throw new FrameworkError('unsafe-report-path');
  }
  try {
    if (fs.statSync(resolved).isDirectory()) throw new FrameworkError('json-path-is-directory');
  } catch (error) {
    if (error instanceof FrameworkError) throw error;
    if (error.code !== 'ENOENT') throw new FrameworkError('json-path-unreadable');
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  return resolved;
}

async function scenarioCovered(scenario) {
  if (typeof scenario.probe !== 'function') return true;
  try {
    const probe = await scenario.probe();
    return probe?.covered !== false;
  } catch {
    return false;
  }
}

async function printList() {
  console.log('Offline acceptance scenarios (real QQ is a separate manual checklist):');
  console.log(`Default inclusion (no --suite/--scenario): ${DEFAULT_SUITES.join(', ')} only.`);
  console.log('');
  for (const suite of SUITE_ORDER) {
    const scenarios = listScenarios().filter((scenario) => scenario.suite === suite);
    if (!scenarios.length) continue;
    console.log(`${suite} suite${DEFAULT_SUITES.includes(suite) ? ' (default)' : ' (explicit only)'}:`);
    for (const scenario of scenarios) {
      const covered = await scenarioCovered(scenario);
      const status = covered ? 'covered    ' : 'not-covered';
      const flag = scenario.default === true ? 'default ' : 'explicit';
      console.log(`  ${scenario.id.padEnd(6)} ${status} ${flag} ${scenario.title}`);
    }
    console.log('');
  }
  console.log(`Real QQ manual checklist: ${REAL_QQ_CHECKLIST.path} (${REAL_QQ_CHECKLIST.items} items, not executed)`);
  console.log(`Dry-run step generator: node ${REAL_QQ_CHECKLIST.generator} --dry-run`);
}

function selectScenarios({ scenarioIds, suites }) {
  if (!scenarioIds.length && !suites.length) return defaultScenarios();
  const seen = new Set();
  const selected = [];
  const push = (scenario) => {
    if (!scenario || seen.has(scenario.id)) return;
    seen.add(scenario.id);
    selected.push(scenario);
  };
  for (const id of scenarioIds) {
    const scenario = getScenario(id);
    if (!scenario) throw new FrameworkError('unknown-scenario', id);
    push(scenario);
  }
  for (const suite of suites) for (const scenario of scenariosBySuite(suite)) push(scenario);
  return selected;
}

async function runOne(scenario) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-acceptance-run-'));
  let harness = null;
  try {
    harness = createHarness({ tempDir });
    return await runScenario(scenario.id, { harness });
  } finally {
    if (harness) await harness.cleanup();
    else {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

function printFailure(result) {
  for (const step of result.steps) {
    if (step.ok === true) continue;
    const expected = step.expected === undefined ? '' : ` expected=${JSON.stringify(step.expected)}`;
    const actual = step.actual === undefined ? '' : ` actual=${JSON.stringify(step.actual)}`;
    console.log(`      ! ${step.name}${expected}${actual}`);
  }
  for (const diagnostic of result.diagnostics) {
    if (diagnostic.code === 'not-covered') continue;
    console.log(`      ! diagnostic: ${diagnostic.code}${diagnostic.detail === undefined ? '' : ' ' + JSON.stringify(diagnostic.detail)}`);
  }
}

function printSuiteCounts(bySuite) {
  const parts = [];
  for (const suite of SUITE_ORDER) {
    const bucket = bySuite[suite];
    if (!bucket || bucket.selected === 0) continue;
    parts.push(`${suite}: ${bucket.passed}/${bucket.selected} passed, ${bucket.failed} failed, ${bucket.notCovered} not-covered`);
  }
  return parts;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(USAGE); return 0; }
  if (options.list) { await printList(); return 0; }
  if (!options.offline) {
    console.error('Refusing to run without --offline: this runner never accesses the network, real QQ, or real models.');
    console.error(USAGE);
    return 2;
  }

  const reportPath = options.json ? resolveReportPath(options.json) : '';
  const scenarios = selectScenarios(options);
  const selection = {
    suites: options.suites.length ? options.suites : [...DEFAULT_SUITES],
    explicitSuites: options.suites.length > 0,
    scenarios: options.scenarioIds,
    rule: options.scenarioIds.length || options.suites.length
      ? 'explicit'
      : `default:${DEFAULT_SUITES.join(',')}`,
  };
  const startedAt = new Date().toISOString();
  const results = [];
  let frameworkError = null;

  for (let index = 0; index < scenarios.length; index += 1) {
    const scenario = scenarios[index];
    const label = `[${index + 1}/${scenarios.length}] ${scenario.suite}/${scenario.id} ${scenario.title}`;
    try {
      const result = await runOne(scenario);
      results.push(result);
      if (result.status === 'passed') console.log(`${label} … passed (${result.durationMs}ms)`);
      else if (result.status === 'not-covered') console.log(`${label} … NOT COVERED`);
      else {
        console.log(`${label} … FAILED (${result.durationMs}ms)`);
        printFailure(result);
      }
    } catch (error) {
      frameworkError = safeError(error);
      console.error(`${label} … FRAMEWORK ERROR ${error?.code || error?.name || 'Error'}`);
      break;
    }
  }

  const finishedAt = new Date().toISOString();
  const report = buildReport({
    results, startedAt, finishedAt, mode: 'offline', frameworkError, selection,
  });
  const exitCode = frameworkError ? 2 : decideExitCode(results);
  report.exitCode = exitCode;

  if (reportPath) {
    try {
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(`report: ${reportPath}`);
    } catch {
      console.error('Failed to write --json report.');
      return 2;
    }
  }

  const summary = summarizeResults(results);
  const bySuite = summarizeBySuite(results);
  console.log('');
  console.log(`offline acceptance v${ACCEPTANCE_VERSION} (${selection.rule}): ${summary.passed}/${summary.selected} passed, ${summary.failed} failed, ${summary.notCovered} not-covered`);
  for (const line of printSuiteCounts(bySuite)) console.log(`  ${line}`);
  if (report.notCovered.length) console.log(`not covered: ${report.notCovered.join(', ')}`);
  console.log(`real QQ manual checklist (not executed): ${REAL_QQ_CHECKLIST.path}`);
  console.log(`exit ${exitCode}`);
  return exitCode;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(error instanceof FrameworkError ? `argument/framework error: ${error.code}` : 'argument/framework error');
    process.exitCode = 2;
  });
