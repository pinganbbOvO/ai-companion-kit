import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Memory } from '../src/memory.js';
import { createTailWindowAdapter } from '../src/memory/tail-window-adapter.js';
import {
  LexicalAdapter,
  createLexicalAdapter,
  LEXICAL_ADAPTER,
  LEXICAL_CAPABILITIES,
  RETRIEVAL_SCHEMA_VERSION,
} from '../src/memory/lexical-adapter.js';

/** 固定时钟：只为让 generatedAt 稳定，不参与记录排序（排序只看 observedAt）。 */
const FIXED_NOW = 1767225600000;
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-02-01T00:00:00.000Z';
const T3 = '2026-03-01T00:00:00.000Z';

function tempMemory(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-memory-lexical-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, memory: new Memory({ dir, ...opts }) };
}

function lexicalFor(memory) {
  return createLexicalAdapter({ memory, now: () => FIXED_NOW });
}

function seedTurns(dir, rows) {
  fs.writeFileSync(path.join(dir, 'turns.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

function texts(result) {
  return result.records.map((record) => record.text);
}

function reasonCount(result, reason) {
  return result.omitted.reasons.find((item) => item.reason === reason)?.count ?? 0;
}

let recordSeq = 0;

function makeRecord(overrides = {}) {
  recordSeq += 1;
  return {
    id: 'mem_test_' + recordSeq,
    subjectId: 'u1',
    layer: 'user_fact',
    kind: 'fact',
    text: '猫',
    provenance: { source: 'user_message', refs: [{ kind: 'action', line: 'remember:fact' }], adapter: 'fake' },
    observedAt: T1,
    recordedAt: T1,
    lastConfirmedAt: null,
    confidence: 0.9,
    stability: 'stable',
    correction: { status: 'active', supersedes: null, correctedBy: null, tombstone: null },
    privacy: { level: 'normal', pii: false, redacted: false, retainUntil: null },
    score: { total: 0, relevance: 0, recency: 0, components: {} },
    ...overrides,
  };
}

function turnRecord({ text, where = 'private:u1', userId = 'u1', subjectId = 'u1', observedAt = T1, ...rest } = {}) {
  return makeRecord({
    subjectId,
    layer: 'shared_experience',
    kind: 'turn',
    text,
    provenance: { source: 'host_verified', refs: [{ kind: 'turn', where, t: observedAt, userId }], adapter: 'fake' },
    observedAt,
    recordedAt: observedAt,
    confidence: 0.95,
    stability: 'volatile',
    ...rest,
  });
}

function fakeSource(records, extra = {}) {
  return {
    retrieve() {
      return {
        schemaVersion: 1,
        adapter: { id: 'fake', version: '1.0.0', mode: 'tail-window' },
        records,
        budget: { charsUsed: 0, recordsUsed: records.length, truncated: false },
        omitted: { count: 0, reasons: [] },
        privacy: { redactedCount: 0, tombstoned: 0, denied: false, deniedReason: null },
        degraded: null,
        ...extra,
      };
    },
  };
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

// ── 词面排序 ──────────────────────────────────────────────────

test('lexical ranking puts the strongest query-token overlap first and keeps the tail as fallback', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { fact: '喜欢猫' });
  memory.remember('u1', { fact: '常熬夜' });
  memory.remember('u1', { fact: '养了一只叫小白的猫' });
  const adapter = lexicalFor(memory);

  const phrase = adapter.retrieve({ subjectId: 'u1', query: { text: '喜欢猫' } });
  assert.deepEqual(texts(phrase), ['喜欢猫', '养了一只叫小白的猫', '常熬夜']);
  assert.equal(phrase.lexical.order, 'relevance');
  assert.equal(phrase.lexical.queryTokens, 2);
  assert.equal(phrase.lexical.matchedRecords, 1);
  assert.equal(phrase.records[0].score.relevance, 1);
  assert.equal(phrase.records[1].score.relevance, 0);
  assert.equal(phrase.degraded, null);

  // 单字查询走文档侧的单字索引；同分时按 newest-first + 原始次序。
  const single = adapter.retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(texts(single), ['养了一只叫小白的猫', '喜欢猫', '常熬夜']);
  assert.equal(single.records[0].score.relevance, 1);
  assert.equal(single.records[1].score.relevance, 1);
  assert.equal(single.records[2].score.relevance, 0);

  // 二元组查询只命中真正包含该词组的记录。
  const bigram = adapter.retrieve({ subjectId: 'u1', query: { text: '熬夜' } });
  assert.deepEqual(texts(bigram), ['常熬夜', '养了一只叫小白的猫', '喜欢猫']);

  // 同输入同输出（固定时钟下整份结果逐字段相等）。
  const request = { subjectId: 'u1', query: { text: '猫' } };
  assert.deepEqual(adapter.retrieve(request), adapter.retrieve(request));

  // 排序先于预算：预算只留下相关性最高的那条。
  const topOnly = adapter.retrieve({ subjectId: 'u1', query: { text: '喜欢猫' }, budget: { maxRecords: 1 } });
  assert.deepEqual(texts(topOnly), ['喜欢猫']);
  assert.equal(topOnly.budget.truncated, true);
});

test('equal relevance breaks ties newest-first and then by original order', (t) => {
  const records = [
    makeRecord({ text: '旧猫', observedAt: T1 }),
    makeRecord({ text: '新猫', observedAt: T3 }),
    makeRecord({ text: '同新猫', observedAt: T3 }),
  ];
  const adapter = createLexicalAdapter({ source: fakeSource(records), now: () => FIXED_NOW });

  const result = adapter.retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(texts(result), ['新猫', '同新猫', '旧猫']);
  assert.deepEqual(result.records.map((record) => record.score.relevance), [1, 1, 1]);
});

test('latin words are matched as whole tokens and case is folded', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { fact: 'API 文档在这里' });
  memory.remember('u1', { fact: '今天天气不错' });
  const adapter = lexicalFor(memory);

  const result = adapter.retrieve({ subjectId: 'u1', query: { text: 'api' } });
  assert.deepEqual(texts(result), ['API 文档在这里', '今天天气不错']);
  assert.equal(result.records[0].score.relevance, 1);
  assert.equal(result.records[1].score.relevance, 0);
});

