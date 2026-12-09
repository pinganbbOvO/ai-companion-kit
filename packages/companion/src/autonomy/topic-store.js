import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { classifyMemoryWrite } from '../memory/privacy-rules.js';

const queues = new Map();
const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING = 64;
const MAX_JOBS = 4096;
const MAX_TOPICS = 512;
const MAX_MATERIALS = 64;
const TRANSITIONS = {
  ready: ['used', 'shelved', 'rejected', 'retired'],
  shelved: ['ready', 'rejected', 'retired'],
  used: ['retired'], rejected: ['retired'], retired: [],
};

export function topicError(code) {
  return Object.assign(new Error(code), { code });
}

export function topicDigest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function topicLabel(value, max = 128) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value);
}

export function topicBoundary(value) {
  const { subjectId, scope, window } = value ?? {};
  if (!['private', 'group', 'web', 'cli'].includes(scope)
    || ![subjectId, window?.channel, window?.conversationKey].every((part) => topicLabel(part))) {
    throw topicError('invalid-boundary');
  }
  return { subjectId, scope, window: { channel: window.channel, conversationKey: window.conversationKey } };
}

export function topicBoundaryKey(value) {
  return JSON.stringify([value.subjectId, value.scope, value.window.channel, value.window.conversationKey]);
}

export function topicGrants(subjectId, values) {
  if (!topicLabel(subjectId) || !Array.isArray(values) || values.length > 4) throw topicError('invalid-grants');
  const grants = Array.from(values, topicBoundary);
  if (grants.some((grant) => grant.subjectId !== subjectId)
    || new Set(grants.map(topicBoundaryKey)).size !== grants.length) throw topicError('invalid-grants');
  return grants;
}

export function topicCanUse(origin, target) {
  return origin.subjectId === target.subjectId && ((origin.scope !== 'group' && target.scope !== 'group')
    || topicBoundaryKey(origin) === topicBoundaryKey(target));
}

export function topicEvidence(record) {
  const { id, eventId, eventVersion, sourceId, sourceVersion, materialVersion, source, refs, observedAt, receivedAt } = record;
  return { ...topicBoundary(record), id, eventId, eventVersion, sourceId, sourceVersion, materialVersion, source,
    refs: [...new Set(refs)].sort(), observedAt, receivedAt };
}

export async function readTopicMaterials(sourceLedger, grants) {
  if (!grants.length) return new Map();
  let batches;
  try {
    batches = await Promise.all(grants.map((grant) => sourceLedger.read({ profile: 'topic', limit: MAX_MATERIALS }, grant)));
  } catch {
    throw topicError('source-unavailable');
  }
  const found = new Map();
  for (const [index, records] of batches.entries()) {
    if (!Array.isArray(records) || records.length > MAX_MATERIALS) throw topicError('invalid-source');
    for (const record of records) {
      const { id, eventId, eventVersion, sourceId, sourceVersion, materialVersion, profile, status, source,
        refs, privacy, text, observedAt, receivedAt } = record ?? {};
      if (topicBoundaryKey(topicBoundary(record)) !== topicBoundaryKey(grants[index])
        || profile !== 'topic' || status !== 'active' || !['inbound', 'delivered-outbound'].includes(source)
        || ![id, eventId, eventVersion, sourceId, sourceVersion, materialVersion].every((part) => topicLabel(part))
        || !Array.isArray(refs) || !refs.length || refs.length > 8 || !Array.from(refs).every((ref) => topicLabel(ref, 256))
        || (observedAt !== null && !validTime(observedAt)) || !validTime(receivedAt)
        || found.has(id)) throw topicError('invalid-source');
      if (privacy?.level !== 'normal' || privacy.pii !== false || privacy.redacted !== false
        || typeof text !== 'string' || !text.trim() || text.length > 2048 || classifyMemoryWrite(text).action !== 'accept') continue;
      found.set(id, { evidence: topicEvidence(record), text });
    }
  }
  return found;
}

function validTime(value) {
  return typeof value === 'string' && value.length <= 30 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function current(topic, materials) {
  return topic.evidence.every((evidence) => {
    const match = materials.get(evidence.id);
    return match && topicDigest(match.evidence) === topicDigest(evidence);
  });
}

function atBoundary(topic, boundary) {
  return topicBoundaryKey(topic) === topicBoundaryKey(boundary);
}

async function load(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > MAX_STORE_BYTES) throw topicError('corrupt-store');
    const stored = JSON.parse(await readFile(file, 'utf8'));
    if (stored?.schemaVersion !== 1 || !Number.isSafeInteger(stored.state?.version)
      || !Array.isArray(stored.state.topics) || !Array.isArray(stored.state.jobs)
      || stored.checksum !== topicDigest(stored.state)) throw topicError('corrupt-store');
    return stored.state;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 0, topics: [], jobs: [] };
    throw topicError(error instanceof SyntaxError || error.code === 'corrupt-store' ? 'corrupt-store' : 'store-read-failed');
  }
}

async function publish(file, state) {
  const json = JSON.stringify({ schemaVersion: 1, state, checksum: topicDigest(state) });
  if (Buffer.byteLength(json) > MAX_STORE_BYTES) throw topicError('store-capacity');
  const temp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(json);
    await handle.sync();
    await handle.close();
    await rename(temp, file);
  } catch {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
    }
    throw topicError('store-write-failed');
  }
}

function pending(topic) {
  return topic.status === 'ready' || topic.status === 'shelved';
}

function withStatus(topic, status) {
  const { topicId, version } = topic;
  return { ...(pending({ status }) ? topic : { ...topicBoundary(topic), topicId }), status, version: version + 1 };
}

