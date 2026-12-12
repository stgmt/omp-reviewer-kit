// How large a staged change may be before the review refuses to spend a model on it. One policy
// module: the configured limits, the verdict for one diff, the split a refusal suggests, and the
// human-readable sizes the host and the report print. A malformed configuration is refused, never
// replaced by a silent default.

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
