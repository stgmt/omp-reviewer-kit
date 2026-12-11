// Independent review evidence: a manifest and measured records committed in the repository's
// base revision. The review reads the base revision, never the staged index, so the change under
// review cannot rewrite its own evidence. The records are raw observations (provider responses,
// probe rows) and the manifest pins their hash; the reviewer compares a test's oracle with them.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const EVIDENCE_SCHEMA = 'review-evidence@1';
export const EVIDENCE_DIR = 'evidence';

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function git(repo, env, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: env ?? process.env });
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
  if (scope === '**') return true;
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
 * Whether the repository has no commit yet. An unborn HEAD is the only case where evidence cannot
 * exist: the manifest is committed before the change it measures, so the first commit has no base
 * revision to read.
 *
 * @param {string} repo
 * @returns {boolean}
 */
function isUnbornHead(repo, env) {
  try {
    git(repo, env, 'rev-parse', '--verify', 'HEAD');
    return false;
  } catch (error) {
    // Only a repository that is readable but has no commit is an unborn HEAD. An unreadable path
    // or a foreign failure is not the first-commit case and must stay a failed evidence read.
    return /needed a single revision|ambiguous argument 'HEAD'|unknown revision|bad revision 'HEAD'|invalid object name 'HEAD'/i.test(gitErrorText(error));
  }
}

/**
 * Validates the owner waiver embedded in a base-revision manifest. A waiver names who approved it,
 * why, the scope it covers and when it expires; an expired or incomplete waiver is `failed`, never
 * silently accepted.
 *
 * @param {string} manifestText
 * @param {object} manifest
 * @returns {{ status: 'waived', manifest: object, waiver: object, sha256: string } | { status: 'failed', reason: string, manifest: object }}
 */
function validateWaiver(manifestText, manifest) {
  const waiver = manifest?.waiver;
  if (!waiver || typeof waiver !== 'object') return { status: 'failed', reason: 'owner waiver is missing from the manifest', manifest };
  const owner = typeof waiver.owner === 'string' ? waiver.owner.trim() : '';
  const reason = typeof waiver.reason === 'string' ? waiver.reason.trim() : '';
  const scope = Array.isArray(waiver.scope) ? waiver.scope : null;
  const expiry = typeof waiver.expiry === 'string' ? waiver.expiry : '';
  if (!owner) return { status: 'failed', reason: 'owner waiver must name the owner', manifest };
  if (!reason) return { status: 'failed', reason: 'owner waiver must state the reason', manifest };
  if (!scope || scope.length === 0) return { status: 'failed', reason: 'owner waiver must declare a scope', manifest };
  if (!expiry) return { status: 'failed', reason: 'owner waiver must set an expiry date', manifest };
  const expires = Date.parse(expiry);
  if (!Number.isFinite(expires)) return { status: 'failed', reason: `owner waiver expiry is not a date: ${expiry}`, manifest };
  if (expires <= Date.now()) return { status: 'failed', reason: `owner waiver expired at ${expiry}`, manifest };
  return { status: 'waived', manifest, waiver, sha256: sha256(manifestText) };
}

/**
 * Reads the evidence manifest and records from the repository's base revision (`HEAD`). The states
 * are distinct: `not-applicable` (unborn HEAD), `missing` (no manifest, or a manifest scope that
 * does not cover every changed path), `failed` (a not_proven reason), `waived` (an owner-approved
 * waiver inside the manifest), and `valid` (manifest and records with a matching sha256).
 *
 * @param {{ repo: string, changedPaths: string[] }} input
 * @returns {{ status: 'not-applicable', reason: string } | { status: 'missing', reason: string, changedPaths: string[], manifest?: object, uncovered?: string[] } | { status: 'failed', reason: string, manifest: object|null } | { status: 'waived', manifest: object, waiver: object, sha256: string } | { status: 'valid', manifest: object, records: string, sha256: string }}
 */
