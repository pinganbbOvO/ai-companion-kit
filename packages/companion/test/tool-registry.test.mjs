import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ToolRegistry,
  TOOL_RISK,
  TOOL_ERROR,
  TOOL_EXECUTION,
  MAX_TOOL_TIMEOUT_MS,
  digestArgs,
  canonicalizeArgs,
} from '../src/tools/registry.js';
import { createConfirmationBroker } from '../src/tools/confirmation.js';
import { createOfflineToolStubs } from '../src/tools/stubs.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_SRC = path.resolve(HERE, '../src/tools');

function confirmedTool(overrides = {}) {
  let calls = 0;
  const tool = {
    name: 'test.confirmed',
    schema: { type: 'object', properties: { value: { type: 'string' } } },
    risk: TOOL_RISK.CONFIRM,
    requiresConfirmation: true,
    timeoutMs: 1000,
    sideEffect: true,
    allowedInScheduled: false,
    async execute(args) {
      calls += 1;
      return { value: args.value };
    },
    ...overrides,
  };
  return { tool, calls: () => calls };
}

test('registry registers valid tools, lists summaries without execute, and rejects duplicates', () => {
  const registry = new ToolRegistry();
  const stubs = createOfflineToolStubs();
  for (const tool of stubs.tools) registry.register(tool);

  const list = registry.list();
  assert.equal(list.length, 3);
  assert.equal(list[0].name, 'offline.echo');
  assert.equal(list[0].risk, TOOL_RISK.READ_ONLY);
  assert.equal('execute' in list[0], false);
  assert.equal(Object.isFrozen(list[0]), true);

  assert.throws(
    () => registry.register(stubs.tools[0]),
    (error) => error.code === TOOL_ERROR.DUPLICATE_TOOL,
  );
});

test('registry rejects malformed descriptors and excessive timeouts', () => {
  const registry = new ToolRegistry();
  const base = {
    name: 'test.valid',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 100,
    execute: async () => ({ ok: true }),
  };
  for (const bad of [
    { ...base, name: 'Bad Name' },
    { ...base, schema: null },
    { ...base, risk: 'root' },
    { ...base, execute: null },
    { ...base, timeoutMs: 0 },
    { ...base, timeoutMs: MAX_TOOL_TIMEOUT_MS + 1 },
  ]) {
    assert.throws(() => registry.register(bad), (error) => error.code === TOOL_ERROR.INVALID_TOOL);
  }
});

test('E-01 unknown tool is rejected and audited without execution', async () => {
  const registry = new ToolRegistry();
  const result = await registry.execute('missing.tool', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.UNKNOWN_TOOL);
  assert.equal(result.audit.outcome, 'error');
  assert.equal(result.audit.code, TOOL_ERROR.UNKNOWN_TOOL);
  assert.equal(registry.audits().length, 1);
});

test('read-only stub executes and audit records digest/count, not argument values', async () => {
  const registry = new ToolRegistry();
  const stubs = createOfflineToolStubs();
  for (const tool of stubs.tools) registry.register(tool);

  const secret = 'secret-value-do-not-log';
  const result = await registry.execute('offline.echo', { text: secret });
  assert.equal(result.ok, true);
  assert.equal(result.result.text, secret);
  assert.equal(result.audit.risk, TOOL_RISK.READ_ONLY);
  assert.equal(result.audit.sideEffect, false);
  assert.equal(result.audit.args.count, 1);
  assert.match(result.audit.args.digest, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(result.audit).includes(secret), false);
});

test('E-05 audit sink and in-memory audit never contain values, body text or raw tool errors', async () => {
  const sink = [];
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.failing',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 100,
    async execute() {
      throw new Error('raw-provider-error-with-secret');
    },
  });

  const result = await registry.execute(
    'test.failing',
    {
      token: 'token-value-do-not-log',
      text: 'private-message-body',
      account: 'account-value-do-not-log',
    },
    { auditSink: { record: (entry) => sink.push(entry) } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.TOOL_ERROR);
  assert.equal(result.error.message, 'tool execution failed');

  const auditText = JSON.stringify([...registry.audits(), ...sink, result.audit]);
  for (const secret of [
    'token-value-do-not-log',
    'private-message-body',
    'account-value-do-not-log',
    'raw-provider-error-with-secret',
  ]) {
    assert.equal(auditText.includes(secret), false);
  }
});

