import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Memory } from '../src/memory.js';
import { MemoryStore, MemoryStoreError } from '../src/memory/store.js';
import { migrateMemory } from '../src/memory/migrate.js';
import { createTailWindowAdapter } from '../src/memory/tail-window-adapter.js';
import { createLexicalAdapter } from '../src/memory/lexical-adapter.js';

const FIXED_NOW_MS = Date.UTC(2030, 0, 1);
const T1 = 1700000000000;
const T2 = 1700000001000;
const T3 = 1700000002000;
const T4 = 1700000003000;

function tempDir(t, prefix = 'companion-memory-v2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSource(sourceDir, people, turns) {
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'people.json'), JSON.stringify(people, null, 2), 'utf8');
  fs.writeFileSync(path.join(sourceDir, 'turns.jsonl'), turns.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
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

function migrate(sourceDir, outputDir) {
  return migrateMemory({ sourceDir, outputDir, now: () => FIXED_NOW_MS });
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function texts(result) {
  return result.records.map((record) => record.text);
}

test('v2 Memory consumes migrated records with provenance, status and subject isolation intact', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const sourceDir = dataDir;
  const outputDir = path.join(dataDir, 'memory');
  writeSource(sourceDir, {
    u1: basePerson({
      traits: ['常熬夜', '我是工程助手'],
      facts: ['养了一只猫'],
      topics: ['猫 → 嗯，我喜欢猫', '代码 → 这个会话里按系统提示词，我是工程助手。'],
      pending: ['还没问完的事'],
      interactions: 3,
    }),
    u2: basePerson({ name: '乙', traits: ['u2自己的事'], interactions: 1 }),
  }, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '你好', reply: '你好呀，我在呢。' },
    { t: T2, where: 'private:u1', who: '甲', userId: 'u1', text: '今天天气', reply: '我是工程助手。' },
    { t: T3, where: 'private:u2', who: '乙', userId: 'u2', text: 'u2 的私聊', reply: '嗯' },
    { t: T4, where: 'private:u1', who: '甲', text: '没有 userId 的一轮', reply: '嗯' },
  ]);

  const result = migrate(sourceDir, outputDir);
  assert.equal(result.ok, true);
  assert.equal(result.source.unchanged, true);
  assert.ok(result.counts.records.quarantined > 0);

  const memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const status = memory.status();
  assert.equal(status.layoutVersion, 2);
  assert.equal(status.ok, true);
  assert.equal(status.state, 'ready');
  assert.equal(status.degraded, null);

  const u1 = memory.person('u1');
  assert.equal(u1.name, '甲');
  assert.deepEqual(u1.traits, ['常熬夜']);
  assert.deepEqual(u1.facts, ['养了一只猫']);
  assert.deepEqual(u1.topics, ['猫 → 嗯，我喜欢猫']);
  assert.deepEqual(u1.pending, ['还没问完的事']);
  assert.equal(u1.interactions, 3);

  const rendered = memory.renderPerson('u1');
  assert.match(rendered, /常熬夜/);
  assert.match(rendered, /养了一只猫/);
  assert.match(rendered, /猫 → 嗯，我喜欢猫/);
  assert.doesNotMatch(rendered, /我是工程助手/);
  assert.doesNotMatch(rendered, /代码 →/);

  const all = memory.listRecords({ subjectId: 'u1' });
  assert.ok(all.length > 0);
  const pollutedTrait = all.find((record) => record.text === '我是工程助手');
  assert.ok(pollutedTrait);
  assert.equal(pollutedTrait.correction.status, 'quarantined');
  assert.equal(pollutedTrait.provenance.source, 'migration');
  assert.equal(pollutedTrait.provenance.adapter, 'migration');
  assert.equal(pollutedTrait.confidence, 0.3);
  const pollutedTopic = all.find((record) => record.text.startsWith('代码 →'));
  assert.ok(pollutedTopic);
  assert.equal(pollutedTopic.correction.status, 'quarantined');
  assert.equal(pollutedTopic.confidence, 0.4);
  assert.deepEqual(pollutedTopic.quarantine.rules, ['isPollutedMemoryTopic']);

  const tail = createTailWindowAdapter({ memory, now: () => FIXED_NOW_MS })
    .retrieve({ subjectId: 'u1', scope: 'private', budget: { maxRecords: 50 } });
  assert.equal(tail.degraded, null);
  assert.ok(tail.records.length > 0);
  for (const record of tail.records) {
    assert.match(record.id, /^mem_mig_/);
    assert.equal(record.provenance.adapter, 'migration');
    if (record.kind === 'turn') {
      assert.ok(['migration', 'host_verified'].includes(record.provenance.source));
    } else {
      assert.equal(record.provenance.source, 'migration');
    }
    assert.equal(record.correction.status, 'active');
    assert.equal(record.privacy.level, 'normal');
    assert.doesNotMatch(record.text, /我是工程助手|代码 →/);
  }
  assert.ok(tail.omitted.reasons.some((item) => item.reason === 'quarantined'));

  const lexical = createLexicalAdapter({ memory, now: () => FIXED_NOW_MS });
  assert.deepEqual(lexical.capabilities, { lexical: true, semantic: false, localIndex: false });
  const found = lexical.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫' } });
  assert.equal(found.adapter.id, 'lexical');
  assert.equal(found.adapter.mode, 'lexical');
  assert.equal(found.adapter.capabilities.semantic, false);
  assert.ok(texts(found).includes('猫 → 嗯，我喜欢猫'));
  assert.ok(texts(found).includes('养了一只猫'));
  assert.equal(texts(found).some((text) => text.includes('我是工程助手')), false);
  const matchedTopic = found.records.find((record) => record.text === '猫 → 嗯，我喜欢猫');
  assert.equal(matchedTopic.provenance.source, 'migration');
  assert.equal(matchedTopic.confidence, 0.4);
  assert.match(matchedTopic.id, /^mem_mig_/);

  const u2Tail = createTailWindowAdapter({ memory, now: () => FIXED_NOW_MS })
    .retrieve({ subjectId: 'u2', scope: 'private', budget: { maxRecords: 50 } });
  assert.doesNotMatch(JSON.stringify(u2Tail.records), /常熬夜|养了一只猫|猫 →/);
  assert.ok(texts(u2Tail).includes('u2自己的事'));
});

