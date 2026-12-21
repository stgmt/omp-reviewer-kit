import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../infra/atomic-json-file.mjs';
import { repoIdentity } from '../infra/repo-identity.mjs';
import { CommitSnapshot } from '../domain/commit-snapshot.mjs';
import { previousResponse } from '../infra/review-session.mjs';

export const MAX_COMMIT_CONTEXT_BYTES = 16 * 1024;

const PROTOCOL = 'omp-reviewer-kit/commit-context';
const REQUEST_FILE = 'request.json';
const CONTEXT_FILE = 'context.json';
// Allow for the envelope and the two-space indentation used by writeJsonAtomic.
const MAX_PACK_BYTES = MAX_COMMIT_CONTEXT_BYTES * 13 + 512;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const isHex = value => typeof value === 'string' && !/[^0-9a-f]/u.test(value);
const isDigest = value => isHex(value) && value.length === 64;
const isOid = value => isHex(value) && (value.length === 40 || value.length === 64);
const isHead = value => value === null || isOid(value);
const isText = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');

function hasFields(value, required, optional = []) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function isPathList(value) {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0')) return false;
  }
  return true;
}

function canonicalScope(scope, repo = null) {
  if (!hasFields(scope, ['repo', 'headOid', 'baseTreeOid', 'treeOid', 'paths', 'excludedPaths'], ['mergeHead'])
    || (Object.hasOwn(scope, 'mergeHead') && (!isOid(scope.mergeHead) || scope.mergeHead.length !== scope.headOid?.length || scope.mergeHead === scope.headOid))
    || typeof scope.repo !== 'string' || !path.isAbsolute(scope.repo)
    || !isHead(scope.headOid) || !isOid(scope.baseTreeOid) || !isOid(scope.treeOid)
    || scope.baseTreeOid.length !== scope.treeOid.length
    || (scope.headOid !== null && scope.headOid.length !== scope.treeOid.length)
    || !isPathList(scope.paths) || !isPathList(scope.excludedPaths)) return null;
  return {
    repo: repo ?? repoIdentity(scope.repo),
    headOid: scope.headOid,
    ...(scope.mergeHead && { mergeHead: scope.mergeHead }),
    baseTreeOid: scope.baseTreeOid,
    treeOid: scope.treeOid,
    paths: [...scope.paths],
    excludedPaths: [...scope.excludedPaths],
  };
}

export function sameCommitContextScope(scope, identity) {
  if (!isHead(scope?.headOid) || !isOid(scope?.treeOid)
    || !new CommitSnapshot(scope).matches(identity)) return false;
  const repo = repoIdentity(scope.repo);
  return repo !== null && (scope.repo === identity.repo || repo === repoIdentity(identity.repo));
}

function isFocusPath(value) {
  return typeof value === 'string' && !/[\\:\u0000-\u001f\u007f]/u.test(value)
    && value.split('/').every(part => part.length > 0 && !/[. ]$/u.test(part));
}

function canonicalList(rows, normalize) {
  if (!Array.isArray(rows)) return null;
  const result = [];
  for (const row of rows) {
    const normalized = normalize(row);
    if (normalized === null) return null;
    result.push(normalized);
  }
  return result;
}

function canonicalIntent(value) {
  if (value?.status === 'unknown') {
    return hasFields(value, ['status', 'reason']) && isText(value.reason)
      ? { status: value.status, reason: value.reason } : null;
  }
  if (value?.status !== 'known' || !hasFields(value, ['status', 'checks'])) return null;
  const checks = canonicalList(value.checks, row => (
    hasFields(row, ['kind', 'text', 'source']) && (row.kind === 'requirement' || row.kind === 'prohibition')
    && isText(row.text) && isText(row.source) ? { kind: row.kind, text: row.text, source: row.source } : null
  ));
  return checks?.length ? { status: value.status, checks } : null;
}

/**
 * Field-level validation of one author context payload, without touching the store: the same
 * rules `contextPayload` enforces, reported as problems an author can fix before submitting.
 *
 * @param {unknown} value
 * @returns {{ ok: boolean, problems: Array<{ field: string, reason: string }>, context: object|null, contextDigest: string|null }}
 */
