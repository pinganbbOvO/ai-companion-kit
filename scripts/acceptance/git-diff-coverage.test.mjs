import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  EXIT,
  STATUS,
  analyzeSource,
  classifyPath,
  collectGitChanges,
  evaluateCoverage,
  parseUnifiedDiff,
} from './git-diff-coverage.mjs';

// Git 增量覆盖率门 · 验收测试
// ─────────────────────────────────────────────────────────────
// 全部在 mkdtemp 里的**独立临时 Git 仓库**上运行：不碰本仓库工作树、不联网、不装依赖、
// 不 stage/commit/push 本仓库（fixture 仓库的提交只为制造 base→候选 差异，且用 -c 临时身份）。
// LCOV 由真实 Node test runner 生成（node --test --experimental-test-coverage --test-reporter=lcov），
// 这样验证的是"Node LCOV 到底能提供什么"，而不是我们自己编造的覆盖数据。

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'git-diff-coverage.mjs');

const GIT_IDENTITY = [
  '-c', 'user.name=loopforge-acceptance',
  '-c', 'user.email=loopforge@example.invalid',
  '-c', 'commit.gpgsign=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'init.defaultBranch=main',
];

function hasGit() {
  const result = spawnSync('git', ['--version'], { encoding: 'utf8' });
  return result.status === 0;
}

const GIT_AVAILABLE = hasGit();

