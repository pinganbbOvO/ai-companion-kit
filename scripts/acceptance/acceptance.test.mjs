import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { decideExitCode } from './report.mjs';
import { sanitizeValue, safeLabel, containsMarker } from './safe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN = path.join(HERE, 'run.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [RUN, ...args], { encoding: 'utf8', timeout: 120000 });
}

function tempJson(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-test-'));
  return { dir, file: path.join(dir, name), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('--list exits 0 and shows B-01/B-18 plus the manual checklist', () => {
  const result = runCli(['--list']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /B-01/);
  assert.match(result.stdout, /B-18/);
  assert.match(result.stdout, /D-02\s+not-covered/);
  assert.match(result.stdout, /real-qq-checklist\.md/);
});

test('refuses to run without --offline (exit 2)', () => {
  const result = runCli([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--offline/);
});

test('unknown scenario is an argument error (exit 2)', () => {
  const result = runCli(['--offline', '--scenario=NOPE-99']);
  assert.equal(result.status, 2);
});

test('explicit not-covered scenario exits 1 and is never reported as passed', () => {
  const json = tempJson('d02.json');
  try {
    const result = runCli(['--offline', '--scenario=D-02', `--json=${json.file}`]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(fs.readFileSync(json.file, 'utf8'));
    assert.equal(report.scenarios.length, 1);
    assert.equal(report.scenarios[0].status, 'not-covered');
    assert.equal(report.scenarios[0].ok, false);
    assert.equal(report.totals.notCovered, 1);
    assert.equal(report.exitCode, 1);
  } finally {
    json.cleanup();
  }
});

test('full offline matrix passes and the report contains no reply/memory body', () => {
  const json = tempJson('full.json');
  try {
    const result = runCli(['--offline', `--json=${json.file}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const raw = fs.readFileSync(json.file, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.totals.selected, 18);
    assert.equal(report.totals.passed, 18);
    assert.equal(report.totals.failed, 0);
    assert.equal(report.totals.notCovered, 0);
    assert.equal(report.exitCode, 0);
    assert.equal(report.realQqManualChecklist.executed, false);
    const markers = ['你好呀，我在呢。', '辛苦啦', '第一句话说得长一点', '团子', '喜欢猫', '喜欢狗', '关火', '带伞'];
    assert.deepEqual(containsMarker(raw, markers), []);
    for (const scenario of report.scenarios) {
      assert.ok(Array.isArray(scenario.steps));
      assert.ok(Array.isArray(scenario.artifacts));
      assert.equal(typeof scenario.facts, 'object');
    }
  } finally {
    json.cleanup();
  }
});

test('exit code rules: not-covered is not a pass; framework error is 2', () => {
  assert.equal(decideExitCode([{ status: 'passed' }]), 0);
  assert.equal(decideExitCode([{ status: 'passed' }, { status: 'not-covered' }]), 1);
  assert.equal(decideExitCode([{ status: 'failed' }]), 1);
  assert.equal(decideExitCode([{ status: 'passed' }], { frameworkError: true }), 2);
  assert.equal(decideExitCode([]), 2);
});

test('report sanitizer drops body fields and truncates/redacts strings', () => {
  const sanitized = sanitizeValue({
    text: 'secret reply',
    reply: 'secret reply',
    message: 'secret',
    status: 'sent',
    nested: { prompt: 'secret', count: 2 },
  });
  assert.equal(sanitized.text, undefined);
  assert.equal(sanitized.reply, undefined);
  assert.equal(sanitized.message, undefined);
  assert.equal(sanitized.status, 'sent');
  assert.equal(sanitized.nested.prompt, undefined);
  assert.equal(sanitized.nested.count, 2);
  assert.equal(safeLabel('sk-' + 'a'.repeat(30)), '[redacted-key]');
  assert.match(safeLabel('长'.repeat(20)), /^\[redacted-cjk:/);
  assert.equal(safeLabel('sent'), 'sent');
});