test('query text is the only ranking input; topicHints do not filter or rank', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { fact: '喜欢猫' });
  memory.remember('u1', { fact: '常熬夜' });
  const adapter = lexicalFor(memory);

  const plain = adapter.retrieve({ subjectId: 'u1' });
  const hinted = adapter.retrieve({ subjectId: 'u1', query: { text: '', topicHints: ['猫'] } });
  assert.deepEqual(hinted.records, plain.records);
  assert.deepEqual(texts(hinted), ['常熬夜', '喜欢猫']);
  assert.equal(hinted.lexical.queryTokens, 0);
});

// ── 主体 / 会话隔离 ──────────────────────────────────────────

test('a subject never sees another subject ledger or another conversation tail', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { fact: 'u1 的猫' });
  memory.remember('u2', { fact: 'u2 的猫' });
  seedTurns(dir, [
    { t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: 'u1 私聊 猫' },
    { t: 2000, where: 'group:1', who: 'u1', userId: 'u1', text: 'u1 群里 猫' },
    { t: 3000, where: 'private:u2', who: 'u2', userId: 'u2', text: 'u2 私聊 猫' },
  ]);
  const adapter = lexicalFor(memory);

  const privateU1 = adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫' } });
  assert.deepEqual(texts(privateU1), ['u1 的猫', 'u1 私聊 猫']);
  assert.doesNotMatch(JSON.stringify(privateU1.records), /u2 的猫|u2 私聊|u1 群里/);
  assert.equal(reasonCount(privateU1, 'privacy'), 1);

  const groupU1 = adapter.retrieve({ subjectId: 'u1', scope: 'group', query: { text: '猫' } });
  assert.deepEqual(texts(groupU1), ['u1 的猫', 'u1 群里 猫']);
  assert.doesNotMatch(JSON.stringify(groupU1.records), /私聊/);

  const webU1 = adapter.retrieve({ subjectId: 'u1', scope: 'web', query: { text: '猫' } });
  assert.deepEqual(texts(webU1), ['u1 的猫']);

  // 精确 where 过滤：其它私聊键（包括别人的）一律 out-of-scope / privacy。
  const exact = adapter.retrieve({ subjectId: 'u1', scope: 'private', where: 'private:u1', query: { text: '猫' } });
  assert.deepEqual(texts(exact), ['u1 的猫', 'u1 私聊 猫']);
  assert.equal(reasonCount(exact, 'out-of-scope'), 1);

  // 请求指向别人的私聊键时，别人的行仍因 userId 不符被挡住。
  const foreign = adapter.retrieve({ subjectId: 'u1', scope: 'private', where: 'private:u2', query: { text: '猫' } });
  assert.deepEqual(texts(foreign), ['u1 的猫']);
  assert.doesNotMatch(JSON.stringify(foreign.records), /u2 私聊/);
});

