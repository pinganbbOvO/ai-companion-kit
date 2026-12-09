import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  migrateMemory,
  inventoryMemory,
  runCli,
  deterministicReplyFor,
  DEFAULT_POLLUTION_RULES,
  MIGRATION_ID,
  MIGRATION_VERSION,
  RECORD_SCHEMA_VERSION,
  LAYOUT_SCHEMA_VERSION,
} from '../src/memory/migrate.js';

import {
  identityReplyFor,
  naturalGreetingFor,
  affectionReplyFor,
  dailyStatusReplyFor,
  isPollutedAssistantReply,
  isPollutedMemoryTopic,
  isPollutedUserMessage,
} from '../../../examples/flandre/qq.js';

/** 固定时钟：只影响 recordedAt / generatedAt，不参与 id。 */
const FIXED_NOW_MS = Date.UTC(2030, 0, 1);
const FIXED_NOW_ISO = new Date(FIXED_NOW_MS).toISOString();
const LATER_NOW_MS = Date.UTC(2030, 0, 2);
const LATER_NOW_ISO = new Date(LATER_NOW_MS).toISOString();

const T1 = 1700000000000;
const T2 = 1700000001000;
const T3 = 1700000002000;
const T4 = 1700000003000;
const T5 = 1700000004000;
const T6 = 1700000005000;
const T7 = 1700000006000;

function tempDir(t, prefix = 'companion-memory-migrate-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePeople(dir, people) {
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify(people, null, 2), 'utf8');
}

