import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Memory } from '../src/memory.js';
import { parseActions, MAX_MEMORY_ACTION_TEXT_LENGTH } from '../src/actions.js';

function tempMemory(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, memory: new Memory({ dir, ...opts }) };
}

test('remember appends, dedupes and keeps the configured caps', (t) => {
  const { dir, memory } = tempMemory(t, { maxTopics: 3 });

  memory.remember('u1', { trait: 'A' });
  memory.remember('u1', { trait: 'B' });
  memory.remember('u1', { trait: 'A' }); // 重复项挪到最新，不新增
  assert.deepEqual(memory.person('u1').traits, ['B', 'A']);

  for (let i = 0; i < 5; i += 1) memory.remember('u1', { topic: `话题${i}` });
  assert.deepEqual(memory.person('u1').topics, ['话题2', '话题3', '话题4']);

  for (let i = 0; i < 15; i += 1) memory.remember('u1', { pending: `待办${i}` });
  assert.equal(memory.person('u1').pending.length, 12);
  assert.equal(memory.person('u1').pending[0], '待办3');
  assert.equal(memory.person('u1').pending.at(-1), '待办14');

  for (let i = 0; i < 65; i += 1) memory.remember('u1', { fact: `事实${i}` });
  assert.equal(memory.person('u1').facts.length, 60);
  assert.equal(memory.person('u1').facts[0], '事实5');

  const reread = new Memory({ dir, maxTopics: 3 });
  assert.deepEqual(reread.person('u1').traits, ['B', 'A']);
  assert.deepEqual(reread.person('u1').topics, ['话题2', '话题3', '话题4']);
  assert.equal(reread.person('u1').facts.length, 60);
});

test('remember never writes blank entries', (t) => {
  const { memory } = tempMemory(t);

  memory.remember('u-blank', { trait: '   ', fact: '', topic: null, pending: '\n\t' });
  const p = memory.person('u-blank');
  assert.deepEqual(p.traits, []);
  assert.deepEqual(p.facts, []);
  assert.deepEqual(p.topics, []);
  assert.deepEqual(p.pending, []);
});

test('forget removes one exact entry, persists it and is idempotent', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u2', { trait: '  嘴上 嫌我笨  ', fact: '住在杭州' });
  assert.deepEqual(memory.person('u2').traits, ['嘴上 嫌我笨']);

  assert.equal(memory.forget('u2', { kind: 'trait', text: '嘴上 嫌我笨' }), 1);
  assert.equal(memory.forget('u2', { kind: 'trait', text: '嘴上 嫌我笨' }), 0);

  assert.deepEqual(memory.person('u2').traits, []);
  assert.doesNotMatch(memory.renderPerson('u2'), /嘴上 嫌我笨/);
  assert.match(memory.renderPerson('u2'), /住在杭州/);

  const reread = new Memory({ dir });
  assert.deepEqual(reread.person('u2').traits, []);
  assert.doesNotMatch(reread.renderPerson('u2'), /嘴上 嫌我笨/);
});

test('forget does not create a person or a file for an unknown id', (t) => {
  const { dir, memory } = tempMemory(t);
  const file = path.join(dir, 'people.json');

  assert.equal(memory.forget('ghost', { kind: 'trait', text: 'x' }), 0);
  assert.equal(memory.forgetMatching('ghost', { kind: 'fact', match: 'x' }), 0);
  assert.equal(memory.replace('ghost', { kind: 'trait', from: 'x', to: 'y' }), 0);
  assert.equal(fs.existsSync(file), false);
});

test('forgetMatching removes every entry containing the needle only in that category', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u3', { fact: '他住在杭州', topic: '聊到猫' });
  memory.remember('u3', { fact: '他养了只猫' });
  memory.remember('u3', { fact: '他喜欢猫罐头' });

  assert.equal(memory.forgetMatching('u3', { kind: 'fact', match: '猫' }), 2);
  assert.deepEqual(memory.person('u3').facts, ['他住在杭州']);
  assert.deepEqual(memory.person('u3').topics, ['聊到猫']); // 其他类别不受影响
  assert.equal(memory.forgetMatching('u3', { kind: 'fact', match: '猫' }), 0);

  const reread = new Memory({ dir });
  assert.deepEqual(reread.person('u3').facts, ['他住在杭州']);
  assert.doesNotMatch(reread.renderPerson('u3'), /他养了只猫|他喜欢猫罐头/);
  assert.match(reread.renderPerson('u3'), /杭州/);
  assert.match(reread.renderPerson('u3'), /聊到猫/); // 话题类别没有被误删
});

test('replace swaps an entry in place, dedupes and never inserts on a miss', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u4', { trait: '喜欢猫', fact: '在杭州' });

  assert.equal(memory.replace('u4', { kind: 'trait', from: '喜欢猫', to: '喜欢狗' }), 1);
  assert.deepEqual(memory.person('u4').traits, ['喜欢狗']);
  assert.equal(memory.replace('u4', { kind: 'trait', from: '喜欢猫', to: '喜欢狗' }), 0);

  // 源条目不存在时不凭空插入。
  assert.equal(memory.replace('u4', { kind: 'trait', from: '不存在', to: '新条目' }), 0);
  assert.deepEqual(memory.person('u4').traits, ['喜欢狗']);

  // 替换保留原位置。
  memory.remember('u4b', { trait: 'A' });
  memory.remember('u4b', { trait: 'B' });
  memory.remember('u4b', { trait: 'C' });
  assert.equal(memory.replace('u4b', { kind: 'trait', from: 'B', to: 'D' }), 1);
  assert.deepEqual(memory.person('u4b').traits, ['A', 'D', 'C']);

  // 替换目标与已有条目重复时合并成一条。
  memory.remember('u4', { fact: '喜欢狗' });
  assert.equal(memory.replace('u4', { kind: 'fact', from: '在杭州', to: '喜欢狗' }), 1);
  assert.deepEqual(memory.person('u4').facts, ['喜欢狗']);

  const reread = new Memory({ dir });
  assert.doesNotMatch(reread.renderPerson('u4'), /喜欢猫/);
  assert.match(reread.renderPerson('u4'), /喜欢狗/);
  assert.deepEqual(reread.person('u4b').traits, ['A', 'D', 'C']);
});

