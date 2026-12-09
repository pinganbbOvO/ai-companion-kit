import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Memory } from '../src/memory.js';
import {
  TailWindowAdapter,
  createTailWindowAdapter,
  RETRIEVAL_SCHEMA_VERSION,
  TAIL_WINDOW_ADAPTER,
} from '../src/memory/tail-window-adapter.js';

/** 固定时钟：只为让 generatedAt 稳定，不参与记录排序（排序只看 observedAt）。 */
const FIXED_NOW = 1767225600000;
/** 比任何账本 lastSeenAt 都新的夹具时间（2030-03-17T17:46:40Z），用来固定 turn 的相对新旧。 */
const LATE_TURN_T = 1900000000000;

function tempMemory(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-memory-adapter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, memory: new Memory({ dir, ...opts }) };
}

function adapterFor(memory) {
  return createTailWindowAdapter({ memory, now: () => FIXED_NOW });
}

function seedTurns(dir, rows) {
  fs.writeFileSync(path.join(dir, 'turns.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

function texts(result) {
  return result.records.map((record) => record.text);
}

test('tail-window ordering is newest-first and explicitly reversible to oldest-first', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { trait: 'trait-old' });
  memory.remember('u1', { trait: 'trait-new' });
  memory.remember('u1', { fact: 'fact-only' });
  memory.remember('u1', { topic: 'topic-only' });
  memory.remember('u1', { pending: 'pending-only' });
  const adapter = adapterFor(memory);

  const newest = adapter.retrieve({ subjectId: 'u1' });
  assert.equal(newest.tail.order, 'newest-first');
  assert.deepEqual(texts(newest), ['trait-new', 'trait-old', 'fact-only', 'topic-only', 'pending-only']);

  const oldest = adapter.retrieve({ subjectId: 'u1', order: 'oldest-first' });
  assert.equal(oldest.tail.order, 'oldest-first');
  assert.deepEqual(texts(oldest), ['pending-only', 'topic-only', 'fact-only', 'trait-old', 'trait-new']);
});

test('turns are ordered by observedAt with the newest first', (t) => {
  const { dir, memory } = tempMemory(t);
  seedTurns(dir, [
    { t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: '最早', reply: '嗯' },
    { t: 2000, where: 'private:u1', who: 'u1', userId: 'u1', text: '中间', reply: '嗯嗯' },
    { t: 3000, where: 'private:u1', who: 'u1', userId: 'u1', text: '最近', reply: '在' },
  ]);

  const result = adapterFor(memory).retrieve({ subjectId: 'u1', scope: 'private' });
  assert.deepEqual(texts(result), ['最近', '中间', '最早']);
  assert.deepEqual(result.records.map((record) => record.observedAt), [
    new Date(3000).toISOString(),
    new Date(2000).toISOString(),
    new Date(1000).toISOString(),
  ]);
  assert.equal(result.records[0].kind, 'turn');
  assert.equal(result.records[0].reply, '在');

  const oldestFirst = adapterFor(memory).retrieve({ subjectId: 'u1', scope: 'private', order: 'oldest-first' });
  assert.deepEqual(texts(oldestFirst), ['最早', '中间', '最近']);
});

test('a subject never sees another subject ledger', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { trait: 'u1-自己的事' });
  memory.remember('u2', { trait: 'u2-自己的事' });
  const adapter = adapterFor(memory);

  assert.deepEqual(texts(adapter.retrieve({ subjectId: 'u1' })), ['u1-自己的事']);
  assert.deepEqual(texts(adapter.retrieve({ subjectId: 'u2' })), ['u2-自己的事']);
  const onlyU1 = adapter.retrieve({ subjectId: 'u1' });
  assert.doesNotMatch(JSON.stringify(onlyU1.records), /u2-自己的事/);
});