function git(cwd, args) {
  const result = spawnSync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`fixture git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function writeFile(root, rel, text) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  // fail-fast：fixture 源码里出现 NUL / 垂直控制字符（如被吞掉的换行）会让 Node 测试语法错误并产出空 LCOV，
  // 那样测试失败原因会含混（看起来像工具问题）。LF/CR/TAB 属于正常源码，放行。
  for (const char of text) {
    const cp = char.codePointAt(0);
    const vertical = (cp >= 0x0b && cp <= 0x0c) || (cp >= 0x0e && cp <= 0x1f) || cp === 0x7f;
    if (cp === 0 || vertical) throw new Error(`test fixture 源码含控制字符 U+${cp.toString(16).padStart(2, '0')}：${rel}`);
  }
  fs.writeFileSync(full, text, 'utf8');
}

function tempDir(prefix = 'git-diff-coverage-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 只比较已跟踪文件的 git status（排除未跟踪项）：LCOV / 报告工件写在仓库外，但测试本身可能留下
 * 未跟踪的临时文件；"工具是否改动了工作树或索引"要看的是已跟踪文件（不 stage、不改内容）。
 */
function trackedStatus(cwd) {
  return git(cwd, ['status', '--porcelain=v1', '--untracked-files=no']);
}

/**
 * 建一个独立临时 Git 仓库并返回环境句柄。
 * files 写入后提交为 base；之后在候选树里继续修改即可产生差异。
 */
function createFixtureRepo({ files, baseTag = 'base' }) {
  const dir = tempDir();
  git(dir, ['init', '-q']);
  for (const [rel, text] of Object.entries(files)) writeFile(dir, rel, text);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  git(dir, ['tag', baseTag]);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('collectGitChanges attributes each hunk only to its own file', { skip: !GIT_AVAILABLE }, () => {
  const first = 'project/src/a.js';
  const second = 'project/src/b.js';
  const body = 'export const a = 1;\nexport const b = 2;\n';
  const { dir, cleanup } = createFixtureRepo({ files: { [first]: body, [second]: body } });
  try {
    writeFile(dir, first, body.replace('a = 1', 'a = 3'));
    writeFile(dir, second, body.replace('b = 2', 'b = 4'));
    for (const [candidateRoot, prefix] of [[dir, 'project/'], [path.join(dir, 'project'), '']]) {
      const result = collectGitChanges({ candidateRoot, base: 'base' });
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.deepEqual(Object.fromEntries(result.files.map(({ path, lines }) => [path, lines])), {
        [`${prefix}src/a.js`]: [1],
        [`${prefix}src/b.js`]: [2],
      });
    }
  } finally {
    cleanup();
  }
});

/** 用真实 Node test runner 产出 LCOV（cwd = 候选根目录）。 */
function generateLcov(root, { testFile = 'test/lib.test.mjs' } = {}) {
  // LCOV 写到仓库外的临时目录：写进候选树会变成未跟踪文件、污染 diff 与 git status。
  const lcovPath = path.join(tempDir('git-diff-coverage-lcov-'), 'lcov.info');
  // 去掉 NODE_TEST_CONTEXT（与 scripts/verify.mjs 同一原因）：本测试文件自己就在 node --test 内运行，
  // 继承该变量会让子进程改用另一种协议，导致 `run() is being called recursively`、LCOV 为空。
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    '--test',
    '--experimental-test-coverage',
    '--test-reporter=lcov',
    `--test-reporter-destination=${lcovPath}`,
    testFile,
  ], { cwd: root, encoding: 'utf8', timeout: 120000, env });
  const lcovText = fs.existsSync(lcovPath) ? fs.readFileSync(lcovPath, 'utf8') : '';
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, lcovPath, lcovText };
}

function runCli(args, { cwd } = {}) {
  // 同样不继承 NODE_TEST_CONTEXT：CLI 只读 LCOV，不执行测试，但保持环境干净、结果可复现。
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120000, env });
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function seedOf(report) {
  return new Map(report.seed.map((item) => [item.path, item]));
}

test('parseUnifiedDiff only takes the new-file side: added/modified lines enter the denominator, deletions do not', () => {
  // 修改块：删 2 行、加 2 行 → 只取 +13,+14；纯删除块（+29,0）不产生任何行。
  const diff = [
    'diff --git a/packages/p/a.js b/packages/p/a.js',
    '@@ -13,2 +13,2 @@',
    '-old1',
    '+new1',
    '-old2',
    '+new2',
    '@@ -30,2 +29,0 @@',
    '-gone',
    '-gone2',
    '',
  ].join('\n');
  assert.deepEqual([...parseUnifiedDiff(diff)].sort((a, b) => a - b), [13, 14]);

  const report = evaluateCoverage({
    files: [{ path: 'packages/p/a.js', status: 'M', changedLines: [1], currentSource: 'a();\nb();\nc();\n' }],
    lcovText: 'SF:packages/p/a.js\nDA:1,1\nDA:2,0\nDA:3,0\nend_of_record\n',
  });
  assert.equal(report.denominator, 1, '只有第 1 行被改动：分母只有 1');
  assert.equal(report.numerator, 1);
});

// ───────────────────────────── 纯函数：可执行行分析 ─────────────────────────────

test('analyzeSource strips comments/docs/blank/directives but keeps code, strings-as-strings and template content excluded', () => {
  const source = (() => {
    const TICK = String.fromCharCode(96);
    return [
      '#!/usr/bin/env node',
      '// line comment',
      '',
      '/**',
      ' * jsdoc line',
      ' */',
      'const url = "http://example.invalid//not-a-comment";',
      'const re = /^a\\/\\/b$/;',
      'function f(x) {',
      '  if (x) { return 1; } // trailing comment',
      `  return ${TICK}template // not a comment${TICK};`,
      '}',
      'export const k = 1; /* trailing block */',
      `const multi = ${TICK}`,
      'template body line',
      `${TICK};`,
    ].join('\n');
  })();
  const analysis = analyzeSource(source);
  const code = analysis.lines.filter((entry) => entry.executable).map((entry) => entry.line);
  // 多行模板：起始行是代码；中间正文行不是；结束行是「闭合反引号 + ;」的代码。
  assert.deepEqual(code, [7, 8, 9, 10, 11, 12, 13, 14, 16]);
  assert.equal(analysis.lines[0].reason, 'directive');
  assert.equal(analysis.lines[4].reason, 'comment');
  assert.equal(analysis.lines[14].reason, 'blank', '模板字符串内部不是可执行行');
  assert.equal(analysis.unterminated, false);
  // 保守方向：字符串里的 `//` 与 `/*` 不会把后续代码裁掉。
  assert.equal(analyzeSource('const s = "/*";\na();').lines[1].executable, true);
});

test('classifyPath excludes tests, docs, generated and non-source; absolute paths must be inside candidate root', () => {
  const kinds = (p, extra = {}) => classifyPath(p, extra).kind;
  assert.equal(kinds('packages/companion/src/a.js'), 'production');
  assert.equal(kinds('packages/companion/test/a.test.mjs'), 'test');
  assert.equal(kinds('packages/companion/src/a.test.mjs'), 'test');
  assert.equal(kinds('docs/plan.md'), 'doc');
  assert.equal(kinds('README.md'), 'doc');
  assert.equal(kinds('scripts/acceptance/x.mjs'), 'script');
  assert.equal(kinds('scripts/acceptance/x.mjs', { excludeScripts: true }), 'other');
  assert.equal(kinds('packages/companion/src/dist/a.js'), 'other');
  assert.equal(kinds('packages/companion/src/a.min.js'), 'other');
  assert.equal(kinds('packages/companion/src/notes.txt'), 'doc', '.txt 属于文档扩展名，明确列为 doc 而不是静默忽略');
  assert.equal(kinds('examples/flandre/data/memory.json'), 'private');
  assert.equal(kinds('C:/cand/packages/p/a.js', { rootPrefix: 'C:/cand' }), 'production');
  assert.equal(kinds('D:/elsewhere/packages/p/a.js', { rootPrefix: 'C:/cand' }), 'outside');
});