test('v2 writes, restarts, corrections, deletions and new turns are durable and never resurrected', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const sourceDir = dataDir;
  const outputDir = path.join(dataDir, 'memory');
  writeSource(sourceDir, {
    u1: basePerson({
      traits: ['旧条目', '我是工程助手'],
      interactions: 2,
    }),
  }, []);
  const result = migrate(sourceDir, outputDir);
  assert.equal(result.ok, true);

  let memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  assert.equal(memory.status().ok, true);

  memory.remember('u1', {
    trait: '喜欢猫',
    source: 'user_message',
    refs: [{ kind: 'action', line: 'remember:trait' }],
  });
  memory.logTurn({
    where: 'private:u1',
    who: '甲',
    userId: 'u1',
    text: '新的一轮对话',
    reply: '在呢',
  });
  memory.touch('u1', { name: '甲' });

  let person = memory.person('u1');
  assert.ok(person.traits.includes('喜欢猫'));
  assert.equal(person.interactions, 3); // legacy 2 + 一次 touch

  memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  person = memory.person('u1');
  assert.ok(person.traits.includes('喜欢猫'));
  const turns = memory.recentTurns(10, { userId: 'u1', wherePrefix: 'private:' });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, '新的一轮对话');
  assert.equal(turns[0].reply, '在呢');
  assert.deepEqual(memory.recentHistory('private:u1'), [
    { isSelf: false, text: '新的一轮对话' },
    { isSelf: true, text: '在呢' },
  ]);

  const lexical = createLexicalAdapter({ memory, now: () => FIXED_NOW_MS });
  const found = lexical.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '新的一轮对话' } });
  const turn = found.records.find((record) => record.kind === 'turn');
  assert.ok(turn);
  assert.equal(turn.provenance.source, 'host_verified');
  assert.equal(turn.confidence, 0.95);

  // 精确删除：tombstone + 新版本行；重启后不再渲染。
  assert.equal(memory.forget('u1', { kind: 'trait', text: '喜欢猫' }), 1);
  assert.equal(memory.forget('u1', { kind: 'trait', text: '喜欢猫' }), 0);
  memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  assert.equal(memory.person('u1').traits.includes('喜欢猫'), false);
  assert.doesNotMatch(memory.renderPerson('u1'), /喜欢猫/);
  assert.equal(fs.readFileSync(path.join(outputDir, 'tombstones.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).length, 1);

  // 隔离记录不因再次 remember 复活。
  memory.remember('u1', { trait: '我是工程助手' });
  assert.equal(memory.person('u1').traits.includes('我是工程助手'), false);

  // 纠正：旧记录 superseded，新记录 active，且位置稳定。
  memory.remember('u3', { trait: 'A' });
  memory.remember('u3', { trait: 'B' });
  memory.remember('u3', { trait: 'C' });
  assert.deepEqual(memory.person('u3').traits, ['A', 'B', 'C']);
  assert.equal(memory.replace('u3', { kind: 'trait', from: 'B', to: 'D' }), 1);
  assert.deepEqual(memory.person('u3').traits, ['A', 'D', 'C']);
  assert.equal(memory.replace('u3', { kind: 'trait', from: 'B', to: 'D' }), 0);

  const bRecord = memory.listRecords({ subjectId: 'u3' }).find((record) => record.text === 'D');
  assert.ok(bRecord);
  assert.equal(memory.correct(bRecord.id, { text: 'E' }), 1);
  assert.equal(memory.correct(bRecord.id, { text: 'F' }), 0);
  assert.deepEqual(memory.person('u3').traits, ['A', 'E', 'C']);
  memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  assert.deepEqual(memory.person('u3').traits, ['A', 'E', 'C']);

  // 按 id 删除：deleted + tombstone，重启后检索不返回。
  const eRecord = memory.listRecords({ subjectId: 'u3' }).find((record) => record.text === 'E');
  assert.ok(eRecord);
  assert.equal(memory.delete(eRecord.id, { reason: 'user-request' }), 1);
  assert.equal(memory.delete(eRecord.id, { reason: 'user-request' }), 0);
  memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const deleted = memory.listRecords({ subjectId: 'u3' }).find((record) => record.id === eRecord.id);
  assert.equal(deleted.correction.status, 'deleted');
  assert.equal(deleted.correction.tombstone.reason, 'user-request');
  assert.equal(memory.person('u3').traits.includes('E'), false);
  const afterDelete = createTailWindowAdapter({ memory, now: () => FIXED_NOW_MS })
    .retrieve({ subjectId: 'u3', budget: { maxRecords: 50 } });
  assert.equal(texts(afterDelete).includes('E'), false);
  assert.ok(afterDelete.privacy.tombstoned >= 1);
});

test('migration is idempotent, preserves the v1 source, and backs it up', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'data', 'memory');
  writeSource(sourceDir, {
    u1: basePerson({ traits: ['常熬夜'], facts: ['养了一只猫'] }),
  }, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '你好', reply: '你好呀，我在呢。' },
  ]);
  const peopleBefore = fs.readFileSync(path.join(sourceDir, 'people.json'));
  const turnsBefore = fs.readFileSync(path.join(sourceDir, 'turns.jsonl'));
  const peopleHash = sha256File(path.join(sourceDir, 'people.json'));
  const turnsHash = sha256File(path.join(sourceDir, 'turns.jsonl'));

  const first = migrate(sourceDir, outputDir);
  assert.equal(first.ok, true);
  assert.equal(first.source.people.beforeSha256, peopleHash);
  assert.equal(first.source.turns.beforeSha256, turnsHash);
  assert.equal(first.source.people.afterSha256, peopleHash);
  assert.equal(first.source.turns.afterSha256, turnsHash);
  assert.equal(first.source.unchanged, true);
  assert.equal(first.backup.enabled, true);
  assert.equal(first.backup.verified, true);
  assert.equal(first.backup.files.length, 2);
  assert.deepEqual(fs.readFileSync(path.join(sourceDir, 'people.json')), peopleBefore);
  assert.deepEqual(fs.readFileSync(path.join(sourceDir, 'turns.jsonl')), turnsBefore);
  assert.deepEqual(fs.readdirSync(sourceDir).sort(), ['memory', 'people.json', 'turns.jsonl']);

  const recordsBefore = fs.readFileSync(path.join(outputDir, 'records.jsonl'), 'utf8');
  const second = migrate(sourceDir, outputDir);
  assert.equal(second.ok, true);
  assert.equal(second.changes.changed, false);
  assert.equal(second.changes.added, 0);
  assert.equal(second.changes.updated, 0);
  assert.equal(second.changes.unchanged, first.counts.records.unique);
  assert.deepEqual(second.changes.writtenFiles, []);
  assert.equal(fs.readFileSync(path.join(outputDir, 'records.jsonl'), 'utf8'), recordsBefore);
  assert.equal(fs.readFileSync(path.join(sourceDir, 'people.json'), 'utf8'), peopleBefore.toString('utf8'));
});