export class TopicStore {
  #file;
  #sourceLedger;

  constructor({ directory, sourceLedger } = {}) {
    if (typeof directory !== 'string' || !directory.trim() || typeof sourceLedger?.read !== 'function') {
      throw topicError('invalid-store-options');
    }
    this.#file = join(resolve(directory), 'topic-store.json');
    this.#sourceLedger = sourceLedger;
  }

  async #write(operation) {
    const task = (queues.get(this.#file) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const state = await load(this.#file);
      const { changed, result } = await operation(state);
      if (changed) {
        state.version++;
        await publish(this.#file, state);
      }
      return result;
    });
    queues.set(this.#file, task);
    try {
      return await task;
    } finally {
      if (queues.get(this.#file) === task) queues.delete(this.#file);
    }
  }

  readMaterials(grants) {
    return readTopicMaterials(this.#sourceLedger, grants);
  }

  async getJob(jobId, subjectId) {
    const job = (await load(this.#file)).jobs.find((entry) => entry.jobId === jobId);
    if (job && job.subjectId !== subjectId) throw topicError('job-id-conflict');
    return job ?? null;
  }

  async savePlan({ jobId, subjectId, requestVersion, topics }, { grants, signal } = {}) {
    return this.#write(async (state) => {
      if (signal?.aborted) throw topicError('aborted');
      const previous = state.jobs.find((job) => job.jobId === jobId);
      if (previous) {
        if (previous.subjectId !== subjectId || previous.requestVersion !== requestVersion) throw topicError('job-id-conflict');
        return { result: { ...previous.result, duplicate: true } };
      }
      const materials = topics.length ? await this.readMaterials(grants) : new Map();
      if (signal?.aborted) throw topicError('aborted');
      if (!topics.every((topic) => current(topic, materials))) throw topicError('stale-sources');
      const known = new Set(state.topics.map(({ topicId }) => topicId));
      const additions = topics.filter(({ topicId }) => !known.has(topicId));
      if (state.jobs.length >= MAX_JOBS || state.topics.length + additions.length > MAX_TOPICS
        || state.topics.filter(pending).length + additions.length > MAX_PENDING) throw topicError('store-capacity');
      const result = { status: 'completed', code: additions.length ? 'saved' : topics.length ? 'duplicate-topics' : 'no-topics',
        topicIds: additions.map(({ topicId }) => topicId), duplicate: false };
      state.topics.push(...additions.map((topic) => ({ ...topic, version: 1 })));
      state.jobs.push({ jobId, subjectId, requestVersion, result });
      return { changed: true, result };
    });
  }

  async readTopics(query, { sourceGrants } = {}) {
    const boundary = topicBoundary(query);
    const grants = topicGrants(boundary.subjectId, sourceGrants ?? [boundary]);
    const limit = query.limit ?? 12;
    if (!Number.isSafeInteger(limit) || limit < 0) throw topicError('invalid-limit');
    const state = await load(this.#file);
    const ready = (query.contact ?? 'none') === 'none' ? state.topics.filter((topic) => topic.status === 'ready'
      && atBoundary(topic, boundary)) : [];
    const materials = ready.length && limit ? await this.readMaterials(grants) : new Map();
    const items = [];
    let bytes = 0;
    for (const topic of ready.reverse()) {
      if (items.length >= Math.min(limit, 24)) break;
      if (!current(topic, materials)) continue;
      const { topicId, subjectId, window, text, sourceRefs, version, status } = topic;
      const item = { id: topicId, topicId, subjectId, window, text, sourceRefs, version, status };
      const size = Buffer.byteLength(JSON.stringify(item));
      if (bytes + size + 1 > 8192) continue;
      bytes += size + 1;
      items.push(item);
    }
    return { version: topicDigest([state.version, items]), items };
  }

  async updateStatus(input, { sourceGrants } = {}) {
    const boundary = topicBoundary(input);
    const { topicId, status, expectedVersion } = input;
    if (!topicLabel(topicId) || !Object.hasOwn(TRANSITIONS, status) || !Number.isSafeInteger(expectedVersion)) {
      throw topicError('invalid-transition');
    }
    return this.#write(async (state) => {
      const index = state.topics.findIndex((topic) => topic.topicId === topicId && atBoundary(topic, boundary));
      if (index < 0) throw topicError('topic-not-found');
      const topic = state.topics[index];
      if (topic.version !== expectedVersion) throw topicError('topic-version-conflict');
      if (status === topic.status) return { result: { topicId, status, version: topic.version } };
      if (!TRANSITIONS[topic.status].includes(status)) throw topicError('invalid-transition');
      if (status === 'ready') {
        const grants = topicGrants(boundary.subjectId, sourceGrants ?? [boundary]);
        if (!current(topic, await this.readMaterials(grants))) throw topicError('stale-sources');
      }
      state.topics[index] = withStatus(topic, status);
      return { changed: true, result: { topicId, status, version: state.topics[index].version } };
    });
  }

  async invalidateSources({ subjectId, materialIds } = {}) {
    if (!topicLabel(subjectId) || !Array.isArray(materialIds) || !materialIds.length || materialIds.length > 512
      || !Array.from(materialIds).every((id) => topicLabel(id))) throw topicError('invalid-source');
    const invalid = new Set(materialIds);
    return this.#write((state) => {
      const topicIds = [];
      state.topics = state.topics.map((topic) => {
        if (topic.subjectId !== subjectId || !pending(topic)
          || !topic.evidence.some(({ id }) => invalid.has(id))) return topic;
        topicIds.push(topic.topicId);
        return withStatus(topic, 'retired');
      });
      return { changed: topicIds.length > 0, result: { topicIds } };
    });
  }
}
