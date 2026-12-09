import assert from 'node:assert/strict';
import test from 'node:test';
import { Brain } from '../src/brain.js';
import { createRuntimeProvider } from '../src/model/runtime-provider.js';
import { executeAcceptedProposal } from '../src/autonomy/delivery-coordinator.js';

const now = '2026-11-29T06:00:00.000Z';
const origin = { channel: 'qq', conversationKey: 'fixture-qq' };
const recent = { channel: 'web', conversationKey: 'fixture-web' };
const subjectId = 'fixture-subject';
const text = 'Synthetic topic';

function route(window, overrides = {}) {
  return { window, subjectId, accountId: `account-${window.channel}`, bound: true, allowed: true,
    available: true, lastActiveAt: now, ...overrides };
}

function fixture(kind = 'topic-ready') {
  const context = {
    contextId: 'fixture-context', contextVersion: 'fixture-version', now,
    triggerEvent: { schemaVersion: 1, eventId: 'fixture-event', kind, subjectId, window: origin,
      receivedAt: now, payload: kind === 'message' ? { text: 'Synthetic inbound' } : {} },
    personaVersion: 'fixture-persona', personaReference: 'fixture-reference', emotion: { status: 'unavailable' },
    relationship: {}, windowHistory: [], sharedMemory: [], topics: [], lifecycle: { status: 'awake' },
    capabilities: { mayContact: true }, budget: {},
  };
  const proposal = {
    proposalId: 'fixture-proposal', triggerEventId: context.triggerEvent.eventId,
    basedOnContextVersion: context.contextVersion, decision: 'speak', generatedAt: now,
    reasonCode: 'fixture.reason', topic: 'Synthetic clouds',
  };
  const control = {
    contextVersion: context.contextVersion, accepted: true, allowed: true,
    windows: [route(origin, { lastActiveAt: '2026-11-28T06:00:00.000Z' }), route(recent)],
  };
  let persisted;
  const openStore = () => ({
    async load() { return structuredClone(persisted); },
    async save(state, { expectedRevision }) {
      if ((persisted?.revision ?? 0) !== expectedRevision) return false;
      persisted = structuredClone(state);
      return true;
    },
  });
  const sends = [];
  const generations = [];
  const events = new Map();
  const facts = new Map();
  const hooks = {
    send: () => ({ ok: true, messageId: 'fixture-message' }),
    generate: () => ({ text }),
  };
  const send = (channel) => async (request) => {
    sends.push({ channel, ...request });
    return hooks.send(request);
  };
  const ports = {
    hostId: 'fixture-host', clock: () => Date.parse(now), store: openStore(),
    readControlState: async () => structuredClone(control),
    generate: async (input) => { generations.push(input); return hooks.generate(input); },
    channels: { qq: { send: send('qq') }, web: { send: send('web') } },
    ledger: { append: async (event) => {
      if (events.has(event.eventId)) assert.deepEqual(events.get(event.eventId), event);
      events.set(event.eventId, event);
    } },
    commitDelivered: async (fact) => { facts.set(fact.idempotencyKey, fact); },
  };
  return { proposal, context, control, ports, hooks, sends, generations, events, facts, openStore,
    execute: (changes) => executeAcceptedProposal({ ...proposal, ...changes }, context, ports) };
}

function assertNoDelivery(fixture, receipt, reason) {
  assert.equal(receipt.status, 'skipped');
  assert.equal(receipt.reason, reason);
  assert.deepEqual(receipt.delivery.receipts, []);
  assert.deepEqual(fixture.sends, []);
  assert.equal(fixture.events.size, 0);
  assert.equal(fixture.facts.size, 0);
}

function statuses(receipt) {
  return receipt.delivery.receipts.map(({ status }) => status);
}

test('wait and silence never generate or send, even with a reusable draft', async () => {
  for (const decision of ['wait', 'silence']) {
    const setup = fixture();
    setup.ports.reuseDraft = true;
    const receipt = await setup.execute({ decision, draft: text });
    assertNoDelivery(setup, receipt, decision);
    assert.equal(receipt.generation, 'not-started');
    assert.deepEqual(setup.generations, []);
    assert.deepEqual(await setup.execute({ decision, draft: text }), receipt);
  }
});