test('privacy is enforced again before scoring even if a source adapter leaks a record', (t) => {
  const records = [
    makeRecord({ subjectId: 'u2', text: '别人的猫' }),
    makeRecord({ subjectId: 'u1', text: '我的猫' }),
    turnRecord({ text: '群里的猫', where: 'group:1', userId: 'u1' }),
    turnRecord({ text: '私聊的猫', where: 'private:u1', userId: 'u1' }),
    turnRecord({ text: '别人的私聊猫', where: 'private:u1', userId: 'u2' }),
  ];
  const adapter = createLexicalAdapter({ source: fakeSource(records), now: () => FIXED_NOW });

  const result = adapter.retrieve({
    subjectId: 'u1',
    scope: 'private',
    where: 'private:u1',
    query: { text: '猫' },
  });

  assert.deepEqual(texts(result), ['我的猫', '私聊的猫']);
  assert.doesNotMatch(JSON.stringify(result.records), /别人的猫|群里的猫|别人的私聊猫/);
  assert.equal(reasonCount(result, 'privacy'), 2);
  assert.equal(reasonCount(result, 'out-of-scope'), 1);
});

test('unattributed legacy turns stay hidden unless allowUnattributed is explicit', (t) => {
  const { dir, memory } = tempMemory(t);
  seedTurns(dir, [
    { t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: '有主的猫' },
    { t: 2000, where: 'private:u1', who: 'u1', text: '老格式没有 userId 的猫' },
  ]);
  const adapter = lexicalFor(memory);

  const hidden = adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫' } });
  assert.deepEqual(texts(hidden), ['有主的猫']);
  assert.equal(reasonCount(hidden, 'privacy'), 1);

  const shown = adapter.retrieve({
    subjectId: 'u1',
    scope: 'private',
    query: { text: '猫' },
    policy: { allowUnattributed: true },
  });
  assert.deepEqual(texts(shown), ['老格式没有 userId 的猫', '有主的猫']);
  assert.equal(shown.records[0].subjectId, null);
  assert.equal(shown.records[0].confidence, 0.3);
});

// ── 状态 / 脱敏 / 出处 ───────────────────────────────────────

test('only active, non-redacted and non-restricted records reach the result', (t) => {
  const records = [
    makeRecord({ text: '活跃的猫' }),
    makeRecord({ text: '敏感的猫', privacy: { level: 'sensitive', pii: false, redacted: false, retainUntil: null } }),
    makeRecord({ text: '隔离的猫', correction: { status: 'quarantined', supersedes: null, correctedBy: null, tombstone: null } }),
    makeRecord({
      text: '删除的猫',
      correction: { status: 'deleted', supersedes: null, correctedBy: null, tombstone: { at: T1, by: 'user', reason: '用户要求' } },
    }),
    makeRecord({ text: '被替代的猫', correction: { status: 'superseded', supersedes: 'mem_old', correctedBy: 'mem_new', tombstone: null } }),
    makeRecord({ text: '脱敏的猫', privacy: { level: 'normal', pii: true, redacted: true, retainUntil: null } }),
    makeRecord({ text: '受限的猫', privacy: { level: 'restricted', pii: false, redacted: false, retainUntil: null } }),
    makeRecord({ text: '别人的猫', subjectId: 'u2' }),
    makeRecord({ text: '没出处的猫', provenance: { source: 'user_message', refs: [], adapter: 'fake' } }),
    makeRecord({ text: '没有状态的猫', correction: undefined }),
  ];
  const adapter = createLexicalAdapter({ source: fakeSource(records), now: () => FIXED_NOW });

  const result = adapter.retrieve({ subjectId: 'u1', query: { text: '猫' } });

  assert.deepEqual(texts(result), ['活跃的猫', '敏感的猫']);
  assert.equal(result.omitted.count, 8);
  assert.equal(reasonCount(result, 'quarantined'), 1);
  assert.equal(reasonCount(result, 'privacy'), 4);
  assert.equal(reasonCount(result, 'low-confidence'), 3);
  assert.equal(result.privacy.tombstoned, 1);
  assert.equal(result.privacy.redactedCount, 1);

  for (const record of result.records) {
    assert.equal(record.correction.status, 'active');
    assert.notEqual(record.privacy.redacted, true);
    assert.notEqual(record.privacy.level, 'restricted');
    assert.ok(Array.isArray(record.provenance.refs) && record.provenance.refs.length >= 1);
  }
});

