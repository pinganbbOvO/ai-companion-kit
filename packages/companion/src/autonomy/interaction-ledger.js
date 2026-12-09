import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { AUTONOMY_SCHEMA_VERSION } from './contracts.js';

const KINDS = new Set(['inbound', 'hypothesis', 'proposal', 'generated', 'delivery-result', 'invalidate-source']);
const DELIVERY = new Set(['sent', 'accepted', 'unknown', 'failed', 'skipped']);
const CONTACT = new Set(['sent', 'accepted', 'unknown']);
const RECORD_NAME = /^\d{16}\.entry$/;
const TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

class LedgerError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function check(condition, code = 'invalid-input') {
  if (!condition) throw new LedgerError(code);
}

function shape(value, fields) {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).every((key) => fields.includes(key)
      && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')));
}

function reference(value) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value);
  return value;
}

function timestamp(value) {
  check(typeof value === 'string' && TIME.test(value) && Number.isFinite(Date.parse(value)));
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  check(date.toISOString().slice(0, 10) === value.slice(0, 10));
  return value;
}

function windowIdentity(value) {
  shape(value, ['channel', 'conversationKey']);
  return { channel: reference(value.channel), conversationKey: reference(value.conversationKey) };
}

function normalizeEvent(input) {
  check(input?.schemaVersion === AUTONOMY_SCHEMA_VERSION, 'unknown-schema');
  const { kind } = input;
  check(KINDS.has(kind));
  const fields = ['schemaVersion', 'hostId', 'eventId', 'kind', 'occurredAt'];
  const event = {
    schemaVersion: AUTONOMY_SCHEMA_VERSION,
    hostId: reference(input.hostId),
    eventId: reference(input.eventId),
    kind,
    occurredAt: timestamp(input.occurredAt),
  };
  if (kind === 'invalidate-source') {
    shape(input, [...fields, 'sourceRef']);
    return { ...event, sourceRef: reference(input.sourceRef) };
  }
  fields.push('subjectId', 'window', 'sourceRefs');
  event.subjectId = input.subjectId == null ? null : reference(input.subjectId);
  event.window = windowIdentity(input.window);
  check(Array.isArray(input.sourceRefs) && input.sourceRefs.length > 0 && input.sourceRefs.length <= 32);
  event.sourceRefs = [...new Set(Array.from(input.sourceRefs, reference))].sort();
  if (kind === 'delivery-result') {
    fields.push('status');
    check(DELIVERY.has(input.status));
    event.status = input.status;
  }
  if (kind === 'hypothesis') {
    fields.push('hypothesisCode');
    check(typeof input.hypothesisCode === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(input.hypothesisCode));
    event.hypothesisCode = input.hypothesisCode;
  }
  if (kind === 'inbound') {
    fields.push('correctsHypothesisId');
    if (Object.hasOwn(input, 'correctsHypothesisId')) {
      event.correctsHypothesisId = reference(input.correctsHypothesisId);
    }
  }
  shape(input, fields);
  return event;
}

function sameWindow(left, right) {
  return left.channel === right.channel && left.conversationKey === right.conversationKey;
}

function matches(later, earlier) {
  return later.subjectId === earlier.subjectId
    && (later.subjectId !== null || sameWindow(later.window, earlier.window))
    && Date.parse(later.occurredAt) > Date.parse(earlier.occurredAt);
}

function recordName(sequence) {
  return `${String(sequence).padStart(16, '0')}.entry`;
}

function normalizeRecord(text) {
  try {
    const record = JSON.parse(text);
    shape(record, ['event', 'recordedAt']);
    return { event: normalizeEvent(record.event), recordedAt: timestamp(record.recordedAt) };
  } catch (error) {
    if (error instanceof LedgerError && error.code === 'unknown-schema') throw error;
    throw new LedgerError('corrupt-ledger');
  }
}

export class InteractionLedger {
  #directory;
  #clock;

  constructor({ directory, clock }) {
    check(typeof directory === 'string' && directory.length > 0 && typeof clock === 'function');
    this.#directory = resolve(directory);
    this.#clock = clock;
  }

