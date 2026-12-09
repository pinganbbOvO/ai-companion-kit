import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export function copyJobInput(value) {
  const copy = JSON.parse(JSON.stringify(value));
  if (!isDeepStrictEqual(value, copy)) throw new TypeError('maintenance input must be JSON data');
  return copy;
}

export class JobInputStore {
  #directory;

  constructor({ directory } = {}) {
    if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('directory is required');
    this.#directory = resolve(directory);
  }

  #path(jobId, stage) {
    if (typeof jobId !== 'string' || !jobId || jobId.trim() !== jobId) throw new TypeError('invalid jobId');
    const key = createHash('sha256').update(jobId).digest('hex');
    return join(this.#directory, `${key}.${stage}.json`);
  }

  async #read(jobId, stage) {
    try {
      const entry = JSON.parse(await readFile(this.#path(jobId, stage), 'utf8'));
      if (entry.jobId !== jobId || entry.stage !== stage || !entry.value || typeof entry.value !== 'object') {
        throw new Error('invalid maintenance store entry');
      }
      return entry.value;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #save(jobId, stage, value) {
    const target = this.#path(jobId, stage);
    const entry = JSON.stringify({ jobId, stage, value: copyJobInput(value) });
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const temp = `${target}.${randomUUID()}.tmp`;
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(entry);
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await link(temp, target);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return { value: await this.#read(jobId, stage), duplicate: true };
      }
      return { value, duplicate: false };
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async saveInput(jobId, { kind, input, createdAt }) {
    const saved = await this.#save(jobId, 'input', { kind, input, createdAt });
    if (saved.value.kind !== kind || !isDeepStrictEqual(saved.value.input, input)) {
      const error = new Error('maintenance-job-id-conflict');
      error.code = 'JOB_ID_CONFLICT';
      throw error;
    }
    return saved;
  }

  readInput(jobId) {
    return this.#read(jobId, 'input');
  }

  readCheckpoint(jobId) {
    return this.#read(jobId, 'checkpoint');
  }

  async saveCheckpoint(jobId, checkpoint) {
    return (await this.#save(jobId, 'checkpoint', checkpoint)).value;
  }
}