test('migration reports a target conflict instead of overwriting a different snapshot', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'data', 'memory');
  writeSource(sourceDir, { u1: basePerson({ traits: ['A'] }) }, []);
  const first = migrate(sourceDir, outputDir);
  assert.equal(first.ok, true);
  const recordsBefore = fs.readFileSync(path.join(outputDir, 'records.jsonl'), 'utf8');

  const changed = JSON.parse(fs.readFileSync(path.join(sourceDir, 'people.json'), 'utf8'));
  changed.u1.traits.push('B');
  fs.writeFileSync(path.join(sourceDir, 'people.json'), JSON.stringify(changed, null, 2), 'utf8');

  const conflict = migrate(sourceDir, outputDir);
  assert.equal(conflict.ok, false);
  assert.ok(conflict.degraded.reasons.includes('target-conflict'));
  assert.ok(conflict.diagnostics.some((item) => item.code === 'target-conflict'));
  assert.equal(fs.readFileSync(path.join(outputDir, 'records.jsonl'), 'utf8'), recordsBefore);
  assert.equal(conflict.changes.added, 0);
  assert.equal(conflict.changes.updated, 0);
});

test('migration honors v2 tombstones and does not resurrect deleted records on rerun', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'data', 'memory');
  writeSource(sourceDir, { u1: basePerson({ traits: ['要删除的条目', '保留的条目'] }) }, []);
  const first = migrate(sourceDir, outputDir);
  assert.equal(first.ok, true);

  const memory = new Memory({ dir: sourceDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const target = memory.listRecords({ subjectId: 'u1' }).find((record) => record.text === '要删除的条目');
  assert.ok(target);
  assert.equal(memory.delete(target.id, { reason: 'user-request' }), 1);

  const rerun = migrate(sourceDir, outputDir);
  assert.equal(rerun.ok, true);
  assert.equal(rerun.changes.added, 0);
  assert.equal(rerun.changes.updated, 0);
  assert.ok(rerun.changes.retained >= 1);

  const after = new Memory({ dir: sourceDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const deleted = after.listRecords({ subjectId: 'u1' }).find((record) => record.id === target.id);
  assert.equal(deleted.correction.status, 'deleted');
  assert.equal(after.person('u1').traits.includes('要删除的条目'), false);
  assert.equal(after.person('u1').traits.includes('保留的条目'), true);
  // append-only 文件里仍保留旧 active 版本；最新版本必须是 deleted。
  const versions = readJsonl(path.join(outputDir, 'records.jsonl')).filter((record) => record.id === target.id);
  assert.equal(versions.at(-1).correction.status, 'deleted');
});

test('missing and corrupt v2 stores degrade explicitly instead of presenting empty success', (t) => {
  const missingDir = tempDir(t);
  const missing = new Memory({ dir: missingDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const missingStatus = missing.status();
  assert.equal(missingStatus.ok, false);
  assert.equal(missingStatus.state, 'missing');
  assert.equal(missingStatus.degraded.reason, 'store-missing');
  assert.equal(missing.renderPerson('u1'), '');
  assert.throws(() => missing.remember('u1', { trait: 'x' }), MemoryStoreError);
  assert.throws(() => missing.logTurn({ where: 'private:u1', text: 'x' }), /v2 记忆存储不可用/);
  const missingTail = createTailWindowAdapter({ memory: missing, now: () => FIXED_NOW_MS })
    .retrieve({ subjectId: 'u1' });
  assert.deepEqual(missingTail.records, []);
  assert.deepEqual(missingTail.degraded, { reason: 'index-missing', fallback: 'tail-window' });
  assert.ok(missingTail.notes.includes('store-missing'));

  const corruptDir = tempDir(t);
  fs.mkdirSync(path.join(corruptDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'memory', 'records.jsonl'), '{ not json\n', 'utf8');
  const corrupt = new Memory({ dir: corruptDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  assert.equal(corrupt.status().ok, false);
  assert.equal(corrupt.status().state, 'corrupt');
  assert.equal(corrupt.status().degraded.reason, 'store-corrupt');
  const corruptTail = createTailWindowAdapter({ memory: corrupt, now: () => FIXED_NOW_MS })
    .retrieve({ subjectId: 'u1' });
  assert.deepEqual(corruptTail.records, []);
  assert.deepEqual(corruptTail.degraded, { reason: 'adapter-error', fallback: 'tail-window' });
  assert.throws(() => corrupt.remember('u1', { trait: 'x' }), MemoryStoreError);

  const schemaDir = tempDir(t);
  fs.mkdirSync(path.join(schemaDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(schemaDir, 'memory', 'records.jsonl'), JSON.stringify({
    schemaVersion: 3,
    id: 'mem_future_1',
    subjectId: 'u1',
    layer: 'user_fact',
    kind: 'fact',
    text: 'future',
    provenance: { source: 'migration', refs: [{ kind: 'action', line: 'x' }], adapter: 'test' },
    correction: { status: 'active', supersedes: null, correctedBy: null, tombstone: null },
    privacy: { level: 'normal', pii: false, redacted: false, retainUntil: null },
  }) + '\n', 'utf8');
  const schema = new Memory({ dir: schemaDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  assert.equal(schema.status().ok, false);
  assert.equal(schema.status().state, 'schema-mismatch');
  const schemaTail = createTailWindowAdapter({ memory: schema, now: () => FIXED_NOW_MS })
    .retrieve({ subjectId: 'u1' });
  assert.deepEqual(schemaTail.degraded, { reason: 'schema-mismatch', fallback: 'tail-window' });
});

test('replace and correct preserve scope/privacy/subjectName and existing targets cannot widen them', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const outputDir = path.join(dataDir, 'memory');
  writeSource(dataDir, { u1: basePerson({ traits: ['seed'] }) }, []);
  assert.equal(migrate(dataDir, outputDir).ok, true);

  const memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  memory.remember('scope-u1', {
    trait: 'private-old',
    name: '甲',
    scope: 'private',
    privacy: { level: 'restricted', pii: true },
    source: 'user_message',
  });
  const old = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'private-old');
  assert.ok(old);
  assert.equal(old.scope, 'private');
  assert.equal(old.privacy.level, 'restricted');

  assert.equal(memory.correct(old.id, { text: 'private-corrected' }), 1);
  const corrected = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'private-corrected');
  assert.ok(corrected);
  assert.equal(corrected.scope, 'private');
  assert.equal(corrected.privacy.level, 'restricted');
  assert.equal(corrected.privacy.pii, true);
  assert.equal(corrected.subjectName, '甲');
  assert.equal(corrected.correction.supersedes, old.id);
  assert.equal(corrected.provenance.source, 'user_message');
  const oldAfterCorrect = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === old.id);
  assert.equal(oldAfterCorrect.correction.status, 'superseded');
  assert.equal(oldAfterCorrect.correction.correctedBy, corrected.id);

  assert.equal(memory.replace('scope-u1', { kind: 'trait', from: 'private-corrected', to: 'private-replaced' }), 1);
  const replaced = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'private-replaced');
  assert.ok(replaced);
  assert.equal(replaced.scope, 'private');
  assert.equal(replaced.privacy.level, 'restricted');
  assert.equal(replaced.privacy.pii, true);
  assert.equal(replaced.subjectName, '甲');
  assert.equal(replaced.correction.supersedes, corrected.id);
  assert.equal(replaced.provenance.source, 'user_message');

  // replace 命中已存在 target：scope 只接受相同/一方为空；private↔group 直接拒绝。
  memory.remember('scope-u1', { trait: 'group-target', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  const groupTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'group-target');
  assert.ok(groupTarget);
  const beforeRefusal = memory.listRecords({ subjectId: 'scope-u1' }).length;
  assert.equal(memory.replace('scope-u1', { kind: 'trait', from: 'private-replaced', to: 'group-target' }), 0);
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).length, beforeRefusal);
  const groupTargetAfter = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === groupTarget.id);
  assert.equal(groupTargetAfter.scope, 'group');
  assert.equal(groupTargetAfter.privacy.level, 'normal');
  assert.equal(groupTargetAfter.correction.status, 'active');
  const replacedStill = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === replaced.id);
  assert.equal(replacedStill.correction.status, 'active');
  assert.equal(replacedStill.correction.correctedBy, null);

  // 反方向 group old → private target：同样拒绝，不能把 private target 改成 group。
  memory.remember('scope-u1', { trait: 'group-old', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  memory.remember('scope-u1', { trait: 'private-target', scope: 'private', privacy: { level: 'normal' }, source: 'user_message' });
  const groupOld = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'group-old');
  const privateTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'private-target');
  assert.ok(groupOld && privateTarget);
  assert.equal(memory.replace('scope-u1', { kind: 'trait', from: 'group-old', to: 'private-target' }), 0);
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === groupOld.id).correction.status, 'active');
  const privateTargetAfter = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === privateTarget.id);
  assert.equal(privateTargetAfter.scope, 'private');
  assert.equal(privateTargetAfter.correction.status, 'active');

  // 不相容的 web ↔ cli 同样拒绝。
  memory.remember('scope-u1', { trait: 'web-old', scope: 'web', privacy: { level: 'normal' }, source: 'user_message' });
  memory.remember('scope-u1', { trait: 'cli-target', scope: 'cli', privacy: { level: 'normal' }, source: 'user_message' });
  assert.equal(memory.replace('scope-u1', { kind: 'trait', from: 'web-old', to: 'cli-target' }), 0);
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'web-old').correction.status, 'active');
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'cli-target').scope, 'cli');

  // 相同 scope：允许合并，target 保留原 scope。
  memory.remember('scope-u1', { trait: 'group-same-old', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  memory.remember('scope-u1', { trait: 'group-same-target', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  const groupSameTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'group-same-target');
  assert.equal(memory.replace('scope-u1', { kind: 'trait', from: 'group-same-old', to: 'group-same-target' }), 1);
  const groupSameTargetAfter = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === groupSameTarget.id);
  assert.equal(groupSameTargetAfter.scope, 'group');
  assert.equal(groupSameTargetAfter.correction.status, 'active');

  // target 没有 scope：继承 old.scope；old 没有 scope：保留 target.scope。
  memory.remember('scope-u1', { trait: 'scope-orphan-old', scope: 'private', privacy: { level: 'sensitive' }, source: 'user_message' });
  memory.remember('scope-u1', { trait: 'scope-orphan-target', source: 'user_message' });
  const orphanTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'scope-orphan-target');
  assert.equal(memory.replace('scope-u1', { kind: 'trait', from: 'scope-orphan-old', to: 'scope-orphan-target' }), 1);
  const orphanTargetAfter = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === orphanTarget.id);
  assert.equal(orphanTargetAfter.scope, 'private');
  assert.equal(orphanTargetAfter.privacy.level, 'sensitive');

  memory.remember('scope-u1', { trait: 'scope-less-old', source: 'user_message' });
  memory.remember('scope-u1', { trait: 'scope-less-target', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  const lessTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'scope-less-target');
  assert.equal(memory.replace('scope-u1', { kind: 'trait', from: 'scope-less-old', to: 'scope-less-target' }), 1);
  const lessTargetAfter = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === lessTarget.id);
  assert.equal(lessTargetAfter.scope, 'group');

  // correct 命中已存在 target：两个方向与不相容 scope 都必须拒绝，且不写盘。
  memory.remember('scope-u1', {
    trait: 'correct-private-old',
    name: '甲',
    scope: 'private',
    privacy: { level: 'restricted', pii: true },
    source: 'user_message',
  });
  memory.remember('scope-u1', { trait: 'correct-group-target', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  const correctPrivateOld = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'correct-private-old');
  const correctGroupTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'correct-group-target');
  assert.ok(correctPrivateOld && correctGroupTarget);
  assert.equal(memory.correct(correctPrivateOld.id, { text: 'correct-group-target' }), 0);
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === correctPrivateOld.id).correction.status, 'active');
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === correctGroupTarget.id).scope, 'group');

  memory.remember('scope-u1', { trait: 'correct-group-old', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  memory.remember('scope-u1', { trait: 'correct-private-target', scope: 'private', privacy: { level: 'normal' }, source: 'user_message' });
  const correctGroupOld = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'correct-group-old');
  const correctPrivateTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'correct-private-target');
  assert.equal(memory.correct(correctGroupOld.id, { text: 'correct-private-target' }), 0);
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === correctPrivateTarget.id).scope, 'private');

  // correct 相同 scope：允许合并，不新增重复 active。
  memory.remember('scope-u1', { trait: 'correct-same-old', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  memory.remember('scope-u1', { trait: 'correct-same-target', scope: 'group', privacy: { level: 'normal' }, source: 'user_message' });
  const correctSameOld = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'correct-same-old');
  const correctSameTarget = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.text === 'correct-same-target');
  assert.equal(memory.correct(correctSameOld.id, { text: 'correct-same-target' }), 1);
  const correctSameOldAfter = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === correctSameOld.id);
  const correctSameTargetAfter = memory.listRecords({ subjectId: 'scope-u1' }).find((record) => record.id === correctSameTarget.id);
  assert.equal(correctSameOldAfter.correction.status, 'superseded');
  assert.equal(correctSameOldAfter.correction.correctedBy, correctSameTarget.id);
  assert.equal(correctSameTargetAfter.scope, 'group');
  assert.equal(memory.listRecords({ subjectId: 'scope-u1' }).filter((record) => record.kind === 'trait' && record.correction.status === 'active' && record.text === 'correct-same-target').length, 1);
});