  async #read() {
    let names;
    try {
      names = await fs.readdir(this.#directory);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new LedgerError('read-failed');
    }
    const last = names.filter((name) => RECORD_NAME.test(name)).sort().at(-1);
    const end = last === undefined ? 0 : Number(last.slice(0, 16));
    const records = [];
    const ids = new Map();
    for (let sequence = 1; sequence <= end; sequence += 1) {
      let text;
      try {
        text = await fs.readFile(join(this.#directory, recordName(sequence), 'record.json'), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') throw new LedgerError('corrupt-ledger');
        throw new LedgerError('read-failed');
      }
      const record = normalizeRecord(text);
      const { hostId, eventId } = record.event;
      if (!ids.has(hostId)) ids.set(hostId, new Set());
      const hostIds = ids.get(hostId);
      check(!hostIds.has(eventId), 'corrupt-ledger');
      hostIds.add(eventId);
      records.push(record);
    }
    return records;
  }

  async #publish(record, sequence) {
    const staging = join(this.#directory, `.pending-${randomUUID()}`);
    const committed = join(this.#directory, recordName(sequence));
    let created = false;
    try {
      await fs.mkdir(staging, { mode: 0o700 });
      created = true;
      const file = await fs.open(join(staging, 'record.json'), 'wx', 0o600);
      try {
        await file.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await fs.rename(staging, committed);
        return true;
      } catch (error) {
        const publication = await fs.stat(committed).catch(() => null);
        if (publication?.isDirectory()) return false;
        throw error;
      }
    } catch {
      throw new LedgerError('write-failed');
    } finally {
      if (created) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  async append(input) {
    const event = normalizeEvent(input);
    try {
      await fs.mkdir(this.#directory, { recursive: true, mode: 0o700 });
    } catch {
      throw new LedgerError('write-failed');
    }
    let record;
    while (true) {
      const records = await this.#read();
      const hostRecords = records.filter(({ event: entry }) => entry.hostId === event.hostId);
      const previous = hostRecords.find(({ event: entry }) => entry.eventId === event.eventId);
      if (previous) {
        check(JSON.stringify(previous.event) === JSON.stringify(event), 'event-conflict');
        return { status: 'duplicate', version: hostRecords.length };
      }
      record ??= { event, recordedAt: timestamp(this.#clock()) };
      if (await this.#publish(record, records.length + 1)) {
        return { status: 'appended', version: hostRecords.length + 1 };
      }
    }
  }

  async readSnapshot(scope) {
    shape(scope, ['hostId', 'subjectId', 'window']);
    const hostId = reference(scope.hostId);
    const subjectId = scope.subjectId == null ? null : reference(scope.subjectId);
    const window = scope.window == null ? null : windowIdentity(scope.window);
    check(subjectId !== null || window !== null);
    const records = (await this.#read()).filter(({ event }) => event.hostId === hostId);
    const invalid = new Set(records.filter(({ event }) => event.kind === 'invalidate-source')
      .map(({ event }) => event.sourceRef));
    const visible = records.filter(({ event }) => event.kind !== 'invalidate-source'
      && event.subjectId === subjectId && !event.sourceRefs.some((source) => invalid.has(source)));
    const inbound = visible.filter(({ event }) => event.kind === 'inbound')
      .map(({ event }) => event).sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
    const selected = visible.filter(({ event }) => window === null || sameWindow(window, event.window));
    const hypotheses = [];
    const contacts = [];
    const events = selected.map(({ event, recordedAt }) => {
      if (event.kind === 'hypothesis') {
        const correction = inbound.find((reply) => reply.correctsHypothesisId === event.eventId && matches(reply, event));
        hypotheses.push({ eventId: event.eventId, status: correction ? 'corrected' : 'active', correction: evidence(correction) });
      }
      if (event.kind === 'delivery-result' && CONTACT.has(event.status)) {
        const reply = event.status === 'sent' ? inbound.find((entry) => matches(entry, event)) : undefined;
        const responseStatus = event.status !== 'sent' ? 'unconfirmed' : reply ? 'inbound-observed' : 'pending';
        contacts.push({ ...evidence(event), deliveryStatus: event.status, responseStatus, subsequentInbound: evidence(reply) });
      }
      const publicEvent = { ...event, recordedAt };
      delete publicEvent.correctsHypothesisId;
      return publicEvent;
    });
    return { schemaVersion: AUTONOMY_SCHEMA_VERSION, version: records.length, events, contacts, hypotheses };
  }
}

function evidence(event) {
  return event ? {
    eventId: event.eventId, window: event.window, occurredAt: event.occurredAt, sourceRefs: event.sourceRefs,
  } : null;
}
