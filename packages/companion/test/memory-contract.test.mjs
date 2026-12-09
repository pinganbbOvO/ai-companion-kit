/**
 * M-0 · MemoryRecord 契约校验（真实边界，不造假 record）
 * ─────────────────────────────────────────────────────────────
 * 只使用临时目录与合成 fixture；不读 `data/`、不联网、不调用模型。
 * 校验必须出现在**实际边界**上，而不是只在测试里调用一次 assertRecord：
 *   - 写入边界：MemoryStore.appendRecord / appendBatch（含 valid+invalid 混批）；
 *   - 读取/检索边界：MemoryStore.read → Memory.listRecords / tail / lexical；
 *   - 迁移边界：migrateMemory 在写任何文件之前校验合并后的记录。
 *
 * 验收：node --test packages/companion/test/memory-contract.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  Memory,
  RECORD_CONTRACT_VERSION as MEMORY_EXPORTED_CONTRACT_VERSION,
  assertRecord as memoryAssertRecord,
  validateRecordStrict as memoryValidateRecordStrict,
} from '../src/memory.js';
import { MemoryStore, MemoryStoreError } from '../src/memory/store.js';
import { migrateMemory } from '../src/memory/migrate.js';
import { createTailWindowAdapter } from '../src/memory/tail-window-adapter.js';
import { createLexicalAdapter } from '../src/memory/lexical-adapter.js';
import {
  RECORD_CONTRACT_VERSION,
  RECORD_LAYERS,
  RECORD_KINDS,
  RECORD_SOURCES,
  RECORD_STATUSES,
  RECORD_STABILITIES,
  RECORD_PRIVACY_LEVELS,
  RECORD_REF_KINDS,
  RECORD_SCOPES,
  RecordContractError,
  assertRecord,
  validateRecordStrict,
  validateStoredRecord,
  validateTombstone,
} from '../src/memory/record-contract.js';

const T1 = 1700000000000;
const FIXED_NOW = 1700000500000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeV1(dir, people, turns = []) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify(people, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dir, 'turns.jsonl'),
    turns.map((row) => JSON.stringify(row)).join('\n') + (turns.length ? '\n' : ''),
    'utf8',
  );
}

function basePerson(overrides = {}) {
  return {
    name: '甲',
    traits: [],
    facts: [],
    topics: [],
    pending: [],
    interactions: 1,
    firstSeenAt: T1,
    lastSeenAt: T1,
    ...overrides,
  };
}

function migrate(dir) {
  return migrateMemory({ sourceDir: dir, outputDir: path.join(dir, 'memory') });
}

function recordsFile(dir) {
  return path.join(dir, 'memory', 'records.jsonl');
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function seedMigrated(t) {
  const dir = tempDir(t);
  writeV1(dir, { u1: basePerson({ traits: ['常熬夜'], facts: ['养了猫'] }) }, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '在吗', reply: '在的' },
  ]);
  const result = migrate(dir);
  assert.equal(result.ok, true, JSON.stringify(result.degraded));
  return dir;
}

test('契约枚举覆盖四类账本与全部 layer/source/status，且真实记录在写入/读取/迁移边界都通过严格校验', (t) => {
  assert.equal(RECORD_CONTRACT_VERSION, 1);
  // memory.js 入口 re-export 同一套校验（不改变 Memory 现有方法）。
  assert.equal(MEMORY_EXPORTED_CONTRACT_VERSION, RECORD_CONTRACT_VERSION);
  assert.equal(memoryAssertRecord, assertRecord);
  assert.equal(memoryValidateRecordStrict, validateRecordStrict);
  for (const kind of ['trait', 'fact', 'topic', 'pending']) assert.ok(RECORD_KINDS.includes(kind));
  for (const layer of ['relationship', 'user_fact', 'shared_experience', 'current_state', 'temp_task']) {
    assert.ok(RECORD_LAYERS.includes(layer));
  }
  for (const source of ['user_message', 'host_verified', 'model_claim', 'derived', 'migration']) {
    assert.ok(RECORD_SOURCES.includes(source));
  }
  assert.deepEqual([...RECORD_STATUSES], ['active', 'superseded', 'deleted', 'quarantined']);
  assert.deepEqual([...RECORD_STABILITIES], ['stable', 'volatile']);
  assert.deepEqual([...RECORD_PRIVACY_LEVELS], ['normal', 'sensitive', 'restricted']);
  assert.deepEqual([...RECORD_REF_KINDS], ['turn', 'journal', 'action', 'task']);
  assert.ok(RECORD_SCOPES.includes('private'));

  const dir = seedMigrated(t);
  const memory = new Memory({ dir, layoutVersion: 2, now: () => FIXED_NOW });
  memory.remember('u1', { trait: '怕冷', fact: '养了猫', topic: '聊过面试', pending: '还没问完' });
  memory.logTurn({ where: 'private:u1', who: '甲', userId: 'u1', text: '今天好冷', reply: '多穿点' });
  memory.touch('u1');

  const records = memory.listRecords({ subjectId: 'u1' });
  assert.ok(records.length >= 6);
  for (const record of records) {
    assert.equal(validateRecordStrict(record), null, '真实记录必须通过严格校验：' + record.kind);
    assert.equal(validateStoredRecord(record), null, '真实记录必须通过读取档校验：' + record.kind);
  }

  // 迁移产物（含 turn / topic-composite 分支）同样必须过严格校验。
  const migrated = readJsonl(recordsFile(dir));
  assert.ok(migrated.length > 0);
  for (const record of migrated) assert.equal(validateRecordStrict(record), null);
});

test('严格校验拒绝未知 layer / 未知 kind / confidence 越界 / 缺 refs / 坏时间戳 / 未知 source（以真实记录为基底）', (t) => {
  const dir = seedMigrated(t);
  const memory = new Memory({ dir, layoutVersion: 2, now: () => FIXED_NOW });
  const real = memory.listRecords({ subjectId: 'u1' })[0];
  assert.ok(real, '需要一条真实记录作为负例基底');

  const cases = [
    ['unknown-layer', { ...real, layer: 'persona_core' }, 'unknown-layer'],
    ['unknown-kind', { ...real, kind: 'gossip' }, 'unknown-kind'],
    ['confidence-high', { ...real, confidence: 1.5 }, 'invalid-confidence'],
    ['confidence-string', { ...real, confidence: 'high' }, 'invalid-confidence'],
    ['missing-refs', { ...real, provenance: { ...real.provenance, refs: [] } }, 'missing-provenance-refs'],
    ['unknown-source', { ...real, provenance: { ...real.provenance, source: 'oracle' } }, 'unknown-source'],
    ['bad-timestamp', { ...real, observedAt: 'not-a-date' }, 'invalid-timestamp'],
    ['missing-layer', { ...real, layer: undefined }, 'unknown-layer'],
    ['missing-privacy', { ...real, privacy: undefined }, 'invalid-privacy'],
    ['bad-stability', { ...real, stability: 'eternal' }, 'invalid-stability'],
    ['bad-scope', { ...real, scope: 'public' }, 'invalid-scope'],
  ];
  for (const [label, record, expected] of cases) {
    const found = validateRecordStrict(record);
    assert.ok(found, '应拒绝：' + label);
    assert.equal(found.code, expected, label);
    assert.throws(() => assertRecord(record), (error) => error instanceof RecordContractError && error.code === expected);
  }

  // 读取档对缺失的可选字段宽容，但对已写坏的字段仍拒绝。
  assert.equal(validateStoredRecord({ id: 'mem_legacy', provenance: { refs: [{ kind: 'action' }] }, correction: { status: 'active' } }), null);
  assert.equal(validateStoredRecord({ ...real, layer: 'persona_core' }).code, 'unknown-layer');
  assert.equal(validateStoredRecord({ ...real, confidence: 2 }).code, 'invalid-confidence');
});

test('写入边界：appendRecord / appendBatch 拒绝非法记录且一个字节都不写', (t) => {
  const dir = seedMigrated(t);
  const store = new MemoryStore({ dir: path.join(dir, 'memory') });
  const real = new Memory({ dir, layoutVersion: 2, now: () => FIXED_NOW })
    .listRecords({ subjectId: 'u1' })[0];
  const before = fs.readFileSync(recordsFile(dir), 'utf8');

  const invalid = { ...real, id: 'mem_live_bad', layer: 'persona_core' };
  assert.throws(() => store.appendRecord(invalid), (error) => (
    error instanceof MemoryStoreError && error.code === 'invalid-record' && /unknown-layer/.test(error.message)
  ));
  assert.equal(fs.readFileSync(recordsFile(dir), 'utf8'), before, '被拒绝的写入不得落盘');

  // 混批：先校验全部，再写；不能只写合法的那条。
  assert.throws(() => store.appendBatch({ records: [{ ...real, id: 'mem_live_ok' }, invalid] }), MemoryStoreError);
  assert.equal(fs.readFileSync(recordsFile(dir), 'utf8'), before, '混批不得写入半套');

  // 合法记录照常写入。
  const ok = store.appendBatch({ records: [{ ...real, id: 'mem_live_ok' }] });
  assert.equal(ok.records, 1);
  assert.ok(fs.readFileSync(recordsFile(dir), 'utf8').includes('mem_live_ok'));

  // tombstone 也走严格校验。
  assert.throws(
    () => store.appendTombstone({ id: 'mem_live_ok', by: 'nobody' }),
    (error) => error instanceof MemoryStoreError && error.code === 'invalid-tombstone',
  );
  assert.equal(validateTombstone({ id: 'x', by: 'nobody' }, { strict: true }).code, 'invalid-tombstone');
  assert.equal(validateTombstone({ id: 'x', by: 'user', at: new Date(T1).toISOString(), reason: 'user' }, { strict: true }), null);
});

test('读取/检索边界：文件里的非法记录让存储 fail-closed，适配器不会返回它', (t) => {
  const dir = seedMigrated(t);
  const real = new Memory({ dir, layoutVersion: 2, now: () => FIXED_NOW })
    .listRecords({ subjectId: 'u1' })[0];
  const invalid = { ...real, id: 'mem_external_bad', layer: 'persona_core', text: 'INVALID_RECORD_MARKER' };
  fs.appendFileSync(recordsFile(dir), JSON.stringify(invalid) + '\n', 'utf8');

  const memory = new Memory({ dir, layoutVersion: 2, now: () => FIXED_NOW });
  const status = memory.status();
  assert.equal(status.ok, false);
  assert.equal(status.state, 'corrupt');
  assert.equal(status.degraded.reason, 'store-corrupt');
  assert.deepEqual(memory.listRecords({ subjectId: 'u1' }), [], '非法记录不得出现在读取结果里');
  assert.equal(memory.renderPerson('u1'), '');
  assert.equal(memory.person('u1'), null);

  const tail = createTailWindowAdapter({ memory, now: () => FIXED_NOW }).retrieve({ subjectId: 'u1' });
  assert.deepEqual(tail.records, []);
  assert.deepEqual(tail.degraded, { reason: 'adapter-error', fallback: 'tail-window' });

  const lexical = createLexicalAdapter({ memory, now: () => FIXED_NOW })
    .retrieve({ subjectId: 'u1', query: { text: 'INVALID_RECORD_MARKER' } });
  assert.deepEqual(lexical.records, []);
  assert.ok(lexical.degraded);

  // 诊断只带文件名/行号/字段名，不带正文。
  const diagnostics = JSON.stringify(memory.status());
  assert.equal(diagnostics.includes('INVALID_RECORD_MARKER'), false);
});

test('迁移边界：写盘前校验合并结果；目标里已有非法记录时 fail-closed 且不改动文件', (t) => {
  const dir = seedMigrated(t);
  const before = fs.readFileSync(recordsFile(dir), 'utf8');
  const real = readJsonl(recordsFile(dir))[0];

  // 模拟外部进程把一条坏记录写进目标存储（真实文件边界，不是测试里假造结果）。
  fs.appendFileSync(
    recordsFile(dir),
    JSON.stringify({ ...real, id: 'mem_external_bad', confidence: 7 }) + '\n',
    'utf8',
  );
  const corrupted = fs.readFileSync(recordsFile(dir), 'utf8');

  const rerun = migrate(dir);
  assert.equal(rerun.ok, false);
  assert.ok(rerun.degraded.reasons.includes('record-contract-invalid'), JSON.stringify(rerun.degraded));
  assert.ok(rerun.diagnostics.some((item) => item.code === 'record-contract-invalid' && item.field === 'confidence'));
  assert.equal(fs.readFileSync(recordsFile(dir), 'utf8'), corrupted, '失败时不得追加任何记录');
  assert.equal(fs.existsSync(path.join(dir, 'memory', 'index.json')), true, '既有 index 不被破坏');
  assert.ok(before.length > 0);
});