export function validateCommitContext(value) {
  const problems = [];
  const problem = (field, reason) => problems.push({ field, reason });
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, problems: [{ field: '$', reason: 'context must be a JSON object' }], context: null, contextDigest: null };
  }
  for (const key of Object.keys(value)) {
    if (!['delivery', 'intent', 'focus', 'unknowns', 'evidence_ids', 'task_id', 'previous_run_id'].includes(key)) problem(key, 'unknown field');
  }
  if (!Object.hasOwn(value, 'delivery')) problem('delivery', 'is required (complete | partial | unknown)');
  else if (!['complete', 'partial', 'unknown'].includes(value.delivery)) problem('delivery', 'must be complete, partial, or unknown');
  if (!Object.hasOwn(value, 'intent')) {
    problem('intent', 'is required');
  } else if (!value.intent || typeof value.intent !== 'object' || Array.isArray(value.intent)) {
    problem('intent', 'must be an object');
  } else if (value.intent.status === 'unknown') {
    for (const key of Object.keys(value.intent)) if (!['status', 'reason'].includes(key)) problem(`intent.${key}`, 'unknown field');
    if (!isText(value.intent.reason)) problem('intent.reason', 'must state why the task agreement is unavailable');
  } else if (value.intent.status === 'known') {
    for (const key of Object.keys(value.intent)) if (!['status', 'checks'].includes(key)) problem(`intent.${key}`, 'unknown field');
    if (!Array.isArray(value.intent.checks) || value.intent.checks.length === 0) {
      problem('intent.checks', 'must be a non-empty array for sourced intent (or use intent.status "unknown")');
    } else {
      value.intent.checks.forEach((row, index) => {
        const field = `intent.checks[${index}]`;
        if (!row || typeof row !== 'object' || Array.isArray(row)) { problem(field, 'must be an object'); return; }
        for (const key of Object.keys(row)) if (!['kind', 'text', 'source'].includes(key)) problem(`${field}.${key}`, 'unknown field');
        if (!['requirement', 'prohibition'].includes(row.kind)) problem(`${field}.kind`, 'must be requirement or prohibition');
        if (!isText(row.text)) problem(`${field}.text`, 'must state the requirement or prohibition');
        if (!isText(row.source)) problem(`${field}.source`, 'must name where the agreement comes from');
      });
    }
  } else {
    problem('intent.status', 'must be "known" or "unknown"');
  }
  if (Object.hasOwn(value, 'focus')) {
    if (!Array.isArray(value.focus)) problem('focus', 'must be an array');
    else value.focus.forEach((row, index) => {
      const field = `focus[${index}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row)) { problem(field, 'must be an object'); return; }
      for (const key of Object.keys(row)) if (!['path', 'scenario'].includes(key)) problem(`${field}.${key}`, 'unknown field');
      if (!isFocusPath(row.path)) problem(`${field}.path`, 'must be a repository-relative path');
      if (!isText(row.scenario)) problem(`${field}.scenario`, 'must name the riskiest scenario');
    });
  }
  if (Object.hasOwn(value, 'unknowns')) {
    if (!Array.isArray(value.unknowns)) problem('unknowns', 'must be an array of strings');
    else value.unknowns.forEach((row, index) => {
      if (!isText(row)) problem(`unknowns[${index}]`, 'must be a non-empty string');
    });
  }
  for (const { field, reason } of linkageProblems(value)) problem(field, reason);
  let payload = null;
  if (problems.length === 0) {
    payload = contextPayload(value);
    if (!payload) problem('$', `payload does not fit the context schema within ${MAX_COMMIT_CONTEXT_BYTES} UTF-8 bytes`);
  }
  return { ok: problems.length === 0 && payload !== null, problems, context: payload?.context ?? null, contextDigest: payload?.contextDigest ?? null };
}

/** The JSON template `--context init` writes: valid as-is in its unknown-intent form. */
export function commitContextTemplate() {
  return {
    delivery: 'unknown',
    intent: { status: 'unknown', reason: 'TODO: explain what source was unavailable' },
  };
}

function linkageProblems(value) {
  const problems = [];
  if (Object.hasOwn(value, 'evidence_ids')) {
    const ids = value.evidence_ids;
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || !ids.every(id => isText(id) && /^E-[a-zA-Z0-9_-]+-\d+$/u.test(id))) {
      problems.push({ field: 'evidence_ids', reason: 'expected distinct E-<slug>-<n> identifiers' });
    }
  }
  for (const field of ['task_id', 'previous_run_id']) {
    if (Object.hasOwn(value, field) && (!isText(value[field]) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(value[field]))) {
      problems.push({ field, reason: 'expected a short task or run identifier' });
    }
  }
  if (value.previous_run_id && !value.task_id) problems.push({ field: 'task_id', reason: 'required for a linked round' });
  return problems;
}

function contextPayload(value) {
  if (!hasFields(value, ['delivery', 'intent'], ['focus', 'unknowns', 'evidence_ids', 'task_id', 'previous_run_id'])
    || !['complete', 'partial', 'unknown'].includes(value.delivery)) return null;
  const intent = canonicalIntent(value.intent);
  if (!intent) return null;
  const context = { delivery: value.delivery, intent };
  if (Object.hasOwn(value, 'focus')) {
    const focus = canonicalList(value.focus, row => (
      hasFields(row, ['path', 'scenario']) && isFocusPath(row.path) && isText(row.scenario)
        ? { path: row.path, scenario: row.scenario } : null
    ));
    if (!focus) return null;
    context.focus = focus;
  }
  if (Object.hasOwn(value, 'unknowns')) {
    const unknowns = canonicalList(value.unknowns, text => isText(text) ? text : null);
    if (!unknowns) return null;
    context.unknowns = unknowns;
  }
  if (linkageProblems(value).length) return null;
  for (const key of ['evidence_ids', 'task_id', 'previous_run_id']) {
    if (Object.hasOwn(value, key)) context[key] = value[key];
  }
  const json = JSON.stringify(context);
  if (Buffer.byteLength(json, 'utf8') > MAX_COMMIT_CONTEXT_BYTES) return null;
  return { contextDigest: sha256(json), context };
}

/**
 * The real spelling of a path whose tail may not exist yet: the existing ancestor is resolved, the
 * missing segments are appended. Windows 8.3 short names make a lexical comparison disagree with a
 * real path even when both name the same directory, so the containment check must not compare them.
 *
 * @param {string} value
 * @returns {string}
 */
function canonicalPath(value) {
  const resolved = path.resolve(value);
  let current = resolved;
  const missing = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function storeDir(repo, env) {
  const root = path.resolve(env.OMP_REVIEW_KIT_CONTEXT_DIR || path.join(homedir(), '.omp', 'review-kit-context'));
  const relative = path.relative(canonicalPath(repo), canonicalPath(root));
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
    throw new Error('Commit context state must be stored outside the repository.');
  }
  return path.join(root, sha256(repo));
}

function target(repo, id, env) {
  const key = repoIdentity(repo);
  if (!key || !isDigest(id)) throw new Error('Invalid repository or commit context request ID.');
  return { key, dir: path.join(storeDir(key, env), id) };
}

function makeRequest(scope) {
  const id = sha256(JSON.stringify([PROTOCOL, scope.repo, ...new CommitSnapshot(scope).keyParts]));
  const request = { protocol: PROTOCOL, id, scope };
  return { ...request, requestDigest: sha256(JSON.stringify(request)) };
}

// Undefined means absent; null means malformed. Other filesystem errors are not misses.
function readJson(file, maxBytes = Infinity) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (bytes.length > maxBytes) return null;
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return null;
    throw error;
  }
}

function loadRequest(dir, id, repo) {
  const value = readJson(path.join(dir, REQUEST_FILE));
  if (value === undefined) return undefined;
  if (!hasFields(value, ['protocol', 'id', 'scope', 'requestDigest']) || value.protocol !== PROTOCOL
    || value.id !== id || value.scope?.repo !== repo) return null;
  const scope = canonicalScope(value.scope, repo);
  if (!scope?.paths.length) return null;
  const request = makeRequest(scope);
  return request.id === id && request.requestDigest === value.requestDigest ? request : null;
}

function requireStoredRequest(dir, id, key) {
  const request = loadRequest(dir, id, key);
  if (!request) throw new Error('Commit context request is missing or invalid for this worktree.');
  return request;
}

function required({ id, scope }, reason) {
  return { state: 'required', id, scope, reason };
}

function ready({ id, scope, requestDigest }, payload) {
  return { state: 'ready', id, scope, requestDigest, ...payload };
}

function readState(dir, request) {
  const value = readJson(path.join(dir, CONTEXT_FILE), MAX_PACK_BYTES);
  if (value === undefined) return required(request, 'missing');
  if (hasFields(value, ['protocol', 'id', 'requestDigest', 'contextDigest', 'context'])
    && value.protocol === PROTOCOL && value.id === request.id && value.requestDigest === request.requestDigest) {
    const payload = contextPayload(value.context);
    if (payload && payload.contextDigest === value.contextDigest) return ready(request, payload);
  }
  return required(request, 'invalid');
}

export async function requestCommitContext({ scope, env = process.env, inspectOnly = false }) {
  const canonical = canonicalScope(scope);
  if (!canonical?.repo) throw new Error('Invalid frozen commit context scope.');
  if (canonical.paths.length === 0) return { state: 'skipped' };
  const request = makeRequest(canonical);
  const dir = path.join(storeDir(canonical.repo, env), request.id);
  const stored = loadRequest(dir, request.id, canonical.repo);
  if (stored?.requestDigest === request.requestDigest) return readState(dir, request);
  if (!inspectOnly) await writeJsonAtomic(dir, REQUEST_FILE, request);
  return required(request, stored === undefined ? 'missing' : 'invalid');
}

export async function submitCommitContext({ repo, id, context, env = process.env }) {
  const payload = contextPayload(context);
  if (!payload) throw new Error(`Invalid commit context: expected the author schema within ${MAX_COMMIT_CONTEXT_BYTES} UTF-8 bytes.`);
  const { dir, key } = target(repo, id, env);
  const request = requireStoredRequest(dir, id, key);
  if (payload.context.previous_run_id) {
    await previousResponse({ scope: request.scope, env, context: payload.context });
  }
  if (payload.context.evidence_ids?.length) {
    const { loadBaseEvidence, loadStagedEvidence } = await import('../native/evidence/manifest.mjs');
    const { evidenceAdmission } = await import('../domain/review-policy.mjs');
    const { headOid, paths, treeOid } = request.scope;
    const base = loadBaseEvidence({ repo, headOid, changedPaths: paths, env });
    const staged = loadStagedEvidence({ repo, treeOid, changedPaths: paths, env });
    const { problems } = evidenceAdmission(paths, base, payload.context.evidence_ids, staged);
    if (problems.length) throw new Error(problems.map(p => p.reason).join('; '));
  }
  await writeJsonAtomic(dir, CONTEXT_FILE, { protocol: PROTOCOL, id, requestDigest: request.requestDigest, ...payload });
  return ready(request, payload);
}

/** Both local files are checked without yielding at the native host's admission boundary. */
export function readPreparedCommitContext({ repo, id, requestDigest, contextDigest, env = process.env }) {
  if (!isDigest(requestDigest) || !isDigest(contextDigest)) throw new Error('Invalid prepared commit context digests.');
  const { dir, key } = target(repo, id, env);
  const request = requireStoredRequest(dir, id, key);
  if (request.requestDigest === requestDigest) {
    const state = readState(dir, request);
    if (state.state === 'ready' && state.contextDigest === contextDigest) return state;
  }
  throw new Error('Prepared commit context is missing, invalid, or changed.');
}

/**
 * The most recently submitted ready context whose request was made at an ancestor of `headOid`
 * or that head itself. An unborn branch has no verifiable ancestry in either direction.
 * A suggestion is never submitted automatically.
 *
 * @param {{ repo: string, headOid?: string|null, env?: NodeJS.ProcessEnv, isAncestor?: (ancestor: string, head: string) => boolean }} input
 * @returns {Promise<{ id: string, headOid: string|null, context: object, contextDigest: string }|null>}
 */
export async function findAncestorContext(options = {}) {
  const { repo, headOid = null, env = process.env, isAncestor = null } = options;
  const key = repoIdentity(repo);
  if (!key) return null;
  let entries;
  try {
    entries = await readdir(storeDir(key, env), { withFileTypes: true });
  } catch {
    return null;
  }
  const ancestorOf = isAncestor ?? ((ancestor, head) => {
    try {
      execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', ancestor, head], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });
  const candidates = [];
  for (const entry of entries.filter(item => item.isDirectory() && isDigest(item.name))) {
    const dir = path.join(storeDir(key, env), entry.name);
    const request = loadRequest(dir, entry.name, key);
    if (!request) continue;
    const state = readState(dir, request);
    if (state.state !== 'ready') continue;
    const ancestorHead = request.scope.headOid;
    if (ancestorHead === null || headOid === null || !ancestorOf(ancestorHead, headOid)) continue;
    let mtime = 0;
    try { mtime = (await stat(path.join(dir, CONTEXT_FILE))).mtimeMs; } catch { /* order is best-effort */ }
    candidates.push({ id: entry.name, headOid: ancestorHead, context: state.context, contextDigest: state.contextDigest, mtime });
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const [newest] = candidates;
  return newest ? { id: newest.id, headOid: newest.headOid, context: newest.context, contextDigest: newest.contextDigest } : null;
}

export async function showCommitContexts({ repo, id = null, env = process.env }) {
  if (id !== null) {
    const { dir, key } = target(repo, id, env);
    return [readState(dir, requireStoredRequest(dir, id, key))];
  }
  const key = repoIdentity(repo);
  if (!key) throw new Error('Invalid repository for commit context.');
  const root = storeDir(key, env);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const results = [];
  for (const name of entries.filter(entry => entry.isDirectory() && isDigest(entry.name)).map(entry => entry.name).sort()) {
    const dir = path.join(root, name);
    const request = loadRequest(dir, name, key);
    if (request === null) throw new Error('Commit context request is invalid for this worktree.');
    if (request) results.push(readState(dir, request));
  }
  return results;
}