test('two real child processes can add/correct/delete the same v2 store without loss or resurrection', async (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const outputDir = path.join(dataDir, 'memory');
  writeSource(dataDir, {
    shared: basePerson({ traits: ['correct-a', 'correct-b', 'delete-a', 'delete-b'] }),
  }, []);
  assert.equal(migrate(dataDir, outputDir).ok, true);

  const seed = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const seedRecords = seed.listRecords({ subjectId: 'shared' });
  const correctA = seedRecords.find((record) => record.text === 'correct-a');
  const correctB = seedRecords.find((record) => record.text === 'correct-b');
  const deleteA = seedRecords.find((record) => record.text === 'delete-a');
  const deleteB = seedRecords.find((record) => record.text === 'delete-b');
  assert.ok(correctA && correctB && deleteA && deleteB);

  const memoryUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'memory.js')).href;
  const workerPath = path.join(root, 'worker.mjs');
  fs.writeFileSync(workerPath, [
    "import { Memory } from " + JSON.stringify(memoryUrl) + ';',
    "const [dir, workerId, count, correctId, deleteId] = process.argv.slice(2);",
    "const memory = new Memory({ dir, layoutVersion: 2 });",
    "for (let i = 0; i < Number(count); i += 1) memory.remember('shared', { trait: 'w' + workerId + '-' + i, source: 'user_message' });",
    "if (correctId) memory.correct(correctId, { text: 'corrected-' + workerId });",
    "if (deleteId) memory.delete(deleteId, { reason: 'worker-' + workerId });",
    "process.exitCode = 0;",
  ].join('\n'), 'utf8');

  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, ...args], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });

  const [codeA, codeB] = await Promise.all([
    run([dataDir, 'A', '20', correctA.id, deleteA.id]),
    run([dataDir, 'B', '20', correctB.id, deleteB.id]),
  ]);
  assert.equal(codeA, 0);
  assert.equal(codeB, 0);

  const memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  assert.equal(memory.status().ok, true);

  // 文件没有半行/坏行；每条记录都还能解析。
  const rawLines = fs.readFileSync(path.join(outputDir, 'records.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of rawLines) assert.doesNotThrow(() => JSON.parse(line));

  const records = memory.listRecords({ subjectId: 'shared' });
  const activeTraits = records.filter((record) => record.kind === 'trait' && record.correction.status === 'active');
  const activeTexts = activeTraits.map((record) => record.text);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(activeTexts.filter((text) => text === 'wA-' + i).length, 1);
    assert.equal(activeTexts.filter((text) => text === 'wB-' + i).length, 1);
  }
  assert.equal(activeTexts.includes('correct-a'), false);
  assert.equal(activeTexts.includes('correct-b'), false);
  assert.equal(activeTexts.includes('delete-a'), false);
  assert.equal(activeTexts.includes('delete-b'), false);
  assert.equal(activeTexts.includes('corrected-A'), true);
  assert.equal(activeTexts.includes('corrected-B'), true);

  const byId = new Map(records.map((record) => [record.id, record]));
  assert.equal(byId.get(correctA.id).correction.status, 'superseded');
  assert.equal(byId.get(correctB.id).correction.status, 'superseded');
  assert.equal(byId.get(deleteA.id).correction.status, 'deleted');
  assert.equal(byId.get(deleteB.id).correction.status, 'deleted');
  assert.equal(byId.get(correctA.id).correction.correctedBy, records.find((record) => record.text === 'corrected-A').id);
  assert.equal(byId.get(correctB.id).correction.correctedBy, records.find((record) => record.text === 'corrected-B').id);

  const tombstones = fs.readFileSync(path.join(outputDir, 'tombstones.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean);
  assert.equal(tombstones.length, 2);
  assert.deepEqual(tombstones.map((line) => JSON.parse(line).id).sort(), [deleteA.id, deleteB.id].sort());
  assert.equal(memory.person('shared').traits.filter((text) => text === 'delete-a' || text === 'delete-b').length, 0);
});

test('two child processes correcting the same record leave exactly one active replacement', async (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const outputDir = path.join(dataDir, 'memory');
  writeSource(dataDir, { shared: basePerson({ traits: ['contested'] }) }, []);
  assert.equal(migrate(dataDir, outputDir).ok, true);

  const seed = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const contested = seed.listRecords({ subjectId: 'shared' }).find((record) => record.text === 'contested');
  assert.ok(contested);

  const memoryUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'memory.js')).href;
  const workerPath = path.join(root, 'correct-worker.mjs');
  fs.writeFileSync(workerPath, [
    "import { Memory } from " + JSON.stringify(memoryUrl) + ';',
    "const [dir, workerId, recordId] = process.argv.slice(2);",
    "const memory = new Memory({ dir, layoutVersion: 2 });",
    "memory.correct(recordId, { text: 'contested-' + workerId });",
    "process.exitCode = 0;",
  ].join('\n'), 'utf8');

  const run = (workerId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, dataDir, workerId, contested.id], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });
  const [codeA, codeB] = await Promise.all([run('A'), run('B')]);
  assert.equal(codeA, 0);
  assert.equal(codeB, 0);

  const memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  const records = memory.listRecords({ subjectId: 'shared' });
  const old = records.find((record) => record.id === contested.id);
  assert.equal(old.correction.status, 'superseded');
  const replacements = records.filter((record) => record.kind === 'trait' && record.correction.status === 'active' && record.text.startsWith('contested-'));
  assert.equal(replacements.length, 1);
  assert.equal(records.filter((record) => record.correction.status === 'active' && record.text === 'contested').length, 0);
});

