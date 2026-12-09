import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { setImmediate as nextTick } from 'node:timers/promises';
import { beforeEach, test } from 'node:test';
import { createLocalCore, loadConfig as loadCliConfig, main as startCli } from '../cli.js';
import { PRESENCE_QQ_TICK_MS, loadConfig as loadQQConfig, main as startQQ } from '../qq.js';
import { DEFAULT_WEB_PORT, createFlandreServer, loadWebConfig, main as startWeb } from '../server.js';
import { Memory } from '../../../packages/companion/src/memory.js';
import { PresenceInteractionPolicy } from '../../../packages/companion/src/presence-interaction.js';

const owner = 'synthetic-qq-owner';
const outsider = 'synthetic-qq-outsider';
const qqKey = `private:${owner}`;
const cliUser = 'synthetic-local-user';
const webUser = 'web-user';
const subject = 'synthetic-shared-subject';
const originalAt = '2026-11-27T10:00:00.001Z';
const sleepJob = { jobId: 'held-fixture', kind: 'fixture', status: 'running' };
const model = { apiKey: 'fixture-token', baseUrl: 'https://model.invalid/v1', model: 'fixture-model' };
const modelFields = ({ apiKey, baseUrl, model }) => ({ apiKey, baseUrl, model });
const humanizer = { split: (text) => [text] };

beforeEach((context) => {
  for (const method of ['log', 'warn', 'error']) context.mock.method(console, method, () => {});
});

