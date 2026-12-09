#!/usr/bin/env node
/**
 * Git 增量覆盖率门（LoopForge「Git 增量交付 · 98% 覆盖率」的最小独立组件）
 * ────────────────────────────────────────────────────────────────────────
 * 分数口径（单一事实源，全程整数比较）：
 *   分母 = 「本次 Git 变更新增/修改、位于隔离候选根目录下、可执行的生产 JS 行」
 *   分子 = 「其中被 Node test runner 生成的 LCOV 明确记录执行行数 > 0 的行」
 *   门槛 = 分子 × 100 >= 98 × 分母（精确整数，不经过浮点百分比）
 *
 * 关键守则（为什么这样算）：
 *   1. fail-closed：变更的源码行在 LCOV 里完全没有记录（未加载 / 测试没跑到该文件）→
 *      列为 [NO_RECORD]，**不进分母也不进分子**，但整次判定**失败**。缺数据绝不当 100%，
 *      也绝不悄悄按「未覆盖」压低分数。
 *   2. 空分母 → 结论 not-applicable（明确不适用），原因写进报告；只有"没有生产可执行源码变更"时才可能为空。
 *   3. 无法确认的「新增代码」不猜：缺文件记录、记录被截断、`-` 计数（uncovered block /
 *      该行无覆盖数据）全部走 fail-closed，绝不按 0 计入分母。
 *   4. LCOV 必须是同一快照：同一文件多条记录（Node 会写成 `SF:<file> [<worker>]`）取**并集最大计数**，
 *      绝不相加，也绝不只取最好的一条；LCOV 里出现候选树以外的 SF → fail-closed。
 *   5. 保守裁剪：注释/文档/指令行即使被 V8 记成执行也不进分母；未知扩展名的变更不会被静默忽略，逐条列入 seed。
 *
 * Node LCOV 的已知限制（见 LCOV_LIMITATIONS，写入报告）：
 *   LCOV **没有列级计数**：`const a = 1; return a;` 执行到声明就算整行执行。因此口径是**行级下界**；
 *   为抵消虚高，LCOV 已报告函数的函数体行（与 `FN` 起点同缩进、且其下不出现更低缩进）在该行未执行时
 *   一律按「函数体未执行」计为未覆盖，并额外标出「函数体未执行但函数被调用过」的可疑行。
 *   本工具不采集覆盖、不执行测试，LCOV 必须由同一候选目录的 Node test runner 生成。
 *
 * 参数（全部显式，不读环境变量、不联网、不写 Git、不装依赖）：
 *   --base <rev>            必填。Git 比较基准（commit/tag/分支；必须可解析为提交）
 *   --candidate-root <dir>  必填。隔离候选根目录（Git 工作树以内；LCOV 的 SF 路径按它解析）
 *   --lcov <file>           必填。node --test --experimental-test-coverage --test-reporter=lcov 的输出
 *   --threshold <int>       覆盖率门槛百分比，默认 98（只接受整数）
 *   --production-dir <dir>  可重复。生产代码目录（默认见 DEFAULT_PRODUCTION_DIRS）
 *   --exclude-scripts       不把 scripts/ 下的 .mjs 当作生产代码
 *   --no-untracked          不把未跟踪文件视为新增（默认把非忽略的未跟踪文件计为 A）
 *   --json <file|->         输出机器可读报告（"-" = stdout）
 *   --quiet                 只输出一行结论
 *
 * 退出码（与报告里的 exitCode 一致）：
 *   0 = pass 或 not-applicable（不适用，原因在报告中明确列出）
 *   1 = fail（含缺数据的 fail-closed，或低于门槛）
 *   2 = 参数/环境/输入错误
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SCHEMA_VERSION = 1;
export const DEFAULT_THRESHOLD_PERCENT = 98;

export const EXIT = Object.freeze({ PASS: 0, FAIL: 1, USAGE: 2, NOT_APPLICABLE: 0 });
export const STATUS = Object.freeze({ PASS: 'pass', FAIL: 'fail', NOT_APPLICABLE: 'not-applicable' });

export const SOURCE_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs', '.jsx']);

/** 生产代码目录：位于候选根目录下、路径含以下任一段的 JS 文件才算「生产可执行源码」。 */
export const DEFAULT_PRODUCTION_DIRS = Object.freeze(['packages', 'examples', 'src', 'app', 'lib', 'tools']);

export const TEST_DIR_NAMES = Object.freeze(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'fixtures', '__fixtures__', '__mocks__']);
export const TEST_FILE_PATTERNS = Object.freeze([
  /\.(?:test|spec)\.[cm]?jsx?$/i,
  /^(?:test|tests|spec)\.[cm]?jsx?$/i,
]);
export const DOC_FILE_PATTERN = /\.(?:md|markdown|mdx|txt|rst|adoc)$/i;
export const DOC_DIR_NAMES = Object.freeze(['docs', 'doc', 'documentation']);
/** 生成物/依赖目录永远不算生产源码（即使位于 packages/ 下）。 */
export const EXCLUDED_SEGMENT_PATTERNS = Object.freeze([
  /^node_modules$/i,
  /^(?:dist|build|out|vendor|vendors|third[-_]?party)$/i,
  /^(?:__snapshots__|coverage|\.nyc_output)$/i,
]);
export const GENERATED_FILE_PATTERNS = Object.freeze([
  /\.min\.[cm]?jsx?$/i,
  /\.bundle\.[cm]?jsx?$/i,
  /\.generated\.[cm]?jsx?$/i,
]);

/** 保守裁剪理由（这些行即使被记成执行也不进分母；只会打消虚高，不会压低真实覆盖）。 */
export const REASON = Object.freeze({
  CODE: 'code',
  BLANK: 'blank',
  COMMENT: 'comment',
  DIRECTIVE: 'directive',
});

export const LCOV_LIMITATIONS = Object.freeze([
  'LCOV 没有列级/表达式级计数：一行里声明与调用并存时，执行到声明即记为执行；本工具口径是行级下界。',
  'LCOV 只包含被测进程加载过的文件；未加载的源文件不会出现记录，必须 fail-closed（本工具显式报警，绝不当 100%）。',
  'Node 仅在 `node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=<file>` 下输出 LCOV；普通覆盖率摘要不是 LCOV。',
  'node --test 每个测试文件一个子进程，同一文件可能出现多条记录（SF 带 [worker] 后缀）；计数按并集最大口径合并，不能相加。',
  '测试崩溃/中断时 LCOV 会提前结束：缺 end_of_record 的记录按「无覆盖记录」处理（fail-closed）。',
  '多行函数签名与 `=>` 一行体只能按行近似；本工具用函数体未执行补强，仍可能低估。',
  '本工具不执行测试、不采集覆盖；LCOV 内容本身无法证明它来自同一候选目录的测试运行（来源一致性靠调用方保证）。',
  'JS 词法扫描是保守实现：宁可多算真实代码，也不把代码裁成注释/字符串。',
]);

const SIDE_EFFECTS = Object.freeze({
  gitReadOnlyQueries: true,
  gitStage: false,
  gitCommit: false,
  gitPush: false,
  network: false,
  installsDependencies: false,
  readsRealCredentials: false,
  writesFiles: false,
});

const DEFAULT_LIMITATIONS = Object.freeze([
  '只判定 Git 差异里的可执行生产 JS 行；不改 package.json / CI，也不写任何文件（--json - 只写 stdout）。',
  '未加载或无覆盖记录 = fail-closed：不计分子分母，但判定失败；缺数据从不被当作 100%。',
  '空分母 = not-applicable：明确不适用，既不算通过也不算失败。',
  '不执行 git stage / commit / push；只做 rev-parse / diff / ls-files / cat-file 只读查询。',
]);

const USAGE = [
  '用法：',
  '  node scripts/acceptance/git-diff-coverage.mjs --base <rev> --candidate-root <dir> --lcov <file> [--threshold 98] [--json <file|->] [--quiet]',
  '',
  '退出码：0 = pass / not-applicable；1 = fail（含缺数据的 fail-closed）；2 = 参数/环境/输入错误',
].join('\n');

// ───────────────────────────── 路径工具 ─────────────────────────────

function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