// ───────────────────────────── 纯函数：判定口径 ─────────────────────────────

/** 100 行、每行一条独立语句：可执行行就是 1..100。 */
const HUNDRED_LINES = Array.from({ length: 100 }, (_, index) => `export const v${index} = ${index};`).join('\n');

function lcovFor(covered, total = 100, file = 'packages/p/a.js') {
  const rows = Array.from({ length: total }, (_, index) => `DA:${index + 1},${index < covered ? 1 : 0}`);
  return `SF:${file}\n${rows.join('\n')}\nend_of_record\n`;
}

function newFileFixture(file = 'packages/p/a.js', source = HUNDRED_LINES) {
  return [{ path: file, status: 'A', changedLines: null, currentSource: source }];
}

test('threshold is an exact integer comparison: 98/100 passes, 97/100 fails, gap is reported', () => {
  const at98 = evaluateCoverage({ files: newFileFixture(), lcovText: lcovFor(98) });
  assert.equal(at98.status, STATUS.PASS);
  assert.equal(at98.exitCode, EXIT.PASS);
  assert.equal(at98.numerator, 98);
  assert.equal(at98.denominator, 100);
  assert.equal(at98.missingLines, 2);
  assert.equal(at98.passFloor, true);
  assert.equal(at98.gap.integerCheck, '98 × 100 = 9800 vs 98 × 100 = 9800');

  const at97 = evaluateCoverage({ files: newFileFixture(), lcovText: lcovFor(97) });
  assert.equal(at97.status, STATUS.FAIL);
  assert.equal(at97.exitCode, EXIT.FAIL);
  assert.equal(at97.missingLines, 3);
  assert.equal(at97.passFloor, false);
  assert.deepEqual(at97.files[0].uncoveredLines, [98, 99, 100]);

  // 不能靠四舍五入把 9799/10000 当 98%：整数比较直接失败。
  const tight = evaluateCoverage({ files: newFileFixture(), lcovText: lcovFor(97, 100) });
  assert.equal(tight.gap.integerCheck, '97 × 100 = 9700 vs 98 × 100 = 9800');
});

test('threshold must be an integer 1..100 (no floating percentages)', () => {
  assert.throws(() => evaluateCoverage({ files: newFileFixture(), lcovText: lcovFor(100), thresholdPercent: 98.5 }),
    (error) => error.code === 'USAGE');
  assert.throws(() => evaluateCoverage({ files: newFileFixture(), lcovText: lcovFor(100), thresholdPercent: 0 }),
    (error) => error.code === 'USAGE');
});

test('unloaded file is fail-closed: no-record is neither counted as 0% nor as 100%', () => {
  const report = evaluateCoverage({
    files: [
      ...newFileFixture(),
      { path: 'packages/p/b.js', status: 'A', changedLines: null, currentSource: 'export const z = 1;\nexport const y = 2;\n' },
    ],
    lcovText: lcovFor(100),
  });
  assert.equal(report.status, STATUS.FAIL, '缺数据必须失败');
  assert.equal(report.exitCode, EXIT.FAIL);
  assert.equal(report.numerator, 100);
  assert.equal(report.denominator, 100, '缺少记录的文件不进入分母——不会被当作 0% 压低覆盖率');
  assert.equal(report.counts.noRecord, 2);
  assert.deepEqual(report.problems.map((problem) => problem.code), ['NO_RECORD']);
  assert.equal(report.problems[0].path, 'packages/p/b.js');
  assert.match(report.problems[0].detail, /未按 0% 计入/);
});

