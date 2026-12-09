import { createHash } from 'node:crypto';
import { normalizeDecisionContext, normalizeEvent } from './contracts.js';
import { classifyMemoryWrite, hasSecretPattern, REDACTION_MARKER } from '../memory/privacy-rules.js';
import { RECORD_REF_KINDS, RECORD_SOURCES } from '../memory/record-contract.js';

const LIMITS = Object.freeze({ persona: 512, relationship: 5000, windowHistory: 9000,
  sharedMemory: 5000, personaReferences: 2500, topics: 2500, emotion: 4096 });
const MAX_ROWS = 1024;
const MAX_SELECTED = 32;
const SCOPES = new Set(['private', 'group', 'web', 'cli']);
const LIFECYCLE = new Set(['active', 'deep-sleep', 'light-sleep']);
const FACT_KINDS = new Set(['fact', 'trait']);

class ContextError extends Error {}

function reject(code, port) {
  throw Object.assign(new ContextError(code), { code, ...(port ? { port } : {}) });
}

function label(value) {
  return typeof value === 'string' && value.length <= 512 && Boolean(value.trim());
}

function version(value) {
  return label(value) || (Number.isSafeInteger(value) && value >= 0);
}

function clockTime(value) {
  return typeof value === 'string' && value.length <= 35
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function rows(value) {
  return Array.isArray(value) && value.length <= MAX_ROWS;
}

function sameWindow(left, right) {
  return left?.channel === right.channel && left?.conversationKey === right.conversationKey;
}

function references(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 32
    && Array.from(value).every(label) ? [...new Set(value)] : null;
}

function limitsFor(input) {
  return Object.fromEntries(Object.entries(LIMITS).map(([slot, max]) => {
    const requested = input?.[slot] ?? max;
    if (!Number.isSafeInteger(requested) || requested < 0) reject('invalid-budget');
    return [slot, Math.min(requested, max)];
  }));
}

function select(items, maxChars, newestFirst = false) {
  const kept = [];
  let chars = 0;
  for (const item of newestFirst ? [...items].reverse() : items) {
    const cost = JSON.stringify(item).length + (kept.length ? 1 : 2);
    if (kept.length === MAX_SELECTED || chars + cost > maxChars) break;
    chars += cost;
    kept.push(item);
  }
  return { kept: newestFirst ? kept.reverse() : kept,
    diagnostics: { maxChars, charsUsed: chars, dropped: items.length - kept.length } };
}

function unavailable(reason) {
  return { status: 'unavailable', reason };
}

async function readPort(ports, name, query, valid, required = false) {
  let snapshot;
  let result;
  try {
    if (typeof ports?.[name] !== 'function') result = unavailable('missing-port');
    else {
      snapshot = await ports[name](query);
      if (snapshot?.status === 'unavailable' || snapshot?.ok === false || snapshot?.degraded != null) {
        result = unavailable('source-unavailable');
      }
      else if (!version(snapshot?.version) || !valid(snapshot)) result = unavailable('invalid-snapshot');
      else return { status: 'available', snapshot };
      if (version(snapshot?.version)) result.sourceVersion = snapshot.version;
    }
  } catch {
    result = unavailable('read-failed');
  }
  if (required) reject(result.reason, name);
  return result;
}

function memoryScope(value) {
  return value === 'flandre-web' ? 'web' : value;
}

function visibleRecord(record, query, history) {
  if (!label(record?.id) || record.subjectId !== query.subjectId
    || record.correction?.status !== 'active' || record.correction.tombstone != null
    || record.correction.correctedBy != null || record.quarantine != null
    || record.privacy?.level !== 'normal' || record.privacy.pii !== false
    || record.privacy.redacted !== false || record.redactions != null) return false;
  const retainUntil = record.privacy.retainUntil;
  if (retainUntil != null && (!clockTime(retainUntil) || Date.parse(retainUntil) <= Date.parse(query.now))) return false;
  const scope = memoryScope(record.scope);
  if (scope != null && scope !== query.scope) return false;
  const { source, refs } = record.provenance ?? {};
  if (!RECORD_SOURCES.includes(source) || !Array.isArray(refs) || !refs.length || refs.length > 32
    || !Array.from(refs).every((ref) => RECORD_REF_KINDS.includes(ref?.kind))) return false;
  const turnRefs = refs.filter((ref) => ref?.kind === 'turn');
  const where = query.window.conversationKey;
  if (turnRefs.some((ref) => ref.userId !== query.subjectId || !label(ref.where)
    || ((scope != null || history) && ref.where !== where))) return false;
  if (history) return record.kind === 'turn' && turnRefs.length > 0;
  return query.scope !== null && query.scope !== 'group' && FACT_KINDS.has(record.kind)
    && record.layer === 'user_fact' && record.stability === 'stable';
}

function safeBody(text, source, maxChars) {
  if (typeof text !== 'string' || text.length > maxChars) return false;
  const { action } = classifyMemoryWrite(text);
  return action === 'accept' || (action === 'quarantine' && source === 'host_verified');
}

function material(record, history) {
  const { id, kind, text, observedAt, reply, provenance: { source } } = record;
  if (!clockTime(observedAt) || !safeBody(text, source, history ? 4096 : 160)
    || (history && reply !== undefined && !safeBody(reply, source, 4096))) return null;
  if (!text.trim() && !(history && reply?.trim())) return null;
  return { id, kind, text, observedAt, source, material: 'reference',
    ...(history && reply !== undefined ? { reply } : {}) };
}

function prepareMemory(shared, history, query) {
  const blocked = new Set();
  const seen = new Set();
  for (const record of [...shared, ...history]) {
    if (record?.subjectId !== query.subjectId) continue;
    if (label(record.correction?.supersedes)) blocked.add(record.correction.supersedes);
  }
  const filter = (input, isHistory) => input.flatMap((record) => {
    if (!label(record?.id)) return [];
    const item = visibleRecord(record, query, isHistory) ? material(record, isHistory) : null;
    if (!item || seen.has(record.id)) blocked.add(record.id);
    seen.add(record.id);
    return item ? [item] : [];
  });
  const sharedItems = filter(shared, false);
  const historyItems = filter(history, true);
  return { seen, blocked, shared: sharedItems.filter((item) => !blocked.has(item.id)),
    history: historyItems.filter((item) => !blocked.has(item.id)) };
}

function interactionItems(snapshot, query, denied) {
  const contacts = new Map(snapshot.contacts.map((entry) => [entry?.eventId, entry]));
  const hypotheses = new Map(snapshot.hypotheses.map((entry) => [entry?.eventId, entry]));
  return snapshot.events.flatMap((entry) => {
    const sourceRefs = references(entry?.sourceRefs);
    if (!label(entry?.eventId) || entry.hostId !== query.hostId || entry.subjectId !== query.subjectId
      || !sameWindow(entry.window, query.window) || !clockTime(entry.occurredAt)
      || !sourceRefs || [entry.eventId, ...sourceRefs].some((ref) => denied.has(ref))) return [];
    const evidence = { id: entry.eventId, occurredAt: entry.occurredAt, sourceRefs };
    const contact = contacts.get(entry.eventId);
    const hypothesis = hypotheses.get(entry.eventId);
    if (entry.kind === 'inbound') return [{ ...evidence, kind: 'inbound' }];
    if (entry.kind === 'delivery-result' && entry.status === contact?.deliveryStatus
      && ((entry.status === 'sent' && ['pending', 'inbound-observed'].includes(contact?.responseStatus))
      || (['accepted', 'unknown'].includes(entry.status) && contact?.responseStatus === 'unconfirmed'))) {
      return [{ ...evidence, kind: 'contact', deliveryStatus: entry.status, responseStatus: contact.responseStatus }];
    }
    if (entry.kind === 'hypothesis' && hypothesis?.status === 'active'
      && typeof entry.hypothesisCode === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(entry.hypothesisCode)) {
      return [{ ...evidence, kind: 'hypothesis', hypothesisCode: entry.hypothesisCode }];
    }
    return [];
  });
}

function derivedItems(input, query, kept, used) {
  return input.flatMap((entry) => {
    const sourceRefs = references(entry?.sourceRefs);
    if (!label(entry?.id) || entry.subjectId !== query.subjectId || !sameWindow(entry.window, query.window)
      || !sourceRefs?.every((ref) => kept.has(ref)) || used.has(entry.id)
      || !safeBody(entry.text, '', 512) || !entry.text.trim()) return [];
    used.add(entry.id);
    return [{ id: entry.id, text: entry.text, sourceRefs, material: 'reference' }];
  });
}

function canonical(value) {
  return JSON.stringify(value, (key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((name) => [name, entry[name]])) : entry);
}

function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function emotionState(value, remaining, depth = 0) {
  if (depth > 8 || --remaining.chars < 0) reject('invalid-emotion');
  if (typeof value === 'string' && value.length > remaining.chars) reject('invalid-emotion');
  if (value === null || typeof value === 'boolean' || Number.isFinite(value) || typeof value === 'string') {
    remaining.chars -= JSON.stringify(value).length;
    if (remaining.chars < 0) reject('invalid-emotion');
    return value;
  }
  if (!value || typeof value !== 'object' || (!Array.isArray(value)
    && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))) reject('invalid-emotion');
  const entries = [];
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    remaining.chars -= key.length + 1;
    if (!Object.hasOwn(descriptor, 'value') || remaining.chars < 0) reject('invalid-emotion');
    entries.push([key, emotionState(descriptor.value, remaining, depth + 1)]);
  }
  if (!Array.isArray(value)) return Object.fromEntries(entries);
  if (entries.length !== value.length || entries.some(([key], index) => key !== String(index))) reject('invalid-emotion');
  return entries.map(([, entry]) => entry);
}