test('invalid arguments are rejected before tool execution', async () => {
  let calls = 0;
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.args',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 100,
    async execute() { calls += 1; return {}; },
  });
  for (const args of [null, [], 'text']) {
    const result = await registry.execute('test.args', args);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, TOOL_ERROR.INVALID_ARGS);
  }
  assert.equal(calls, 0);
});

test('E0 args are strict JSON: binary, non-finite, undefined, functions and cycles are rejected', async () => {
  let calls = 0;
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.capture',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 100,
    async execute(args) { calls += 1; return args; },
  });

  const circular = { value: 1 };
  circular.self = circular;
  const accessor = {};
  Object.defineProperty(accessor, 'value', { enumerable: true, get: () => 1 });
  const sparse = [1, , 3];
  const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
  const cases = [
    ['buffer', { value: Buffer.from('ab') }],
    ['typed-array', { value: new Uint8Array([1, 2]) }],
    ['array-buffer', { value: new ArrayBuffer(2) }],
    ['undefined', { value: undefined }],
    ['nan', { value: Number.NaN }],
    ['infinity', { value: Number.POSITIVE_INFINITY }],
    ['function', { value: () => 1 }],
    ['symbol', { value: Symbol('x') }],
    ['bigint', { value: 1n }],
    ['date', { value: new Date(0) }],
    ['map', { value: new Map() }],
    ['set', { value: new Set() }],
    ['circular', circular],
    ['sparse-array', { value: sparse }],
    ['accessor', accessor],
    ['proto-key', protoPayload],
    ['negative-zero', { value: -0 }],
  ];
  for (const [label, args] of cases) {
    const result = await registry.execute('test.capture', args);
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, TOOL_ERROR.INVALID_ARGS, label);
    assert.equal(result.audit.args.digest, 'unavailable', label);
    assert.equal(result.audit.args.count, 0, label);
    assert.equal(result.audit.execution, TOOL_EXECUTION.NOT_STARTED, label);
  }
  assert.equal(calls, 0);
});

test('digestArgs is canonical and collision-free for distinct JSON values', () => {
  assert.equal(digestArgs({ a: 1, b: 2 }), digestArgs({ b: 2, a: 1 }));
  assert.notEqual(digestArgs({ a: 1 }), digestArgs({ a: '1' }));
  assert.notEqual(digestArgs({ a: 1 }), digestArgs({ a: true }));
  assert.notEqual(digestArgs({ a: 1 }), digestArgs({ a: null }));
  assert.notEqual(digestArgs({ a: [1] }), digestArgs({ a: { 0: 1 } }));
  assert.notEqual(digestArgs({ a: 0 }), digestArgs({ a: 0.1 }));

  assert.equal(digestArgs({ a: Buffer.from('ab') }), 'unavailable');
  assert.equal(digestArgs({ a: new Uint8Array([1, 2]) }), 'unavailable');
  assert.equal(digestArgs({ a: undefined }), 'unavailable');
  assert.equal(digestArgs({ a: Number.NaN }), 'unavailable');
  assert.equal(digestArgs({ a: Number.POSITIVE_INFINITY }), 'unavailable');
  assert.equal(digestArgs({ a: 1n }), 'unavailable');

  const canonical = canonicalizeArgs({ b: 2, a: { d: 4, c: 3 } });
  assert.equal(canonical.ok, true);
  assert.equal(canonical.canonical, '{"a":{"c":3,"d":4},"b":2}');
  assert.match(canonical.digest, /^[a-f0-9]{64}$/);
  assert.equal(canonicalizeArgs({ a: Buffer.from('ab') }).ok, false);
  const redacted = canonicalizeArgs({ secretKey: Buffer.from('ab') });
  assert.equal(redacted.ok, false);
  assert.equal(JSON.stringify(redacted).includes('secretKey'), false);
});

