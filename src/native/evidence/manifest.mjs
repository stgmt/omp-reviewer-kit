// Independent review evidence: a manifest and measured records committed in the repository's
// base revision. The review reads the base revision, never the staged index, so the change under
// review cannot rewrite its own evidence. The records are raw observations (provider responses,
// probe rows) and the manifest pins their hash; the reviewer compares a test's oracle with them.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalFieldPath, canonicalMeasurementUnit, normalizeMissingFields, sameValue } from '../../domain/review-assertions.mjs';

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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function segmentMatches(patternSegment, fileSegment) {
  if (!patternSegment.includes('*')) return patternSegment === fileSegment;
  const regex = new RegExp(`^${patternSegment.split('*').map(escapeRegExp).join('[^/]*')}$`);
  return regex.test(fileSegment);
}

function matchSegments(patternSegments, fileSegments, patternIndex, fileIndex) {
  if (patternIndex === patternSegments.length) return fileIndex === fileSegments.length;
  if (patternSegments[patternIndex] === '**') {
    for (let next = fileIndex; next <= fileSegments.length; next += 1) {
      if (matchSegments(patternSegments, fileSegments, patternIndex + 1, next)) return true;
    }
    return false;
  }
  if (fileIndex >= fileSegments.length) return false;
  if (!segmentMatches(patternSegments[patternIndex], fileSegments[fileIndex])) return false;
  return matchSegments(patternSegments, fileSegments, patternIndex + 1, fileIndex + 1);
}

/**
 * Whether a scope pattern is in the supported vocabulary: exact segments, a single `*` anywhere
 * inside one segment (`billing_*.go` — the star never crosses `/`), and a whole `**` segment.
 * Everything else (`?`, character classes, braces, `**` glued to other characters, empty segments)
 * is unsupported and must be said out loud on the preview, never silently ignored.
 *
 * @param {string} pattern
 * @returns {boolean}
 */
export function isSupportedScopePattern(pattern) {
  const scope = String(pattern ?? '');
  if (!scope || scope.trim() !== scope) return false;
  if (/[?[\]{}()!+@\\]/.test(scope)) return false;
  const segments = scope.split('/');
  if (segments.some(segment => segment === '')) return false;
  if (segments.some(segment => segment.includes('**') && segment !== '**')) return false;
  return true;
}

/**
 * Whether one manifest scope entry covers a changed path. Exact paths, `*` within one path segment
 * (so `gateway/model/billing_*.go` covers `gateway/model/billing_foo.go`, and `src/*` covers one
 * level only), and a whole `**` segment (so `src/**` covers every depth) are supported; everything
 * else is not guessed and matches nothing.
 *
 * @param {string} pattern
 * @param {string} file
 * @returns {boolean}
 */
export function scopeMatches(pattern, file) {
  const scope = String(pattern ?? '');
  const target = String(file ?? '').replaceAll('\\', '/');
  if (!scope || !target) return false;
  if (!isSupportedScopePattern(scope)) return false;
  return matchSegments(scope.split('/'), target.split('/'), 0, 0);
}

/**
 * The coverage of every changed path against one manifest scope: which paths are covered and by
 * exactly which pattern — the answer a preview gives before a commit, instead of a silent
 * `EVIDENCE_REQUIRED` after it.
 *
 * @param {string[]} scopePatterns
 * @param {string[]} files
 * @returns {Array<{ path: string, covered: boolean, pattern: string|null }>}
 */
export function scopeCoverage(scopePatterns, files) {
  const patterns = (Array.isArray(scopePatterns) ? scopePatterns : []).map(pattern => String(pattern ?? ''));
  return (Array.isArray(files) ? files : []).map(file => {
    const pattern = patterns.find(candidate => scopeMatches(candidate, file)) ?? null;
    return { path: file, covered: pattern !== null, pattern };
  });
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
 * @param {{ repo: string, changedPaths: string[], env?: NodeJS.ProcessEnv, headOid?: string|null }} input
 * @returns {{ status: 'not-applicable', reason: string } | { status: 'missing', reason: string, changedPaths: string[], manifest?: object, uncovered?: string[] } | { status: 'failed', reason: string, manifest: object|null } | { status: 'waived', manifest: object, waiver: object, sha256: string } | { status: 'valid', manifest: object, records: string, sha256: string }}
 */
export function loadBaseEvidence({ repo, changedPaths, env = process.env, headOid }) {
  if (headOid === null || (headOid === undefined && isUnbornHead(repo, env))) {
    return { status: 'not-applicable', baseSha: null, reason: 'the repository has no HEAD; evidence is committed before the change it measures' };
  }
  let baseSha = headOid;
  try {
    baseSha ??= git(repo, env, 'rev-parse', '--verify', 'HEAD').trim();
  } catch (error) {
    return { status: 'failed', reason: `evidence manifest unreadable: ${gitErrorText(error)}`, manifest: null };
  }
  if (typeof baseSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseSha)) {
    return { status: 'failed', reason: 'evidence manifest unreadable: invalid HEAD object id', manifest: null };
  }
  return { ...readRevisionEvidence(repo, changedPaths, env, baseSha, { origin: 'base' }), baseSha };
}

/**
 * Reads evidence from the staged index tree. Tiered admission accepts only internal-test and
 * deployment-execution sections from this source; external-provider observations still come from
 * the base revision. A staged waiver is never accepted: a waiver is an owner trust decision that
 * must already exist in the base.
 */
export function loadStagedEvidence({ repo, treeOid, changedPaths, env = process.env }) {
  if (typeof treeOid !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(treeOid)) {
    return { status: 'absent', reason: 'no staged tree object id', provenance: 'staged' };
  }
  return readRevisionEvidence(repo, changedPaths, env, treeOid, { origin: 'staged', absentOnMissing: true });
}

