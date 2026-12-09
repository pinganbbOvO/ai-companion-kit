import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TopicStore } from '../src/autonomy/topic-store.js';
import { createTopicPlanner } from '../src/maintenance/topic-planner.js';

const subjectId = 'subject-f10';
const cli = { subjectId, scope: 'cli', window: { channel: 'cli', conversationKey: 'main' } };
const web = { subjectId, scope: 'web', window: { channel: 'web', conversationKey: 'main' } };

function material(id, boundary, text) {
  return {
    id,
    eventId: `event-${id}`,
    eventVersion: '1',
    sourceId: `source-${id}`,
    sourceVersion: '1',
    materialVersion: '1',
    profile: 'topic',
    status: 'active',
    source: 'inbound',
    refs: [`ref-${id}`],
    privacy: { level: 'normal', pii: false, redacted: false },
    text,
    observedAt: null,
    receivedAt: '2026-11-29T08:00:00.000Z',
    ...boundary,
  };
}

function input(jobId, windows = [cli, web]) {
  return {
    jobId,
    subjectId,
    personaVersion: 'persona-v1',
    personaReference: '喜欢把日常兴趣整理成轻松的交流线索。',
    contextVersion: 'context-v1',
    sourceGrants: windows,
    windows: windows.map((boundary) => ({ ...boundary, contact: boundary.contact ?? 'none' })),
  };
}

async function setup(records) {
  const directory = await mkdtemp(join(tmpdir(), 'f10-topic-'));
  const sourceLedger = { read: async ({ profile, limit }, boundary) => {
    assert.equal(profile, 'topic');
    assert.equal(limit, 64);
    return records.filter((record) => record.window.channel === boundary.window.channel);
  } };
  const store = new TopicStore({ directory, sourceLedger });
  return { directory, store, sourceLedger };
}

function providerFor(topics) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async complete(request) {
      calls++;
      assert.equal(request.purpose, 'topic-planning');
      assert.equal(request.messages[0].role, 'system');
      assert.equal(request.messages[1].role, 'user');
      return { text: JSON.stringify({ topics }) };
    },
  };
}

test('plans grounded topics, persists them, and reopens them without delivery effects', async (t) => {
  const records = [
    material('cli-1', cli, '用户提到最近在整理旧照片。'),
    material('web-1', web, '用户分享了对老电影配乐的兴趣。'),
  ];
  const { directory, store, sourceLedger } = await setup(records);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const provider = providerFor([
    { text: '旧照片整理', materialIds: ['cli-1'], windowIndex: 0 },
    { text: '老电影配乐', materialIds: ['web-1'], windowIndex: 1 },
  ]);
  const planner = createTopicPlanner({ provider, store });
  const plan = await planner.preview(input('job-1'));

  assert.equal(plan.status, 'preview');
  assert.equal(plan.topics.length, 2);
  assert.deepEqual(plan.topics.map(({ window }) => window.channel), ['cli', 'web']);
  assert.equal(provider.calls, 1);
  const executed = await planner.execute(input('job-1'), { preview: plan });
  assert.equal(executed.code, 'saved');
  assert.equal(executed.topicIds.length, 2);

  const reopened = new TopicStore({ directory, sourceLedger });
  const cliTopics = await reopened.readTopics(cli);
  const webTopics = await reopened.readTopics(web);
  assert.equal(cliTopics.items.length, 1);
  assert.equal(webTopics.items.length, 1);
  assert.equal(cliTopics.items[0].text, '旧照片整理');
  assert.equal(webTopics.items[0].text, '老电影配乐');
  assert.equal(await reopened.getJob('job-1', subjectId) !== null, true);
  assert.deepEqual(await planner.execute(input('job-1')), { status: 'completed', code: 'saved', topicIds: executed.topicIds, duplicate: true });
});

test('keeps contact-window topics shelved and enforces status and source invalidation', async (t) => {
  const records = [material('cli-2', cli, '用户提到想重新学习素描。')];
  const { directory, store, sourceLedger } = await setup(records);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const planner = createTopicPlanner({
    provider: providerFor([{ text: '重新学习素描', materialIds: ['cli-2'], windowIndex: 0 }]),
    store,
  });
  const plannedInput = input('job-2', [{ ...cli, contact: 'pending' }]);
  const plan = await planner.preview(plannedInput);
  assert.equal(plan.topics[0].status, 'shelved');
  const saved = await planner.execute(plannedInput, { preview: plan });
  assert.equal(saved.code, 'saved');
  assert.equal((await store.readTopics(cli)).items.length, 0);

  const ready = await store.updateStatus({ ...cli, topicId: saved.topicIds[0], status: 'ready', expectedVersion: 1 }, {
    sourceGrants: [cli],
  });
  assert.equal(ready.status, 'ready');
  assert.equal((await store.readTopics(cli)).items.length, 1);
  const retired = await store.invalidateSources({ subjectId, materialIds: ['cli-2'] });
  assert.deepEqual(retired.topicIds, [saved.topicIds[0]]);
  assert.equal((await store.readTopics(cli)).items.length, 0);
  await assert.rejects(() => store.updateStatus({ ...cli, topicId: saved.topicIds[0], status: 'ready', expectedVersion: 3 }), (error) => {
    assert.equal(error.code, 'invalid-transition');
    return true;
  });
});