test('confidence policy is explicit: minConfidence and includeUnverified=false are honored', (t) => {
  const records = [
    makeRecord({ text: '低猫', confidence: 0.3 }),
    makeRecord({ text: '中猫', confidence: 0.5 }),
    makeRecord({ text: '高猫', confidence: 0.7 }),
    makeRecord({ text: '最高猫', confidence: 0.9 }),
  ];
  const adapter = createLexicalAdapter({ source: fakeSource(records), now: () => FIXED_NOW });

  const lenient = adapter.retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(texts(lenient), ['低猫', '中猫', '高猫', '最高猫']);

  const verifiedOnly = adapter.retrieve({ subjectId: 'u1', query: { text: '猫' }, policy: { includeUnverified: false } });
  assert.deepEqual(texts(verifiedOnly), ['高猫', '最高猫']);
  assert.equal(reasonCount(verifiedOnly, 'low-confidence'), 2);

  const highFloor = adapter.retrieve({ subjectId: 'u1', query: { text: '猫' }, policy: { minConfidence: 0.8 } });
  assert.deepEqual(texts(highFloor), ['最高猫']);
  assert.equal(reasonCount(highFloor, 'low-confidence'), 3);

  const both = adapter.retrieve({
    subjectId: 'u1',
    query: { text: '猫' },
    policy: { minConfidence: 0.9, includeUnverified: true },
  });
  assert.deepEqual(texts(both), ['最高猫']);
});

// ── 预算 ─────────────────────────────────────────────────────

test('budget caps records and characters and reports what was omitted', (t) => {
  const { memory } = tempMemory(t);
  for (const text of ['aa', 'bb', 'cc', 'dd', 'ee']) memory.remember('u1', { fact: text });
  const adapter = lexicalFor(memory);

  const byRecords = adapter.retrieve({ subjectId: 'u1', budget: { maxRecords: 2 } });
  assert.deepEqual(texts(byRecords), ['ee', 'dd']);
  assert.equal(byRecords.budget.recordsUsed, 2);
  assert.equal(byRecords.budget.charsUsed, 4);
  assert.equal(byRecords.budget.truncated, true);
  assert.deepEqual(byRecords.omitted.reasons, [{ reason: 'budget', count: 3 }]);
  assert.equal(byRecords.omitted.count, 3);

  const byChars = adapter.retrieve({ subjectId: 'u1', maxChars: 5 });
  assert.deepEqual(texts(byChars), ['ee', 'dd']);
  assert.equal(byChars.budget.charsUsed, 4);
  assert.equal(byChars.budget.truncated, true);

  const byAlias = adapter.retrieve({ subjectId: 'u1', limit: 1 });
  assert.deepEqual(texts(byAlias), ['ee']);
  assert.equal(byAlias.omitted.count, 4);
});

test('an oversized record is skipped without stopping the tail window', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { fact: 'short1' });
  memory.remember('u1', { fact: 'x'.repeat(30) });
  memory.remember('u1', { fact: 'short2' });

  const result = lexicalFor(memory).retrieve({ subjectId: 'u1', budget: { maxChars: 12 } });
  assert.deepEqual(texts(result), ['short2', 'short1']);
  assert.equal(result.budget.charsUsed, 12);
  assert.deepEqual(result.omitted.reasons, [{ reason: 'budget', count: 1 }]);
});

// ── 空查询 / 降级 ────────────────────────────────────────────