test('empty denominator is not-applicable and is listed explicitly, never 100% or pass', () => {
  const docsOnly = evaluateCoverage({
    files: [
      { path: 'docs/plan.md', status: 'M', kind: 'doc', changedLines: [1, 2], currentSource: '# plan\n' },
      { path: 'packages/p/a.test.mjs', status: 'M', kind: 'test', changedLines: [3], currentSource: 'test();\n' },
    ],
    lcovText: '',
  });
  assert.equal(docsOnly.status, STATUS.NOT_APPLICABLE);
  assert.equal(docsOnly.exitCode, EXIT.PASS);
  assert.equal(docsOnly.denominator, 0);
  assert.equal(docsOnly.numerator, 0);
  assert.ok(docsOnly.emptyReasons.some((item) => item.startsWith('ONLY_EXCLUDED_CHANGES')));
  assert.deepEqual(seedOf(docsOnly).get('docs/plan.md'), {
    path: 'docs/plan.md', status: 'M', included: false, why: 'doc', reasons: [{ code: 'DOC' }],
  });

  const commentsOnly = evaluateCoverage({
    files: [{ path: 'packages/p/a.js', status: 'M', changedLines: [2, 3], currentSource: "'use strict';\n// note\n\n" }],
    lcovText: 'SF:packages/p/a.js\nDA:1,1\nDA:2,1\nend_of_record\n',
  });
  assert.equal(commentsOnly.status, STATUS.NOT_APPLICABLE);
  assert.ok(commentsOnly.emptyReasons.some((item) => item.startsWith('NO_EXECUTABLE_LINES')));

  const nothing = evaluateCoverage({ files: [], lcovText: '' });
  assert.equal(nothing.status, STATUS.NOT_APPLICABLE);
  assert.ok(nothing.emptyReasons.some((item) => item.startsWith('NO_CHANGED_FILES')));
});

test('LCOV unioned by max across worker records (never summed, never best-only) and stale SF fails closed', () => {
  const twoWorkers = [
    `SF:packages/p/a.js [1/2]\n${Array.from({ length: 100 }, (_, i) => `DA:${i + 1},${i < 60 ? 1 : 0}`).join('\n')}\nend_of_record\n`,
    `SF:packages/p/a.js [2/2]\n${Array.from({ length: 100 }, (_, i) => `DA:${i + 1},${i < 99 ? 1 : 0}`).join('\n')}\nend_of_record\n`,
  ].join('');
  const merged = evaluateCoverage({ files: newFileFixture(), lcovText: twoWorkers });
  assert.equal(merged.numerator, 99);
  assert.equal(merged.denominator, 100);
  assert.equal(merged.files[0].records, 2);

  const stale = evaluateCoverage({
    files: newFileFixture(),
    lcovText: `${lcovFor(100)}SF:/tmp/somewhere-else/lib.js\nDA:1,1\nend_of_record\n`,
    expectedPaths: ['packages/p/a.js'],
  });
  assert.equal(stale.status, STATUS.FAIL);
  assert.deepEqual(stale.problems.map((problem) => problem.code), ['LCOV_STALE_RECORD']);
});

test('partial record and truncated record are fail-closed, `-` counts are treated as uncovered', () => {
  const partial = evaluateCoverage({
    files: newFileFixture(),
    lcovText: 'SF:packages/p/a.js\nDA:1,1\nDA:2,1\nend_of_record\n',
  });
  assert.equal(partial.status, STATUS.FAIL);
  assert.equal(partial.counts.noRecord, 98);
  assert.ok(partial.problems.some((problem) => problem.code === 'LCOV_PARTIAL_RECORD'));

  const truncated = evaluateCoverage({
    files: newFileFixture('packages/p/a.js', 'a();\nb();\n'),
    lcovText: 'SF:packages/p/a.js\nDA:1,1\nDA:2,1\n',
  });
  assert.equal(truncated.status, STATUS.FAIL);
  assert.ok(truncated.problems.some((problem) => problem.code === 'LCOV_TRUNCATED_RECORD'));

  const dash = evaluateCoverage({
    files: newFileFixture('packages/p/a.js', 'a();\nb();\n'),
    lcovText: 'SF:packages/p/a.js\nDA:1,-\nDA:2,3\nend_of_record\n',
  });
  assert.equal(dash.status, STATUS.FAIL);
  assert.deepEqual(dash.files[0].uncoveredLines, [1]);
  assert.equal(dash.numerator, 1);
  assert.equal(dash.denominator, 2);
});

test('function body forced by uncalled FN is not credited (LCOV line-granularity limit)', () => {
  const report = evaluateCoverage({
    files: [{ path: 'packages/p/a.js', status: 'M', changedLines: [2], currentSource: 'export function f() {\n  return 1;\n}\n' }],
    lcovText: 'SF:packages/p/a.js\nFN:1,f\nFNDA:0,f\nDA:1,1\nDA:2,1\nDA:3,1\nend_of_record\n',
  });
  assert.equal(report.numerator, 0);
  assert.equal(report.denominator, 1);
  assert.equal(report.status, STATUS.FAIL);
});