test('confirmation binds to an immutable snapshot taken before execution', async () => {
  let seen = null;
  let seenCtx = null;
  let mutationBlocked = false;
  const registry = new ToolRegistry();
  const tool = {
    name: 'test.snapshot',
    schema: { type: 'object' },
    risk: TOOL_RISK.CONFIRM,
    requiresConfirmation: true,
    timeoutMs: 100,
    sideEffect: true,
    async execute(args, ctx) {
      seen = { value: args.value, nested: args.nested.value };
      seenCtx = ctx;
      try {
        args.value = 'mutated';
      } catch {
        mutationBlocked = true;
      }
      return seen;
    },
  };
  registry.register(tool);

  const args = { value: 'A', nested: { value: 'N' } };
  const broker = createConfirmationBroker({ idFactory: () => 'snapshot-1' });
  broker.request({ tool: tool.name, risk: TOOL_RISK.CONFIRM, argsDigest: digestArgs(args) });
  broker.resolve('snapshot-1', { approved: true });

  const pending = registry.execute(tool.name, args, {
    confirmations: broker,
    confirmationId: 'snapshot-1',
  });
  args.value = 'B';
  args.nested.value = 'M';

  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(seen, { value: 'A', nested: 'N' });
  assert.equal(mutationBlocked, true);
  assert.deepEqual(result.result, { value: 'A', nested: 'N' });
  assert.equal('confirmations' in seenCtx, false);
  assert.equal('confirmationId' in seenCtx, false);
  assert.ok(seenCtx.signal instanceof AbortSignal);
});

test('mutating args after confirmation request causes a binding mismatch', async () => {
  let calls = 0;
  const registry = new ToolRegistry();
  const tool = {
    name: 'test.binding',
    schema: { type: 'object' },
    risk: TOOL_RISK.CONFIRM,
    requiresConfirmation: true,
    timeoutMs: 100,
    sideEffect: true,
    async execute(args) { calls += 1; return args; },
  };
  registry.register(tool);

  const args = { value: 'A' };
  const broker = createConfirmationBroker({ idFactory: () => 'binding-1' });
  broker.request({ tool: tool.name, risk: TOOL_RISK.CONFIRM, argsDigest: digestArgs(args) });
  broker.resolve('binding-1', { approved: true });
  args.value = 'B';

  const result = await registry.execute(tool.name, args, {
    confirmations: broker,
    confirmationId: 'binding-1',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.CONFIRMATION_MISMATCH);
  assert.equal(calls, 0);
});

test('audit sanitizes unknown tool names and confirmation ids', async () => {
  const registry = new ToolRegistry();
  const { tool, calls } = confirmedTool();
  registry.register(tool);

  const unknown = await registry.execute('secret tool name with spaces', {});
  assert.equal(unknown.audit.tool, 'invalid');
  assert.equal(JSON.stringify(unknown.audit).includes('secret tool name'), false);

  const named = await registry.execute('missing.tool', {});
  assert.equal(named.audit.tool, 'missing.tool');

  let brokerCalls = 0;
  const broker = { consume() { brokerCalls += 1; return { ok: false, code: 'confirmation-denied' }; } };
  const invalidId = await registry.execute(tool.name, { value: 'A' }, {
    confirmations: broker,
    confirmationId: 'secret confirmation id',
  });
  assert.equal(invalidId.ok, false);
  assert.equal(invalidId.error.code, TOOL_ERROR.CONFIRMATION_UNKNOWN);
  assert.equal(invalidId.audit.confirmationId, 'invalid');
  assert.equal(JSON.stringify(invalidId.audit).includes('secret confirmation id'), false);
  assert.equal(brokerCalls, 0);
  assert.equal(calls(), 0);
});

test('audit never preserves an arbitrary broker code', async () => {
  const registry = new ToolRegistry();
  const { tool, calls } = confirmedTool();
  registry.register(tool);
  const broker = { consume() { return { ok: false, code: 'secret-code-value' }; } };

  const result = await registry.execute(tool.name, { value: 'A' }, {
    confirmations: broker,
    confirmationId: 'confirm-x',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.CONFIRMATION_DENIED);
  assert.equal(result.audit.code, TOOL_ERROR.CONFIRMATION_DENIED);
  assert.equal(JSON.stringify(result.audit).includes('secret-code-value'), false);
  assert.equal(calls(), 0);
});

test('scheduled runs only allow tools explicitly marked allowedInScheduled', async () => {
  const registry = new ToolRegistry();
  const stubs = createOfflineToolStubs();
  for (const tool of stubs.tools) registry.register(tool);

  const echo = await registry.execute('offline.echo', { text: 'hi' }, { scheduled: true });
  assert.equal(echo.ok, true);

  const counter = await registry.execute('offline.counter.increment', {}, { scheduled: true });
  assert.equal(counter.ok, false);
  assert.equal(counter.error.code, TOOL_ERROR.NOT_ALLOWED_IN_SCHEDULED);
  assert.equal(stubs.snapshot().counter, 0);
});

test('E-02 confirmation is required, denial is final and never re-executes', async () => {
  const registry = new ToolRegistry();
  const { tool, calls } = confirmedTool();
  registry.register(tool);
  const args = { value: 'A' };

  const missing = await registry.execute(tool.name, args);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, TOOL_ERROR.CONFIRMATION_REQUIRED);
  assert.equal(calls(), 0);

  const broker = createConfirmationBroker({ idFactory: () => 'confirm-1' });
  const intent = broker.request({ tool: tool.name, risk: TOOL_RISK.CONFIRM, argsDigest: digestArgs(args) });
  assert.equal(broker.resolve(intent.id, { approved: false }).status, 'denied');

  const denied = await registry.execute(tool.name, args, { confirmations: broker, confirmationId: intent.id });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'confirmation-denied');
  assert.equal(denied.audit.outcome, 'denied');
  assert.equal(calls(), 0);

  const retry = await registry.execute(tool.name, args, { confirmations: broker, confirmationId: intent.id });
  assert.equal(retry.ok, false);
  assert.equal(retry.error.code, 'confirmation-denied');
  assert.equal(calls(), 0);
});

