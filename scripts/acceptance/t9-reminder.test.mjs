import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ALL_SUITES, DEFAULT_SUITES, defaultScenarios, listScenarios, scenariosBySuite,
} from './registry.mjs';
import './scenarios.mjs';
import { containsMarker } from './safe.mjs';

// B29 / T9 增量：E 套件 = 提醒查询/取消（E-01）+ 需确认工具（E-02）。
// 只保证两件事：
// 1. E 套件是**显式可选**的，且历史 B01–B18 默认矩阵的项数与门槛结论完全不变；
// 2. E-01…E-04 通过真实 runner 端到端跑通，且报告不携带任何合成正文/密钥。

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN = path.join(HERE, 'run.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [RUN, ...args], { encoding: 'utf8', timeout: 120000 });
}

function tempJson(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't9-reminder-test-'));
  return { dir, file: path.join(dir, name), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('registry: E is explicit-only and never leaks into the default B matrix', () => {
  assert.deepEqual([...DEFAULT_SUITES], ['B']);
  assert.ok(ALL_SUITES.includes('E'), 'E 套件已登记');
  assert.deepEqual(scenariosBySuite('E').map((scenario) => scenario.id), ['E-01', 'E-02', 'E-03', 'E-04']);
  const defaults = defaultScenarios();
  assert.deepEqual([...new Set(defaults.map((scenario) => scenario.suite))], ['B']);
  assert.equal(defaults.some((scenario) => scenario.id === 'E-01'), false);
  assert.equal(defaults.some((scenario) => scenario.id === 'E-02'), false);
  assert.equal(defaults.some((scenario) => scenario.id === 'E-03'), false);
  assert.equal(defaults.some((scenario) => scenario.id === 'E-04'), false);
  // 历史 C 套件成员与项数不受影响；D 套件是 D-01/D-03/D-04/D-05（离线桩）+ D-02（not-covered）。
  assert.deepEqual(scenariosBySuite('C').map((scenario) => scenario.id), ['C-03', 'C-04', 'C-06', 'C-07', 'C-08', 'C-09']);
  assert.deepEqual(scenariosBySuite('D').map((scenario) => scenario.id), ['D-01', 'D-02', 'D-03', 'D-04', 'D-05']);
  assert.equal(scenariosBySuite('B').length, 18, 'B01–B18 仍是 18 项');
  // 全场 id 唯一。
  const ids = listScenarios().map((scenario) => scenario.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('default --offline still selected exactly 18 B scenarios (E 不混入)', () => {
  const json = tempJson('default.json');
  try {
    const result = runCli(['--offline', `--json=${json.file}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(fs.readFileSync(json.file, 'utf8'));
    assert.equal(report.totals.selected, 18);
    assert.equal(report.totals.passed, 18);
    assert.ok(report.scenarios.every((scenario) => scenario.suite === 'B'));
    assert.equal(report.scenarios.some((scenario) => scenario.id === 'E-01'), false);
    assert.equal(report.scenarios.some((scenario) => scenario.id === 'E-02'), false);
    assert.equal(report.scenarios.some((scenario) => scenario.id === 'E-03'), false);
    assert.equal(report.scenarios.some((scenario) => scenario.id === 'E-04'), false);
    // E 套件有独立桶，但默认不纳入：selected=0。
    assert.equal(report.bySuite.E.selected, 0);
    assert.equal(report.bySuite.E.passed, 0);
  } finally {
    json.cleanup();
  }
});

test('--list shows E as an explicit-only suite with E-01…E-04', () => {
  const result = runCli(['--offline', '--list']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /E suite \(explicit only\):/);
  assert.match(result.stdout, /E-01\s+covered\s+explicit/);
  assert.match(result.stdout, /E-02\s+covered\s+explicit/);
  assert.match(result.stdout, /E-03\s+covered\s+explicit/);
  assert.match(result.stdout, /E-04\s+covered\s+explicit/);
  // 历史默认矩阵不退化。
  assert.match(result.stdout, /B-18\s+covered\s+default/);
});

test('E-01 runs end-to-end via the runner and is reported as passed', () => {
  const json = tempJson('e01.json');
  try {
    const result = runCli(['--offline', '--scenario=E-01', `--json=${json.file}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const raw = fs.readFileSync(json.file, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);

    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'E-01');
    assert.equal(scenario.suite, 'E', 'E 套件按 SUITE_ORDER 归到 E 桶，不再落 other');
    assert.equal(scenario.status, 'passed');
    assert.ok(Array.isArray(scenario.steps) && scenario.steps.length >= 15);
    assert.equal(scenario.steps.every((step) => step.ok === true), true);

    // 关键步骤必须真的跑到：查询精确 ID/作用域 + 跨作用域 not-found + 取消落盘 + 重启不复活/不投递。
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'loop-built-through-factory',
      'list-scoped-count', 'list-has-exact-id', 'list-no-other-user', 'list-no-other-kind',
      'cross-scope-not-found', 'cancel-ok-exact-id', 'cancel-persisted', 'cancel-leaves-other-queued',
      'restart-keeps-key', 'restart-same-path',
      'restart-not-revived', 'restart-keeps-canceled', 'restart-listed-as-canceled',
      'restart-no-delivery', 'never-delivered-canceled-task',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }

    // 报告只留标量事实：所有合成正文/标题不得出现在报告里。
    assert.deepEqual(containsMarker(raw, ['合成甲', '合成乙', '合成丙', '合成来源', '合成甲正文', '合成丙正文']), []);
  } finally {
    json.cleanup();
  }
});

test('E-02 runs the confirmation gate end-to-end and is reported as passed', () => {
  const json = tempJson('e02.json');
  try {
    const result = runCli(['--offline', '--scenario=E-02', `--json=${json.file}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const raw = fs.readFileSync(json.file, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);

    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'E-02');
    assert.equal(scenario.suite, 'E');
    assert.equal(scenario.status, 'passed');
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'tool-registered', 'pending-call-blocked', 'pending-call-no-side-effect',
      'pending-call-not-started', 'pending-visible', 'denied-resolved',
      'denied-call-blocked', 'denied-call-no-side-effect', 'denied-retry-blocked',
      'denied-retry-no-side-effect', 'denied-pending-cleared', 'approved-resolved',
      'approved-call-ok', 'approved-executes-once', 'approved-audit-completed',
      'approved-retry-blocked', 'approved-retry-no-second-execution',
      'approved-pending-cleared', 'audit-count-five', 'audit-args-scalar',
      'audit-no-body-or-secret', 'broker-audit-actions',
      'no-product-send', 'no-model-request', 'no-harness-memory-write',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'offline-fake-tool-only'));
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'confirmation-contract'));
    const artifact = scenario.artifacts.find((entry) => entry.kind === 'e02-confirmation');
    assert.ok(artifact, '缺少 e02-confirmation 证据');
    assert.equal(artifact.value.tool, 'demo.confirmed');
    assert.equal(artifact.value.risk, 'confirm');
    assert.equal(artifact.value.requiresConfirmation, true);
    assert.equal(artifact.value.sideEffect, true);
    assert.equal(artifact.value.executeCalls, 1);
    assert.equal(artifact.value.pendingCallCode, 'confirmation-required');
    assert.equal(artifact.value.pendingAuditExecution, 'not-started');
    assert.equal(artifact.value.deniedCode, 'confirmation-denied');
    assert.equal(artifact.value.deniedRetryCode, 'confirmation-denied');
    assert.equal(artifact.value.deniedSideEffects, 0);
    assert.equal(artifact.value.approvedOk, true);
    assert.equal(artifact.value.approvedAuditOutcome, 'ok');
    assert.equal(artifact.value.approvedAuditExecution, 'completed');
    assert.equal(artifact.value.approvedRetryCode, 'confirmation-consumed');
    assert.equal(artifact.value.approvedRetryExecution, 'not-started');
    assert.equal(artifact.value.auditEntries, 5);
    assert.equal(artifact.value.auditArgsScalar, true);
    assert.equal(artifact.value.markerLeaked, false);
    assert.equal(artifact.value.brokerAuditActions, 'request,denied,request,approved,consume');
    assert.equal(artifact.value.pendingAfterDenied, 0);
    assert.equal(artifact.value.pendingAfterApproved, 0);
    // 报告只留标量事实，不携带合成正文或密钥。
    assert.deepEqual(containsMarker(raw, ['SYNTHETIC-E02-TOOL-BODY-MUST-NOT-LEAK', 'SYNTHETIC-E02-SECRET-MUST-NOT-LEAK']), []);
  } finally {
    json.cleanup();
  }
});

test('E-03 runs the timeout gate end-to-end and is reported as passed', () => {
  const json = tempJson('e03.json');
  try {
    const result = runCli(['--offline', '--scenario=E-03', `--json=${json.file}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const raw = fs.readFileSync(json.file, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);

    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'E-03');
    assert.equal(scenario.suite, 'E');
    assert.equal(scenario.status, 'passed');
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'readonly-timeout-structured', 'readonly-timeout-not-completed',
      'readonly-timeout-abort-observed', 'side-timeout-structured',
      'side-timeout-possibly-executed', 'side-timeout-abort-observed',
      'timeout-no-auto-retry', 'timeout-audit-args-scalar', 'timeout-audit-no-body',
      'no-product-send', 'no-model-request', 'no-harness-memory-write',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'offline-fake-tool-only'));
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'timeout-registry-report-only'));
    const artifact = scenario.artifacts.find((entry) => entry.kind === 'e03-timeout');
    assert.ok(artifact, '缺少 e03-timeout 证据');
    assert.equal(artifact.value.readonly.code, 'timeout');
    assert.equal(artifact.value.readonly.outcome, 'timeout');
    assert.equal(artifact.value.readonly.execution, 'not-completed');
    assert.equal(artifact.value.readonly.retryable, true);
    assert.equal(artifact.value.readonly.started, 1);
    assert.equal(artifact.value.readonly.aborted, 1);
    assert.equal(artifact.value.sideEffect.code, 'timeout');
    assert.equal(artifact.value.sideEffect.outcome, 'unknown');
    assert.equal(artifact.value.sideEffect.execution, 'possibly-executed');
    assert.equal(artifact.value.sideEffect.retryable, false);
    assert.equal(artifact.value.sideEffect.started, 1);
    assert.equal(artifact.value.sideEffect.aborted, 1);
    assert.equal(artifact.value.auditEntries, 2);
    assert.equal(artifact.value.auditArgsScalar, true);
    assert.equal(artifact.value.markerLeaked, false);
    assert.deepEqual(containsMarker(raw, ['SYNTHETIC-E03-TOOL-BODY-MUST-NOT-LEAK']), []);
  } finally {
    json.cleanup();
  }
});

test('E-04 rejects unknown tools end-to-end and is reported as passed', () => {
  const json = tempJson('e04.json');
  try {
    const result = runCli(['--offline', '--scenario=E-04', `--json=${json.file}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const raw = fs.readFileSync(json.file, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);

    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'E-04');
    assert.equal(scenario.suite, 'E');
    assert.equal(scenario.status, 'passed');
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'unknown-tool-rejected', 'unknown-tool-outcome', 'unknown-tool-not-started',
      'unknown-tool-not-retryable', 'unknown-tool-no-risk', 'unknown-tool-no-args',
      'unknown-tool-no-execution', 'unknown-tool-audit-count-one',
      'unknown-tool-audit-no-body', 'registered-tool-untouched',
      'no-product-send', 'no-model-request', 'no-harness-memory-write',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'offline-fake-tool-only'));
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'unknown-tool-contract'));
    const artifact = scenario.artifacts.find((entry) => entry.kind === 'e04-unknown-tool');
    assert.ok(artifact, '缺少 e04-unknown-tool 证据');
    assert.equal(artifact.value.code, 'unknown-tool');
    assert.equal(artifact.value.outcome, 'error');
    assert.equal(artifact.value.execution, 'not-started');
    assert.equal(artifact.value.retryable, false);
    assert.equal(artifact.value.risk, null);
    assert.equal(artifact.value.sideEffect, false);
    assert.equal(artifact.value.argsCount, 0);
    assert.equal(artifact.value.argsDigest, 'unavailable');
    assert.equal(artifact.value.executeCalls, 0);
    assert.equal(artifact.value.auditEntries, 1);
    assert.equal(artifact.value.markerLeaked, false);
    assert.deepEqual(artifact.value.registeredTools, ['demo.present']);
    assert.deepEqual(containsMarker(raw, ['SYNTHETIC-E04-UNKNOWN-TOOL-BODY-MUST-NOT-LEAK']), []);
  } finally {
    json.cleanup();
  }
});

test('--suite=E selects exactly the E-01…E-04 scenarios', () => {
  const json = tempJson('suite-e.json');
  try {
    const result = runCli(['--offline', '--suite=E', `--json=${json.file}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(fs.readFileSync(json.file, 'utf8'));
    assert.deepEqual(report.scenarios.map((scenario) => scenario.id), ['E-01', 'E-02', 'E-03', 'E-04']);
    assert.equal(report.totals.selected, 4);
    assert.equal(report.totals.passed, 4);
    // 分套件计数：E 在 bySuite.E 单独计，B/C/D 全为 0。
    assert.equal(report.bySuite.E.selected, 4);
    assert.equal(report.bySuite.E.passed, 4);
    assert.equal(report.bySuite.B.selected, 0);
    assert.equal(report.bySuite.C.selected, 0);
    assert.equal(report.bySuite.D.selected, 0);
  } finally {
    json.cleanup();
  }
});
