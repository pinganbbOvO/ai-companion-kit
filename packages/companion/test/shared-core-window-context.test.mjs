import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Memory } from '../src/memory.js';
import { migrateMemory } from '../src/memory/migrate.js';

const FIXED_NOW = Date.UTC(2030, 0, 1);

function seedLegacyData(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify({
    user: {
      name: '主人',
      traits: [],
      facts: [],
      topics: [],
      pending: [],
      interactions: 0,
      firstSeenAt: FIXED_NOW,
      lastSeenAt: FIXED_NOW,
    },
  }));
  fs.writeFileSync(path.join(dir, 'turns.jsonl'), '');
  const migrated = migrateMemory({
    sourceDir: dir,
    outputDir: path.join(dir, 'memory'),
    backup: false,
    now: () => FIXED_NOW,
  });
  assert.equal(migrated.ok, true);
}

test('separate channel instances share core facts while recent histories stay window-scoped', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-core-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  seedLegacyData(root);

  const localWindow = new Memory({ dir: root, layoutVersion: 2, now: () => FIXED_NOW });
  const qqWindow = new Memory({ dir: root, layoutVersion: 2, now: () => FIXED_NOW });
  const webWindow = new Memory({ dir: root, layoutVersion: 2, now: () => FIXED_NOW });
  assert.equal(localWindow.status().ok, true);
  assert.equal(qqWindow.status().ok, true);
  assert.equal(webWindow.status().ok, true);

  localWindow.remember('user', {
    trait: '共同确认的核心事实',
    source: 'user_message',
    scope: 'private',
    refs: [{ kind: 'action', line: 'local:remember:trait' }],
  });
  localWindow.logTurn({
    where: 'local:user',
    who: '主人',
    userId: 'user',
    text: '本地窗口的近期消息',
    reply: '本地窗口的回复',
  });
  qqWindow.logTurn({
    where: 'private:user',
    who: '主人',
    userId: 'user',
    text: 'QQ 窗口的近期消息',
    reply: 'QQ 窗口的回复',
  });
  webWindow.logTurn({
    where: 'flandre-web:user',
    who: '主人',
    userId: 'user',
    text: 'Web 窗口的近期消息',
    reply: 'Web 窗口的回复',
  });

  // Each channel has its own Memory instance, but they point at the shared core store.
  assert.deepEqual(qqWindow.person('user').traits, ['共同确认的核心事实']);
  assert.deepEqual(webWindow.person('user').traits, ['共同确认的核心事实']);
  assert.deepEqual(localWindow.recentHistory('local:user'), [
    { isSelf: false, text: '本地窗口的近期消息' },
    { isSelf: true, text: '本地窗口的回复' },
  ]);
  assert.deepEqual(qqWindow.recentHistory('private:user'), [
    { isSelf: false, text: 'QQ 窗口的近期消息' },
    { isSelf: true, text: 'QQ 窗口的回复' },
  ]);
  assert.deepEqual(webWindow.recentHistory('flandre-web:user'), [
    { isSelf: false, text: 'Web 窗口的近期消息' },
    { isSelf: true, text: 'Web 窗口的回复' },
  ]);

  for (const memory of [localWindow, qqWindow, webWindow]) {
    const records = memory.listRecords({ subjectId: 'user' });
    assert.ok(records.some((record) =>
      record.text === '共同确认的核心事实'
      && record.provenance.source === 'user_message'
      && record.scope === 'private'));
  }
  assert.deepEqual(
    qqWindow.recentTurns(10, { userId: 'user', wherePrefix: 'private:' }).map((turn) => turn.where),
    ['private:user'],
  );
});

test('default legacy memory remains readable for an isolated window', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-core-window-v1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const memory = new Memory({ dir, now: () => FIXED_NOW });
  memory.logTurn({
    where: 'private:user',
    who: '主人',
    userId: 'user',
    text: 'legacy QQ history',
    reply: 'legacy reply',
  });

  assert.deepEqual(memory.recentHistory('private:user'), [
    { isSelf: false, text: 'legacy QQ history' },
    { isSelf: true, text: 'legacy reply' },
  ]);
  assert.deepEqual(memory.recentHistory('flandre-web:user'), []);
});