function readRevisionEvidence(repo, changedPaths, env, revision, { origin = 'base', absentOnMissing = false } = {}) {
  let manifestText;
  try {
    manifestText = git(repo, env, 'show', `${revision}:${EVIDENCE_DIR}/manifest.json`);
  } catch (error) {
    if (isMissingPathError(error)) {
      if (absentOnMissing) return { status: 'absent', reason: `evidence manifest absent at staged ${EVIDENCE_DIR}/manifest.json`, provenance: origin };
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
  const unsupportedPatterns = scope.filter(pattern => !isSupportedScopePattern(pattern));
  if (unsupportedPatterns.length > 0) {
    return { status: 'failed', reason: `unsupported scope pattern(s): ${unsupportedPatterns.join(', ')}`, manifest };
  }
  if (manifest.source === 'owner-waived') {
    if (origin === 'staged') {
      return { status: 'failed', reason: 'staged owner waiver is not accepted; commit the waiver to the base revision', manifest };
    }
    const waived = validateWaiver(manifestText, manifest);
    return waived.status === 'waived' ? { ...waived, sections: [] } : waived;
  }
  const recordsName = String(manifest.records ?? '');
  if (!recordsName || path.posix.basename(recordsName) !== recordsName || recordsName === '..') {
    return { status: 'failed', reason: 'evidence manifest records path is unsafe or missing', manifest };
  }
  let records;
  try {
    records = git(repo, env, 'show', `${revision}:${EVIDENCE_DIR}/${recordsName}`);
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
  return { status: 'valid', manifest, records, sha256: actual, sections: buildRecordIndex(records, manifest), provenance: origin };
}

function recordsForSections(recordsText, sections) {
  if (typeof recordsText !== 'string' || !Array.isArray(sections)) return '';
  const lines = recordsText.split(/\r?\n/u);
  const chunks = [];
  for (const section of sections) {
    if (!Number.isSafeInteger(section?.startLine) || !Number.isSafeInteger(section?.endLine)) continue;
    chunks.push(lines.slice(section.startLine - 1, section.endLine).join('\n'));
  }
  return chunks.join('\n\n');
}

const TIERED_STAGED_BEHAVIOR = new Set(['internal-test', 'deployment-execution']);

/**
 * Compose the effective evidence a review is allowed to use under tiered admission:
 * base sections for external-provider, staged sections for internal-test/deployment-execution.
 * The combined manifest is host-owned and hash-pinned to the exact combined records bytes.
 */
export function composeTieredEvidence({ base = null, staged = null, headOid = null } = {}) {
  const baseValid = base?.status === 'valid';
  const stagedValid = staged?.status === 'valid';
  const stagedAllowed = stagedValid
    ? (staged.sections ?? []).filter(section => TIERED_STAGED_BEHAVIOR.has(section?.behavior))
    : [];
  if (!stagedValid || stagedAllowed.length === 0) {
    return base ? { ...base, provenance: base.provenance ?? 'base' } : { status: 'missing', provenance: 'base' };
  }
  if (base?.status === 'waived' || base?.status === 'failed') return { ...base, provenance: base.provenance ?? 'base' };
  const baseSections = baseValid ? (base.sections ?? []) : [];
  const baseExternal = baseSections.filter(section => !TIERED_STAGED_BEHAVIOR.has(section?.behavior));
  const sections = [...baseExternal, ...stagedAllowed];
  const basePart = baseValid ? recordsForSections(base.records, baseExternal) : '';
  const stagedPart = recordsForSections(staged.records, stagedAllowed);
  const records = [basePart, stagedPart].filter(Boolean).join('\n\n');
  const manifest = {
    ...staged.manifest,
    schema: EVIDENCE_SCHEMA,
    records: 'records.md',
    sha256: sha256(records),
    provider: baseValid
      ? `tiered: ${base.manifest?.provider ?? 'base'} + ${staged.manifest?.provider ?? 'staged'}`
      : `staged: ${staged.manifest?.provider ?? 'staged'}`,
    source: 'tiered',
    scope: [...new Set([
      ...(Array.isArray(base?.manifest?.scope) ? base.manifest.scope : []),
      ...(Array.isArray(staged.manifest?.scope) ? staged.manifest.scope : []),
    ])],
    sections: sections.map(section => ({
      id: section.id,
      ...(section.behavior ? { behavior: section.behavior } : {}),
      ...(Array.isArray(section.covers) && section.covers.length ? { covers: section.covers } : {}),
      ...(section.test_path ? { test_path: section.test_path } : {}),
    })),
  };
  return {
    status: 'valid',
    manifest,
    records,
    sha256: manifest.sha256,
    sections,
    provenance: baseExternal.length > 0 ? 'mixed' : 'staged',
    baseSha: baseValid ? base.baseSha : headOid,
    source: {
      base: base?.status ?? 'absent',
      staged: staged.status,
      stagedAllowed: stagedAllowed.length,
      stagedIgnored: (staged.sections ?? []).length - stagedAllowed.length,
    },
  };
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
  // The table of contents the reconciler matches by stable id, derived from the exact base bytes:
  // the prose is split into named sections once, deterministically, instead of being re-read by
  // every stage as free text.
  const sections = Array.isArray(evidence.sections) ? evidence.sections : buildRecordIndex(evidence.records, evidence.manifest);
  await writeFile(path.join(dir, 'index.json'), `${JSON.stringify({ schema: 'review-evidence-index@1', sections }, null, 2)}\n`, 'utf8');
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

// --- Structured records: a table of contents with stable ids, behavior kinds, relevance, preview ---

/** The kinds of behavior an evidence check can assert, and what counts as its measurement. */
export const BEHAVIOR_KINDS = Object.freeze(['internal-test', 'external-provider', 'deployment-execution']);

const CYRILLIC = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/**
 * Normalizes a declared behavior kind. Aliases an author might reasonably write fold onto the three
 * canonical kinds; anything unrecognized is `null`, and the caller falls back to the fail-closed
 * default (`external-provider`).
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeBehaviorKind(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (['internal-test', 'internal_test', 'internal', 'internal test', 'synthetic-test', 'synthetic'].includes(raw)) return 'internal-test';
  if (['external-provider', 'external_provider', 'external', 'provider', 'external-provider-observation'].includes(raw)) return 'external-provider';
  if (['deployment-execution', 'deployment_execution', 'deployment', 'fake-execution', 'script-execution'].includes(raw)) return 'deployment-execution';
  return null;
}

/**
 * A heading turned into a stable slug: Cyrillic is transliterated, everything that is not a letter
 * or a digit becomes a dash. An empty result is `record`, so a heading always yields an id.
 *
 * @param {string} heading
 * @returns {string}
 */
export function slugifyHeading(heading) {
  const transliterated = String(heading ?? '').toLowerCase().split('').map(char => CYRILLIC[char] ?? char).join('');
  const slug = transliterated.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
  return slug || 'record';
}

/**
 * Splits measured records into a table of contents. A heading may carry an explicit stable id
 * (`## [E-cache-forecast-1] …`); a legacy heading without one is migrated softly: its id is
 * `E-<slug>-<n>` derived from the heading text, numbered per slug. A section body may declare
 * `Behavior: internal-test|external-provider|deployment-execution`, `Covers: <paths>` and
 * `Test: <path>`; those declarations travel with the id. Machine-readable observation lines
 * (`KEY=value`, or a JSON object per line) retain their wire text and JSON type for comparison.
 *
 * @param {string} recordsText
 * @returns {Array<{ id: string, heading: string, slug: string, startLine: number, endLine: number, behavior: string|null, covers: string[], test_path: string|null, observations: Array<{ key: string, value: string, line: number, jsonType?: string }> }>}
 */
export function parseRecordSections(recordsText) {
  const text = typeof recordsText === 'string' ? recordsText : '';
  const lines = text.split(/\r?\n/);
  const headings = [];
  lines.forEach((line, index) => {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) headings.push({ index, heading: match[1].trim() });
  });
  // A standalone JSONL or KEY=value file has one implicit section.
  if (!headings.length && lines.some(line => /^\s*(?:\{|[A-Za-z_][\w.-]*=)/.test(line))) {
    headings.push({ index: -1, heading: 'Records' });
  }
  const counters = new Map();
  return headings.map((entry, position) => {
    const explicit = /\b(e-[a-z0-9]+(?:-[a-z0-9]+)*-\d{1,4})\b/i.exec(entry.heading);
    const slug = slugifyHeading(entry.heading.replace(explicit?.[0] ?? '', ' '));
    let id;
    if (explicit) {
      id = `E-${explicit[1].slice(2).toLowerCase()}`;
    } else {
      const next = (counters.get(slug) ?? 0) + 1;
      counters.set(slug, next);
      id = `E-${slug}-${next}`;
    }
    const start = entry.index;
    const end = (headings[position + 1]?.index ?? lines.length) - 1;
    let behavior = null;
    let covers = [];
    let testPath = null;
    const observations = [];
    for (let lineNumber = start + 1; lineNumber <= end; lineNumber += 1) {
      const bodyLine = lines[lineNumber] ?? '';
      const trimmed = bodyLine.trim().replace(/^[-*]\s+/, '');
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [key, value] of Object.entries(parsed)) {
              observations.push({ key, value: typeof value === 'string' ? value : JSON.stringify(value), jsonType: typeof value, line: lineNumber + 1 });
            }
          }
        } catch {
          // Not a JSON observation line; prose stays prose.
        }
      } else {
        const observation = /^([A-Za-z_][\w.-]*)=(\S.*)$/.exec(trimmed);
        if (observation) observations.push({ key: observation[1], value: observation[2].trim(), line: lineNumber + 1 });
      }
      if (!behavior) {
        const behaviorMatch = /^\s*(?:[-*]\s*)?(?:behavior|behaviour|тип поведения)\s*[:=]\s*(.+)$/i.exec(bodyLine);
        if (behaviorMatch) behavior = normalizeBehaviorKind(behaviorMatch[1].split(/[\s;,]/)[0]);
      }
      if (covers.length === 0) {
        const coversMatch = /^\s*(?:[-*]\s*)?covers\s*[:=]\s*(.+)$/i.exec(bodyLine);
        if (coversMatch) covers = coversMatch[1].split(/[\s,;]+/).map(value => value.trim()).filter(Boolean);
      }
      if (!testPath) {
        // Only a whole-line declaration binds the section to a test file.
        // A prose bullet like "- test:unit checkpoint ..." must not capture
        // its first token as the section's test_path and poison every check.
        const testMatch = /^\s*(?:[-*]\s*)?test\s*[:=]\s*(\S+)\s*$/i.exec(bodyLine);
        if (testMatch && /[/.]/.test(testMatch[1])) testPath = testMatch[1];
      }
    }
    return {
      id,
      heading: entry.heading,
      slug,
      startLine: Math.max(1, start + 1),
      endLine: end + 1,
      behavior,
      covers,
      test_path: testPath,
      observations,
    };
  });
}