test('blocks ungrounded plans and reports malformed model output without inventing topics', async (t) => {
  const records = [material('cli-3', cli, '用户提到想练习水彩。')];
  const { directory, store } = await setup(records);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const noMaterial = createTopicPlanner({ provider: providerFor([]), store });
  const declined = await noMaterial.preview(input('job-3', [{ ...cli, contact: 'declined' }]));
  assert.deepEqual(declined, { status: 'blocked', code: 'contact-declined', topics: [] });

  const invalid = createTopicPlanner({ provider: providerFor([{ text: '我刚刚去了画室', materialIds: ['cli-3'], windowIndex: 0 }]), store });
  const result = await invalid.preview(input('job-4', [cli]));
  assert.deepEqual(result, { status: 'failed', code: 'invalid-output' });
  assert.equal(await store.getJob('job-4', subjectId), null);
});

test('bounds the model context and deduplicates equivalent titles before saving', async (context) => {
  const records = [
    ...Array.from({ length: 4 }, (_, index) => material(`long-${index}`, cli, '旧照片的分类笔记。'.repeat(200))),
    material('short', cli, '用户分享了旧照片的整理方法。'),
  ];
  const { directory, store } = await setup(records);
  context.after(() => rm(directory, { recursive: true, force: true }));
  const proposal = { text: '照片整理', materialIds: ['short'], windowIndex: 0 };
  const response = providerFor([proposal, { ...proposal, text: '照片整理。' }]);
  const planner = createTopicPlanner({ store, provider: {
    complete(request) {
      const { content } = request.messages[1];
      assert.ok(content.length <= 7500);
      assert.deepEqual(JSON.parse(content).materials.map(({ materialId }) => materialId),
        ['long-0', 'long-1', 'long-2', 'short']);
      return response.complete(request);
    },
  } });
  const preview = await planner.preview(input('bounded', [cli]));
  assert.equal(preview.status, 'preview');
  assert.equal(preview.duplicates, 1);
  assert.equal(preview.topics.length, 1);
  const saved = await planner.execute(input('bounded', [cli]), { preview });
  assert.equal(saved.code, 'saved');
  assert.deepEqual((await store.readTopics({ ...cli, limit: 1 })).items.map(({ topicId, sourceRefs }) =>
    ({ topicId, sourceRefs })), [{ topicId: saved.topicIds[0], sourceRefs: ['event-short'] }]);
  assert.deepEqual((await store.readTopics({ ...cli, limit: 0 })).items, []);
  assert.deepEqual(await planner.execute(input('bounded-again', [cli])),
    { status: 'completed', code: 'duplicate-topics', topicIds: [], duplicate: false });
});

test('returns explicit boundary, source and model failures without recording jobs', async (context) => {
  const records = [];
  const { directory, store, sourceLedger } = await setup(records);
  context.after(() => rm(directory, { recursive: true, force: true }));
  const provider = providerFor([]);
  const planner = createTopicPlanner({ store, provider });

  assert.deepEqual(await planner.execute(input('bad-boundary', [{ ...cli, scope: 'unknown' }])),
    { status: 'failed', code: 'invalid-boundary' });
  assert.deepEqual(await planner.execute(input('missing-material', [cli])), { status: 'blocked', code: 'no-material' });
  const unavailable = new TopicStore({ directory, sourceLedger: { async read() { throw new Error('offline'); } } });
  assert.deepEqual(await createTopicPlanner({ store: unavailable, provider }).execute(input('ledger-offline', [cli])),
    { status: 'failed', code: 'source-unavailable' });
  assert.equal(provider.calls, 0);

  records.push(material('source', cli, '用户提到喜欢老电影。'));
  const group = { subjectId, scope: 'group', window: { channel: 'qq', conversationKey: 'group-fixture' } };
  const forbidden = providerFor([{ text: '老电影配乐', materialIds: ['source'], windowIndex: 1 }]);
  assert.deepEqual(await createTopicPlanner({ store, provider: forbidden }).execute(input('illegal-source', [cli, group])),
    { status: 'failed', code: 'invalid-source' });

  const timeoutProvider = { async complete() { throw Object.assign(new Error('model timeout'), { code: 'timeout' }); } };
  const malformedProvider = { async complete() { return { text: '{"topics":' }; } };
  assert.deepEqual(await createTopicPlanner({ store, provider: timeoutProvider }).execute(input('timeout', [cli])),
    { status: 'failed', code: 'timeout' });
  assert.deepEqual(await createTopicPlanner({ store, provider: malformedProvider }).execute(input('parse-error', [cli])),
    { status: 'failed', code: 'invalid-output' });
  const reopened = new TopicStore({ directory, sourceLedger });
  for (const jobId of ['bad-boundary', 'missing-material', 'ledger-offline', 'illegal-source', 'timeout', 'parse-error']) {
    assert.equal(await reopened.getJob(jobId, subjectId), null, jobId);
  }
  assert.deepEqual((await reopened.readTopics(cli)).items, []);
});