test('empty, silent, unavailable, and invalid generation have explicit terminal receipts', async () => {
  for (const [generate, generation, reason] of [
    [() => ({ text: ' \n' }), 'empty', 'empty'],
    [() => ({ text, silent: true }), 'silent', 'silent'],
    [() => ({ text: 7 }), 'failed', 'generation-failed'],
    [() => { throw new Error('synthetic model outage'); }, 'failed', 'generation-failed'],
    [undefined, 'failed', 'generation-failed'],
  ]) {
    const setup = fixture();
    if (generate) setup.hooks.generate = generate;
    else delete setup.ports.generate;
    const receipt = await setup.execute();
    assertNoDelivery(setup, receipt, reason);
    assert.equal(receipt.generation, generation);
  }
});

test('a valid opted-in draft bypasses generation; altered segmentation never reaches transport', async () => {
  const setup = fixture();
  setup.ports.reuseDraft = true;
  const receipt = await setup.execute({ draft: 'Synthetic draft' });
  assert.equal(receipt.status, 'sent');
  assert.equal(receipt.verifiedDeliveredText, 'Synthetic draft');
  assert.equal(setup.sends[0].text, 'Synthetic draft');
  assert.deepEqual(setup.generations, []);

  const altered = fixture();
  altered.ports.splitText = () => ['Altered content'];
  assertNoDelivery(altered, await altered.execute(), 'invalid-parts');
});

test('generation completing after a new inbound, deletion, refusal, or abort cannot send', async () => {
  for (const [change, reason] of [
    [(setup) => { setup.control.contextVersion = 'new-inbound-version'; }, 'stale-context'],
    [(setup) => { setup.control.accepted = false; }, 'contact-denied'],
    [(setup) => { setup.control.windows[0].allowed = false; }, 'contact-denied'],
    [(_setup, controller) => controller.abort(), 'cancelled'],
  ]) {
    const setup = fixture();
    const controller = new AbortController();
    const entered = Promise.withResolvers();
    const model = Promise.withResolvers();
    setup.ports.signal = controller.signal;
    setup.hooks.generate = (input) => { entered.resolve(input); return model.promise; };
    const pending = setup.execute();
    assert.equal((await entered.promise).signal, controller.signal);
    assert.deepEqual(setup.sends, []);
    change(setup, controller);
    model.resolve({ text });
    const receipt = await pending;
    assert.equal(receipt.generation, 'generated');
    assertNoDelivery(setup, receipt, reason);
  }
});

test('a version change after saving send intent still prevents the transport call', async () => {
  const setup = fixture();
  const store = setup.ports.store;
  let intentWrites = 0;
  setup.ports.store = { ...store, async save(state, metadata) {
    const saved = await store.save(state, metadata);
    if (state.parts.some((part) => part.status === 'sending')) {
      intentWrites += 1;
      setup.control.contextVersion = 'deleted-source-version';
    }
    return saved;
  } };
  const receipt = await setup.execute();
  assert.equal(intentWrites, 1);
  assert.equal(receipt.status, 'skipped');
  assert.equal(receipt.reason, 'stale-context');
  assert.deepEqual(statuses(receipt), ['skipped']);
  assert.equal(receipt.delivery.receipts[0].reason, 'stale-context');
  assert.deepEqual(setup.sends, []);
  assert.equal(setup.facts.size, 0);
});

test('reply stays in its source window; autonomous delivery selects one eligible recent window', async () => {
  for (const [kind, expected] of [['message', origin], ['topic-ready', recent]]) {
    const setup = fixture(kind);
    setup.ports.signal = new AbortController().signal;
    setup.control.windows.push(route({ ...recent, conversationKey: 'other-subject' }, {
      subjectId: 'unrelated', lastActiveAt: '2026-11-29T07:00:00.000Z',
    }));
    const receipt = await setup.execute();
    assert.equal(receipt.status, 'sent');
    assert.deepEqual(receipt.targetWindow, expected);
    assert.equal(setup.sends.length, 1);
    assert.deepEqual(setup.sends[0].window, expected);
    assert.equal(setup.sends[0].channel, expected.channel);
    assert.equal(setup.sends[0].accountId, `account-${expected.channel}`);
    assert.equal(setup.sends[0].signal, setup.ports.signal);
  }
});

test('missing bindings, unavailable routes, and refusal cannot fall back to an unauthorized window', async () => {
  for (const [kind, change, reason] of [
    ['topic-ready', (setup) => setup.control.windows.forEach((entry) => { entry.bound = false; }), 'window-unavailable'],
    ['topic-ready', (setup) => setup.control.windows.forEach((entry) => { entry.accountId = ''; }), 'window-unavailable'],
    ['topic-ready', (setup) => { setup.control.windows[0].allowed = false; }, 'contact-denied'],
    ['message', (setup) => { setup.control.windows[0].available = false; }, 'window-unavailable'],
    ['message', (setup) => { delete setup.ports.channels.qq; }, 'window-unavailable'],
    ['message', (setup) => { setup.control.allowed = false; }, 'contact-denied'],
    ['message', (setup) => { setup.ports.readControlState = () => { throw new Error('offline control'); }; }, 'control-unavailable'],
  ]) {
    const setup = fixture(kind);
    change(setup);
    assertNoDelivery(setup, await setup.execute(), reason);
    assert.deepEqual(setup.generations, []);
  }
});

