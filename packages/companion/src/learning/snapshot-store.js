import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const pendingSnapshotOperations = new Map();

async function withSnapshotTarget(target, operation) {
  const absoluteTarget = resolve(target);
  const key = process.platform === 'win32' ? absoluteTarget.toLowerCase() : absoluteTarget;
  const pending = pendingSnapshotOperations.get(key);
  const current = (pending ?? Promise.resolve()).then(operation);
  const tail = current.catch(() => {});
  pendingSnapshotOperations.set(key, tail);
  try {
    return await current;
  } finally {
    if (pendingSnapshotOperations.get(key) === tail) pendingSnapshotOperations.delete(key);
  }
}

export function invalidatedSnapshotMetadata(snapshot) {
  const { mode, profile, snapshotId, manifest, lineage } = snapshot;
  return { mode, profile, snapshotId, manifest, lineage, status: 'invalidated' };
}

export class LearningSnapshotStore {
  #directory;
  #onPersist;

  constructor({ directory, onPersist } = {}) {
    if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('directory is required');
    if (onPersist != null && typeof onPersist !== 'function') throw new TypeError('onPersist must be a function');
    this.#directory = directory;
    this.#onPersist = onPersist;
  }

  async publish(snapshot) {
    if (!snapshot || snapshot.mode !== 'snapshot' || !snapshot.snapshotId) {
      throw new TypeError('a dataset snapshot is required');
    }
    await mkdir(this.#directory, { recursive: true });
    const target = this.#snapshotPath(snapshot.snapshotId);
    const existing = await this.read(snapshot.snapshotId).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing?.status !== 'invalidated') await this.#persist(snapshot.snapshotId, snapshot, target);
    return { snapshotId: snapshot.snapshotId, path: target };
  }

  async #persist(snapshotId, snapshot, target) {
    const snapshotTarget = this.#snapshotPath(snapshotId);
    const temp = `${target}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temp, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(snapshot));
      await handle.sync();
      await handle.close();
      handle = null;
      if (this.#onPersist) await this.#onPersist(snapshot, { temp, target });
      await withSnapshotTarget(snapshotTarget, async () => {
        if (target === snapshotTarget && await this.#isMarkedInvalidated(snapshotId)) {
          await unlink(temp);
          return;
        }
        await rename(temp, target);
      });
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async read(snapshotId) {
    const target = this.#snapshotPath(snapshotId);
    return withSnapshotTarget(target, async () => {
      const snapshot = JSON.parse(await readFile(target, 'utf8'));
      if (snapshot.status === 'invalidated' || await this.#isMarkedInvalidated(snapshotId)) {
        return invalidatedSnapshotMetadata(snapshot);
      }
      return snapshot;
    });
  }

  #snapshotPath(snapshotId) {
    return join(this.#directory, `${snapshotId}.json`);
  }

  #invalidationPath(snapshotId) {
    return join(this.#directory, `${snapshotId}.invalidated`);
  }

  async #isMarkedInvalidated(snapshotId) {
    try {
      await lstat(this.#invalidationPath(snapshotId));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  }

  async invalidate(snapshotId) {
    const snapshot = await this.read(snapshotId);
    const result = { snapshotId, status: 'invalidated' };
    if (snapshot.status !== 'invalidated') await this.#persist(snapshotId, result, this.#invalidationPath(snapshotId));
    return result;
  }
}