function tempRoot(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-i06-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeConfig(root, name, value) {
  fs.writeFileSync(path.join(root, name), JSON.stringify(value));
}

function fixtureConfigs(root) {
  const dataDir = path.join(root, 'shared-store');
  const rolePath = path.join(root, 'fixture-role.md');
  fs.writeFileSync(rolePath, '# 芙兰\n\n合成角色卡。');
  const legacy = { apiKey: 'retired-fixture-token', baseUrl: 'https://retired.invalid/v1', model: 'retired-fixture-model' };
  writeConfig(root, 'core.config.example.json', { ...model, dataDir, rolePath, memoryLayoutVersion: 1 });
  writeConfig(root, 'config.local.json', {
    ...legacy, userId: cliUser, userName: '测试者', dataDir: 'legacy-local', rolePath: 'legacy-role.md',
    presenceStatePath: path.join(root, 'fixture-presence.json'), humanize: { enabled: false },
  });
  writeConfig(root, 'qq.config.local.json', {
    ...legacy, ownerIds: [owner], dataDir: 'legacy-qq', rolePath: 'legacy-role.md',
    onebot: { wsUrl: 'ws://fixture.invalid' }, wake: { privateWindowMs: 1 }, humanize: { enabled: false },
  });
  return { dataDir, rolePath };
}

function loadConfigs(root, env = {}) {
  return [loadCliConfig({ root, env }), loadQQConfig({ root, env }), loadWebConfig({ rootDir: root, env }).config];
}

function mockPost(server, payload, port = DEFAULT_WEB_PORT, { failReply = false, disconnect = false } = {}) {
  const request = Object.assign(Readable.from([JSON.stringify(payload)]), {
    method: 'POST', url: '/api/chat', headers: { host: `localhost:${port}` },
  });
  const response = Object.assign(new EventEmitter(), {
    writes: 0,
    writeHead(status) {
      if (failReply && status === 200) throw new Error('fixture response write failure');
      this.status = status;
    },
    end(body) {
      this.writes += 1;
      this.body = JSON.parse(body);
      if (disconnect) {
        this.destroyed = true;
        this.emit('close');
        return;
      }
      this.writableFinished = true;
      this.emit('finish');
    },
  });
  const listener = server.listeners('request')[0];
  return Promise.resolve(listener(request, response)).then(() => response);
}

async function qqHost(context, { config, brain, decideWake, useFileJournal = false }) {
  const sends = [];
  const records = [];
  let receive;
  class StubOneBot {
    constructor(options) { receive = options.onMessage; }
    async setTyping() {}
    async send(key, text) {
      sends.push({ key, text });
      return { ok: true, messageId: `fixture-receipt-${sends.length}` };
    }
  }
  const host = await startQQ({ config, brain, decideWake, OneBot: StubOneBot,
    ...(useFileJournal ? {} : { journal: { record: (event) => records.push(event) } }) });
  context.after(() => host.close());
  const loop = host.loopFor(qqKey);
  return { loop, sends, records, submit(text, { eventId, receivedAt }, userId = owner) {
    receive({ key: `private:${userId}`, isGroup: false, userId, name: '测试者', text, eventId, receivedAt });
  } };
}

function webHost(context, { root, brain, decideWake, record }) {
  const records = [];
  const server = createFlandreServer({ config: model, brain, humanizer, port: DEFAULT_WEB_PORT, rootDir: root,
    lifecycleFile: path.join(root, 'web-fixture-lifecycle.json'), decideWake,
    record: record ?? ((event) => records.push(event)) });
  const loop = server.chatLoop;
  context.after(() => loop.close());
  return { loop, records, server,
    submit: (text, meta, responseOptions) => mockPost(server, { text, ...meta }, DEFAULT_WEB_PORT, responseOptions) };
}

function localHost(context, { root, brain, decideWake, record, onReply }) {
  const sends = [];
  const records = [];
  const core = createLocalCore({ config: { userId: cliUser, dataDir: root }, brain, decideWake, humanizer,
    memory: { recentHistory: () => [] }, onReply: onReply ?? ((text) => sends.push(text)),
    record: record ?? ((event) => records.push(event)) });
  context.after(() => core.close());
  return { loop: core.loop, sends, records, submit: (text, meta) => core.send(text, meta) };
}

async function waitForActiveQQ(loop, eventId) {
  const deadline = Date.now() + 2000;
  while (!loop.inbox.has(eventId) && Date.now() < deadline) await nextTick();
  assert.equal(loop.inbox.has(eventId), true, `QQ message ${eventId} did not reach the host loop`);
  await loop.whenIdle();
}

function meta(eventId, receivedAt = new Date().toISOString()) {
  return { eventId, receivedAt };
}

function deferredIds(loop) {
  return loop.lifecycleSnapshot().deferredInputs.map(({ eventId }) => eventId);
}

function deferredMessage(channel, text = 'deferred original') {
  return { channel, eventId: 'sleep-event', receivedAt: originalAt, text };
}

for (const bound of [false, true]) test(`shared model and window history with ${bound ? 'explicitly bound' : 'separate'} memory identities`, { timeout: 8000 }, async (context) => {
  const root = tempRoot(context);
  const { dataDir, rolePath } = fixtureConfigs(root);
  if (bound) {
    writeConfig(root, 'core.config.local.json', {
      memoryIdentityBindings: {
        cli: { [cliUser]: subject }, qq: { [owner]: subject, [outsider]: subject }, web: { [webUser]: subject },
      },
    });
  }
  const [cliConfig, qqConfig, webConfig] = loadConfigs(root);
  const keys = [`local:${cliUser}`, qqKey, 'flandre-web'];
  const channelUsers = [cliUser, owner, webUser];
  const memory = new Memory({ dir: dataDir, layoutVersion: 1 });
  memory.remember(subject, { fact: 'SharedMemoryFixture' });
  for (const [index, userId] of channelUsers.entries()) {
    memory.remember(userId, { fact: `PrivateMemoryFixture${index}` });
  }
  for (const [index, key] of keys.entries()) {
    memory.logTurn({ where: key, userId: bound ? subject : channelUsers[index], who: '测试者',
      text: `HistoryFixture${index}`, reply: '历史回复' });
  }
  const requests = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${model.baseUrl}/chat/completions`);
    assert.equal(options.headers.authorization, `Bearer ${model.apiKey}`);
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: '合成模型回复。' } }] });
  });
  for (const config of [cliConfig, qqConfig, webConfig]) {
    assert.deepEqual(modelFields(config), model);
    assert.equal(config.dataDir, dataDir);
    assert.equal(config.rolePath, rolePath);
  }

  let cliOutput = '';
  const input = new PassThrough();
  const output = new Writable({ write(chunk, encoding, done) { cliOutput += chunk.toString(); done(); } });
  const cli = startCli({ config: cliConfig, input, output });
  input.end('请比较合成样本 CLI。\n');
  await cli;
  assert.match(cliOutput, /合成模型回复/);

  const qq = await qqHost(context, { config: qqConfig });
  qq.submit('outside owner allowlist', meta('outside-owner'), outsider);
  qq.submit('请比较合成样本 QQ。', meta('qq-active'));
  await waitForActiveQQ(qq.loop, 'qq-active');
  assert.deepEqual(qq.sends, [{ key: qqKey, text: '合成模型回复。' }]);
  assert.ok(qq.records.some((entry) => entry.type === 'ignored-out-of-scope' && entry.key === `private:${outsider}`));

  const server = startWeb({ settings: { config: webConfig, configError: '' }, listen: false });
  context.after(() => server.chatLoop.close());
  const web = await mockPost(server, { text: '请比较合成样本 Web。', eventId: 'web-active',
    history: [{ isSelf: false, text: 'HistoryFixture2' }] },
    Number(process.env.FLANDRE_PORT || webConfig.port) || DEFAULT_WEB_PORT);
  assert.equal(web.status, 200);
  assert.equal(web.body.text, '合成模型回复。');
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request.model === model.model));
  const prompts = requests.map((request) => request.messages.map(({ content }) => content).join('\n'));
  assert.deepEqual(prompts.map((prompt) => prompt.includes('SharedMemoryFixture')), [bound, bound, bound],
    'the shared subject fact must be visible only with explicit host bindings');
  for (const [index, prompt] of prompts.entries()) {
    for (const [historyIndex, key] of keys.entries()) {
      assert.equal(prompt.includes(`HistoryFixture${historyIndex}`), index === historyIndex, `history ${key} in ${keys[index]}`);
      assert.equal(prompt.includes(`PrivateMemoryFixture${historyIndex}`), !bound && index === historyIndex,
        `private memory ${key} in ${keys[index]}`);
    }
  }
  const persisted = new Memory({ dir: dataDir, layoutVersion: 1 });
  const labels = ['样本 CLI', '样本 QQ', '样本 Web'];
  for (const [index, key] of keys.entries()) {
    const history = persisted.recentHistory(key);
    for (const [labelIndex, label] of labels.entries()) {
      assert.equal(history.some(({ text }) => text.includes(label)), labelIndex === index, `stored ${label} in ${key}`);
    }
  }
});

test('explicit empty shared model settings suppress retired per-window and environment values', (context) => {
  const root = tempRoot(context);
  fixtureConfigs(root);
  const empty = { apiKey: '', baseUrl: '', model: '' };
  const retiredEnv = { DEEPSEEK_API_KEY: 'retired-env-fixture' };
  writeConfig(root, 'core.config.local.json', empty);
  for (const config of loadConfigs(root, retiredEnv)) assert.deepEqual(modelFields(config), empty);
  writeConfig(root, 'core.config.local.json', model);
  for (const config of loadConfigs(root, { ...retiredEnv, LLM_API_KEY: '', LLM_BASE_URL: '', LLM_MODEL: '' })) {
    assert.deepEqual(modelFields(config), empty);
  }
});

for (const channel of ['web', 'qq']) {
  for (const decision of ['speak', 'wait', 'silence', 'invalid']) {
    test(`${channel} sleep/wake: ${decision} uses original context and separates decision from delivery`, { timeout: 5000 }, async (context) => {
      const root = tempRoot(context);
      fixtureConfigs(root);
      const choices = [];
      const replies = [];
      const brain = { async reply(input) { replies.push(input); return { text: '合成唤醒回复。' }; } };
      const decideWake = (input) => {
        choices.push(input);
        return decision === 'speak' ? { decision, topic: '测试新话题' } : { decision };
      };
      const host = channel === 'web' ? webHost(context, { root, brain, decideWake })
        : await qqHost(context, { config: loadQQConfig({ root, env: {} }), brain, decideWake });
      const { loop, records } = host;
      assert.equal((await loop.sleep([sleepJob])).status, 'deep-sleep');
      const queued = await host.submit('deferred original', meta('sleep-event', originalAt));
      if (queued) {
        assert.equal(queued.status, 202);
        assert.equal(queued.body.status, 'queued');
      }
      await host.submit('duplicate replacement', meta('sleep-event'));
      await loop.whenIdle();
      assert.deepEqual(deferredIds(loop), ['sleep-event']);
      assert.equal(choices.length, 0);
      assert.equal(replies.length, 0);
      if (host.sends) assert.deepEqual(host.sends, []);

      assert.equal((await loop.sleep([])).status, 'light-sleep');
      assert.equal(loop.releaseDeferredInputs(), 0);
      const wakeMeta = meta('wake-event');
      const wake = await host.submit('wake with a new topic', wakeMeta);
      await loop.whenIdle();
      assert.equal(loop.lifecycleSnapshot().status, 'active');
      assert.equal(choices.length, 1);
      assert.equal(choices[0].eventId, wakeMeta.eventId);
      assert.equal(choices[0].receivedAt, wakeMeta.receivedAt);
      assert.equal(choices[0].channel, channel);
      assert.deepEqual(choices[0].deferredMessages, [deferredMessage(channel)]);
      const proposal = records.find((entry) => entry.type === 'proactive-decision' && entry.eventId === 'wake-event');
      const delivery = records.find((entry) => entry.type === 'delivery'
        && (entry.eventId === 'wake-event' || entry.eventIds?.includes('wake-event')));
      assert.equal(proposal?.accepted, decision !== 'invalid');
      if (decision !== 'invalid') assert.equal(proposal.decision, decision);
      assert.equal(delivery?.status, decision === 'speak' ? 'sent' : 'skipped');
      assert.ok(records.indexOf(proposal) < records.indexOf(delivery));
      if (decision === 'speak') {
        assert.equal(replies.length, 1);
        assert.match(replies[0].text, /^(?:测试者：)?wake with a new topic$/);
        assert.deepEqual(replies[0].deferredMessages, [deferredMessage(channel)]);
        assert.ok(replies[0].situation.includes(JSON.stringify(deferredMessage(channel))));
        if (wake) assert.equal(wake.body.text, '合成唤醒回复。');
        else assert.equal(delivery.parts[0].messageId, 'fixture-receipt-1');
      } else {
        assert.deepEqual(replies, []);
        if (wake) { assert.equal(wake.status, 200); assert.equal(wake.body.text, ''); }
        else assert.deepEqual(host.sends, []);
      }
      if (queued) assert.equal(queued.writes, 1);
      if (host.sends) assert.equal(host.sends.length, Number(decision === 'speak'));
      assert.equal(replies.length, Number(decision === 'speak'));
      const consumed = records.filter((entry) => entry.type === 'deferred-context' && entry.eventId === 'sleep-event');
      if (decision === 'invalid') {
        assert.deepEqual(consumed, []);
        assert.equal(loop.releaseDeferredInputs(), 0);
        assert.deepEqual(deferredIds(loop), ['sleep-event']);
      } else {
        assert.deepEqual(consumed.map(({ receivedAt, decision, wakeEventId }) => ({ receivedAt, decision, wakeEventId })),
          [{ receivedAt: originalAt, decision, wakeEventId: 'wake-event' }]);
        assert.deepEqual(deferredIds(loop), [], 'the live host must release consumed context without an external trigger');
      }
    });
  }
}

for (const channel of ['cli', 'qq', 'web']) {
  test(`${channel} retries unconsumed context on the next ordinary message`, { timeout: 5000 }, async (context) => {
    const root = tempRoot(context);
    fixtureConfigs(root);
    const calls = [];
    const brain = { async reply(input) {
      calls.push(input);
      if (channel === 'cli' && calls.length === 1) throw new Error('fixture-failure');
      return { text: '只回答当前消息。' };
    } };
    const decideWake = channel === 'cli' ? () => ({ decision: 'speak', topic: '合成话题' }) : null;
    const host = channel === 'cli' ? localHost(context, { root, brain, decideWake })
      : channel === 'web' ? webHost(context, { root, brain, decideWake })
        : await qqHost(context, { config: loadQQConfig({ root, env: {} }), brain, decideWake });
    const { loop, records } = host;
    await loop.sleep([sleepJob]);
    const queued = await host.submit('deferred original', meta('sleep-event', originalAt));
    await loop.sleep([]);
    await host.submit('wake with a new topic', meta('wake-event'));
    await loop.whenIdle();
    const expected = deferredMessage(channel);
    if (channel === 'cli') {
      assert.equal(calls[0]?.text, 'wake with a new topic');
      assert.deepEqual(calls[0].deferredMessages, [expected]);
    } else {
      assert.equal(calls.length, 0);
      assert.ok(records.some((entry) => entry.type === 'proactive-decision' && entry.decision === 'wait'));
    }
    assert.equal(loop.releaseDeferredInputs(), 0);
    assert.deepEqual(deferredIds(loop), ['sleep-event']);
    await host.submit('ordinary next message', meta('next-event'));
    if (channel === 'qq') await waitForActiveQQ(loop, 'next-event');
    else await loop.whenIdle();
    assert.equal(calls.length, channel === 'cli' ? 2 : 1);
    assert.match(calls.at(-1).text, /^(?:测试者：)?ordinary next message$/);
    assert.deepEqual(calls.at(-1).deferredMessages, [expected]);
    assert.deepEqual(deferredIds(loop), []);
    if (queued?.writes) assert.equal(queued.writes, 1);
  });
}

for (const channel of ['qq', 'web']) {
  test(`${channel} retains wake context after Brain failure and retries only with a new message`, { timeout: 5000 }, async (context) => {
    const root = tempRoot(context);
    fixtureConfigs(root);
    const calls = [];
    const brain = { async reply(input) {
      calls.push(input);
      if (calls.length === 1) throw new Error('fixture-wake-brain-failure');
      return { text: '只回答当前新消息。' };
    } };
    const decideWake = () => ({ decision: 'speak', topic: '合成唤醒话题' });
    const host = channel === 'web'
      ? webHost(context, { root, brain, decideWake })
      : await qqHost(context, { config: loadQQConfig({ root, env: {} }), brain, decideWake });
    const expected = deferredMessage(channel);
    await host.loop.sleep([sleepJob]);
    const queued = await host.submit('deferred original', meta('sleep-event', originalAt));
    if (queued) assert.equal(queued.status, 202);
    await host.loop.sleep([]);

    const failedWake = await host.submit('wake with a new topic', meta('wake-event'));
    if (failedWake) assert.equal(failedWake.status, 500);
    if (channel === 'qq') await waitForActiveQQ(host.loop, 'wake-event');
    else await host.loop.whenIdle();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].deferredMessages, [expected]);
    assert.equal(calls[0].text, channel === 'qq' ? '测试者：wake with a new topic' : 'wake with a new topic');
    assert.deepEqual(deferredIds(host.loop), ['sleep-event']);

    const next = await host.submit('ordinary next message', meta('next-event'));
    if (next) assert.equal(next.status, 200);
    if (channel === 'qq') await waitForActiveQQ(host.loop, 'next-event');
    else await host.loop.whenIdle();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].text, channel === 'qq' ? '测试者：ordinary next message' : 'ordinary next message');
    assert.deepEqual(calls[1].deferredMessages, [expected]);
    assert.deepEqual(deferredIds(host.loop), []);
    assert.equal(host.records.filter((entry) => entry.type === 'delivery'
      && (entry.eventId === 'wake-event' || entry.eventIds?.includes('wake-event'))).length, 1);
    if (queued) assert.equal(queued.writes, 1);
  });
}

test('oversize deferred input preserves identity and does not block a following short message', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const oversized = `fixture start ${'"\\'.repeat(13_000)}`;
  const calls = [];
  const host = localHost(context, { root, brain: { async reply(input) {
    calls.push(input);
    return { text: '合成回复。' };
  } } });
  await host.loop.sleep([sleepJob]);
  host.submit(oversized, meta('sleep-event', originalAt));
  host.submit('short background', meta('short-event', originalAt));
  assert.deepEqual(deferredIds(host.loop), ['sleep-event', 'short-event']);
  await host.loop.sleep([]);
  host.submit('current wake topic', meta('wake-event'));
  await host.loop.whenIdle();
  host.submit('current follow-on topic', meta('next-event'));
  await host.loop.whenIdle();
  assert.deepEqual(calls.map(({ text }) => text), ['current wake topic', 'current follow-on topic']);
  const rows = calls.flatMap(({ deferredMessages }) => deferredMessages);
  assert.ok(rows.some((entry) => entry.eventId === 'short-event' && entry.text === 'short background'
    && entry.receivedAt === originalAt && entry.channel === 'cli'));
  const projected = rows.find((entry) => entry.eventId === 'sleep-event');
  if (projected) {
    assert.equal(projected.receivedAt, originalAt);
    assert.equal(projected.channel, 'cli');
    assert.ok(projected.text.startsWith('fixture start'));
    assert.ok(projected.text.length < oversized.length);
    assert.ok(projected.truncated || /截断|省略|truncat|…|\.\.\./i.test(projected.text));
    assert.deepEqual(deferredIds(host.loop), []);
  } else {
    assert.ok(host.records.some((entry) => entry.eventId === 'sleep-event' && entry.receivedAt === originalAt
      && /oversize|too-large|budget|超长|超限/i.test(entry.reason ?? '')));
  }
  for (const call of calls) assert.ok(JSON.stringify(call.deferredMessages).length <= 24_000);
});

test('a bounded wake consumes the backlog across real new messages without replaying deferred turns', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const calls = [];
  const host = localHost(context, { root, brain: { async reply(input) {
    calls.push(input);
    return { text: '合成回复。' };
  } } });
  const oldEvents = Array.from({ length: 9 }, (_, index) => ({
    channel: 'cli', eventId: `old-event-${index}`, receivedAt: new Date(Date.parse(originalAt) + index).toISOString(),
    text: `deferred background ${index}`,
  }));
  await host.loop.sleep([sleepJob]);
  for (const { text, eventId, receivedAt } of oldEvents) host.submit(text, meta(eventId, receivedAt));
  assert.deepEqual(deferredIds(host.loop), oldEvents.map(({ eventId }) => eventId));
  await host.loop.sleep([]);
  for (const index of [0, 1]) {
    host.submit(`current message ${index}`, meta(`current-${index}`));
    await host.loop.whenIdle();
  }
  assert.deepEqual(calls.map(({ text }) => text), ['current message 0', 'current message 1']);
  assert.ok(calls[0].deferredMessages.length > 0 && calls[0].deferredMessages.length <= 8);
  assert.deepEqual(calls.flatMap(({ deferredMessages }) => deferredMessages), oldEvents);
  assert.deepEqual(deferredIds(host.loop), []);
  assert.equal(host.sends.length, 2);
});

test('a deferred accounting write failure leaves the original message pending', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const records = [];
  const writeAttempts = [];
  const calls = [];
  const record = (entry) => {
    if (entry.type === 'deferred-context') {
      writeAttempts.push(entry);
      throw Object.assign(new Error('fixture write failure'), { code: 'EIO' });
    }
    records.push(entry);
  };
  const brain = { async reply(input) { calls.push(input); return { text: '合成回复。' }; } };
  const host = webHost(context, { root, brain, record, decideWake: () => ({ decision: 'speak', topic: '合成话题' }) });
  await host.loop.sleep([sleepJob]);
  const queued = await host.submit('deferred original', meta('sleep-event', originalAt));
  assert.equal(queued.status, 202);
  await host.loop.sleep([]);
  const wake = await host.submit('current wake topic', meta('wake-event'));
  await host.loop.whenIdle();
  assert.equal(wake.status, 200);
  assert.deepEqual(calls[0].deferredMessages, [deferredMessage('web')]);
  assert.equal(writeAttempts.length, 1);
  assert.equal(writeAttempts[0].eventId, 'sleep-event');
  assert.ok(records.some(({ type, status, eventId }) => type === 'delivery' && status === 'sent' && eventId === 'wake-event'));
  assert.equal(host.loop.releaseDeferredInputs(), 0);
  assert.deepEqual(deferredIds(host.loop), ['sleep-event']);
  assert.equal(queued.writes, 1);
});

test('unconfigured CLI, QQ and Web reject interactive requests without calling a transport', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  fixtureConfigs(root);
  writeConfig(root, 'core.config.local.json', { apiKey: '', baseUrl: '', model: '' });
  const [cliConfig, qqConfig, webConfig] = loadConfigs(root);
  const fetch = context.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fixture transport'); });
  const exitCode = process.exitCode;
  try {
    await startCli({ config: cliConfig });
    assert.equal(process.exitCode, 2);
  } finally {
    process.exitCode = exitCode;
  }
  await assert.rejects(startQQ({ config: qqConfig, OneBot: class {
    constructor() { assert.fail('unconfigured QQ must not construct OneBot'); }
  } }), /core\.config\.local\.json/);
  const server = startWeb({ settings: { config: webConfig, configError: '' }, listen: false });
  context.after(() => server.chatLoop.close());
  const port = Number(process.env.FLANDRE_PORT || webConfig.port) || DEFAULT_WEB_PORT;
  const reply = await mockPost(server, { text: 'fixture unconfigured' }, port);
  assert.equal(reply.status, 503);
  await server.chatLoop.sleep([sleepJob]);
  const queued = await mockPost(server, { text: 'deferred original', ...meta('sleep-event', originalAt) }, port);
  assert.equal(queued.status, 202);
  assert.deepEqual(deferredIds(server.chatLoop), ['sleep-event']);
  assert.equal(fetch.mock.callCount(), 0);
});

test('CLI wake decisions honor refusals, provider failure and duplicate proposals', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const calls = [];
  const choices = [];
  const host = localHost(context, { root, brain: { async reply(input) { calls.push(input); return { text: '合成回复。' }; } },
    decideWake(input) {
      choices.push(input);
      if (input.eventId === 'provider-error') throw new Error('fixture provider unavailable');
      return { decision: 'wait', proposalId: 'fixture-wait-proposal' };
    } });
  await host.loop.sleep([sleepJob]);
  host.submit('deferred original', meta('sleep-event', originalAt));
  for (const [eventId, text, reason] of [
    ['refused', '别再打扰我', 'user-refused'],
    ['provider-error', 'current message', 'provider-error'],
    ['accepted', 'another message', null],
    ['deduplicated', 'third message', 'duplicate-proposal'],
  ]) {
    await host.loop.sleep([]);
    host.submit(text, meta(eventId));
    await host.loop.whenIdle();
    const choice = host.records.find((entry) => entry.type === 'proactive-decision' && entry.eventId === eventId);
    assert.equal(choice?.accepted, reason === null);
    assert.equal(choice.reason, reason);
    const delivery = host.records.find((entry) => entry.type === 'delivery' && entry.eventId === eventId);
    assert.equal(delivery?.status, 'skipped');
    assert.equal(delivery.reason, reason ?? 'wait');
    assert.deepEqual(deferredIds(host.loop), ['refused', 'provider-error'].includes(eventId) ? ['sleep-event'] : []);
  }
  assert.deepEqual(choices.map(({ eventId }) => eventId), ['provider-error', 'accepted', 'deduplicated']);
  assert.deepEqual(choices[1].deferredMessages, [deferredMessage('cli')]);
  assert.deepEqual(calls, []);
  assert.deepEqual(host.sends, []);
});

test('CLI output failure retains context until the Brain consumes it on a later silent turn', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const calls = [];
  const outputs = [];
  const host = localHost(context, { root, brain: { async reply(input) {
    calls.push(input);
    return calls.length === 1 ? { text: '合成回复。' } : { silent: true };
  } }, onReply(text) { outputs.push(text); throw new Error('fixture output failure'); } });
  await host.loop.sleep([sleepJob]);
  host.submit('deferred original', meta('sleep-event', originalAt));
  await host.loop.sleep([]);
  host.submit('current wake topic', meta('wake-event'));
  await host.loop.whenIdle();
  assert.deepEqual(deferredIds(host.loop), ['sleep-event']);
  assert.ok(host.records.some(({ type, eventId, status, reason }) => type === 'delivery' && eventId === 'wake-event'
    && status === 'failed' && reason === 'output-failed'));
  host.submit('normal next topic', meta('next-event'));
  await host.loop.whenIdle();
  assert.deepEqual(calls.map(({ deferredMessages }) => deferredMessages), [[deferredMessage('cli')], [deferredMessage('cli')]]);
  assert.deepEqual(outputs, ['合成回复。']);
  assert.ok(host.records.some(({ type, eventId, status, reason }) => type === 'delivery' && eventId === 'next-event'
    && status === 'skipped' && reason === 'silent'));
  assert.deepEqual(deferredIds(host.loop), []);
});

for (const channel of ['cli', 'qq']) {
  test(`${channel} retains deferred input until its on-disk journal recovers`, { timeout: 5000 }, async (context) => {
    const root = tempRoot(context);
    const { dataDir } = fixtureConfigs(root);
    const journalFile = path.join(dataDir, channel === 'cli' ? 'events-local.jsonl' : 'turn-journal.jsonl');
    fs.mkdirSync(journalFile, { recursive: true });
    const calls = [];
    const brain = { async reply(input) { calls.push(input); return { text: '回答当前消息。' }; } };
    const decideWake = () => ({ decision: 'speak', topic: '合成话题' });
    let host;
    if (channel === 'cli') {
      const core = createLocalCore({ config: { userId: cliUser, dataDir }, brain, decideWake, humanizer,
        memory: new Memory({ dir: dataDir, layoutVersion: 1 }) });
      context.after(() => core.close());
      host = { loop: core.loop, submit: core.send };
    } else {
      host = await qqHost(context, { config: loadQQConfig({ root, env: {} }), brain, decideWake, useFileJournal: true });
    }
    await host.loop.sleep([sleepJob]);
    host.submit('deferred original', meta('sleep-event', originalAt));
    await host.loop.sleep([]);
    host.submit('current wake topic', meta('wake-event'));
    if (channel === 'qq') await waitForActiveQQ(host.loop, 'wake-event');
    else await host.loop.whenIdle();
    assert.deepEqual(deferredIds(host.loop), ['sleep-event']);
    fs.rmdirSync(journalFile);

    host.submit('ordinary next topic', meta('next-event'));
    if (channel === 'qq') await waitForActiveQQ(host.loop, 'next-event');
    else await host.loop.whenIdle();
    const expected = deferredMessage(channel);
    assert.deepEqual(calls.map(({ deferredMessages }) => deferredMessages), [[expected], [expected]]);
    assert.deepEqual(deferredIds(host.loop), []);
    const recorded = fs.readFileSync(journalFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const accounting = recorded.filter(({ type }) => type === 'deferred-context');
    assert.deepEqual(accounting.map(({ eventId, receivedAt, status, wakeEventId }) => ({ eventId, receivedAt, status, wakeEventId })),
      [{ eventId: 'sleep-event', receivedAt: originalAt, status: 'consumed', wakeEventId: 'next-event' }]);
  });
}

test('Web rejects invalid event metadata and handles silent wake, duplicate and closed queue', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const calls = [];
  const host = webHost(context, { root, brain: { async reply(input) { calls.push(input); return { silent: true }; } },
    decideWake: () => ({ decision: 'speak', topic: '合成话题' }) });
  const invalid = await host.submit('invalid original', meta('bad-id', 'not-a-timestamp'));
  assert.equal(invalid.status, 400);
  await host.loop.sleep([sleepJob]);
  const queued = await host.submit('deferred original', meta('sleep-event', originalAt));
  assert.equal(queued.status, 202);
  await host.loop.sleep([]);
  const silent = await host.submit('current wake topic', meta('wake-event'));
  assert.equal(silent.status, 200);
  assert.equal(silent.body.reason, 'silent');
  await host.loop.whenIdle();
  assert.deepEqual(calls.map(({ deferredMessages }) => deferredMessages), [[deferredMessage('web')]]);
  assert.deepEqual(deferredIds(host.loop), []);
  const duplicate = await host.submit('duplicate content', meta('wake-event'));
  assert.equal(duplicate.body.reason, 'duplicate');
  host.server.emit('close');
  const unavailable = await host.submit('otherwise valid', meta('after-close'));
  assert.equal(unavailable.status, 503);
  assert.ok(host.records.some(({ type, eventId, status, reason }) => type === 'delivery' && eventId === 'after-close'
    && status === 'skipped' && reason === 'queue-unavailable'));
  assert.equal(calls.length, 1);
  assert.equal(queued.writes, 1);
});

test('Web reply write failure keeps deferred context and never records a sent reply', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const calls = [];
  const host = webHost(context, { root, brain: { async reply(input) { calls.push(input); return { text: '合成回复。' }; } },
    decideWake: () => ({ decision: 'speak', topic: '合成话题' }) });
  await host.loop.sleep([sleepJob]);
  const queued = await host.submit('deferred original', meta('sleep-event', originalAt));
  assert.equal(queued.status, 202);
  await host.loop.sleep([]);
  const failed = await host.submit('current wake topic', meta('wake-event'), { failReply: true });
  assert.equal(failed.status, 500);
  await host.loop.whenIdle();
  assert.deepEqual(deferredIds(host.loop), ['sleep-event']);
  const next = await host.submit('normal next topic', meta('next-event'));
  assert.equal(next.status, 200);
  await host.loop.whenIdle();
  assert.deepEqual(calls.map(({ deferredMessages }) => deferredMessages), [[deferredMessage('web')], [deferredMessage('web')]]);
  assert.deepEqual(deferredIds(host.loop), []);
  assert.equal(queued.writes, 1);
  const wakeReceipts = host.records.filter(({ type, eventId }) => type === 'delivery' && eventId === 'wake-event');
  assert.deepEqual(wakeReceipts.map(({ status, reason }) => ({ status, reason })),
    [{ status: 'failed', reason: 'response-write-failed' }]);
});

test('Web disconnect records unknown delivery and keeps deferred context until a later message', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const calls = [];
  const host = webHost(context, { root, brain: { async reply(input) { calls.push(input); return { text: '合成回复。' }; } },
    decideWake: () => ({ decision: 'speak', topic: '合成话题' }) });
  await host.loop.sleep([sleepJob]);
  const queued = await host.submit('deferred original', meta('sleep-event', originalAt));
  assert.equal(queued.status, 202);
  await host.loop.sleep([]);
  const disconnected = await host.submit('current wake topic', meta('wake-event'), { disconnect: true });
  await host.loop.whenIdle();
  assert.equal(disconnected.writableFinished, undefined);
  assert.equal(disconnected.writes, 1);
  assert.deepEqual(deferredIds(host.loop), ['sleep-event']);
  assert.equal(host.loop.releaseDeferredInputs(), 0);

  const next = await host.submit('normal next topic', meta('next-event'));
  await host.loop.whenIdle();
  assert.equal(next.status, 200);
  assert.deepEqual(calls.map(({ text, deferredMessages }) => ({ text, deferredMessages })),
    ['current wake topic', 'normal next topic'].map((text) => ({ text, deferredMessages: [deferredMessage('web')] })));
  assert.deepEqual(deferredIds(host.loop), []);
  assert.equal(queued.writes, 1);
  const receipts = host.records.filter(({ type }) => type === 'delivery');
  assert.deepEqual(receipts.map(({ eventId, status, reason }) => ({ eventId, status, reason })), [
    { eventId: 'sleep-event', status: 'queued', reason: 'deep-sleep' },
    { eventId: 'wake-event', status: 'unknown', reason: 'connection-closed' },
    { eventId: 'next-event', status: 'sent', reason: undefined },
  ]);
});

test('QQ memory commands edit only the bound subject and deliver to the original account', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const { dataDir } = fixtureConfigs(root);
  writeConfig(root, 'core.config.local.json', { memoryIdentityBindings: { qq: { [owner]: subject } } });
  const memory = new Memory({ dir: dataDir, layoutVersion: 1 });
  memory.remember(owner, { fact: 'OriginalAccountFixture' });
  memory.remember(owner, { fact: 'OriginalFactFixture' });
  const exchanges = [
    ['请记住我的合成偏好。', '[[remember:fact:OriginalFactFixture]]', ['OriginalFactFixture']],
    ['请纠正我的合成偏好。', '[[replace:fact:OriginalFactFixture=>UpdatedFactFixture]]', ['UpdatedFactFixture']],
    ['请删除我的合成偏好。', '[[forget:fact:UpdatedFactFixture]]', []],
  ];
  const requests = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${model.baseUrl}/chat/completions`);
    const exchange = exchanges[requests.length];
    assert.ok(exchange, 'only one model request per QQ input');
    const request = JSON.parse(options.body);
    assert.equal(request.messages.at(-1).content, `测试者：${exchange[0]}`);
    requests.push(request);
    return Response.json({ choices: [{ message: { content: `已处理合成偏好。\n${exchange[1]}` } }] });
  });
  const host = await qqHost(context, { config: loadQQConfig({ root, env: {} }) });
  for (const [index, [text, , facts]] of exchanges.entries()) {
    const eventId = `memory-action-${index}`;
    host.submit(text, meta(eventId));
    await waitForActiveQQ(host.loop, eventId);
    assert.deepEqual(memory.person(subject).facts, facts);
    assert.deepEqual(memory.person(owner).facts, ['OriginalAccountFixture', 'OriginalFactFixture']);
  }
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => !JSON.stringify(request).includes('OriginalAccountFixture')));
  assert.deepEqual(host.sends, exchanges.map(() => ({ key: qqKey, text: '已处理合成偏好。' })));
  assert.deepEqual(host.records.filter(({ type }) => type === 'memory-action')
    .map(({ action, kind, status, affected }) => ({ action, kind, status, affected })),
  ['replace', 'forget'].map((action) => ({ action, kind: 'fact', status: 'applied', affected: 1 })));
});