test('empty and too-short queries degrade to the usable tail-window order', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { fact: '喜欢猫' });
  memory.remember('u1', { fact: '常熬夜' });
  const adapter = lexicalFor(memory);
  const tailOrder = ['常熬夜', '喜欢猫'];

  for (const text of ['', '   ']) {
    const result = adapter.retrieve({ subjectId: 'u1', query: { text } });
    assert.deepEqual(texts(result), tailOrder);
    assert.deepEqual(result.degraded, { reason: 'index-missing', fallback: 'tail-window' });
    assert.ok(result.notes.includes('query-empty:tail-window'));
    assert.equal(result.lexical.order, 'tail-window');
    assert.equal(result.lexical.queryTokens, 0);
  }

  const missing = adapter.retrieve({ subjectId: 'u1' });
  assert.deepEqual(texts(missing), tailOrder);
  assert.ok(missing.notes.includes('query-empty:tail-window'));

  const punctuation = adapter.retrieve({ subjectId: 'u1', query: { text: '！！！' } });
  assert.deepEqual(texts(punctuation), tailOrder);
  assert.ok(punctuation.notes.includes('query-too-short:tail-window'));
  assert.equal(punctuation.degraded.reason, 'index-missing');

  const noMatch = adapter.retrieve({ subjectId: 'u1', query: { text: '量子力学' } });
  assert.deepEqual(texts(noMatch), tailOrder);
  assert.equal(noMatch.degraded, null);
  assert.ok(noMatch.notes.includes('no-lexical-match'));
  assert.equal(noMatch.lexical.order, 'tail-window');
  assert.equal(noMatch.lexical.matchedRecords, 0);
});

test('source degradation is normalized and index-missing is ignored by the lexical adapter', (t) => {
  const records = [makeRecord({ text: '猫' })];

  const indexMissing = createLexicalAdapter({
    source: fakeSource(records, { degraded: { reason: 'index-missing', fallback: 'tail-window' } }),
    now: () => FIXED_NOW,
  }).retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(texts(indexMissing), ['猫']);
  assert.equal(indexMissing.degraded, null);

  const adapterError = createLexicalAdapter({
    source: fakeSource(records, { degraded: { reason: 'adapter-error', fallback: 'tail-window' } }),
    now: () => FIXED_NOW,
  }).retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(adapterError.records, []);
  assert.deepEqual(adapterError.degraded, { reason: 'adapter-error', fallback: 'tail-window' });
  assert.ok(adapterError.notes.includes('source-degraded:adapter-error'));

  const schemaMismatch = createLexicalAdapter({
    source: fakeSource(records, { degraded: { reason: 'schema-mismatch', fallback: 'tail-window' } }),
    now: () => FIXED_NOW,
  }).retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(schemaMismatch.degraded, { reason: 'schema-mismatch', fallback: 'tail-window' });

  const denied = createLexicalAdapter({
    source: fakeSource(records, { privacy: { denied: true, deniedReason: 'missing-subject' } }),
    now: () => FIXED_NOW,
  }).retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(denied.records, []);
  assert.equal(denied.privacy.denied, true);
  assert.equal(denied.privacy.deniedReason, 'missing-subject');
  assert.ok(denied.notes.includes('source-denied'));
});

// ── 非法请求安全 ─────────────────────────────────────────────

test('malformed requests stay safe and never throw', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { fact: '有记忆的人' });
  const adapter = lexicalFor(memory);

  for (const bad of [null, undefined, 42, 'u1', {}, { subject: {} }, { subjectId: '   ' }]) {
    assert.doesNotThrow(() => adapter.retrieve(bad));
    const result = adapter.retrieve(bad);
    assert.deepEqual(result.records, []);
    assert.equal(result.privacy.denied, true);
    assert.equal(result.privacy.deniedReason, 'missing-subject');
    assert.ok(result.notes.includes('missing-subject'));
  }

  const mismatched = adapter.retrieve({ subjectId: 'u1', schemaVersion: 2 });
  assert.deepEqual(mismatched.degraded, { reason: 'schema-mismatch', fallback: 'tail-window' });
  assert.deepEqual(mismatched.records, []);
  assert.ok(mismatched.notes.includes('unsupported-schema-version'));

  const refused = adapter.retrieve({ subjectId: 'u1', policy: { includeQuarantined: true } });
  assert.deepEqual(refused.records, []);
  assert.equal(refused.privacy.denied, true);
  assert.equal(refused.privacy.deniedReason, 'policy:includeQuarantined');
  assert.ok(refused.notes.includes('policy-refused:includeQuarantined'));

  // 非法预算回落到默认值，不抛错。
  for (const budget of [{ maxRecords: -1, maxChars: 'abc' }, { maxRecords: 0, maxChars: 0 }, { maxRecords: Infinity }]) {
    const result = adapter.retrieve({ subjectId: 'u1', budget });
    assert.deepEqual(texts(result), ['有记忆的人']);
  }

  // 非法时间窗被忽略，并留下机器标记。
  const invalidTime = adapter.retrieve({ subjectId: 'u1', time: { sinceIso: 'not-a-date' } });
  assert.deepEqual(texts(invalidTime), ['有记忆的人']);
  assert.ok(invalidTime.notes.includes('invalid-time-filter'));

  // 非法 minConfidence 被忽略，并留下机器标记。
  const invalidFloor = adapter.retrieve({ subjectId: 'u1', policy: { minConfidence: 'abc' } });
  assert.deepEqual(texts(invalidFloor), ['有记忆的人']);
  assert.ok(invalidFloor.notes.includes('invalid-min-confidence'));

  // 非字符串 query.text 视为空查询。
  const numericQuery = adapter.retrieve({ subjectId: 'u1', query: { text: 123 } });
  assert.deepEqual(texts(numericQuery), ['有记忆的人']);
  assert.ok(numericQuery.notes.includes('query-empty:tail-window'));

  // 兼容 subject 直接是字符串、scope 在顶层。
  const aliased = adapter.retrieve({ subject: 'u1', scope: 'private' });
  assert.deepEqual(texts(aliased), ['有记忆的人']);
});

