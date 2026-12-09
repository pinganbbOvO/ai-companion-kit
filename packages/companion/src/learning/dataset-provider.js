import { buildLearningDatasetSnapshot, previewLearningDataset } from '../maintenance/learning-dataset.js';
import { invalidatedSnapshotMetadata } from './snapshot-store.js';

export class LearningDatasetProvider {
  #ledger;
  #store;

  constructor({ ledger, store } = {}) {
    if (!ledger || typeof ledger.materialize !== 'function' || typeof ledger.readSnapshot !== 'function') {
      throw new TypeError('a source ledger is required');
    }
    if (!store || typeof store.publish !== 'function' || typeof store.read !== 'function') {
      throw new TypeError('a snapshot store is required');
    }
    this.#ledger = ledger;
    this.#store = store;
  }

  async loadDatasetInput(job) {
    if (!job || !job.query || !job.grant) throw new TypeError('job query and grant are required');
    const materialized = await this.#ledger.materialize({ ...job.query, profile: job.profile ?? job.query.profile }, job.grant);
    const records = materialized.records.map((record) => ({
      id: record.id,
      text: record.text,
      kind: record.kind,
      status: record.status,
      profile: materialized.parameters.profile,
      provenance: { source: record.source, refs: record.refs },
      sourceEventId: record.eventId,
      sourceVersion: record.sourceVersion,
    }));
    const options = {
      ...job.options,
      profile: materialized.parameters.profile,
      transformationVersion: job.transformationVersion ?? '1',
    };
    return {
      records,
      options,
      preview: previewLearningDataset(records, options),
      lineage: { sourceSnapshotId: materialized.snapshotId, parameters: materialized.parameters },
    };
  }

  async publish(job) {
    const input = await this.loadDatasetInput(job);
    const snapshot = buildLearningDatasetSnapshot(input.records, {
      ...input.options,
      createdAt: job.createdAt,
    });
    const result = await this.#store.publish({ ...snapshot, lineage: input.lineage });
    return { ...result, preview: input.preview, outcome: 'dataset-snapshot-only', modelTraining: 'not-run' };
  }

  async read(snapshotId, grant) {
    const snapshot = await this.#store.read(snapshotId);
    const sourceSnapshot = await this.#ledger.readSnapshot(snapshot.lineage.sourceSnapshotId, grant);
    if (!sourceSnapshot) {
      throw Object.assign(new Error('source snapshot unavailable'), { code: 'source-snapshot-unavailable' });
    }
    if (snapshot.status === 'invalidated') return invalidatedSnapshotMetadata(snapshot);
    if (sourceSnapshot.status === 'active') return snapshot;
    await this.#store.invalidate(snapshotId);
    return invalidatedSnapshotMetadata(snapshot);
  }

  async invalidate(snapshotId, grant) {
    const snapshot = await this.read(snapshotId, grant);
    return { snapshotId, status: snapshot.status === 'invalidated' ? 'invalidated' : 'active' };
  }
}