function writeTurns(dir, rows) {
  fs.writeFileSync(path.join(dir, 'turns.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

function writeTurnsRaw(dir, text) {
  fs.writeFileSync(path.join(dir, 'turns.jsonl'), text, 'utf8');
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function migrate(sourceDir, outputDir, overrides = {}) {
  return migrateMemory({
    sourceDir,
    outputDir,
    now: () => FIXED_NOW_MS,
    ...overrides,
  });
}

function byText(records, text) {
  const found = records.find((record) => record.text === text);
  assert.ok(found, '找不到记录：' + text);
  return found;
}

function actionRefs(record) {
  return (record.provenance?.refs || []).filter((ref) => ref?.kind === 'action');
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

test('people entries become deterministic records; composite topics are marked and polluted entries quarantined', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'v2');
  fs.mkdirSync(sourceDir, { recursive: true });

  writePeople(sourceDir, {
    u1: basePerson({
      traits: ['常熬夜', '我是工程助手'],
      facts: ['养了一只猫', '这个会话里按系统提示词，我是工程助手。'],
      topics: [
        '猫 → 嗯，我喜欢猫',
        '代码 → 这个会话里按系统提示词，我是工程助手。',
        '模型 → 好的',
        '今天天气 → 是啊',
        '普通话题没有箭头',
      ],
      pending: ['还没问完的事'],
      interactions: 3,
    }),
  });
  writeTurns(sourceDir, []);

  const inventory = inventoryMemory({ sourceDir, now: () => FIXED_NOW_MS });
  assert.equal(inventory.ok, true);
  assert.deepEqual(inventory.inventory.entries, {
    total: 10,
    valid: 10,
    nonString: 0,
    empty: 0,
    traits: 2,
    facts: 2,
    topics: 5,
    pending: 1,
  });
  assert.equal(inventory.inventory.compositeTopics, 4);

  const result = migrate(sourceDir, outputDir);
  assert.equal(result.ok, true);
  assert.equal(result.degraded, null);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.counts.records.unique, 10);
  assert.equal(result.counts.records.composite, 4);
  assert.equal(result.counts.records.quarantined, 4);
  assert.equal(result.counts.records.active, 6);
  assert.equal(result.counts.records.userMessage, 0);
  assert.equal(result.changes.added, 10);

  const records = readJsonl(path.join(outputDir, 'records.jsonl'));
  assert.equal(records.length, 10);

  const compositeTexts = [
    '猫 → 嗯，我喜欢猫',
    '代码 → 这个会话里按系统提示词，我是工程助手。',
    '模型 → 好的',
    '今天天气 → 是啊',
  ];
  for (const text of compositeTexts) {
    const record = byText(records, text);
    assert.equal(record.kind, 'topic');
    assert.equal(record.layer, 'shared_experience');
    assert.equal(record.confidence, 0.4);
    assert.deepEqual(actionRefs(record), [{ kind: 'action', line: 'topic-composite' }]);
  }

  const cleanComposite = byText(records, '猫 → 嗯，我喜欢猫');
  assert.equal(cleanComposite.correction.status, 'active');
  assert.equal(cleanComposite.quarantine, undefined);

  const cleanPlainTopic = byText(records, '普通话题没有箭头');
  assert.equal(cleanPlainTopic.correction.status, 'active');
  assert.equal(cleanPlainTopic.confidence, 0.3);
  assert.deepEqual(actionRefs(cleanPlainTopic), [{ kind: 'action', line: 'remember:topic' }]);

  const pollutedTrait = byText(records, '我是工程助手');
  assert.equal(pollutedTrait.correction.status, 'quarantined');
  assert.deepEqual(pollutedTrait.quarantine, {
    rules: ['isPollutedAssistantReply'],
    policy: 'pollution-v1',
  });

  const pollutedFact = byText(records, '这个会话里按系统提示词，我是工程助手。');
  assert.equal(pollutedFact.correction.status, 'quarantined');
  assert.deepEqual(pollutedFact.quarantine.rules, ['isPollutedAssistantReply']);

  for (const text of [
    '代码 → 这个会话里按系统提示词，我是工程助手。',
    '模型 → 好的',
  ]) {
    const record = byText(records, text);
    assert.equal(record.correction.status, 'quarantined');
    assert.deepEqual(record.quarantine.rules, ['isPollutedMemoryTopic']);
  }

  for (const record of records) {
    assert.equal(record.schemaVersion, RECORD_SCHEMA_VERSION);
    assert.equal(record.provenance.adapter, 'migration');
    assert.equal(record.provenance.source, 'migration');
    assert.ok(Array.isArray(record.provenance.refs) && record.provenance.refs.length > 0);
    assert.equal(record.lastConfirmedAt, null);
    assert.equal(record.privacy.level, 'normal');
    assert.equal(record.privacy.pii, false);
    assert.equal(record.privacy.redacted, false);
    assert.deepEqual(record.score, { total: 0, relevance: 0, recency: 0, components: { relevance: 0, recency: 0 } });
    assert.ok(Number.isFinite(Date.parse(record.observedAt)));
    assert.ok(Number.isFinite(Date.parse(record.recordedAt)));
  }

  // 迁移记录永远不声称“用户已确认”。
  assert.equal(records.filter((record) => record.provenance.source === 'user_message').length, 0);
  assert.equal(records.filter((record) => record.provenance.source === 'host_verified').length, 0);
});

test('turns keep scope, never infer a subject from where, and exempt host-verified short replies', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'v2');
  fs.mkdirSync(sourceDir, { recursive: true });

  writePeople(sourceDir, {
    u1: basePerson({ traits: ['常熬夜'] }),
  });
  writeTurns(sourceDir, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '你是谁', reply: '我是芙兰呀，芙兰朵露·斯卡雷特。' },
    { t: T2, where: 'private:u1', who: '甲', text: '没有 userId 的一轮', reply: '嗯' },
    { t: T3, where: 'flandre-web', who: '甲', userId: 'u1', text: '网页里说的', reply: '嗯嗯' },
    { t: T4, where: 'group:1', who: '甲', userId: 'u2', text: '群里说的', reply: '嗯' },
    { t: T5, where: 'private:u1', who: '甲', userId: 'u1', text: '今天天气', reply: '我是芙兰呀，芙兰朵露·斯卡雷特。' },
    { t: T6, where: 'private:u1', who: '甲', userId: 'u1', text: '你是谁', reply: '我是 Claude（Anthropic 的模型），这里被配置成工程助手。' },
    { t: T7, where: 'private:u1', who: '甲', userId: 'u1', text: '你好', reply: '你好呀，我在呢。' },
  ]);

  const result = migrate(sourceDir, outputDir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);

  const records = readJsonl(path.join(outputDir, 'records.jsonl'));
  assert.equal(records.length, 8); // 1 条 trait + 7 条 turn
  assert.equal(result.counts.records.unique, 8);
  assert.equal(result.counts.records.unattributed, 1);
  assert.equal(result.counts.records.hostVerified, 2);
  assert.equal(result.counts.records.quarantined, 2);
  assert.equal(result.inventory.turns.lines, 7);
  assert.equal(result.inventory.turns.valid, 7);
  assert.equal(result.inventory.turns.withoutUserId, 1);
  assert.equal(result.inventory.turns.withUserId, 6);
  assert.deepEqual(result.inventory.turns.byScope, { private: 5, group: 1, web: 1, cli: 0, unknown: 0 });

  const unattributed = byText(records, '没有 userId 的一轮');
  assert.equal(unattributed.subjectId, null);
  assert.equal(unattributed.confidence, 0.3);
  assert.equal(unattributed.provenance.source, 'migration');
  assert.equal(unattributed.scope, 'private');
  assert.equal(unattributed.provenance.refs[0].userId, null);
  assert.equal(records.filter((record) => record.subjectId === 'u1' && record.text === '没有 userId 的一轮').length, 0);

  const identity = byText(records, '你是谁');
  // 第一行与最后一行同文本（不同输入/回复），按 id 区分；先取第一条 host_verified 的。
  const identityRecords = records.filter((record) => record.text === '你是谁');
  assert.equal(identityRecords.length, 2);
  const hostIdentity = identityRecords.find((record) => record.provenance.source === 'host_verified');
  assert.ok(hostIdentity);
  assert.equal(hostIdentity.correction.status, 'active');
  assert.equal(hostIdentity.confidence, 0.95);
  assert.equal(hostIdentity.scope, 'private');
  assert.equal(hostIdentity.quarantine, undefined);

  const modelIdentity = identityRecords.find((record) => record.provenance.source === 'model_claim');
  assert.ok(modelIdentity);
  assert.equal(modelIdentity.correction.status, 'quarantined');
  assert.equal(modelIdentity.confidence, 0.45);
  assert.deepEqual(modelIdentity.quarantine.rules, ['isPollutedAssistantReply']);

  const wrongInput = byText(records, '今天天气');
  assert.equal(wrongInput.provenance.source, 'model_claim');
  assert.equal(wrongInput.correction.status, 'quarantined');

  const greeting = byText(records, '你好');
  assert.equal(greeting.provenance.source, 'host_verified');
  assert.equal(greeting.correction.status, 'active');
  assert.equal(greeting.confidence, 0.95);

  const web = byText(records, '网页里说的');
  assert.equal(web.scope, 'web');
  assert.equal(web.subjectId, 'u1');
  assert.equal(web.provenance.refs[0].where, 'flandre-web');

  const group = byText(records, '群里说的');
  assert.equal(group.scope, 'group');
  assert.equal(group.subjectId, 'u2');
  assert.equal(group.provenance.source, 'model_claim');
  assert.equal(group.confidence, 0.45);

  // 账本条目没有 scope；turn 的 private / web / group 不混。
  assert.equal(byText(records, '常熬夜').scope, undefined);
  assert.equal(result.counts.records.byScope.private, 5);
  assert.equal(result.counts.records.byScope.web, 1);
  assert.equal(result.counts.records.byScope.group, 1);
  assert.equal(result.counts.records.byScope.unknown, 1);
  assert.equal(identity.provenance.source, 'host_verified');
});