/**
 * Deterministic author-facing lint for measured records. It never changes a verdict or invents a
 * measurement; it names the mistakes that produced layers of opaque BLOCKs: a reserved top-level
 * outcome, asserted values outside `assertions`, malformed JSON rows, and duplicate identities
 * whose values disagree. A caller that already knows the obligation still judges the rows itself.
 */
export function lintRecords(recordsText) {
  const text = typeof recordsText === 'string' ? recordsText : '';
  const lines = text.split(/\r?\n/u);
  const sections = parseRecordSections(text);
  const issues = [];
  for (const section of sections) {
    const behavior = normalizeBehaviorKind(section.behavior);
    const seen = new Map();
    for (let lineNumber = section.startLine; lineNumber <= section.endLine; lineNumber += 1) {
      const raw = lines[lineNumber - 1] ?? '';
      const trimmed = raw.trim().replace(/^[-*]\s+/u, '');
      if (!trimmed.startsWith('{')) continue;
      let row;
      try {
        row = JSON.parse(trimmed);
      } catch {
        issues.push({ severity: 'error', code: 'invalid-json', line: lineNumber, message: 'observation line is not valid JSON' });
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        issues.push({ severity: 'error', code: 'invalid-row', line: lineNumber, message: 'observation row must be a JSON object' });
        continue;
      }
      const internal = behavior === 'internal-test' || typeof row.test_name === 'string'
        || (typeof row.outcome === 'string' && Object.hasOwn(row, 'assertions'));
      if (Object.hasOwn(row, 'outcome') && !['PASS', 'FAIL'].includes(row.outcome)) {
        issues.push({
          severity: 'error', code: 'reserved-outcome', line: lineNumber,
          message: 'top-level outcome must be PASS or FAIL; an asserted value named outcome belongs under assertions.outcome',
        });
      }
      for (const key of ['ok', 'error']) {
        if (internal && Object.hasOwn(row, key)) {
          issues.push({
            severity: 'error', code: 'misplaced-assertion-key', line: lineNumber,
            message: `top-level ${key} is not a measured assertion value; put it under assertions.${key}`,
          });
        }
      }
      if (internal && (!row.assertions || typeof row.assertions !== 'object' || Array.isArray(row.assertions))) {
        issues.push({
          severity: 'error', code: 'missing-assertions', line: lineNumber,
          message: 'internal-test row must carry an assertions object; values at top level are not measured assertions',
        });
      } else if (Object.hasOwn(row, 'assertions') && (!row.assertions || typeof row.assertions !== 'object' || Array.isArray(row.assertions))) {
        issues.push({ severity: 'error', code: 'invalid-assertions', line: lineNumber, message: 'assertions must be a JSON object' });
      }
      if (!behavior && !row.test_name) continue;
      const key = JSON.stringify([behavior, row.scenario ?? null, row.unit ?? null, row.test_name ?? null, row.provider ?? null]);
      const value = JSON.stringify([row.assertions ?? null, row.effect ?? null]);
      const prior = seen.get(key);
      if (!prior) {
        seen.set(key, { line: lineNumber, value });
      } else if (prior.value !== value) {
        issues.push({
          severity: 'error', code: 'conflicting-rows', line: lineNumber,
          message: `duplicate measurement identity disagrees with line ${prior.line}; replace or remove the stale row`,
        });
      } else {
        issues.push({
          severity: 'warning', code: 'duplicate-row', line: lineNumber,
          message: `duplicate of line ${prior.line}; keep one measured row per identity`,
        });
      }
    }
  }
  return issues;
}

