// Independent review evidence: a manifest and measured records committed in the repository's
// base revision. The review reads the base revision, never the staged index, so the change under
// review cannot rewrite its own evidence. The records are raw observations (provider responses,
// probe rows) and the manifest pins their hash; the reviewer compares a test's oracle with them.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const EVIDENCE_SCHEMA = 'review-evidence@1';
export const EVIDENCE_DIR = 'evidence';

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

function gitErrorText(error) {
  return String(error?.stderr ?? error?.stdout ?? error?.message ?? '').trim();
}

function isMissingPathError(error) {
  return /does not exist in|exists on disk, but not in|not a valid object name|invalid object name|path .* does not exist/i.test(gitErrorText(error));
}

/**
 * Whether one manifest scope entry covers a changed path. Exact paths and the two simple glob forms
 * used by evidence manifests are supported; everything else is not guessed.
 *
 * @param {string} pattern
 * @param {string} file
 * @returns {boolean}
 */
export function scopeMatches(pattern, file) {
  const scope = String(pattern ?? '');
  if (!scope) return false;
  if (scope === file) return true;
  if (scope.endsWith('/**')) {
    const prefix = scope.slice(0, -3);
    return file === prefix || file.startsWith(`${prefix}/`);
  }
  if (scope.endsWith('/*')) {
    const prefix = scope.slice(0, -1);
    if (!file.startsWith(prefix)) return false;
    return !file.slice(prefix.length).includes('/');
  }
  return false;
}

/**
 * Reads the evidence manifest and records from the repository's base revision (`HEAD`). Returns
 * null when no manifest exists or no changed path is in its scope. A manifest whose records fail
 * the pinned hash is `not_proven`, never silently trusted.
 *
 * @param {{ repo: string, changedPaths: string[] }} input
 * @returns {{ manifest: object, records: string, sha256: string } | { status: 'not_proven', reason: string, manifest: object|null } | null}
 */
export function loadBaseEvidence({ repo, changedPaths }) {
  let manifestText;
  try {
    manifestText = git(repo, 'show', `HEAD:${EVIDENCE_DIR}/manifest.json`);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    return { status: 'not_proven', reason: `evidence manifest unreadable: ${gitErrorText(error)}`, manifest: null };
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return { status: 'not_proven', reason: 'evidence manifest is not valid JSON', manifest: null };
  }
  if (manifest?.schema !== EVIDENCE_SCHEMA) {
    return { status: 'not_proven', reason: `unsupported evidence schema: ${String(manifest?.schema ?? 'missing')}`, manifest };
  }
  const scope = Array.isArray(manifest.scope) ? manifest.scope : [];
  if (!changedPaths.some(file => scope.some(pattern => scopeMatches(pattern, file)))) return null;
  const recordsName = String(manifest.records ?? '');
  if (!recordsName || path.posix.basename(recordsName) !== recordsName || recordsName === '..') {
    return { status: 'not_proven', reason: 'evidence manifest records path is unsafe or missing', manifest };
  }
  let records;
  try {
    records = git(repo, 'show', `HEAD:${EVIDENCE_DIR}/${recordsName}`);
  } catch {
    return { status: 'not_proven', reason: `evidence records missing at HEAD:${EVIDENCE_DIR}/${recordsName}`, manifest };
  }
  if (records.length === 0) {
    return { status: 'not_proven', reason: `evidence records are empty at HEAD:${EVIDENCE_DIR}/${recordsName}`, manifest };
  }
  const actual = sha256(records);
  if (typeof manifest.sha256 !== 'string' || actual !== manifest.sha256) {
    return { status: 'not_proven', reason: `evidence hash mismatch: ${actual} != ${String(manifest.sha256 ?? 'missing')}`, manifest };
  }
  return { manifest, records, sha256: actual };
}

/**
 * Copies the base-revision evidence into the staged snapshot so the evidence stage reads the exact
 * bytes that were hashed and the snapshot remains the only reviewed file surface.
 *
 * @param {string} snapshotDir
 * @param {{ manifest: object, records: string }} evidence
 * @returns {Promise<string>} the evidence directory inside the snapshot
 */
export async function materializeEvidence(snapshotDir, evidence) {
  const dir = path.join(snapshotDir, '.review', 'evidence');
  await mkdir(dir, { recursive: true });
  const recordsName = path.posix.basename(String(evidence.manifest.records));
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(evidence.manifest, null, 2)}\n`, 'utf8');
  await writeFile(path.join(dir, recordsName), evidence.records, 'utf8');
  return dir;
}

/**
 * Validates the evidence checks' citations against the staged snapshot and the measured records.
 * A check must name a staged test path, a line inside that file, and a record from the measured
 * records; a citation the host cannot find is a block, never a note.
 *
 * @param {{ checks?: object[], snapshotDir: string, changedPaths?: string[], records?: string, recordsName?: string }} input
 * @returns {string[]}
 */
export function validateEvidenceCitations({ checks, snapshotDir, changedPaths = [], records = '', recordsName = '' } = {}) {
  const reasons = [];
  const staged = new Set((Array.isArray(changedPaths) ? changedPaths : []).map(file => String(file).replaceAll('\\', '/')));
  const name = typeof recordsName === 'string' ? recordsName : '';
  const measured = typeof records === 'string' ? records : '';
  const root = path.resolve(snapshotDir);
  for (const check of Array.isArray(checks) ? checks : []) {
    const id = String(check?.id ?? '').trim() || '?';
    const testPath = typeof check?.test_path === 'string' ? check.test_path.replaceAll('\\', '/') : '';
    const testLine = Number.isInteger(check?.test_line) ? check.test_line : 0;
    const record = typeof check?.record === 'string' ? check.record : '';
    if (!testPath) { reasons.push(`evidence ${id} has no test path`); continue; }
    const resolved = path.resolve(root, testPath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) { reasons.push(`evidence ${id} test path escapes the snapshot: ${testPath}`); continue; }
    if (staged.size > 0 && !staged.has(testPath)) { reasons.push(`evidence ${id} test path is not staged: ${testPath}`); continue; }
    let lineCount = 0;
    try {
      lineCount = readFileSync(resolved, 'utf8').split('\n').length;
    } catch {
      reasons.push(`evidence ${id} test path missing from the snapshot: ${testPath}`);
      continue;
    }
    if (testLine < 1 || testLine > lineCount) reasons.push(`evidence ${id} test line ${testLine} is outside ${testPath} (${lineCount} lines)`);
    if (check?.verdict === 'conflict') {
      if (!record) {
        reasons.push(`evidence ${id} has no record citation`);
        continue;
      }
      const excerpt = measured.length > 0 && record.length >= 8 && measured.includes(record);
      if (!excerpt) reasons.push(`evidence ${id} record citation is not a measured excerpt from ${name || 'the records'}: ${record.slice(0, 80)}`);
    }
  }
  return reasons;
}
