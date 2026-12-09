import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const CONFIRMED = ['inbound', 'delivered-outbound'];
const PROFILES = new Map([
  ...['interaction', 'memory', 'topic', 'training'].map((profile) => [profile, CONFIRMED]),
  ['diagnostic', ['generated-undelivered', 'model-hypothesis']],
  ['evaluation', ['synthetic-eval']],
]);
const SOURCES = new Set([...PROFILES.values()].flat());
const PRIVACY = ['normal', 'sensitive', 'restricted'];
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S+|\b(?:api[ _-]?key|access[ _-]?token|password|qr[ _-]?(?:code|payload)|(?:qq|account)[ _-]?(?:id|number))\s*[:=]\s*\S+|\b(?:sk[-]|gh[pousr]_)[\w-]{8,}|\b(?:AKI[A-Z])[A-Z0-9]{16}\b/i;

export class SourceLedgerError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SourceLedgerError';
    this.code = code;
  }
}

function refuse(code) {
  throw new SourceLedgerError(code);
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function label(value) {
  if (typeof value !== 'string' || !value || value.trim() !== value || /[\u0000-\u001f]/u.test(value)) {
    refuse('invalid-label');
  }
  return value;
}

function labels(values, required = false) {
  if (!Array.isArray(values) || (required && !values.length)) refuse('invalid-label-list');
  return [...new Set(Array.from(values, label))].sort();
}

function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || value !== new Date(value).toISOString()) {
    refuse('invalid-timestamp');
  }
  return value;
}

function boundary(value) {
  return {
    subjectId: label(value?.subjectId),
    window: { channel: label(value.window?.channel), conversationKey: label(value.window?.conversationKey) },
    scope: label(value.scope),
  };
}

function boundaryKey({ subjectId, window, scope }) {
  return JSON.stringify([subjectId, window.channel, window.conversationKey, scope]);
}

function accessFor(grant) {
  return { ...boundary(grant), allowSensitive: grant.allowSensitive === true };
}

function authorize(subject, access) {
  if (boundaryKey(subject) !== boundaryKey(access)
    || (subject.privacy.level === 'sensitive' && !access.allowSensitive)) refuse('access-denied');
}

function profileSources(profile) {
  const sources = PROFILES.get(profile);
  if (!sources) refuse('unknown-profile');
  return sources;
}

function normalize(input) {
  const source = input?.source;
  if (!SOURCES.has(source)) refuse('unknown-source');
  if (input.status != null && input.status !== 'active') refuse('invalid-append-status');
  const profiles = labels(input.profiles, true);
  if (profiles.some((profile) => !profileSources(profile).includes(source))) refuse('source-profile-mismatch');
  const privacy = typeof input.privacy === 'string' ? { level: input.privacy } : (input.privacy ?? {});
  const level = privacy.level ?? 'normal';
  if (typeof privacy !== 'object' || Array.isArray(privacy) || !PRIVACY.includes(level)
    || [privacy.pii, privacy.redacted].some((flag) => flag != null && typeof flag !== 'boolean')) {
    refuse('invalid-privacy');
  }
  if (level === 'restricted' || (privacy.pii && !privacy.redacted)) refuse('restricted-material');
  if (typeof input.text !== 'string' || !input.text.trim()) refuse('invalid-text');
  if (input.observedAt != null && input.occurredAt != null && input.observedAt !== input.occurredAt) {
    refuse('conflicting-original-time');
  }
  const observedAt = input.observedAt ?? input.occurredAt;
  return {
    ...boundary(input),
    eventId: label(input.eventId),
    eventVersion: label(input.eventVersion),
    sourceId: label(input.sourceId),
    sourceVersion: label(input.sourceVersion),
    materialVersion: label(input.materialVersion),
    source,
    refs: labels(input.refs, true),
    derivedFrom: labels(input.derivedFrom ?? []),
    supersedes: input.supersedes == null ? null : label(input.supersedes),
    profiles,
    kind: label(input.kind),
    observedAt: observedAt == null ? null : timestamp(observedAt),
    receivedAt: timestamp(input.receivedAt),
    privacy: {
      level,
      pii: privacy.pii === true,
      redacted: privacy.redacted === true,
      retainUntil: privacy.retainUntil == null ? null : timestamp(privacy.retainUntil),
    },
    text: input.text,
  };
}

