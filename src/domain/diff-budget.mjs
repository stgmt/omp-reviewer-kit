// How large a staged change may be before the review refuses to spend a model on it. One policy
// module: the configured limits, the verdict for one diff, the split a refusal suggests, and the
// human-readable sizes the host and the report print. A malformed configuration is refused, never
// replaced by a silent default.
//
// Two ceilings share this module and they are not the same kind of thing. The hard budget
// (`readDiffBudget`/`assessDiff`) refuses a diff: past its limits the host stops before a model
// runs. The review unit (`readUnitBudget`/`assessUnit`) is soft: a diff past it is still reviewed,
// and the host recommends splitting it, because measured review cost grows with the unit itself
// rather than with how bad the change is.

import { classifyFilePath } from './file-class.mjs';

export const DEFAULT_MAX_PATHS = 40;
export const DEFAULT_MAX_BYTES = 1_500_000;

/** The reasons a diff can be refused, as stable tokens a log line or a record can carry. */
export const BUDGET_REASONS = Object.freeze({
  paths: 'too-many-paths',
  bytes: 'patch-too-large',
  invalid: 'invalid-budget',
});

/**
 * The review unit: the largest change one review is expected to settle well. Unlike the diff
 * budget it refuses nothing — a diff past it is still reviewed, and the host recommends a split.
 *
 * - `paths` — how many files one review can keep in view at once.
 * - `kilobytes` — how many bytes one review can read before it loses the thread (1 KB = 1000
 *   bytes, the unit `formatDiffSize` prints).
 * - `assertions` — how many obligations a verifier can decide one by one.
 *
 * The defaults come from a measured regression: 17 paths carrying one 112 KB file cost a 22.8
 * minute median review with 68 obligations, while a 2-file change settled in 5.3 minutes.
 */
export const DEFAULT_UNIT = Object.freeze({ paths: 10, kilobytes: 200, assertions: 40 });

/**
 * The reasons one review unit can be exceeded, as stable tokens a log line or a record can carry.
 * They are recommendations, never refusals: no caller may turn one of them into a blocked commit.
 */
export const UNIT_REASONS = Object.freeze({
  paths: 'unit-too-many-paths',
  kilobytes: 'unit-too-many-kilobytes',
  assertions: 'unit-too-many-assertions',
});

/**
 * The budget from `OMP_REVIEW_KIT_MAX_DIFF`: empty for the default, `off` to disable the check, or
 * `<paths>` and `<paths>/<megabytes>`. Anything else is refused with the offending value.
 *
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: boolean, enabled?: boolean, maxPaths?: number|null, maxBytes?: number|null, raw?: string, error?: string }}
 */
export function readDiffBudget({ env = process.env } = {}) {
  const raw = typeof env.OMP_REVIEW_KIT_MAX_DIFF === 'string' ? env.OMP_REVIEW_KIT_MAX_DIFF.trim() : '';
  if (raw === '') return { ok: true, enabled: true, maxPaths: DEFAULT_MAX_PATHS, maxBytes: DEFAULT_MAX_BYTES, raw };
  if (raw.toLowerCase() === 'off') return { ok: true, enabled: false, maxPaths: null, maxBytes: null, raw };
  const match = /^(\d+)(?:\/(\d+(?:\.\d+)?))?$/.exec(raw);
  const maxPaths = match ? Number(match[1]) : 0;
  const megabytes = match && match[2] !== undefined ? Number(match[2]) : DEFAULT_MAX_BYTES / 1_000_000;
  if (!match || !(maxPaths > 0) || !(megabytes > 0)) return { ok: false, error: `diff budget invalid: ${raw}` };
  return { ok: true, enabled: true, maxPaths, maxBytes: Math.round(megabytes * 1_000_000), raw };
}

/**
 * The review unit from `OMP_REVIEW_KIT_MAX_UNIT`: empty for `DEFAULT_UNIT`, `off` to disable the
 * recommendation, or `<paths>/<kilobytes>[/<assertions>]` — the assertion count is optional and
 * falls back to `DEFAULT_UNIT.assertions`. Anything else is refused with the offending value, so a
 * typo can never silently become the default unit.
 *
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: boolean, enabled?: boolean, paths?: number|null, kilobytes?: number|null, assertions?: number|null, raw?: string, error?: string }}
 */