function readEmotionState(snapshot, maxChars) {
  const state = Object.hasOwn(snapshot, 'state') ? emotionState(snapshot.state, { chars: LIMITS.emotion }) : undefined;
  if (state !== undefined && canonical(state).length > maxChars) reject('over-budget');
  return { status: 'available', schemaId: snapshot.schemaId, version: String(snapshot.version),
    ...(state !== undefined ? { state } : {}) };
}

function runtimeCapabilities(value) {
  const entries = Object.entries(value ?? {});
  if (entries.length > 32 || entries.some(([key, status]) => !/^[a-z][a-z0-9-]{0,63}$/.test(key)
    || !['available', 'unavailable'].includes(status))) reject('invalid-capabilities');
  return Object.fromEntries(entries);
}

async function build(input, ports) {
  const event = normalizeEvent(input?.triggerEvent);
  const scope = memoryScope(input?.scope) ?? null;
  if (!event.ok || !label(input?.hostId) || (scope !== null && !SCOPES.has(scope))
    || !clockTime(input?.now) || (input.sourceVersion != null && !version(input.sourceVersion))) reject('invalid-input');
  const { hostId, now, sourceVersion = null, sleepDeferred = false } = input;
  const lifecycleStatus = input.lifecycle?.status ?? 'unavailable';
  const lifecycleVersion = input.lifecycle?.version ?? null;
  if ((lifecycleStatus !== 'unavailable' && !LIFECYCLE.has(lifecycleStatus))
    || (lifecycleVersion !== null && !version(lifecycleVersion)) || typeof sleepDeferred !== 'boolean'
    || (sleepDeferred && event.value.kind !== 'message')) reject('invalid-lifecycle');
  const runtime = runtimeCapabilities(input.capabilities);
  const limits = limitsFor(input.budget);
  const { subjectId, window, payload, ...metadata } = event.value;
  const triggerEvent = { ...metadata, subjectId, window, payload: {
    ...(typeof payload.text === 'string' ? { text: hasSecretPattern(payload.text) ? REDACTION_MARKER : payload.text } : {}),
    material: sleepDeferred ? 'historical-reference' : 'event-data',
  } };
  const query = Object.freeze({ hostId, subjectId, window: Object.freeze(window), scope, now,
    triggerEventId: metadata.eventId, sourceVersion, limit: MAX_ROWS });
  const [personaPort, interactionPort, historyPort, memoryPort, emotionPort, topicsPort] = await Promise.all([
    readPort(ports, 'readPersonaContext', query, (value) => label(value.personaReference)
      && rows(value.references ?? []), true),
    readPort(ports, 'readInteractionState', query, (value) => rows(value.events)
      && rows(value.contacts) && rows(value.hypotheses), true),
    readPort(ports, 'readWindowHistory', query, (value) => sameWindow(value.window, window) && rows(value.records)),
    readPort(ports, 'readSharedMemory', query, (value) => rows(value.records)),
    readPort(ports, 'readEmotion', query, (value) => value.status === 'available' && label(value.schemaId)),
    readPort(ports, 'readTopics', query, (value) => rows(value.items)),
  ]);
  const { personaReference, version: personaVersion, references: personaReferences = [] } = personaPort.snapshot;
  if (personaReference.length > limits.persona) reject('over-budget', 'readPersonaContext');
  const rawShared = memoryPort.snapshot?.records ?? [];
  const rawHistory = historyPort.snapshot?.records ?? [];
  const memory = prepareMemory(rawShared, rawHistory, query);
  const shared = select(memory.shared, limits.sharedMemory);
  const history = select(memory.history, limits.windowHistory, true);
  const retained = new Set([...shared.kept, ...history.kept].map(({ id }) => id));
  const denied = new Set([...memory.seen].filter((id) => !retained.has(id)));
  for (const id of memory.blocked) denied.add(id);
  const interactions = interactionItems(interactionPort.snapshot, query, denied);
  const interaction = select(interactions, limits.relationship, true);
  for (const { id } of interaction.kept) retained.add(id);
  const used = new Set([...memory.seen, ...denied, ...interactions.map(({ id }) => id)]);
  const habits = select(derivedItems(personaReferences, query, retained, used), limits.personaReferences);
  const topicItems = topicsPort.snapshot?.items ?? [];
  const topics = select(derivedItems(topicItems, query, retained, used), limits.topics);
  let emotion = { status: 'unavailable' };
  let emotionFailure;
  if (emotionPort.snapshot) {
    try {
      emotion = readEmotionState(emotionPort.snapshot, limits.emotion);
    } catch (error) {
      emotionFailure = unavailable(error.code === 'over-budget' ? 'over-budget' : 'invalid-snapshot');
    }
  }
  const capabilities = { runtime };
  const versions = {};
  const portNames = ['persona', 'interaction', 'windowHistory', 'sharedMemory', 'emotion', 'topics'];
  const results = [personaPort, interactionPort, historyPort, memoryPort, emotionPort, topicsPort];
  for (const [index, name] of portNames.entries()) {
    const { snapshot, sourceVersion: failedVersion, ...status } = results[index];
    capabilities[name] = name === 'emotion' && emotionFailure ? emotionFailure : status;
    versions[name] = snapshot?.version ?? failedVersion ?? null;
  }
  const relationship = { facts: interaction.kept.filter(({ kind }) => kind === 'inbound'),
    contacts: interaction.kept.filter(({ kind }) => kind === 'contact'),
    hypotheses: interaction.kept.filter(({ kind }) => kind === 'hypothesis'), personaReferences: habits.kept };
  const lifecycle = { status: lifecycleStatus, version: lifecycleVersion, sleepDeferred };
  const budget = { unit: 'utf16-code-units', referenceArrayOverhead: 2,
    persona: { maxChars: limits.persona, charsUsed: personaReference.length },
    sharedMemory: { ...shared.diagnostics, filtered: rawShared.length - memory.shared.length },
    windowHistory: { ...history.diagnostics, filtered: rawHistory.length - memory.history.length },
    relationship: { ...interaction.diagnostics, filtered: interactionPort.snapshot.events.length - interactions.length },
    personaReferences: habits.diagnostics, topics: topics.diagnostics,
    emotion: { maxChars: limits.emotion, charsUsed: Object.hasOwn(emotion, 'state') ? canonical(emotion.state).length : 0 },
  };
  const content = { triggerEvent, personaVersion: String(personaVersion), personaReference, relationship,
    windowHistory: history.kept, sharedMemory: shared.kept, emotion, topics: topics.kept, lifecycle, capabilities, budget };
  const contextId = `decision:${digest([hostId, subjectId, window, metadata.eventId])}`;
  const contextVersion = `v1:${digest({ contextId, sourceVersion, scope, versions, content })}`;
  const context = normalizeDecisionContext({ contextId, contextVersion, now, ...content });
  if (!context.ok) reject('invalid-context');
  return context.value;
}

export async function buildDecisionContext(input, ports) {
  try {
    return await build(input, ports);
  } catch (error) {
    if (error instanceof ContextError) throw error;
    reject('invalid-context-source');
  }
}