/** 统一路径形态：posix、去掉开头的 ./ 与结尾斜杠；不碰文件系统。 */
export function toRepoRelative(value) {
  let posix = toPosix(String(value)).replace(/^\.\/+/, '');
  while (posix.length > 1 && posix.endsWith('/')) posix = posix.slice(0, -1);
  return posix;
}

function reason(code, detail) {
  return detail ? { code, detail } : { code };
}

function isAbsoluteLike(value) {
  return path.posix.isAbsolute(toPosix(value)) || /^[A-Za-z]:[\\/]/.test(value);
}

function isUnder(rel, dir) {
  const normalized = toRepoRelative(dir).toLowerCase();
  if (!normalized || normalized === '.') return true;
  const target = rel.toLowerCase();
  return target === normalized || target.startsWith(`${normalized}/`);
}

/**
 * 把候选树内/仓库内路径分类：production / script / test / doc / other / private / ignored / outside。
 * `rootPrefix` 用于把绝对路径先剥成候选树相对路径（LCOV 的 SF 可能是绝对路径）。
 * 纯函数：不做文件系统访问，结论只看路径形态。
 *
 * @param {string} filePath
 * @param {{rootPrefix?: string, productionDirs?: readonly string[], scriptsDir?: string, excludeScripts?: boolean}} [options]
 * @returns {{path: string, kind: string, reasons: Array<{code: string, detail?: string}>}}
 */
export function classifyPath(filePath, options = {}) {
  const { rootPrefix = '', scriptsDir = 'scripts', excludeScripts = false } = options;
  const productionDirs = (options.productionDirs ?? DEFAULT_PRODUCTION_DIRS).map((dir) => toRepoRelative(dir).toLowerCase());
  let rel = toRepoRelative(filePath);
  if (isAbsoluteLike(filePath)) {
    const prefix = toRepoRelative(rootPrefix);
    if (!prefix) return { path: rel, kind: 'outside', reasons: [reason('OUTSIDE_CANDIDATE_ROOT')] };
    const prefixLower = prefix.toLowerCase();
    const relLower = rel.toLowerCase();
    if (relLower === prefixLower) rel = '.';
    else if (relLower.startsWith(`${prefixLower}/`)) rel = rel.slice(prefix.length + 1);
    else return { path: rel, kind: 'outside', reasons: [reason('OUTSIDE_CANDIDATE_ROOT')] };
  }
  if (!rel || rel === '.' || rel.startsWith('../') || rel.includes('/../') || /^[A-Za-z]:/.test(rel)) {
    return { path: rel, kind: 'outside', reasons: [reason('OUTSIDE_CANDIDATE_ROOT')] };
  }
  const segments = rel.split('/');
  const base = segments.at(-1) ?? '';
  const parents = segments.slice(0, -1).map((segment) => segment.toLowerCase());

  if (base.toLowerCase() === 'config.local.json' || /\.config\.local\.json$/i.test(base) || parents.includes('data')) {
    return { path: rel, kind: 'private', reasons: [reason('PRIVATE_DATA')] };
  }
  if (parents.includes('node_modules') || parents.includes('.git')) {
    return { path: rel, kind: 'private', reasons: [reason('DEPENDENCY_OR_GIT_INTERNALS')] };
  }
  if (/\.log$/i.test(base) || /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i.test(base)) {
    return { path: rel, kind: 'ignored', reasons: [reason('IGNORED_ARTIFACT')] };
  }
  if (TEST_FILE_PATTERNS.some((pattern) => pattern.test(base))) {
    return { path: rel, kind: 'test', reasons: [reason('TEST_FILE')] };
  }
  if (parents.some((segment) => TEST_DIR_NAMES.includes(segment))) {
    return { path: rel, kind: 'test', reasons: [reason('TEST_DIR')] };
  }
  if (DOC_FILE_PATTERN.test(base) || parents.some((segment) => DOC_DIR_NAMES.includes(segment))) {
    return { path: rel, kind: 'doc', reasons: [reason('DOC')] };
  }
  if (parents.concat(base.toLowerCase()).some((segment) => EXCLUDED_SEGMENT_PATTERNS.some((pattern) => pattern.test(segment)))) {
    return { path: rel, kind: 'other', reasons: [reason('GENERATED_OR_DEPENDENCY_DIR')] };
  }
  if (GENERATED_FILE_PATTERNS.some((pattern) => pattern.test(base))) {
    return { path: rel, kind: 'other', reasons: [reason('GENERATED_FILE')] };
  }
  if (!SOURCE_EXTENSIONS.includes(path.posix.extname(base).toLowerCase())) {
    return { path: rel, kind: 'other', reasons: [reason('NOT_SOURCE_EXTENSION')] };
  }
  if (isUnder(rel, scriptsDir)) {
    if (excludeScripts) return { path: rel, kind: 'other', reasons: [reason('SCRIPTS_EXCLUDED')] };
    return { path: rel, kind: 'script', reasons: [reason('SCRIPTS_DIR')] };
  }
  if (!parents.some((segment) => productionDirs.includes(segment))) {
    return { path: rel, kind: 'other', reasons: [reason('OUTSIDE_PRODUCTION_DIRS')] };
  }
  return { path: rel, kind: 'production', reasons: [] };
}