test('approved confirmation is single-use and bound to the exact tool and args', async () => {
  const registry = new ToolRegistry();
  const { tool, calls } = confirmedTool();
  registry.register(tool);
  const args = { value: 'A' };
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-2' });
  const intent = broker.request({ tool: tool.name, risk: TOOL_RISK.CONFIRM, argsDigest: digestArgs(args) });
  broker.resolve(intent.id, { approved: true });

  const mismatch = await registry.execute(tool.name, { value: 'B' }, {
    confirmations: broker,
    confirmationId: intent.id,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'confirmation-mismatch');
  assert.equal(calls(), 0);

  const ok = await registry.execute(tool.name, args, { confirmations: broker, confirmationId: intent.id });
  assert.equal(ok.ok, true);
  assert.equal(ok.result.value, 'A');
  assert.equal(calls(), 1);
  assert.equal(ok.audit.confirmationId, intent.id);

  const replay = await registry.execute(tool.name, args, { confirmations: broker, confirmationId: intent.id });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, 'confirmation-consumed');
  assert.equal(calls(), 1);
});

test('E-03 tool timeout is structured, audited and does not return a fake result', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.timeout',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 10,
    async execute() {
      return new Promise(() => {});
    },
  });
  const result = await registry.execute('test.timeout', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.TIMEOUT);
  assert.equal(result.error.execution, TOOL_EXECUTION.NOT_COMPLETED);
  assert.equal(result.error.retryable, true);
  assert.equal(result.audit.outcome, 'timeout');
  assert.equal(result.audit.code, TOOL_ERROR.TIMEOUT);
  assert.equal(result.audit.execution, TOOL_EXECUTION.NOT_COMPLETED);
  assert.equal(result.audit.retryable, true);
  assert.equal('result' in result, false);
});

