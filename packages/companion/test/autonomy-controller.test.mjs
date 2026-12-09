import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutonomyController } from '../src/autonomy/controller.js';

const start = Date.parse('2026-11-29T12:00:00.000Z');
const window = { channel: 'qq', conversationKey: 'fixture-window' };
const subjectId = 'fixture-subject';

function fixture({ decision, contextVersion = 'ctx-1', allowed = true, budgetAvailable = true,
  maxPending = 32 } = {}) {
  let time = start;
  let controlVersion = 'control-1';
  let contextRevision = contextVersion;
  let blocked = false;
  let release;
  const persisted = { value: null };
  const ledgerEvents = [];
  const contacts = [];
  const schedules = [];
  const cancellations = [];
  const calls = [];
  const store = {
    async load() { return persisted.value; },
    async save(state, { expectedRevision }) {
      assert.equal(persisted.value?.revision ?? 0, expectedRevision);
      persisted.value = structuredClone(state);
      return true;
    },
  };
  const ledger = {
    async readSnapshot() {
      return { events: ledgerEvents, contacts, hypotheses: [] };
    },
    async append(event) { ledgerEvents.push(structuredClone(event)); },
  };
  const provider = {
    async decideInteraction(context, { signal }) {
      calls.push({ context, signal });
      if (blocked) await new Promise((resolve) => { release = resolve; });
      return typeof decision === 'function' ? decision(context, calls.length) : decision;
    },
  };
  const ports = {
    async readControlState() { return { version: controlVersion, allowed, budgetAvailable }; },
    async readPersonaContext() {
      return { version: 'persona-1', personaReference: 'synthetic persona', references: [] };
    },
    async readInteractionState() {
      return { version: 'ledger-1', events: ledgerEvents, contacts, hypotheses: [] };
    },
    async readWindowHistory() { return { version: 'history-1', window, records: [] }; },
    async readSharedMemory() { return { version: 'memory-1', records: [] }; },
    async scheduleReconsider(entry) { schedules.push(structuredClone(entry)); return true; },
    async cancelReconsider(entry) { cancellations.push(entry); },
  };
  const clock = () => time;
  const create = (overrides = {}) => createAutonomyController({ hostId: 'fixture-host', ledger,
    decisionProvider: provider, store, clock, maxPending, ...overrides });
  const event = (eventId, kind = 'topic-ready', payload = {}) => ({ schemaVersion: 1,
    eventId, kind, subjectId, window, receivedAt: new Date(time).toISOString(), payload });
  const proposal = (eventId, overrides = {}) => ({ proposalId: `proposal-${eventId}`,
    triggerEventId: eventId, basedOnContextVersion: calls.at(-1)?.context.contextVersion,
    decision: 'silence', generatedAt: new Date(time).toISOString(), reasonCode: 'fixture.reason',
    ...overrides });
  return {
    create, event, proposal, ports, persisted, ledger, store, ledgerEvents, contacts, schedules, cancellations, calls,
    setTime(value) { time = Date.parse(value); },
    setControlVersion(value) { controlVersion = value; },
    setContextVersion(value) { contextRevision = value; },
    setDecision(value) { decision = value; },
    setAllowed(value) { allowed = value; },
    setBudget(value) { budgetAvailable = value; },
    hold() { blocked = true; },
    unblock() { blocked = false; release?.(); },
  };
}

test('same event coalesces and persistent event IDs reject replay conflicts', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId) });
  const controller = f.create();
  const event = f.event('event-1');
  const [first, concurrent] = await Promise.all([
    controller.handleEvent(event, { ports: f.ports }),
    controller.handleEvent(event, { ports: f.ports }),
  ]);
  assert.deepEqual(concurrent, first);
  assert.equal(f.calls.length, 1);
  assert.equal((await controller.handleEvent(event, { ports: f.ports })).reason, 'duplicate-event');
  assert.equal((await controller.handleEvent({ ...event, payload: { note: 'conflict' } },
    { ports: f.ports })).reason, 'event-conflict');
});

test('unchanged triggers are suppressed; a message with new evidence re-evaluates context', async () => {
  const f = fixture({ decision: (context, count) => f.proposal(context.triggerEvent.eventId,
    { proposalId: `proposal-${count}` }) });
  const controller = f.create();
  assert.equal((await controller.handleEvent(f.event('trigger-1'), { ports: f.ports })).accepted, true);
  assert.equal((await controller.handleEvent(f.event('trigger-2'), { ports: f.ports })).reason, 'unchanged-context');
  const inbound = { ...f.event('message-1', 'message', { text: 'synthetic hello' }),
    subjectId, window };
  assert.equal((await controller.handleEvent(inbound, { ports: f.ports })).accepted, true);
  assert.equal(f.calls.length, 2);
});