test('stale, expired, and invalid execution inputs cannot reach generation or transport', async () => {
  const setup = fixture();
  await assert.rejects(setup.execute({ decision: 'invalid' }), { code: 'invalid-input' });
  await assert.rejects(setup.execute({ basedOnContextVersion: 'old-version' }), { code: 'stale-proposal' });
  await assert.rejects(executeAcceptedProposal(setup.proposal, setup.context), { code: 'execution-store-unavailable' });
  await assert.rejects(executeAcceptedProposal(setup.proposal, setup.context, { ...setup.ports, mode: 'broadcast' }),
    { code: 'invalid-mode' });
  assertNoDelivery(setup, await setup.execute({ expiresAt: now }), 'expired');
  assert.deepEqual(setup.generations, []);
});

test('replacing the selected account during segmentation cannot switch routes', async () => {
  const setup = fixture();
  setup.ports.splitText = (body) => {
    setup.control.windows[1].accountId = 'rebound-account';
    return [body];
  };
  const receipt = await setup.execute();
  assert.equal(receipt.reason, 'window-unavailable');
  assert.deepEqual(receipt.targetWindow, recent);
  assert.deepEqual(statuses(receipt), ['skipped']);
  assert.deepEqual(setup.sends, []);
  assert.equal(setup.facts.size, 0);
});

test('receipt status preserves evidence and only confirmed text becomes a memory fact', async () => {
  for (const [transport, expected, messageId] of [
    [{ status: 'sent', messageId: 'explicit-id' }, 'sent', 'explicit-id'],
    [{ ok: true, messageId: 'raw-id' }, 'sent', 'raw-id'],
    [{ status: 'sent' }, 'accepted', ''],
    [{ status: 'accepted', messageId: 'unverified-id' }, 'accepted', ''],
    [{ ok: true }, 'accepted', ''],
    [{ status: 'failed' }, 'failed', ''],
    [{ status: 'unknown' }, 'unknown', ''],
    [{ status: 'skipped' }, 'skipped', ''],
  ]) {
    const setup = fixture();
    setup.hooks.send = () => transport;
    const receipt = await setup.execute();
    assert.equal(receipt.status, expected);
    assert.deepEqual(statuses(receipt), [expected]);
    assert.equal(receipt.delivery.receipts[0].messageId, messageId);
    assert.equal(receipt.verifiedDeliveredText, messageId ? text : '');
    const eventId = `${receipt.executionId}:0`;
    assert.deepEqual([...setup.events.values()], [{ schemaVersion: 1, hostId: 'fixture-host',
      eventId, kind: 'delivery-result', occurredAt: now, subjectId, window: recent,
      sourceRefs: ['fixture-event', 'fixture-proposal'], status: expected }]);
    assert.deepEqual([...setup.facts.values()], messageId ? [{ hostId: 'fixture-host',
      idempotencyKey: eventId, subjectId, window: recent, text, messageId, occurredAt: now,
      sourceRefs: [eventId], basedOnContextVersion: 'fixture-version' }] : []);
    assert.deepEqual(await setup.execute(), receipt);
    assert.equal(setup.sends.length, 1);
  }
});

test('a disconnect after confirmed and accepted parts stops the tail and cannot auto-resend', async () => {
  const setup = fixture();
  setup.hooks.generate = () => ({ text: 'one two three four' });
  setup.ports.splitText = () => ['one', 'two', 'three', 'four'];
  setup.hooks.send = ({ text }) => {
    if (text === 'three') throw Object.assign(new Error('synthetic disconnect'), { code: 'ECONNRESET' });
    return text === 'one' ? { ok: true, messageId: 'first-id' } : { ok: true };
  };
  const receipt = await setup.execute();
  assert.equal(receipt.status, 'partial');
  assert.equal(receipt.delivery.ok, false);
  assert.deepEqual(statuses(receipt), ['sent', 'accepted', 'unknown', 'skipped']);
  assert.equal(receipt.verifiedDeliveredText, 'one');
  assert.deepEqual([...setup.facts.values()].map((fact) => fact.text), ['one']);
  assert.deepEqual(setup.sends.map(({ text }) => text), ['one', 'two', 'three']);
  assert.deepEqual([...setup.events.values()].map(({ status }) => status), statuses(receipt));
  setup.ports.store = setup.openStore();
  assert.deepEqual(await setup.execute(), receipt);
  assert.equal(setup.sends.length, 3);
});

