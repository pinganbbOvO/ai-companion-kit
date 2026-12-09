export const AUTONOMY_SCHEMA_VERSION = 1;
export const MAX_BODY_CHARS = 16384;
export const MAX_SNAPSHOT_CHARS = 262144;

const EVENT_KINDS = new Set([
  'message', 'delivery-result', 'maintenance-completed', 'topic-ready', 'reconsider', 'user-state',
]);
const DECISIONS = new Set(['speak', 'wait', 'silence']);
const FAILURES = new WeakSet();

function invalid(code, field) {
  const failure = { code, field };
  FAILURES.add(failure);
  throw failure;
}

function record(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    invalid('invalid-object', field);
  }
  return value;
}

function text(value, field, limit = 512) {
  if (typeof value !== 'string' || !value.trim()) invalid('missing-or-invalid', field);
  if (value.length > limit) invalid('too-long', field);
  return value;
}

function timestamp(value, field) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    invalid('invalid-time', field);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const days = new Date(0);
  days.setUTCFullYear(year, month, 0);
  if (month < 1 || month > 12 || day < 1 || day > days.getUTCDate()
    || Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59
    || Number(value.slice(17, 19)) > 59 || !Number.isFinite(Date.parse(value))) {
    invalid('invalid-time', field);
  }
  return value;
}

function copyJson(value, field, ancestors = new Set(), depth = 0, budget = { remaining: MAX_SNAPSHOT_CHARS }) {
  if (depth > 32) invalid('too-deep', field);
  if (typeof value === 'string') budget.remaining -= value.length;
  else budget.remaining -= 8;
  if (budget.remaining < 0) invalid('too-large', field);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object') invalid('invalid-json', field);
  if (ancestors.has(value)) invalid('invalid-json', field);
  if (!Array.isArray(value)) record(value, field);
  ancestors.add(value);
  const entries = [];
  for (const key of Object.keys(value)) {
    budget.remaining -= key.length;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid('invalid-json', field);
    entries.push([key, copyJson(descriptor.value, field, ancestors, depth + 1, budget)]);
  }
  ancestors.delete(value);
  if (!Array.isArray(value)) return Object.fromEntries(entries);
  if (entries.length !== value.length || entries.some(([key], index) => key !== String(index))) {
    invalid('invalid-json', field);
  }
  return entries.map(([, entry]) => entry);
}

function boundary(input, normalize) {
  try {
    return { ok: true, value: normalize(record(copyJson(input, 'input'), 'input')) };
  } catch (error) {
    if (FAILURES.has(error)) {
      return { ok: false, error: { code: error.code, field: error.field } };
    }
    return { ok: false, error: { code: 'invalid-input', field: 'input' } };
  }
}

function windowIdentity(input) {
  const window = record(input, 'window');
  return {
    channel: text(window.channel, 'window.channel'),
    conversationKey: text(window.conversationKey, 'window.conversationKey'),
  };
}

function event(input) {
  if (input.schemaVersion !== AUTONOMY_SCHEMA_VERSION) invalid('unknown-schema', 'schemaVersion');
  text(input.eventId, 'eventId');
  text(input.subjectId, 'subjectId');
  if (!EVENT_KINDS.has(input.kind)) invalid('invalid-kind', 'kind');
  const window = windowIdentity(input.window);
  timestamp(input.receivedAt, 'receivedAt');
  if (Object.hasOwn(input, 'occurredAt')) timestamp(input.occurredAt, 'occurredAt');
  const payload = record(input.payload, 'payload');
  if (input.kind === 'message' && typeof payload.text !== 'string') invalid('invalid-text', 'payload.text');
  if (Object.hasOwn(payload, 'text')) {
    if (typeof payload.text !== 'string') invalid('invalid-text', 'payload.text');
    if (payload.text.length > MAX_BODY_CHARS) invalid('too-long', 'payload.text');
  }
  const result = {
    schemaVersion: AUTONOMY_SCHEMA_VERSION,
    eventId: input.eventId,
    kind: input.kind,
    subjectId: input.subjectId,
    window,
    receivedAt: input.receivedAt,
    payload,
  };
  if (Object.hasOwn(input, 'occurredAt')) result.occurredAt = input.occurredAt;
  return result;
}