test('side-effect timeout is possibly-executed/unknown and never auto-retried', async () => {
  let calls = 0;
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.side-effect-timeout',
    schema: { type: 'object' },
    risk: TOOL_RISK.REVERSIBLE,
    sideEffect: true,
    timeoutMs: 10,
    async execute() {
      calls += 1;
      return new Promise(() => {});
    },
  });
  const result = await registry.execute('test.side-effect-timeout', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.TIMEOUT);
  assert.equal(result.error.execution, TOOL_EXECUTION.POSSIBLY_EXECUTED);
  assert.equal(result.error.retryable, false);
  assert.equal(result.audit.outcome, 'unknown');
  assert.equal(result.audit.execution, TOOL_EXECUTION.POSSIBLY_EXECUTED);
  assert.equal(result.audit.retryable, false);
  assert.equal(calls, 1);
  assert.equal('result' in result, false);
});

test('timeout wins over an abort-aware tool rejection', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.abort-aware-timeout',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 10,
    async execute(args, ctx) {
      return new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted by tool')), { once: true });
      });
    },
  });
  const result = await registry.execute('test.abort-aware-timeout', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.TIMEOUT);
  assert.equal(result.error.execution, TOOL_EXECUTION.NOT_COMPLETED);
  assert.equal(result.audit.outcome, 'timeout');
});

test('cancellation wins over an abort-aware tool rejection', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.abort-aware-cancel',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 1000,
    async execute(args, ctx) {
      return new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted by tool')), { once: true });
      });
    },
  });
  const controller = new AbortController();
  const pending = registry.execute('test.abort-aware-cancel', {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 5);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.CANCELLED);
  assert.equal(result.error.execution, TOOL_EXECUTION.NOT_COMPLETED);
  assert.equal(result.audit.outcome, 'cancelled');
});

test('pre-aborted signal is cancelled before start and the tool is not called', async () => {
  let calls = 0;
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.cancel-pre',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 100,
    async execute() { calls += 1; return {}; },
  });
  const controller = new AbortController();
  controller.abort();

  const result = await registry.execute('test.cancel-pre', {}, { signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.CANCELLED);
  assert.equal(result.error.execution, TOOL_EXECUTION.NOT_STARTED);
  assert.equal(result.error.retryable, true);
  assert.equal(result.audit.outcome, 'cancelled');
  assert.equal(result.audit.execution, TOOL_EXECUTION.NOT_STARTED);
  assert.equal(calls, 0);
});

test('cancellation during a read-only tool is distinct from timeout', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.cancel-read',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 1000,
    async execute() { return new Promise(() => {}); },
  });
  const controller = new AbortController();
  const pending = registry.execute('test.cancel-read', {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 5);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.CANCELLED);
  assert.equal(result.error.execution, TOOL_EXECUTION.NOT_COMPLETED);
  assert.equal(result.error.retryable, true);
  assert.equal(result.audit.outcome, 'cancelled');
  assert.equal(result.audit.execution, TOOL_EXECUTION.NOT_COMPLETED);
});

test('cancellation during a side-effect tool is possibly-executed and not retryable', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.cancel-side',
    schema: { type: 'object' },
    risk: TOOL_RISK.REVERSIBLE,
    sideEffect: true,
    timeoutMs: 1000,
    async execute() { return new Promise(() => {}); },
  });
  const controller = new AbortController();
  const pending = registry.execute('test.cancel-side', {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 5);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.CANCELLED);
  assert.equal(result.error.execution, TOOL_EXECUTION.POSSIBLY_EXECUTED);
  assert.equal(result.error.retryable, false);
  assert.equal(result.audit.outcome, 'cancelled');
  assert.equal(result.audit.execution, TOOL_EXECUTION.POSSIBLY_EXECUTED);
  assert.equal(result.audit.retryable, false);
});

test('side-effect tool error is possibly-executed and not retryable', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'test.side-error',
    schema: { type: 'object' },
    risk: TOOL_RISK.REVERSIBLE,
    sideEffect: true,
    timeoutMs: 100,
    async execute() {
      throw new Error('secret raw error');
    },
  });
  const result = await registry.execute('test.side-error', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.TOOL_ERROR);
  assert.equal(result.error.execution, TOOL_EXECUTION.POSSIBLY_EXECUTED);
  assert.equal(result.error.retryable, false);
  assert.equal(result.audit.outcome, 'error');
  assert.equal(result.audit.execution, TOOL_EXECUTION.POSSIBLY_EXECUTED);
  assert.equal(JSON.stringify(result.audit).includes('secret raw error'), false);
});