test('a returning user context contains prior contact and the quiet-period inbound event', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId) });
  f.ledgerEvents.push(
    { eventId: 'prior-contact', hostId: 'fixture-host', subjectId, window, kind: 'delivery-result',
      status: 'sent', occurredAt: '2026-11-28T12:00:00.000Z', sourceRefs: ['prior-proposal'] },
    { eventId: 'quiet-period-inbound', hostId: 'fixture-host', subjectId, window, kind: 'inbound',
      occurredAt: '2026-11-29T11:59:00.000Z', sourceRefs: ['fixture-source'] },
  );
  f.contacts.push({ eventId: 'prior-contact', deliveryStatus: 'sent', responseStatus: 'pending' });
  const controller = f.create();
  const returning = { ...f.event('returning-message', 'message', { text: 'synthetic return' }),
    subjectId, window };
  assert.equal((await controller.handleEvent(returning, { ports: f.ports })).accepted, true);
  assert.equal(f.calls[0].context.relationship.contacts[0].id, 'prior-contact');
  assert.equal(f.calls[0].context.relationship.facts[0].id, 'quiet-period-inbound');
  assert.equal(f.calls[0].context.windowHistory.length, 0);
});

test('accepted proposals keep private topic and draft out of durable state and are claimed once', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId,
    { decision: 'speak', topic: 'synthetic topic', draft: 'synthetic private draft' }) });
  const controller = f.create();
  const event = f.event('speak-event');
  const result = await controller.handleEvent(event, { ports: f.ports });
  assert.equal(result.accepted, true);
  assert.equal(result.proposal.draft, 'synthetic private draft');
  assert.equal(JSON.stringify(f.persisted.value).includes('synthetic private draft'), false);
  assert.equal(JSON.stringify(f.persisted.value).includes('synthetic topic'), false);
  assert.equal((await controller.validateAcceptedProposal(result.proposal, event, { ports: f.ports })).status, 'claimed');
  assert.equal((await controller.validateAcceptedProposal(result.proposal, event, { ports: f.ports })).reason,
    'ineligible-proposal');
});

test('wait registers a stable reconsideration once, recovers after restart, then stops its chain', async () => {
  const f = fixture({ decision: (context, count) => f.proposal(context.triggerEvent.eventId, {
    proposalId: `wait-${count}`, decision: 'wait', suggestedAt: new Date(start + 60_000).toISOString(),
  }) });
  const firstController = f.create();
  const initial = await firstController.handleEvent(f.event('wait-trigger'), { ports: f.ports });
  assert.equal(initial.scheduled, true);
  assert.equal(f.schedules.length, 1);
  assert.equal((await firstController.recover({ ports: f.ports })).restored, 1);
  assert.equal(f.schedules.length, 1);
  const restarted = f.create();
  assert.equal((await restarted.recover({ ports: f.ports })).restored, 1);
  assert.equal(f.schedules.length, 2);
  const reconsider = f.schedules[0].event;
  assert.equal((await restarted.handleEvent(reconsider, { ports: f.ports })).reason, 'not-due');
  f.setTime(new Date(start + 60_000).toISOString());
  f.setDecision((context, count) => f.proposal(context.triggerEvent.eventId, {
    proposalId: `resumed-${count}`, decision: 'wait',
    suggestedAt: new Date(start + 120_000).toISOString(),
  }));
  const resumed = await restarted.handleEvent(reconsider, { ports: f.ports });
  assert.equal(resumed.accepted, true);
  assert.equal(resumed.reason, 'reconsider-chain-stopped');
  assert.equal(f.schedules.length, 2);
  assert.equal((await restarted.handleEvent(reconsider, { ports: f.ports })).reason, 'duplicate-event');
});

test('new message cancels an accepted proposal and budget or refusal gates prevent model calls', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId,
    { decision: 'speak', topic: 'synthetic topic', draft: 'synthetic draft' }) });
  const controller = f.create();
  assert.equal((await controller.handleEvent(f.event('old-trigger'), { ports: f.ports })).accepted, true);
  const message = { ...f.event('new-message', 'message', { text: 'synthetic inbound' }), subjectId, window };
  assert.equal((await controller.handleEvent(message, { ports: f.ports })).accepted, true);
  assert.equal(f.persisted.value.proposals[0].status, 'invalidated');
  const calls = f.calls.length;
  f.setAllowed(false);
  assert.equal((await controller.handleEvent(f.event('blocked-trigger'), { ports: f.ports })).reason, 'contact-blocked');
  f.setAllowed(true);
  f.setBudget(false);
  assert.equal((await controller.handleEvent(f.event('budget-trigger'), { ports: f.ports })).reason, 'decision-budget');
  assert.equal(f.calls.length, calls);
});

