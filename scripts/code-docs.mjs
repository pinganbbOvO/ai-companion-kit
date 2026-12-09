#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CODEWIKI_PROJECT = 'tools/codewiki';
export const CODEWIKI_OUTPUT = 'docs/codewiki';
const CODEWIKI_EXCLUDED_FILES = [
  'scripts/code-docs-wsl.sh',
  'tools/codewiki/runner.py',
  'tools/codewiki/incremental.py',
  'tools/codewiki/test_runner.py',
];
const GENERATED_PREFIX = `${CODEWIKI_OUTPUT}/`;
const INSTRUCTIONS_PATH = path.join(ROOT, 'docs/code-docs/generation-instructions.md');
const LOCK_PATH = path.join(ROOT, CODEWIKI_PROJECT, 'uv.lock');

const DOCUMENTED_EXTENSIONS = new Set([
  '.bat', '.c', '.cc', '.cjs', '.cpp', '.cs', '.css', '.dart', '.go', '.gradle',
  '.h', '.hpp', '.html', '.java', '.js', '.jsx', '.json', '.kt', '.mjs', '.php',
  '.ps1', '.py', '.rb', '.rs', '.sass', '.scala', '.scss', '.sh', '.sql', '.toml',
  '.ts', '.tsx', '.vue', '.xml', '.yaml', '.yml',
]);

export function isDocumentedSource(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\/+/, '');
  if (normalized.startsWith('docs/')) return false;
  if (CODEWIKI_EXCLUDED_FILES.includes(normalized)) return false;
  return DOCUMENTED_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase());
}

export function evaluatePairing(changedPaths) {
  const files = [...new Set(changedPaths.map((item) => item.replaceAll('\\', '/').replace(/^\.\/+/, '')))];
  const sourceFiles = files.filter(isDocumentedSource);
  const generatedDocsChanged = files.some((file) => file.startsWith(GENERATED_PREFIX));
  const metadataChanged = files.includes(`${CODEWIKI_OUTPUT}/metadata.json`);
  const updateRecordChanged = files.includes(`${CODEWIKI_OUTPUT}/update_record.json`);
  const generatedPageChanged = files.some((file) => (
    file.startsWith(GENERATED_PREFIX) && path.posix.extname(file).toLowerCase() === '.md'
  ));
  return {
    ok: sourceFiles.length === 0
      || (generatedDocsChanged && metadataChanged && (generatedPageChanged || updateRecordChanged)),
    sourceFiles,
    generatedDocsChanged,
    metadataChanged,
    updateRecordChanged,
    generatedPageChanged,
  };
}

export function isCompleteGenerationMetadata(metadata) {
  return Boolean(
    metadata
    && metadata.generation_info
    && typeof metadata.generation_info === 'object'
    && !Array.isArray(metadata.generation_info)
    && metadata.usage?.incomplete !== true,
  );
}

export function evaluatePairingState(changedPaths, metadata) {
  const pairing = evaluatePairing(changedPaths);
  const completeMetadata = pairing.sourceFiles.length === 0 || isCompleteGenerationMetadata(metadata);
  return {
    ...pairing,
    completeMetadata,
    ok: pairing.ok && completeMetadata,
  };
}

function containsGeneratedMarkdown(root) {
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== 'temp') pending.push(path.join(current, entry.name));
      } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.md') {
        return true;
      }
    }
  }
  return false;
}

export function hasCompleteCodeWikiBaseline(outputPath) {
  const metadataPath = path.join(outputPath, 'metadata.json');
  const moduleTreePath = path.join(outputPath, 'module_tree.json');
  if (!fs.existsSync(metadataPath) || !fs.existsSync(moduleTreePath)) return false;
  try {
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    return isCompleteGenerationMetadata(metadata) && containsGeneratedMarkdown(outputPath);
  } catch {
    return false;
  }
}

function git(args, cwd = ROOT) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.error?.message || 'git failed').trim());
  }
  return result.stdout.trim();
}

export function collectChangedPaths(baseRef, cwd = ROOT) {
  git(['rev-parse', '--verify', `${baseRef}^{commit}`], cwd);
  const tracked = git([
    'diff', '--name-only', '--no-renames', '--diff-filter=ACDMRTUXB', baseRef, '--',
  ], cwd).split(/\r?\n/);
  const untracked = git(['ls-files', '--others', '--exclude-standard'], cwd).split(/\r?\n/);
  return [...new Set([...tracked, ...untracked].filter(Boolean).map((file) => file.replaceAll('\\', '/')))];
}

export function buildGenerateArgs({ hasMetadata, instructions }) {
  const args = [
    'run', '--project', CODEWIKI_PROJECT, '--locked', 'codewiki', 'generate',
    '--output', CODEWIKI_OUTPUT,
    '--language', 'zh',
    '--doc-type', 'developer',
    '--update-rung', '3',
    '--tau-full', '0.95',
    '--exclude', CODEWIKI_EXCLUDED_FILES.join(','),
    '--instructions', instructions,
  ];
  if (hasMetadata) args.push('--update');
  return args;
}

function codewikiEnvironmentPath() {
  const lockHash = createHash('sha256').update(fs.readFileSync(LOCK_PATH)).digest('hex').slice(0, 16);
  const cacheRoot = process.env.LOCALAPPDATA
    || process.env.XDG_CACHE_HOME
    || path.join(os.homedir(), '.cache');
  return path.join(cacheRoot, 'ai-companion-kit', 'codewiki', lockHash);
}