test('record ids are deterministic and independent of recordedAt / output directory', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outA = path.join(root, 'out-a');
  const outB = path.join(root, 'out-b');
  fs.mkdirSync(sourceDir, { recursive: true });

  writePeople(sourceDir, {
    u1: basePerson({ traits: ['常熬夜'], facts: ['养了一只猫'] }),
  });
  writeTurns(sourceDir, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '你好', reply: '你好呀，我在呢。' },
  ]);

  const first = migrate(sourceDir, outA, { now: () => FIXED_NOW_MS });
  const second = migrate(sourceDir, outB, { now: () => LATER_NOW_MS });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  const recordsA = readJsonl(path.join(outA, 'records.jsonl'));
  const recordsB = readJsonl(path.join(outB, 'records.jsonl'));
  assert.deepEqual(recordsA.map((record) => record.id), recordsB.map((record) => record.id));
  assert.equal(recordsA.length, 3);
  for (const record of recordsA) {
    assert.match(record.id, /^mem_mig_(trait|fact|turn)_[0-9a-f]{8}(_\d+)?$/);
    assert.equal(record.recordedAt, FIXED_NOW_ISO);
  }
  for (const record of recordsB) {
    assert.equal(record.recordedAt, LATER_NOW_ISO);
  }

  const before = fs.readFileSync(path.join(outA, 'records.jsonl'), 'utf8');
  const rerun = migrate(sourceDir, outA, { now: () => LATER_NOW_MS });
  const after = fs.readFileSync(path.join(outA, 'records.jsonl'), 'utf8');
  assert.equal(rerun.changes.changed, false);
  assert.equal(rerun.changes.added, 0);
  assert.equal(rerun.changes.updated, 0);
  assert.equal(rerun.changes.unchanged, 3);
  assert.equal(after, before);
  assert.equal(readJsonl(path.join(outA, 'records.jsonl'))[0].recordedAt, FIXED_NOW_ISO);
});