test('serializes concurrent same-job executions and rejects changed requests under the same job ID', async (context) => {
  const { directory, store, sourceLedger } = await setup([material('sketch', cli, '用户分享过素描练习。')]);
  context.after(() => rm(directory, { recursive: true, force: true }));
  const response = providerFor([{ text: '素描练习', materialIds: ['sketch'], windowIndex: 0 }]);
  const barrier = Promise.withResolvers();
  const planner = createTopicPlanner({ store, provider: {
    async complete(request) {
      const result = await response.complete(request);
      if (response.calls === 2) barrier.resolve();
      await barrier.promise;
      return result;
    },
  } });
  const request = input('concurrent-job', [cli]);
  const results = await Promise.all([planner.execute(request), planner.execute(request)]);
  const saved = results.find(({ duplicate }) => duplicate === false);
  assert.equal(saved?.code, 'saved');
  assert.equal(saved.topicIds.length, 1);
  assert.deepEqual(results.find(({ duplicate }) => duplicate === true), { ...saved, duplicate: true });
  assert.equal(response.calls, 2);
  const reopened = new TopicStore({ directory, sourceLedger });
  assert.deepEqual((await reopened.readTopics(cli)).items.map(({ topicId }) => topicId), saved.topicIds);
  assert.deepEqual(await planner.execute({ ...request, contextVersion: 'context-v2' }),
    { status: 'failed', code: 'job-id-conflict' });
  await assert.rejects(store.updateStatus({ ...cli, topicId: saved.topicIds[0], status: 'unknown', expectedVersion: 1 }),
    { code: 'invalid-transition' });
  assert.deepEqual((await reopened.getJob(request.jobId, subjectId)).result, saved);
});

test('revalidates source versions before saving and allows the same title for new evidence', async (context) => {
  const records = [material('photo', cli, '用户介绍了一张旧照片。')];
  const { directory, store } = await setup(records);
  context.after(() => rm(directory, { recursive: true, force: true }));
  const planner = createTopicPlanner({ store, provider: providerFor([
    { text: '旧照片故事', materialIds: ['photo'], windowIndex: 0 },
  ]) });
  const first = await planner.execute(input('old-photo', [cli]));
  assert.equal(first.code, 'saved');
  assert.equal((await store.updateStatus({ ...cli, topicId: first.topicIds[0], status: 'used', expectedVersion: 1 })).status, 'used');
  const request = input('updated-photo', [cli]);
  const preview = await planner.preview(request);
  assert.equal(preview.status, 'preview');
  records[0] = { ...records[0], materialVersion: '2', text: '用户补充了旧照片的来历。' };
  assert.deepEqual(await planner.execute(request, { preview }), { status: 'failed', code: 'stale-sources' });
  assert.equal(await store.getJob(request.jobId, subjectId), null);
  assert.deepEqual((await store.readTopics(cli)).items, []);
  const updated = await planner.execute(request);
  assert.equal(updated.code, 'saved');
  assert.notEqual(updated.topicIds[0], first.topicIds[0]);
  assert.deepEqual((await store.readTopics(cli)).items.map(({ topicId, text }) => ({ topicId, text })),
    [{ topicId: updated.topicIds[0], text: '旧照片故事' }]);
});

test('failed publishing cleans up the temporary file and leaves a retryable job', async (context) => {
  const { directory, sourceLedger } = await setup([material('photo', cli, '用户介绍了一张旧照片。')]);
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'topic-store.json');
  let reads = 0;
  const store = new TopicStore({ directory, sourceLedger: {
    async read(query, boundary) {
      if (++reads === 2) await mkdir(target);
      return sourceLedger.read(query, boundary);
    },
  } });
  const planner = createTopicPlanner({ store, provider: providerFor([
    { text: '旧照片故事', materialIds: ['photo'], windowIndex: 0 },
  ]) });
  const request = input('retry-publish', [cli]);
  const preview = await planner.preview(request);
  assert.equal(preview.status, 'preview');
  assert.deepEqual(await planner.execute(request, { preview }), { status: 'failed', code: 'store-write-failed' });
  assert.deepEqual(await readdir(directory), ['topic-store.json']);
  await assert.rejects(store.readTopics(cli), { code: 'corrupt-store' });
  await rm(target, { recursive: true });
  assert.equal(await store.getJob(request.jobId, subjectId), null);
  const retried = await planner.execute(request, { preview });
  assert.deepEqual(retried, { status: 'completed', code: 'saved', topicIds: [preview.topics[0].topicId], duplicate: false });
  assert.deepEqual(await readdir(directory), ['topic-store.json']);
});