const FOLLOWING_SNAPSHOT_DISCLOSURE = /measured\s+test\s+source\s+snapshot|following\s+code\s+change/iu;

/**
 * Whether measured records disclose a following-change test snapshot: PASS rows
 * that measure tests landing in the next code commit, with that test source
 * reproduced in the records themselves («Measured test source snapshot
 * (following code change)…»). Such rows are not claims about HEAD — the tests
 * cannot be in `Covers` of the evidence-only change that carries them — and
 * they stay available, by exact equality, to the reconciler of the following
 * code commit. A disclosure without a PASS row, or without any reproduced
 * source, proves nothing and returns null.
 *
 * @param {string} recordsText
 * @returns {{ testPaths: string[], sections: string[] } | null}
 */
export function disclosedFollowingSnapshot(recordsText) {
  const records = typeof recordsText === 'string' ? recordsText : '';
  if (!records || !FOLLOWING_SNAPSHOT_DISCLOSURE.test(records)) return null;
  const hasPassRow = /"outcome"\s*:\s*"PASS"/u.test(records) || /^outcome\s*=\s*PASS\b/mu.test(records);
  if (!hasPassRow) return null;
  const sections = parseRecordSections(records);
  const testPaths = [...new Set(sections.flatMap(section => [
    ...(section.covers ?? []), ...(section.test_path ? [section.test_path] : []),
  ]))].sort();
  const reproduced = testPaths.some(file => records.indexOf(file) !== records.lastIndexOf(file))
    || /```/u.test(records);
  if (!testPaths.length || !reproduced) return null;
  return { testPaths, sections: sections.map(section => section.id) };
}

/**
 * The record index for one base evidence set: the sections parsed from the records, enriched by
 * the manifest's own table of contents when it declares one (`manifest.sections: [{id, behavior,
 * covers, test_path}]`). A manifest entry with no matching heading is kept as its own section.
 *
 * @param {string} recordsText
 * @param {object|null} manifest
 * @returns {Array<object>}
 */
export function buildRecordIndex(recordsText, manifest) {
  const sections = parseRecordSections(recordsText);
  const byId = new Map(sections.map(section => [section.id, section]));
  const declared = new Set();
  for (const entry of Array.isArray(manifest?.sections) ? manifest.sections : []) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id.trim()) continue;
    const id = entry.id.trim();
    const existing = byId.get(id);
    const behavior = normalizeBehaviorKind(entry.behavior ?? entry.behavior_kind) ?? existing?.behavior ?? null;
    const covers = Array.isArray(entry.covers) && entry.covers.length > 0 ? entry.covers.map(String) : existing?.covers ?? [];
    const testPath = typeof entry.test_path === 'string' && entry.test_path ? entry.test_path : existing?.test_path ?? null;
    if (declared.has(id) || (existing?.behavior && behavior !== existing.behavior)
      || (existing?.test_path && testPath !== existing.test_path)) {
      existing.ambiguous = true;
      continue;
    }
    declared.add(id);
    const merged = {
      id,
      heading: typeof entry.heading === 'string' && entry.heading ? entry.heading : existing?.heading ?? id,
      slug: existing?.slug ?? slugifyHeading(id),
      startLine: existing?.startLine ?? null,
      endLine: existing?.endLine ?? null,
      behavior,
      covers,
      test_path: testPath,
      // The table of contents describes the hash-pinned records; it cannot replace their values.
      observations: existing?.observations ?? [],
    };
    if (existing) Object.assign(existing, merged);
    else { sections.push(merged); byId.set(id, merged); }
  }
  return sections;
}

/**
 * The behavior kind of one evidence check: what the check declared, else what its records section
 * declared, else the fail-closed default. An undeclared check keeps demanding a real external
 * observation — only a declared internal or deployment behavior changes what counts as proof.
 *
 * @param {object} check
 * @param {Array<object>} [sections]
 * @returns {string}
 */
export function evidenceBehaviorOf(check, sections = []) {
  for (const value of [check?.behavior_kind, check?.behavior, check?.behaviorKind, check?.kind]) {
    const normalized = normalizeBehaviorKind(value);
    if (normalized) return normalized;
  }
  const recordId = typeof check?.record_id === 'string' ? check.record_id : '';
  const section = (Array.isArray(sections) ? sections : []).find(entry => entry?.id === (recordId || String(check?.id ?? '')));
  return normalizeBehaviorKind(section?.behavior) ?? 'external-provider';
}

const MISSING_EXTERNAL = [
  /no\s+(?:independent\s+)?external\s+observation/i,
  /no\s+(?:\w+\s+){0,2}?external\s+observation/i,
  /external\s+observation\s+(?:is\s+)?(?:missing|absent|unavailable|not\s+available)/i,
  /no\s+third\b.{0,40}?(?:request|response|observation)/i,
  /third\s+(?:identical\s+)?.{0,30}(?:request|observation).{0,40}(?:not|no)\b/i,
  /внешнег\S*\s+наблюдени\S*(?:\s+\S+){0,3}?\s+нет(?![а-яёА-ЯЁa-zA-Z])/i,
  /нет\s+внешнег\S*\s+наблюдени/i,
  /независим\S*\s+внешнег\S*\s+наблюдени\S*(?:\s+\S+){0,3}?\s+нет(?![а-яёА-ЯЁa-zA-Z])/i,
  /нет\s+независим\S*\s+внешнег\S*\s+наблюдени/i,
  /наблюдени\S*\s+(?:\S+\s+){0,3}нет(?![а-яёА-ЯЁa-zA-Z])/i,
  /(?:данных|измерени\S*|замер\S*|наблюдени\S*).{0,110}?(?:нет\b|нет(?![а-яё])|отсутству|не\s+(?:было|получен|проводил))/i,
  /(?:нет|отсутству\S*)\s+(?:\S+\s+){0,5}(?:данных|измерени|замер|наблюдени)/i,
  /\b(?:no|missing|absent|without)\s+(?:\S+\s+){0,5}?(?:data|observations?|measurements?|responses?|samples?)\b/i,
  /\b(?:never|not)\s+(?:actually\s+)?(?:observed|measured|recorded|executed|run)\b/i,
];

/**
 * Whether a check's own words say the measurement it lacks is an external observation. A negative
 * admission in the records («независимого внешнего наблюдения третьего запроса нет») is the absence
 * of a measurement, never a contradiction of an assertion.
 *
 * @param {object} check
 * @returns {boolean}
 */
export function missingExternalObservationMentioned(check) {
  const text = [check?.reason, check?.record, check?.observed].filter(value => typeof value === 'string').join(' ');
  return MISSING_EXTERNAL.some(pattern => pattern.test(text));
}

const nonempty = value => typeof value === 'string' && value.trim() !== '';

// A JSONL line or a contiguous KEY=value block is one sample. Never join separate runs.
export function measuredRows(section) {
  const rows = new Map();
  let previousAssignment;
  let group;
  for (const { key, value, line, jsonType } of section.observations ?? []) {
    if (jsonType || previousAssignment === undefined || line !== previousAssignment + 1) group = line;
    previousAssignment = jsonType ? undefined : line;
    if (!rows.has(group)) rows.set(group, Object.create(null));
    const row = rows.get(group);
    if (!row) continue;
    if (Object.hasOwn(row, key)) { rows.set(group, null); continue; }
    let decoded = value;
    const plainUnit = !jsonType && key === 'unit' && value === '1';
    if (!plainUnit && jsonType !== 'string') {
      try { decoded = JSON.parse(value); } catch { /* unquoted KEY=text */ }
    }
    row[key] = decoded;
  }
  return [...rows.values()].filter(Boolean);
}

// A nested path and a literal dotted key at the same level must not compete
// for a match: when both spellings exist with different values the field is
// ambiguous. A literal dotted key nested inside an object (the shape an
// author writes as assertions: {"pushing.value.phase": ...}) is readable.
function fieldValue(row, field) {
  const MISSING = Symbol('missing');
  const descend = (value, parts) => {
    if (!parts.length) return value;
    if (!value || typeof value !== 'object') return MISSING;
    const [head, ...rest] = parts;
    if (Object.hasOwn(value, head)) {
      const nested = descend(value[head], rest);
      if (nested !== MISSING) return nested;
    }
    const joined = parts.join('.');
    return Object.hasOwn(value, joined) ? value[joined] : MISSING;
  };
  const found = descend(row, field.split('.'));
  if (found === MISSING) return undefined;
  if (field.includes('.') && Object.hasOwn(row, field) && row[field] !== found) return undefined;
  return found;
}

function measurement(row, check, behavior) {
  // Unit "1" is the dimensionless sentinel the kit itself prescribes (agent prompt and dry-run
  // templates). It names no dimension, so it must not defeat a row carrying a real unit locator
  // (or none), and a sentinel row must not defeat a specific check. A real unit on both sides
  // still has to match exactly; differing hit values stay ambiguous below.
  const rowUnit = canonicalMeasurementUnit(row.unit, check.test_path);
  const checkUnit = canonicalMeasurementUnit(check.unit, check.test_path);
  const unitMatches = rowUnit === checkUnit || rowUnit === '1' || checkUnit === '1';
  if (row.scenario !== check.scenario || !unitMatches) return;
  if (row.value_type !== undefined && row.value_type !== check.value_type) return;
  if (row.field !== undefined && row.field !== check.field) return;
  if (row.behavior_kind !== undefined && normalizeBehaviorKind(row.behavior_kind) !== behavior) return;
  if (row.behavior !== undefined && normalizeBehaviorKind(row.behavior) !== behavior) return;
  if (behavior === 'internal-test') {
    if (!['PASS', 'FAIL'].includes(row.outcome)) return;
    if (nonempty(check.test_name) && check.test_name !== row.test_name) return;
    return fieldValue(row, `assertions.${canonicalFieldPath(check.field)}`);
  }
  if (behavior === 'deployment-execution') {
    if (row.executed !== true || !nonempty(row.fake)) return;
    return fieldValue(row, `effect.${check.field}`);
  }
  if (check.provider !== undefined && check.provider !== row.provider) return;
  if (!nonempty(row.provider) || row.live !== true || row.fake || row.fixture || row.mock) return;
  const statuses = [row.http_status, row.httpStatus, row.status_code, row.statusCode, row.status].filter(code => code !== undefined);
  if (statuses.some(code => !/^2\d\d$/.test(String(code)))) return;
  if (['live', 'provider', 'scenario', 'unit', 'test_name', 'fixture', 'mock', 'fake', 'behavior', 'behavior_kind', 'value_type', 'field'].includes(check.field)) return;
  const value = fieldValue(row, check.field);
  if (row.field === check.field && Object.hasOwn(row, 'value')) {
    if (value !== undefined && value !== row.value) return;
    return row.value;
  }
  return value;
}

function expectedValue(check) {
  if (check.value_type === 'array' || check.value_type === 'json') {
    let expected = check.expected;
    if (typeof expected === 'string') {
      try {
        expected = JSON.parse(expected);
      } catch {
        // Some reconciler replies double-escape quotes inside a structured expected value
        // ([\"a\"] instead of ["a"]); accept that equivalent JSON spelling, never a scalar.
        try { expected = JSON.parse(expected.replace(/\\"/gu, '"')); } catch { return; }
      }
    }
    if (check.value_type === 'array' && !Array.isArray(expected)) return;
    return expected;
  }
  if (check.value_type === 'string') return typeof check.expected === 'string' ? check.expected : undefined;
  if (!['boolean', 'number'].includes(check.value_type)) return;
  let expected = check.expected;
  if (typeof expected === 'string') {
    try { expected = JSON.parse(expected); } catch { return; }
  }
  if (typeof expected !== check.value_type) return;
  if (typeof expected === 'number' && (!Number.isFinite(expected) || (Number.isInteger(expected) && !Number.isSafeInteger(expected)))) return;
  return expected;
}

function valueTypeMatches(value, type, nullString) {
  if (value === null) return nullString && type === 'string';
  if (type === 'array') return Array.isArray(value);
  if (type === 'json') return value !== undefined;
  return typeof value === type;
}

function observedText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function unproven(check, reason) {
  const missing = check.missing_fields ?? (check.field ? [check.field] : []);
  // A caller may already have labelled the check not_proven (the gate and the dry run do).
  // Never turn that into a verdict without an explanation: preserve the model's prose when it
  // has one, otherwise attach the matcher's concrete reason.
  if (check.verdict === 'not_proven') {
    const existing = typeof check.reason === 'string' && check.reason.trim() ? check.reason : reason;
    return { ...check, reason: existing, missing_fields: missing };
  }
  return { ...check, verdict: 'not_proven', reason, missing_fields: missing };
}

// Legacy prose has no typed identity and can never upgrade a gap. It still needs a measured
// excerpt, not a row invented in the model's answer. The host checks it before synthesis.
function legacyCheck(check, records) {
  if (check.verdict === 'not_proven') return check;
  const cited = nonempty(check.record) && (records === undefined || records.includes(check.record));
  const refused = /(?:\bHTTP(?:\/\d[.\d]*)?\s+|status["'\s:=]+)401\b|\b401\s+Unauthorized\b|^401$/i;
  if (!cited || !nonempty(check.observed) || !nonempty(check.expected) || missingExternalObservationMentioned(check)
    || [check.record, check.observed].some(value => refused.test(value))
    || (check.verdict === 'conflict' && (check.record.length < 8 || check.expected === check.observed))) {
    return unproven(check, 'no measured observation for this assertion in the base records');
  }
  return check;
}

/** Resolve one relevant check using the host's base index, never a measurement supplied by the agent. */
export function reconcileEvidenceCheck(check, base = {}) {
  const { sections = [], records, rowsFor = measuredRows } = base ?? {};
  if (!['ok', 'conflict', 'not_proven'].includes(check?.verdict) || (check.missing_fields !== undefined && !Array.isArray(check.missing_fields))) {
    return { ...check, verdict: 'not_proven', reason: 'invalid evidence check' };
  }
  const recordId = check.record_id || check.id;
  const matches = sections.filter(section => section.id === recordId);
  if (matches.length > 1 || matches[0]?.ambiguous) return unproven(check, `ambiguous base section ${recordId}`);
  const section = matches[0];
  const behavior = evidenceBehaviorOf(check, sections);
  const declared = check.behavior_kind ?? check.behavior ?? check.behaviorKind ?? check.kind;
  // A Behavior declaration alone does not make a section structured: only
  // observation rows do. Declaring Behavior on a prose section must not
  // silently disable legacy matching for the checks that cite it.
  const structured = entry => Boolean(entry.observations?.length);
  const legacy = section ? !structured(section) : !check.record_id && !sections.some(structured);
  if (legacy && (!declared || normalizeBehaviorKind(declared) === 'external-provider')
    && !check.scenario && !check.field && !check.value_type && !check.unit) {
    const excerpt = section && typeof records === 'string'
      ? records.split(/\r?\n/).slice(section.startLine, section.endLine).join('\n') : records;
    return legacyCheck(check, excerpt);
  }
  const annotated = { ...check, behavior_kind: behavior };
  if (section) annotated.record_id = section.id;
  if (!section) return unproven(annotated, `missing base section ${recordId}`);
  if (!nonempty(check.scenario) || !nonempty(check.field) || !nonempty(check.unit)) {
    return unproven(annotated, `check for ${recordId} lacks scenario, field or unit; typed reconciliation cannot match it to a row`);
  }
  if (declared && !normalizeBehaviorKind(declared)) {
    return unproven(annotated, `check for ${recordId} declares unknown behavior kind ${declared}`);
  }
  if (section.behavior && section.behavior !== behavior) {
    return unproven(annotated, `section ${section.id} declares Behavior: ${section.behavior}, but the check resolves to ${behavior}`);
  }
  if (section.test_path && section.test_path !== check.test_path) {
    return unproven(annotated, `section ${section.id} is bound to test ${section.test_path}, not ${check.test_path}`);
  }
  const expected = expectedValue(check);
  const rows = rowsFor(section, check);
  // A JSON null measured value is the string "null" the check schema can express: value_type
  // has no null, so a string check expecting "null" matches a null row, and only that.
  const nullString = check.value_type === 'string' && check.expected === 'null';
  const effective = value => (value === null && nullString ? 'null' : value);
  const hits = rows.map(row => ({ row, value: measurement(row, check, behavior) }))
    .filter(hit => hit.value !== undefined && valueTypeMatches(hit.value, check.value_type, nullString));
  if (expected === undefined || !hits.length || hits.some(hit => !sameValue(effective(hit.value), effective(hits[0].value)))
    || (behavior === 'external-provider' && hits.some(hit => hit.row.provider !== hits[0].row.provider))
    || (typeof hits[0].value === 'string' && missingExternalObservationMentioned({ observed: hits[0].value }))) {
    const reason = section.behavior && !section.observations?.length
      ? `section ${section.id} declares Behavior: ${section.behavior} but carries no observation rows; add JSON or KEY=value rows, or drop the declaration to keep prose matching`
      : `no unambiguous ${behavior} measurement for ${check.scenario}: ${check.field} (${check.value_type}, ${check.unit})`;
    return unproven(annotated, reason);
  }
  const observed = observedText(effective(hits[0].value));
  if (!sameValue(effective(hits[0].value), expected)) {
    return { ...annotated, observed, verdict: 'conflict', reason: `measured ${check.field} differs for ${check.scenario}` };
  }
  const extraMissing = normalizeMissingFields(check.field, check.missing_fields);
  if ((behavior === 'internal-test' && hits.some(hit => hit.row.outcome !== 'PASS'))
    || extraMissing.length > 0
    || (check.verdict === 'conflict' && !missingExternalObservationMentioned(check))) {
    const reason = extraMissing.length > 0
      ? `the measured value does not settle the entire check; missing measured fields: ${extraMissing.join(', ')}`
      : 'the measured value does not settle the entire check';
    return unproven(annotated, reason);
  }
  return {
    ...annotated, verdict: 'ok', observed, missing_fields: [],
    deterministic: `exact observation ${check.field}`,
    reason: `measured ${check.field} in ${section.id} for ${check.scenario} (${check.unit})`,
  };
}

/**
 * Reconcile a check whose section is unknown or absent (a carried obligation, a dry-run
 * recheck): try each structured section and keep an exact match or a measured contradiction.
 * The direct verdict stands whenever the named section already settles the check, so the
 * model's own record_id keeps priority; only a missing-section gap is retried elsewhere.
 *
 * @param {object} check
 * @param {{ sections?: Array<object>, records?: string, rowsFor?: (section: object, check: object) => Array<object> }} base
 * @returns {object}
 */
export function reconcileAcrossSections(check, base = {}) {
  const { sections = [], records, rowsFor = measuredRows } = base ?? {};
  const direct = reconcileEvidenceCheck(check, { sections, records, rowsFor });
  if (direct.verdict !== 'not_proven') return direct;
  // A named structured section has already judged this check; only a check whose section is
  // absent (or carries no observation rows) is retried against the structured sections.
  const list = Array.isArray(sections) ? sections : [];
  const named = list.find(section => section.id === (check.record_id || check.id));
  if (named?.observations?.length) return direct;
  const retried = [];
  for (const section of list) {
    if (!section?.observations?.length || section.id === named?.id) continue;
    retried.push(reconcileEvidenceCheck({ ...check, record_id: section.id }, { sections: list, records, rowsFor }));
  }
  const settled = retried.filter(row => row.verdict === 'ok' || row.verdict === 'conflict');
  const ok = settled.find(row => row.verdict === 'ok');
  const conflict = settled.find(row => row.verdict === 'conflict');
  // Sections disagreeing about the same identity are ambiguity, not a first-match race: the
  // favorable section must not win merely because it appears first in the records.
  if (ok && conflict) {
    // Base the answer on a retried row so the behavior resolved from its section's
    // declaration travels with it; the original check may carry none.
    return { ...ok, verdict: 'not_proven',
      reason: `ambiguous measurement for ${check.field}: structured sections disagree (${ok.record_id} measured ${ok.observed}, ${conflict.record_id} measured ${conflict.observed})`,
      missing_fields: check.missing_fields ?? (check.field ? [check.field] : []) };
  }
  return ok ?? conflict ?? direct;
}

/** Suppress only unrelated checks. Missing measurements of relevant behavior still block. */
export function filterEvidenceChecks(evidence, { changedPaths = [], sections = [], records = '', rowsFor } = {}) {
  if (!evidence || typeof evidence !== 'object') return { evidence: evidence ?? null, suppressed: [] };
  if (!['ok', 'conflict', 'not_proven'].includes(evidence.status)) return { evidence, suppressed: [] };
  const changed = new Set((Array.isArray(changedPaths) ? changedPaths : []).map(file => String(file).replaceAll('\\', '/')));
  const index = Array.isArray(sections) ? sections : [];
  const kept = [];
  const suppressed = [];
  for (const check of Array.isArray(evidence.checks) ? evidence.checks : []) {
    const matches = index.filter(entry => entry.id === (check?.record_id || check?.id));
    const section = matches[0];
    const testPath = typeof check?.test_path === 'string' ? check.test_path.replaceAll('\\', '/') : '';
    const relevant = !testPath || !changed.size || matches.length > 1 || section?.ambiguous
      || changed.has(testPath)
      || (section?.covers ?? []).some(pattern => [...changed].some(file => scopeMatches(pattern, file)))
      || (section?.test_path && changed.has(section.test_path.replaceAll('\\', '/')));
    if (!relevant) {
      suppressed.push({ ...check, behavior_kind: evidenceBehaviorOf(check, index), suppression: `unrelated to the changed paths: ${testPath} is not in this diff` });
      continue;
    }
    kept.push(reconcileEvidenceCheck(check, { sections: index, records, rowsFor }));
  }
  let status = evidence.status;
  if (kept.some(check => check?.verdict === 'conflict')) status = 'conflict';
  else if (kept.some(check => check?.verdict === 'not_proven')) status = 'not_proven';
  else if (kept.length > 0 || suppressed.length > 0) status = 'ok';
  return { evidence: { ...evidence, status, checks: kept, suppressed }, suppressed };
}

/**
 * The dry-run preview of the evidence gate for one list of paths, read from the base revision
 * exactly as the review reads it: per-path scope coverage with the pattern that matched, the
 * unsupported patterns said out loud, the records hash against the manifest, and the sections
 * (with stable ids) the verifier will see. Nothing here runs a model or writes a file.
 *
 * @param {{ repo: string, changedPaths: string[], env?: NodeJS.ProcessEnv, headOid?: string|null }} input
 * @returns {object}
 */
export function previewBaseEvidence({ repo, changedPaths, env = process.env, headOid }) {
  const files = (Array.isArray(changedPaths) ? changedPaths : []).map(file => String(file));
  let loaded;
  try {
    loaded = loadBaseEvidence({ repo, changedPaths: files, env, headOid });
  } catch (error) {
    return {
      status: 'failed',
      reason: `evidence preview unreadable: ${error instanceof Error ? error.message : String(error)}`,
      baseSha: null,
      coverage: scopeCoverage([], files),
      uncovered: files,
      unsupportedPatterns: [],
      scope: [],
      records: { name: null, sha256: null, manifestSha256: null, match: null },
      sections: [],
    };
  }
  const manifest = loaded?.manifest ?? null;
  const scope = (Array.isArray(manifest?.scope) ? manifest.scope : []).map(pattern => String(pattern ?? ''));
  const subjectPaths = files.filter(file => !file.startsWith('evidence/'));
  const coverage = scopeCoverage(scope, subjectPaths);
  // A preview exists to diagnose a scope miss before the commit, so the records hash and the
  // section index are read from the base revision even when the loaded status already stopped
  // at coverage — the author sees the whole gate, not only its first refusal.
  let recordsText = typeof loaded?.records === 'string' ? loaded.records : null;
  if (recordsText === null && manifest && typeof manifest.records === 'string') {
    const recordsName = manifest.records;
    if (path.posix.basename(recordsName) === recordsName && recordsName !== '..') {
      try {
        recordsText = git(repo, env, 'show', `${loaded.baseSha}:${EVIDENCE_DIR}/${recordsName}`);
      } catch {
        recordsText = null;
      }
    }
  }
  const actualSha = typeof recordsText === 'string' ? sha256(recordsText) : null;
  const manifestSha = typeof manifest?.sha256 === 'string' ? manifest.sha256 : null;
  const sections = Array.isArray(loaded?.sections)
    ? loaded.sections
    : (typeof recordsText === 'string' ? buildRecordIndex(recordsText, manifest) : []);
  return {
    status: loaded?.status ?? 'failed',
    reason: loaded?.reason ?? null,
    baseSha: loaded?.baseSha ?? null,
    coverage,
    uncovered: coverage.filter(entry => !entry.covered).map(entry => entry.path),
    unsupportedPatterns: scope.filter(pattern => !isSupportedScopePattern(pattern)),
    scope,
    records: {
      name: manifest?.records ? path.posix.basename(String(manifest.records)) : null,
      sha256: actualSha,
      manifestSha256: manifestSha,
      match: actualSha !== null && manifestSha !== null ? actualSha === manifestSha : null,
    },
    lint: typeof recordsText === 'string' ? lintRecords(recordsText) : [],
    sections,
    manifest,
  };
}