test('backup and manifest prove the v1 source was not overwritten', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'v2');
  fs.mkdirSync(sourceDir, { recursive: true });

  writePeople(sourceDir, { u1: basePerson({ traits: ['常熬夜'] }) });
  writeTurns(sourceDir, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '你好', reply: '你好呀，我在呢。' },
  ]);
  const peopleBefore = fs.readFileSync(path.join(sourceDir, 'people.json'));
  const turnsBefore = fs.readFileSync(path.join(sourceDir, 'turns.jsonl'));

  const result = migrate(sourceDir, outputDir);
  assert.equal(result.ok, true);
  assert.equal(result.source.unchanged, true);
  assert.equal(result.source.people.sha256, createHash('sha256').update(peopleBefore).digest('hex'));
  assert.equal(result.source.turns.sha256, createHash('sha256').update(turnsBefore).digest('hex'));
  assert.equal(result.source.people.beforeSha256, result.source.people.afterSha256);
  assert.equal(result.source.turns.beforeSha256, result.source.turns.afterSha256);

  // v1 文件字节不变，且源目录里没有多出备份。
  assert.deepEqual(fs.readFileSync(path.join(sourceDir, 'people.json')), peopleBefore);
  assert.deepEqual(fs.readFileSync(path.join(sourceDir, 'turns.jsonl')), turnsBefore);
  assert.deepEqual(fs.readdirSync(sourceDir).sort(), ['people.json', 'turns.jsonl']);

  assert.equal(result.backup.enabled, true);
  assert.equal(result.backup.verified, true);
  assert.equal(result.backup.files.length, 2);
  for (const item of result.backup.files) {
    assert.equal(item.reused, false);
    const backupFile = path.join(outputDir, 'backup', item.file);
    assert.equal(sha256File(backupFile), item.sha256);
    assert.equal(item.sha256, item.file.startsWith('people.json') ? result.source.people.sha256 : result.source.turns.sha256);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, LAYOUT_SCHEMA_VERSION);
  assert.equal(manifest.migration.id, MIGRATION_ID);
  assert.equal(manifest.migration.version, MIGRATION_VERSION);
  assert.equal(manifest.source.people.sha256, result.source.people.sha256);
  assert.equal(manifest.source.turns.sha256, result.source.turns.sha256);
  assert.equal(manifest.source.unchanged, true);
  assert.equal(manifest.backup.files.length, 2);
  assert.equal(manifest.output.records.checksum, sha256File(path.join(outputDir, 'records.jsonl')));
  assert.equal(manifest.counts.records.unique, result.counts.records.unique);

  const rerun = migrate(sourceDir, outputDir, { now: () => LATER_NOW_MS });
  assert.equal(rerun.changes.changed, false);
  assert.equal(rerun.backup.reused, true);
  assert.equal(rerun.backup.files.length, 2);
  assert.ok(rerun.backup.files.every((item) => item.reused));
  assert.equal(fs.readdirSync(path.join(outputDir, 'backup')).length, 2);
});

