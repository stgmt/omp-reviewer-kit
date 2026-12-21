import { DEFAULT_MAX_BYTES } from './diff-budget.mjs';
import { diffBlockPaths } from './diff-identity.mjs';

const MAX_CHECKS = 12;

// Keep identifier-shaped literals for key lookups, not examples in messages or comments.
function codeOnly(row) {
  return row.slice(1).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\/\/.*|#.*|\/\*.*/g,
    token => /^["'`][\w.-]+["'`]$|^`json:"/.test(token) ? token : ' ').trim();
}

// A comma-ok lookup can miss a mixed-case key even if neither spelling is in the diff.
const KEY_ACCESS = /\[(?:["'`][\w.-]+["'`]|[\w.]*key|k)\]|,\s*\w+\s*:?=\s*[\w.]+\[[\w.]+\]|\b(?:get|set|lookup|getenv)\s*\(\s*(?:\w+,\s*)?["'`]|key\s*[:=]+\s*["'`]|`json:"/i;
const KEY_CASE = /["'`][\w-]+\.[\w-]+_[\w-]+["'`]|\b(?:tolowercase|touppercase|tolower|toupper|casefold|equalfold)\s*\(/i;

const RULES = [
  ['clock', /\b(?:time\.(?:Now|time)|Date\.now|datetime\.(?:utc)?now|new Date)\s*\(\s*\)/,
    'Check the project clock policy; compare behavior at a fixed time and across the relevant time boundary.'],
  ['key', new RegExp(`${KEY_ACCESS.source}|${KEY_CASE.source}`, 'i'),
    'Round-trip accepted mixed-case keys through storage and the real reader. Distinguish aliases from a missing key; check for false drift or defaults.'],
  ['entry', /^(?:(?:async\s+)?(?:func|function|def)\s+|export\s+(?!type\b|interface\b)|(?:module\.)?exports[.= ]|public\s+)|\b(?:startup|bootstrap|onStartup|main)\s*\(/,
    'Exercise the public entry or startup twice and observe the real consumer. Would disconnecting this call fail the check?'],
  ['format', /\b(?:parse|decode|encode|marshal|unmarshal|serialize|deserialize|export|stringify|loads|dumps)\w*\s*\(/i,
    'Round-trip real exported bytes through the parser and consumer; contrast valid, empty and malformed inputs.'],
  ['branch', /^(?:}\s*)?(?:if|elif|else|switch|case|when|unless)\b|\s\?\s/,
    'Drive both outcomes of the changed branch from a caller and compare observable results.'],
  ['boundary', /(?:<=|>=|\s[<>]\s|[!=]==?\s*0\b)/,
    'Try just below, exactly at and just above the changed boundary.'],
  ['default', /\?\?|\bdefault\s*:|\|\|\s*(?:["'`\d[{]|true\b|false\b)/,
    'Compare omitted input with an explicit value, including valid zero or false; check which default reaches the consumer.'],
  ['error', /(?:^|[\s}])(?:throw|raise|catch|except|panic)\b|\berr\s*!=\s*nil|\breturn\s+(?:nil,\s*)?err\b/,
    'Force failure and verify the caller sees the intended error and no partial success.'],
  ['effect', /\b(?:save|insert|update|delete|write(?:File|FileSync)?|remove|send|publish|emit|commit|exec|retry|upsert|create)\s*\(/i,
    'Observe the persisted or emitted effect, then repeat the operation after success and failure; check for unintended duplicates.'],
];

// Validate counts before using either coordinate. Context advances both cursors;
// Git's no-final-newline marker advances neither.
function changes(hunk) {
  const [range, ...lines] = hunk.split('\n');
  const match = /^-(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(range);
  if (!match) return null;
  let old = Number(match[1]), line = Number(match[3]);
  const oldEnd = old + Number(match[2] ?? 1), end = line + Number(match[4] ?? 1);
  if (![oldEnd, end].every(Number.isSafeInteger) || (!old && oldEnd) || (!line && end)) return null;
  const delta = [];
  let removed = null;
  for (const row of lines) {
    if (row.length > 4096) return null;
    if (row.startsWith('-')) {
      if (/\w/.test(codeOnly(row))) removed ??= old;
      old++;
    } else if (row.startsWith('+')) {
      const code = codeOnly(row);
      if (code) removed = null;
      delta.push({ line: line++, code });
    } else if (row.startsWith(' ')) {
      if (removed) delta.push({ line: removed, removal: true });
      removed = null;
      old++;
      line++;
    } else if (row && !row.startsWith('\\')) return null;
  }
  if (removed) delta.push({ line: removed, removal: true });
  return old === oldEnd && line === end ? delta : null;
}

/** Leads for the author and Scout, never findings or evidence that a test exists. */
export function coveragePlan({ diff, entries, profile, diagnostics = false }) {
  const plan = { schema: 'coverage-plan@1', profile, status: 'advisory', evidence: 'unproven' };
  // Keep author-only diagnostics out of the serialized Scout assignment. A skipped
  // scan has unknown cardinality; only sampling a completed scan gives an exact count.
  if (diagnostics) Object.assign(plan, { omittedChecks: null, scan: 'not-checked' });
  if (diff.length > DEFAULT_MAX_BYTES) return { ...plan, partial: true, checks: [] };
  const checks = [];
  const classes = new Map(entries.map(e => [e.path, e.fileClass]));
  const missing = new Set(classes.keys());
  let partial = false;
  // Equal staged blobs are one lead, not a test obligation for each copy. Prefer a source
  // path if present. Patches without an index line can still repeat identical hunks.
  const files = new Map();
  for (const block of diff.toString('utf8').split(/^diff --git /m).slice(1)) {
    const [header, ...hunks] = block.split(/\n@@ /);
    const { oldPath, newPath } = diffBlockPaths(header);
    const deleted = !newPath || /^deleted file mode /m.test(header);
    const path = deleted ? oldPath : newPath;
    missing.delete(oldPath);
    missing.delete(newPath);
    const type = classes.get(path);
    if (!type || (!hunks.length && /^(?:---|\+\+\+) /m.test(header))) partial = true;
    if (type !== 'executable' && type !== 'data') continue;
    const index = /^index ([a-f0-9]+)\.\.([a-f0-9]+)/m.exec(header);
    const identity = index?.[deleted ? 1 : 2] ?? (hunks.length ? hunks.join('\n@@ ') : block);
    const key = `${type}:${deleted}:${identity}`;
    if (!files.has(key) || /(^|\/)src\//.test(path)) files.set(key, { header, hunks, path, oldPath, deleted, type });
  }
  for (const { header, hunks, path, oldPath, deleted, type } of files.values()) {
    if (/^(?:GIT binary patch|Binary files .* differ)$/m.test(header)) {
      checks.push({ kind: 'binary', path, side: deleted ? 'old' : 'new', line: null,
        check: 'Check the real loader with the changed binary or its absence; compare the expected observable result.' });
      continue;
    }
    if (type !== 'executable') continue;
    const seen = new Set();
    for (const hunk of hunks) {
      const delta = changes(hunk);
      if (!delta) { partial = true; continue; }
      for (const { line, code, removal } of delta) {
        if (removal) {
          if (!seen.has('removal')) checks.push({ kind: 'removal', path: oldPath, side: 'old', line,
            check: 'Exercise the former caller after removal; verify the intended fallback or absence of the old effect.' });
          seen.add('removal');
          continue;
        }
        for (const [kind, pattern, check] of RULES) {
          if (seen.has(kind) || !pattern.test(code)) continue;
          seen.add(kind);
          checks.push({ kind, path, side: 'new', line, check });
        }
      }
    }
  }
  // Repeated branches must not crowd a different signal out of the preview.
  const first = new Map(), second = new Map();
  for (const item of checks) {
    const group = first.has(item.kind) ? second : first;
    if (!group.has(item.kind)) group.set(item.kind, item);
  }
  const sample = [...first.values(), ...second.values()].slice(0, MAX_CHECKS);
  if (diagnostics) {
    plan.scan = partial || missing.size ? 'partial' : 'checked';
    plan.omittedChecks = checks.length - sample.length;
  }
  return { ...plan, partial: partial || missing.size > 0 || sample.length < checks.length, checks: sample };
}
