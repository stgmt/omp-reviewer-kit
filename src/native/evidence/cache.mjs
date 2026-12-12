// The reconciliation cache: one structured reconciler result per exact evidence question.
// The key is (repository identity, base revision, records sha256, digest of every changed
// file's staged bytes): an identical repeat — the same staged bytes judged against the same
// measured records from the same base —
// must not pay for the same model stage again, and a hit/miss is recorded like every other reuse
// decision. Fail-open by construction: a cache that cannot be read or written costs a re-run,
// never a verdict.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const EVIDENCE_CACHE_SCHEMA = 'review-evidence-cache@2';

// A model may adjudicate assertions, never grant a waiver or declare the gate inapplicable.
export function isReconciliation(data) {
  return ['ok', 'not_proven', 'conflict'].includes(data?.status) && Array.isArray(data.checks)
    && data.checks.length > 0
    && data.checks.every(check => ['ok', 'not_proven', 'conflict'].includes(check?.verdict) && typeof check.id === 'string' && check.id.trim())
    && new Set(data.checks.map(check => check.id.trim())).size === data.checks.length;
}
export const EVIDENCE_CACHE_DIR_ENV = 'OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR';

/**
 * The directory of the reconciliation cache, outside every repository.
 *
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {string}
 */
export function evidenceCacheDir({ env = process.env } = {}) {
  const override = typeof env?.[EVIDENCE_CACHE_DIR_ENV] === 'string' ? env[EVIDENCE_CACHE_DIR_ENV].trim() : '';
  return override ? path.resolve(override) : path.join(homedir(), '.omp', 'review-kit-evidence-cache');
}

/**
 * The key of one reconciliation question: the repository identity, the base revision the records
 * were read from, the records' own sha256, and a digest over the changed files (path + bytes,
 * sorted). The reconciler reads the staged code as well as the tests, so every changed byte is
 * part of the question; two questions that differ in any part differ in key. Repository identity
 * is part of it because two repositories can share a base sha, a records hash and staged bytes
 * (fixture repositories committed inside the same second do) while being different questions.
 *
 * @param {{ repoIdentity?: string|null, baseSha?: string|null, recordsSha256?: string|null, files?: Array<{ path: string, content: string }>, testFiles?: Array<{ path: string, content: string }> }} input
 * @returns {string}
 */
export function evidenceCacheKey({ repoIdentity = null, baseSha = null, recordsSha256 = null, files = null, testFiles = [], inputs = null } = {}) {
  const parts = [EVIDENCE_CACHE_SCHEMA, inputs, String(repoIdentity ?? ''), String(baseSha ?? ''), String(recordsSha256 ?? '')];
  const sorted = [...(Array.isArray(files) ? files : Array.isArray(testFiles) ? testFiles : [])]
    .filter(entry => entry && typeof entry.path === 'string')
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of sorted) parts.push(entry.path, String(entry.content ?? ''));
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * Reads one cached reconciliation result. Anything malformed is a miss, never an error.
 *
 * @param {string} dir
 * @param {string} key
 * @returns {Promise<object|null>} the stored reconciler data, or null on a miss
 */
export async function readEvidenceCache(dir, key) {
  if (typeof key !== 'string' || !key) return null;
  try {
    const parsed = JSON.parse(await readFile(path.join(dir, `${key}.json`), 'utf8'));
    if (parsed?.schema !== EVIDENCE_CACHE_SCHEMA || parsed?.key !== key) return null;
    if (!isReconciliation(parsed.result)) return null;
    return parsed.result;
  } catch {
    return null;
  }
}

/**
 * Stores one completed reconciliation result under its key, atomically and fail-open.
 *
 * @param {string} dir
 * @param {string} key
 * @param {object} result
 * @returns {Promise<boolean>} whether the entry was written
 */
export async function writeEvidenceCache(dir, key, result) {
  if (typeof key !== 'string' || !key || !isReconciliation(result)) return false;
  try {
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, `${key}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    const body = `${JSON.stringify({ schema: EVIDENCE_CACHE_SCHEMA, key, createdAt: new Date().toISOString(), result }, null, 2)}\n`;
    await writeFile(temporary, body, 'utf8');
    await rename(temporary, target);
    return true;
  } catch {
    return false;
  }
}