test('QQ follow-up tools and actions honor refusal only in the bound account window', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const { dataDir } = fixtureConfigs(root);
  writeConfig(root, 'core.config.local.json', { memoryIdentityBindings: { qq: { [owner]: subject } } });
  const config = loadQQConfig({ root, env: {} });
  config.wake.followup = { ...config.wake.followup, enabled: true };
  const memory = new Memory({ dir: dataDir, layoutVersion: 1 });
  const otherWindow = `${qqKey}-other`;
  const refusal = '暂时别联系我。';
  memory.logTurn({ where: otherWindow, userId: subject, who: '测试者', text: refusal,
    reply: '', kind: 'followup-refusal' });
  const toolResults = [];
  const inputs = ['我今天有合成面试。', '我的合成报告还没提交。', '60秒后提醒我核对合成报告', refusal, '我今天还有合成考试。'];
  const scheduledReply = '现在可以核对合成报告。';
  const calls = [];
  const host = await qqHost(context, { config, brain: { async reply(input) {
    calls.push(input);
    const index = inputs.findIndex((text) => input.text === `测试者：${text}`);
    if (index === 0 || index === 4) {
      toolResults.push(await input.executeTool('schedule_create', {
        after_seconds: 60, intent: 'check-in', title: '合成回访', prompt: '询问合成结果',
      }));
    }
    if (index === 1) return { text: '', silent: true, actions: [
      { type: 'schedule', intent: 'check-in', text: '检查合成报告进展', delayMs: 60_000 },
    ] };
    if (index === -1) {
      assert.match(input.text, /内部提醒.*核对合成报告/);
      return { text: scheduledReply };
    }
    return { text: '', silent: true };
  } } });
  const expectedTasks = [
    [qqKey, owner, 'check-in', '询问合成结果'],
    [qqKey, owner, 'check-in', '检查合成报告进展'],
    [qqKey, owner, 'reminder', '核对合成报告'],
  ];
  for (const [index, text] of inputs.slice(0, 3).entries()) {
    const eventId = `followup-${index}`;
    host.submit(text, meta(eventId));
    await waitForActiveQQ(host.loop, eventId);
    assert.deepEqual(host.loop.scheduledTasks().map(({ input }) => [input.key, input.userId, input.intent, input.text]),
      [expectedTasks[index]], 'new user input retires the previous proactive task, not this turn\'s task');
    if (index === 0) assert.equal(host.loop.scheduledTasks()[0].taskId, toolResults[0].taskId);
  }
  assert.equal(toolResults[0]?.ok, true);
  const tasks = host.loop.scheduledTasks();
  assert.equal(calls[0].filterRecentTurn(memory.recentTurns(1, { userId: subject, wherePrefix: otherWindow })[0]), true);
  assert.equal(calls[0].filterRecentTurn({ where: qqKey, text: inputs[0], reply: '' }), false);
  assert.deepEqual(host.sends, []);

  const trigger = host.loop.scheduleTask(tasks[0].input, 0, 'next-turn', { taskId: 'fixture-due-reminder' });
  assert.equal(trigger.ok, true);
  const deadline = Date.now() + 2000;
  while (host.loop.taskRecord(trigger.taskId)?.status !== 'sent' && Date.now() < deadline) await nextTick();
  await host.loop.whenIdle();
  assert.equal(host.loop.taskRecord(trigger.taskId)?.status, 'sent');
  assert.deepEqual(host.sends, [{ key: qqKey, text: scheduledReply }]);
  const reminder = ({ kind }) => kind === 'reminder';
  assert.deepEqual(memory.recentTurns(20, { userId: subject }).filter(reminder)
    .map(({ where, text, reply, topic }) => ({ where, text, reply, topic })),
  [{ where: qqKey, text: '', reply: scheduledReply, topic: '核对合成报告' }]);
  assert.equal(memory.recentTurns(20, { userId: owner }).some(reminder), false);

  for (const [index, text] of inputs.slice(3).entries()) {
    const eventId = `after-reminder-${index}`;
    host.submit(text, meta(eventId));
    await waitForActiveQQ(host.loop, eventId);
  }
  assert.deepEqual(toolResults[1], { ok: false, error: 'user-refused' });
  assert.deepEqual(host.loop.scheduledTasks().map(({ taskId }) => taskId), tasks.map(({ taskId }) => taskId));
  assert.deepEqual(memory.recentTurns(30, { userId: subject, wherePrefix: qqKey })
    .filter(({ text, where }) => where === qqKey && text === `测试者：${refusal}`).map(({ kind, reply }) => [kind, reply]),
  [['followup-refusal', ''], [undefined, '']]);
  assert.deepEqual(host.sends, [{ key: qqKey, text: scheduledReply }]);
  assert.equal(host.records.filter(({ type, status, reason }) => type === 'delivery' && status === 'skipped' && reason === 'silent').length, 5);
});