export function normalizeEvent(input) {
  return boundary(input, event);
}

export function normalizeInboundEvent(input, binding) {
  return boundary({ input, binding }, (envelope) => {
    const inbound = record(envelope.input, 'input');
    const trusted = record(envelope.binding, 'binding');
    text(trusted.accountId, 'binding.accountId');
    text(trusted.subjectId, 'binding.subjectId');
    const window = windowIdentity(inbound.window);
    const trustedWindow = windowIdentity(trusted.window);
    if (inbound.accountId !== trusted.accountId || window.channel !== trustedWindow.channel
      || window.conversationKey !== trustedWindow.conversationKey) invalid('identity-mismatch', 'binding');
    if (Object.hasOwn(inbound, 'subjectId') && inbound.subjectId !== trusted.subjectId) {
      invalid('identity-mismatch', 'subjectId');
    }
    return event({ ...inbound, subjectId: trusted.subjectId });
  });
}

export function normalizeDecisionContext(input) {
  return boundary(input, (context) => {
    text(context.contextId, 'contextId');
    text(context.contextVersion, 'contextVersion');
    text(context.personaVersion, 'personaVersion');
    text(context.personaReference, 'personaReference');
    timestamp(context.now, 'now');
    const triggerEvent = event(record(context.triggerEvent, 'triggerEvent'));
    const emotion = record(context.emotion, 'emotion');
    if (!['available', 'unavailable'].includes(emotion.status)) invalid('invalid-status', 'emotion.status');
    for (const field of ['schemaId', 'version']) {
      if (Object.hasOwn(emotion, field)) text(emotion[field], `emotion.${field}`);
    }
    if (emotion.status === 'unavailable' && Object.hasOwn(emotion, 'state')) {
      invalid('invalid-emotion', 'emotion');
    }
    for (const field of ['relationship', 'lifecycle', 'capabilities', 'budget']) record(context[field], field);
    for (const field of ['windowHistory', 'sharedMemory', 'topics']) {
      if (!Array.isArray(context[field])) invalid('invalid-array', field);
    }
    return {
      contextId: context.contextId,
      contextVersion: context.contextVersion,
      triggerEvent,
      now: context.now,
      personaVersion: context.personaVersion,
      personaReference: context.personaReference,
      emotion,
      relationship: context.relationship,
      windowHistory: context.windowHistory,
      sharedMemory: context.sharedMemory,
      topics: context.topics,
      lifecycle: context.lifecycle,
      capabilities: context.capabilities,
      budget: context.budget,
    };
  });
}

export function normalizeProposal(input) {
  return boundary(input, (proposal) => {
    for (const field of ['proposalId', 'triggerEventId', 'basedOnContextVersion']) text(proposal[field], field);
    if (!DECISIONS.has(proposal.decision)) invalid('invalid-decision', 'decision');
    text(proposal.reasonCode, 'reasonCode', 64);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(proposal.reasonCode)) invalid('invalid-code', 'reasonCode');
    timestamp(proposal.generatedAt, 'generatedAt');
    const result = {
      proposalId: proposal.proposalId,
      triggerEventId: proposal.triggerEventId,
      basedOnContextVersion: proposal.basedOnContextVersion,
      decision: proposal.decision,
      generatedAt: proposal.generatedAt,
      reasonCode: proposal.reasonCode,
    };
    for (const field of ['expiresAt', 'suggestedAt']) {
      if (Object.hasOwn(proposal, field)) result[field] = timestamp(proposal[field], field);
    }
    for (const field of ['topic', 'draft']) {
      if (Object.hasOwn(proposal, field)) {
        if (typeof proposal[field] !== 'string') invalid('invalid-text', field);
        if (proposal[field].length > MAX_BODY_CHARS) invalid('too-long', field);
        result[field] = proposal[field];
      }
    }
    if (Object.hasOwn(proposal, 'evidenceRefs')) {
      if (!Array.isArray(proposal.evidenceRefs)) invalid('invalid-array', 'evidenceRefs');
      for (const reference of proposal.evidenceRefs) text(reference, 'evidenceRefs');
      result.evidenceRefs = proposal.evidenceRefs;
    }
    return result;
  });
}