test('pre-aborted confirmation tool is cancelled without burning the confirmation', async () => {
  const registry = new ToolRegistry();
  const { tool, calls } = confirmedTool();
  registry.register(tool);
  const args = { value: 'A' };
  const broker = createConfirmationBroker({ idFactory: () => 'preabort-1' });
  const intent = broker.request({ tool: tool.name, risk: TOOL_RISK.CONFIRM, argsDigest: digestArgs(args) });
  broker.resolve(intent.id, { approved: true });
  const controller = new AbortController();
  controller.abort();

  const cancelled = await registry.execute(tool.name, args, {
    confirmations: broker,
    confirmationId: intent.id,
    signal: controller.signal,
  });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, TOOL_ERROR.CANCELLED);
  assert.equal(cancelled.error.execution, TOOL_EXECUTION.NOT_STARTED);
  assert.equal(calls(), 0);

  const ok = await registry.execute(tool.name, args, {
    confirmations: broker,
    confirmationId: intent.id,
  });
  assert.equal(ok.ok, true);
  assert.equal(calls(), 1);
});

test('E-04 high-risk tools are denied by default even with an approved confirmation', async () => {
  const registry = new ToolRegistry();
  const { tool, calls } = confirmedTool({
    name: 'test.high-risk',
    risk: TOOL_RISK.HIGH_RISK,
  });
  registry.register(tool);
  const args = { value: 'danger' };
  const broker = createConfirmationBroker({ idFactory: () => 'confirm-3' });
  const intent = broker.request({ tool: tool.name, risk: TOOL_RISK.HIGH_RISK, argsDigest: digestArgs(args) });
  broker.resolve(intent.id, { approved: true });

  const result = await registry.execute(tool.name, args, {
    confirmations: broker,
    confirmationId: intent.id,
    allowHighRisk: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, TOOL_ERROR.HIGH_RISK_DENIED);
  assert.equal(result.audit.outcome, 'denied');
  assert.equal(calls(), 0);
});

test('reversible stubs can be undone through the explicit set tool', async () => {
  const registry = new ToolRegistry();
  const stubs = createOfflineToolStubs();
  for (const tool of stubs.tools) registry.register(tool);

  const increment = await registry.execute('offline.counter.increment', { by: 5 });
  assert.equal(increment.ok, true);
  assert.equal(increment.result.after, 5);
  assert.deepEqual(increment.result.undo, { tool: 'offline.counter.set', args: { value: 0 } });

  const undo = await registry.execute(increment.result.undo.tool, increment.result.undo.args);
  assert.equal(undo.ok, true);
  assert.equal(stubs.snapshot().counter, 0);
});

test('audit ring is bounded and configured clock is used', async () => {
  let now = 1000;
  const registry = new ToolRegistry({ now: () => now, maxAudit: 2 });
  registry.register({
    name: 'test.clock',
    schema: { type: 'object' },
    risk: TOOL_RISK.READ_ONLY,
    timeoutMs: 100,
    async execute() { now += 5; return { ok: true }; },
  });
  await registry.execute('test.clock', {});
  await registry.execute('test.clock', {});
  await registry.execute('test.clock', {});
  const audits = registry.audits();
  assert.equal(audits.length, 2);
  assert.equal(audits[0].at, 1005);
  assert.equal(audits[1].durationMs, 5);
});

test('tool modules contain no shell, network or phone/qzone wiring', () => {
  const files = fs.readdirSync(TOOLS_SRC).filter((name) => name.endsWith('.js'));
  assert.ok(files.length >= 3);
  for (const name of files) {
    const source = fs.readFileSync(path.join(TOOLS_SRC, name), 'utf8');
    for (const pattern of [
      /node:child_process/,
      /node:https?/,
      /node:net/,
      /\bfetch\s*\(/,
      /\bspawn\s*\(/,
      /\bexec\s*\(/,
      /from\s+['"][^'"]*(?:phone|qzone)/i,
      /import\s*\([^)]*(?:phone|qzone)/i,
    ]) {
      assert.equal(pattern.test(source), false, `${name} must stay offline and side-effect free`);
    }
  }
});