test('body hardening only applies to functions with explicit FNDA 0; real DA keeps hit changes covered', () => {
  // 多行函数：FN 在 1，新增分支行 3 被真实执行（DA:3,1）、FNDA 非零 → 必须算 covered，不能因函数体被一刀切判 0。
  const source = [
    'export function pick(flag) {',
    '  if (flag) {',
    '    return 1;',
    '  }',
    '  return 0;',
    '}',
    '',
  ].join('\n');
  const hit = evaluateCoverage({
    files: [{ path: 'packages/p/a.js', status: 'M', changedLines: [3], currentSource: source }],
    lcovText: 'SF:packages/p/a.js\nFN:1,pick\nFNDA:1,pick\nDA:1,1\nDA:2,1\nDA:3,1\nDA:4,0\nDA:5,0\nDA:6,1\nend_of_record\n',
  });
  assert.equal(hit.numerator, 1, 'FNDA>0 的函数体行不能被判为未覆盖');
  assert.equal(hit.denominator, 1);
  assert.equal(hit.status, STATUS.PASS);
  assert.equal(hit.files[0].lines[0].verdict, 'covered');

  // FNDA 缺失（没有 FNDA 行）：不推断为 0 —— 仍按真实 DA 判定。
  const noFnda = evaluateCoverage({
    files: [{ path: 'packages/p/a.js', status: 'M', changedLines: [3], currentSource: source }],
    lcovText: 'SF:packages/p/a.js\nFN:1,pick\nDA:1,1\nDA:2,1\nDA:3,1\nDA:4,0\nDA:5,0\nDA:6,1\nend_of_record\n',
  });
  assert.equal(noFnda.numerator, 1, 'FNDA 缺失不得推断为零调用');
  assert.equal(noFnda.status, STATUS.PASS);

  // 同名函数里 FNDA 明确为 0 → 函数体仍按未覆盖补强（保留原有保守行为）。
  const zero = evaluateCoverage({
    files: [{ path: 'packages/p/a.js', status: 'M', changedLines: [3], currentSource: source }],
    lcovText: 'SF:packages/p/a.js\nFN:1,pick\nFNDA:0,pick\nDA:1,1\nDA:2,1\nDA:3,1\nDA:4,0\nDA:5,0\nDA:6,1\nend_of_record\n',
  });
  assert.equal(zero.numerator, 0);
  assert.equal(zero.denominator, 1);
  assert.equal(zero.status, STATUS.FAIL);

  // 真实 DA 的未覆盖判定保留：FNDA>0 但该行 DA=0 → 仍未覆盖。
  const daZero = evaluateCoverage({
    files: [{ path: 'packages/p/a.js', status: 'M', changedLines: [3], currentSource: source }],
    lcovText: 'SF:packages/p/a.js\nFN:1,pick\nFNDA:1,pick\nDA:1,1\nDA:2,1\nDA:3,0\nDA:4,1\nDA:5,0\nDA:6,1\nend_of_record\n',
  });
  assert.equal(daZero.numerator, 0);
  assert.equal(daZero.denominator, 1);
  assert.equal(daZero.status, STATUS.FAIL);
});

test('matched SF whose changed lines have no DA at all is LCOV_PARTIAL_RECORD, not not-applicable', () => {
  // 文件已匹配到 LCOV 记录，但变更行（5、6）完全没有 DA 记录：必须显式失败，不能退化成空分母"不适用"。
  const report = evaluateCoverage({
    files: [{
      path: 'packages/p/a.js',
      status: 'A',
      changedLines: [5, 6],
      currentSource: 'a();\nb();\nc();\nd();\ne();\nf();\n',
    }],
    lcovText: 'SF:packages/p/a.js\nFN:1,a\nFNDA:1,a\nDA:1,1\nDA:2,1\nend_of_record\n',
  });
  assert.equal(report.files[0].recordStatus, 'matched');
  assert.equal(report.files[0].noRecord, 2);
  assert.equal(report.denominator, 0);
  assert.equal(report.status, STATUS.FAIL, '缺全部 DA 不得判 not-applicable');
  assert.equal(report.exitCode, EXIT.FAIL);
  assert.deepEqual(report.problems.map((problem) => problem.code), ['LCOV_PARTIAL_RECORD']);
  assert.match(report.problems[0].detail, /全部 2 行/);
});

// ───────────────────────────── 端到端：真实 Git + 真实 Node LCOV ─────────────────────────────

