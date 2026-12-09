import { createHash } from 'node:crypto';
import { buildDecisionContext } from './context-builder.js';
import { normalizeEvent, normalizeProposal } from './contracts.js';

function digest(value) {
  const canonical = (item) => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === 'object'
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])])) : item;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function result(reason, status = 'rejected') {
  return { accepted: false, eligible: false, status, reason };
}

function identity(hostId, event) {
  return { hostId, subjectId: event.subjectId, window: event.window };
}

function scopeKey(event) {
  return digest([event.subjectId, event.window]);
}

function materialVersion(context, control) {
  const { contextId, contextVersion, now, triggerEvent, budget, ...material } = context;
  return digest({ material, version: control.version });
}

function metadata(proposal) {
  const { draft, topic, ...value } = proposal;
  return value;
}

export function createAutonomyController({ hostId, ledger, decisionProvider, store,
  clock = Date.now, maxPending = 32, maxRecords = 512 } = {}) {
  if (typeof hostId !== 'string' || !hostId.trim() || hostId.length > 512
    || !Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 128
    || !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 4096) {
    throw new TypeError('invalid-controller-options');
  }
  let tail = Promise.resolve();
  let pending = 0;
  const queued = new Set();
  const inFlight = new Map();
  const registered = new Set();

  function enqueue(event, operation, invalidates = false) {
    if (invalidates && event.kind !== 'reconsider') {
      for (const token of queued) {
        if (token.subjectId === event.subjectId) {
          token.revoked = true;
          token.abort.abort();
        }
      }
    }
    if (pending >= maxPending) return Promise.resolve(result('queue-budget', 'waiting'));
    pending += 1;
    const token = { subjectId: event.subjectId, revoked: false, abort: new AbortController() };
    queued.add(token);
    const task = tail.then(async () => {
      try { return await operation(token); }
      catch { return result('controller-unavailable', 'waiting'); }
      finally { queued.delete(token); pending -= 1; }
    });
    tail = task.then(() => undefined);
    return task;
  }

  function now() {
    return new Date(clock()).toISOString();
  }

  async function load() {
    if (typeof store?.load !== 'function' || typeof store?.save !== 'function') {
      throw new Error('state-unavailable');
    }
    const loaded = await store.load({ hostId });
    if (loaded == null) return { schemaVersion: 1, hostId, revision: 0, events: [], scopes: [], proposals: [] };
    const state = JSON.parse(JSON.stringify(loaded));
    if (state.schemaVersion !== 1 || state.hostId !== hostId || !Number.isSafeInteger(state.revision)
      || state.revision < 0 || !['events', 'scopes', 'proposals'].every((key) => Array.isArray(state[key])
        && state[key].length <= maxRecords)) throw new Error('invalid-state');
    return state;
  }

  async function save(state) {
    const expectedRevision = state.revision;
    state.revision += 1;
    const saved = await store.save(JSON.parse(JSON.stringify(state)), { hostId, expectedRevision });
    if (saved === false) throw new Error('state-conflict');
  }

  async function control(event, ports) {
    if (typeof ports?.readControlState !== 'function') throw new Error('control-unavailable');
    const value = await ports.readControlState(identity(hostId, event));
    if (!value || !['string', 'number'].includes(typeof value.version)
      || typeof value.allowed !== 'boolean') throw new Error('invalid-control-state');
    return value;
  }

  async function context(event, ports, gate) {
    if (typeof ledger?.readSnapshot !== 'function') throw new Error('ledger-unavailable');
    return buildDecisionContext({ ...gate.contextInput, hostId, triggerEvent: event, now: now(),
      sourceVersion: gate.version }, { ...ports,
      readInteractionState: async (query) => {
        const snapshot = await ledger.readSnapshot(identity(hostId, query));
        const events = snapshot.events.filter((entry) => !['proposal', 'generated'].includes(entry.kind));
        return { ...snapshot, events, version: digest([events, snapshot.contacts, snapshot.hypotheses]) };
      } });
  }

  async function cancel(state, entry, ports) {
    if (!entry || entry.status === 'invalidated') return;
    entry.status = 'invalidated';
    await save(state);
    if (entry.schedule && typeof ports?.cancelReconsider === 'function') {
      await ports.cancelReconsider({ hostId, key: entry.schedule.key });
    }
  }

  async function register(entry, ports) {
    if (registered.has(entry.schedule.key)) return true;
    if (typeof ports?.scheduleReconsider !== 'function') return false;
    if (await ports.scheduleReconsider(JSON.parse(JSON.stringify(entry.schedule))) === false) return false;
    registered.add(entry.schedule.key);
    return true;
  }

  function current(state, event) {
    return state.proposals.find((entry) => entry.scope === scopeKey(event)
      && ['accepted', 'scheduled'].includes(entry.status));
  }

  async function process(event, ports, token) {
    if (token.revoked) return result('superseded');
    const state = await load();
    const hash = digest(event);
    const previous = state.events.find((entry) => entry.id === event.eventId);
    if (previous) return result(previous.hash === hash ? 'duplicate-event' : 'event-conflict');
    if (state.events.length >= maxRecords || state.proposals.length >= maxRecords) {
      return result('state-budget', 'waiting');
    }
    const gate = await control(event, ports);
    let active = current(state, event);
    const changed = event.kind === 'message' || event.kind === 'user-state' || !gate.allowed
      || (active && active.controlVersion !== gate.version);
    if (changed) {
      for (const entry of state.proposals.filter((item) => item.subjectId === event.subjectId
        && ['accepted', 'scheduled', 'claimed'].includes(item.status))) await cancel(state, entry, ports);
      active = undefined;
    }
    if (!gate.allowed) return result('contact-blocked');
    if (gate.budgetAvailable === false) return result('decision-budget', 'waiting');
    const snapshot = await context(event, ports, gate);
    const fingerprint = materialVersion(snapshot, gate);
    const scope = scopeKey(event);
    let scopeState = state.scopes.find((entry) => entry.key === scope);
    if (!scopeState) {
      if (state.scopes.length >= maxRecords) return result('state-budget', 'waiting');
      scopeState = { key: scope };
      state.scopes.push(scopeState);
    }
    const reconsider = event.kind === 'reconsider';
    if (reconsider) {
      if (!active || active.status !== 'scheduled' || active.proposal.proposalId !== event.payload.proposalId
        || active.schedule.event.eventId !== event.eventId || active.fingerprint !== fingerprint
        || active.proposal.basedOnContextVersion !== event.payload.basedOnContextVersion) {
        return result('stale-reconsider');
      }
      if (Date.parse(event.receivedAt) > Date.parse(now())
        || Date.parse(active.proposal.suggestedAt) > Date.parse(now())) return result('not-due', 'waiting');
      if (active.proposal.expiresAt && Date.parse(active.proposal.expiresAt) <= Date.parse(now())) {
        await cancel(state, active, ports);
        return result('expired');
      }
      active.status = 'consumed';
    } else if (event.kind !== 'message' && scopeState.fingerprint === fingerprint) {
      return result('unchanged-context', 'waiting');
    }
    if (active && !reconsider) await cancel(state, active, ports);
    state.events.push({ id: event.eventId, hash });
    scopeState.fingerprint = fingerprint;
    await save(state);
    if (token.revoked) return result('superseded');
    if (typeof decisionProvider?.decideInteraction !== 'function') return result('decision-unavailable', 'waiting');
    let proposed;
    try { proposed = await decisionProvider.decideInteraction(snapshot, { signal: token.abort.signal }); }
    catch { return result('decision-failed', 'waiting'); }
    if (token.revoked) return result('superseded');
    const normalized = normalizeProposal(proposed);
    if (!normalized.ok) return result('invalid-proposal');
    const proposal = normalized.value;
    if (proposal.triggerEventId !== event.eventId || proposal.basedOnContextVersion !== snapshot.contextVersion
      || (proposed.subjectId !== undefined && proposed.subjectId !== event.subjectId)) return result('stale-proposal');
    if (state.proposals.some((entry) => entry.proposal.proposalId === proposal.proposalId)) return result('duplicate-proposal');
    const time = Date.parse(now());
    if (Date.parse(proposal.generatedAt) > time || (proposal.expiresAt && Date.parse(proposal.expiresAt) <= time)) {
      return result('expired');
    }
    if ((proposal.decision === 'speak' && !proposal.topic?.trim()) || (proposal.suggestedAt
      && (proposal.decision !== 'wait' || Date.parse(proposal.suggestedAt) <= time))) return result('invalid-proposal');
    const latestGate = await control(event, ports);
    const latest = await context(event, ports, latestGate);
    if (token.revoked || !latestGate.allowed || latestGate.version !== gate.version
      || latest.contextVersion !== snapshot.contextVersion) return result('stale-context');
    const entry = { scope, subjectId: event.subjectId, window: event.window, controlVersion: gate.version,
      fingerprint, proposal: metadata(proposal), proposalHash: digest(proposal), status: 'preparing' };
    if (proposal.decision === 'wait' && proposal.suggestedAt && !reconsider) {
      const key = `reconsider:${digest([hostId, event.subjectId, proposal.proposalId])}`;
      entry.schedule = { hostId, key, at: proposal.suggestedAt, event: { schemaVersion: 1,
        eventId: key, kind: 'reconsider', subjectId: event.subjectId, window: event.window,
        receivedAt: proposal.suggestedAt, payload: { proposalId: proposal.proposalId,
          basedOnContextVersion: proposal.basedOnContextVersion } } };
    }
    state.proposals.push(entry);
    await save(state);
    await ledger.append({ schemaVersion: 1, hostId, eventId: proposal.proposalId, kind: 'proposal',
      occurredAt: proposal.generatedAt, subjectId: event.subjectId, window: event.window,
      sourceRefs: [event.eventId] });
    if (token.revoked) {
      await cancel(state, entry, ports);
      return result('superseded');
    }
    entry.status = entry.schedule ? 'scheduled' : 'accepted';
    await save(state);
    const scheduled = entry.schedule ? await register(entry, ports) : false;
    if (token.revoked) {
      await cancel(state, entry, ports);
      return result('superseded');
    }
    return { accepted: true, eligible: proposal.decision === 'speak', status: 'accepted', proposal,
      execution: { ...identity(hostId, event), contextVersion: snapshot.contextVersion },
      scheduled, reason: entry.schedule && !scheduled ? 'scheduler-unavailable'
        : reconsider && proposal.suggestedAt ? 'reconsider-chain-stopped' : 'accepted' };
  }

  return {
    handleEvent(input, { ports } = {}) {
      const normalized = normalizeEvent(input);
      if (!normalized.ok) return Promise.resolve(result('invalid-event'));
      const event = normalized.value;
      const hash = digest(event);
      const existing = inFlight.get(event.eventId);
      if (existing) return existing.hash === hash ? existing.task : Promise.resolve(result('event-conflict'));
      const task = enqueue(event, (token) => process(event, ports, token),
        event.kind === 'message' || event.kind === 'user-state')
        .finally(() => inFlight.delete(event.eventId));
      inFlight.set(event.eventId, { hash, task });
      return task;
    },
    recover({ ports } = {}) {
      return enqueue({}, async () => {
        const state = await load();
        let restored = 0;
        for (const entry of state.proposals.filter((item) => item.status === 'scheduled')) {
          const event = entry.schedule.event;
          const gate = await control(event, ports);
          const snapshot = await context(event, ports, gate);
          if (!gate.allowed || gate.version !== entry.controlVersion
            || materialVersion(snapshot, gate) !== entry.fingerprint
            || (entry.proposal.expiresAt && Date.parse(entry.proposal.expiresAt) <= Date.parse(now()))) {
            await cancel(state, entry, ports);
          } else if (await register(entry, ports)) restored += 1;
        }
        return { status: 'recovered', restored };
      });
    },
    validateAcceptedProposal(input, eventInput, { ports } = {}) {
      const proposal = normalizeProposal(input);
      const event = normalizeEvent(eventInput);
      if (!proposal.ok || !event.ok) return Promise.resolve(result('invalid-proposal'));
      return enqueue(event.value, async (token) => {
        const state = await load();
        const entry = current(state, event.value);
        if (!entry || entry.status !== 'accepted' || proposal.value.decision !== 'speak'
          || digest(proposal.value) !== entry.proposalHash
          || proposal.value.triggerEventId !== event.value.eventId) return result('ineligible-proposal');
        const gate = await control(event.value, ports);
        const snapshot = await context(event.value, ports, gate);
        if (token.revoked || !gate.allowed || gate.version !== entry.controlVersion
          || snapshot.contextVersion !== entry.proposal.basedOnContextVersion
          || (entry.proposal.expiresAt && Date.parse(entry.proposal.expiresAt) <= Date.parse(now()))) {
          await cancel(state, entry, ports);
          return result('stale-context');
        }
        entry.status = 'claimed';
        await save(state);
        if (token.revoked) {
          await cancel(state, entry, ports);
          return result('superseded');
        }
        return { accepted: true, eligible: true, status: 'claimed',
          execution: { ...identity(hostId, event.value), contextVersion: snapshot.contextVersion } };
      });
    },
  };
}
