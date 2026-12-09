import test from 'node:test';
import assert from 'node:assert/strict';
import { CHECK_PATTERNS, scanText } from './check-patterns.mjs';

const win = (...parts) => parts.join('\\');

test('windows path pattern matches known roots with one or two separators', () => {
  const cases = [
    win('C:', 'Users', 'example'),
    win('D:', 'ai', 'project'),
    win('D:', 'ai-companion-kit'),
    win('E:', 'qq-bridge'),
    win('C:', 'platform-tools'),
    win('C:', 'Comfy'),
    ['E:', 'qq-bridge'].join('\\\\'),
  ];
  for (const value of cases) {
    assert.deepEqual(scanText(value).map((hit) => hit.id), ['windows-path'], value);
  }
});

test('windows path pattern does not flag Chinese 疑 or lookalike roots', () => {
  const cases = [
    '这里只是怀疑，没有路径',
    '正常中文，无疑似路径',
    win('C:', 'Users2'),
    win('D:', 'air'),
    win('C:', 'ComfyUI'),
    win('C:', 'platform-tools2'),
  ];
  for (const value of cases) {
    assert.deepEqual(scanText(value), [], value);
  }
});

test('synthetic QQ/API patterns are detected without returning the matched value', () => {
  const fakeQq = ['12345', '67890'].join('');
  const fakeKey = 'sk-' + 'a'.repeat(20);

  const qqHits = scanText(fakeQq);
  assert.deepEqual(qqHits.map((hit) => hit.id), ['qq-number']);
  assert.deepEqual(Object.keys(qqHits[0]).sort(), ['id', 'label']);
  assert.equal(JSON.stringify(qqHits).includes(fakeQq), false);

  const keyHits = scanText(fakeKey);
  assert.deepEqual(keyHits.map((hit) => hit.id), ['api-key']);
  assert.equal(JSON.stringify(keyHits).includes(fakeKey), false);
});

test('decimal measurements are not mistaken for QQ numbers', () => {
  assert.deepEqual(scanText('22.2666015625 seconds'), []);
});

test('patterns are frozen and expose only id/label/regex', () => {
  assert.equal(Object.isFrozen(CHECK_PATTERNS), true);
  for (const pattern of CHECK_PATTERNS) {
    assert.deepEqual(Object.keys(pattern).sort(), ['id', 'label', 'regex']);
    assert.equal(pattern.regex instanceof RegExp, true);
  }
});
