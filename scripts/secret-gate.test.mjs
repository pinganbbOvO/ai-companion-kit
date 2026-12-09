/**
 * 密钥门禁的真实负向测试。
 *
 * 三条证据链，缺一不可：
 *   1. **独立扫描门禁** `scripts/scan-secrets.mjs`：干净目录 exit 0 → 注入合成凭据后 exit 1。
 *      这条不依赖任何仓库结构，所以"0→1"的变化只可能来自凭据命中。
 *   2. **集成分级**：把 scripts/ 复制成假仓库跑 `check.mjs`，先取对照的失败计数，
 *      注入后要求失败计数**恰好增加**（每条命中 1 条 + 汇总 1 条），并出现专用失败行。
 *   3. 报告**不回显匹配值**；测试 fixture 形状不会被误判。
 *
 * 合成令牌用拼接生成，本文件自身不含可命中的字面量。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scanPaths, summarize } from './scan-secrets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYNTHETIC_TOKEN = 'sk-' + 'A1b2C3d4'.repeat(4);

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runNode(args, cwd) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 120000,
  });
  return { status: result.status, output: (result.stdout ?? '') + (result.stderr ?? '') };
}

const failureCount = (output) => {
  const m = String(output).match(/通过\s+\d+\s+·\s+失败\s+(\d+)/);
  return m ? Number(m[1]) : null;
};

test('独立扫描门禁：干净目录 exit 0，注入合成凭据后 exit 1', (t) => {
  const dir = tempDir(t, 'ack-scan-clean-');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const hello = 1;\n', 'utf8');

  const clean = runNode([path.join(ROOT, 'scripts', 'scan-secrets.mjs'), dir], ROOT);
  assert.equal(clean.status, 0, '干净目录必须 exit 0，实际输出：' + clean.output.slice(-800));

  fs.mkdirSync(path.join(dir, 'cfg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cfg', 'leak.js'), `export const token = '${SYNTHETIC_TOKEN}';\n`, 'utf8');

  const drilled = runNode([path.join(ROOT, 'scripts', 'scan-secrets.mjs'), dir], ROOT);
  assert.equal(drilled.status, 1, '有凭据时必须 exit 1');
  assert.match(drilled.output, /cfg\/leak\.js:1 命中「疑似 API key」\(api-key ×1\)/, '必须指出文件、行号、规则与次数');
  assert.equal(drilled.output.includes(SYNTHETIC_TOKEN), false, '报告不得回显匹配值');
});

test('scanPaths 结构化结果区分阻断与告警，且不含匹配值', (t) => {
  const dir = tempDir(t, 'ack-scan-struct-');
  fs.writeFileSync(path.join(dir, 'leak.js'), `export const token = '${SYNTHETIC_TOKEN}';\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'note.md'), '示例号码 ' + '1234' + '5678901' + '\n', 'utf8');

  const result = scanPaths([dir]);
  const summary = summarize(result);
  assert.equal(summary.blocking.length, 1, '凭据命中应恰好 1 条');
  assert.equal(summary.blocking[0].ruleId, 'api-key');
  assert.equal(summary.warnings.length, 1, '账号形状应只告警');
  assert.equal(summary.ok, false, '有凭据命中时总结论必须是失败');
  assert.equal(JSON.stringify(result.hits).includes(SYNTHETIC_TOKEN), false, '结构化结果也不得含匹配值');
});

test('集成：凭据命中让 check.mjs 的失败数恰好增加，并给出专用失败行', (t) => {
  const dir = tempDir(t, 'ack-check-integration-');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  for (const name of ['check.mjs', 'check-patterns.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(dir, 'scripts', name));
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fake', type: 'module' }), 'utf8');
  // 假仓库里没有这些告警来源，基线用空集合：对照与演练的差别只可能来自注入的凭据。
  fs.writeFileSync(
    path.join(dir, 'scripts', 'warning-baseline.json'),
    JSON.stringify({ version: 1, entries: [] }, null, 2),
    'utf8',
  );

  const control = runNode(['scripts/check.mjs'], dir);
  const controlFailures = failureCount(control.output);
  assert.notEqual(controlFailures, null, '对照运行也要能解析失败计数：' + control.output.slice(-800));
  assert.equal(control.output.includes('疑似 API key'), false, '对照运行不应命中凭据规则');

  fs.mkdirSync(path.join(dir, 'cfg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cfg', 'leak.js'), `export const token = '${SYNTHETIC_TOKEN}';\n`, 'utf8');

  const drilled = runNode(['scripts/check.mjs'], dir);
  const drilledFailures = failureCount(drilled.output);
  assert.notEqual(drilled.status, 0, '有凭据时 check 必须非零退出');
  assert.equal(
    drilledFailures - controlFailures,
    2,
    `失败数应恰好 +2（每条命中 1 条 + 汇总 1 条），实际 ${controlFailures} → ${drilledFailures}`,
  );
  assert.match(drilled.output, /cfg\/leak\.js:1 命中「疑似 API key」\(api-key ×1\)/, '必须指出文件、行号与规则');
  assert.match(drilled.output, /发现高置信凭据形状命中/, '必须有专用汇总失败行');
  assert.equal(drilled.output.includes(SYNTHETIC_TOKEN), false, '报告不得回显匹配值');
});

test('测试 fixture 形状不会被误判成凭据', async () => {
  const fixtures = [
    "privateKey: '-----BEGIN RSA PRIVATE KEY-----',",
    "const pem = '-----BEGIN PRIVATE KEY-----\\n' + 'C'.repeat(60);",
    'const 怀疑 = "这里只是怀疑，没有路径";',
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-fixture-scan-'));
  for (const [index, text] of fixtures.entries()) {
    fs.writeFileSync(path.join(dir, `fixture-${index}.js`), text + '\n', 'utf8');
  }
  const summary = summarize(scanPaths([dir]));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(summary.blocking, [], '合成 fixture 不应被阻断');
});