test('QQ model silence with trimmed deferred context keeps the old message until an untrimmed turn', { timeout: 5000 }, async (context) => {
  const root = tempRoot(context);
  const { dataDir } = fixtureConfigs(root);
  const calls = [];
  const host = await qqHost(context, { config: loadQQConfig({ root, env: {} }),
    decideWake: () => ({ decision: 'speak', topic: '合成话题' }), brain: { async reply(input) {
      calls.push(input);
      return { text: '', silent: true,
        ...(calls.length === 1 ? { contextBudget: { dropped: [{ part: 'situation' }] } } : {}) };
    } } });
  await host.loop.sleep([sleepJob]);
  host.submit('deferred original', meta('sleep-event', originalAt));
  assert.deepEqual(deferredIds(host.loop), ['sleep-event']);
  assert.deepEqual(calls, []);
  await host.loop.sleep([]);
  host.submit('current wake topic', meta('wake-event'));
  await waitForActiveQQ(host.loop, 'wake-event');
  assert.deepEqual(deferredIds(host.loop), ['sleep-event']);
  assert.equal(host.loop.releaseDeferredInputs(), 0);

  host.submit('ordinary next topic', meta('next-event'));
  await waitForActiveQQ(host.loop, 'next-event');
  assert.deepEqual(calls.map(({ text, deferredMessages }) => [text, deferredMessages]),
    ['current wake topic', 'ordinary next topic'].map((text) => [`测试者：${text}`, [deferredMessage('qq')]]));
  assert.deepEqual(deferredIds(host.loop), []);
  assert.deepEqual(host.sends, []);
  assert.deepEqual(host.records.filter(({ type }) => type === 'deferred-context')
    .map(({ eventId, receivedAt, status, decision, wakeEventId }) => ({ eventId, receivedAt, status, decision, wakeEventId })),
  [{ eventId: 'sleep-event', receivedAt: originalAt, status: 'consumed', decision: 'silence', wakeEventId: 'next-event' }]);
  const memory = new Memory({ dir: dataDir, layoutVersion: 1 });
  assert.deepEqual(memory.recentTurns(10, { userId: owner }).map(({ where, text, reply }) => [where, text, reply]),
    [[qqKey, '测试者：current wake topic', ''], [qqKey, '测试者：ordinary next topic', '']]);
});