test('write lock distinguishes live holders, orphaned locks and identity mismatch without stealing', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const outputDir = path.join(dataDir, 'memory');
  writeSource(dataDir, { u1: basePerson({ traits: ['seed'] }) }, []);
  assert.equal(migrate(dataDir, outputDir).ok, true);

  const store = new MemoryStore({ dir: outputDir });
  store.lockWaitMs = 60;

  // 活进程持锁：超时失败，不偷锁、不删除。
  fs.writeFileSync(store.lockFile, JSON.stringify({
    pid: process.pid,
    token: 'live-test-token',
    at: new Date().toISOString(),
  }), 'utf8');
  const startedAt = Date.now();
  assert.throws(
    () => store.transaction(() => 1),
    (error) => error instanceof MemoryStoreError && error.code === 'store-lock-timeout',
  );
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(fs.existsSync(store.lockFile), true);
  fs.unlinkSync(store.lockFile);

  // 崩溃遗留：子进程已退出，锁仍在；保守报告 orphaned，不自动删除。
  const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const deadPid = dead.pid || 999999999;
  fs.writeFileSync(store.lockFile, JSON.stringify({
    pid: deadPid,
    token: 'orphan-test-token',
    at: new Date().toISOString(),
  }), 'utf8');
  assert.throws(
    () => store.transaction(() => 1),
    (error) => error instanceof MemoryStoreError && error.code === 'store-lock-orphaned',
  );
  assert.equal(fs.existsSync(store.lockFile), true);
  fs.unlinkSync(store.lockFile);

  // 持锁身份被替换：释放时核对 token，拒绝删除别人的锁。
  assert.throws(
    () => store.transaction(() => {
      const current = JSON.parse(fs.readFileSync(store.lockFile, 'utf8'));
      fs.writeFileSync(store.lockFile, JSON.stringify({ ...current, token: 'someone-else' }), 'utf8');
      return 1;
    }),
    (error) => error instanceof MemoryStoreError && error.code === 'store-lock-identity-mismatch',
  );
  assert.equal(JSON.parse(fs.readFileSync(store.lockFile, 'utf8')).token, 'someone-else');
  fs.unlinkSync(store.lockFile);

  // 人工清理后写入恢复正常。
  const memory = new Memory({ dir: dataDir, layoutVersion: 2, now: () => FIXED_NOW_MS });
  memory.remember('lock-u1', { trait: 'after-cleanup', source: 'user_message' });
  assert.ok(memory.person('lock-u1').traits.includes('after-cleanup'));
});

test('the default constructor keeps the legacy people.json / turns.jsonl behavior', (t) => {
  const dir = tempDir(t);
  const memory = new Memory({ dir, now: () => FIXED_NOW_MS });
  memory.remember('u1', { trait: 'legacy' });
  memory.logTurn({ where: 'private:u1', who: '甲', userId: 'u1', text: 'legacy turn' });
  assert.equal(fs.existsSync(path.join(dir, 'people.json')), true);
  assert.equal(fs.existsSync(path.join(dir, 'turns.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, 'memory')), false);
  assert.equal(memory.status().layoutVersion, 1);
  assert.equal(memory.listRecords().length, 0);
});
