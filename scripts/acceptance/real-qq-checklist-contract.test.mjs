import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKLIST = path.join(HERE, 'real-qq-checklist.mjs');
const CHECKLIST_DOC = path.join(HERE, 'real-qq-checklist.md');
const RUNBOOK = path.join(HERE, '..', '..', 'docs', 'runbooks', 'flandre-t9-acceptance.md');

const RECORD_KEYS = [
  'input_synthetic_id',
  'visible_reply_summary',
  'tool_calls',
  'task_status',
  'memory_change',
  'delivery_receipt',
  'expected_vs_actual',
  'observed_at',
];

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CHECKLIST, ...args], { encoding: 'utf8', timeout: 60000, ...options });
}

function tempDir(prefix = 'real-qq-checklist-contract-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readPlan(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function stepById(plan, id) {
  const step = plan.steps.find((entry) => entry.id === id);
  assert.ok(step, `missing ${id}`);
  return step;
}

function docRow(doc, id) {
  const line = doc.split(/\r?\n/).find((entry) => entry.startsWith(`| ${id} |`));
  assert.ok(line, `missing markdown row ${id}`);
  return line;
}

test('dry-run JSON keeps 12 steps, IDs and record fields', () => {
  const dir = tempDir();
  const file = path.join(dir, 'plan.json');
  try {
    const result = runCli(['--dry-run', `--json=${file}`]);
    assert.equal(result.status, 0, result.stderr);
    const plan = readPlan(file);
    assert.equal(plan.tool, 'real-qq-checklist');
    assert.equal(plan.mode, 'dry-run');
    assert.equal(plan.executed, false);
    assert.equal(plan.sendsMessages, false);
    assert.equal(plan.readsLocalConfig, false);
    assert.equal(plan.network, false);
    assert.match(plan.authorization, /U5/);
    assert.equal(plan.steps.length, 12);
    assert.deepEqual(
      plan.steps.map((step) => step.id),
      Array.from({ length: 12 }, (_, index) => `R-${String(index + 1).padStart(2, '0')}`),
    );
    assert.deepEqual(
      plan.steps.map((step) => step.input),
      Array.from({ length: 12 }, (_, index) => `S-${String(index + 1).padStart(2, '0')}`),
    );
    assert.deepEqual(plan.recordFields.map((field) => field.key), RECORD_KEYS);
    assert.ok(plan.recordFields.every((field) => field.key && field.hint));
    for (const step of plan.steps) {
      assert.equal(typeof step.step, 'number');
      assert.equal(typeof step.id, 'string');
      assert.equal(typeof step.input, 'string');
      assert.equal(typeof step.label, 'string');
      assert.ok(step.message !== undefined, `${step.id}: message`);
      assert.equal(typeof step.expectation, 'string');
      assert.deepEqual(step.record, RECORD_KEYS);
    }
    assert.ok(Array.isArray(plan.safety) && plan.safety.length >= 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R-08 creates reminder B first and cancels it by its own taskId', () => {
  const dir = tempDir();
  const file = path.join(dir, 'plan.json');
  try {
    const result = runCli(['--dry-run', `--json=${file}`]);
    assert.equal(result.status, 0, result.stderr);
    const r08 = stepById(readPlan(file), 'R-08');
    assert.ok(Array.isArray(r08.message), 'R-08 must carry create and cancel as two messages');
    assert.equal(r08.message.length, 2);
    assert.match(r08.message[0], /提醒我/);
    assert.match(r08.message[0], /提醒乙/);
    assert.match(r08.message[1], /取消/);
    assert.match(r08.message[1], /提醒乙|带钥匙/);
    assert.equal(r08.message.join(' ').includes('喝水'), false, 'must not cancel the S-06 water reminder');
    assert.match(r08.note, /taskId/);
    assert.match(r08.note, /计入/);
    assert.match(r08.note, /queued|待处理|未到点/);
    assert.match(r08.expectation, /taskId/);
    assert.match(r08.expectation, /提醒甲/);
    assert.match(r08.expectation, /不可取消|已发送/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R-09/R-11 forbid live fault injection and require unverified marking', () => {
  const dir = tempDir();
  const file = path.join(dir, 'plan.json');
  try {
    const result = runCli(['--dry-run', `--json=${file}`]);
    assert.equal(result.status, 0, result.stderr);
    const plan = readPlan(file);
    const forbidden = [
      '操作者临时断开 OneBot',
      '让平台拒绝一次发送',
      '临时断网或让模型超时一次',
      '再恢复',
    ];
    for (const id of ['R-09', 'R-11']) {
      const step = stepById(plan, id);
      for (const phrase of forbidden) {
        assert.equal(step.note.includes(phrase), false, `${id} must not instruct: ${phrase}`);
      }
      assert.match(step.note, /不主动|不诱发|不制造/);
      assert.match(step.note, /未核验/);
      assert.match(step.expectation, /未核验/);
    }
    assert.match(stepById(plan, 'R-09').note, /B-13|B-17/);
    assert.match(stepById(plan, 'R-11').note, /B-11|B-12/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R-12 is a read-only/offline guard and never a real send', () => {
  const dir = tempDir();
  const file = path.join(dir, 'plan.json');
  try {
    const result = runCli(['--dry-run', `--json=${file}`]);
    assert.equal(result.status, 0, result.stderr);
    const r12 = stepById(readPlan(file), 'R-12');
    assert.match(r12.message, /不发送/);
    assert.match(r12.note, /只读/);
    assert.match(r12.note, /B-14/);
    assert.match(r12.note, /不向群聊|不实发|不发送/);
    assert.equal(r12.note.includes('从群聊或非白名单私聊发送'), false);
    assert.match(r12.expectation, /现场不实发/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dry-run text surfaces safety constraints and no old injection/send instructions', () => {
  const result = runCli(['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  for (const expected of [
    '不会发送任何消息',
    'executed=false',
    'R-08',
    '提醒乙',
    '计入',
    'R-09',
    'R-11',
    '未核验',
    'R-12',
    '只读',
    'B-14',
  ]) {
    assert.ok(result.stdout.includes(expected), `missing text: ${expected}`);
  }
  for (const forbidden of [
    '操作者临时断开 OneBot',
    '让平台拒绝一次发送',
    '临时断网或让模型超时一次',
    '从群聊或非白名单私聊发送',
  ]) {
    assert.equal(result.stdout.includes(forbidden), false, `old instruction leaked: ${forbidden}`);
  }
});

test('dry-run ignores local config and does not write outside the requested JSON', () => {
  const dir = tempDir('checklist-contract-cwd-');
  try {
    fs.writeFileSync(path.join(dir, 'qq.config.local.json'), JSON.stringify({ ownerIds: ['poison-marker-owner'] }), 'utf8');
    const before = fs.readdirSync(dir).sort();
    const result = runCli(['--dry-run'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('poison-marker-owner'), false);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checklist markdown mirrors the generator contract for R-08/R-09/R-11/R-12', () => {
  const doc = fs.readFileSync(CHECKLIST_DOC, 'utf8');
  const rows = new Map();
  for (const line of doc.split(/\r?\n/)) {
    const match = line.match(/^\| (R-\d{2}) \| (S-\d{2}) \|/);
    if (match) rows.set(match[1], { line, input: match[2] });
  }
  assert.equal(rows.size, 12);
  for (let index = 1; index <= 12; index += 1) {
    const id = `R-${String(index).padStart(2, '0')}`;
    assert.ok(rows.has(id), id);
    assert.equal(rows.get(id).input, `S-${String(index).padStart(2, '0')}`);
  }
  assert.match(docRow(doc, 'R-08'), /提醒乙/);
  assert.match(docRow(doc, 'R-08'), /taskId/);
  assert.match(docRow(doc, 'R-09'), /未核验/);
  assert.match(docRow(doc, 'R-09'), /不诱发/);
  assert.match(docRow(doc, 'R-11'), /未核验/);
  assert.match(docRow(doc, 'R-11'), /不诱发/);
  assert.match(docRow(doc, 'R-12'), /只读|离线/);
  assert.match(docRow(doc, 'R-12'), /B-14/);
  assert.equal(docRow(doc, 'R-12').includes('从群聊或非白名单私聊发送'), false);
  assert.match(doc, /计入 U5 授权消息条数/);
});

test('runbook uses one S-08 create-then-cancel wording and no duplicated workaround', () => {
  const text = fs.readFileSync(RUNBOOK, 'utf8');
  assert.match(text, /S-08/);
  assert.match(text, /提醒乙/);
  assert.match(text, /taskId/);
  assert.equal(text.includes('清单 S-08 的措辞是'), false);
  assert.equal(text.includes('现场不要照字面取消已发送项'), false);
  assert.equal(text.includes('清单生成器里 S-09/S-11'), false);
  assert.equal(text.includes('清单生成器里 S-12'), false);
});