function wslPath(value) {
  const result = spawnSync('wsl.exe', ['--exec', 'wslpath', '-u', value], {
    encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) throw new Error('Could not locate the repository in WSL. Install WSL and uv there.');
  return result.stdout.trim();
}

function runCodewiki(args) {
  const stdio = 'inherit';
  if (process.platform === 'win32') {
    const root = wslPath(ROOT);
    // Normalize the launcher even in checkouts made before the eol=lf attribute.
    const launcher = String.raw`exec bash <(sed 's/\r$//' "$1/scripts/code-docs-wsl.sh") "$@"`;
    const result = spawnSync('wsl.exe', ['--exec', 'bash', '-c', launcher, 'codewiki', root, ...args], {
      cwd: ROOT, stdio, windowsHide: true,
    });
    if (result.error) console.error(`Could not start CodeWiki in WSL: ${result.error.message}`);
    return result.status ?? 1;
  }

  const command = 'uv';
  const result = spawnSync(command, [
    'run', '--project', CODEWIKI_PROJECT, '--locked', 'python',
    path.join(CODEWIKI_PROJECT, 'runner.py'), ...args,
  ], {
    cwd: ROOT,
    stdio,
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      CODEWIKI_REASONING_EFFORT: process.env.CODEWIKI_REASONING_EFFORT || 'low',
      UV_PROJECT_ENVIRONMENT: codewikiEnvironmentPath(),
    },
  });
  if (result.error) {
    console.error(`Could not start uv: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

function check(baseRef) {
  const changedPaths = collectChangedPaths(baseRef);
  const pairing = evaluatePairing(changedPaths);
  let metadata = null;
  if (pairing.sourceFiles.length) {
    try {
      metadata = JSON.parse(fs.readFileSync(path.join(ROOT, CODEWIKI_OUTPUT, 'metadata.json'), 'utf8'));
    } catch {
      metadata = null;
    }
  }
  const result = evaluatePairingState(changedPaths, metadata);
  if (result.ok) {
    console.log(result.sourceFiles.length
      ? `PASS ${result.sourceFiles.length} implementation file(s) are paired with generated CodeWiki docs.`
      : 'PASS no implementation changes require CodeWiki regeneration.');
    return 0;
  }

  if (!result.completeMetadata) {
    console.error('FAIL CodeWiki metadata is missing complete generation state or marks the run incomplete.');
    console.error('Regenerate a complete baseline before pairing implementation changes.');
    return 1;
  }
  console.error('FAIL implementation changes lack a CodeWiki-generated documentation state update.');
  console.error('Changed implementation files:');
  for (const file of result.sourceFiles.slice(0, 30)) console.error(`  - ${file}`);
  if (result.sourceFiles.length > 30) {
    console.error(`  ... and ${result.sourceFiles.length - 30} more`);
  }
  console.error('Run `npm run docs:generate`, review docs/codewiki/, and include metadata.json plus a generated page or update_record.json in this PR.');
  return 1;
}

function generate(options) {
  let mode = 'update';
  let recover;
  while (options.length) {
    const arg = options.shift();
    if (arg === '--plan' && mode === 'update') mode = 'plan';
    else if (arg === '--full' && mode === 'update') mode = 'full';
    else if (arg === '--recover-base' && !recover && /^[a-f0-9]{40,64}$/i.test(options[0] ?? '')) recover = options.shift();
    else throw new Error(`Invalid generation option: ${arg}`);
  }
  if (recover && mode !== 'plan') throw new Error('--recover-base requires --plan (offline recovery).');
  const commonDir = path.resolve(ROOT, git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const plan = {
    mode, recover: recover ?? null,
    root: process.platform === 'win32' ? wslPath(ROOT) : ROOT,
    common: process.platform === 'win32' ? wslPath(commonDir) : commonDir,
    head: git(['rev-parse', 'HEAD']),
    files: [...new Set(git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean))],
    lock: createHash('sha256').update(fs.readFileSync(LOCK_PATH)).digest('hex'),
    excludes: CODEWIKI_EXCLUDED_FILES,
    args: buildGenerateArgs({
      hasMetadata: mode !== 'full', instructions: fs.readFileSync(INSTRUCTIONS_PATH, 'utf8').trim(),
    }).slice(5),
  };
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'codewiki-plan-'));
  const planPath = path.join(temporary, 'plan.json');
  try {
    fs.writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
    return runCodewiki(['project-generate', process.platform === 'win32' ? wslPath(planPath) : planPath]);
  } finally {
    fs.rmSync(planPath, { force: true });
    fs.rmdirSync(temporary);
  }
}

function main(argv) {
  const [command, ...args] = argv;
  if (command === 'generate' && args.length === 1 && args[0] === '--help') {
    console.log('Usage: npm run docs:generate -- [--plan [--recover-base <full-sha>] | --full]');
    return 0;
  }
  if (command === 'generate') return generate(args);
  if (command === 'config') return runCodewiki(['config', ...(args.length ? args : ['--help'])]);
  if (command === 'check') {
    const baseIndex = args.indexOf('--base');
    const baseRef = baseIndex < 0 ? 'HEAD' : args[baseIndex + 1];
    if (!baseRef || baseRef.startsWith('--')) {
      console.error('Usage: node scripts/code-docs.mjs check [--base <git-ref>]');
      return 2;
    }
    return check(baseRef);
  }
  console.error('Usage: node scripts/code-docs.mjs <generate | config [args] | check [--base <git-ref>]>');
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`CodeWiki blocked: ${error.message}`);
    process.exitCode = 1;
  }
}