test('malformed files and lines are reported deterministically without aborting the migration', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'v2');
  fs.mkdirSync(sourceDir, { recursive: true });

  writePeople(sourceDir, {
    u1: {
      name: '甲',
      traits: ['正常', 42, '', { x: 1 }],
      facts: 'not-an-array',
      topics: ['猫 → 好'],
      pending: null,
      lastSeenAt: 'not-a-time',
    },
    u2: 'not-a-person',
  });
  writeTurnsRaw(sourceDir, [
    JSON.stringify({ t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '好', reply: '嗯' }),
    'not json',
    JSON.stringify({ where: 'private:u1', who: '甲', text: '缺 userId', reply: '嗯' }),
    JSON.stringify({ where: 'private:u1', text: '', reply: '' }),
    '[]',
    '',
  ].join('\n'));

  const inventory = inventoryMemory({ sourceDir, now: () => FIXED_NOW_MS });
  assert.equal(inventory.ok, true);
  assert.deepEqual(inventory.inventory.entries, {
    total: 5,
    valid: 2,
    nonString: 2,
    empty: 1,
    traits: 1,
    facts: 0,
    topics: 1,
    pending: 0,
  });
  assert.equal(inventory.inventory.people, 2);
  assert.equal(inventory.inventory.validPeople, 1);
  assert.equal(inventory.inventory.invalidPeople, 1);
  assert.equal(inventory.inventory.turns.lines, 5);
  assert.equal(inventory.inventory.turns.valid, 2);
  assert.equal(inventory.inventory.turns.invalid, 2);
  assert.equal(inventory.inventory.turns.empty, 1);
  assert.equal(inventory.inventory.turns.withoutUserId, 1);

  const result = migrate(sourceDir, outputDir);
  assert.equal(result.ok, true);
  assert.ok(result.degraded);
  assert.equal(result.degraded.skipped.people, 1);
  assert.equal(result.degraded.skipped.entries, 3);
  assert.equal(result.degraded.skipped.turns, 3);
  assert.equal(result.counts.records.unique, 4);

  const codes = new Set(result.diagnostics.map((item) => item.code));
  for (const code of [
    'invalid-person',
    'invalid-person-field',
    'non-string-entry',
    'empty-entry',
    'missing-person-time',
    'invalid-turn-line',
    'invalid-turn-record',
    'empty-turn',
    'missing-turn-time',
  ]) {
    assert.ok(codes.has(code), '缺少诊断：' + code);
  }

  // 诊断只带结构位置，不带条目正文。
  const diagnosticJson = JSON.stringify(result.diagnostics);
  assert.doesNotMatch(diagnosticJson, /正常|猫|not json|缺 userId/);
  assert.ok(result.diagnostics.every((item) => typeof item.code === 'string' && typeof item.file === 'string'));

  const records = readJsonl(path.join(outputDir, 'records.jsonl'));
  assert.deepEqual(records.map((record) => record.text).sort(), ['好', '正常', '猫 → 好', '缺 userId'].sort());

  const before = fs.readFileSync(path.join(outputDir, 'records.jsonl'), 'utf8');
  const rerun = migrate(sourceDir, outputDir, { now: () => LATER_NOW_MS });
  assert.equal(rerun.changes.changed, false);
  assert.equal(fs.readFileSync(path.join(outputDir, 'records.jsonl'), 'utf8'), before);
  assert.deepEqual(rerun.diagnostics, result.diagnostics);
});