test('turn retrieval is bounded by userId and by scope/where', (t) => {
  const { dir, memory } = tempMemory(t);
  seedTurns(dir, [
    { t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: '私聊旧' },
    { t: 2000, where: 'group:1', who: 'u1', userId: 'u1', text: '群里说的' },
    { t: 3000, where: 'private:u1', who: 'u1', userId: 'u1', text: '私聊新' },
    { t: 4000, where: 'private:u2', who: 'u2', userId: 'u2', text: '别人的私聊' },
    { t: 5000, where: 'flandre-web', who: 'u1', userId: 'u1', text: '网页入口' },
  ]);
  const adapter = adapterFor(memory);

  const privateScope = adapter.retrieve({ subjectId: 'u1', scope: 'private' });
  assert.deepEqual(texts(privateScope), ['私聊新', '私聊旧']);
  assert.equal(privateScope.omitted.reasons.find((item) => item.reason === 'privacy')?.count, 1);
  assert.doesNotMatch(JSON.stringify(privateScope.records), /群里说的|网页入口/);

  const groupScope = adapter.retrieve({ subjectId: 'u1', scope: 'group' });
  assert.deepEqual(texts(groupScope), ['群里说的']);
  assert.doesNotMatch(JSON.stringify(groupScope.records), /私聊/);

  const webScope = adapter.retrieve({ subjectId: 'u1', scope: 'web' });
  assert.deepEqual(texts(webScope), ['网页入口']);

  // where 精确到某个会话键时，其它会话（含别人的私聊）一律 out-of-scope。
  const exact = adapter.retrieve({ subjectId: 'u1', where: 'private:u1' });
  assert.deepEqual(texts(exact), ['私聊新', '私聊旧']);
  assert.equal(exact.omitted.reasons.find((item) => item.reason === 'out-of-scope')?.count, 3);

  // 不给 scope 也不给 where 时不读 turns：不把某段历史拼进别的场合。
  const unscoped = adapter.retrieve({ subjectId: 'u1' });
  assert.deepEqual(texts(unscoped), []);
  assert.ok(unscoped.notes.includes('turns-not-read:no-scope'));
});

test('unattributed legacy turns stay hidden unless allowUnattributed', (t) => {
  const { dir, memory } = tempMemory(t);
  seedTurns(dir, [
    { t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: '有主的' },
    { t: 2000, where: 'private:u1', who: 'u1', text: '老格式没有 userId' },
  ]);
  const adapter = adapterFor(memory);

  const hidden = adapter.retrieve({ subjectId: 'u1', scope: 'private' });
  assert.deepEqual(texts(hidden), ['有主的']);
  assert.equal(hidden.omitted.reasons.find((item) => item.reason === 'privacy')?.count, 1);

  const shown = adapter.retrieve({ subjectId: 'u1', scope: 'private', policy: { allowUnattributed: true } });
  assert.deepEqual(texts(shown), ['老格式没有 userId', '有主的']);
  const legacy = shown.records[0];
  assert.equal(legacy.subjectId, null);
  assert.equal(legacy.confidence, 0.3);
  assert.equal(legacy.provenance.source, 'migration');
});

test('budget caps records and characters and reports what was omitted', (t) => {
  const { memory } = tempMemory(t);
  for (const text of ['aa', 'bb', 'cc', 'dd', 'ee']) memory.remember('u1', { trait: text });
  const adapter = adapterFor(memory);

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

  const limited = adapter.retrieve({ subjectId: 'u1', limit: 1 });
  assert.deepEqual(texts(limited), ['ee']);
  assert.equal(limited.omitted.count, 4);
});

test('an oversized record is skipped without stopping the tail window', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { trait: 'short1' });
  memory.remember('u1', { trait: 'x'.repeat(30) });
  memory.remember('u1', { trait: 'short2' });

  const result = adapterFor(memory).retrieve({ subjectId: 'u1', budget: { maxChars: 12 } });
  assert.deepEqual(texts(result), ['short2', 'short1']);
  assert.equal(result.budget.charsUsed, 12);
  assert.deepEqual(result.omitted.reasons, [{ reason: 'budget', count: 1 }]);
});

test('kind filters narrow the window and report what was excluded', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { trait: '性格', fact: '事实', topic: '话题', pending: '待办' });
  seedTurns(dir, [{ t: LATE_TURN_T, where: 'private:u1', who: 'u1', userId: 'u1', text: '一轮对话' }]);
  const adapter = adapterFor(memory);

  const onlyTrait = adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { kinds: ['trait'] } });
  assert.deepEqual(texts(onlyTrait), ['性格']);
  assert.deepEqual(onlyTrait.tail.kinds, ['trait']);
  assert.equal(onlyTrait.omitted.reasons.find((item) => item.reason === 'out-of-scope')?.count, 3);

  const combined = adapter.retrieve({ subjectId: 'u1', scope: 'private', kinds: ['topic', 'turn'] });
  assert.deepEqual(texts(combined), ['一轮对话', '话题']);

  const excluded = adapter.retrieve({ subjectId: 'u1', scope: 'private', policy: { excludeKinds: ['fact'] } });
  assert.equal(texts(excluded).includes('事实'), false);
  assert.equal(texts(excluded).includes('性格'), true);
  assert.equal(excluded.omitted.reasons.find((item) => item.reason === 'out-of-scope')?.count, 1);

  // 过滤条件里没有一个本实现认识的类别 → 空结果，而不是"返回全部"。
  const nothing = adapter.retrieve({ subjectId: 'u1', scope: 'private', kinds: ['interaction'] });
  assert.deepEqual(nothing.records, []);
  assert.deepEqual(nothing.notes, ['kinds-empty']);
});

