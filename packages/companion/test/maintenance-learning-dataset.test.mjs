import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildLearningDatasetSnapshot,
  previewLearningDataset,
  summarizeLearningDatasetLedger,
} from '../src/maintenance/learning-dataset.js';

function record(id, overrides = {}) {
  return {
    id,
    text: '  sample   ' + id + ' \n',
    kind: 'turn',
    scope: 'cli',
    observedAt: '2026-11-27T00:00:00.000Z',
    provenance: {
      source: 'user_message',
      refs: [{ kind: 'turn', id: 'turn-' + id }],
    },
    privacy: { level: 'normal' },
    ...overrides,
  };
}

test('preview separates口径, counts exclusions, and never returns excluded text', () => {
  const records = [
    record('keep'),
    record('deleted-secret-content', { correction: { status: 'deleted' } }),
    record('restricted-secret-content', { privacy: { level: 'restricted' } }),
    record('excluded-secret-content'),
    record('missing-source-secret-content', { provenance: { source: '', refs: [] } }),
  ];
  const before = structuredClone(records);

  const preview = previewLearningDataset(records, {
    profile: 'conversation-style',
    excludedIds: ['excluded-secret-content'],
  });

  assert.equal(preview.mode, 'preview');
  assert.equal(preview.profile, 'conversation-style');
  assert.equal(preview.included, 1);
  assert.equal(preview.excluded, 4);
  assert.deepEqual(preview.exclusionCounts, {
    'inactive-status': 1,
    'restricted-privacy': 1,
    'explicitly-excluded': 1,
    'missing-provenance': 1,
  });
  assert.equal(JSON.stringify(preview).includes('secret-content'), false);
  assert.deepEqual(records, before, 'preview must not mutate source records');
});

test('snapshot is deterministic, traceable, profile-scoped, and explicitly not trained', () => {
  const records = [
    record('b', { text: 'Second   sample' }),
    record('a', { text: 'First sample' }),
  ];
  const first = buildLearningDatasetSnapshot(records, {
    profile: 'dialogue',
    transformationVersion: 'clean-v2',
    createdAt: '2026-11-27T01:00:00.000Z',
  });
  const repeated = buildLearningDatasetSnapshot(records, {
    profile: 'dialogue',
    transformationVersion: 'clean-v2',
    createdAt: '2026-11-27T01:00:00.000Z',
  });
  const otherProfile = buildLearningDatasetSnapshot(records, {
    profile: 'relationship',
    transformationVersion: 'clean-v2',
    createdAt: '2026-11-27T01:00:00.000Z',
  });

  assert.equal(first.snapshotId, repeated.snapshotId);
  assert.notEqual(first.snapshotId, otherProfile.snapshotId);
  assert.deepEqual(first.samples.map((item) => item.sourceId), ['a', 'b']);
  assert.equal(first.samples[0].text, 'First sample');
  assert.deepEqual(first.manifest.sources.map((item) => item.sourceId), ['a', 'b']);
  assert.match(first.manifest.inputDigest, /^[a-f0-9]{64}$/);
  assert.match(first.manifest.artifactDigest, /^[a-f0-9]{64}$/);
  assert.equal(first.manifest.outcome, 'dataset-snapshot-only');
  assert.equal(first.manifest.modelTraining, 'not-run');
});

test('lineage ledger preserves per-profile snapshot history without claiming training', () => {
  const dialogue = buildLearningDatasetSnapshot([record('a')], {
    profile: 'dialogue',
    createdAt: '2026-11-27T01:00:00.000Z',
  });
  const style = buildLearningDatasetSnapshot([record('b')], {
    profile: 'style',
    createdAt: '2026-11-27T02:00:00.000Z',
  });

  const ledger = summarizeLearningDatasetLedger([style, dialogue]);

  assert.deepEqual(ledger.profiles, ['dialogue', 'style']);
  assert.deepEqual(ledger.entries.map((entry) => entry.profile), ['dialogue', 'style']);
  assert.ok(ledger.entries.every((entry) => entry.modelTraining === 'not-run'));
});

test('invalid ids, duplicate ids, and absent profile fail explicitly', () => {
  assert.throws(() => previewLearningDataset([], {}), /profile is required/);
  assert.throws(() => previewLearningDataset([record('')], { profile: 'dialogue' }), /requires an id/);
  assert.throws(() => previewLearningDataset([record('same'), record('same')], { profile: 'dialogue' }), /duplicate record id/);
  assert.throws(() => summarizeLearningDatasetLedger([{}]), /dataset snapshots/);
});