test('QQ presence does not reach OneBot while the host is asleep', { timeout: 5000 }, async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let intent = null;
  context.mock.method(PresenceInteractionPolicy.prototype, 'evaluate', ({ at }) => {
    if (intent === null) return [];
    const proposed = { id: intent, kind: 'break-reminder', text: '合成休息提醒。', at };
    intent = null;
    return [proposed];
  });
  const calls = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-i06-'));
  let host;
  try {
    fixtureConfigs(root);
    const config = loadQQConfig({ root, env: {} });
    config.presenceQQ = { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 2 };
    host = await qqHost(context, { config, brain: { async reply(input) {
      calls.push(input.text);
      return { text: '', silent: true };
    } } });
  } finally {
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  }
  host.submit('presence baseline fixture', meta('initial-event'));
  await waitForActiveQQ(host.loop, 'initial-event');
  assert.deepEqual(calls, ['测试者：presence baseline fixture']);

  const realNow = Date.now;
  const tickAt = realNow() + 1000;
  context.mock.method(Date, 'now', () => tickAt);
  const deliveries = () => host.records.filter(({ type }) => type === 'presence-delivery');
  await host.loop.sleep([sleepJob]);
  assert.equal(host.loop.lifecycleSnapshot().status, 'deep-sleep');
  intent = 'sleeping-presence';
  context.mock.timers.tick(PRESENCE_QQ_TICK_MS);
  const deadline = realNow() + 2000;
  while (!deliveries().length && realNow() < deadline) await nextTick();
  assert.equal(deliveries().length, 1);
  assert.ok(host.records.some(({ type, key }) => type === 'presence-intent' && key === qqKey));
  assert.deepEqual(host.sends, []);
  const [blocked] = deliveries();
  assert.equal(blocked.key, qqKey);
  assert.equal(blocked.confirmed, false);
  assert.equal(blocked.quota, false);
  assert.equal(blocked.error?.message, 'qq-host-sleeping');
  assert.equal(calls.length, 1);
});