test('invalid people.json and a missing source directory degrade without losing valid turns or creating output', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'v2');
  fs.mkdirSync(sourceDir, { recursive: true });

  fs.writeFileSync(path.join(sourceDir, 'people.json'), '{ not valid json', 'utf8');
  writeTurns(sourceDir, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '你好', reply: '你好呀，我在呢。' },
  ]);

  const result = migrate(sourceDir, outputDir);
  assert.equal(result.ok, true);
  assert.ok(result.degraded);
  assert.ok(result.degraded.reasons.includes('invalid-json'));
  assert.equal(result.counts.records.unique, 1);
  assert.equal(result.counts.records.hostVerified, 1);
  assert.ok(result.diagnostics.some((item) => item.code === 'invalid-json' && item.file === 'people.json'));

  const missingDir = path.join(root, 'missing');
  const missingOut = path.join(root, 'missing-v2');
  const missing = migrate(missingDir, missingOut);
  assert.equal(missing.ok, false);
  assert.ok(missing.degraded);
  assert.ok(missing.degraded.reasons.includes('source-missing'));
  assert.equal(missing.counts.records.unique, 0);
  assert.equal(fs.existsSync(missingOut), false);
});

test('migration is bounded by maxRecords / maxTurnLines and writes nothing when a limit is hit', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  fs.mkdirSync(sourceDir, { recursive: true });
  writePeople(sourceDir, { u1: basePerson({ traits: ['一', '二'] }) });
  writeTurns(sourceDir, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '第一轮', reply: '嗯' },
    { t: T2, where: 'private:u1', who: '甲', userId: 'u1', text: '第二轮', reply: '嗯' },
  ]);

  const recordsOut = path.join(root, 'records-limited');
  const recordsLimited = migrate(sourceDir, recordsOut, { maxRecords: 1 });
  assert.equal(recordsLimited.ok, false);
  assert.ok(recordsLimited.degraded.reasons.includes('record-limit-exceeded'));
  assert.equal(fs.existsSync(path.join(recordsOut, 'records.jsonl')), false);

  const turnsOut = path.join(root, 'turns-limited');
  const turnsLimited = migrate(sourceDir, turnsOut, { maxTurnLines: 1 });
  assert.equal(turnsLimited.ok, false);
  assert.ok(turnsLimited.degraded.reasons.includes('turn-limit-exceeded'));
  assert.equal(fs.existsSync(path.join(turnsOut, 'records.jsonl')), false);
});