function containsSecret(value, isSecret) {
  if (typeof value === 'string') return SECRET.test(value) || isSecret(value) !== false;
  return value != null && typeof value === 'object' && Object.values(value).some((item) => containsSecret(item, isSecret));
}

function checkInheritance(origin, record) {
  if (origin.source !== record.source
    || record.profiles.some((profile) => !origin.profiles.includes(profile))
    || PRIVACY.indexOf(record.privacy.level) < PRIVACY.indexOf(origin.privacy.level)
    || (origin.privacy.pii && !record.privacy.pii) || (origin.privacy.redacted && !record.privacy.redacted)
    || (origin.privacy.retainUntil != null
      && (record.privacy.retainUntil == null || Date.parse(record.privacy.retainUntil) > Date.parse(origin.privacy.retainUntil)))) {
    refuse('lineage-policy-conflict');
  }
}

function active(entry, now) {
  return entry.status === 'active'
    && (entry.record.privacy.retainUntil == null || Date.parse(entry.record.privacy.retainUntil) > Date.parse(now));
}

function materialId(eventId, profile) {
  return digest([eventId, profile]);
}

function invalidate(state, roots, status) {
  const affected = new Set(roots);
  const changes = [];
  for (const entry of state.events) {
    const { record } = entry;
    if (affected.has(record.eventId)) {
      entry.status = status;
    } else if (record.derivedFrom.some((id) => affected.has(id))) {
      affected.add(record.eventId);
      if (entry.status === 'active') entry.status = 'invalidated';
    } else {
      continue;
    }
    delete record.text;
    changes.push(...record.profiles.map((profile) => materialId(record.eventId, profile)));
  }
  const snapshots = state.snapshots.filter(({ eventIds }) => eventIds.some((id) => affected.has(id)));
  for (const snapshot of snapshots) snapshot.status = 'invalidated';
  return { materialIds: changes.sort(), snapshotIds: snapshots.map(({ snapshotId }) => snapshotId).sort() };
}

function select(records, limit, ratios) {
  if (ratios == null) return records.slice(0, limit ?? records.length);
  const weights = Object.entries(ratios).sort(([left], [right]) => (left < right ? -1 : 1));
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(limit * total) || !total
    || weights.some(([kind, weight]) => !kind || !Number.isSafeInteger(weight) || weight < 0)) {
    refuse('invalid-ratios');
  }
  const quotas = weights.map(([kind, weight]) => ({
    kind, count: Math.floor(limit * weight / total), remainder: (limit * weight) % total,
  }));
  let remaining = limit - quotas.reduce((sum, quota) => sum + quota.count, 0);
  quotas.sort((left, right) => right.remainder - left.remainder);
  for (const quota of quotas) {
    if (remaining-- > 0) quota.count++;
  }
  const counts = new Map(quotas.map(({ kind, count }) => [kind, count]));
  return records.filter(({ kind }) => {
    const count = counts.get(kind) ?? 0;
    counts.set(kind, count - 1);
    return count > 0;
  });
}

function view(state, query, access, now) {
  const { profile, kinds, limit, ratios } = query ?? {};
  profileSources(profile);
  if (limit != null && (!Number.isSafeInteger(limit) || limit < 0)) refuse('invalid-limit');
  if (ratios != null && (typeof ratios !== 'object' || Array.isArray(ratios))) refuse('invalid-ratios');
  const parameters = {
    profile,
    kinds: kinds == null ? null : labels(kinds),
    limit: limit ?? null,
    ratios: ratios == null ? null : Object.fromEntries(Object.keys(ratios).sort().map((kind) => [kind, ratios[kind]])),
  };
  const key = boundaryKey(access);
  const records = state.events.filter((entry) => {
    const { record } = entry;
    return active(entry, now) && boundaryKey(record) === key
      && (record.privacy.level === 'normal' || access.allowSensitive)
      && record.profiles.includes(profile) && (!parameters.kinds || parameters.kinds.includes(record.kind));
  }).map(({ record }) => ({
    ...record,
    id: materialId(record.eventId, profile),
    profile,
    status: 'active',
    provenance: { source: record.source, refs: record.refs },
  })).sort((left, right) => (left.id < right.id ? -1 : 1));
  return { parameters, records: select(records, parameters.limit, parameters.ratios) };
}