test('empty and missing inputs stay safe and return an empty window', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { trait: '有记忆的人' });
  const adapter = adapterFor(memory);

  const unknown = adapter.retrieve({ subjectId: 'u-unknown' });
  assert.deepEqual(unknown.records, []);
  assert.equal(unknown.omitted.count, 0);
  assert.equal(unknown.degraded, null);
  assert.equal(unknown.privacy.denied, false);
  // 查询未知主体不得顺手创建人物（people.json 里没有这个 key）。
  const people = JSON.parse(fs.readFileSync(path.join(dir, 'people.json'), 'utf8'));
  assert.equal('u-unknown' in people, false);

  const emptyMemory = tempMemory(t).memory;
  assert.deepEqual(adapterFor(emptyMemory).retrieve({ subjectId: 'u1', scope: 'private' }).records, []);

  const none = adapter.retrieve();
  assert.deepEqual(none.records, []);
  assert.equal(none.privacy.denied, true);
  assert.equal(none.privacy.deniedReason, 'missing-subject');
  assert.deepEqual(none.notes, ['missing-subject']);
  assert.equal(none.subject.personId, null);
  assert.equal(none.requestId, null);

  for (const bad of [null, undefined, 42, 'u1', {}, { subject: {} }, { subjectId: '   ' }]) {
    assert.doesNotThrow(() => adapter.retrieve(bad));
    assert.deepEqual(adapter.retrieve(bad).records, []);
  }
});

test('a query degrades instead of pretending to search', (t) => {
  const { memory } = tempMemory(t);
  memory.remember('u1', { trait: '喜欢猫' });
  memory.remember('u1', { trait: '常熬夜' });
  const adapter = adapterFor(memory);

  const plain = adapter.retrieve({ subjectId: 'u1' });
  const queried = adapter.retrieve({ subjectId: 'u1', query: { text: '猫' } });

  assert.equal(plain.degraded, null);
  assert.deepEqual(queried.degraded, { reason: 'index-missing', fallback: 'tail-window' });
  assert.ok(queried.notes.includes('query-not-searched'));
  // query 不参与筛选：带不带检索词，记录与顺序完全一致（不假装做过相关性检索）。
  assert.deepEqual(queried.records, plain.records);
  assert.equal(queried.adapter.capabilities.lexical, false);
  assert.equal(queried.adapter.capabilities.semantic, false);
  assert.equal(queried.adapter.capabilities.localIndex, false);
});

test('adapter faults degrade instead of throwing', (t) => {
  const noMemory = new TailWindowAdapter({ now: () => FIXED_NOW });
  const missing = noMemory.retrieve({ subjectId: 'u1' });
  assert.deepEqual(missing.degraded, { reason: 'adapter-error', fallback: 'tail-window' });
  assert.ok(missing.notes.includes('missing-memory'));
  assert.deepEqual(missing.records, []);

  const broken = new TailWindowAdapter({
    memory: {
      dump() { throw new TypeError('账本读坏了'); },
      recentTurns() { return []; },
    },
    now: () => FIXED_NOW,
  });
  const failed = broken.retrieve({ subjectId: 'u1' });
  assert.equal(failed.degraded.reason, 'adapter-error');
  assert.ok(failed.notes.includes('adapter-error:TypeError'));
  assert.deepEqual(failed.records, []);

  const { memory } = tempMemory(t);
  memory.remember('u1', { trait: '还在' });
  const adapter = adapterFor(memory);

  const mismatched = adapter.retrieve({ schemaVersion: 2, subjectId: 'u1' });
  assert.deepEqual(mismatched.degraded, { reason: 'schema-mismatch', fallback: 'tail-window' });
  assert.deepEqual(mismatched.records, []);

  // 隔离开关恒为 false：要求"包含被隔离记忆"时明确拒绝，而不是照做。
  const refused = adapter.retrieve({ subjectId: 'u1', policy: { includeQuarantined: true } });
  assert.equal(refused.privacy.denied, true);
  assert.equal(refused.privacy.deniedReason, 'policy:includeQuarantined');
  assert.deepEqual(refused.records, []);
});