test('abort during the first send preserves its receipt and skips the unsent part', async () => {
  const setup = fixture();
  const controller = new AbortController();
  setup.ports.signal = controller.signal;
  setup.ports.splitText = () => ['Synthetic', 'topic'];
  setup.hooks.send = () => {
    controller.abort();
    return { ok: true, messageId: 'confirmed-before-cancel' };
  };
  const receipt = await setup.execute();
  assert.equal(receipt.status, 'partial');
  assert.equal(receipt.reason, 'cancelled');
  assert.deepEqual(statuses(receipt), ['sent', 'skipped']);
  assert.equal(receipt.verifiedDeliveredText, 'Synthetic');
  assert.equal(setup.sends.length, 1);
  assert.equal(setup.facts.size, 0);
  assert.deepEqual(await setup.execute(), receipt);
});

test('restart after losing a send result preserves prior success and marks the interrupted part unknown', async () => {
  const setup = fixture();
  const interruption = new Error('synthetic store interruption');
  const store = setup.ports.store;
  setup.hooks.generate = () => ({ text: 'one two three' });
  setup.ports.splitText = () => ['one', 'two', 'three'];
  setup.ports.store = { ...store, async save(state, metadata) {
    if (state.parts[1]?.status === 'sent') throw interruption;
    return store.save(state, metadata);
  } };
  await assert.rejects(setup.execute(), interruption);
  assert.deepEqual(setup.sends.map(({ text }) => text), ['one', 'two']);
  assert.equal(setup.facts.size, 0);
  setup.ports.store = setup.openStore();
  const recovered = await setup.execute();
  assert.equal(recovered.reason, 'interrupted-send');
  assert.equal(recovered.status, 'partial');
  assert.deepEqual(statuses(recovered), ['sent', 'unknown', 'skipped']);
  assert.equal(recovered.verifiedDeliveredText, 'one');
  assert.deepEqual([...setup.facts.values()].map(({ text }) => text), ['one']);
  assert.deepEqual(await setup.execute(), recovered);
  assert.equal(setup.generations.length, 1);
  assert.equal(setup.sends.length, 2);
});

test('parallel and replayed executions share a receipt; a conflicting proposal cannot reuse the id', async () => {
  const setup = fixture();
  const [first, second] = await Promise.all([setup.execute(), setup.execute()]);
  assert.deepEqual(first, second);
  assert.equal(setup.generations.length, 1);
  assert.deepEqual(setup.sends.map(({ idempotencyKey }) => idempotencyKey), [`${first.executionId}:0`]);
  assert.equal(setup.facts.size, 1);
  await assert.rejects(setup.execute({ topic: 'Conflicting input' }), { code: 'execution-conflict' });
});

test('independent store handles cannot both claim the same execution revision', async () => {
  const setup = fixture();
  const bothLoaded = Promise.withResolvers();
  let loads = 0;
  function handle() {
    const store = setup.openStore();
    return { ...store, async load() {
      const state = await store.load();
      loads += 1;
      if (loads === 2) bothLoaded.resolve();
      await bothLoaded.promise;
      return state;
    } };
  }
  const results = await Promise.allSettled([handle(), handle()].map((store) =>
    executeAcceptedProposal(setup.proposal, setup.context, { ...setup.ports, store })));
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(({ status }) => status === 'fulfilled').value.status, 'sent');
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'execution-conflict');
  assert.equal(setup.generations.length, 1);
  assert.equal(setup.sends.length, 1);
});