test('queue saturation returns an observable wait and cancellation aborts in-flight model work', async () => {
  const f = fixture({ maxPending: 1, decision: (context) => f.proposal(context.triggerEvent.eventId) });
  const controller = f.create();
  f.hold();
  const first = controller.handleEvent(f.event('held-trigger'), { ports: f.ports });
  await new Promise((resolve) => setImmediate(resolve));
  const overBudget = await controller.handleEvent(f.event('queued-trigger'), { ports: f.ports });
  assert.equal(overBudget.reason, 'queue-budget');
  f.unblock();
  await first;
  assert.equal(f.calls[0].signal.aborted, false);

  const g = fixture({ decision: (context) => g.proposal(context.triggerEvent.eventId) });
  const concurrent = g.create();
  g.hold();
  const pending = concurrent.handleEvent(g.event('cancel-me'), { ports: g.ports });
  await new Promise((resolve) => setImmediate(resolve));
  const message = { ...g.event('cancel-message', 'message', { text: 'synthetic new message' }), subjectId, window };
  const cancelled = concurrent.handleEvent(message, { ports: g.ports });
  assert.equal(g.calls[0].signal.aborted, true);
  g.unblock();
  assert.equal((await pending).reason, 'superseded');
  assert.equal((await cancelled).accepted, true);
});

test('reconsideration is invalidated when control version changes or contact becomes disallowed', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId, {
    decision: 'wait', suggestedAt: new Date(start + 60_000).toISOString(),
  }) });
  const controller = f.create();
  await controller.handleEvent(f.event('scheduled-trigger'), { ports: f.ports });
  f.setControlVersion('control-2');
  assert.equal((await controller.recover({ ports: f.ports })).restored, 0);
  assert.equal(f.persisted.value.proposals[0].status, 'invalidated');
  assert.equal(f.cancellations.length, 1);
});

test('invalid options and unavailable stores fail closed without invoking the model', async () => {
  const f = fixture();
  for (const overrides of [{ hostId: '' }, { maxPending: 0 }, { maxRecords: 4097 }]) {
    assert.throws(() => f.create(overrides), /invalid-controller-options/);
  }
  for (const store of [undefined, { load: async () => null }]) {
    const outcome = await f.create({ store }).handleEvent(f.event('missing-store'), { ports: f.ports });
    assert.equal(outcome.reason, 'controller-unavailable');
    assert.equal(outcome.status, 'waiting');
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.persisted.value, null);
});

test('persistent state capacity returns waiting without evicting deduplication records', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId) });
  const controller = f.create({ maxRecords: 1 });
  assert.equal((await controller.handleEvent(f.event('capacity-first'), { ports: f.ports })).accepted, true);
  const before = structuredClone(f.persisted.value);
  const outcome = await controller.handleEvent(f.event('capacity-second'), { ports: f.ports });
  assert.equal(outcome.reason, 'state-budget');
  assert.equal(outcome.status, 'waiting');
  assert.deepEqual(f.persisted.value, before);
  assert.equal(f.calls.length, 1);
});

test('unrecognized or materially stale reconsiderations do not invoke another decision', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId, {
    decision: 'wait', suggestedAt: new Date(start + 60_000).toISOString(),
  }) });
  const controller = f.create();
  await controller.handleEvent(f.event('stale-timer-origin'), { ports: f.ports });
  const timer = structuredClone(f.schedules[0].event);
  assert.equal((await controller.handleEvent({ ...timer, eventId: 'unknown-timer' },
    { ports: f.ports })).reason, 'stale-reconsider');
  f.ports.readPersonaContext = async () => ({ version: 'persona-2',
    personaReference: 'synthetic updated persona', references: [] });
  f.setTime(new Date(start + 60_000).toISOString());
  assert.equal((await controller.handleEvent(timer, { ports: f.ports })).reason, 'stale-reconsider');
  assert.equal(f.calls.length, 1);
});