export function loadBaseEvidence({ repo, changedPaths, env = process.env }) {
  if (isUnbornHead(repo, env)) {
    return { status: 'not-applicable', reason: 'the repository has no HEAD; evidence is committed before the change it measures' };
  }
  let manifestText;
  try {
    manifestText = git(repo, env, 'show', `HEAD:${EVIDENCE_DIR}/manifest.json`);
  } catch (error) {
    if (isMissingPathError(error)) {
      return { status: 'missing', reason: `evidence manifest missing at HEAD:${EVIDENCE_DIR}/manifest.json`, changedPaths };
    }
    return { status: 'failed', reason: `evidence manifest unreadable: ${gitErrorText(error)}`, manifest: null };
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return { status: 'failed', reason: 'evidence manifest is not valid JSON', manifest: null };
  }
  if (manifest?.schema !== EVIDENCE_SCHEMA) {
    return { status: 'failed', reason: `unsupported evidence schema: ${String(manifest?.schema ?? 'missing')}`, manifest };
  }
  const scope = Array.isArray(manifest.scope) ? manifest.scope : [];
  // The evidence directory is not a subject of its own scope: a staged manifest or records file is
  // rejected as staged evidence (base-only trust), never reported as a scope miss.
  const subjectPaths = changedPaths.filter(file => !file.startsWith('evidence/'));
  const uncovered = subjectPaths.filter(file => !scope.some(pattern => scopeMatches(pattern, file)));
  if (uncovered.length > 0) {
    return { status: 'missing', reason: `evidence manifest scope does not cover: ${uncovered.join(', ')}`, manifest, changedPaths, uncovered };
  }
  if (manifest.source === 'owner-waived') return validateWaiver(manifestText, manifest);
  const recordsName = String(manifest.records ?? '');
  if (!recordsName || path.posix.basename(recordsName) !== recordsName || recordsName === '..') {
    return { status: 'failed', reason: 'evidence manifest records path is unsafe or missing', manifest };
  }
  let records;
  try {
    records = git(repo, env, 'show', `HEAD:${EVIDENCE_DIR}/${recordsName}`);
  } catch {
    return { status: 'failed', reason: `evidence records missing at HEAD:${EVIDENCE_DIR}/${recordsName}`, manifest };
  }
  if (records.length === 0) {
    return { status: 'failed', reason: `evidence records are empty at HEAD:${EVIDENCE_DIR}/${recordsName}`, manifest };
  }
  const actual = sha256(records);
  if (typeof manifest.sha256 !== 'string' || actual !== manifest.sha256) {
    return { status: 'failed', reason: `evidence hash mismatch: ${actual} != ${String(manifest.sha256 ?? 'missing')}`, manifest };
  }
  return { status: 'valid', manifest, records, sha256: actual };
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
 * A check must name a test path whose resolved target stays in that snapshot, a line inside that file,
 * and a record from the measured records; unchanged tests are valid citations, while missing or
 * escaping paths still block.
 *
 * @param {{ checks?: object[], snapshotDir: string, records?: string, recordsName?: string }} input
 * @returns {string[]}
 */
export function validateEvidenceCitations({ checks, snapshotDir, records = '', recordsName = '' } = {}) {
  const reasons = [];
  const name = typeof recordsName === 'string' ? recordsName : '';
  const measured = typeof records === 'string' ? records : '';
  const root = path.resolve(snapshotDir);
  let realRoot = null;
  try { realRoot = realpathSync(root); } catch { /* a missing snapshot cannot prove any citation */ }
  for (const check of Array.isArray(checks) ? checks : []) {
    const id = String(check?.id ?? '').trim() || '?';
    const testPath = typeof check?.test_path === 'string' ? check.test_path.replaceAll('\\', '/') : '';
    const testLine = Number.isInteger(check?.test_line) ? check.test_line : 0;
    const record = typeof check?.record === 'string' ? check.record : '';
    if (!testPath) { reasons.push(`evidence ${id} has no test path`); continue; }
    const resolved = path.resolve(root, testPath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) { reasons.push(`evidence ${id} test path escapes the snapshot: ${testPath}`); continue; }
    if (!realRoot) { reasons.push(`evidence ${id} test path missing from the snapshot: ${testPath}`); continue; }
    let realPath;
    try {
      realPath = realpathSync(resolved);
    } catch {
      reasons.push(`evidence ${id} test path missing from the snapshot: ${testPath}`);
      continue;
    }
    const relativeToRoot = path.relative(realRoot, realPath);
    if (relativeToRoot === '..' || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) {
      reasons.push(`evidence ${id} test path escapes the snapshot: ${testPath}`);
      continue;
    }
    let lineCount = 0;
    try {
      lineCount = readFileSync(realPath, 'utf8').split('\n').length;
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
