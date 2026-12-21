import { lstatSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeJsonAtomic } from '../infra/atomic-json-file.mjs';
import { StagedTree } from '../infra/staged-tree.mjs';
import { CommitSnapshot } from '../domain/commit-snapshot.mjs';
import { externalStorage, repoIdentity } from '../infra/repo-identity.mjs';
import { sameCommitContextScope } from './commit-context.mjs';
import { sha256 } from '../native/evidence/manifest.mjs';

const protocol = 'omp-reviewer-kit/review-objections@1';
const digest = value => sha256(JSON.stringify(value));
const text = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');

function fail(code, message) {
  const error = new Error(`OBJECTION_${code}: ${message}`);
  error.code = `OBJECTION_${code}`;
  throw error;
}

const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key));
const words = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function citations(evidence) {
  if (!Array.isArray(evidence) || !evidence.length) fail('EVIDENCE', 'expected at least one frozen-tree citation');
  return Array.from(evidence, ref => {
    if (!exact(ref, ['path', 'line', 'quote']) || !text(ref.path) || /[\\:\u0000-\u001f]/u.test(ref.path)
      || ref.path.split('/').some(part => !part || part === '.' || part === '..')
      || !Number.isSafeInteger(ref.line) || ref.line < 1 || !text(ref.quote)) {
      fail('EVIDENCE', 'expected a relative path, positive line and non-empty quote');
    }
    return { path: ref.path, line: ref.line, quote: ref.quote };
  });
}

async function checkEvidence(scope, env, evidence, cache = new Map()) {
  const tree = StagedTree.from({ repo: scope.repo, env, treeOid: scope.treeOid });
  for (const ref of evidence) {
    if (!cache.has(ref.path)) cache.set(ref.path, await tree.lines(ref.path).catch(() => []));
    if (!cache.get(ref.path)[ref.line - 1]?.includes(ref.quote)) {
      fail('EVIDENCE', `cannot verify quote at ${ref.path}:${ref.line} in frozen tree`);
    }
  }
}

function scopeIdentity(scope) {
  const { repo, headOid, treeOid, mergeHead } = scope ?? {};
  const key = repoIdentity(repo);
  if (!key || !path.isAbsolute(repo) || !sameCommitContextScope(scope, { repo: key, headOid, treeOid, mergeHead })) {
    fail('SCOPE', 'invalid frozen scope');
  }
  return { repoIdentity: key, headOid, treeOid, ...(mergeHead && { mergeHead }) };
}

function target(scope, env) {
  const identity = scopeIdentity(scope);
  const { repoIdentity: key } = identity;
  const root = path.resolve(env.OMP_REVIEW_KIT_OBJECTIONS_DIR || path.join(homedir(), '.omp', 'review-kit-objections'));
  let dir;
  try { dir = externalStorage(key, root); } catch (error) { fail('STORE', error.message); }
  for (const id of [sha256(key), digest([protocol, key, ...new CommitSnapshot(identity).keyParts])]) {
    dir = path.join(dir, id);
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || repoIdentity(dir) === key)) fail('STORE', 'invalid storage directory');
  }
  return { dir, identity };
}

const tokens = quote => (quote.match(/[\p{L}\p{N}_]{3,}/gu) ?? []).map(words).filter(term => term.length >= 3);

function record(identity, runId, finding, { observation, counterfact, evidence }) {
  if (!text(runId) || !text(finding?.id) || !text(observation) || !text(counterfact)
    || !words(observation) || !words(counterfact) || words(observation) === words(counterfact)) {
    fail('INPUT', 'expected a distinct observation and counterfact');
  }
  const origin = { ...identity, runId, findingId: finding.id };
  const body = { finding, observation, counterfact, evidence: citations(evidence) };
  if (!body.evidence.some(ref => tokens(ref.quote).length)) fail('EVIDENCE', 'cite a token with at least three letters or digits');
  const hash = digest([protocol, origin, body]);
  const receipt = { id: `O-${hash.slice(0, 24)}`, hash, ...origin };
  return { receipt, full: { ...receipt, ...body } };
}

export async function submitObjection({ scope, env = process.env, source, findingId, objection }) {
  const { dir, identity } = target(scope, env);
  if (source?.verdict !== 'BLOCK' || !text(source.runId) || !Array.isArray(source.blockers)
    || source.repoIdentity !== identity.repoIdentity || !new CommitSnapshot(identity).matches(source)) {
    fail('SOURCE', 'expected a BLOCK from this repository, HEAD and staged tree');
  }
  const matches = source.blockers.filter(item => item?.id === findingId);
  const aliases = source.blockers.filter(item => item?.legacyId === findingId && item.id !== findingId);
  if (aliases.length) fail('SOURCE', 'Use the exact address from this run: ' + [...matches, ...aliases].map(row => row.id).join(', '));
  if (!text(findingId) || matches.length !== 1) fail('SOURCE', 'missing or ambiguous blocker ID');
  if (!exact(objection, ['observation', 'counterfact', 'evidence'])) {
    fail('INPUT', 'expected observation, counterfact and evidence only');
  }
  const { receipt, full } = record(identity, source.runId, matches[0], objection);
  await checkEvidence(scope, env, full.evidence);
  const name = `${receipt.id}.json`;
  // A replay has its own run ID, but repeating the same argument must not buy another model turn.
  const normalize = value => value.trim().replace(/\s+/gu, ' ');
  const argument = row => digest([row.findingId, normalize(row.observation), normalize(row.counterfact),
    [...new Set(row.evidence.map(ref => digest(ref)))].sort()]);
  const existing = (await readObjections({ scope, env })).find(row => argument(row) === argument(full));
  if (existing) return record(identity, existing.runId, existing.finding, existing).receipt;
  await writeJsonAtomic(dir, name, full);
  return receipt;
}

