/**
 * 告警基线的真实负向测试。
 *
 * 基线是逐条 (规则, 文件, 次数) 的机器可读清单，不是"有多少警告都算已知"：
 *   - 新出现的一条告警 → 失败
 *   - 已有条目命中次数变化 → 失败
 *   - 基线条目不再命中（过期） → 失败
 * 这里在临时假仓库里证明新增"本机路径"和"账号"都能让 check.mjs 变红，且报错不含匹配值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 合成样本一律在运行时拼装：本文件自身不能带"可命中的字面量"，
// 否则它自己就会成为新的告警来源（基线会被自己污染）。
const BS = String.fromCharCode(92);
const winPath = (...parts) => parts[0] + BS + parts.slice(1).join(BS);
const fakeQq = '1234' + '5678901';

function makeFakeRepo(t, entries = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-warn-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  for (const name of ['check.mjs', 'check-patterns.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(dir, 'scripts', name));
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fake', type: 'module' }), 'utf8');
  fs.writeFileSync(
    path.join(dir, 'scripts', 'warning-baseline.json'),
    JSON.stringify({ version: 1, entries }, null, 2),
    'utf8',
  );
  return dir;
}

function runCheck(dir) {
  const result = spawnSync(process.execPath, ['scripts/check.mjs'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 120000,
  });
  return { status: result.status, output: (result.stdout ?? '') + (result.stderr ?? '') };
}

const baselineLine = (output) => (String(output).match(/告警基线对照：[^\n]*/) || [''])[0];

test('空基线下：新增本机路径告警必须失败', (t) => {
  const dir = makeFakeRepo(t);
  const control = runCheck(dir);
  assert.match(baselineLine(control.output), /新增 0 · 数量变化 0 · 过期 0/, '对照应无新增/变化/过期');

  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '装到 ' + winPath('D:', 'Users', 'someone', 'kit') + ' 就行\n', 'utf8');

  const drilled = runCheck(dir);
  assert.notEqual(drilled.status, 0, '新增路径告警必须让 check 失败');
  assert.match(drilled.output, /新增告警 docs\/guide\.md:1 命中「疑似本机绝对路径」\(windows-path ×1\)/);
  assert.match(baselineLine(drilled.output), /新增 1 · 数量变化 0 · 过期 0/);
});

test('空基线下：新增账号形状告警必须失败', (t) => {
  const dir = makeFakeRepo(t);
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes', 'contact.md'), '我的号是 ' + fakeQq + '\n', 'utf8');

  const drilled = runCheck(dir);
  assert.notEqual(drilled.status, 0, '新增账号告警必须让 check 失败');
  assert.match(drilled.output, /新增告警 notes\/contact\.md:1 命中「疑似 QQ 号/);
  assert.equal(drilled.output.includes(fakeQq), false, '报告不得回显匹配值');
});

test('Python 虚拟环境依赖不进入仓库脱敏扫描', (t) => {
  const dir = makeFakeRepo(t);
  const vendorDir = path.join(dir, '.venv', 'lib', 'site-packages');
  fs.mkdirSync(vendorDir, { recursive: true });
  fs.writeFileSync(
    path.join(vendorDir, 'vendor.js'),
    'example ' + winPath('D:', 'Users', 'someone', 'tool') + '\n',
    'utf8',
  );

  const result = runCheck(dir);
  assert.match(baselineLine(result.output), /新增 0 · 数量变化 0 · 过期 0/);
  assert.doesNotMatch(result.output, /新增告警 \.venv/);
});

