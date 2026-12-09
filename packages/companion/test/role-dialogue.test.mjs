import test from 'node:test';
import assert from 'node:assert/strict';
import { Role } from '../src/role.js';

test('role prompt permits natural boundaries and silence without turning chat into service intake', () => {
  const role = new Role({ cardPath: '' });
  const prompt = role.build();

  assert.match(prompt, /不必回应每一个话题/);
  assert.match(prompt, /不感兴趣、被冒犯、需要暂停或没有合适回应/);
  assert.match(prompt, /保持沉默/);
  assert.match(prompt, /不要为了填满每轮而盘问或切成客服/);
});