test('missing, throwing, async and malformed sources degrade instead of throwing', (t) => {
  const missing = new LexicalAdapter({ now: () => FIXED_NOW });
  const missingResult = missing.retrieve({ subjectId: 'u1' });
  assert.deepEqual(missingResult.degraded, { reason: 'adapter-error', fallback: 'tail-window' });
  assert.ok(missingResult.notes.includes('missing-source'));
  assert.deepEqual(missingResult.records, []);

  const throwing = createLexicalAdapter({
    source: { retrieve() { throw new TypeError('账本读坏了'); } },
    now: () => FIXED_NOW,
  }).retrieve({ subjectId: 'u1' });
  assert.deepEqual(throwing.degraded, { reason: 'adapter-error', fallback: 'tail-window' });
  assert.ok(throwing.notes.includes('source-error:TypeError'));
  assert.deepEqual(throwing.records, []);

  const asyncSource = createLexicalAdapter({
    source: { retrieve: async () => ({ records: [makeRecord({ text: '猫' })] }) },
    now: () => FIXED_NOW,
  }).retrieve({ subjectId: 'u1', query: { text: '猫' } });
  assert.deepEqual(asyncSource.degraded, { reason: 'adapter-error', fallback: 'tail-window' });
  assert.ok(asyncSource.notes.includes('async-source-unsupported'));

  for (const result of [null, 42, 'nope', { records: 'not-an-array' }]) {
    const out = createLexicalAdapter({
      source: { retrieve: () => result },
      now: () => FIXED_NOW,
    }).retrieve({ subjectId: 'u1' });
    assert.deepEqual(out.degraded, { reason: 'adapter-error', fallback: 'tail-window' });
    assert.deepEqual(out.records, []);
    assert.ok(out.notes.some((note) => note.startsWith('invalid-source')));
  }
});

// ── 类别 / 时间过滤 ─────────────────────────────────────────

test('kind filters narrow the result set without changing the query ranking', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { trait: '性格猫', fact: '事实猫', topic: '话题猫', pending: '待办猫' });
  seedTurns(dir, [{ t: 3000, where: 'private:u1', who: 'u1', userId: 'u1', text: '对话猫' }]);
  const adapter = lexicalFor(memory);

  const onlyFact = adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫', kinds: ['fact'] } });
  assert.deepEqual(texts(onlyFact), ['事实猫']);
  assert.equal(reasonCount(onlyFact, 'out-of-scope'), 4);

  const excluded = adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫' }, policy: { excludeKinds: ['fact'] } });
  assert.deepEqual(texts(excluded), ['性格猫', '话题猫', '待办猫', '对话猫']);
  assert.equal(reasonCount(excluded, 'out-of-scope'), 1);

  const onlyTurn = adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫', kinds: ['turn'] } });
  assert.deepEqual(texts(onlyTurn), ['对话猫']);

  const unknown = adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫', kinds: ['bogus'] } });
  assert.deepEqual(unknown.records, []);
  assert.deepEqual(unknown.notes, ['kinds-empty']);
});

