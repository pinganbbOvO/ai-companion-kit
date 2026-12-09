import { previewLearningDataset, buildLearningDatasetSnapshot } from './learning-dataset.js';
import { execute as executeMemory, preview as previewMemory } from './memory-organizer.js';
import { isTrainingKind, MAINTENANCE_KINDS } from './plan.js';

function blocked(reason, result) {
  const error = new Error(reason);
  error.code = 'MAINTENANCE_BLOCKED';
  if (result) error.result = result;
  throw error;
}

function requireActive(signal) {
  if (signal?.aborted) blocked('maintenance-canceled: aborted');
}

function checkedResult(result, kind, allowed) {
  if (allowed.includes(result?.status)) return result;
  const detail = result?.code ?? result?.rejections?.[0]?.reason ?? result?.status;
  const reason = `${kind}: ${detail ?? 'invalid-result'}`;
  if (result?.status === 'blocked') blocked(reason, result);
  if (result?.status === 'cancelled' || detail === 'aborted') {
    blocked('maintenance-canceled: aborted', result);
  }
  const error = new Error(reason);
  error.result = result;
  throw error;
}

function buildDataset(input, createdAt) {
  if (!input || !Array.isArray(input.records) || !input.options
    || typeof input.options !== 'object' || Array.isArray(input.options)) {
    blocked('learning-dataset-input-required: expected { records: Array, options: Object }');
  }
  const preview = previewLearningDataset(input.records, input.options);
  const snapshot = buildLearningDatasetSnapshot(input.records, { createdAt, ...input.options });
  if (input.lineage) snapshot.lineage = input.lineage;
  return { preview, snapshot };
}

async function runLegacyDataset(job, loadDatasetInput, signal) {
  if (typeof loadDatasetInput !== 'function') blocked('learning-dataset-input-provider-unavailable');
  let input;
  try {
    input = await loadDatasetInput(job);
  } catch (error) {
    blocked(`learning-dataset-input-unavailable: ${String(error?.message || error)}`);
  }
  requireActive(signal);
  const { preview, snapshot } = buildDataset({ records: input?.records, options: input?.options });
  return { preview, snapshot };
}

async function runMemory(jobId, input, store, ports, signal) {
  if (!ports) blocked('memory-organize-capability-unavailable');
  let plan = await store.readCheckpoint(jobId);
  requireActive(signal);
  if (!plan) {
    plan = checkedResult(await previewMemory({
      jobId, subjectId: input.subjectId, sourceVersion: input.sourceVersion, signal,
    }, ports), 'memory-organize', ['ready']);
    requireActive(signal);
    plan = await store.saveCheckpoint(jobId, plan);
  }
  requireActive(signal);
  return checkedResult(await executeMemory(plan, ports, { signal }), 'memory-organize', ['completed', 'partial']);
}

async function runDataset(jobId, input, createdAt, store, sourceLedger, signal) {
  if (input.lineage) {
    if (typeof sourceLedger?.readSnapshot !== 'function') blocked('learning-dataset-source-validation-unavailable');
    let source;
    try {
      source = await sourceLedger.readSnapshot(input.lineage.sourceSnapshotId, input.grant);
    } catch {
      blocked('learning-dataset-source-unavailable');
    }
    if (source?.status !== 'active') blocked('learning-dataset-source-inactive');
  }
  const receipt = await store.readCheckpoint(jobId);
  requireActive(signal);
  if (receipt) return receipt;
  return store.saveCheckpoint(jobId, buildDataset(input, createdAt));
}

export function createMaintenanceJobHandler({
  loadDatasetInput, inputStore, memoryOrganizerPorts, topicPlanner, sourceLedger, signal: defaultSignal,
} = {}) {
  return async (job, { signal = defaultSignal } = {}) => {
    const kind = job?.kind;
    if (isTrainingKind(kind)) blocked('maintenance-training-not-enabled');
    if (!MAINTENANCE_KINDS.includes(kind)) blocked(`unsupported-maintenance-kind: ${String(kind)}`);
    requireActive(signal);
    if (kind === 'learning-dataset' && !inputStore) return runLegacyDataset(job, loadDatasetInput, signal);
    if (!inputStore) blocked('maintenance-input-store-unavailable');
    let saved;
    try {
      saved = await inputStore.readInput(job.jobId);
    } catch {
      blocked('maintenance-input-read-failed');
    }
    if (!saved) blocked('maintenance-input-missing');
    if (saved.kind !== kind) blocked('maintenance-job-kind-conflict');
    requireActive(signal);
    const { input, createdAt } = saved;
    if (kind === 'memory-organize') return runMemory(job.jobId, input, inputStore, memoryOrganizerPorts, signal);
    if (kind === 'topic-plan') {
      if (typeof topicPlanner?.execute !== 'function') blocked('topic-plan-capability-unavailable');
      const result = await topicPlanner.execute({ ...input, jobId: job.jobId }, { signal });
      return checkedResult(result, kind, ['completed']);
    }
    return runDataset(job.jobId, input, createdAt, inputStore, sourceLedger, signal);
  };
}
