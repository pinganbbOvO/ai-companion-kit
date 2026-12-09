import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  buildGenerateArgs,
  CODEWIKI_PROJECT,
  CODEWIKI_OUTPUT,
  collectChangedPaths,
  evaluatePairing,
  evaluatePairingState,
  hasCompleteCodeWikiBaseline,
  isCompleteGenerationMetadata,
  isDocumentedSource,
} from './code-docs.mjs';

function makeRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-docs-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  run(['init', '-q', '-b', 'main']);
  run(['config', 'user.email', 'code-docs-test@example.invalid']);
  run(['config', 'user.name', 'Code Docs Test']);
  fs.mkdirSync(path.join(root, 'packages/demo/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/demo/src/index.js'), 'export const value = 1;\n');
  run(['add', '.']);
  run(['commit', '-qm', 'baseline']);
  return { root, run };
}

test('implementation changes require a generated documentation change', () => {
  const gate = evaluatePairing(['packages/companion/src/brain.js']);
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.sourceFiles, ['packages/companion/src/brain.js']);
});

test('generated docs in the same change set satisfy the pairing gate', () => {
  const changedPaths = [
    'packages/companion/src/brain.js',
    `${CODEWIKI_OUTPUT}/metadata.json`,
    `${CODEWIKI_OUTPUT}/packages/companion/src/brain.md`,
  ];
  const gate = evaluatePairing(changedPaths);
  assert.equal(gate.ok, true);
  assert.equal(gate.generatedDocsChanged, true);
  assert.equal(evaluatePairingState(changedPaths, {
    generation_info: { language: 'zh' },
    usage: { incomplete: false },
  }).ok, true);
});

test('an arbitrary docs edit without CodeWiki metadata does not satisfy the gate', () => {
  const gate = evaluatePairing([
    'packages/companion/src/brain.js',
    `${CODEWIKI_OUTPUT}/notes.md`,
  ]);
  assert.equal(gate.ok, false);
});

test('no-change incremental update can pair metadata and its update record', () => {
  const gate = evaluatePairing([
    'packages/companion/src/brain.js',
    `${CODEWIKI_OUTPUT}/metadata.json`,
    `${CODEWIKI_OUTPUT}/update_record.json`,
  ]);
  assert.equal(gate.ok, true);
  assert.equal(gate.generatedPageChanged, false);
});

test('an incomplete generation cannot pass the PR pairing check', (t) => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'code-docs-incomplete-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const metadata = { usage: { incomplete: true } };
  fs.writeFileSync(path.join(output, 'metadata.json'), JSON.stringify(metadata));
  const pairing = evaluatePairingState([
    'packages/companion/src/brain.js',
    `${CODEWIKI_OUTPUT}/metadata.json`,
    `${CODEWIKI_OUTPUT}/packages/companion/src/brain.md`,
  ], metadata);
  assert.equal(isCompleteGenerationMetadata(metadata), false);
  assert.equal(pairing.completeMetadata, false);
  assert.equal(pairing.ok, false);
  assert.equal(hasCompleteCodeWikiBaseline(output), false);
});

test('a complete generation requires metadata, a module tree, and a generated page', (t) => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'code-docs-complete-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  fs.writeFileSync(path.join(output, 'metadata.json'), JSON.stringify({
    generation_info: { language: 'zh', commit_id: 'abc123' },
    usage: { incomplete: false },
  }));
  fs.writeFileSync(path.join(output, 'module_tree.json'), '{}');
  assert.equal(hasCompleteCodeWikiBaseline(output), false);
  fs.writeFileSync(path.join(output, 'overview.md'), 'Overview\n');
  assert.equal(hasCompleteCodeWikiBaseline(output), true);
});

test('prose-only changes do not require a generated code wiki update', () => {
  assert.deepEqual(evaluatePairing(['docs/flandre-product-charter.md']), {
    ok: true,
    sourceFiles: [],
    generatedDocsChanged: false,
    metadataChanged: false,
    updateRecordChanged: false,
    generatedPageChanged: false,
  });
});

test('generated documentation is excluded from the implementation input set', () => {
  assert.equal(isDocumentedSource(`${CODEWIKI_OUTPUT}/packages/companion/index.js`), false);
  assert.equal(isDocumentedSource('docs/reports/qa-result.json'), false);
  assert.equal(isDocumentedSource('scripts/code-docs-wsl.sh'), false);
  assert.equal(isDocumentedSource('tools/codewiki/runner.py'), false);
  assert.equal(isDocumentedSource('tools/codewiki/test_runner.py'), false);
  assert.equal(isDocumentedSource('packages/companion/src/index.js'), true);
  assert.equal(isDocumentedSource('docs/architecture.md'), false);
});

test('git change collection includes tracked and untracked source paths', (t) => {
  const { root, run } = makeRepo(t);
  fs.writeFileSync(path.join(root, 'packages/demo/src/index.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(root, 'packages/demo/src/extra.mjs'), 'export const extra = true;\n');
  assert.deepEqual(collectChangedPaths('HEAD', root).sort(), [
    'packages/demo/src/extra.mjs',
    'packages/demo/src/index.js',
  ]);
  run(['add', 'packages/demo/src/extra.mjs']);
});

test('CodeWiki stays pinned, Chinese-only, and uses component-level incremental updates', () => {
  const codewikiProject = fs.readFileSync(
    new URL('../tools/codewiki/pyproject.toml', import.meta.url),
    'utf8',
  );
  assert.match(codewikiProject, /CodeWiki\.git@bfa95b6b201a12164e8713d4a802639a1c9a6dbe/);

  const firstBuild = buildGenerateArgs({ hasMetadata: false, instructions: 'Project instructions' });
  const update = buildGenerateArgs({ hasMetadata: true, instructions: 'Project instructions' });
  assert.equal(firstBuild.includes('--project') && firstBuild[firstBuild.indexOf('--project') + 1] === CODEWIKI_PROJECT, true);
  assert.equal(firstBuild.includes('--locked'), true);
  assert.deepEqual(firstBuild.slice(0, 5), ['run', '--project', CODEWIKI_PROJECT, '--locked', 'codewiki']);
  assert.equal(firstBuild.includes('--language') && firstBuild[firstBuild.indexOf('--language') + 1] === 'zh', true);
  assert.equal(firstBuild.includes('--doc-type') && firstBuild[firstBuild.indexOf('--doc-type') + 1] === 'developer', true);
  assert.equal(firstBuild[firstBuild.indexOf('--tau-full') + 1], '0.95');
  assert.equal(
    firstBuild[firstBuild.indexOf('--exclude') + 1],
    'scripts/code-docs-wsl.sh,tools/codewiki/runner.py,tools/codewiki/incremental.py,tools/codewiki/test_runner.py',
  );
  assert.equal(firstBuild.includes('--update'), false);
  assert.equal(update.includes('--update'), true);
  assert.equal(update[update.indexOf('--update-rung') + 1], '3');
});

test('CodeWiki generation uses the project runner to set low reasoning effort', () => {
  const wslLauncher = fs.readFileSync(
    new URL('./code-docs-wsl.sh', import.meta.url),
    'utf8',
  );
  const runner = fs.readFileSync(
    new URL('../tools/codewiki/runner.py', import.meta.url),
    'utf8',
  );
  assert.match(wslLauncher, /python tools\/codewiki\/runner\.py/);
  assert.match(runner, /CODEWIKI_REASONING_EFFORT", "low"/);
  assert.match(runner, /openai_reasoning_effort/);
});