export function readUnitBudget({ env = process.env } = {}) {
  const raw = typeof env.OMP_REVIEW_KIT_MAX_UNIT === 'string' ? env.OMP_REVIEW_KIT_MAX_UNIT.trim() : '';
  if (raw === '') return { ok: true, enabled: true, ...DEFAULT_UNIT, raw };
  if (raw.toLowerCase() === 'off') return { ok: true, enabled: false, paths: null, kilobytes: null, assertions: null, raw };
  const match = /^(\d+)\/(\d+(?:\.\d+)?)(?:\/(\d+))?$/.exec(raw);
  const paths = match ? Number(match[1]) : 0;
  const kilobytes = match ? Number(match[2]) : 0;
  const assertions = match && match[3] !== undefined ? Number(match[3]) : DEFAULT_UNIT.assertions;
  if (!match || !(paths > 0) || !(kilobytes > 0) || !(assertions > 0)) return { ok: false, error: `review unit invalid: ${raw}` };
  return { ok: true, enabled: true, paths, kilobytes, assertions, raw };
}

/**
 * One diff against one budget. With the check disabled nothing is refused, and the limits stay null
 * so no caller can mistake them for a real ceiling.
 *
 * @param {{ paths: number, bytes: number }} diff
 * @param {{ enabled: boolean, maxPaths?: number|null, maxBytes?: number|null }} budget
 * @returns {{ refused: boolean, reason: string|null, paths: number, bytes: number, maxPaths: number|null, maxBytes: number|null }}
 */
export function assessDiff({ paths, bytes }, budget) {
  const maxPaths = budget?.enabled ? budget.maxPaths ?? null : null;
  const maxBytes = budget?.enabled ? budget.maxBytes ?? null : null;
  const base = { refused: false, reason: null, paths, bytes, maxPaths, maxBytes };
  if (!budget?.enabled) return base;
  if (typeof maxPaths === 'number' && paths > maxPaths) return { ...base, refused: true, reason: BUDGET_REASONS.paths };
  if (typeof maxBytes === 'number' && bytes > maxBytes) return { ...base, refused: true, reason: BUDGET_REASONS.bytes };
  return base;
}

/**
 * One diff against one review unit. Each metric is compared on its own, so a caller can say which
 * pressure made the change large instead of only that it was large; `reasons` keeps the fixed
 * order paths, kilobytes, assertions. Nothing is ever refused here.
 *
 * A missing, disabled or invalid unit exceeds nothing: the unit recommends, so a broken
 * configuration can only cost the recommendation, never the review.
 *
 * @param {{ paths?: number, bytes?: number, assertions?: number }} diff
 * @param {{ enabled?: boolean, paths?: number|null, kilobytes?: number|null, assertions?: number|null }|null} unit
 * @returns {{ over: boolean, metrics: { paths: number, kilobytes: number, assertions: number }, limits: { paths: number|null, kilobytes: number|null, assertions: number|null }|null, reasons: string[] }}
 */
export function assessUnit({ paths, bytes, assertions = 0 } = {}, unit) {
  const metrics = { paths: measure(paths), kilobytes: measure(bytes) / 1_000, assertions: measure(assertions) };
  if (!unit?.enabled) return { over: false, metrics, limits: null, reasons: [] };
  const limits = { paths: unitLimit(unit.paths), kilobytes: unitLimit(unit.kilobytes), assertions: unitLimit(unit.assertions) };
  const reasons = [];
  if (exceeds(metrics.paths, limits.paths)) reasons.push(UNIT_REASONS.paths);
  if (exceeds(metrics.kilobytes, limits.kilobytes)) reasons.push(UNIT_REASONS.kilobytes);
  if (exceeds(metrics.assertions, limits.assertions)) reasons.push(UNIT_REASONS.assertions);
  return { over: reasons.length > 0, metrics, limits, reasons };
}

/**
 * The split a budget refusal proposes instead of a dead end: the changed paths grouped by top
 * directory and file class, packed greedily (largest group first, a group larger than the budget
 * chunked in order) into commits that each fit `maxPaths`. Deterministic: the same path list
 * always yields the same chunks, so the refusal message and a test read the same suggestion.
 *
 * @param {string[]} changedPaths
 * @param {{ maxPaths?: number|null }} [options]
 * @returns {{ chunks: Array<{ index: number, label: string, count: number, paths: string[] }>, totalPaths: number, maxPaths: number|null }|null} null when no positive budget exists to split against
 */
