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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN = path.join(HERE, 'run.mjs');
const CHECKLIST = path.join(HERE, 'real-qq-checklist.mjs');

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [RUN, ...args], { encoding: 'utf8', timeout: 240000, ...options });
}

function tempDir(prefix = 'acceptance-matrix-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readReport(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ── 默认纳入规则 ─────────────────────────────────────────────────────

test('registry: only B is included by default; C and D are explicit-only', () => {
  assert.deepEqual(DEFAULT_SUITES, ['B']);
  assert.ok(ALL_SUITES.includes('C') && ALL_SUITES.includes('D'));
  const defaults = defaultScenarios();
  assert.ok(defaults.length > 0);
  assert.deepEqual([...new Set(defaults.map((scenario) => scenario.suite))], ['B']);
  assert.equal(defaults.some((scenario) => scenario.id.startsWith('C-')), false);
  assert.equal(defaults.some((scenario) => scenario.id.startsWith('D-')), false);
  assert.deepEqual(scenariosBySuite('C').map((scenario) => scenario.id), ['C-03', 'C-04', 'C-06', 'C-07', 'C-08', 'C-09']);
  assert.deepEqual(scenariosBySuite('D').map((scenario) => scenario.id), ['D-01', 'D-02', 'D-03', 'D-04', 'D-05']);
});

test('registry: every scenario id is unique and has a known suite', () => {
  const ids = listScenarios().map((scenario) => scenario.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const scenario of listScenarios()) {
    assert.ok(ALL_SUITES.includes(scenario.suite), scenario.id);
    assert.equal(typeof scenario.title, 'string');
    assert.equal(typeof scenario.run, 'function');
  }
});

test('--list marks B as default and C/D as explicit-only', () => {
  const result = runCli(['--offline', '--list']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Default inclusion \(no --suite\/--scenario\): B only\./);
  assert.match(result.stdout, /C suite \(explicit only\)/);
  assert.match(result.stdout, /C-03\s+covered\s+explicit/);
  assert.match(result.stdout, /C-04\s+covered\s+explicit/);
  assert.match(result.stdout, /B-18\s+covered\s+default/);
  assert.match(result.stdout, /D-02\s+not-covered\s+explicit/);
  assert.match(result.stdout, /D-01\s+covered\s+explicit/);
  assert.match(result.stdout, /D-03\s+covered\s+explicit/);
  assert.match(result.stdout, /D-04\s+covered\s+explicit/);
  assert.match(result.stdout, /D-05\s+covered\s+explicit/);
  assert.match(result.stdout, /real-qq-checklist\.mjs --dry-run/);
});

// ── 默认运行只含 B，且 B-18 不退化 ───────────────────────────────────

test('default --offline run selects exactly the B suite and reports per-suite counts', () => {
  const dir = tempDir();
  const json = path.join(dir, 'default.json');
  try {
    const result = runCli(['--offline', `--json=${json}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = readReport(json);
    assert.equal(report.schemaVersion, 2);
    assert.equal(report.selection.rule, 'default:B');
    assert.equal(report.selection.explicitSuites, false);
    assert.equal(report.totals.selected, 18);
    assert.equal(report.totals.failed, 0);
    assert.equal(report.totals.notCovered, 0);
    assert.equal(report.bySuite.B.selected, 18);
    assert.equal(report.bySuite.B.passed, 18);
    assert.equal(report.bySuite.C.selected, 0);
    assert.equal(report.bySuite.D.selected, 0);
    assert.equal(report.exitCode, 0);
    assert.ok(report.scenarios.every((scenario) => scenario.suite === 'B'));
    const b18 = report.scenarios.find((scenario) => scenario.id === 'B-18');
    assert.ok(b18, 'B-18 must stay in the default matrix');
    assert.equal(b18.status, 'passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── C 套件单独运行 ──────────────────────────────────────────────────

test('--suite=C runs only C scenarios and keeps B untouched', () => {
  const dir = tempDir();
  const json = path.join(dir, 'c.json');
  try {
    const result = runCli(['--offline', '--suite=C', `--json=${json}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = readReport(json);
    assert.equal(report.selection.rule, 'explicit');
    assert.deepEqual(report.selection.suites, ['C']);
    assert.equal(report.totals.selected, 6);
    assert.equal(report.totals.passed, 6);
    assert.equal(report.bySuite.C.passed, 6);
    assert.equal(report.bySuite.B.selected, 0);
    const ids = report.scenarios.map((scenario) => scenario.id);
    assert.deepEqual(ids, ['C-03', 'C-04', 'C-06', 'C-07', 'C-08', 'C-09']);
    assert.ok(report.scenarios.every((scenario) => scenario.suite === 'C'));
    const combined = JSON.stringify(report);
    // 场景里用的是合成文案；报告不得带上这些原话。
    assert.deepEqual(containsMarker(combined, ['合成提醒', '合成：正文不该落盘', '休息一下', '合成昵称']), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C-04 (sent/accepted) and C-06 (restart quota) pass individually', () => {
  for (const id of ['C-04', 'C-06']) {
    const result = runCli(['--offline', `--scenario=${id}`]);
    assert.equal(result.status, 0, `${id}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, new RegExp(`${id.replace('-', '-')} .*passed`));
  }
});

test('C-07 quietHours and C-08 stale intent pass individually', () => {
  for (const id of ['C-07', 'C-08']) {
    const result = runCli(['--offline', `--scenario=${id}`]);
    assert.equal(result.status, 0, `${id}: ${result.stdout}${result.stderr}`);
  }
});

// ── 报告按套件分别计数 ──────────────────────────────────────────────

test('mixed explicit selection reports B/C/D counters separately and D stays not-covered', () => {
  const dir = tempDir();
  const json = path.join(dir, 'mixed.json');
  try {
    const result = runCli(['--offline', '--scenario=B-18,C-04,D-02', `--json=${json}`]);
    assert.equal(result.status, 1, 'a not-covered scenario must not exit 0');
    const report = readReport(json);
    assert.equal(report.bySuite.B.selected, 1);
    assert.equal(report.bySuite.B.passed, 1);
    assert.equal(report.bySuite.C.selected, 1);
    assert.equal(report.bySuite.C.passed, 1);
    assert.equal(report.bySuite.D.selected, 1);
    assert.equal(report.bySuite.D.notCovered, 1);
    assert.equal(report.bySuite.D.passed, 0);
    assert.deepEqual(report.notCovered, ['D-02']);
    assert.equal(report.exitCode, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown suite and unknown scenario are argument errors (exit 2)', () => {
  const badSuite = runCli(['--offline', '--suite=NOPE']);
  assert.equal(badSuite.status, 2);
  const badScenario = runCli(['--offline', '--scenario=C-99']);
  assert.equal(badScenario.status, 2);
});

test('D-01 offline ASR success passes individually and keeps transcript/metadata observable', () => {
  const dir = tempDir();
  const json = path.join(dir, 'd01.json');
  try {
    const result = runCli(['--offline', '--scenario=D-01', `--json=${json}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = readReport(json);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);
    assert.equal(report.bySuite.D.passed, 1);
    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'D-01');
    assert.equal(scenario.status, 'passed');
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'offline-asr-stub', 'transcript-ok', 'transcript-text-visible',
      'transcript-confidence', 'transcript-language', 'transcript-provider-is-stub',
      'metadata-kind-mime', 'metadata-size-duration', 'metadata-ref-preserved',
      'temporary-audio-deleted', 'no-temporary-artifact',
      'store-audit-put-delete', 'store-audit-no-body',
      'no-memory-port-no-write', 'no-product-send', 'no-model-request',
      'no-harness-memory-write',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'offline-stub-only'));
    const artifact = scenario.artifacts.find((entry) => entry.kind === 'd01-transcript');
    assert.ok(artifact, '缺少 d01-transcript 证据');
    assert.equal(artifact.value.provider, 'offline-asr-stub');
    assert.equal(artifact.value.offline, true);
    assert.equal(artifact.value.ok, true);
    assert.equal(artifact.value.confidence, 0.92);
    assert.equal(artifact.value.language, 'zh');
    assert.equal(artifact.value.metadataKind, 'audio');
    assert.equal(artifact.value.metadataMime, 'audio/ogg');
    assert.equal(artifact.value.metadataRefPreserved, true);
    assert.equal(artifact.value.temporaryDeleted, true);
    assert.equal(artifact.value.storedArtifacts, 0);
    assert.equal(artifact.value.memoryEligible, true);
    assert.equal(artifact.value.memoryWritten, false);
    assert.equal(artifact.value.memoryReason, 'memory-port-missing');
    // 报告只留标量事实，不携带合成转写正文或原始音频字节。
    assert.deepEqual(containsMarker(JSON.stringify(report), ['合成：今天有点累', 'synthetic-offline-asr-input']), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D-03 offline TTS fallback passes individually and is reported as an offline stub', () => {
  const dir = tempDir();
  const json = path.join(dir, 'd03.json');
  try {
    const result = runCli(['--offline', '--scenario=D-03', `--json=${json}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = readReport(json);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);
    assert.equal(report.bySuite.D.passed, 1);
    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'D-03');
    assert.equal(scenario.status, 'passed');
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'offline-tts-stub', 'structured-failure', 'text-fallback-preserved',
      'no-fake-audio-ref', 'no-audio-artifact',
      'timeout-structured', 'timeout-keeps-text', 'timeout-no-audio',
      'no-product-send', 'no-model-request',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'offline-stub-only'));
    const artifact = scenario.artifacts.find((entry) => entry.kind === 'd03-fallback');
    assert.ok(artifact, '缺少 d03-fallback 证据');
    assert.equal(artifact.value.provider, 'offline-tts-stub');
    assert.equal(artifact.value.offline, true);
    assert.equal(artifact.value.errorCode, 'tts-failed');
    assert.equal(artifact.value.audioRef, null);
    assert.equal(artifact.value.storedArtifacts, 0);
    assert.equal(artifact.value.timeoutErrorCode, 'timeout');
    // 报告只留标量事实，不携带合成正文。
    assert.deepEqual(containsMarker(JSON.stringify(report), ['合成：这条文字回复不能丢', '合成：超时也要保留文字']), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D-04 low-confidence ASR does not write memory until confirmed', () => {
  const dir = tempDir();
  const json = path.join(dir, 'd04.json');
  try {
    const result = runCli(['--offline', '--scenario=D-04', `--json=${json}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = readReport(json);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);
    assert.equal(report.bySuite.D.passed, 1);
    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'D-04');
    assert.equal(scenario.status, 'passed');
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'offline-asr-stub', 'low-confidence-below-threshold',
      'unconfirmed-ok', 'unconfirmed-confidence', 'unconfirmed-not-eligible',
      'unconfirmed-not-written', 'unconfirmed-reason', 'unconfirmed-no-memory-call',
      'confirmed-ok', 'confirmed-eligible', 'confirmed-written', 'confirmed-reason',
      'confirmed-one-memory-call', 'confirmed-payload-source',
      'confirmed-payload-confidence', 'confirmed-payload-text-visible',
      'no-harness-memory-write', 'no-product-send', 'no-model-request',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'offline-stub-only'));
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'low-confidence-needs-confirmation'));
    const artifact = scenario.artifacts.find((entry) => entry.kind === 'd04-low-confidence');
    assert.ok(artifact, '缺少 d04-low-confidence 证据');
    assert.equal(artifact.value.provider, 'offline-asr-stub');
    assert.equal(artifact.value.offline, true);
    assert.equal(artifact.value.minConfidence, 0.6);
    assert.equal(artifact.value.lowConfidence, 0.2);
    assert.equal(artifact.value.unconfirmedEligible, false);
    assert.equal(artifact.value.unconfirmedWritten, false);
    assert.equal(artifact.value.unconfirmedReason, 'low-confidence-needs-confirmation');
    assert.equal(artifact.value.unconfirmedMemoryCalls, 0);
    assert.equal(artifact.value.confirmedEligible, true);
    assert.equal(artifact.value.confirmedWritten, true);
    assert.equal(artifact.value.confirmedReason, 'written');
    assert.equal(artifact.value.confirmedMemoryCalls, 1);
    assert.equal(artifact.value.payloadSource, 'asr');
    assert.equal(artifact.value.payloadConfidence, 0.2);
    assert.equal(artifact.value.harnessMemoryTurns, 0);
    // 报告只留标量事实，不携带合成转写正文。
    assert.deepEqual(containsMarker(JSON.stringify(report), ['合成：听不太清']), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D-05 attachment metadata is provider-required and never echoes synthetic content', () => {
  const dir = tempDir();
  const json = path.join(dir, 'd05.json');
  try {
    const result = runCli(['--offline', '--scenario=D-05', `--json=${json}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = readReport(json);
    assert.equal(report.totals.selected, 1);
    assert.equal(report.totals.passed, 1);
    assert.equal(report.totals.notCovered, 0);
    assert.equal(report.bySuite.D.passed, 1);
    const [scenario] = report.scenarios;
    assert.equal(scenario.id, 'D-05');
    assert.equal(scenario.status, 'passed');
    const byName = new Map(scenario.steps.map((step) => [step.name, step.ok]));
    for (const name of [
      'image-provider-required', 'image-metadata-kind-mime', 'image-size-preserved',
      'image-ref-preserved', 'image-capability-off', 'image-provider-decision-u2',
      'image-content-not-echoed',
      'file-provider-required', 'file-metadata-kind-mime', 'file-size-preserved',
      'file-ref-preserved', 'file-capability-off', 'file-provider-decision-u2',
      'file-content-not-echoed',
      'audio-handoff', 'audio-metadata-kind-mime', 'audio-ref-preserved',
      'audio-not-provider-required', 'audio-content-not-echoed',
      'no-product-send', 'no-model-request', 'no-harness-memory-write',
    ]) {
      assert.equal(byName.get(name), true, `步骤缺失或未通过：${name}`);
    }
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'provider-required-boundary'));
    assert.ok(scenario.diagnostics.some((entry) => entry.code === 'audio-handoff'));
    const artifact = scenario.artifacts.find((entry) => entry.kind === 'd05-attachments');
    assert.ok(artifact, '缺少 d05-attachments 证据');
    assert.equal(artifact.value.markerLeaked, false);
    assert.equal(artifact.value.image.kind, 'image');
    assert.equal(artifact.value.image.mime, 'image/png');
    assert.equal(artifact.value.image.supported, false);
    assert.equal(artifact.value.image.reason, 'provider-required');
    assert.equal(artifact.value.image.vision, false);
    assert.equal(artifact.value.image.contentParsing, false);
    assert.equal(artifact.value.image.capability, 'image-input');
    assert.equal(artifact.value.image.requiresUserDecision, 'U2');
    assert.equal(artifact.value.image.refPreserved, true);
    assert.equal(artifact.value.file.kind, 'file');
    assert.equal(artifact.value.file.mime, 'application/pdf');
    assert.equal(artifact.value.file.supported, false);
    assert.equal(artifact.value.file.reason, 'provider-required');
    assert.equal(artifact.value.file.capability, 'file-input');
    assert.equal(artifact.value.file.requiresUserDecision, 'U2');
    assert.equal(artifact.value.audio.kind, 'audio');
    assert.equal(artifact.value.audio.reason, 'use-audio-pipeline');
    assert.equal(artifact.value.audio.supported, false);
    assert.equal(artifact.value.audio.providerRequired, null);
    // 报告只留标量事实，不携带合成 content marker。
    assert.deepEqual(containsMarker(JSON.stringify(report), ['SYNTHETIC-ATTACHMENT-CONTENT-MUST-NOT-LEAK']), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D-only explicit run keeps D-02 not-covered while D-01/D-03/D-04/D-05 pass (exit 1)', () => {
  const dir = tempDir();
  const json = path.join(dir, 'd.json');
  try {
    const result = runCli(['--offline', '--suite=D', `--json=${json}`]);
    assert.equal(result.status, 1);
    const report = readReport(json);
    assert.equal(report.bySuite.D.selected, 5);
    assert.equal(report.bySuite.D.passed, 4);
    assert.equal(report.bySuite.D.notCovered, 1);
    assert.deepEqual(report.notCovered, ['D-02']);
    assert.equal(report.totals.passed, 4);
    assert.equal(report.scenarios.find((scenario) => scenario.id === 'D-01')?.status, 'passed');
    assert.equal(report.scenarios.find((scenario) => scenario.id === 'D-02')?.status, 'not-covered');
    assert.equal(report.scenarios.find((scenario) => scenario.id === 'D-03')?.status, 'passed');
    assert.equal(report.scenarios.find((scenario) => scenario.id === 'D-04')?.status, 'passed');
    assert.equal(report.scenarios.find((scenario) => scenario.id === 'D-05')?.status, 'passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 真实 QQ 步骤生成器（dry-run）─────────────────────────────────────

function runChecklist(args, options = {}) {
  return spawnSync(process.execPath, [CHECKLIST, ...args], { encoding: 'utf8', timeout: 60000, ...options });
}

test('checklist --dry-run exits 0 and only produces synthetic steps', () => {
  const result = runChecklist(['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /不会发送任何消息/);
  assert.match(result.stdout, /executed=false/);
  assert.match(result.stdout, /S-01/);
  assert.match(result.stdout, /R-12/);
  for (const marker of ['不收原话', '不读取 qq.config.local.json', '不连接 OneBot']) {
    assert.match(result.stdout, new RegExp(marker));
  }
});

test('checklist dry-run ignores local config and makes no network/client imports', () => {
  const dir = tempDir('checklist-safe-');
  try {
    // 放一个「如果被读取就会暴露」的假本地配置；生成器必须完全忽略它。
    fs.writeFileSync(path.join(dir, 'qq.config.local.json'), JSON.stringify({ ownerIds: ['poison-marker-owner'] }), 'utf8');
    const result = runChecklist(['--dry-run'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('poison-marker-owner'), false);
    // 生成器源码不得引用 OneBot/网络/本地配置读取。
    const source = fs.readFileSync(CHECKLIST, 'utf8');
    for (const forbidden of ['qq.config.local.json\')', 'new OneBot', 'WebSocket', 'node:net', 'node:http', 'node:https']) {
      assert.equal(source.includes(forbidden), false, forbidden);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checklist refuses to run without --dry-run/--list and refuses data/ output', () => {
  const missing = runChecklist([]);
  assert.equal(missing.status, 2);
  const noDryRun = runChecklist(['--json=' + path.join(os.tmpdir(), 'x.json')]);
  assert.equal(noDryRun.status, 2);
  const unsafe = runChecklist(['--dry-run', `--json=${path.join(HERE, '..', '..', 'examples', 'flandre', 'data', 'plan.json')}`]);
  assert.equal(unsafe.status, 2);
});

test('checklist --dry-run --json writes a plan with 12 steps and no execution', () => {
  const dir = tempDir('checklist-plan-');
  const file = path.join(dir, 'plan.json');
  try {
    const result = runChecklist(['--dry-run', `--json=${file}`]);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(plan.mode, 'dry-run');
    assert.equal(plan.executed, false);
    assert.equal(plan.sendsMessages, false);
    assert.equal(plan.readsLocalConfig, false);
    assert.equal(plan.network, false);
    assert.equal(plan.steps.length, 12);
    assert.deepEqual(plan.steps.map((step) => step.id), plan.steps.map((_, index) => `R-${String(index + 1).padStart(2, '0')}`));
    assert.ok(plan.recordFields.every((field) => field.key && field.hint));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