async function load(file) {
  try {
    if (!(await lstat(file)).isFile()) refuse('invalid-store-path');
  } catch (error) {
    if (error.code === 'ENOENT') return { events: [], snapshots: [] };
    if (error instanceof SourceLedgerError) throw error;
    refuse('store-read-failed');
  }
  let stored;
  try {
    stored = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    refuse(error instanceof SyntaxError ? 'corrupt-store' : 'store-read-failed');
  }
  if (stored?.version !== 1 || !Array.isArray(stored.state?.events) || !Array.isArray(stored.state?.snapshots)
    || stored.checksum !== digest(stored.state)) refuse('corrupt-store');
  return stored.state;
}

async function publish(file, state) {
  const temp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify({ version: 1, state, checksum: digest(state) }));
    await handle.sync();
    await handle.close();
    await rename(temp, file);
  } catch {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
    }
    refuse('store-write-failed');
  }
}

async function acquire(file, waitMs) {
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      return await open(file, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') refuse('store-lock-failed');
      if (performance.now() >= deadline) refuse('store-lock-timeout');
      await delay(10);
    }
  }
}

/** Local ledger in an existing host-owned directory; access grants come from the trusted host. */
export class SourceLedger {
  #file;
  #clock;
  #lockWaitMs;
  #isSecret;

  constructor({ directory, clock = () => new Date().toISOString(), lockWaitMs = 1000, isSecret = () => false } = {}) {
    if (!Number.isSafeInteger(lockWaitMs) || lockWaitMs < 0 || typeof clock !== 'function'
      || typeof isSecret !== 'function') refuse('invalid-store-options');
    this.#file = join(resolve(label(directory)), 'source-ledger.json');
    this.#clock = clock;
    this.#lockWaitMs = lockWaitMs;
    this.#isSecret = isSecret;
  }

