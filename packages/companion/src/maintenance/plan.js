import { createHash } from 'node:crypto';
import { copyJobInput } from './job-input-store.js';

export const MAINTENANCE_KINDS = Object.freeze(['memory-organize', 'topic-plan', 'learning-dataset']);
const TRAINING_KINDS = new Set(['lora', 'lora-train', 'lora-training', 'train', 'training']);

export function isTrainingKind(kind) {
  return typeof kind === 'string' && TRAINING_KINDS.has(kind.toLowerCase());
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export async function prepareMaintenancePlan(proposal, {
  planId, contextVersion, inputStore, enabledKinds = [], authorizeInput, signal,
  now = new Date().toISOString(),
} = {}) {
  if (!proposal) return { status: 'blocked', reason: 'maintenance-plan-unavailable', jobs: [] };
  let plan;
  try {
    plan = copyJobInput(proposal);
  } catch {
    return { status: 'rejected', reason: 'invalid-maintenance-plan', jobs: [] };
  }
  if (!isObject(plan) || typeof planId !== 'string' || !planId.trim() || !Array.isArray(plan.jobs)
    || plan.jobs.some((entry) => !isObject(entry) || 'jobId' in entry || typeof entry.kind !== 'string'
      || (MAINTENANCE_KINDS.includes(entry.kind) && !isObject(entry.input)))) {
    return { status: 'rejected', reason: 'invalid-maintenance-plan', jobs: [] };
  }
  if (contextVersion !== undefined && plan.contextVersion !== contextVersion) {
    return { status: 'rejected', reason: 'stale-context', jobs: [] };
  }

  const jobs = [];
  const outcomes = [];
  for (const [index, entry] of plan.jobs.entries()) {
    const { kind } = entry;
    const jobId = createHash('sha256').update(JSON.stringify([planId, index])).digest('hex');
    const job = { jobId, kind, status: 'queued', createdAt: now, updatedAt: now, attempts: 0 };
    let outcome;
    if (signal?.aborted) {
      outcome = { status: 'canceled', reason: 'aborted' };
    } else if (isTrainingKind(kind)) {
      outcome = { status: 'blocked', reason: 'maintenance-training-not-enabled' };
      jobs.push({ ...job, status: outcome.status, error: outcome.reason });
    } else if (!MAINTENANCE_KINDS.includes(kind)) {
      outcome = { status: 'rejected', reason: 'unsupported-maintenance-kind' };
    } else if (!enabledKinds.includes(kind) || typeof authorizeInput !== 'function' || !inputStore) {
      outcome = { status: 'blocked', reason: 'maintenance-capability-unavailable' };
    } else {
      let input;
      try {
        input = await authorizeInput({ kind, input: entry.input, contextVersion, signal });
        if (isObject(input)) input = copyJobInput(input);
      } catch {
        outcome = { status: 'failed', reason: 'maintenance-input-authorization-failed' };
      }
      if (signal?.aborted) outcome = { status: 'canceled', reason: 'aborted' };
      if (!outcome && !isObject(input)) outcome = { status: 'rejected', reason: 'maintenance-input-not-authorized' };
      if (!outcome) {
        try {
          const saved = await inputStore.saveInput(jobId, { kind, input, createdAt: now });
          if (signal?.aborted) {
            outcome = { status: 'canceled', reason: 'aborted' };
          } else {
            jobs.push({ ...job, createdAt: saved.value.createdAt });
            outcome = { status: 'queued', duplicate: saved.duplicate };
          }
        } catch (error) {
          outcome = error?.code === 'JOB_ID_CONFLICT'
            ? { status: 'rejected', reason: 'maintenance-job-id-conflict' }
            : { status: 'failed', reason: 'maintenance-input-save-failed' };
        }
      }
    }
    outcomes.push({ jobId, kind, ...outcome });
  }
  return { status: signal?.aborted ? 'canceled' : 'prepared', jobs: signal?.aborted ? [] : jobs, outcomes };
}