test('end-to-end: loaded production change above threshold passes via real Node LCOV and Git base', { skip: !GIT_AVAILABLE && 'git 不可用' }, () => {
  const repo = createFixtureRepo({
    files: {
      'package.json': '{"name":"fixture","type":"module","private":true}\n',
      'packages/p/src/math.mjs': [
        'export function add(a, b) { return a + b; }',
        'export function sub(a, b) { return a - b; }',
        '',
      ].join('\n'),
      'test/math.test.mjs': [
        "import test from 'node:test';",
        "import { add } from '../packages/p/src/math.mjs';",
        "test('add', () => { if (add(1, 2) !== 3) throw new Error('bad'); });",
        '',
      ].join('\n'),
    },
  });
  try {
    // 候选树：新增一个被测试加载的生产模块（全部行都是新增）。
    // 用 String.fromCharCode(96) 生成反引号，避免 fixture 源码在编辑/传输中被改写。
    const TICK = String.fromCharCode(96);
    const reportSource = [
      'export function label(value) {',
      `  return ${TICK}<${'${value}'}>${TICK};`,
      '}',
      'export function count(list) {',
      '  return list.length;',
      '}',
      '',
    ];
    writeFile(repo.dir, 'packages/p/src/report.mjs', reportSource.join('\n'));
    writeFile(repo.dir, 'test/report.test.mjs', [
      "import test from 'node:test';",
      "import { label, count } from '../packages/p/src/report.mjs';",
      "test('label', () => { if (label('x') !== '<x>') throw new Error('bad'); });",
      "test('count', () => { if (count([1, 2]) !== 2) throw new Error('bad'); });",
      '',
    ].join('\n'));
    const lcov = generateLcov(repo.dir, { testFile: 'test/report.test.mjs' });
    assert.equal(lcov.status, 0, lcov.stdout + lcov.stderr);
    assert.match(lcov.lcovText, /^SF:/m, `real runner must emit LCOV records; stdout=${JSON.stringify(lcov.stdout).slice(0, 400)} stderr=${JSON.stringify(lcov.stderr).slice(0, 600)}`);

    const jsonFile = path.join(tempDir('git-diff-coverage-json-'), 'report.json');
    const result = runCli([
      '--base', 'base',
      '--candidate-root', repo.dir,
      '--lcov', lcov.lcovPath,
      `--json=${jsonFile}`,
    ], { cwd: repo.dir });
    const report = readJsonFile(jsonFile);
    const entry = report.files.find((file) => file.path === 'packages/p/src/report.mjs');
    assert.ok(entry, '新生产模块必须出现在报告里');
    // 分子/分母与真实 LCOV、真实 Git diff 逐行一致：
    //   - 新文件 A 状态 → 全部 6 个可执行行进入分母；
    //   - 真实 LCOV 里 FNDA 都是 1 且 DA 全为 1，函数体补强只用于 FNDA 明确为 0 的函数，
    //     因此 6/6 全部 covered（不得把命中的多行函数体判成 0）。
    assert.equal(entry.records, 1, '应匹配到 1 条真实 LCOV 记录');
    assert.equal(entry.added, 6, 'report.mjs 的 6 个可执行行全部进入分母');
    assert.deepEqual(entry.lines.map((line) => `${line.line}:${line.verdict}`), [
      '1:covered', '2:covered', '3:covered', '4:covered', '5:covered', '6:covered',
    ]);
    assert.equal(entry.covered, 6);
    assert.equal(report.status, STATUS.PASS);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    // 覆盖率是显式的产物比例，缺口照实报告。
    assert.equal(report.denominator, entry.covered + entry.uncovered + entry.noRecord);
    assert.equal(report.missingLines, report.denominator - report.numerator);
    assert.equal(report.thresholdPercent, 98);
    assert.match(report.gap.integerCheck, /× 100 = /);
    assert.ok(lcov.lcovText.includes('DA:2,1'), '真实 LCOV 应包含逐行 DA 记录');
    // 输出里明确说明 Node LCOV 的限制，避免分数虚高。
    assert.ok(report.limitations.some((line) => line.includes('LCOV 没有列级/表达式级计数')));

    // 用门槛把同一个真实产物判为"达标"：报告必须如实给出 PASS 与精确整数比较。
    const loose = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcov.lcovPath, '--threshold=60'], { cwd: repo.dir });
    assert.equal(loose.status, 0, loose.stdout + loose.stderr);
    assert.match(loose.stdout, /结论：PASS/);
  } finally {
    repo.cleanup();
  }
});