/** 生产文件的模块类型：.mjs/.jsx → module；.js/.cjs 等按最近的 package.json `type`。 */
export function moduleKindFor(absFile, { readFile = (file) => fs.readFileSync(file, 'utf8'), exists = (file) => fs.existsSync(file) } = {}) {
  const ext = path.extname(absFile).toLowerCase();
  if (ext === '.mjs' || ext === '.jsx') return 'module';
  let dir = path.dirname(absFile);
  for (;;) {
    const candidate = path.join(dir, 'package.json');
    if (exists(candidate)) {
      try {
        return JSON.parse(readFile(candidate)).type === 'module' ? 'module' : 'commonjs';
      } catch {
        return 'commonjs';
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return 'commonjs';
    dir = parent;
  }
}

// ───────────────────────────── 纯函数：可执行行分析 ─────────────────────────────

const REGEX_PRECEDING_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
const REGEX_PRECEDING_CHARS = new Set('=(,:[!&|?{};+-*%<>~^'.split(''));

/**
 * 单行 JS 词法扫描（保守实现）。只回答两件事：
 *   1. 这一行除注释/字符串之外是否还有代码 token（没有 → 整行注释 / 空白 / 指令）；
 *   2. 第一个代码 token 的起点。
 * 跨行状态（块注释、模板字符串）由调用方传入的 state 保持。
 */
function scanLine(line, state) {
  const tokens = [];
  let i = 0;
  let firstCodeStart = -1;
  const markCode = (start) => {
    if (firstCodeStart < 0) firstCodeStart = start;
  };

  /**
   * 从 i 开始扫描模板正文（不含起始反引号）。返回 true = 本行内闭合/进入 ${...} 后可继续，
   * false = 本行结束时仍在模板正文里（下一行仍是模板正文）。
   */
  const scanTemplateBody = () => {
    while (i < line.length) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line[i] === '`') { i += 1; state.inTemplate = false; state.templateExprDepth = 0; return 'closed'; }
      if (line[i] === '$' && line[i + 1] === '{') {
        i += 2;
        state.templateExprDepth = 1;
        return 'expr';
      }
      i += 1;
    }
    return 'open';
  };

  while (i < line.length) {
    if (state.inBlockComment) {
      const end = line.indexOf('*/', i);
      if (end < 0) return { tokens, firstCodeStart };
      i = end + 2;
      state.inBlockComment = false;
      continue;
    }
    if (state.inTemplate || state.templateExprDepth > 0) {
      if (state.inTemplate) {
        // 行首处于模板正文：这里的 `//` / `/*` 只是文本，不是注释；这一行不算可执行代码。
        state.templateContent = true;
        const result = scanTemplateBody();
        if (result === 'closed' || result === 'expr') continue;
        return { tokens, firstCodeStart, templateContent: true };
      }
      // 模板表达式 ${...} 内：括号配对，归零后回到模板正文继续扫描。
      const char = line[i];
      if (char === '{') { state.templateExprDepth += 1; i += 1; continue; }
      if (char === '}') {
        state.templateExprDepth -= 1;
        i += 1;
        if (state.templateExprDepth === 0) {
          state.inTemplate = true;
          const result = scanTemplateBody();
          if (result === 'closed' || result === 'expr') continue;
          return { tokens, firstCodeStart };
        }
        continue;
      }
      // 表达式内部按普通代码处理（字符串、正则、注释都可能出现）：走下面的通用分支。
    }

    const char = line[i];
    if (/\s/.test(char)) { i += 1; continue; }
    if (char === '/' && line[i + 1] === '/') return { tokens, firstCodeStart };
    if (char === '/' && line[i + 1] === '*') {
      state.inBlockComment = true;
      i += 2;
      continue;
    }
    if (char === '"' || char === "'") {
      markCode(i);
      tokens.push({ kind: 'string', value: char });
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') { i += 2; continue; }
        if (line[i] === char) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (char === '`') {
      markCode(i);
      tokens.push({ kind: 'template', value: '`' });
      i += 1;
      const result = scanTemplateBody();
      if (result === 'open') state.inTemplate = true;
      continue;
    }
    if (char === '/' && isRegexStart(tokens.at(-1))) {
      const end = findRegexEnd(line, i);
      markCode(i);
      tokens.push({ kind: 'regex', value: '/' });
      i = end > 0 ? end : line.length;
      continue;
    }
    if (/[\w$]/.test(char)) {
      const match = /^[\w$]+/.exec(line.slice(i));
      const word = match ? match[0] : char;
      markCode(i);
      tokens.push({ kind: 'word', value: word });
      i += word.length;
      continue;
    }
    markCode(i);
    tokens.push({ kind: 'char', value: char });
    i += 1;
  }
  return { tokens, firstCodeStart };
}

function isRegexStart(last) {
  if (!last) return true;
  if (last.kind === 'word') return REGEX_PRECEDING_WORDS.has(last.value);
  if (last.kind === 'char' || last.kind === 'regex') return REGEX_PRECEDING_CHARS.has(last.value);
  return false;
}

function findRegexEnd(line, from) {
  let i = from + 1;
  let inClass = false;
  while (i < line.length) {
    const char = line[i];
    if (char === '\\') { i += 2; continue; }
    if (char === '[') { inClass = true; i += 1; continue; }
    if (char === ']') { inClass = false; i += 1; continue; }
    if (char === '/' && !inClass) {
      i += 1;
      while (i < line.length && /[A-Za-z]/.test(line[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
}

function indentOf(line) {
  let count = 0;
  for (const char of line) {
    if (char === ' ') count += 1;
    else if (char === '\t') count += 4;
    else break;
  }
  return count;
}

/**
 * 计算文件的可执行行。
 * @param {string} source
 * @returns {{lines: Array<{line: number, executable: boolean, reason: string, indent: number}>, counts: {code: number, comment: number, directive: number, blank: number}, unterminated: boolean}}
 */
export function analyzeSource(source) {
  const physical = String(source ?? '').split(/\r\n|\r|\n|\u2028|\u2029/);
  const state = { inBlockComment: false, inTemplate: false, templateExprDepth: 0 };
  const scanned = physical.map((text) => {
    // 只有"行首就在模板正文里"才把整行记为模板正文；由本行代码开头的模板不算（行内闭合时它仍是代码）。
    const startedInTemplate = state.inTemplate && state.templateExprDepth === 0;
    const result = scanLine(text, state);
    return { ...result, templateContent: startedInTemplate && result.templateContent === true };
  });
  const unterminated = state.inBlockComment || state.inTemplate || state.templateExprDepth > 0;
  const lines = physical.map((text, index) => {
    const trimmed = text.trim();
    const indent = indentOf(text);
    const result = scanned[index];
    if (trimmed.length === 0) return { line: index + 1, executable: false, reason: REASON.BLANK, indent };
    if (result.templateContent) return { line: index + 1, executable: false, reason: REASON.BLANK, indent };
    if (index === 0 && trimmed.startsWith('#!')) return { line: index + 1, executable: false, reason: REASON.DIRECTIVE, indent };
    if (/^(['"])use (?:strict|asm)\1;?$/.test(trimmed)) return { line: index + 1, executable: false, reason: REASON.DIRECTIVE, indent };
    if (result.tokens.length === 0) return { line: index + 1, executable: false, reason: REASON.COMMENT, indent };
    return { line: index + 1, executable: true, reason: REASON.CODE, indent };
  });
  const counts = { code: 0, comment: 0, directive: 0, blank: 0 };
  for (const entry of lines) {
    if (entry.reason === REASON.CODE) counts.code += 1;
    else counts[entry.reason] += 1;
  }
  return { lines, counts, unterminated };
}

/** 1-based 可执行行号（供测试与调用方核对）。 */
export function executableLinesOf(source) {
  return analyzeSource(source).lines.filter((entry) => entry.executable).map((entry) => entry.line);
}

/**
 * 「LCOV 已报告函数」的函数体行：从 FN 起点开始、缩进高于该函数的行（遇到缩进回到起始层即停）。
 * 这些行在 LCOV 该行未执行时按函数体未执行补强为未覆盖（抵消「只执行到声明就算执行」的虚高）。
 * 对真实代码取下界：严格 `> 起始缩进`，与函数起点同缩进的行（如声明式类的字段、下一个函数的起点）
 * 一律不纳入，避免把相邻代码算进函数体。
 *
 * @param {Array<{line: number, executable: boolean, indent: number}>} lines
 * @param {Iterable<number>} functionLines FN 起点（1-based）
 * @returns {Map<number, number[]>} FN 起点 → 函数体行号（不含起点本身）
 */
export function functionBodyLines(lines, functionLines) {
  const result = new Map();
  for (const anchor of functionLines) {
    const entry = lines[anchor - 1];
    if (!entry) continue;
    const body = [];
    for (let index = anchor; index < lines.length; index += 1) {
      const candidate = lines[index];
      if (candidate.indent <= entry.indent) break;
      body.push(candidate.line);
    }
    if (body.length > 0) result.set(anchor, body);
  }
  return result;
}

// ───────────────────────────── 纯函数：LCOV 解析 ─────────────────────────────

/** Node 的 SF 有时写成 `SF:<path> [<worker>]`：剥掉 worker 后缀（只影响形如 ` [1/2]` 的结尾）。 */
export function stripWorkerSuffix(sf) {
  return String(sf ?? '').replace(/ \[\d+(?:\/[^\]]*)?\]$/, '');
}

/**
 * LCOV 解析。不认识的标签忽略；结构错误直接报错（调用方转为输入错误，退出 2）。
 * 同一文件的多条记录**不合并**——并集口径属于 evaluateCoverage。
 * @param {string} text
 */
export function parseLcov(text) {
  const source = String(text ?? '');
  const records = [];
  const warnings = [];
  let current = null;
  const lines = source.split(/\r\n|\n|\r/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const lineNumber = index + 1;
    const colon = line.indexOf(':');
    const tag = colon >= 0 ? line.slice(0, colon) : line;
    const value = colon >= 0 ? line.slice(colon + 1) : '';
    if (tag === 'SF') {
      if (current) {
        current.unterminated = true;
        warnings.push(reason('MISSING_END_OF_RECORD', current.sf));
        records.push(current);
      }
      current = { sf: value, lines: new Map(), functions: new Map(), fnda: new Map(), unterminated: false };
      return;
    }
    if (tag === 'end_of_record') {
      if (current) records.push(current);
      else warnings.push(reason('END_WITHOUT_SF'));
      current = null;
      return;
    }
    if (!current) {
      if (tag === 'TN' || tag === '') return;
      warnings.push(reason('LINE_OUTSIDE_RECORD', tag));
      return;
    }
    if (tag === 'DA') {
      const parts = value.split(',');
      const lineNo = Number(parts[0]);
      if (!Number.isInteger(lineNo) || lineNo <= 0 || parts.length < 2) {
        throw new Error(`LCOV DA 行格式非法（${current.sf}，文件第 ${lineNumber} 行）：${line}`);
      }
      const rawHits = parts[1].trim();
      const hits = rawHits === '-' ? null : Number(rawHits);
      if (hits !== null && (!Number.isInteger(hits) || hits < 0)) {
        throw new Error(`LCOV DA 计数非法（${current.sf}，文件第 ${lineNumber} 行）：${line}`);
      }
      const previous = current.lines.get(lineNo);
      if (previous === undefined || previous === null) current.lines.set(lineNo, hits);
      else if (hits !== null) current.lines.set(lineNo, Math.max(previous, hits));
      return;
    }
    if (tag === 'FN') {
      const comma = value.lastIndexOf(',');
      const lineNo = Number(value.slice(0, Math.max(0, comma)));
      if (!Number.isInteger(lineNo) || lineNo <= 0) {
        throw new Error(`LCOV FN 行格式非法（${current.sf}，文件第 ${lineNumber} 行）：${line}`);
      }
      const name = comma >= 0 ? value.slice(comma + 1) : '';
      const existing = current.functions.get(lineNo);
      if (existing) existing.names.add(name);
      else current.functions.set(lineNo, { line: lineNo, names: new Set([name]) });
      return;
    }
    if (tag === 'FNDA') {
      const comma = value.indexOf(',');
      if (comma < 0) throw new Error(`LCOV FNDA 行格式非法（${current.sf}，文件第 ${lineNumber} 行）：${line}`);
      const count = Number(value.slice(0, comma));
      if (!Number.isInteger(count) || count < 0) {
        throw new Error(`LCOV FNDA 计数非法（${current.sf}，文件第 ${lineNumber} 行）：${line}`);
      }
      const name = value.slice(comma + 1);
      current.fnda.set(name, Math.max(current.fnda.get(name) ?? 0, count));
      return;
    }
    // LH/LF/FNF/FNH/BRDA/BRF/BRH/TN 等汇总字段不进判定：一律以逐行 DA 为准。
  });
  if (current) {
    current.unterminated = true;
    warnings.push(reason('MISSING_END_OF_RECORD', current.sf));
    records.push(current);
  }
  for (const record of records) {
    record.functionHits = new Map();
    for (const fn of record.functions.values()) {
      let hits = null;
      for (const name of fn.names) {
        if (!record.fnda.has(name)) continue;
        hits = Math.max(hits ?? 0, record.fnda.get(name));
      }
      record.functionHits.set(fn.line, hits);
    }
    delete record.fnda;
  }
  if (records.length === 0 && source.trim()) {
    // 真实 Node LCOV 在"只加载了内联/测试文件、没有任何生产源文件"时只输出 `TN:`（没有 SF 段）。
    // 这是合法的覆盖产物，不是损坏：evaluateCoverage 会把空分母明确判为 not-applicable。
    const onlyHeader = source.split(/\r\n|\n|\r/).every((line) => line.trim() === '' || line.trim() === 'TN:' || line.startsWith('TN:'));
    if (onlyHeader) {
      warnings.push(reason('NO_SOURCE_RECORDS', 'LCOV 只有 TN 头、没有任何 SF 记录（测试没有加载生产源码）；空分母按 not-applicable 处理'));
      return { records, warnings };
    }
    throw new Error('LCOV 内容无法识别（没有任何 SF 记录）；请用 --test-reporter=lcov 生成');
  }
  return { records, warnings };
}

// ───────────────────────────── 纯函数：Git 差异 ─────────────────────────────

/**
 * 解析 `git diff --unified=0` 输出：返回新文件侧的新增/修改行号（1-based）。
 * `@@ -a,b +c,d @@` 中 d 个行号都属于"新增/修改"；纯删除块（d=0）不产生任何行。
 */
export function parseUnifiedDiff(text) {
  const changed = new Set();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let offset = 0; offset < count; offset += 1) changed.add(start + offset);
  }
  return changed;
}

/**
 * 解析 `git diff --name-status -z` 的输出；也接受普通（制表符分隔）输出作为退化路径。
 * @param {string} buffer
 * @param {{nulSeparated?: boolean}} [options]
 */
export function parseNameStatus(buffer, options = {}) {
  const text = String(buffer ?? '');
  const nulSeparated = options.nulSeparated ?? text.includes('\0');
  const files = [];
  if (nulSeparated) {
    const parts = text.split('\0');
    while (parts.length && parts.at(-1) === '') parts.pop();
    for (let index = 0; index < parts.length;) {
      const status = parts[index] ?? '';
      const letter = status.charAt(0).toUpperCase();
      if (letter === 'R' || letter === 'C') {
        files.push({ status: letter, oldPath: parts[index + 1] ?? '', path: parts[index + 2] ?? '' });
        index += 3;
      } else {
        files.push({ status: letter || 'M', oldPath: letter === 'D' ? (parts[index + 1] ?? '') : null, path: parts[index + 1] ?? '' });
        index += 2;
      }
    }
    return files;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.split('\t');
    const letter = (fields[0] ?? '').trim().charAt(0).toUpperCase();
    if (letter === 'R' || letter === 'C') files.push({ status: letter, oldPath: fields[1] ?? '', path: fields[2] ?? '' });
    else files.push({ status: letter || 'M', oldPath: letter === 'D' ? (fields[1] ?? '') : null, path: fields[1] ?? '' });
  }
  return files;
}

/** 从 `diff --git a/<path> b/<path>` 头里取出新侧路径（二进制文件没有 hunk，靠它识别）。 */
export function pathFromGitHeader(line) {
  const match = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(String(line ?? ''));
  return match ? unquoteGitPath(match[2]) : null;
}

function unquoteGitPath(value) {
  const text = String(value ?? '');
  const quoted = /^"(.*)"$/.exec(text);
  if (!quoted) return text;
  const escapes = { n: '\n', t: '\t', '"': '"', '\\': '\\', r: '\r' };
  return quoted[1].replace(/\\([0-7]{3}|.)/g, (all, code) => {
    if (/^[0-7]{3}$/.test(code)) return String.fromCharCode(parseInt(code, 8));
    return escapes[code] ?? all;
  });
}

// ───────────────────────────── Git 只读访问 ─────────────────────────────

const GIT_CONFIG = ['--no-pager', '--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'color.ui=never', '-c', 'diff.external='];

function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_PAGER;
  delete env.PAGER;
  delete env.GIT_EXTERNAL_DIFF;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.NO_COLOR = '1';
  return env;
}

/** 只读 git 调用；失败抛错（code=GIT_MISSING/GIT_FAILED），由调用方决定退出码。 */
function runGit(cwd, args, { buffer = false } = {}) {
  const result = spawnSync('git', [...GIT_CONFIG, ...args], {
    cwd,
    env: gitEnv(),
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    const error = new Error(`无法执行 git：${result.error.code ?? result.error.message}`);
    error.code = 'GIT_MISSING';
    throw error;
  }
  if (result.status !== 0) {
    const stderr = buffer ? (result.stderr?.toString('utf8') ?? '') : (result.stderr ?? '');
    const error = new Error(`git ${args.join(' ')} 失败（exit ${result.status}）：${stderr.trim().split('\n')[0] ?? ''}`);
    error.code = 'GIT_FAILED';
    throw error;
  }
  return buffer ? (result.stdout ?? Buffer.alloc(0)) : String(result.stdout ?? '');
}

function canonical(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 校验候选根目录与 base：base 必须是可解析的提交，候选根必须在 Git 工作树内。
 * @returns {{ok: true, candidateRoot: string, repoRoot: string, gitSubdir: string, base: string, baseCommit: string, headCommit: string|null, mode: string} | {ok: false, error: {code: string, message: string}}}
 */
export function inspectCandidate({ candidateRoot, base }) {
  if (!candidateRoot) return { ok: false, error: { code: 'USAGE', message: '必须显式提供 --candidate-root <dir>' } };
  if (!base || !String(base).trim()) return { ok: false, error: { code: 'USAGE', message: '必须显式提供 --base <rev>' } };
  const rootReal = canonical(path.resolve(String(candidateRoot)));
  if (!rootReal) return { ok: false, error: { code: 'USAGE', message: `--candidate-root 不存在：${candidateRoot}` } };
  if (!fs.statSync(rootReal).isDirectory()) return { ok: false, error: { code: 'USAGE', message: `--candidate-root 不是目录：${candidateRoot}` } };
  let topLevel;
  try {
    topLevel = runGit(rootReal, ['rev-parse', '--show-toplevel']).trim();
  } catch (error) {
    return { ok: false, error: { code: 'USAGE', message: `候选根目录不在 Git 工作树内（必须显式提供 Git base）：${error.message}` } };
  }
  const repoRoot = canonical(topLevel);
  if (!repoRoot) return { ok: false, error: { code: 'USAGE', message: 'Git 工作树根目录不可解析' } };
  if (rootReal !== repoRoot && !isInside(repoRoot, rootReal)) {
    return { ok: false, error: { code: 'USAGE', message: '隔离候选根目录必须在 Git 工作树之内（工作树本身或其子目录）' } };
  }
  const gitSubdir = rootReal === repoRoot ? '' : path.relative(repoRoot, rootReal).replace(/\\/g, '/');
  let baseCommit = '';
  try {
    baseCommit = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${String(base).trim()}^{commit}`]).trim();
  } catch {
    baseCommit = '';
  }
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(baseCommit)) {
    return { ok: false, error: { code: 'USAGE', message: `--base 不是可解析的 Git 提交：${String(base)}` } };
  }
  let headCommit = null;
  try {
    headCommit = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']).trim() || null;
  } catch {
    headCommit = null;
  }
  return { ok: true, candidateRoot: rootReal, repoRoot, gitSubdir, base: String(base).trim(), baseCommit, headCommit, mode: 'base-worktree' };
}

/**
 * 收集「base ── 当前候选树」的变更文件清单与新文件侧行号。
 * 比较口径（写进报告）：
 *   - 已跟踪文件：`git diff <base>`（候选树工作副本，含未暂存改动）；
 *   - 未跟踪且未被忽略的文件：计为 A（新增），可用 includeUntracked:false 关闭；
 *   - 删除文件：列出且 kind=deleted，不计入分母；重命名按新路径计。
 * 只做 diff / ls-files 只读查询，不 stage / commit / push。
 *
 * @returns {{ok: true, files: Array<{path: string, status: string, oldPath: string|null, kind: string, reasons: Array<any>, lines: number[]|null, binary: boolean}>, warnings: Array<any>, session: object} | {ok: false, error: {code: string, message: string}}}
 */
export function collectGitChanges({ candidateRoot, base }, options = {}) {
  const { productionDirs, excludeScripts = false, includeUntracked = true, scriptsDir = 'scripts' } = options;
  const session = inspectCandidate({ candidateRoot, base });
  if (!session.ok) return session;
  const { repoRoot, gitSubdir, baseCommit } = session;
  const classifyOptions = { rootPrefix: gitSubdir ? `${gitSubdir}/` : '', productionDirs, excludeScripts, scriptsDir };
  const pathspec = [...(gitSubdir ? [`--relative=${gitSubdir}`] : []), '--', '.'];
  const warnings = [];
  let rawFiles;
  try {
    rawFiles = parseNameStatus(runGit(repoRoot, ['diff', baseCommit, '--name-status', '-z', '-M', ...pathspec]));
    if (includeUntracked) {
      const tracked = new Set(rawFiles.map((file) => file.path));
      const prefix = gitSubdir ? `${gitSubdir}/` : '';
      const untracked = runGit(repoRoot, [
        '--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', gitSubdir || '.',
      ]);
      for (const fullPath of untracked.split('\0')) {
        const entry = fullPath.slice(prefix.length);
        if (!entry || tracked.has(entry)) continue;
        rawFiles.push({ status: 'A', oldPath: null, path: entry });
        tracked.add(entry);
      }
    }
  } catch (error) {
    return { ok: false, error: { code: 'GIT_FAILED', message: error.message } };
  }
  const files = [];
  try {
    for (const entry of rawFiles) {
      const relPath = toRepoRelative(entry.path);
      const record = {
        path: relPath,
        status: entry.status,
        oldPath: entry.oldPath ? toRepoRelative(entry.oldPath) : null,
        kind: 'other',
        reasons: [],
        lines: null,
        binary: false,
      };
      files.push(record);
      if (record.status === 'D') {
        record.kind = 'deleted';
        record.reasons = [reason('DELETED')];
        continue;
      }
      const classified = classifyPath(relPath, classifyOptions);
      record.kind = classified.kind;
      record.reasons = classified.reasons;
      if (!relPath) continue;
      if (/[\r\n]/.test(relPath)) {
        warnings.push(reason('WEIRD_PATH', `变更路径含换行，无法可靠取 diff：${JSON.stringify(relPath)}`));
        record.kind = 'other';
        record.reasons = [reason('UNPARSABLE_PATH')];
        continue;
      }
      if (record.status === 'A') continue;
      const diffText = runGit(repoRoot, [
        '--literal-pathspecs', 'diff', baseCommit, '--no-color', '--no-ext-diff', '--text', '--unified=0',
        '--', `./${gitSubdir ? `${gitSubdir}/` : ''}${relPath}`,
      ]);
      record.lines = [...parseUnifiedDiff(diffText)].sort((a, b) => a - b);
      if (/^Binary files |^GIT binary patch/m.test(diffText)) record.binary = true;
    }
  } catch (error) {
    return { ok: false, error: { code: 'GIT_FAILED', message: error.message } };
  }
  return { ok: true, files, warnings, session };
}

/**
 * 读取 base 侧源码（按原始 blob，不经过 textconv/smudge/filter——与 git diff --text 同口径）。
 * @returns {{exists: boolean, text: string|null}}
 */
export function readBaseSource(session, repoPath, { status = 'M', oldPath = null } = {}) {
  if (!session?.ok) throw Object.assign(new Error(session?.error?.message ?? '会话无效'), { code: 'USAGE' });
  if (status === 'A') return { exists: false, text: null };
  const relative = (oldPath ?? repoPath).replace(/\\/g, '/');
  const target = session.gitSubdir ? `${session.gitSubdir}/${relative}` : relative;
  const type = runGit(session.repoRoot, ['cat-file', '-t', `${session.baseCommit}:${target}`]).trim();
  if (type !== 'blob') return { exists: false, text: null };
  const blob = runGit(session.repoRoot, ['cat-file', 'blob', `${session.baseCommit}:${target}`], { buffer: true });
  return { exists: true, text: blob.toString('utf8') };
}

// ───────────────────────────── 判定（纯函数核心） ─────────────────────────────

/**
 * 计算变更覆盖率报告。纯函数：不读文件、不跑 Git；所有输入必须显式给出。
 * 决策只有三种：covered / uncovered / no-record。no-record（LCOV 缺失或记录被截断）不贡献分子也不贡献
 * 分母，但会让整次判定失败（fail-closed），绝不按 0% 计入分母来压低分数、也绝不当 100%。
 *
 * @param {object} input
 * @param {Array<{path: string, status?: string, changedLines?: number[]|null, currentSource?: string|null, baseSource?: string|null, kind?: string, why?: string}>} input.files
 *   changedLines=null 表示新增文件（全部行都是新增）；kind 不在 production/script 时整文件排除出分母（并列入 seed）。
 * @param {string} input.lcovText
 * @param {number} [input.thresholdPercent]     默认 98，必须是 1..100 的整数
 * @param {string[]} [input.domainExpansion]    额外纳入分母的补强项：目前支持 'base-function-body'
 * @param {Set<string>|string[]} [input.expectedPaths] 候选树内已知的仓库相对路径（用于判定 LCOV 是否为同一快照、后缀匹配是否唯一）
 * @param {object} [input.git]                  透传进报告（base/baseCommit/headCommit/mode/candidateRoot/repoRoot/gitSubdir）
 * @param {object} [input.lcov]                 { path, sha256, bytes }
 * @param {object} [ctx]                        { limitations?: string[], sideEffects?: object }
 * @returns {object} 报告；同一次调用内 numerator × 100 >= thresholdPercent × denominator 即门槛达成
 */
export function evaluateCoverage(input, ctx = {}) {
  const thresholdPercent = input.thresholdPercent ?? DEFAULT_THRESHOLD_PERCENT;
  if (!Number.isInteger(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent > 100) {
    throw Object.assign(new Error(`门槛必须是 1..100 的整数：${input.thresholdPercent}`), { code: 'USAGE' });
  }
  validateStrictInputs(input);
  const domainExpansion = new Set(input.domainExpansion ?? []);
  const expectedPaths = input.expectedPaths
    ? new Set([...input.expectedPaths].map((item) => toRepoRelative(item).toLowerCase()))
    : null;
  const { records, warnings: parseWarnings } = parseLcov(input.lcovText ?? '');
  const problems = [];
  const notes = [];
  const seed = [];

  for (const warning of parseWarnings) {
    if (warning.code === 'MISSING_END_OF_RECORD') {
      problems.push({ code: 'LCOV_TRUNCATED_RECORD', detail: `LCOV 记录未以 end_of_record 结束：${warning.detail}（该记录按无覆盖记录 fail-closed）` });
    }
  }

  // ① seed：每个变更文件为什么进/不进分母——不适用必须明确列出，不能默默丢。
  const files = input.files ?? [];
  for (const file of files) {
    const kind = file.kind ?? 'production';
    const included = kind === 'production' || kind === 'script';
    const status = file.status ?? (Array.isArray(file.changedLines) ? 'M' : 'A');
    seed.push(included
      ? { path: file.path, status, included: true, kind, lines: Array.isArray(file.changedLines) ? file.changedLines.length : 'all' }
      : { path: file.path, status, included: false, why: kind, reasons: [reason(file.why ?? kind.toUpperCase())] });
  }

  // ② 分母：变更 A 侧（当前文件）的新增/修改可执行行；可选的 base 侧函数体补强。
  const fileEntries = [];
  for (const file of files) {
    const kind = file.kind ?? 'production';
    if (kind !== 'production' && kind !== 'script') continue;
    if (file.status === 'D') continue;
    const analyzed = analyzeSource(String(file.currentSource ?? ''));
    const count = analyzed.lines.length;
    const entry = {
      path: file.path,
      status: file.status ?? 'M',
      added: 0,
      covered: 0,
      uncovered: 0,
      noRecord: 0,
      addedExecutable: 0,
      baseBodyForced: 0,
      recordStatus: 'missing',
      records: 0,
      uncoveredLines: [],
      suspicious: [],
      lines: [],
    };
    const candidates = Array.isArray(file.changedLines)
      ? file.changedLines.filter((lineNo) => Number.isInteger(lineNo) && lineNo >= 1 && lineNo <= count)
      : analyzed.lines.map((item) => item.line);
    if (Array.isArray(file.changedLines) && file.changedLines.some((lineNo) => !Number.isInteger(lineNo) || lineNo < 1 || lineNo > count)) {
      problems.push({
        code: 'CHANGED_LINE_OUT_OF_RANGE',
        path: file.path,
        detail: `Git 报告的新增行号超出当前文件行数（${count}）：diff 与源码不是同一快照，无法判定`,
      });
    }

    const match = matchRecords(records, file.path, expectedPaths);
    entry.records = match.records.length;
    entry.recordStatus = match.records.length === 0 ? 'missing' : (match.usable.length === 0 ? 'truncated' : 'matched');
    const counts = new Map();
    const functionHits = new Map();
    for (const record of match.usable) {
      for (const [lineNo, hits] of record.lines) mergeMax(counts, lineNo, hits);
      for (const [lineNo, hits] of record.functionHits) mergeMax(functionHits, lineNo, hits);
    }

    let forcedFromBase = new Set();
    if (domainExpansion.has('base-function-body') && typeof file.baseSource === 'string') {
      const baseAnalyzed = analyzeSource(file.baseSource);
      const anchors = [...functionHits.keys()].filter((lineNo) => lineNo <= baseAnalyzed.lines.length);
      const body = functionBodyLines(baseAnalyzed.lines, anchors);
      forcedFromBase = new Set([...body.values()].flat());
    }
    const currentBody = functionBodyLines(analyzed.lines, functionHits.keys());
    // 补强只针对「FNDA 明确为 0」的函数体：真实 DA=1（含多行函数内新增分支被命中）必须保留 covered。
    // FNDA 缺失（null/undefined）不推断为 0，交给真实 DA 判定；非零 FNDA 更不强制。
    const currentForced = new Set();
    for (const [anchor, body] of currentBody) {
      if (functionHits.get(anchor) !== 0) continue;
      for (const lineNo of body) currentForced.add(lineNo);
    }

    const domainLines = [];
    for (const lineNo of candidates) {
      if (analyzed.lines[lineNo - 1].executable) {
        entry.addedExecutable += 1;
        domainLines.push(lineNo);
      } else if (forcedFromBase.has(lineNo)) {
        entry.baseBodyForced += 1;
        domainLines.push(lineNo);
      }
    }

    for (const lineNo of domainLines) {
      const hits = counts.has(lineNo) ? counts.get(lineNo) : undefined;
      const bodyForced = currentForced.has(lineNo);
      let verdict;
      if (entry.recordStatus !== 'matched' || hits === undefined) verdict = 'no-record';
      else if (hits === null || hits === 0 || bodyForced) verdict = 'uncovered';
      else verdict = 'covered';
      if (verdict === 'covered') {
        entry.covered += 1;
        const enclosing = enclosingFunctionLine(currentBody, lineNo);
        if (enclosing !== null) {
          const fnHits = functionHits.get(enclosing);
          if (fnHits === 0 || fnHits === null || fnHits === undefined) entry.suspicious.push({ line: lineNo, code: 'BODY_RAN_WITHOUT_FUNCTION_CALL' });
        }
      } else if (verdict === 'uncovered') {
        entry.uncovered += 1;
        entry.uncoveredLines.push(lineNo);
      } else {
        entry.noRecord += 1;
      }
      entry.lines.push({ line: lineNo, hits: verdict === 'no-record' ? null : hits, verdict });
    }
    entry.added = entry.lines.length;

    if (entry.added > 0 && entry.recordStatus !== 'matched') {
      problems.push({
        code: 'NO_RECORD',
        path: file.path,
        detail: entry.recordStatus === 'missing'
          ? `LCOV 没有该文件的可信覆盖记录（未加载 / 未被测试执行）：${entry.noRecord} 行新增可执行源码记为 no-record，按 fail-closed 处理（不进分子分母，未按 0% 计入）`
          : `该文件的 LCOV 记录未正常结束（测试可能崩溃/中断）：${entry.noRecord} 行新增可执行源码记为 no-record，按 fail-closed 处理`,
      });
    }
    fileEntries.push(entry);
  }

  // ③ 新鲜度：LCOV 里出现"不属于本候选树的文件" → 读数可能不是同一快照，fail-closed。
  if (expectedPaths) {
    for (const record of records) {
      const sf = toRepoRelative(stripWorkerSuffix(record.sf)).toLowerCase();
      const known = expectedPaths.has(sf) || [...expectedPaths].some((item) => sf.endsWith(`/${item}`));
      if (!known) {
        problems.push({
          code: 'LCOV_STALE_RECORD',
          detail: `LCOV 记录不属于候选树内的文件：${stripWorkerSuffix(record.sf)}（覆盖率读数与候选树不是同一快照）`,
        });
      }
    }
  }

  const covered = fileEntries.reduce((sum, entry) => sum + entry.covered, 0);
  const uncovered = fileEntries.reduce((sum, entry) => sum + entry.uncovered, 0);
  const noRecord = fileEntries.reduce((sum, entry) => sum + entry.noRecord, 0);
  // 已匹配文件的覆盖行超出 LCOV 可判定范围（既有 no-record 又被打分）→ 行号口径自相矛盾：fail-closed。
  // 缺数据永远是「缺数据」，既不按 0 计入分母，也不允许它隐藏在被计入分母的分数后面。
  for (const entry of fileEntries) {
    // 缺部分（既有 no-record 又被打分）或「已匹配 SF 但变更行 DA 全部缺失」都是数据缺口，必须显式失败；
    // 后者若静默放行会退化成空分母 not-applicable（看起来像"不适用"，实际是缺数据）。
    const judged = entry.added - entry.noRecord;
    if (entry.noRecord > 0 && (judged > 0 || entry.recordStatus === 'matched')) {
      problems.push({
        code: 'LCOV_PARTIAL_RECORD',
        path: entry.path,
        detail: judged > 0
          ? `${entry.noRecord} 行新增可执行源码在 LCOV 里没有任何可判定记录（行号缺口或记录不完整），另有 ${judged} 行可判定；缺数据不能当作 0% 也不能当作 100%，按 fail-closed 处理`
          : `LCOV 有该文件的覆盖记录，但全部 ${entry.noRecord} 行新增可执行源码都没有 DA 记录（记录不完整）；缺数据不能当作不适用或 100%，按 fail-closed 处理`,
      });
    }
  }
  const numerator = covered;
  const denominator = covered + uncovered;
  const missingLines = denominator - numerator;
  // 精确整数比较：不构造浮点百分比，也不四舍五入。
  const passFloor = denominator > 0 && numerator * 100 >= thresholdPercent * denominator;
  const emptyReasons = denominator === 0 ? buildEmptyReasons({ files, seed, problems }) : [];
  if (emptyReasons.length > 0) notes.push('空分母 → not-applicable（明确不适用）：这不是 100%，也不是通过。');
  const status = problems.length > 0
    ? STATUS.FAIL
    : denominator === 0
      ? STATUS.NOT_APPLICABLE
      : passFloor ? STATUS.PASS : STATUS.FAIL;
  const exitCode = status === STATUS.FAIL ? EXIT.FAIL : EXIT.PASS;

  return {
    schemaVersion: SCHEMA_VERSION,
    status,
    exitCode,
    thresholdPercent,
    denominator,
    numerator,
    missingLines,
    gap: { lines: missingLines, integerCheck: `${numerator} × 100 = ${numerator * 100} vs ${thresholdPercent} × ${denominator} = ${thresholdPercent * denominator}` },
    passFloor,
    emptyReasons,
    counts: {
      changedFiles: files.length,
      productionFiles: fileEntries.length,
      includedFiles: fileEntries.filter((entry) => entry.added > 0).length,
      covered,
      uncovered,
      noRecord,
    },
    files: fileEntries,
    seed,
    problems,
    notes,
    warnings: parseWarnings,
    lcov: input.lcov ?? null,
    git: input.git ?? null,
    limitations: ctx.limitations ?? [...DEFAULT_LIMITATIONS, ...LCOV_LIMITATIONS],
    sideEffects: ctx.sideEffects ?? SIDE_EFFECTS,
  };
}

/** 非法输入直接报错，不猜。 */
function validateStrictInputs(input) {
  if (!Array.isArray(input.files)) throw Object.assign(new Error('input.files 必须是数组'), { code: 'USAGE' });
  for (const file of input.files) {
    if (!file || typeof file.path !== 'string' || !file.path) throw Object.assign(new Error('每个变更文件都需要非空 path'), { code: 'USAGE' });
    if (file.changedLines !== undefined && file.changedLines !== null && !Array.isArray(file.changedLines)) {
      throw Object.assign(new Error(`changedLines 必须是数组或 null：${file.path}`), { code: 'USAGE' });
    }
    const included = (file.kind ?? 'production') === 'production' || file.kind === 'script';
    if (included && file.status !== 'D' && typeof file.currentSource !== 'string') {
      throw Object.assign(new Error(`生产文件缺少 currentSource：${file.path}`), { code: 'USAGE' });
    }
  }
}

/**
 * LCOV 记录 → 文件：优先精确匹配（忽略 worker 后缀与大小写），其次唯一后缀匹配。
 * 后缀只在"候选树内确实有一个路径以它结尾"时接受；basename 冲突时拒绝（宁可 no-record，不猜）。
 */
function matchRecords(records, relPath, expectedPaths) {
  const wanted = toRepoRelative(relPath).toLowerCase();
  const exact = [];
  const suffix = [];
  for (const record of records) {
    const sf = toRepoRelative(stripWorkerSuffix(record.sf)).toLowerCase();
    if (sf === wanted) exact.push(record);
    else if (sf.endsWith(`/${wanted}`)) {
      if (expectedPaths) {
        const candidates = [...expectedPaths].filter((item) => sf.endsWith(`/${item}`));
        if (candidates.length !== 1 || candidates[0] !== wanted) continue;
      }
      suffix.push(record);
    }
  }
  const matched = exact.length > 0 ? exact : suffix;
  return { records: matched, usable: usableRecords(matched) };
}

function usableRecords(records) {
  return records.filter((record) => record.unterminated !== true);
}

function mergeMax(map, key, value) {
  if (!map.has(key)) map.set(key, value);
  else if (map.get(key) === null) map.set(key, value);
  else if (value !== null) map.set(key, Math.max(map.get(key), value));
}

function enclosingFunctionLine(currentBody, lineNo) {
  for (const [anchor, body] of currentBody) {
    if (body.includes(lineNo)) return anchor;
  }
  return null;
}

function buildEmptyReasons({ files, seed, problems }) {
  const reasons = [];
  if (files.length === 0) reasons.push('NO_CHANGED_FILES：base 与候选树之间没有任何文件差异（空差异）。');
  if (files.length > 0 && seed.every((item) => item.included === false)) {
    const whyCounts = new Map();
    for (const item of seed) whyCounts.set(item.why, (whyCounts.get(item.why) ?? 0) + 1);
    reasons.push(`ONLY_EXCLUDED_CHANGES：${files.length} 个变更文件全部被排除（${[...whyCounts].map(([key, count]) => `${key}×${count}`).join('、')}），没有生产可执行源码行。`);
  }
  if (seed.some((item) => item.included === true)) {
    reasons.push('NO_EXECUTABLE_LINES：生产文件有变更，但新增/修改部分只有空行、注释或指令行，没有可执行行。');
  }
  if (problems.length > 0) reasons.push('同时存在 fail-closed 问题（见 problems）：本次不是可通过的判定。');
  return reasons;
}

// ───────────────────────────── 端到端（CLI） ─────────────────────────────

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function usageFailure(message) {
  return {
    status: STATUS.FAIL,
    exitCode: EXIT.USAGE,
    error: { code: 'USAGE', message },
    problems: [{ code: 'USAGE', detail: message }],
    seed: [],
    files: [],
    limitations: [...DEFAULT_LIMITATIONS, ...LCOV_LIMITATIONS],
  };
}

/**
 * 端到端判定：收集 Git 变更 → 读取当前/base 源码与 LCOV → evaluateCoverage。
 * 只读操作；不写文件、不联网、不 stage/commit/push。
 *
 * @param {{base: string, candidateRoot: string, lcovPath: string, thresholdPercent?: number,
 *   productionDirs?: readonly string[], excludeScripts?: boolean, includeUntracked?: boolean,
 *   domainExpansion?: string[]}} options
 * @returns {object} 报告（status/exitCode）或 { status: 'fail', exitCode: 2, error, problems }
 */
export function evaluateCandidate(options = {}) {
  const {
    base,
    candidateRoot,
    lcovPath,
    thresholdPercent = DEFAULT_THRESHOLD_PERCENT,
    productionDirs = DEFAULT_PRODUCTION_DIRS,
    excludeScripts = false,
    includeUntracked = true,
    domainExpansion = [],
  } = options;
  if (!lcovPath) return usageFailure('必须显式提供 --lcov <file>');
  if (!Number.isInteger(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent > 100) {
    return usageFailure(`--threshold 必须是 1..100 的整数：${thresholdPercent}`);
  }
  const lcovFile = path.resolve(String(lcovPath));
  let lcovText;
  try {
    lcovText = fs.readFileSync(lcovFile, 'utf8');
  } catch (error) {
    return usageFailure(`无法读取 LCOV 文件（${lcovFile}）：${error.code ?? error.message}`);
  }
  const changes = collectGitChanges({ candidateRoot, base }, { productionDirs, excludeScripts, includeUntracked });
  if (changes.ok === false) return usageFailure(changes.error.message);
  const { session } = changes;

  const files = [];
  for (const file of changes.files) {
    const included = (file.kind === 'production' || file.kind === 'script') && file.status !== 'D';
    let currentSource = null;
    let baseSource = null;
    if (included) {
      try {
        currentSource = fs.readFileSync(path.join(session.candidateRoot, file.path), 'utf8');
      } catch (error) {
        return usageFailure(`无法读取候选源码（${file.path}）：${error.code ?? error.message}`);
      }
      try {
        baseSource = readBaseSource(session, file.path, { status: file.status, oldPath: file.oldPath }).text;
      } catch (error) {
        return usageFailure(`无法读取 base 源码（${file.path}）：${error.message}`);
      }
    }
    files.push({
      path: file.path,
      status: file.status,
      changedLines: file.lines,
      currentSource,
      baseSource,
      kind: file.kind,
      why: file.reasons.map((item) => item.code)[0],
    });
  }
  const expectedPaths = new Set(changes.files.map((file) => file.path.toLowerCase()));
  let report;
  try {
    report = evaluateCoverage({
      files,
      lcovText,
      thresholdPercent,
      domainExpansion,
      expectedPaths,
      git: {
        base: session.base,
        baseCommit: session.baseCommit,
        headCommit: session.headCommit,
        mode: session.mode,
        candidateRoot: session.candidateRoot,
        repoRoot: session.repoRoot,
        gitSubdir: session.gitSubdir,
      },
      lcov: { path: lcovFile, sha256: sha256(lcovText), bytes: Buffer.byteLength(lcovText) },
    }, {
      limitations: [
        ...DEFAULT_LIMITATIONS,
        'Git 比较口径：已跟踪文件按 `git diff <base>`（候选树工作副本），未跟踪且未忽略的文件计为新增（--no-untracked 关闭）。',
        'base 侧源码按 Git 原始 blob 读取（不经过 textconv / smudge / filter），与 --text diff 同口径。',
        ...LCOV_LIMITATIONS,
        '来源一致性：本工具只读 LCOV，无法独立证明它由同一候选目录的测试生成；请把 LCOV 路径与生成命令一起记入验收证据。',
      ],
    });
  } catch (error) {
    return usageFailure(error?.code === 'USAGE' ? error.message : `LCOV/输入解析失败：${error.message}`);
  }
  if (changes.warnings.length > 0) report.warnings.push(...changes.warnings);
  return report;
}

/** 人类可读结论：结论行 + 分母构成 + 逐文件分子/分母/缺口 + 问题清单（不含任何正文或凭据）。 */
export function formatReport(report) {
  const lines = [];
  const { status, denominator = 0, numerator = 0, missingLines = 0, thresholdPercent } = report;
  if (report.error) lines.push(`参数/输入错误：${report.error.message}`);
  if (status === STATUS.NOT_APPLICABLE) {
    lines.push('结论：NOT-APPLICABLE（空分母，明确不适用；不是 100%，也不是通过）');
  } else if (status === STATUS.FAIL) {
    const why = [];
    if (report.problems?.length) why.push(`fail-closed ${report.problems.length} 项`);
    if (denominator > 0 && numerator * 100 < thresholdPercent * denominator) {
      why.push(`覆盖 ${numerator}/${denominator} = ${percentText(numerator, denominator)} < ${thresholdPercent}%，缺口 ${missingLines} 行`);
    }
    if (denominator === 0) why.push('无可判定行');
    lines.push(`结论：FAIL（${why.join('；')}）`);
  } else {
    lines.push(`结论：PASS（变更覆盖 ${numerator}/${denominator} = ${percentText(numerator, denominator)} ≥ ${thresholdPercent}%，整数比较 ${numerator}×100=${numerator * 100} ≥ ${thresholdPercent}×${denominator}=${thresholdPercent * denominator}）`);
  }
  if (denominator > 0 || numerator > 0) {
    lines.push(`变更覆盖：分子 ${numerator} / 分母 ${denominator}，缺口 ${missingLines} 行（门槛 ${thresholdPercent}%）`);
  }
  for (const item of report.seed ?? []) {
    lines.push(`${item.included ? '计入' : '排除'}  ${item.status}  ${item.path}${item.included ? '' : `（${item.why}）`}`);
  }
  if (status === STATUS.NOT_APPLICABLE) {
    for (const emptyReason of report.emptyReasons ?? []) lines.push(`不适用原因：${emptyReason}`);
  }
  for (const file of report.files ?? []) {
    lines.push(`  ${file.path}: 变更可执行行 ${file.added} = 覆盖 ${file.covered} + 未覆盖 ${file.uncovered} + 无记录 ${file.noRecord}${file.status === 'A' ? '（新增文件）' : ''}`);
    if (file.uncoveredLines.length > 0) {
      lines.push(`    未覆盖行：${file.uncoveredLines.slice(0, 30).join(',')}${file.uncoveredLines.length > 30 ? '…' : ''}`);
    }
    for (const item of file.suspicious) {
      lines.push(`    可疑：第 ${item.line} 行被执行但所属函数从未被调用（${item.code}），按 LCOV 行级口径仍算执行`);
    }
  }
  for (const problem of report.problems ?? []) {
    lines.push(`问题 [${problem.code}]${problem.path ? ` ${problem.path}` : ''}：${problem.detail ?? ''}`);
  }
  return lines.join('\n');
}

function percentText(numerator, denominator) {
  if (!denominator) return 'n/a';
  const basisPoints = Math.floor((numerator * 10000) / denominator);
  return `${Math.floor(basisPoints / 100)}.${String(basisPoints % 100).padStart(2, '0')}%`;
}

function parseArgs(argv) {
  const options = {
    base: null,
    candidateRoot: null,
    lcovPath: null,
    thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
    productionDirs: null,
    excludeScripts: false,
    includeUntracked: true,
    json: null,
    quiet: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} 需要一个值`);
      return argv[index];
    };
    const valueOf = (prefix) => arg.slice(prefix.length);
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--quiet') options.quiet = true;
    else if (arg === '--exclude-scripts') options.excludeScripts = true;
    else if (arg === '--no-untracked') options.includeUntracked = false;
    else if (arg === '--base') options.base = next();
    else if (arg === '--candidate-root') options.candidateRoot = next();
    else if (arg === '--lcov') options.lcovPath = next();
    else if (arg === '--json') options.json = next();
    else if (arg === '--threshold') options.thresholdPercent = Number(next());
    else if (arg === '--production-dir') options.productionDirs = [...(options.productionDirs ?? []), next()];
    else if (arg.startsWith('--base=')) options.base = valueOf('--base=');
    else if (arg.startsWith('--candidate-root=')) options.candidateRoot = valueOf('--candidate-root=');
    else if (arg.startsWith('--lcov=')) options.lcovPath = valueOf('--lcov=');
    else if (arg.startsWith('--json=')) options.json = valueOf('--json=');
    else if (arg.startsWith('--threshold=')) options.thresholdPercent = Number(valueOf('--threshold='));
    else if (arg.startsWith('--production-dir=')) options.productionDirs = [...(options.productionDirs ?? []), valueOf('--production-dir=')];
    else throw new Error(`未知参数：${arg}`);
  }
  for (const [name, value] of [['--base', options.base], ['--candidate-root', options.candidateRoot], ['--lcov', options.lcovPath], ['--json', options.json]]) {
    if (value === '') throw new Error(`${name} 需要一个值`);
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (options.help) {
    console.log(USAGE);
    return EXIT.PASS;
  }
  const missing = [];
  if (!options.base) missing.push('--base');
  if (!options.candidateRoot) missing.push('--candidate-root');
  if (!options.lcovPath) missing.push('--lcov');
  if (missing.length > 0) {
    console.error(`缺少必填参数：${missing.join('、')}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (!Number.isInteger(options.thresholdPercent) || options.thresholdPercent <= 0 || options.thresholdPercent > 100) {
    console.error(`--threshold 必须是 1..100 的整数：${options.thresholdPercent}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  const report = evaluateCandidate({ ...options, productionDirs: options.productionDirs ?? DEFAULT_PRODUCTION_DIRS });
  const payload = `${JSON.stringify(report, null, 2)}\n`;
  if (options.json === '-') {
    // 机器可读输出独占 stdout，人类可读结论改走 stderr，避免 stdout 出现非 JSON 尾巴。
    process.stdout.write(payload);
    process.stderr.write(`${formatReport(report)}\n`);
    return report.exitCode;
  }
  if (options.json) {
    try {
      fs.writeFileSync(path.resolve(options.json), payload, 'utf8');
    } catch (error) {
      console.error(`无法写入 --json 文件：${error.code ?? error.message}`);
      return EXIT.USAGE;
    }
  }
  if (options.quiet) {
    const { status, denominator = 0, numerator = 0, missingLines = 0 } = report;
    console.log(`${status} ${numerator}/${denominator}${report.problems?.length ? ` problems=${report.problems.length}` : ''}${status === STATUS.FAIL && denominator > 0 ? ` gap=${missingLines}` : ''}`);
  } else {
    console.log(formatReport(report));
    if (report.limitations) {
      console.log('\n已知限制与口径：');
      for (const limitation of report.limitations) console.log(`  - ${limitation}`);
    }
  }
  return report.exitCode;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