  async #write(operation) {
    const lock = `${this.#file}.lock`;
    const handle = await acquire(lock, this.#lockWaitMs);
    try {
      const state = await load(this.#file);
      const { result, changed } = operation(state);
      if (changed) await publish(this.#file, state);
      return result;
    } finally {
      try {
        const owned = await handle.stat();
        const current = await lstat(lock);
        if (owned.ino !== current.ino || owned.dev !== current.dev) refuse('store-lock-release-failed');
        await handle.close();
        await unlink(lock);
      } catch {
        await handle.close().catch(() => {});
        refuse('store-lock-release-failed');
      }
    }
  }

  /** Register source material as supplied, without cleaning it or invoking a model. */
  async append(input, grant) {
    const access = accessFor(grant);
    const record = normalize(input);
    authorize(record, access);
    let restricted;
    try {
      restricted = containsSecret(record, this.#isSecret);
    } catch {
      refuse('secret-classification-failed');
    }
    if (restricted) refuse('restricted-material');
    const fingerprint = digest(record);
    return this.#write((state) => {
      const result = { eventId: record.eventId, materialIds: record.profiles.map((profile) => materialId(record.eventId, profile)) };
      const index = new Map(state.events.map((entry) => [entry.record.eventId, entry]));
      const previous = index.get(record.eventId);
      if (previous) {
        authorize(previous.record, access);
        if (previous.fingerprint !== fingerprint) refuse('event-id-conflict');
        return { result: { ...result, status: previous.status, duplicate: true, affected: previous.affected } };
      }
      const now = timestamp(this.#clock());
      const versions = state.events.filter((entry) => entry.record.sourceId === record.sourceId
        && boundaryKey(entry.record) === boundaryKey(record));
      const prior = versions.at(-1);
      let affected = { materialIds: [], snapshotIds: [] };
      if (prior) {
        authorize(prior.record, access);
        const origin = prior.record;
        if (!active(prior, now) || origin.eventId !== record.supersedes) refuse('source-version-conflict');
        if (origin.kind !== record.kind || origin.observedAt !== record.observedAt
          || JSON.stringify(origin.derivedFrom) !== JSON.stringify(record.derivedFrom)
          || versions.some((entry) => entry.record.materialVersion === record.materialVersion)
          || (origin.sourceVersion !== record.sourceVersion
            && versions.some((entry) => entry.record.sourceVersion === record.sourceVersion))) refuse('invalid-correction');
        checkInheritance(origin, record);
        affected = invalidate(state, [origin.eventId], 'superseded');
      } else if (record.supersedes !== null) {
        refuse('invalid-correction');
      }
      for (const id of record.derivedFrom) {
        const origin = index.get(id);
        if (!origin) refuse('inactive-origin');
        authorize(origin.record, access);
        if (!active(origin, now)) refuse('inactive-origin');
        checkInheritance(origin.record, record);
      }
      if (!active({ record, status: 'active' }, now)) refuse('expired-material');
      state.events.push({ record, fingerprint, status: 'active', affected });
      return { changed: true, result: { ...result, status: 'active', duplicate: false, affected } };
    });
  }

  async read(query, grant) {
    const access = accessFor(grant);
    return view(await load(this.#file), query, access, timestamp(this.#clock())).records;
  }

  /** Persist only snapshot lineage; the selected records are returned, not copied on disk. */
  async materialize(query, grant) {
    const access = accessFor(grant);
    return this.#write((state) => {
      const { parameters, records } = view(state, query, access, timestamp(this.#clock()));
      const snapshotId = digest([boundaryKey(access), parameters, records]);
      const result = { snapshotId, parameters, records, options: { profile: parameters.profile } };
      if (state.snapshots.some((snapshot) => snapshot.snapshotId === snapshotId)) return { result };
      state.snapshots.push({
        snapshotId, boundary: digest(boundaryKey(access)), profile: parameters.profile,
        eventIds: records.map(({ eventId }) => eventId), status: 'active',
      });
      return { changed: true, result };
    });
  }

  /** Look up lineage validity without returning historical sample text. */
  async readSnapshot(snapshotId, grant) {
    const access = accessFor(grant);
    label(snapshotId);
    const state = await load(this.#file);
    const boundaryId = digest(boundaryKey(access));
    const snapshot = state.snapshots.find((item) => item.snapshotId === snapshotId && item.boundary === boundaryId);
    if (!snapshot) return null;
    const included = new Set(snapshot.eventIds);
    const entries = state.events.filter(({ record }) => included.has(record.eventId));
    for (const { record } of entries) authorize(record, access);
    const now = timestamp(this.#clock());
    const status = snapshot.status === 'active' && entries.every((entry) => active(entry, now)) ? 'active' : 'invalidated';
    return { snapshotId, status, profile: snapshot.profile };
  }

  async #retire(eventId, grant, status) {
    const access = accessFor(grant);
    label(eventId);
    return this.#write((state) => {
      const target = state.events.find(({ record }) => record.eventId === eventId);
      if (!target) refuse('source-not-found');
      authorize(target.record, access);
      const versions = state.events.filter(({ record }) => record.sourceId === target.record.sourceId
        && boundaryKey(record) === boundaryKey(target.record));
      for (const version of versions) authorize(version.record, access);
      const terminal = versions.at(-1).status;
      const next = terminal === 'deleted' ? terminal : status;
      const result = invalidate(state, versions.map(({ record }) => record.eventId), next);
      return { changed: terminal !== next, result: { status: next, ...result } };
    });
  }

  tombstone(eventId, grant) {
    return this.#retire(eventId, grant, 'deleted');
  }

  exclude(eventId, grant) {
    return this.#retire(eventId, grant, 'excluded');
  }
}