test('只跳过 CodeWiki 的临时图谱，不跳过其他 temp 目录', (t) => {
  const dir = makeFakeRepo(t);
  const generated = path.join(dir, 'docs', 'codewiki', 'temp');
  fs.mkdirSync(generated, { recursive: true });
  fs.writeFileSync(
    path.join(generated, 'dependency_graph.json'),
    'local path ' + winPath('D:', 'Users', 'someone', 'repo') + '\n',
    'utf8',
  );
  const generatedRun = runCheck(dir);
  assert.match(baselineLine(generatedRun.output), /新增 0 · 数量变化 0 · 过期 0/);

  const unrelated = path.join(dir, 'docs', 'other', 'temp');
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(
    path.join(unrelated, 'notes.txt'),
    'local path ' + winPath('D:', 'Users', 'someone', 'repo') + '\n',
    'utf8',
  );
  const unrelatedRun = runCheck(dir);
  assert.notEqual(unrelatedRun.status, 0);
  assert.match(unrelatedRun.output, /新增告警 docs\/other\/temp\/notes\.txt/);
});

test('已有条目命中次数变化必须失败', (t) => {
  const dir = makeFakeRepo(t, [{ ruleId: 'windows-path', file: 'docs/guide.md', count: 1 }]);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'docs', 'guide.md'),
    '路径一 ' + winPath('D:', 'Users', 'a', 'x') + '\n路径二 ' + winPath('D:', 'ai', 'y') + '\n',
    'utf8',
  );

  const drilled = runCheck(dir);
  assert.notEqual(drilled.status, 0, '次数变化必须让 check 失败');
  assert.match(drilled.output, /告警数量变化 docs\/guide\.md:1[^\n]*基线记录 1 次，实际 2 次/);
});

test('基线条目不再命中（过期）必须失败', (t) => {
  const dir = makeFakeRepo(t, [{ ruleId: 'windows-path', file: 'docs/gone.md', count: 1 }]);
  const drilled = runCheck(dir);
  assert.notEqual(drilled.status, 0, '过期条目必须让 check 失败');
  assert.match(drilled.output, /基线过期：windows-path → docs\/gone\.md/);
});

test('README 不是泄漏旁路：豁免只作用于低置信告警，高置信凭据照样阻断', (t) => {
  // ① 低置信告警（本机路径）在 README 里被豁免：空基线下也不应产生"新增告警"。
  const warnRepo = makeFakeRepo(t);
  fs.writeFileSync(
    path.join(warnRepo, 'README.md'),
    '示例：装到 ' + winPath('D:', 'Users', 'someone', 'kit') + ' 就能跑\n',
    'utf8',
  );
  const warnRun = runCheck(warnRepo);
  assert.match(baselineLine(warnRun.output), /新增 0 · 数量变化 0 · 过期 0/, 'README 的低置信告警应被豁免');
  assert.equal(/新增告警 README\.md/.test(warnRun.output), false, '不应把 README 的路径示例算成新增告警');

  // ② 高置信凭据写进 README：必须失败，且明确指出 README 的文件与行号。
  const blockRepo = makeFakeRepo(t);
  const token = 'sk-' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4';
  fs.writeFileSync(path.join(blockRepo, 'README.md'), '# 文档\n示例配置：' + token + '\n', 'utf8');
  const blockRun = runCheck(blockRepo);
  assert.notEqual(blockRun.status, 0, 'README 里的高置信凭据必须让 check 失败');
  assert.match(blockRun.output, /README\.md:2 命中「疑似 API key」\(api-key ×1\)/, '必须指出 README 的路径与行号');
  assert.equal(blockRun.output.includes(token), false, '报告不得回显匹配值');
});

test('真实仓库的基线文件与当前命中逐条一致', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'warning-baseline.json'), 'utf8'));
  assert.equal(baseline.version, 1);
  assert.ok(Array.isArray(baseline.entries) && baseline.entries.length > 0, '基线不应为空');
  const keys = baseline.entries.map((entry) => entry.ruleId + '|' + entry.file);
  assert.equal(new Set(keys).size, keys.length, '基线不得有重复条目');

  const result = spawnSync(process.execPath, ['scripts/check.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 180000,
  });
  const output = (result.stdout ?? '') + (result.stderr ?? '');
  assert.match(baselineLine(output), /新增 0 · 数量变化 0 · 过期 0/, '真实仓库不应有新增/变化/过期告警');
});