function verified(row, identity) {
  if (!row) return false;
  const { full } = record(identity, row.runId, row.finding, row);
  return isDeepStrictEqual(row, full);
}

export async function readObjections({ scope, env = process.env }) {
  const { dir, identity } = target(scope, env);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const objections = [];
  const cache = new Map();
  for (const entry of entries) {
    // Only the atomic writer's in-flight file is outside the published set.
    if (/^\.O-[a-f0-9]{24}\.json\.\d+\.[a-z0-9]+\.[a-z0-9]+\.tmp$/u.test(entry.name)) continue;
    if (!entry.isFile()) fail('STORE', 'unexpected directory or link in objection store');
    const bytes = await readFile(path.join(dir, entry.name));
    try {
      const row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (`${row.id}.json` !== entry.name || !verified(row, identity)) fail('STORE', 'digest mismatch');
      await checkEvidence(scope, env, row.evidence, cache);
      objections.push(row);
    } catch (error) {
      fail('STORE', `invalid objection ${entry.name}: ${error.message}`);
    }
  }
  return objections.sort((a, b) => a.id.localeCompare(b.id));
}

async function checkAnswer(row, answer, scope, env, cache) {
  const keys = ['objection_id', 'objection_hash', 'status', 'checked_fact', 'reason', 'evidence'];
  if (!exact(answer, keys) || !text(answer.checked_fact) || !text(answer.reason)
    || [answer.checked_fact, answer.reason].some(s => /(?:…|\.{3}|\[truncated\])\s*$/iu.test(s))) {
    fail('INVALID', `${row.id} incomplete or truncated answer`);
  }
  if (answer.objection_hash !== row.hash) fail('STALE', `${row.id} answer hash mismatch`);
  if (!['upheld', 'overturned', 'fixed', 'unsettled'].includes(answer.status)) fail('INVALID', `${row.id} unknown status`);
  const evidence = citations(answer.evidence);
  const factTokens = new Set(tokens(answer.checked_fact));
  const grounded = evidence.some(ref => row.evidence.some(original => original.path === ref.path && original.line === ref.line)
    && tokens(ref.quote).some(term => factTokens.has(term)));
  if (!grounded) fail('INVALID', row.id + ' checked fact must name a quoted token on a challenged line');
  const given = [row.observation, row.counterfact, ...Object.values(row.finding), answer.status,
    ...row.evidence.map(ref => ref.quote), ...evidence.map(ref => ref.quote)];
  const echoes = given.filter(text).map(words).filter(s => s.length >= 5);
  for (const statement of [answer.checked_fact, answer.reason]) {
    const normalized = words(statement);
    // Strip whole statements before embedded quotes: otherwise an echo can look new.
    const original = echoes.sort((a, b) => b.length - a.length).reduce((s, echo) => s.replaceAll(echo, ''), normalized);
    if (original.length < 8 || !/[\p{L}\p{N}]\s+\S+\s+\S+/u.test(statement)) fail('INVALID', `${row.id} needs an independent checked fact and rationale`);
    echoes.push(normalized);
  }
  await checkEvidence(scope, env, evidence, cache);
}

// Additive reasons only. Even a complete rebuttal never clears another gate's decision.
export async function evaluateObjections({ objections, decisions, scope, env = process.env }) {
  const answers = Array.isArray(decisions) ? decisions : [];
  const validated = [];
  const reasons = [];
  if (!Array.isArray(objections)) return { reasons: ['OBJECTION_INVALID: missing objection set'], answers };
  const ids = new Set(objections.map(row => row?.id));
  if (ids.size !== objections.length) reasons.push('OBJECTION_DUPLICATE: repeated objection ID');
  for (const answer of answers) {
    if (!ids.has(answer?.objection_id)) reasons.push('OBJECTION_UNKNOWN: unexpected answer ID');
  }
  const cache = new Map();
  let identity;
  for (const row of objections) {
    try {
      identity ??= scopeIdentity(scope);
      if (!verified(row, identity)) fail('STALE', 'objection does not match the frozen scope or digest');
      const matches = answers.filter(item => item?.objection_id === row.id);
      if (!matches.length) fail('MISSING', `${row.id} has no answer`);
      if (matches.length > 1) fail('DUPLICATE', `${row.id} has multiple answers`);
      const [answer] = matches;
      await checkAnswer(row, answer, scope, env, cache);
      if (ids.size === objections.length) validated.push({ findingId: row.findingId, status: answer.status, receipt: row.hash });
      if (answer.status === 'upheld') fail('UPHELD', `${row.id} original finding upheld`);
      if (answer.status === 'unsettled') fail('UNSETTLED', `${row.id} remains unsettled`);
    } catch (error) {
      reasons.push(error.message);
    }
  }
  return { reasons, answers, validated };
}