test('time windows filter by observedAt and treat missing timestamps as out of scope', (t) => {
  const records = [
    makeRecord({ text: '一月猫', observedAt: T1 }),
    makeRecord({ text: '二月猫', observedAt: T2 }),
    makeRecord({ text: '三月猫', observedAt: T3 }),
    makeRecord({ text: '无时间猫', observedAt: null }),
  ];
  const adapter = createLexicalAdapter({ source: fakeSource(records), now: () => FIXED_NOW });

  const result = adapter.retrieve({
    subjectId: 'u1',
    query: { text: '猫' },
    time: { nowIso: T2, sinceIso: '2026-01-15T00:00:00.000Z', untilIso: '2026-02-15T00:00:00.000Z' },
  });

  assert.deepEqual(texts(result), ['二月猫']);
  assert.equal(reasonCount(result, 'out-of-scope'), 3);
});

// ── 不可变性 ─────────────────────────────────────────────────

test('retrieval never mutates the memory files or the source records', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { fact: '还在' });
  seedTurns(dir, [{ t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: '你好' }]);
  const peoplePath = path.join(dir, 'people.json');
  const turnsPath = path.join(dir, 'turns.jsonl');
  const before = {
    people: fs.readFileSync(peoplePath, 'utf8'),
    turns: fs.readFileSync(turnsPath, 'utf8'),
  };

  const adapter = lexicalFor(memory);
  adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫' } });
  adapter.retrieve({ subjectId: 'u1', scope: 'private' });
  adapter.retrieve({ subjectId: 'ghost', scope: 'private' });
  adapter.retrieve({ subjectId: 'u1', scope: 'private', budget: { maxRecords: 1, maxChars: 10 } });

  assert.equal(fs.readFileSync(peoplePath, 'utf8'), before.people);
  assert.equal(fs.readFileSync(turnsPath, 'utf8'), before.turns);
  assert.equal('ghost' in JSON.parse(before.people), false);

  // 来源记录被冻结时仍可检索；返回的是副本，改返回值不影响来源。
  const sourceRecords = [
    makeRecord({ text: '我的猫' }),
    turnRecord({ text: '私聊的猫', where: 'private:u1', userId: 'u1' }),
  ];
  deepFreeze(sourceRecords);
  const frozenSource = fakeSource(sourceRecords);
  const frozenAdapter = createLexicalAdapter({ source: frozenSource, now: () => FIXED_NOW });
  const result = frozenAdapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '猫' } });
  assert.equal(result.records.length, 2);

  const returned = result.records.find((record) => record.text === '我的猫');
  const sourceRecord = sourceRecords.find((record) => record.text === '我的猫');
  assert.notStrictEqual(returned, sourceRecord);
  assert.notStrictEqual(returned.provenance, sourceRecord.provenance);
  returned.text = '被调用方改过了';
  returned.provenance.refs[0].line = 'changed';
  assert.equal(sourceRecord.text, '我的猫');
  assert.equal(sourceRecord.provenance.refs[0].line, 'remember:fact');
});

// ── 结果形状 / 组合能力 ─────────────────────────────────────

test('results keep the contract shape and the lexical capability metadata', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { trait: '常熬夜' });
  seedTurns(dir, [{ t: 3000, where: 'private:u1', who: 'u1', userId: 'u1', text: '在吗', reply: '在' }]);

  const result = lexicalFor(memory).retrieve({
    schemaVersion: 1,
    requestId: 'req_lexical',
    subject: { personId: 'u1', scope: 'private', conversationKey: 'private:u1' },
    query: { text: '在吗' },
    budget: { maxRecords: 10, maxChars: 500 },
  });

  assert.equal(result.schemaVersion, RETRIEVAL_SCHEMA_VERSION);
  assert.equal(result.requestId, 'req_lexical');
  assert.equal(result.generatedAt, new Date(FIXED_NOW).toISOString());
  assert.deepEqual(result.adapter, {
    id: LEXICAL_ADAPTER.id,
    version: LEXICAL_ADAPTER.version,
    mode: LEXICAL_ADAPTER.mode,
    capabilities: { lexical: true, semantic: false, localIndex: false },
  });
  assert.deepEqual(result.subject, { personId: 'u1', scope: 'private' });
  assert.deepEqual(result.privacy, { redactedCount: 0, tombstoned: 0, denied: false, deniedReason: null });
  assert.equal(result.degraded, null);
  assert.deepEqual(result.lexical, { queryTokens: 1, matchedRecords: 1, order: 'relevance' });
  assert.ok(result.omitted.count === 0);

  const turn = result.records.find((record) => record.kind === 'turn');
  assert.equal(turn.layer, 'shared_experience');
  assert.equal(turn.provenance.source, 'host_verified');
  assert.deepEqual(turn.provenance.refs[0], {
    kind: 'turn',
    where: 'private:u1',
    t: new Date(3000).toISOString(),
    userId: 'u1',
  });
  assert.equal(turn.correction.status, 'active');
  assert.equal(turn.privacy.level, 'normal');
  assert.equal(typeof turn.score.total, 'number');
  assert.equal(turn.score.recency, 0);

  const trait = result.records.find((record) => record.kind === 'trait');
  assert.equal(trait.provenance.source, 'migration');
  assert.equal(trait.confidence, 0.3);
  assert.equal(trait.provenance.adapter, 'tail-window');
});