test('end-to-end: hit branch added inside a multi-line function stays covered with real Node LCOV', { skip: !GIT_AVAILABLE && 'git 不可用' }, () => {
  const repo = createFixtureRepo({
    files: {
      'package.json': '{"name":"fixture","type":"module","private":true}\n',
      'packages/p/src/pick.mjs': [
        'export function pick(flag) {',
        '  return 0;',
        '}',
        '',
      ].join('\n'),
      'test/pick.test.mjs': [
        "import test from 'node:test';",
        "import { pick } from '../packages/p/src/pick.mjs';",
        "test('yes', () => { if (pick(true) !== 1) throw new Error('bad'); });",
        '',
      ].join('\n'),
    },
  });
  try {
    // 候选树：在多行函数内插入一个被测试真实执行的新分支（+3），形成真实的 M 差异。
    writeFile(repo.dir, 'packages/p/src/pick.mjs', [
      'export function pick(flag) {',
      '  if (flag) {',
      '    return 1;',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join('\n'));
    const lcov = generateLcov(repo.dir, { testFile: 'test/pick.test.mjs' });
    assert.equal(lcov.status, 0, lcov.stdout + lcov.stderr);
    // 真实 LCOV：FNDA 非零，且变更分支行 DA 命中。
    assert.match(lcov.lcovText, /FNDA:1,pick/);
    assert.match(lcov.lcovText, /^DA:3,1$/m);
    const jsonFile = path.join(tempDir('git-diff-coverage-json-'), 'report.json');
    const result = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcov.lcovPath, `--json=${jsonFile}`], { cwd: repo.dir });
    const report = readJsonFile(jsonFile);
    const entry = report.files.find((file) => file.path === 'packages/p/src/pick.mjs');
    assert.ok(entry, 'pick.mjs 必须出现在报告里');
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.equal(report.status, STATUS.PASS);
    assert.ok(report.denominator > 0);
    assert.equal(report.numerator, report.denominator, 'FNDA>0 的多行函数体不得被补强成未覆盖');
    assert.equal(entry.uncovered, 0);
    assert.equal(entry.suspicious.length, 0);
  } finally {
    repo.cleanup();
  }
});

test('end-to-end: changed-but-unloaded module fails closed and is not counted as 0%', { skip: !GIT_AVAILABLE && 'git 不可用' }, () => {
  const repo = createFixtureRepo({
    files: {
      'package.json': '{"name":"fixture","type":"module","private":true}\n',
      'packages/p/src/a.mjs': 'export function a() { return 1; }\n',
      'test/a.test.mjs': [
        "import test from 'node:test';",
        "import { a } from '../packages/p/src/a.mjs';",
        "test('a', () => { if (a() !== 1) throw new Error('bad'); });",
        '',
      ].join('\n'),
    },
  });
  try {
    writeFile(repo.dir, 'packages/p/src/orphan.mjs', 'export function neverLoaded() { return 1; }\n');
    const lcov = generateLcov(repo.dir, { testFile: 'test/a.test.mjs' });
    assert.equal(lcov.status, 0, lcov.stdout + lcov.stderr);
    const jsonFile = path.join(repo.dir, 'report.json');
    const result = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcov.lcovPath, `--json=${jsonFile}`], { cwd: repo.dir });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = readJsonFile(jsonFile);
    assert.equal(report.status, STATUS.FAIL);
    const orphan = report.files.find((file) => file.path === 'packages/p/src/orphan.mjs');
    assert.ok(orphan, '未加载的变更文件必须出现在报告里');
    assert.equal(orphan.recordStatus, 'missing');
    assert.ok(orphan.noRecord > 0);
    assert.equal(report.denominator, 0, '缺记录行不进分母');
    assert.ok(report.problems.some((problem) => problem.code === 'NO_RECORD' && problem.path === 'packages/p/src/orphan.mjs'));
    // 控制台不应把"缺数据"说成 100% 或通过。
    assert.doesNotMatch(result.stdout, /结论：PASS/);
    assert.match(result.stdout, /NO_RECORD/);
  } finally {
    repo.cleanup();
  }
});