test('CLI reports an unprojectable deferred identity as pending without hiding the next event', { timeout: 5000 }, async (context) => {
  const calls = [];
  const decisions = [];
  const oversizedId = `synthetic-id-${'x'.repeat(1024)}`;
  const host = localHost(context, { root: tempRoot(context), brain: { async reply(input) {
    calls.push(input);
    return { text: '合成回复。' };
  } }, decideWake: (input) => {
    decisions.push(input);
    return { decision: 'speak', topic: '合成话题' };
  } });
  await host.loop.sleep([sleepJob]);
  assert.equal(host.submit('unprojectable original', meta(oversizedId, originalAt)), true);
  assert.equal(host.submit('deferred original', meta('sleep-event', originalAt)), true);
  assert.deepEqual(calls, []);
  await host.loop.sleep([]);
  assert.equal(host.submit('current wake topic', meta('wake-event')), true);
  await host.loop.whenIdle();
  const expected = [deferredMessage('cli')];
  assert.deepEqual(decisions.map(({ deferredMessages }) => deferredMessages), [expected]);
  assert.deepEqual(calls.map(({ text, deferredMessages }) => [text, deferredMessages]), [['current wake topic', expected]]);
  assert.deepEqual(host.sends, ['合成回复。']);
  const accounting = host.records.filter(({ type }) => type === 'deferred-context');
  assert.deepEqual(accounting.map(({ eventId, receivedAt, status, reason }) => ({ eventId, receivedAt, status, reason })), [
    { eventId: oversizedId, receivedAt: originalAt, status: 'pending', reason: 'metadata-too-large' },
    { eventId: 'sleep-event', receivedAt: originalAt, status: 'consumed', reason: undefined },
  ]);
  assert.ok(deferredIds(host.loop).includes(oversizedId));
  assert.equal(host.loop.releaseDeferredInputs(), 0);
});