test('expired scheduled and freshly generated proposals cannot become eligible', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId, {
    decision: 'wait', suggestedAt: new Date(start + 60_000).toISOString(),
    expiresAt: new Date(start + 90_000).toISOString(),
  }) });
  const controller = f.create();
  await controller.handleEvent(f.event('expiring-wait'), { ports: f.ports });
  f.setTime(new Date(start + 120_000).toISOString());
  assert.equal((await controller.handleEvent(f.schedules[0].event, { ports: f.ports })).reason, 'expired');
  assert.equal(f.persisted.value.proposals[0].status, 'invalidated');
  assert.equal(f.cancellations.length, 1);
  assert.equal(f.calls.length, 1);
  for (const times of [
    { generatedAt: new Date(start + 1_000).toISOString() },
    { generatedAt: new Date(start - 2_000).toISOString(), expiresAt: new Date(start - 1_000).toISOString() },
  ]) {
    const g = fixture({ decision: (context) => g.proposal(context.triggerEvent.eventId, times) });
    assert.equal((await g.create().handleEvent(g.event('expired-result'), { ports: g.ports })).reason, 'expired');
    assert.equal(g.persisted.value.proposals.length, 0);
    assert.equal(g.ledgerEvents.length, 0);
  }
});

test('claim rechecks version, refusal and expiry and rejects tampering or cross-user proposals', async () => {
  for (const change of ['version', 'refusal', 'expiry']) {
    const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId, {
      decision: 'speak', topic: 'synthetic topic', draft: 'synthetic draft',
      expiresAt: new Date(start + 60_000).toISOString(),
    }) });
    const controller = f.create();
    const event = f.event(`claim-${change}`);
    const accepted = await controller.handleEvent(event, { ports: f.ports });
    assert.equal(accepted.accepted, true);
    assert.equal((await controller.validateAcceptedProposal({ ...accepted.proposal, draft: 'altered' },
      event, { ports: f.ports })).reason, 'ineligible-proposal');
    assert.equal((await controller.validateAcceptedProposal(accepted.proposal,
      { ...event, subjectId: 'other-synthetic-subject' }, { ports: f.ports })).reason, 'ineligible-proposal');
    if (change === 'version') f.setControlVersion('control-2');
    if (change === 'refusal') f.setAllowed(false);
    if (change === 'expiry') f.setTime(new Date(start + 60_000).toISOString());
    const outcome = await controller.validateAcceptedProposal(accepted.proposal, event, { ports: f.ports });
    assert.equal(outcome.reason, 'stale-context', change);
    assert.equal(outcome.eligible, false);
    assert.equal(f.persisted.value.proposals[0].status, 'invalidated');
  }
});

test('new inbound during append or scheduler registration revokes the prepared proposal', async () => {
  for (const phase of ['append', 'schedule']) {
    const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId, {
      decision: 'wait', suggestedAt: new Date(start + 60_000).toISOString(),
    }) });
    const controller = f.create();
    let inbound;
    const interrupt = () => {
      if (!inbound) inbound = controller.handleEvent(f.event(`interrupt-${phase}`, 'message',
        { text: 'synthetic interruption' }), { ports: f.ports });
    };
    if (phase === 'append') {
      const append = f.ledger.append;
      f.ledger.append = async (entry) => { await append(entry); interrupt(); };
    } else {
      const schedule = f.ports.scheduleReconsider;
      f.ports.scheduleReconsider = async (entry) => { await schedule(entry); interrupt(); return true; };
    }
    const outcome = await controller.handleEvent(f.event(`preparing-${phase}`), { ports: f.ports });
    assert.equal(outcome.reason, 'superseded', phase);
    assert.equal(outcome.eligible, false);
    assert.equal(f.persisted.value.proposals[0].status, 'invalidated');
    assert.equal(f.cancellations.length, 1);
    assert.equal((await inbound).accepted, true);
  }
});

test('new inbound during claim persistence revokes execution even after claim was saved', async () => {
  const f = fixture({ decision: (context) => f.proposal(context.triggerEvent.eventId, {
    decision: 'speak', topic: 'synthetic topic', draft: 'synthetic draft',
  }) });
  const controller = f.create();
  const event = f.event('claim-race');
  const accepted = await controller.handleEvent(event, { ports: f.ports });
  const save = f.store.save;
  let inbound;
  f.store.save = async (state, options) => {
    const saved = await save(state, options);
    if (!inbound && state.proposals.some((entry) => entry.status === 'claimed')) {
      inbound = controller.handleEvent(f.event('claim-interruption', 'message',
        { text: 'synthetic interruption' }), { ports: f.ports });
    }
    return saved;
  };
  const outcome = await controller.validateAcceptedProposal(accepted.proposal, event, { ports: f.ports });
  assert.equal(outcome.reason, 'superseded');
  assert.equal(outcome.eligible, false);
  assert.equal(f.persisted.value.proposals[0].status, 'invalidated');
  assert.equal((await inbound).accepted, true);
});