test('end-to-end: docs/test-only diff is not-applicable, not a fake pass', { skip: !GIT_AVAILABLE && 'git 不可用' }, () => {
  const repo = createFixtureRepo({
    files: {
      'package.json': '{"name":"fixture","type":"module","private":true}\n',
      'packages/p/src/a.mjs': 'export function a() { return 1; }\n',
      'docs/guide.md': '# guide\n',
    },
  });
  try {
    writeFile(repo.dir, 'docs/guide.md', '# guide\n\nmore words\n');
    writeFile(repo.dir, 'packages/p/test/extra.test.mjs', "import test from 'node:test';\ntest('x', () => {});\n");
    // 只动测试与文档：测试自己不会出现在 LCOV，LCOV 可能只有 TN:；空分母必须明确判 not-applicable。
    const lcovPath = path.join(tempDir('git-diff-coverage-empty-lcov-'), 'lcov.info');
    fs.writeFileSync(lcovPath, 'TN:\n', 'utf8');
    const result = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcovPath], { cwd: repo.dir });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /NOT-APPLICABLE/);
    assert.match(result.stdout, /不适用原因：ONLY_EXCLUDED_CHANGES/);
    const json = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcovPath, '--json=-'], { cwd: repo.dir });
    const report = JSON.parse(json.stdout);
    assert.equal(report.status, STATUS.NOT_APPLICABLE);
    assert.equal(report.denominator, 0);
    const included = new Set(report.seed.filter((item) => item.included).map((item) => item.path));
    assert.equal(included.size, 0);
    assert.deepEqual(report.seed.map((item) => item.path).sort(), ['docs/guide.md', 'packages/p/test/extra.test.mjs']);
  } finally {
    repo.cleanup();
  }
});

test('end-to-end: changed production file with an uncovered modified region fails with exact gap and is git-safe', { skip: !GIT_AVAILABLE && 'git 不可用' }, () => {
  const repo = createFixtureRepo({
    files: {
      'package.json': '{"name":"fixture","type":"module","private":true}\n',
      'packages/p/src/calc.mjs': 'export function used() { return 1; }\n',
      'test/calc.test.mjs': [
        "import test from 'node:test';",
        "import { used } from '../packages/p/src/calc.mjs';",
        "test('used', () => { used(); });",
        '',
      ].join('\n'),
    },
  });
  try {
    // 修改：在原模块里追加一个测试从不调用的函数（被加载但未执行）。
    writeFile(repo.dir, 'packages/p/src/calc.mjs', [
      'export function used() { return 1; }',
      'export function unused(a) {',
      '  return a * 2;',
      '}',
      '',
    ].join('\n'));
    const before = trackedStatus(repo.dir);
    const lcov = generateLcov(repo.dir, { testFile: 'test/calc.test.mjs' });
    assert.equal(lcov.status, 0, lcov.stdout + lcov.stderr);
    const result = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcov.lcovPath], { cwd: repo.dir });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /结论：FAIL/);
    assert.match(result.stdout, /缺口 \d+ 行/);
    assert.equal(trackedStatus(repo.dir), before, '工具不得改变工作树/索引状态（不 stage、不 commit）');
  } finally {
    repo.cleanup();
  }
});

test('cli contract: missing or unknown arguments exit 2 without inventing data', { skip: !GIT_AVAILABLE && 'git 不可用' }, () => {
  const repo = createFixtureRepo({ files: { 'package.json': '{"name":"fixture","type":"module"}\n' } });
  try {
    const lcovPath = path.join(repo.dir, 'empty.info');
    fs.writeFileSync(lcovPath, '', 'utf8');
    const missingBase = runCli(['--candidate-root', repo.dir, '--lcov', lcovPath], { cwd: repo.dir });
    assert.equal(missingBase.status, 2);
    assert.match(missingBase.stderr, /--base/);

    const missingLcov = runCli(['--base', 'base', '--candidate-root', repo.dir], { cwd: repo.dir });
    assert.equal(missingLcov.status, 2);
    assert.match(missingLcov.stderr, /--lcov/);

    const badBase = runCli(['--base', 'no-such-rev', '--candidate-root', repo.dir, '--lcov', lcovPath], { cwd: repo.dir });
    assert.equal(badBase.status, 2);
    assert.match(badBase.stdout + badBase.stderr, /--base/);

    const badThreshold = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcovPath, '--threshold', '98.5'], { cwd: repo.dir });
    assert.equal(badThreshold.status, 2);

    const unknown = runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcovPath, '--wat'], { cwd: repo.dir });
    assert.equal(unknown.status, 2);

    // 只读：CLI 运行前后 git status 不变。
    // 只读：CLI 运行前后已跟踪文件的 git status 不变。
    const before = trackedStatus(repo.dir);
    runCli(['--base', 'base', '--candidate-root', repo.dir, '--lcov', lcovPath], { cwd: repo.dir });
    assert.equal(trackedStatus(repo.dir), before);
  } finally {
    repo.cleanup();
  }
});
