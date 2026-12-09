/**
 * E0 离线工具桩（T7）
 * ─────────────────────────────────────────────────────────────
 * 只有只读与可逆两种进程内动作：echo 不改变状态，counter 可被 set 回滚。
 * 不执行 shell、不读写文件、不访问网络、不接 phone/qzone。
 */

import { TOOL_RISK } from './registry.js';

const MAX_ECHO_CHARS = 200;
const MAX_COUNTER = 1000;
const MAX_STEP = 100;

function stubError(message) {
  const error = new Error(message);
  error.code = 'invalid-args';
  return error;
}

function requireText(args) {
  if (typeof args?.text !== 'string' || !args.text.trim() || args.text.length > MAX_ECHO_CHARS) {
    throw stubError('text must be a non-empty string');
  }
  return args.text;
}

/**
 * @returns {{tools: ReadonlyArray<object>, reset: () => void, snapshot: () => {counter:number}}}
 */
export function createOfflineToolStubs() {
  let counter = 0;

  const echo = {
    name: 'offline.echo',
    schema: {
      type: 'object',
      required: ['text'],
      properties: { text: { type: 'string', minLength: 1, maxLength: MAX_ECHO_CHARS } },
      additionalProperties: false,
    },
    risk: TOOL_RISK.READ_ONLY,
    requiresConfirmation: false,
    timeoutMs: 1000,
    sideEffect: false,
    allowedInScheduled: true,
    async execute(args) {
      return { text: requireText(args), offline: true };
    },
  };

  const increment = {
    name: 'offline.counter.increment',
    schema: {
      type: 'object',
      properties: { by: { type: 'integer', minimum: -MAX_STEP, maximum: MAX_STEP } },
      additionalProperties: false,
    },
    risk: TOOL_RISK.REVERSIBLE,
    requiresConfirmation: false,
    timeoutMs: 1000,
    sideEffect: true,
    allowedInScheduled: false,
    async execute(args) {
      const by = args?.by === undefined ? 1 : args.by;
      if (!Number.isInteger(by) || by === 0 || Math.abs(by) > MAX_STEP) {
        throw stubError('by must be a non-zero integer within the step limit');
      }
      const before = counter;
      counter += by;
      return {
        before,
        after: counter,
        undo: { tool: 'offline.counter.set', args: { value: before } },
      };
    },
  };

  const set = {
    name: 'offline.counter.set',
    schema: {
      type: 'object',
      required: ['value'],
      properties: { value: { type: 'integer', minimum: 0, maximum: MAX_COUNTER } },
      additionalProperties: false,
    },
    risk: TOOL_RISK.REVERSIBLE,
    requiresConfirmation: false,
    timeoutMs: 1000,
    sideEffect: true,
    allowedInScheduled: false,
    async execute(args) {
      if (!Number.isInteger(args?.value) || args.value < 0 || args.value > MAX_COUNTER) {
        throw stubError('value must be an integer within the counter limit');
      }
      const before = counter;
      counter = args.value;
      return { before, after: counter };
    },
  };

  return Object.freeze({
    tools: Object.freeze([echo, increment, set]),
    reset() { counter = 0; },
    snapshot() { return { counter }; },
  });
}