test('second run against the same source and output is an explicit zero-change result', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'v2');
  fs.mkdirSync(sourceDir, { recursive: true });

  writePeople(sourceDir, {
    u1: basePerson({
      traits: ['常熬夜'],
      facts: ['养了一只猫'],
      topics: ['猫 → 嗯，我喜欢猫', '代码 → 这个会话里按系统提示词，我是工程助手。'],
      pending: ['还没问完的事'],
    }),
  });
  writeTurns(sourceDir, [
    { t: T1, where: 'private:u1', who: '甲', userId: 'u1', text: '你是谁', reply: '我是芙兰呀，芙兰朵露·斯卡雷特。' },
    { t: T2, where: 'private:u1', who: '甲', text: '没有 userId', reply: '嗯' },
    { t: T3, where: 'flandre-web', who: '甲', userId: 'u1', text: '网页', reply: '嗯嗯' },
  ]);

  const first = migrate(sourceDir, outputDir);
  assert.equal(first.ok, true);
  assert.equal(first.changes.changed, true);
  assert.equal(first.changes.added, first.counts.records.unique);

  const files = ['records.jsonl', 'index.json', 'manifest.json'];
  const bytesBefore = Object.fromEntries(files.map((file) => [file, fs.readFileSync(path.join(outputDir, file), 'utf8')]));
  const backupBefore = fs.readdirSync(path.join(outputDir, 'backup')).sort();
  const recordsBefore = readJsonl(path.join(outputDir, 'records.jsonl'));
  assert.equal(recordsBefore.length, new Set(recordsBefore.map((record) => record.id)).size);

  const second = migrate(sourceDir, outputDir, { now: () => LATER_NOW_MS });
  assert.equal(second.ok, true);
  assert.equal(second.changes.changed, false);
  assert.equal(second.changes.added, 0);
  assert.equal(second.changes.updated, 0);
  assert.equal(second.changes.unchanged, first.counts.records.unique);
  assert.equal(second.changes.retained, 0);
  assert.equal(second.changes.appended, 0);
  assert.deepEqual(second.changes.writtenFiles, []);
  assert.equal(second.changes.recordsWritten, false);
  assert.equal(second.changes.indexWritten, false);
  assert.equal(second.changes.manifestWritten, false);
  assert.equal(second.changes.tombstonesCreated, false);
  assert.equal(second.changes.backupCreated, false);
  assert.equal(second.backup.reused, true);
  assert.equal(second.index.reused, true);
  assert.equal(second.manifest.reused, true);
  assert.deepEqual(second.counts, first.counts);
  assert.deepEqual(second.inventory, first.inventory);

  for (const file of files) {
    assert.equal(fs.readFileSync(path.join(outputDir, file), 'utf8'), bytesBefore[file]);
  }
  assert.deepEqual(fs.readdirSync(path.join(outputDir, 'backup')).sort(), backupBefore);

  const recordsAfter = readJsonl(path.join(outputDir, 'records.jsonl'));
  assert.equal(recordsAfter.length, recordsBefore.length);
  assert.equal(recordsAfter.length, new Set(recordsAfter.map((record) => record.id)).size);
});