export function suggestSplit(changedPaths, { maxPaths = null } = {}) {
  const paths = (Array.isArray(changedPaths) ? changedPaths : []).map(file => String(file)).filter(Boolean);
  if (typeof maxPaths !== 'number' || !Number.isFinite(maxPaths) || maxPaths <= 0 || paths.length === 0) return null;
  const limit = Math.floor(maxPaths);
  const groups = new Map();
  for (const file of paths) {
    const normalized = file.replaceAll('\\', '/');
    const top = normalized.includes('/') ? normalized.split('/')[0] : '.';
    const label = `${top} (${classifyFilePath(normalized)})`;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(file);
  }
  const ordered = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .sort(([, a], [, b]) => b.length - a.length);
  const chunks = [];
  const pushChunk = members => {
    if (members.length === 0) return;
    const labels = [...new Set(members.map(file => {
      const normalized = String(file).replaceAll('\\', '/');
      const top = normalized.includes('/') ? normalized.split('/')[0] : '.';
      return `${top} (${classifyFilePath(normalized)})`;
    }))];
    chunks.push({ index: chunks.length + 1, label: labels.join(', '), count: members.length, paths: [...members] });
  };
  // Groups stay together where they fit: a group that would overflow a half-full chunk starts
  // the next commit instead of being sliced across two, and a group larger than the budget is
  // chunked in order on its own.
  let current = [];
  for (const [, members] of ordered) {
    if (members.length > limit) {
      pushChunk(current);
      current = [];
      let rest = members;
      while (rest.length > limit) {
        pushChunk(rest.slice(0, limit));
        rest = rest.slice(limit);
      }
      current = [...rest];
      continue;
    }
    if (current.length > 0 && current.length + members.length > limit && current.length >= Math.ceil(limit / 2)) {
      pushChunk(current);
      current = [];
    }
    current.push(...members);
    if (current.length >= limit) {
      pushChunk(current.slice(0, limit));
      current = current.slice(limit);
    }
  }
  pushChunk(current);
  return { chunks, totalPaths: paths.length, maxPaths: limit };
}

/**
 * The split a review unit recommends: the changed paths grouped by intent — top directory plus
 * file class, the grouping `suggestSplit` uses — then packed greedily into chunks that fit both
 * `maxPaths` and `maxBytes`. Deterministic: the same paths and sizes always yield the same chunks
 * in the same order, so a test and a message read the same suggestion.
 *
 * Grouping by intent and not by directory, because one directory is not one intent: `src/` holds a
 * 112 KB module, its test and its document, which are three unrelated reviews, while one class in
 * one directory is one responsibility one review can settle. Ordering largest group first keeps the
 * heavy group from landing in the last, smallest chunk; inside a group the caller's order stands.
 *
 * A file larger than `maxBytes` is never sliced. A partial file is not a change anyone can stage,
 * so cutting its bytes would produce two reviews of one file, neither of which sees the whole; the
 * file gets a chunk of its own, marked `oversized`, so the caller can say so instead of reporting a
 * chunk that fits.
 *
 * `maxExecutableBytes`, when given, caps the `executable`-class bytes one chunk may carry: a chunk
 * of nothing but code costs more attention per byte than the same bytes of documentation. `test`
 * is a separate class in this kit and is not counted there.
 *
 * @param {string[]} changedPaths
 * @param {Array<number>|Map<string, number>} [pathBytes] byte size per path, parallel to
 *   `changedPaths` or keyed by path; a missing, negative or non-numeric size counts as 0
 * @param {{ maxPaths?: number|null, maxBytes?: number|null, maxExecutableBytes?: number|null }} [options]
 * @returns {{ chunks: Array<{ index: number, label: string, count: number, bytes: number, oversized: boolean, paths: string[] }>, totalPaths: number, totalBytes: number, maxPaths: number|null, maxBytes: number|null }|null} null when no positive ceiling is configured or there is no path to place
 */