test('correction APIs reject empty values and unknown categories without touching memory', (t) => {
  const { dir, memory } = tempMemory(t);
  memory.remember('u5', { trait: '保留' });

  assert.throws(() => memory.forget('u5', { kind: 'mood', text: 'x' }), /未知的记忆类别/);
  assert.throws(() => memory.forget('u5', { kind: 'trait', text: '   ' }), /非空/);
  assert.throws(() => memory.forget('u5', { kind: 'trait' }), /非空/);
  assert.throws(() => memory.forgetMatching('u5', { kind: 'fact', match: '' }), /非空/);
  assert.throws(() => memory.forgetMatching('u5', { kind: 'fact' }), /非空/);
  assert.throws(() => memory.replace('u5', { kind: 'trait', from: '保留', to: '   ' }), /非空/);
  assert.throws(() => memory.replace('u5', { kind: 'trait', from: '   ', to: '新' }), /非空/);
  assert.throws(() => memory.replace('u5', { kind: 'mood', from: 'a', to: 'b' }), /未知的记忆类别/);

  memory.remember('u5', { trait: '', fact: '  ' });
  const reread = new Memory({ dir });
  assert.deepEqual(reread.person('u5').traits, ['保留']);
  assert.deepEqual(reread.person('u5').facts, []);
});

test('parseActions extracts remember/forget/replace and keeps them out of visible text', () => {
  const raw = [
    '好，我记下了。',
    '[[remember:trait:喜欢深夜聊天]]',
    '[[forget:fact:旧地址]]',
    '[[replace:pending:还没问完=>已经问完了]]',
  ].join('\n');

  const parsed = parseActions(raw);
  assert.equal(parsed.text, '好，我记下了。');
  assert.equal(parsed.silent, false);
  assert.deepEqual(parsed.actions, [
    { type: 'remember', kind: 'trait', text: '喜欢深夜聊天' },
    { type: 'forget', kind: 'fact', text: '旧地址' },
    { type: 'replace', kind: 'pending', from: '还没问完', to: '已经问完了' },
  ]);
});

test('memory action text is whitespace-normalized and length-checked', () => {
  const spaced = parseActions('[[forget:fact:  旧   地址 ]]');
  assert.deepEqual(spaced.actions, [{ type: 'forget', kind: 'fact', text: '旧 地址' }]);
  assert.equal(spaced.text, '');

  const atLimit = 'x'.repeat(MAX_MEMORY_ACTION_TEXT_LENGTH);
  const boundary = parseActions(`[[forget:trait:${atLimit}]]`);
  assert.equal(boundary.actions.length, 1);
  assert.equal(boundary.actions[0].text.length, MAX_MEMORY_ACTION_TEXT_LENGTH);
  assert.equal(boundary.text, '');
});

test('invalid or ambiguous memory control lines stay in the visible text', () => {
  const tooLong = 'x'.repeat(MAX_MEMORY_ACTION_TEXT_LENGTH + 1);
  const lines = [
    '[[forget:mood:心情]]',
    '[[forget:trait:   ]]',
    `[[forget:trait:${tooLong}]]`,
    '[[replace:trait:只有旧值]]',
    '[[replace:trait:=>新值]]',
    '[[replace:trait:旧值=>   ]]',
    `[[replace:trait:${tooLong}=>新值]]`,
    '[[forget:trait:旧值]] 这句话不是动作',
    '你好 [[forget:trait:夹在句子里]]',
    '普通一句话',
  ];

  const parsed = parseActions(lines.join('\n'));
  assert.deepEqual(parsed.actions, []);
  assert.equal(parsed.text, lines.join('\n'));
});

test('remember parsing stays backward compatible while Memory truncates long entries', (t) => {
  const { dir, memory } = tempMemory(t);
  const long = 'x'.repeat(MAX_MEMORY_ACTION_TEXT_LENGTH + 20);
  const parsed = parseActions(`[[remember:trait:${long}]]`);
  assert.equal(parsed.text, '');
  assert.deepEqual(parsed.actions, [{ type: 'remember', kind: 'trait', text: long }]);

  memory.remember('u6', { trait: parsed.actions[0].text });
  const reread = new Memory({ dir });
  assert.equal(reread.person('u6').traits[0].length, MAX_MEMORY_ACTION_TEXT_LENGTH);
});

test('silent and schedule parsing keep their existing behavior', () => {
  const silent = parseActions('本来想说话\n[[silent]]');
  assert.equal(silent.text, '');
  assert.equal(silent.silent, true);
  assert.deepEqual(silent.actions, [{ type: 'silent' }]);

  const scheduled = parseActions('[[schedule:60000:check-in:回头看看]]\n好');
  assert.deepEqual(scheduled.actions, [
    { type: 'schedule', intent: 'check-in', delayMs: 60000, text: '回头看看' },
  ]);
  assert.equal(scheduled.text, '好');

  const mixed = parseActions('[[schedule:1000:提醒]]\n[[forget:trait:旧事]]\n嗯');
  assert.deepEqual(mixed.actions.map((action) => action.type), ['schedule', 'forget']);
  assert.equal(mixed.text, '嗯');
});
