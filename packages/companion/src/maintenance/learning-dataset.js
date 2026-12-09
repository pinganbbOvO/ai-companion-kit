import { createHash } from 'node:crypto';

export const LEARNING_DATASET_SCHEMA_VERSION = 1;

const EXCLUDED_STATUSES = new Set(['deleted', 'quarantined', 'superseded']);
const VALID_PRIVACY_LEVELS = new Set(['normal', 'sensitive', 'restricted']);

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function hash(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function profileKey(value) {
  const key = String(value ?? '').trim();
  if (!key) throw new TypeError('dataset profile is required');
  return key;
}

function validateInput(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('each record must be an object');
    }
    const id = String(record.id ?? '').trim();
    if (!id) throw new TypeError('each record requires an id');
    if (seen.has(id)) throw new TypeError('duplicate record id: ' + id);
    seen.add(id);
  }
}

function exclusionReason(record, { excludedIds, allowedKinds, profile }) {
  if (excludedIds.has(String(record.id))) return 'explicitly-excluded';
  if (EXCLUDED_STATUSES.has(String(record.status ?? record.correction?.status ?? 'active'))) {
    return 'inactive-status';
  }
  const privacy = String(record.privacy?.level ?? record.privacy ?? 'normal');
  if (!VALID_PRIVACY_LEVELS.has(privacy)) return 'invalid-privacy';
  if (privacy === 'restricted') return 'restricted-privacy';
  const source = record.provenance ?? record.source;
  const refs = Array.isArray(source?.refs) ? source.refs : record.refs;
  const sourceName = source && typeof source === 'object' ? source.source : record.source;
  if (!String(sourceName ?? '').trim() || !Array.isArray(refs) || refs.length === 0) {
    return 'missing-provenance';
  }
  if (allowedKinds && !allowedKinds.has(String(record.kind ?? ''))) return 'kind-not-allowed';
  if (record.profile != null && String(record.profile) !== profile) return 'different-profile';
  if (!cleanText(record.text)) return 'empty-text';
  return null;
}

function makePlan(records, {
  profile,
  excludedIds = [],
  allowedKinds,
  transformationVersion = '1',
} = {}) {
  validateInput(records);
  const key = profileKey(profile);
  const excluded = new Set([...excludedIds].map(String));
  const kinds = allowedKinds == null ? null : new Set([...allowedKinds].map(String));
  const selected = [];
  const exclusions = [];

  for (const record of records) {
    const reason = exclusionReason(record, {
      excludedIds: excluded,
      allowedKinds: kinds,
      profile: key,
    });
    if (reason) {
      exclusions.push({ sourceRef: hash(String(record.id)), reason });
      continue;
    }
    selected.push({
      sourceId: String(record.id),
      text: cleanText(record.text),
      kind: String(record.kind ?? 'unknown'),
      source: String((record.provenance && typeof record.provenance === 'object'
        ? record.provenance.source
        : record.source)),
      scope: record.scope == null ? null : String(record.scope),
      observedAt: record.observedAt == null ? null : String(record.observedAt),
      sourceFingerprint: hash(record),
    });
  }

  selected.sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  exclusions.sort((a, b) => a.sourceRef.localeCompare(b.sourceRef));
  const parameters = {
    schemaVersion: LEARNING_DATASET_SCHEMA_VERSION,
    profile: key,
    transformationVersion: String(transformationVersion),
    allowedKinds: kinds ? [...kinds].sort() : null,
    excludedRefs: [...excluded].sort().map((id) => hash(id)),
  };
  const inputDigest = hash(records.map((record) => ({
    id: String(record.id),
    fingerprint: hash(record),
  })).sort((a, b) => a.id.localeCompare(b.id)));

  return {
    parameters,
    selected,
    exclusions,
    inputDigest,
    sourceDigest: hash(selected.map(({ sourceId, sourceFingerprint }) => ({ sourceId, sourceFingerprint }))),
  };
}

/**
 * Build a non-mutating preview for one learning-data口径/profile.
 * Preview contains IDs and reason codes, never excluded sample text.
 */
export function previewLearningDataset(records, options = {}) {
  const plan = makePlan(records, options);
  return {
    mode: 'preview',
    profile: plan.parameters.profile,
    parameters: plan.parameters,
    inputDigest: plan.inputDigest,
    sourceDigest: plan.sourceDigest,
    included: plan.selected.length,
    excluded: plan.exclusions.length,
    exclusionCounts: plan.exclusions.reduce((counts, item) => {
      counts[item.reason] = (counts[item.reason] ?? 0) + 1;
      return counts;
    }, {}),
    sources: plan.selected.map(({ sourceId, sourceFingerprint }) => ({ sourceId, sourceFingerprint })),
    exclusions: plan.exclusions,
  };
}

/**
 * Create an immutable, profile-scoped dataset snapshot and lineage manifest.
 * This does not write files, modify memory, or train/load a model.
 */
export function buildLearningDatasetSnapshot(records, options = {}) {
  const plan = makePlan(records, options);
  const snapshotId = hash({
    parameters: plan.parameters,
    inputDigest: plan.inputDigest,
    sourceDigest: plan.sourceDigest,
  });
  const samples = plan.selected.map(({ sourceId, text, kind, source, scope, observedAt }) => ({
    sourceId,
    text,
    kind,
    source,
    scope,
    observedAt,
  }));
  const manifest = {
    schemaVersion: LEARNING_DATASET_SCHEMA_VERSION,
    snapshotId,
    profile: plan.parameters.profile,
    transformationVersion: plan.parameters.transformationVersion,
    createdAt: options.createdAt == null ? null : String(options.createdAt),
    inputDigest: plan.inputDigest,
    sourceDigest: plan.sourceDigest,
    included: samples.length,
    excluded: plan.exclusions,
    sources: plan.selected.map(({ sourceId, sourceFingerprint }) => ({ sourceId, sourceFingerprint })),
    artifactDigest: hash(samples),
    outcome: 'dataset-snapshot-only',
    modelTraining: 'not-run',
  };
  return {
    mode: 'snapshot',
    profile: plan.parameters.profile,
    snapshotId,
    samples,
    manifest,
  };
}

/** Summarize snapshots as a read-only ledger; profile boundaries remain explicit. */
export function summarizeLearningDatasetLedger(snapshots = []) {
  if (!Array.isArray(snapshots)) throw new TypeError('snapshots must be an array');
  const entries = snapshots.map((snapshot) => {
    if (!snapshot || snapshot.mode !== 'snapshot' || !snapshot.manifest) {
      throw new TypeError('ledger entries must be dataset snapshots');
    }
    return {
      snapshotId: String(snapshot.snapshotId),
      profile: String(snapshot.profile),
      createdAt: snapshot.manifest.createdAt ?? null,
      included: Number(snapshot.manifest.included ?? 0),
      artifactDigest: String(snapshot.manifest.artifactDigest ?? ''),
      modelTraining: 'not-run',
    };
  }).sort((a, b) => {
    const profileOrder = a.profile.localeCompare(b.profile);
    return profileOrder || a.snapshotId.localeCompare(b.snapshotId);
  });
  return {
    schemaVersion: LEARNING_DATASET_SCHEMA_VERSION,
    entries,
    profiles: [...new Set(entries.map((entry) => entry.profile))],
  };
}