test('retrieval never mutates the memory files', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { trait: 'A' });
  seedTurns(dir, [{ t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: 'hi' }]);
  const peoplePath = path.join(dir, 'people.json');
  const turnsPath = path.join(dir, 'turns.jsonl');
  const before = {
    people: fs.readFileSync(peoplePath, 'utf8'),
    turns: fs.readFileSync(turnsPath, 'utf8'),
  };

  const adapter = adapterFor(memory);
  adapter.retrieve({ subjectId: 'u1', scope: 'private' });
  adapter.retrieve({ subjectId: 'ghost', scope: 'private' });
  adapter.retrieve({ subjectId: 'u1', scope: 'private', query: { text: '语义检索' }, order: 'oldest-first' });

  assert.equal(fs.readFileSync(peoplePath, 'utf8'), before.people);
  assert.equal(fs.readFileSync(turnsPath, 'utf8'), before.turns);
  assert.equal('ghost' in JSON.parse(before.people), false);
});

test('the same snapshot and clock produce an identical result', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { trait: 'A', topic: 'T' });
  seedTurns(dir, [
    { t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: '同一句' },
    { t: 1000, where: 'private:u1', who: 'u1', userId: 'u1', text: '同一句' },
  ]);
  const adapter = adapterFor(memory);
  const request = {
    requestId: 'req_fixed',
    subjectId: 'u1',
    scope: 'private',
    budget: { maxRecords: 10, maxChars: 500 },
  };

  const first = adapter.retrieve(request);
  const second = adapter.retrieve(request);

  assert.deepEqual(first, second);
  assert.equal(first.generatedAt, new Date(FIXED_NOW).toISOString());
  assert.equal(first.requestId, 'req_fixed');
  // 两条内容完全相同的 turn 也要拿到不同 id（确定性后缀，不靠随机数）。
  const turnIds = first.records.filter((record) => record.kind === 'turn').map((record) => record.id);
  assert.equal(turnIds.length, 2);
  assert.equal(new Set(turnIds).size, 2);
  assert.match(turnIds[0], /^mem_tw_turn_[0-9a-f]{8}/);
});

test('records keep contract-shaped layers, provenance and scopes', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u1', { trait: '常熬夜', fact: '养了只猫', topic: '聊到猫', pending: '还没问完' });
  seedTurns(dir, [{ t: LATE_TURN_T, where: 'private:u1', who: 'u1', userId: 'u1', text: '在吗', reply: '在' }]);

  const result = adapterFor(memory).retrieve({ subjectId: 'u1', scope: 'private', requestId: 'req_shape' });

  assert.equal(result.schemaVersion, RETRIEVAL_SCHEMA_VERSION);
  assert.equal(result.adapter.id, TAIL_WINDOW_ADAPTER.id);
  assert.equal(result.adapter.mode, 'tail-window');
  assert.equal(result.requestId, 'req_shape');
  assert.deepEqual(result.subject, { personId: 'u1', scope: 'private' });
  assert.equal(result.records.length, 5);

  for (const record of result.records) {
    assert.equal(record.subjectId, 'u1');
    assert.ok(Array.isArray(record.provenance.refs) && record.provenance.refs.length >= 1);
    assert.equal(record.provenance.adapter, 'tail-window');
    assert.equal(record.correction.status, 'active');
    assert.equal(record.privacy.level, 'normal');
    assert.equal(typeof record.score.total, 'number');
    assert.match(record.id, /^mem_tw_/);
  }

  const layerByKind = Object.fromEntries(result.records.map((record) => [record.kind, record.layer]));
  assert.deepEqual(layerByKind, {
    trait: 'user_fact',
    fact: 'user_fact',
    pending: 'user_fact',
    topic: 'shared_experience',
    turn: 'shared_experience',
  });

  const turn = result.records.find((record) => record.kind === 'turn');
  assert.deepEqual(turn.provenance.refs[0], {
    kind: 'turn',
    where: 'private:u1',
    t: new Date(LATE_TURN_T).toISOString(),
    userId: 'u1',
  });
  assert.equal(turn.provenance.source, 'host_verified');
  assert.equal(turn.confidence, 0.95);
  assert.equal(turn.observedAt, new Date(LATE_TURN_T).toISOString());

  const trait = result.records.find((record) => record.kind === 'trait');
  assert.deepEqual(trait.provenance.refs, [{ kind: 'action', line: 'remember:trait' }]);
  assert.equal(trait.provenance.source, 'migration');
  assert.equal(trait.confidence, 0.3);
  assert.equal(trait.stability, 'stable');

  // 3 + 4 + 3 + 4 + (2 + 1) = 17 个 UTF-16 字符（turn 的 reply 也计入预算）。
  assert.deepEqual(result.budget, { charsUsed: 17, recordsUsed: 5, truncated: false });
  assert.deepEqual(result.omitted, { count: 0, reasons: [] });
  assert.equal(result.degraded, null);
  assert.deepEqual(result.privacy, { redactedCount: 0, tombstoned: 0, denied: false, deniedReason: null });
});
