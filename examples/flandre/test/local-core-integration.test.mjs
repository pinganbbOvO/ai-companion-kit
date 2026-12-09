import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLocalCore, loadConfig } from '../cli.js';
import { loadConfig as loadQQConfig } from '../qq.js';
import { loadWebConfig } from '../server.js';
import { loadSharedModelConfig } from '../runtime-config.js';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-local-core-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('local CLI is QQ-independent and uses the shared model configuration source', (t) => {
  const root = tempRoot(t);
  fs.writeFileSync(path.join(root, 'config.example.json'), JSON.stringify({
    model: 'window-override-should-not-win', baseUrl: 'http://window.invalid/v1', dataDir: 'data', rolePath: 'flandre.md',
  }));
  fs.writeFileSync(path.join(root, 'core.config.example.json'), JSON.stringify({
    model: 'shared-model', baseUrl: 'http://shared.invalid/v1', apiKey: '',
  }));
  const env = { LLM_MODEL: 'test-model', LLM_BASE_URL: 'http://127.0.0.1:5010/v1', LLM_API_KEY: 'synthetic-key' };
  const config = loadConfig({ root, env });
  const shared = loadSharedModelConfig({ root, env });
  assert.deepEqual({ model: config.model, baseUrl: config.baseUrl, apiKey: config.apiKey }, {
    model: shared.model, baseUrl: shared.baseUrl, apiKey: shared.apiKey,
  });
  assert.equal(config.model, 'test-model');
  assert.equal(config.dataDir, path.join(root, 'data'));
  assert.equal(Object.hasOwn(config, 'onebot'), false, 'local core does not require a QQ connector');
});

test('local, QQ, and Web resolve the same model identity from one core config file', (t) => {
  const root = tempRoot(t);
  const core = { model: 'shared-model', baseUrl: 'http://shared.invalid/v1', apiKey: 'shared-key' };
  fs.writeFileSync(path.join(root, 'core.config.example.json'), JSON.stringify(core));
  fs.writeFileSync(path.join(root, 'config.example.json'), JSON.stringify({ ...core, dataDir: 'data', rolePath: 'flandre.md' }));
  fs.writeFileSync(path.join(root, 'qq.config.example.json'), JSON.stringify({ ...core, dataDir: 'data', rolePath: 'flandre.md', ownerIds: [] }));
  const webConfig = path.join(root, 'config.local.json');
  fs.writeFileSync(webConfig, JSON.stringify({ ...core }));
  const env = {};
  const local = loadConfig({ root, env });
  const qq = loadQQConfig({ root, env });
  const web = loadWebConfig({ file: webConfig, rootDir: root, env }).config;

  for (const candidate of [qq, web]) {
    assert.equal(candidate.model, local.model);
    assert.equal(candidate.baseUrl, local.baseUrl);
    assert.equal(Boolean(candidate.apiKey), Boolean(local.apiKey));
  }
});

test('an explicitly empty shared model example does not inherit retired provider defaults', (t) => {
  const root = tempRoot(t);
  fs.writeFileSync(path.join(root, 'core.config.example.json'), JSON.stringify({ model: '', baseUrl: '', apiKey: '' }));
  const config = loadSharedModelConfig({
    root,
    env: { DEEPSEEK_API_KEY: 'retired-test-key' },
    fallback: { model: 'deepseek-v4.1-flash-1017', baseUrl: 'https://retired.invalid/v1', apiKey: 'legacy-test-key' },
  });
  assert.deepEqual(config, { apiKey: '', baseUrl: '', model: '' });
});

test('local core stores its own window history and wakes from light sleep on a new message', async (t) => {
  const root = tempRoot(t);
  const calls = [];
  const replies = [];
  const memory = {
    recentHistory: (key) => { calls.push({ type: 'load-history', key }); return []; },
  };
  const brain = {
    reply: async (input) => {
      calls.push({ type: 'reply', ...input });
      return { text: `reply:${input.text}` };
    },
  };
  const core = createLocalCore({
    config: { userId: 'synthetic', userName: '测试者', dataDir: root },
    brain,
    memory,
    humanizer: { split: (text) => [text] },
    onReply: (text) => replies.push(text),
  });
  t.after(() => core.close());

  assert.equal(calls[0].key, 'local:synthetic');
  assert.equal(core.send('第一条', { eventId: 'local-1', receivedAt: '2026-11-27T10:00:00.000Z' }), true);
  await core.wait();
  assert.equal(replies[0], 'reply:第一条');
  assert.equal((await core.sleep()).status, 'light-sleep');
  assert.equal(core.status, 'light-sleep');
  core.send('唤醒', { eventId: 'local-2', receivedAt: '2026-11-27T10:01:00.000Z' });
  await core.wait();
  assert.equal(core.status, 'active');
  assert.equal(replies[1], 'reply:唤醒');
  assert.ok(calls.filter((entry) => entry.type === 'reply').every((entry) => entry.key === 'local:synthetic'));
});

test('wake proposal can wait or stay silent without invoking the reply model', async (t) => {
  const root = tempRoot(t);
  const replies = [];
  let modelCalls = 0;
  let proposal = { decision: 'wait', suggestedAt: new Date(Date.now() + 60_000).toISOString() };
  const core = createLocalCore({
    config: { userId: 'wake-user', dataDir: root },
    brain: { reply: async () => { modelCalls += 1; return { text: 'model reply' }; } },
    memory: { recentHistory: () => [] },
    humanizer: { split: (text) => [text] },
    decideWake: async () => proposal,
    onReply: (text) => replies.push(text),
  });
  t.after(() => core.close());

  await core.sleep();
  core.send('稍后再聊', { eventId: 'wake-wait', receivedAt: new Date().toISOString() });
  await core.wait();
  assert.equal(modelCalls, 0);
  assert.deepEqual(replies, []);

  await core.sleep();
  proposal = { decision: 'silence' };
  core.send('我还没空', { eventId: 'wake-silence', receivedAt: new Date().toISOString() });
  await core.wait();
  assert.equal(modelCalls, 0);
});

test('wake speak proposal passes the decision gate before calling the reply model', async (t) => {
  const root = tempRoot(t);
  let modelCalls = 0;
  const core = createLocalCore({
    config: { userId: 'wake-speak', dataDir: root },
    brain: { reply: async ({ text }) => { modelCalls += 1; return { text: `said:${text}` }; } },
    memory: { recentHistory: () => [] },
    humanizer: { split: (text) => [text] },
    decideWake: async () => ({ decision: 'speak', topic: '回应主人', generatedAt: new Date().toISOString() }),
  });
  t.after(() => core.close());

  await core.sleep();
  core.send('我回来了', { eventId: 'wake-speak', receivedAt: new Date().toISOString() });
  await core.wait();
  assert.equal(modelCalls, 1);
});