test('the adapter composes over Memory, a tail adapter and a read-only snapshot', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { fact: '喜欢猫' });
  memory.remember('u1', { fact: '常熬夜' });
  seedTurns(dir, [{ t: 3000, where: 'private:u1', who: 'u1', userId: 'u1', text: '私聊猫' }]);
  const request = { subjectId: 'u1', scope: 'private', query: { text: '猫' }, budget: { maxRecords: 10, maxChars: 500 } };

  const direct = createLexicalAdapter({ memory, now: () => FIXED_NOW });
  const tail = createTailWindowAdapter({ memory, now: () => FIXED_NOW });
  const wrapped = createLexicalAdapter({ source: tail, now: () => FIXED_NOW });

  assert.deepEqual(direct.retrieve(request), wrapped.retrieve(request));
  assert.equal(direct.retrieve(request).records.length, 3);

  const snapshot = {
    people: JSON.parse(fs.readFileSync(path.join(dir, 'people.json'), 'utf8')),
    turns: fs.readFileSync(path.join(dir, 'turns.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
  };
  const fromSnapshot = createLexicalAdapter({ source: snapshot, now: () => FIXED_NOW });
  assert.deepEqual(fromSnapshot.retrieve(request).records, direct.retrieve(request).records);

  assert.ok(createLexicalAdapter({ memory }) instanceof LexicalAdapter);
  assert.deepEqual(direct.capabilities, { lexical: true, semantic: false, localIndex: false });
  assert.equal(Object.isFrozen(LEXICAL_CAPABILITIES), true);
  assert.equal(Object.isFrozen(LEXICAL_ADAPTER), true);
  assert.equal(LEXICAL_ADAPTER.id, 'lexical');
  assert.equal(LEXICAL_ADAPTER.mode, 'lexical');
});

test('the source is asked for candidates without pre-filtering kinds, confidence or budget', (t) => {
  let captured = null;
  const source = {
    retrieve(request) {
      captured = request;
      return {
        records: [makeRecord({ text: '事实猫' })],
        omitted: { count: 2, reasons: [{ reason: 'privacy', count: 2 }] },
        privacy: { denied: false },
        degraded: null,
      };
    },
  };
  const adapter = createLexicalAdapter({ source, now: () => FIXED_NOW });
  const result = adapter.retrieve({
    subject: { personId: 'u1', scope: 'private', conversationKey: 'private:u1' },
    query: { text: '猫', kinds: ['fact'] },
    policy: { minConfidence: 0.5, excludeKinds: ['topic'] },
    budget: { maxRecords: 1, maxChars: 5 },
  });

  assert.equal(captured.subject.personId, 'u1');
  assert.equal(captured.subject.scope, 'private');
  assert.equal(captured.subject.conversationKey, 'private:u1');
  assert.equal(captured.subjectId, 'u1');
  assert.equal(captured.scope, 'private');
  assert.equal(captured.where, 'private:u1');
  assert.deepEqual(captured.query, { text: '', kinds: null });
  assert.equal(captured.policy.includeQuarantined, false);
  assert.equal(captured.policy.allowUnattributed, false);
  assert.equal(captured.policy.minConfidence, 0);
  assert.equal(captured.policy.includeUnverified, true);
  assert.ok(captured.budget.maxRecords > 1);
  assert.ok(captured.budget.maxChars > 5);

  // 来源报告的 privacy 计数被并入；本适配器自己的类别过滤也计数。
  assert.deepEqual(texts(result), ['事实猫']);
  assert.equal(reasonCount(result, 'privacy'), 2);
});