export function suggestSplitByLoad(changedPaths, pathBytes, { maxPaths = null, maxBytes = null, maxExecutableBytes = null } = {}) {
  const paths = (Array.isArray(changedPaths) ? changedPaths : []).map(file => String(file)).filter(Boolean);
  const pathCeiling = splitCeiling(maxPaths);
  const byteCeiling = splitCeiling(maxBytes);
  const executableCeiling = splitCeiling(maxExecutableBytes);
  const pathLimit = pathCeiling === null ? null : Math.floor(pathCeiling);
  if (paths.length === 0 || (pathLimit === null && byteCeiling === null)) return null;
  const sizeAt = sizeLookup(pathBytes);
  const members = paths.map((file, index) => {
    const normalized = file.replaceAll('\\', '/');
    const top = normalized.includes('/') ? normalized.split('/')[0] : '.';
    const fileClass = classifyFilePath(normalized);
    return { path: file, size: measure(sizeAt(index, file)), executable: fileClass === 'executable', label: `${top} (${fileClass})` };
  });
  const groups = new Map();
  for (const member of members) {
    if (!groups.has(member.label)) groups.set(member.label, []);
    groups.get(member.label).push(member);
  }
  const ordered = [...groups.entries()]
    .map(([label, group]) => ({ label, group, bytes: group.reduce((sum, member) => sum + member.size, 0) }))
    .sort((a, b) => b.bytes - a.bytes || b.group.length - a.group.length || a.label.localeCompare(b.label));
  const chunks = [];
  let current = null;
  const pushChunk = (members, oversized) => {
    const labels = [...new Set(members.map(member => member.label))];
    chunks.push({
      index: chunks.length + 1,
      label: labels.join(', '),
      count: members.length,
      bytes: members.reduce((sum, member) => sum + member.size, 0),
      oversized,
      paths: members.map(member => member.path),
    });
  };
  const open = () => ({ members: [], bytes: 0, executableBytes: 0 });
  const fits = (chunk, member) => {
    if (pathLimit !== null && chunk.members.length + 1 > pathLimit) return false;
    if (byteCeiling !== null && chunk.bytes + member.size > byteCeiling) return false;
    return !(executableCeiling !== null && member.executable && chunk.executableBytes + member.size > executableCeiling);
  };
  const close = () => {
    if (current === null || current.members.length === 0) { current = null; return; }
    pushChunk(current.members, false);
    current = null;
  };
  for (const { group } of ordered) {
    for (const member of group) {
      if (byteCeiling !== null && member.size > byteCeiling) {
        close();
        pushChunk([member], true);
        continue;
      }
      // A member that fits an empty chunk is always placed there, even past the executable cap, so
      // no path can be dropped; only an over-`maxBytes` file earns the `oversized` mark above.
      if (current === null) current = open();
      else if (!fits(current, member)) { close(); current = open(); }
      current.members.push(member);
      current.bytes += member.size;
      if (member.executable) current.executableBytes += member.size;
    }
  }
  close();
  const totalBytes = members.reduce((sum, member) => sum + member.size, 0);
  return { chunks, totalPaths: paths.length, totalBytes, maxPaths: pathLimit, maxBytes: byteCeiling };
}

/**
 * One bounded line per suggested chunk for a refusal message: how many paths, where they live,
 * and the first few names so the author can stage them without re-deriving the grouping.
 *
 * @param {{ chunks: Array<{ index: number, label: string, count: number, paths: string[] }> }|null} suggestion
 * @returns {string[]}
 */
export function formatSplitSuggestion(suggestion) {
  if (!suggestion || !Array.isArray(suggestion.chunks) || suggestion.chunks.length === 0) return [];
  const lines = [`split suggestion: ${suggestion.totalPaths} path(s) in ${suggestion.chunks.length} commit(s) of at most ${suggestion.maxPaths} paths each`];
  for (const chunk of suggestion.chunks) {
    const sample = chunk.paths.slice(0, 3).join(', ');
    const more = chunk.paths.length > 3 ? `, … (+${chunk.paths.length - 3} more)` : '';
    lines.push(`  commit ${chunk.index}: ${chunk.count} path(s) — ${chunk.label} (${sample}${more})`);
  }
  return lines;
}

