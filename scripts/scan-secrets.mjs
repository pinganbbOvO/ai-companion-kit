#!/usr/bin/env node
/**
 * 独立可跑的密钥扫描门禁 · node scripts/scan-secrets.mjs [路径...]
 * ─────────────────────────────────────────────────────────────
 * 与 scripts/check.mjs 共用同一份规则（scripts/check-patterns.mjs），但**不需要仓库结构**：
 * 可以对任意目录/文件单独跑，因此它的"0 → 1"退出码变化可以被独立验证。
 *
 * 退出码：0 = 没有高置信凭据命中（警告可以有）；1 = 有凭据命中；2 = 参数/读取错误。
 * 输出只给「路径:行号 + 规则名 + 次数」，**任何情况下都不打印匹配到的值**。
 *
 * 参数：
 *   --json     以 JSON 输出
 *   --quiet    只输出汇总
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanTextDetailed } from './check-patterns.mjs';

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'data', 'work', '.cache', 'coverage']);
const SKIP_DIR_PATHS = new Set(['docs/codewiki/temp']);
/** 本地真实配置可能含真密钥，永不进入扫描范围。 */
const SKIP_FILE_PATTERNS = [/\.config\.local\.json$/i, /^config\.local\.json$/i];
const SCAN_EXTENSIONS = /\.(js|mjs|json|md|yml|yaml|txt|ps1|bat|env|toml|ini)$/i;

/**
 * 扫描若干路径。
 * @param {string[]} targets 文件或目录
 * @param {{cwd?: string}} [options]
 * @returns {{hits: Array<{file:string, ruleId:string, label:string, severity:string, line:number, count:number}>, errors: Array<{path:string, code:string}>}}
 */
export function scanPaths(targets, { cwd = process.cwd() } = {}) {
  const hits = [];
  const errors = [];
  const resolve = (target) => (path.isAbsolute(target) ? target : path.resolve(cwd, target));

  const scanFile = (file) => {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      errors.push({ path: file, code: String(error?.code || error?.message || error) });
      return;
    }
    for (const hit of scanTextDetailed(text)) {
      hits.push({
        file: path.relative(cwd, file).replace(/\\/g, '/') || file,
        ruleId: hit.id,
        label: hit.label,
        severity: hit.severity,
        line: hit.line,
        count: hit.count,
      });
    }
  };

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      errors.push({ path: dir, code: String(error?.code || error?.message || error) });
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const childPath = path.join(dir, entry.name);
        const relativePath = path.relative(cwd, childPath).replace(/\\/g, '/');
        if (SKIP_DIR_NAMES.has(entry.name) || SKIP_DIR_PATHS.has(relativePath)) continue;
        walk(childPath);
        continue;
      }
      if (SKIP_FILE_PATTERNS.some((re) => re.test(entry.name))) continue;
      if (!SCAN_EXTENSIONS.test(entry.name)) continue;
      scanFile(path.join(dir, entry.name));
    }
  };

  for (const target of targets) {
    const resolved = resolve(target);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (error) {
      errors.push({ path: target, code: String(error?.code || error?.message || error) });
      continue;
    }
    if (stat.isDirectory()) walk(resolved);
    else scanFile(resolved);
  }

  hits.sort((a, b) => (a.file + a.line + a.ruleId).localeCompare(b.file + b.line + b.ruleId));
  return { hits, errors };
}

/** 汇总：阻断命中与仅告警命中分开。 */
export function summarize(result) {
  const blocking = result.hits.filter((hit) => hit.severity === 'block');
  const warnings = result.hits.filter((hit) => hit.severity === 'warn');
  return { blocking, warnings, ok: blocking.length === 0 && result.errors.length === 0 };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const quiet = argv.includes('--quiet');
  const targets = argv.filter((arg) => !arg.startsWith('--'));
  const list = targets.length ? targets : ['.'];
  const result = scanPaths(list);
  const summary = summarize(result);

  if (json) {
    console.log(JSON.stringify({ ...summary, hits: result.hits, errors: result.errors }, null, 2));
  } else {
    if (!quiet) {
      for (const hit of result.hits) {
        const mark = hit.severity === 'block' ? '❌' : '⚠️ ';
        console.log(`${mark} ${hit.file}:${hit.line} 命中「${hit.label}」(${hit.ruleId} ×${hit.count})`);
      }
    }
    for (const error of result.errors) console.log(`❌ 无法读取 ${error.path}（${error.code}）`);
    console.log(`凭据命中 ${summary.blocking.length} · 告警 ${summary.warnings.length} · 扫描 ${list.join(', ')}`);
    console.log(summary.ok ? '✅ 扫描通过（无高置信凭据）' : '❌ 扫描失败（存在高置信凭据或读取错误）');
  }
  process.exitCode = summary.ok ? 0 : 1;
}
