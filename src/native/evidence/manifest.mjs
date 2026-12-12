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
 * @param {{ repo: string, changedPaths: string[] }} input
 * @returns {{ status: 'not-applicable', reason: string } | { status: 'missing', reason: string, changedPaths: string[], manifest?: object, uncovered?: string[] } | { status: 'failed', reason: string, manifest: object|null } | { status: 'waived', manifest: object, waiver: object, sha256: string } | { status: 'valid', manifest: object, records: string, sha256: string }}
 */
export function loadBaseEvidence({ repo, changedPaths, env = process.env }) {
  if (isUnbornHead(repo, env)) {
    return { status: 'not-applicable', reason: 'the repository has no HEAD; evidence is committed before the change it measures' };
  }
  let baseSha = null;
  try {
    baseSha = git(repo, env, 'rev-parse', 'HEAD').trim() || null;
  } catch {
    baseSha = null;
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
  if (manifest.source === 'owner-waived') {
    const waived = validateWaiver(manifestText, manifest);
    return waived.status === 'waived' ? { ...waived, baseSha, sections: [] } : { ...waived, baseSha };
  }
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
  return { status: 'valid', manifest, records, sha256: actual, baseSha, sections: buildRecordIndex(records, manifest) };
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
 * `Test: <path>`; those declarations travel with the id.
 *
 * @param {string} recordsText
 * @returns {Array<{ id: string, heading: string, slug: string, startLine: number, endLine: number, behavior: string|null, covers: string[], test_path: string|null }>}
 */
export function parseRecordSections(recordsText) {
  const text = typeof recordsText === 'string' ? recordsText : '';
  const lines = text.split(/\r?\n/);
  const headings = [];
  lines.forEach((line, index) => {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) headings.push({ index, heading: match[1].trim() });
  });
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
    for (let lineNumber = start + 1; lineNumber <= end; lineNumber += 1) {
      const bodyLine = lines[lineNumber] ?? '';
      if (!behavior) {
        const behaviorMatch = /^\s*(?:[-*]\s*)?(?:behavior|behaviour|тип поведения)\s*[:=]\s*(.+)$/i.exec(bodyLine);
        if (behaviorMatch) behavior = normalizeBehaviorKind(behaviorMatch[1].split(/[\s;,]/)[0]);
      }
      if (covers.length === 0) {
        const coversMatch = /^\s*(?:[-*]\s*)?covers\s*[:=]\s*(.+)$/i.exec(bodyLine);
        if (coversMatch) covers = coversMatch[1].split(/[\s,;]+/).map(value => value.trim()).filter(Boolean);
      }
      if (!testPath) {
        const testMatch = /^\s*(?:[-*]\s*)?test\s*[:=]\s*(\S+)/i.exec(bodyLine);
        if (testMatch) testPath = testMatch[1];
      }
    }
    return {
      id,
      heading: entry.heading,
      slug,
      startLine: start + 1,
      endLine: end + 1,
      behavior,
      covers,
      test_path: testPath,
    };
  });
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
  for (const entry of Array.isArray(manifest?.sections) ? manifest.sections : []) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id.trim()) continue;
    const id = entry.id.trim();
    const existing = byId.get(id);
    const behavior = normalizeBehaviorKind(entry.behavior ?? entry.behavior_kind) ?? existing?.behavior ?? null;
    const covers = Array.isArray(entry.covers) && entry.covers.length > 0 ? entry.covers.map(String) : existing?.covers ?? [];
    const testPath = typeof entry.test_path === 'string' && entry.test_path ? entry.test_path : existing?.test_path ?? null;
    const merged = {
      id,
      heading: typeof entry.heading === 'string' && entry.heading ? entry.heading : existing?.heading ?? id,
      slug: existing?.slug ?? slugifyHeading(id),
      startLine: existing?.startLine ?? null,
      endLine: existing?.endLine ?? null,
      behavior,
      covers,
      test_path: testPath,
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
  const section = (Array.isArray(sections) ? sections : []).find(entry => entry?.id === recordId || entry?.id === String(check?.id ?? ''));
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

/**
 * The host's relevance and behavior filter over one reconciler result, applied before synthesis
 * and before the verdict so prose cannot poison unrelated commits:
 *
 * - a check whose test is not in the staged diff (and whose section does not cover a changed path)
 *   is suppressed — it is recorded, with its reason, but it cannot block a commit that does not
 *   touch the behavior it names;
 * - an `internal-test` or `deployment-execution` check that is `not_proven` only for want of an
 *   external observation is suppressed — its measurement is the test run, or the fake script
 *   execution, itself;
 * - an external-provider check keeps its verdict exactly as emitted, including `not_proven`.
 *
 * A check with no test path stays relevant (fail-closed): relevance is never guessed from silence.
 *
 * @param {object|null} evidence
 * @param {{ changedPaths?: string[], sections?: Array<object> }} [context]
 * @returns {{ evidence: object|null, suppressed: Array<object> }}
 */
export function filterEvidenceChecks(evidence, { changedPaths = [], sections = [] } = {}) {
  if (!evidence || typeof evidence !== 'object') return { evidence: evidence ?? null, suppressed: [] };
  if (!['ok', 'conflict', 'not_proven'].includes(evidence.status)) return { evidence, suppressed: [] };
  const changed = new Set((Array.isArray(changedPaths) ? changedPaths : []).map(file => String(file).replaceAll('\\', '/')));
  const index = Array.isArray(sections) ? sections : [];
  const kept = [];
  const suppressed = [];
  for (const check of Array.isArray(evidence.checks) ? evidence.checks : []) {
    const behavior = evidenceBehaviorOf(check, index);
    const recordId = typeof check?.record_id === 'string' && check.record_id
      ? check.record_id
      : index.find(entry => entry?.id === String(check?.id ?? ''))?.id ?? null;
    const annotated = { ...check, behavior_kind: behavior };
    if (recordId) annotated.record_id = recordId;
    const section = recordId ? index.find(entry => entry?.id === recordId) : undefined;
    const testPath = typeof check?.test_path === 'string' ? check.test_path.replaceAll('\\', '/') : '';
    const relevant = !testPath
      || changed.has(testPath)
      || (section?.covers ?? []).some(file => changed.has(String(file).replaceAll('\\', '/')))
      || (section?.test_path ? changed.has(String(section.test_path).replaceAll('\\', '/')) : false);
    if (!relevant) {
      suppressed.push({ ...annotated, suppression: `unrelated to the changed paths: ${testPath} is not in this diff` });
      continue;
    }
    const internalLike = behavior === 'internal-test' || behavior === 'deployment-execution';
    // Only a not_proven that is *for want of an external observation* is settled by the behavior
    // kind. Any other internal not_proven — the records do not cover the scenario, the test run
    // or the fake execution never happened — means the behavior was never measured and blocks.
    if (internalLike && check?.verdict === 'not_proven' && missingExternalObservationMentioned(check)) {
      suppressed.push({
        ...annotated,
        suppression: behavior === 'internal-test'
          ? 'internal-test: the test run itself is the measurement; an external observation is not required by construction'
          : 'deployment-execution: the fake script execution is the measurement; a provider observation is not required',
      });
      continue;
    }
    if (internalLike && check?.verdict === 'conflict' && missingExternalObservationMentioned(check) && !String(check?.observed ?? '').trim()) {
      suppressed.push({
        ...annotated,
        suppression: `${behavior}: the check names a missing external observation, not a contradicted assertion; absence of a measurement is not a conflict`,
      });
      continue;
    }
    kept.push(annotated);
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
 * @param {{ repo: string, changedPaths: string[], env?: NodeJS.ProcessEnv }} input
 * @returns {object}
 */
export function previewBaseEvidence({ repo, changedPaths, env = process.env }) {
  const files = (Array.isArray(changedPaths) ? changedPaths : []).map(file => String(file));
  let loaded;
  try {
    loaded = loadBaseEvidence({ repo, changedPaths: files, env });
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
        recordsText = git(repo, env, 'show', `HEAD:${EVIDENCE_DIR}/${recordsName}`);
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
  let previewBaseSha = loaded?.baseSha ?? null;
  if (!previewBaseSha) {
    try {
      previewBaseSha = git(repo, env, 'rev-parse', 'HEAD').trim() || null;
    } catch {
      previewBaseSha = null;
    }
  }
  return {
    status: loaded?.status ?? 'failed',
    reason: loaded?.reason ?? null,
    baseSha: previewBaseSha,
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
    sections,
    manifest,
  };
}
