/**
 * 统一入口自身的测试：发现机制 + 跳过策略 + 读取失败。
 *
 * 三条不能退步的性质：
 *   1. 发现靠扫描（新放一个 *.test.mjs 就会被跑），不靠固定清单；
 *   2. 跳过策略：全量模式下 skipped/todo/cancelled 必须为 0，零条目或无汇总也算失败；
 *   3. 目录读取失败必须 fail closed，不允许"读不到就当没有"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  collectTestFiles,
  discoverTests,
  groupTests,
  parseNodeTestCounts,
  parseCheckCounts,
  checkDocsStructure,
  skipViolations,
  verify,
} from './verify.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('列表帮助支持两个别名；被 --only 消费的值仍按普通列表处理', () => {
  const cli = (...args) => execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify.mjs'), ...args], { encoding: 'utf8' });
  const help = cli('--list', '--help');
  assert.match(help, /^用法：/);
  assert.doesNotMatch(help, /verify-entry\.test\.mjs/);
  assert.equal(cli('-h', '--list', '--json'), help);
  const list = cli('--list');
  assert.match(list, /scripts\/verify-entry\.test\.mjs/);
  assert.equal(cli('--list', '--only', '-h'), list);
});

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('仓库内发现全部测试文件，且包含本测试自身', () => {
  const { files, errors } = collectTestFiles(ROOT);
  assert.deepEqual(errors, [], '当前仓库不应有读取失败');
  assert.ok(files.length >= 50, `发现数量应覆盖现有测试，实际 ${files.length}`);
  assert.ok(files.includes('scripts/verify-entry.test.mjs'), '应发现自己这个测试文件');
  assert.ok(files.includes('packages/companion/test/memory-migrate.test.mjs'), '应覆盖 companion 测试');
  assert.ok(files.includes('scripts/acceptance/acceptance.test.mjs'), '应覆盖 acceptance 测试');
  assert.ok(files.includes('packages/own-life/test/own-life.test.mjs'), '应覆盖 own-life 测试');
  assert.deepEqual([...files].sort(), files, '发现结果应稳定排序');
  assert.deepEqual(discoverTests(ROOT), files, 'discoverTests 是同一份清单的便捷包装');
});

test('新增测试文件会被动态发现（无固定清单）', (t) => {
  const dir = tempDir(t, 'ack-discover-');
  fs.mkdirSync(path.join(dir, 'nested', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nested', 'deep', 'brand-new.test.mjs'), '// stub\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'nested', 'ignored.mjs'), '// stub\n', 'utf8');

  const files = discoverTests(dir);
  assert.deepEqual(files, ['nested/deep/brand-new.test.mjs']);
  assert.deepEqual(groupTests(files).map((group) => group.dir), ['nested/deep']);
});

test('node_modules / data / venv / 本地配置不会进入发现范围', (t) => {
  const dir = tempDir(t, 'ack-skip-');
  for (const rel of ['node_modules/pkg/x.test.mjs', 'data/x.test.mjs', '.venv/lib/x.test.mjs', 'real/keep.test.mjs']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), '// stub\n', 'utf8');
  }
  assert.deepEqual(discoverTests(dir), ['real/keep.test.mjs']);
});

test('非忽略目录读取失败必须上报（fail closed），不是静默漏测', (t) => {
  const dir = tempDir(t, 'ack-readfail-');
  fs.mkdirSync(path.join(dir, 'ok'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ok', 'fine.test.mjs'), '// stub\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'locked'), { recursive: true });

  // 注入：让 locked 目录的 readdir 抛 EACCES，模拟真实不可读目录。
  const fakeFs = Object.create(fs);
  fakeFs.readdirSync = (target, options) => {
    if (path.basename(String(target)) === 'locked') {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    }
    return fs.readdirSync(target, options);
  };

  const { files, errors } = collectTestFiles(dir, { fsImpl: fakeFs });
  assert.deepEqual(files, ['ok/fine.test.mjs'], '能读的部分仍要发现');
  assert.equal(errors.length, 1, '读取失败必须被记录');
  assert.equal(errors[0].path, 'locked');
  assert.equal(errors[0].code, 'EACCES');

  // verify 层：发现失败即整体失败（不因为"能跑的都跑绿了"而通过）。
  const result = verify({
    root: dir,
    skipCheck: false,
    log: () => {},
    collect: (root) => collectTestFiles(root, { fsImpl: fakeFs }),
  });
  assert.equal(result.ok, false, '发现阶段有错误时 verify 必须失败');
  assert.equal(result.discoveryErrors.length, 1);
});

test('跳过策略：全量模式要求 skipped/todo/cancelled 为 0', () => {
  const clean = { tests: 5, pass: 5, fail: 0, skipped: 0, todo: 0, cancelled: 0 };
  assert.deepEqual(skipViolations(clean, { fullMode: true }), []);
  assert.ok(skipViolations({ ...clean, skipped: 1 }, { fullMode: true }).some((r) => r.includes('skipped=1')));
  assert.ok(skipViolations({ ...clean, todo: 1 }, { fullMode: true }).some((r) => r.includes('todo=1')));
  assert.ok(skipViolations({ ...clean, cancelled: 1 }, { fullMode: true }).some((r) => r.includes('cancelled=1')));
  // 调试（partial）模式只报不判
  assert.deepEqual(skipViolations({ ...clean, skipped: 2 }, { fullMode: false }), []);
  // 零条目与无汇总永远算失败
  assert.ok(skipViolations({ ...clean, tests: 0 }, { fullMode: false }).some((r) => r.includes('0 条测试条目')));
  assert.ok(skipViolations({ tests: null }, { fullMode: true }).some((r) => r.includes('没有解析到')));
});

test('真实临时 skip 用例会让全量分组判失败（不是只改文案）', (t) => {
  const dir = tempDir(t, 'ack-skip-drill-');
  const makeRepo = (body) => {
    fs.writeFileSync(path.join(dir, 'sample.test.mjs'), body, 'utf8');
  };
  const header = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";

  makeRepo(header + "test('passes', () => { assert.equal(1, 1); });\n");
  const control = verify({ root: dir, skipCheck: true, log: () => {} });
  const controlGroup = control.groups.find((group) => group.dir === '.');
  assert.ok(controlGroup, '应发现根目录分组');
  assert.equal(controlGroup.counts.skipped, 0);
  assert.deepEqual(controlGroup.violations, [], '对照不应有策略失败');

  makeRepo(header + "test('passes', () => { assert.equal(1, 1); });\ntest.skip('skipped one', () => {});\n");
  // 全量模式（partial 由只跑根目录造成，这里显式关闭 skipCheck 与 only，改用完整调用再验一次）
  const drilledPartial = verify({ root: dir, skipCheck: true, log: () => {} });
  const drilledGroup = drilledPartial.groups.find((group) => group.dir === '.');
  assert.equal(drilledGroup.counts.skipped, 1, '应解析出 skipped=1');
  assert.deepEqual(drilledGroup.violations, [], 'partial 模式只报不判');
  assert.equal(drilledPartial.mode, 'partial', '--skip-check 必须标 PARTIAL');

  const drilledFull = verify({ root: dir, log: () => {} });
  const fullGroup = drilledFull.groups.find((group) => group.dir === '.');
  assert.equal(drilledFull.mode, 'full');
  assert.ok(fullGroup.violations.some((reason) => reason.includes('skipped=1')), '全量模式必须因 skip 判失败');
  assert.equal(fullGroup.ok, false, '该分组不能算通过');
});

test('计数解析能识别 node --test 的跳过字段与 check.mjs 的汇总行', () => {
  const tap = 'ℹ tests 12\nℹ suites 0\nℹ pass 11\nℹ fail 0\nℹ skipped 1\nℹ todo 0\nℹ cancelled 0\n';
  assert.deepEqual(parseNodeTestCounts(tap), { tests: 12, pass: 11, fail: 0, skipped: 1, todo: 0, cancelled: 0 });
  assert.deepEqual(parseCheckCounts('  通过 194 · 失败 0 · 警告 18'), { pass: 194, fail: 0, warn: 18 });
  assert.deepEqual(parseNodeTestCounts('no summary here'), { tests: null, pass: null, fail: null, skipped: null, todo: null, cancelled: null });
  assert.equal(parseCheckCounts('nothing'), null);
});

test('维护文档结构在当前仓库成立（链接与 npm 脚本真实存在）', () => {
  const docs = checkDocsStructure(ROOT);
  assert.deepEqual(docs.problems, []);
  assert.ok(docs.files.length >= 4, `应检查到维护入口文档，实际 ${docs.files.length}`);
  assert.ok(docs.checked > 0, '应至少检查到一处引用');
});
