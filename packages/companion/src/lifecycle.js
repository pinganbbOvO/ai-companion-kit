const LIFECYCLE_STATE_SET = new Set(['active', 'deep-sleep', 'light-sleep']);
const JOB_STATUSES = new Set(['queued', 'running', 'blocked', 'failed', 'completed', 'canceled']);
const RUNNABLE_JOB_STATUSES = new Set(['queued', 'running']);

function cloneState(state) {
  return {
    status: state.status,
    jobs: state.jobs.map((job) => ({ ...job })),
    changedAt: state.changedAt,
    wakeRequest: state.wakeRequest ? { ...state.wakeRequest } : null,
  };
}

function normalizeJob(job, now) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    throw new TypeError('job 必须是对象');
  }
  const jobId = String(job.jobId ?? '').trim();
  const kind = String(job.kind ?? '').trim();
  if (!jobId) throw new TypeError('job.jobId 不能为空');
  if (!kind) throw new TypeError('job.kind 不能为空');
  const status = String(job.status ?? 'queued');
  if (!JOB_STATUSES.has(status)) throw new TypeError(`不支持的 job.status: ${status}`);
  return {
    jobId,
    kind,
    status,
    createdAt: job.createdAt ?? now,
    updatedAt: job.updatedAt ?? now,
    attempts: Number.isInteger(job.attempts) && job.attempts >= 0 ? job.attempts : 0,
    ...(job.result === undefined ? {} : { result: job.result }),
    ...(job.error === undefined ? {} : { error: job.error }),
  };
}

function normalizeJobs(jobs, now) {
  if (!Array.isArray(jobs)) throw new TypeError('jobs 必须是数组');
  const normalized = jobs.map((job) => normalizeJob(job, now));
  const ids = new Set();
  for (const job of normalized) {
    if (ids.has(job.jobId)) throw new TypeError(`重复 jobId: ${job.jobId}`);
    ids.add(job.jobId);
  }
  return normalized;
}

function nextSleepState(jobs) {
  return jobs.some((job) => RUNNABLE_JOB_STATUSES.has(job.status))
    ? 'deep-sleep'
    : 'light-sleep';
}

function requireValidState(state) {
  if (!state || !LIFECYCLE_STATE_SET.has(state.status) || !Array.isArray(state.jobs)) {
    throw new TypeError('无效的 lifecycle state');
  }
}

/** Create a serializable lifecycle state. Blocked or disabled work is not runnable. */
export function createLifecycleState({ now = new Date().toISOString() } = {}) {
  return {
    status: 'active',
    jobs: [],
    changedAt: now,
    wakeRequest: null,
  };
}

/**
 * Apply one deterministic lifecycle event.
 *
 * Events:
 * - { type: 'sleep', jobs: [...] }
 * - { type: 'jobs-replaced', jobs: [...] }
 * - { type: 'job-updated', jobId, status, result?, error? }
 * - { type: 'wake-signal', eventId, receivedAt }
 * - { type: 'ordinary-message', eventId, receivedAt }
 *
 * The reducer never runs jobs, invokes a model, persists state, or delivers messages.
 */
export function transitionLifecycle(state, event, { now = new Date().toISOString() } = {}) {
  requireValidState(state);
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new TypeError('event 必须是对象');
  }

  const next = cloneState(state);
  const effects = [];

  switch (event.type) {
    case 'sleep': {
      next.jobs = normalizeJobs(event.jobs ?? [], now);
      next.status = nextSleepState(next.jobs);
      next.wakeRequest = null;
      break;
    }
    case 'jobs-replaced': {
      next.jobs = normalizeJobs(event.jobs, now);
      if (next.status !== 'active') next.status = nextSleepState(next.jobs);
      break;
    }
    case 'job-updated': {
      const jobId = String(event.jobId ?? '').trim();
      const status = String(event.status ?? '');
      if (!jobId) throw new TypeError('jobId 不能为空');
      if (!JOB_STATUSES.has(status)) throw new TypeError(`不支持的 job.status: ${status}`);
      const index = next.jobs.findIndex((job) => job.jobId === jobId);
      if (index < 0) throw new RangeError(`找不到 job: ${jobId}`);
      next.jobs[index] = {
        ...next.jobs[index],
        status,
        updatedAt: now,
        ...(event.result === undefined ? {} : { result: event.result }),
        ...(event.error === undefined ? {} : { error: event.error }),
      };
      if (next.status !== 'active') next.status = nextSleepState(next.jobs);
      break;
    }
    case 'wake-signal': {
      if (next.status === 'light-sleep') {
        const request = {
          eventId: String(event.eventId ?? '').trim(),
          receivedAt: event.receivedAt ?? now,
        };
        next.status = 'active';
        next.wakeRequest = request;
        effects.push({ type: 'wake-requested', ...request });
      } else if (next.status === 'deep-sleep') {
        effects.push({
          type: 'defer-input',
          eventId: String(event.eventId ?? '').trim(),
          receivedAt: event.receivedAt ?? now,
          reason: 'deep-sleep',
        });
      }
      break;
    }
    case 'ordinary-message': {
      if (next.status === 'deep-sleep') {
        effects.push({
          type: 'defer-input',
          eventId: String(event.eventId ?? '').trim(),
          receivedAt: event.receivedAt ?? now,
          reason: 'deep-sleep',
        });
      } else if (next.status === 'light-sleep') {
        const request = {
          eventId: String(event.eventId ?? '').trim(),
          receivedAt: event.receivedAt ?? now,
        };
        next.status = 'active';
        next.wakeRequest = request;
        effects.push({ type: 'wake-requested', ...request });
      }
      break;
    }
    default:
      throw new TypeError(`不支持的 lifecycle event: ${String(event.type)}`);
  }

  if (next.status !== state.status || event.type === 'sleep' || event.type === 'jobs-replaced' || event.type === 'job-updated') {
    next.changedAt = now;
  }
  return { state: next, effects };
}

export const LIFECYCLE_JOB_STATUSES = Object.freeze([...JOB_STATUSES]);
export const LIFECYCLE_STATES = Object.freeze(['active', 'deep-sleep', 'light-sleep']);