test('CLI entry point is import-safe, writes JSON, and supports inventory / explicit files', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  const outputDir = path.join(root, 'v2');
  const explicitDir = path.join(root, 'explicit');
  fs.mkdirSync(sourceDir, { recursive: true });
  writePeople(sourceDir, { u1: basePerson({ traits: ['常熬夜'] }) });
  writeTurns(sourceDir, []);

  const out = [];
  const err = [];
  const help = runCli(['--help'], { stdout: (line) => out.push(line), stderr: (line) => err.push(line) });
  assert.equal(help.exitCode, 0);
  assert.match(out.join('\n'), /--source/);
  assert.deepEqual(err, []);

  out.length = 0;
  const inventory = runCli(['--inventory', '--source', sourceDir], {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(inventory.exitCode, 0);
  assert.equal(inventory.result.ok, true);
  assert.equal(inventory.result.inventory.entries.valid, 1);
  assert.equal(fs.existsSync(outputDir), false);

  out.length = 0;
  const migrated = runCli(['--source', sourceDir, '--output', outputDir, '--no-backup'], {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(migrated.exitCode, 0);
  assert.equal(migrated.result.ok, true);
  assert.equal(migrated.result.backup.enabled, false);
  assert.equal(fs.existsSync(path.join(outputDir, 'records.jsonl')), true);
  assert.equal(fs.existsSync(path.join(outputDir, 'backup')), false);
  const printed = JSON.parse(out.join('\n'));
  assert.equal(printed.ok, true);
  assert.equal(printed.changes.added, 1);

  out.length = 0;
  const explicit = runCli([
    '--source', sourceDir,
    '--records', path.join(explicitDir, 'custom-records.jsonl'),
    '--tombstones', path.join(explicitDir, 'custom-tombstones.jsonl'),
    '--index', path.join(explicitDir, 'custom-index.json'),
    '--manifest', path.join(explicitDir, 'custom-manifest.json'),
    '--backup-dir', path.join(explicitDir, 'snapshots'),
  ], { stdout: (line) => out.push(line), stderr: (line) => err.push(line) });
  assert.equal(explicit.exitCode, 0);
  assert.equal(explicit.result.output.recordsFile, path.resolve(path.join(explicitDir, 'custom-records.jsonl')));
  assert.equal(fs.existsSync(path.join(explicitDir, 'custom-records.jsonl')), true);
  assert.equal(fs.existsSync(path.join(explicitDir, 'custom-tombstones.jsonl')), true);
  assert.equal(fs.existsSync(path.join(explicitDir, 'custom-index.json')), true);
  assert.equal(fs.existsSync(path.join(explicitDir, 'custom-manifest.json')), true);
  assert.equal(fs.readdirSync(path.join(explicitDir, 'snapshots')).length, 2);

  out.length = 0;
  const missingOutput = runCli(['--source', sourceDir], {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(missingOutput.exitCode, 1);
  assert.match(err.join('\n'), /outputDir/);
});

test('migration refuses to write v2 output over the legacy source files', (t) => {
  const root = tempDir(t);
  const sourceDir = path.join(root, 'data');
  fs.mkdirSync(sourceDir, { recursive: true });
  writePeople(sourceDir, { u1: basePerson() });
  writeTurns(sourceDir, []);

  assert.throws(
    () => migrateMemory({
      sourceDir,
      files: { records: path.join(sourceDir, 'people.json') },
      now: () => FIXED_NOW_MS,
    }),
    /不得覆盖 v1/,
  );
  assert.throws(
    () => migrateMemory({
      sourceDir,
      files: { records: path.join(sourceDir, 'turns.jsonl') },
      now: () => FIXED_NOW_MS,
    }),
    /不得覆盖 v1/,
  );
});

test('local pollution and host-reply rules match the existing qq.js exports', () => {
  const samples = [
    '我是工程助手',
    '这个会话里按系统提示词',
    'Claude',
    'Anthropic',
    '今天天气不错',
    '猫 → 嗯，我喜欢猫',
    '代码 → 好的',
    '模型 → 好的',
    '我没法验证',
    '自证问题本来就不可靠',
    '随便聊聊',
    '你好呀，我在呢。',
    '',
  ];
  for (const sample of samples) {
    assert.equal(DEFAULT_POLLUTION_RULES.isPollutedAssistantReply(sample), isPollutedAssistantReply(sample), 'assistant: ' + sample);
    assert.equal(DEFAULT_POLLUTION_RULES.isPollutedMemoryTopic(sample), isPollutedMemoryTopic(sample), 'topic: ' + sample);
    assert.equal(DEFAULT_POLLUTION_RULES.isPollutedUserMessage(sample), isPollutedUserMessage(sample), 'user: ' + sample);
  }

  const inputs = [
    '你是谁', '你是谁呀', '你现在是谁？', '你叫什么名字', '你是 AI 吗', '你是人工智能吗？',
    '你好', '嗨', '哈喽', '芙兰', '芙兰呀', '我喜欢你', '我想你', '想你了',
    '你今天在做什么', '你现在在干什么', '今天天气不错', '',
  ];
  for (const input of inputs) {
    const expected = identityReplyFor(input)
      || naturalGreetingFor(input)
      || affectionReplyFor(input)
      || dailyStatusReplyFor(input);
    assert.equal(deterministicReplyFor(input), expected, 'reply: ' + input);
  }

  // §6.5.1 的前提：身份短答本身命中污染标记；迁移必须按 host_verified 豁免。
  assert.equal(isPollutedAssistantReply(identityReplyFor('你是谁')), true);
});