test('a concurrent executor cannot replace a live send with an interrupted-send receipt', async () => {
  const setup = fixture();
  const sendStarted = Promise.withResolvers();
  const transportReceipt = Promise.withResolvers();
  setup.hooks.send = () => {
    sendStarted.resolve();
    return transportReceipt.promise;
  };
  const owner = setup.execute();
  await sendStarted.promise;
  const replayPorts = { ...setup.ports, store: setup.openStore() };
  const activeState = await replayPorts.store.load();
  const contender = executeAcceptedProposal(setup.proposal, setup.context, replayPorts);
  const settled = Promise.allSettled([owner, contender]);
  const observation = await contender;
  const afterObservation = await replayPorts.store.load();
  const factsBeforeConfirmation = [...setup.facts.values()];
  transportReceipt.resolve({ status: 'sent', messageId: 'live-confirmed-id' });
  const [ownerResult, contenderResult] = await settled;
  assert.equal(observation.status, 'unknown');
  assert.equal(observation.reason, 'interrupted-send');
  assert.equal(observation.verifiedDeliveredText, '');
  assert.deepEqual(factsBeforeConfirmation, []);
  assert.deepEqual(afterObservation, activeState);
  assert.equal(ownerResult.status, 'fulfilled');
  assert.equal(contenderResult.status, 'fulfilled');
  assert.equal(ownerResult.value.status, 'sent');
  const saved = await executeAcceptedProposal(setup.proposal, setup.context, replayPorts);
  assert.deepEqual(saved, ownerResult.value);
  assert.equal(setup.sends.length, 1);
  assert.equal(setup.generations.length, 1);
  assert.equal(setup.events.size, 1);
  assert.equal(setup.facts.size, 1);
  assert.equal(saved.status, 'sent', `live confirmation replaced by ${saved.reason}; owner ${ownerResult.status}`);
  assert.equal(saved.delivery.receipts[0].messageId, 'live-confirmed-id');
  assert.equal(saved.verifiedDeliveredText, text);
  assert.equal([...setup.facts.values()][0]?.messageId, 'live-confirmed-id');
});

test('failed memory commit replays a stable fact key without sending or duplicating interaction events', async () => {
  const setup = fixture();
  const keys = [];
  const commit = setup.ports.commitDelivered;
  setup.ports.commitDelivered = async (fact) => {
    keys.push(fact.idempotencyKey);
    return keys.length === 1 ? false : commit(fact);
  };
  const first = await setup.execute();
  assert.equal(first.status, 'sent');
  assert.equal(first.facts, 'pending');
  assert.equal(setup.facts.size, 0);
  setup.ports.store = setup.openStore();
  const replay = await setup.execute();
  assert.deepEqual(replay, { ...first, facts: 'committed' });
  assert.deepEqual(await setup.execute(), replay);
  assert.deepEqual(keys, Array(2).fill(`${first.executionId}:0`));
  assert.equal(setup.sends.length, 1);
  assert.equal(setup.events.size, 1);
  assert.equal(setup.facts.get(keys[0]).text, text);
});

test('real Brain generation reaches transport with record disabled and no model tools', async (t) => {
  const setup = fixture('message');
  const requests = [];
  const memoryWrites = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Brain synthetic reply' } }] });
  });
  delete setup.ports.generate;
  setup.ports.brain = new Brain({
    apiKey: 'fixture-credential', baseUrl: 'https://brain.example.invalid/v1',
    role: { build: () => 'Synthetic persona' },
    memory: { renderPerson: () => '', renderRecent: () => '',
      logTurn: () => memoryWrites.push('logTurn'), touch: () => memoryWrites.push('touch') },
  });
  const receipt = await setup.execute();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tools, undefined);
  assert.ok(requests[0].messages.some(({ content }) => content.includes('Synthetic clouds')));
  assert.deepEqual(memoryWrites, []);
  assert.equal(receipt.status, 'sent');
  assert.equal(receipt.verifiedDeliveredText, 'Brain synthetic reply');
  assert.equal(setup.sends[0].text, 'Brain synthetic reply');
  assert.equal([...setup.facts.values()][0].text, 'Brain synthetic reply');
});

test('real F05 provider validates structured generation, including silent and malformed output', async () => {
  for (const [output, generation] of [
    [JSON.stringify({ text: 'F05 synthetic reply', silent: false }), 'generated'],
    [JSON.stringify({ text: 'F05 silent text', silent: true }), 'silent'],
    ['{malformed', 'failed'],
  ]) {
    const setup = fixture();
    const requests = [];
    delete setup.ports.generate;
    setup.ports.provider = createRuntimeProvider({
      apiKey: 'fixture-credential', baseUrl: 'https://f05.example.invalid/v1', model: 'fixture-model',
    }, {
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: output } }] });
      },
    });
    const receipt = await setup.execute();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].max_tokens, 1024);
    const payload = JSON.parse(requests[0].messages.find(({ role }) => role === 'user').content);
    assert.deepEqual(payload.window, recent);
    assert.equal(payload.proposal.topic, 'Synthetic clouds');
    assert.equal(receipt.generation, generation);
    if (generation === 'generated') {
      assert.equal(receipt.status, 'sent');
      assert.equal(receipt.verifiedDeliveredText, 'F05 synthetic reply');
    } else {
      assertNoDelivery(setup, receipt, generation === 'silent' ? 'silent' : 'generation-failed');
    }
  }
});
