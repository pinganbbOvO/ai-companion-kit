import assert from 'node:assert/strict';
import test from 'node:test';

import { createMaintenanceJobHandler } from '../src/maintenance/job-handler.js';
import {
  buildLearningDatasetSnapshot,
  previewLearningDataset,
} from '../src/maintenance/learning-dataset.js';

const datasetJob = { jobId: 'dataset', kind: 'learning-dataset' };
const inputRequired = {
  code: 'MAINTENANCE_BLOCKED',
  message: 'learning-dataset-input-required: expected { records: Array, options: Object }',
};

test('forwards the job to the async loader and returns serializable P03 output without changing the input', async () => {
  const record = {
    id: 'sample', text: '  synthetic\n sample  ', kind: 'turn', profile: 'dialogue',
    provenance: { source: 'fixture', refs: [{ kind: 'turn', id: 'turn-sample' }] },
  };
  const input = {
    records: [record, { ...record, id: 'omit' }],
    options: {
      profile: 'dialogue', allowedKinds: ['turn'], excludedIds: ['omit'],
      transformationVersion: 'fixture-v2', createdAt: '2026-11-27T10:00:00.000Z',
    },
  };
  const before = structuredClone(input);
  const calls = [];
  const handle = createMaintenanceJobHandler({ loadDatasetInput: async (job) => {
    calls.push(job);
    return input;
  } });

  const result = await handle(datasetJob);

  assert.deepEqual(calls, [datasetJob]);
  assert.deepEqual(input, before);
  assert.deepEqual(result, {
    preview: previewLearningDataset(before.records, before.options),
    snapshot: buildLearningDatasetSnapshot(before.records, before.options),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('blocks missing or malformed explicit input at the handler boundary', async () => {
  const handleWithoutLoader = createMaintenanceJobHandler();
  await assert.rejects(handleWithoutLoader(datasetJob), {
    code: 'MAINTENANCE_BLOCKED', message: 'learning-dataset-input-provider-unavailable',
  });

  for (const input of [undefined, { options: {} }, { records: [] },
    { records: [], options: 'dialogue' }, { records: [], options: [] }]) {
    const handle = createMaintenanceJobHandler({ loadDatasetInput: () => input });
    await assert.rejects(handle(datasetJob), inputRequired, `input: ${JSON.stringify(input)}`);
  }

  const handleEmpty = createMaintenanceJobHandler({
    loadDatasetInput: () => ({ records: [], options: { profile: 'dialogue' } }),
  });
  const { snapshot } = await handleEmpty(datasetJob);
  assert.deepEqual(snapshot.samples, []);
  assert.equal(snapshot.manifest.included, 0);
});

test('distinguishes loader availability errors from invalid P03 data', async () => {
  const unavailable = createMaintenanceJobHandler({ loadDatasetInput: async () => {
    throw new Error('synthetic source offline');
  } });
  await assert.rejects(unavailable(datasetJob), {
    code: 'MAINTENANCE_BLOCKED', message: 'learning-dataset-input-unavailable: synthetic source offline',
  });

  const invalid = createMaintenanceJobHandler({ loadDatasetInput: () => ({
    records: [{ id: 'duplicate' }, { id: 'duplicate' }], options: { profile: 'dialogue' },
  }) });
  await assert.rejects(invalid(datasetJob), { name: 'TypeError', message: 'duplicate record id: duplicate' });
});