/**
 * The review-unit message: one line naming the observed load and the ceiling it crossed, then one
 * line per chunk, at most 8 lines in total. Past 7 chunks the list stops and counts the rest, so
 * the message never runs longer than a reader reads and never names a file it does not show. No
 * emoji.
 *
 * @param {ReturnType<typeof assessUnit>|null} unit the `assessUnit` result
 * @param {ReturnType<typeof suggestSplitByLoad>|null} [suggestion]
 * @returns {string[]} no lines when there is no assessment to describe
 */
export function formatUnitSuggestion(unit, suggestion) {
  if (!unit || !unit.metrics) return [];
  const { metrics, limits } = unit;
  const ceiling = limits === null || limits === undefined
    ? null
    : [limits.paths ?? 'off', limits.kilobytes ?? 'off', limits.assertions ?? 'off'].join('/');
  let verdict = ' — unit check off';
  if (ceiling !== null) verdict = `${unit.over ? ' — over ' : ' — within '}${ceiling}`;
  const lines = [`review unit: ${metrics.paths} path(s), ${formatKilobytes(metrics.kilobytes)}, ${metrics.assertions} obligation(s)${verdict}`];
  const chunks = Array.isArray(suggestion?.chunks) ? suggestion.chunks : [];
  // 8 lines total: the header, then either every chunk (up to 7) or 6 chunks and the counted tail.
  const shown = chunks.length > 7 ? 6 : chunks.length;
  for (let index = 0; index < shown; index += 1) lines.push(formatChunkLine(chunks[index]));
  if (chunks.length > shown) lines.push(`  … (+${chunks.length - shown} more chunk(s))`);
  return lines;
}

/** One chunk of a unit message: its load, its intent, and at most three names. */
function formatChunkLine(chunk) {
  const sample = chunk.paths.slice(0, 3).join(', ');
  const more = chunk.paths.length > 3 ? `, … (+${chunk.paths.length - 3} more)` : '';
  const oversized = chunk.oversized ? ' (oversized)' : '';
  // A caller that knows only names (prepare, before the snapshot exists) has no
  // byte sizes; saying "0 B" there would read as measured, so the load is omitted.
  const load = chunk.bytes > 0 ? `, ${formatKilobytes(chunk.bytes / 1_000)}` : '';
  return `  chunk ${chunk.index}: ${chunk.count} path(s)${load} — ${chunk.label}${oversized} (${sample}${more})`;
}

/**
 * A kilobyte count for a unit line: `512 B`, `412 KB`, `1.8 MB`. Unknown input is `unknown`. One
 * kilobyte is 1000 bytes, the unit `formatDiffSize` prints, but without the fixed decimal a
 * two-digit size does not need.
 *
 * @param {number} kilobytes
 * @returns {string}
 */
function formatKilobytes(kilobytes) {
  if (typeof kilobytes !== 'number' || !Number.isFinite(kilobytes) || kilobytes < 0) return 'unknown';
  if (kilobytes < 1) return `${Math.round(kilobytes * 1_000)} B`;
  if (kilobytes < 1_000) return `${Math.round(kilobytes)} KB`;
  return `${(kilobytes / 1_000).toFixed(1)} MB`;
}

/**
 * A readable size for one log line: `512 B`, `2.0 KB`, `1.8 MB`. Unknown input is `unknown`.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatDiffSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'unknown';
  if (bytes < 1_000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

// One measured quantity as a non-negative integer. A size or a count cannot be negative, and an
// unknown one is no load: comparing a raw -5 against a ceiling would quietly pass for a diff whose
// size was never read, so the measurement is pinned to the honest floor instead.
function measure(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

// One configured unit ceiling: a finite non-negative number, or null when that metric is uncapped.
function unitLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : null;
}

// Whether a measurement is past a ceiling. No ceiling, no excess.
function exceeds(metric, limit) {
  return typeof limit === 'number' && metric > limit;
}

// One split ceiling: a positive finite number, or null when that ceiling was not configured.
function splitCeiling(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// Resolve one path's byte size from the parallel array or the map the caller supplied.
function sizeLookup(pathBytes) {
  if (Array.isArray(pathBytes)) return index => pathBytes[index];
  if (pathBytes && typeof pathBytes.get === 'function') return (_index, file) => pathBytes.get(file);
  return () => undefined;
}
