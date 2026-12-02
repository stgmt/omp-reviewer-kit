// One JSON file written so a reader sees either the previous document or the new one, never a
// half-written file. The rename is retried because on Windows an antivirus or the indexer can hold
// the target for a few milliseconds; a failed write removes its temporary file and rethrows.

import { renameSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const RENAME_ATTEMPTS = 20;
const RENAME_DELAY_MS = 25;
const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

// The temporary name must be unique even for two writes in the same millisecond: the pid and the
// clock are not enough, because callers fire writes without awaiting them.
let tempSequence = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function renameWithRetry(from, to, renameFile) {
  for (let attempt = 1; attempt <= RENAME_ATTEMPTS; attempt += 1) {
    try {
      await renameFile(from, to);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined;
      if (!RETRYABLE.has(code) || attempt === RENAME_ATTEMPTS) throw error;
      await sleep(RENAME_DELAY_MS);
    }
  }
}

/** Stage a file without making it visible under its final name. */
export async function prepareAtomicFile(dir, name, text) {
  const file = path.join(dir, name);
  await mkdir(dir, { recursive: true });
  tempSequence = (tempSequence + 1) % 1_000_000;
  const temp = path.join(dir, `.${name}.${process.pid}.${Date.now().toString(36)}.${tempSequence.toString(36)}.tmp`);
  const discard = () => rm(temp, { force: true }).catch(() => {});
  try {
    await writeFile(temp, text, 'utf8');
  } catch (error) {
    await discard();
    throw error;
  }
  return {
    file,
    discard,
    publish: () => renameSync(temp, file),
    publishWithRetry: async (renameFile = rename) => {
      try {
        await renameWithRetry(temp, file, renameFile);
      } catch (error) {
        await discard();
        throw error;
      }
      return file;
    },
  };
}

/**
 * Writes `value` as JSON to `<dir>/<name>` atomically and returns the file.
 *
 * @param {string} dir
 * @param {string} name
 * @param {unknown} value
 * @param {{ renameFile?: (from: string, to: string) => Promise<void> }} [options]
 * @returns {Promise<string>} the written file
 */
export async function writeJsonAtomic(dir, name, value, options = {}) {
  const pending = await prepareAtomicFile(dir, name, `${JSON.stringify(value, null, 2)}\n`);
  return pending.publishWithRetry(options.renameFile);
}
