import { evidenceLineage } from './evidence-lineage.mjs';
import { compactBlockers } from '../domain/review-response.mjs';
import { RULES } from '../domain/review-policy.mjs';
import { PluginInstallerService } from './installer-service.mjs';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hookBodyDigest } from '../domain/hook-template.mjs';
import { isOwnedChain } from '../domain/hook-chain.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isRunAlive, readRunRecords, runsRootDir } from '../infra/review-run-store.mjs';
import { probeRun, indexLockExists } from '../infra/review-liveness-probe.mjs';
import { captureStagedScope } from '../native/snapshot.mjs';
import { deliveryStore, newDeliveryId } from '../infra/author-delivery-store.mjs';
import { claimSnapshot, loadResponse } from '../infra/review-session.mjs';
import { readObjections, submitObjection } from './review-objections.mjs';
import { requestCommitContext, submitCommitContext } from './commit-context.mjs';

// Never forward author arguments to Git. In particular, pathspecs, -a and hook
// switches change what Git commits relative to the snapshot admitted here.
const ARGUMENT_USAGE = 'commit --context <file|-> -m <message> | continue [deliveryId] [--context <file|->] [-m <message>] | resume [deliveryId] | status [deliveryId] | plan [deliveryId] | close <deliveryId> | dispute <deliveryId> <findingId> --evidence <file|->';

function argumentError(reason) {
  const error = new Error(reason);
  error.next = ARGUMENT_USAGE;
  return error;
}

export function parseDelivery(args) {
  const [command, ...rest] = args;
  if (['resume', 'status', 'plan'].includes(command)) {
    const all = command !== 'plan' && rest.includes('--all');
    const ids = rest.filter(token => token !== '--all');
    if (ids.length <= 1 && (command !== 'plan' || !all)) return { command, id: ids[0], all };
  }
  if (command === 'dispute') {
    const file = rest[2] === '--evidence' ? rest[3] : rest[2]?.startsWith('--evidence=') ? rest[2].slice('--evidence='.length) : undefined;
    const shapeOk = rest[2] === '--evidence' ? rest.length === 4 : rest.length === 3;
    if (shapeOk && file?.trim()) return { command, id: rest[0], findingId: rest[1], file };
    throw argumentError('dispute requires <deliveryId> <findingId> --evidence <file|->');
  }
  if (command === 'close') {
    // Abandoning is explicit and names its delivery: with two open deliveries the latest is
    // not a safe guess for which one the author means to give up.
    if (rest.length === 1 && /^D-[0-9a-f]{32}$/u.test(rest[0])) return { command, id: rest[0] };
    throw argumentError('close requires <deliveryId>');
  }
  if (command === 'commit' || command === 'continue') {
    const id = command === 'continue' && rest[0]?.startsWith('D-') ? rest.shift() : undefined;
    let file;
    const paragraphs = [];
    for (let i = 0; i < rest.length;) {
      const token = rest[i];
      const separator = token.startsWith('--') ? token.indexOf('=') : -1;
      const key = separator > 0 ? token.slice(0, separator) : token;
      if (!['--context', '-m', '--message'].includes(key)) {
        throw argumentError(`Unknown option ${token} for ${command} (supported: --context, -m/--message; author output is JSON by default)`);
      }
      let value = separator > 0 ? token.slice(separator + 1) : rest[i + 1];
      if (!value?.trim()) throw argumentError(`Missing value for ${key} in ${command}`);
      i += separator > 0 ? 1 : 2;
      if (key === '--context') {
        if (file) throw argumentError(`Duplicate --context in ${command}; give the author context once`);
        file = value;
      } else paragraphs.push(value);
    }
    // Git joins repeated -m paragraphs with a blank line; an author agent
    // reaches for the same habit here, so accept it instead of refusing.
    const message = paragraphs.length ? paragraphs.join('\n\n') : undefined;
    if (command === 'commit') {
      if (!file) throw argumentError('commit requires --context <file|-> with the author intent');
      if (!message) throw argumentError('commit requires -m <message>');
    }
    return { command, id, file, message };
  }
  throw argumentError(`Expected ${ARGUMENT_USAGE}`);
}

function git(directory, environment, ...argv) {
  return execFileSync('git', ['--no-replace-objects', ...argv], { cwd: directory, env: environment, encoding: 'utf8', windowsHide: true }).trim();
}

function commit(repo, env, record) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['commit', '-m', record.message], {
      cwd: repo, windowsHide: true, stdio: ['ignore', process.stderr, 'inherit'],
      env: { ...env, GIT_REFLOG_ACTION: `review-kit ${record.attempt}`, OMP_REVIEW_KIT_DELIVERY_ID: record.id, OMP_REVIEW_KIT_DELIVERY_ATTEMPT: record.attempt },
    });
    child.once('error', reject);
    child.once('close', code => resolve(code === 0));
  });
}

// A correction round is read as a delta: what changed since the last round.
// The full list stays one command away, so an unchanged blocker is never
// silently dropped and never costs the caller a paragraph of repetition.
const DELTA_STATUSES = new Set(['new', 'new_scope', 'introduced_by_fix', 'missed_previous_round', 'disputed']);

// Why an evidence blocker stands, from the fields the stored answer already carries. Counts
// first: eighty blockers with one cause are one edit, not eighty.
export function evidenceBlockerCause(blocker) {
  // Only a check the matcher itself contradicted counts as measured-differs. A not_proven
  // blocker may carry a cited record and a differing observed text (often the reason prose),
  // which is a missing match, not a contradiction.
  if (blocker?.disposition === 'conflict') return 'measured-differs';
  if (typeof blocker?.observed === 'string' && blocker.observed.startsWith('no exact recheck')) return 'no-recheck';
  if (blocker?.evidence == null) return 'no-matching-row';
  if (!blocker?.measurement?.recordId) return 'no-section-match';
  return 'no-matching-row';
}

export function evidenceCauses(blockers) {
  const counts = {};
  for (const blocker of blockers ?? []) {
    if (blocker?.rule !== 'evidence') continue;
    const cause = evidenceBlockerCause(blocker);
    counts[cause] = (counts[cause] ?? 0) + 1;
  }
  return counts;
}

export function shortResult(record, response, { all = false } = {}) {
  const base = { deliveryId: record.id, state: record.state, runId: record.runId };
  if (record.commit) return { ...base, commit: record.commit };
  if (record.state === 'CLOSED') return { ...base, action: 'CLOSED', next: 'commit --context <file-or-> -m <message>' };
  if (record.state === 'INTERRUPTED') return { ...base, reason: record.reason, action: record.canResume ? 'RESUME' : 'ESCALATE', verdict: record.reviewVerdict };
  if (!response) return { ...base, action: record.state === 'RUNNING' ? 'WAIT' : 'ESCALATE' };
  const count = status => response.blockers.filter(item => item.status === status).length;
  const delta = {
    round: response.round,
    new: count('new'), introducedByFix: count('introduced_by_fix'), stillPresent: count('still_present'),
    fixed: response.history?.filter(item => item.status === 'fixed').length ?? 0,
    notRechecked: response.pendingRechecks?.length ?? 0, late: response.late?.length ?? 0,
  };
  const started = !response.history?.length;
  const selected = all || started ? response : { ...response, blockers: response.blockers.filter(item => DELTA_STATUSES.has(item.status)) };
  const findings = compactBlockers(selected);
  const totalGroups = all ? findings.length : compactBlockers(response).length;
  const causes = evidenceCauses(response.blockers);
  const causesPresent = Object.keys(causes).length > 0;
  const fixNeedsFull = response.fixRoundScope?.mode === 'fix' && response.fixRoundScope.requiresFullReview === true;
  const action = fixNeedsFull ? 'FULL_REVIEW' : response.stopAutomatic ? 'ESCALATE' : response.actions?.[0] ?? 'ESCALATE';
  const next = fixNeedsFull
    ? `continue ${record.id}`
    : response.stopAutomatic
      ? `change the staged tree or dispute ${response.blockers[0]?.id ?? '<findingId>'}, then continue ${record.id}`
      : `continue ${record.id}`;
  return { ...base, round: response.round, verdict: response.verdict, action,
    delta,
    fixed: delta.fixed, notRechecked: delta.notRechecked, new: delta.new, stillPresent: delta.stillPresent,
    missed: count('missed_previous_round'), late: delta.late,
    newOnUnchangedTests: response.blockers.filter(item => item.status === 'new' && item.origin?.kind === 'unchanged_test').length,
    remaining: response.blockers.length, unresolved: (response.unresolved ?? []).length,
    groups: findings.length, unchangedGroups: Math.max(0, totalGroups - findings.length),
    ...(causesPresent ? { evidenceCauses: causes } : {}),
    ...(response.fixRoundScope ? { fixRound: response.fixRoundScope } : {}),
    findings, next, plan: `plan ${record.id}`,
    // `result` always returns the whole answer; `--all` belongs to status/resume.
    details: `result ${record.runId}` };
}

const PLAN_RULES = ['finding', 'coverage', 'maintainability', 'evidence', 'context', 'budget', 'procedural'];

// One ordered checklist from the last answer: what to do first, where, and
// how to verify it locally. Presentation only — every item is a blocker the
// host already decided, nothing here can pass or fail a commit.
export function planResult(record, response) {
  if (!response) return { ...shortResult(record, response), steps: [] };
  const steps = [];
  for (const rule of PLAN_RULES) {
    const items = response.blockers.filter(item => item.rule === rule);
    if (!items.length) continue;
    const step = { action: RULES[rule]?.action ?? 'FIX_CODE', rule, count: items.length,
      items: items.slice(0, 5).map(item => ({
        id: item.id, path: item.paths?.[0] ?? null, line: item.line ?? null,
        field: item.measurement?.field ?? item.symbol ?? null,
        expected: item.expected ?? null, closingCheck: item.closingCheck ?? null,
      })) };
    if (rule === 'evidence') {
      step.verify = `evidence check --delivery ${record.id}`;
      const causes = evidenceCauses(items);
      if (Object.keys(causes).length) step.causes = causes;
    }
    steps.push(step);
  }
  if (response.late?.length) {
    steps.push({ action: 'REVIEW_LATE', rule: 'late', count: response.late.length, advisory: true,
      items: response.late.slice(0, 5).map(item => ({ id: item.id, path: item.paths?.[0] ?? null, field: item.measurement?.field ?? item.symbol ?? null })),
      note: 'measured obligations the review raised after these test bytes were already reviewed; advisory, not blocking' });
  }
  const first = steps[0];
  const base = shortResult(record, response, { all: false });
  return {
    ...base,
    steps,
    // The escalated follow-up is the same sentence shortResult already built.
    next: response.stopAutomatic ? base.next : `${first ? `${first.action.toLowerCase()} then ` : ''}continue ${record.id}`,
    totals: { steps: steps.length, blockers: response.blockers.length },
  };
}

async function finish({ repo, env, store }, record, success) {
  const response = record.runId && await loadResponse({ repo, env, runId: record.runId }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (response && (response.treeOid !== record.treeOid || response.headOid !== record.headOid || response.taskId !== record.context.task_id)) throw new Error('Mismatched delivery response');
  const result = { ...record, state: 'INTERRUPTED', finishedAt: Date.now() };
  if (response?.verdict === 'BLOCK' && !success) result.state = 'NEEDS_FIX';
  if (response?.verdict === 'PASS' && success) {
    const [oid, tree, parent] = git(repo, env, 'show', '-s', '--format=%H%n%T%n%P', 'HEAD').split('\n');
    if (tree === record.treeOid && (parent || null) === record.headOid && git(repo, env, 'symbolic-ref', 'HEAD') === record.ref) {
      result.commit = oid;
      result.state = 'COMMITTED';
    }
  }
  if (result.state === 'INTERRUPTED') {
    result.reviewVerdict = response?.verdict;
    result.reason = success ? 'UNVERIFIED_COMMIT' : response?.verdict === 'PASS' ? 'GIT_REJECTED_AFTER_PASS' : record.failure ?? 'NO_REVIEW_RESPONSE';
    result.canResume = !success && !indexLockExists(repo);
  }
  await store.save(result);
  return shortResult(result, response);
}

function verifiedEntry(repo, hook) {
  if (!hook?.effective) return false;
  const target = hook.kind === 'shim' ? path.join(repo, '.githooks', 'pre-commit') : hook.hookPath;
  const text = readFileSync(target, 'utf8');
  if (hook.kind === 'chained') return isOwnedChain(text);
  const shipped = fileURLToPath(new URL('../../templates/githooks/pre-commit', import.meta.url));
  return hookBodyDigest(text) === hookBodyDigest(readFileSync(shipped, 'utf8'));
}

async function compatibleBase(env, prior, scope) {
  if (prior.headOid === scope.headOid) return true;
  if (prior.state !== 'NEEDS_FIX') return false;
  return (await evidenceLineage({ repo: scope.repo, env, fromHead: prior.headOid, toHead: scope.headOid })).ok;
}

// A change of path set needs an explicit delivery and fresh intent. Never
// select by time: an evidence commit is often newer than the actual code.
export async function compatibleDeliveries(env, scope) {
  const repo = scope.repo;
  const ref = scope.headOid ? git(repo, env, 'rev-parse', '--symbolic-full-name', 'HEAD') : git(repo, env, 'symbolic-ref', 'HEAD');
  if (ref === 'HEAD') return [];
  const candidates = [];
  for (const prior of await deliveryStore(repo, env).pending(ref)) {
    if (prior.paths.length !== scope.paths.length || scope.paths.some(p => !prior.paths.includes(p))) continue;
    if (prior.state !== 'NEEDS_FIX' && prior.treeOid !== scope.treeOid) continue;
    if (await compatibleBase(env, prior, scope)) candidates.push(prior.id);
  }
  return candidates;
}

async function attempt(input, request, prior) {
  const { repo, env, store, readiness, authorContextInput } = input;
  const hook = await new PluginInstallerService().assessHook(repo);
  if (!verifiedEntry(repo, hook)) return { state: 'REFUSED', reason: 'HOOK_REQUIRED', hook: hook?.kind ?? 'missing' };
  if (existsSync(path.resolve(repo, git(repo, env, 'rev-parse', '--git-path', 'MERGE_HEAD')))) throw new Error('Merge in progress: use the normal Git merge protocol');
  const ref = git(repo, env, 'symbolic-ref', 'HEAD');
  const scope = await captureStagedScope({ repo, env });
  if (request.selectedTree && (scope.treeOid !== request.selectedTree || scope.headOid !== request.selectedHead)) throw new Error('INDEX_CHANGED');
  const id = prior?.id ?? request.id;
  // A closed delivery is abandoned history: continuing it answers with that state, never a
  // HEAD_CHANGED or empty-index accident from comparing against a record nobody resumes.
  if (prior?.state === 'CLOSED') return shortResult(prior);
  if (!scope.paths.length) throw new Error('No staged changes');
  let resumeInputs = false;
  if (prior && (prior.ref !== ref || !await compatibleBase(env, prior, scope))) throw new Error('HEAD_CHANGED');
  if (prior?.state === 'INTERRUPTED') {
    if (!prior.canResume || indexLockExists(repo)) return { ...shortResult(prior), action: 'ESCALATE' };
    if (scope.treeOid !== prior.treeOid) throw new Error('INDEX_CHANGED: start a new delivery with explicit context');
    resumeInputs = true;
  } else if (prior) {
    if (prior.state !== 'NEEDS_FIX') return shortResult(prior);
    const source = await loadResponse({ repo, env, runId: prior.runId });
    if (prior.treeOid === scope.treeOid) {
      const receipts = await readObjections({ scope, env });
      if (!receipts.some(row => row.runId === prior.runId)) {
        if (source.fixRoundScope?.requiresFullReview) {
          // A clean fix round can never PASS: the same staged tree earns the full
          // review now, linked to the fix round so the history stays continuous.
        } else if (source.stopAutomatic || source.verdictClass !== 'PROCEDURAL' || source.blockers.length) {
          // ESCALATE stops replays of the same bytes. It must not freeze the
          // delivery forever: a changed staged tree (below) or a fresh dispute
          // receipt is a substantive new attempt and earns a new review round,
          // whose own response recomputes whether progress is still absent.
          return shortResult(prior, source);
        } else {
          // Recovery is the same attempt, not a substantive correction. Linking the
          // failed run here would change the journal key and pay for every stage.
          resumeInputs = true;
        }
      }
    }
    if (!request.file && scope.paths.some(p => !prior.paths.includes(p))) throw new Error('SCOPE_EXPANDED: supply --context for the new scope');
    if (!request.file && prior.paths.some(p => !scope.paths.includes(p))) throw new Error('SCOPE_REDUCED: supply --context for the new scope');
  }
  const context = request.file ? await authorContextInput(request.file) : { ...prior.context };
  if (Object.hasOwn(context, 'previous_run_id') && request.file) throw new Error('Use continue to link a previous review, not previous_run_id');
  const explicitTask = context.task_id;
  context.task_id ??= prior?.context.task_id ?? id;
  if (prior) {
    if (context.task_id !== prior.context.task_id) throw new Error('TASK_CHANGED');
    if (resumeInputs) {
      if (request.file) throw new Error('Resume interrupted work without replacing the submitted context');
    } else context.previous_run_id = prior.runId;
  }
  const current = await requestCommitContext({ scope, env });
  const owner = await store.forSnapshot(current.id);
  if (owner && owner !== id) {
    // A previous-version owner can never be adopted or resumed; its snapshot
    // mapping is history. This explicit commit starts a fresh delivery (and
    // remember() below overwrites the mapping) instead of bricking the tree.
    let existing = null;
    try {
      existing = await store.read(owner);
    } catch (error) {
      if (!/previous reviewer-kit version/u.test(error.message)) throw error;
    }
    if (existing) {
      if (existing.state === 'CLOSED' && existing.ref === ref && existing.requestId === current.id) {
        // The author abandoned this snapshot's delivery on purpose: the fresh commit below
        // supersedes it and remember() overwrites the mapping. Without this, close would
        // leave the identical staged tree permanently replayed as ESCALATE.
      } else if (existing.ref !== ref || existing.state === 'COMMITTED' || existing.requestId !== current.id) {
        throw new Error('Previously used snapshot in ' + owner + '; inspect resume and current HEAD before a new commit');
      } else {
        const previous = existing.runId && existing.state === 'NEEDS_FIX' ? await loadResponse({ repo, env, runId: existing.runId }) : null;
        return shortResult(existing, previous);
      }
    }
  }
  if (!prior) {
    const candidates = [];
    for (const candidate of await compatibleDeliveries(env, scope)) {
      if (!explicitTask || (await store.read(candidate)).context.task_id === explicitTask) candidates.push(candidate);
    }
    if (candidates.length) return { state: 'REFUSED', reason: candidates.length > 1 ? 'AMBIGUOUS_DELIVERY' : 'OPEN_DELIVERY',
      candidates, next: candidates.length > 1 ? 'continue or close <deliveryId>' : `continue or close ${candidates[0]}` };
  }
  const prepared = await submitCommitContext({ repo, env, id: current.id, context });
  const check = await readiness(scope, env, prepared);
  if (!check.ok) return { state: 'REFUSED', actions: check.actions, problems: check.context.problems, reason: check.admission.reason ?? check.budget.error, split: check.budget.suggestion };
  const record = { id, ref, message: request.message ?? prior.message, context, paths: scope.paths, headOid: scope.headOid,
    treeOid: scope.treeOid, requestId: prepared.id, contextDigest: prepared.contextDigest, state: 'RUNNING',
    attempt: randomUUID(), startedAt: Date.now(), previousRunId: prior?.runId, runnerPid: process.pid };
  await store.save(record);
  await store.remember(record);
  process.stderr.write(`review: delivery ${id}\n`);
  const success = await commit(repo, env, record);
  return finish(input, await store.read(id), success);
}

async function runningStatus({ repo, env }, store, record) {
  const rows = await readRunRecords({ repoRoot: repo, env });
  const run = rows.find(row => row.runId === record.runId);
  const live = run && await probeRun(run, { dir: runsRootDir({ env }) });
  const elapsedMs = Math.max(0, Date.now() - record.startedAt);
  const liveOwner = isRunAlive(record) || (run && isRunAlive(run));
  if (!liveOwner && indexLockExists(repo)) return { ...shortResult(record), action: 'ESCALATE', reason: 'INDEX_LOCK_WITHOUT_OWNER' };
  if (liveOwner) {
    const samples = rows.filter(row => row.profile === run?.profile && row.followUp === run?.followUp && !row.journalHit
      && ['passed', 'blocked'].includes(row.state) && row.durationMs > 0).map(row => row.durationMs).sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    return { ...shortResult(record), elapsedMs, activity: live?.kind, progressAgeMs: live?.progressAgeMs,
      action: ['unknown', 'stalled'].includes(live?.kind) ? 'ESCALATE' : 'WAIT',
      active: run?.stages.filter(s => s.status === 'running').map(s => s.agent),
      completed: run?.stages.filter(s => s.status === 'completed').length,
      estimatedRemainingMs: samples.length >= 5 && median > elapsedMs ? median - elapsedMs : null };
  }
  // The wrapper disappeared. Never infer commit success from a review verdict
  // or from the current HEAD tree alone: require this attempt's reflog entry.
  const lease = await store.claim(record.id);
  if (!lease.release) return { state: 'BUSY', deliveryId: lease.runId, action: lease.action };
  try {
    const latest = await store.read(record.id);
    if (latest.attempt !== record.attempt || latest.state !== 'RUNNING') return shortResult(latest);
    const response = record.runId && await loadResponse({ repo, env, runId: record.runId }).catch(() => null);
    const scope = await captureStagedScope({ repo, env });
    const headMoved = scope.headOid !== record.headOid || git(repo, env, 'symbolic-ref', 'HEAD') !== record.ref;
    const committed = headMoved && response?.verdict === 'PASS' && git(repo, env, 'reflog', '-1', '--format=%gs', 'HEAD').startsWith(`review-kit ${record.attempt}:`);
    if (headMoved && !committed) return { ...shortResult(record), state: 'INTERRUPTED', action: 'ESCALATE', reason: 'HEAD_CHANGED' };
    return await finish({ repo, env, store }, record, committed);
  } finally { await lease.release(); }
}

export async function authorDelivery(input) {
  const { repo, env, args } = input;
  const request = parseDelivery(args);
  const store = deliveryStore(repo, env);
  if (!['commit', 'continue'].includes(request.command)) {
    const resolvedId = request.id ?? await store.latest();
    if (!resolvedId) {
      // A repository with no delivery yet is a normal empty state for status,
      // resume and plan, not a refusal: the next action is simply to start one.
      if (request.command !== 'dispute') {
        return { state: 'NONE', reason: 'no delivery recorded for this repository yet',
          next: 'commit --context <file-or-> -m <message>' };
      }
      return { state: 'REFUSED', reason: 'NO_DELIVERY', next: 'commit --context <file-or-> -m <message>' };
    }
    let record;
    try {
      record = await store.read(resolvedId);
    } catch (error) {
      if (!request.id && /previous reviewer-kit version/u.test(error.message)) {
        return { state: 'REFUSED', reason: 'PREVIOUS_VERSION_DELIVERY', next: 'commit --context <file-or-> -m <message>' };
      }
      // An explicit ID that names no record is answered with a state, not a raw ENOENT.
      if (error.code === 'ENOENT' && request.id) {
        return { state: 'REFUSED', reason: request.command === 'dispute' ? 'NO_DELIVERY' : 'NO_SUCH_DELIVERY',
          deliveryId: request.id, next: request.command === 'dispute' ? 'commit --context <file-or-> -m <message>' : 'status' };
      }
      throw error;
    }
    if (request.command === 'close') {
      const closed = { state: 'CLOSED', deliveryId: record.id, next: 'commit --context <file-or-> -m <message>' };
      if (record.state === 'CLOSED') return closed;
      if (record.state === 'COMMITTED') return { state: 'REFUSED', reason: 'DELIVERY_COMMITTED', deliveryId: record.id, next: 'status' };
      const lease = await store.claim(record.id);
      if (!lease.release) return { state: 'BUSY', deliveryId: lease.runId, action: lease.action };
      try {
        const latest = await store.read(record.id);
        if (latest.state === 'CLOSED') return closed;
        if (latest.state === 'COMMITTED') return { state: 'REFUSED', reason: 'DELIVERY_COMMITTED', deliveryId: record.id, next: 'status' };
        if (latest.state === 'RUNNING') return { state: 'BUSY', deliveryId: record.id, action: 'WAIT', next: `status ${record.id}` };
        await store.save({ ...latest, state: 'CLOSED', closedAt: Date.now() });
        return closed;
      } finally { await lease.release(); }
    }
    if (request.command === 'dispute') {
      if (record.state === 'CLOSED') return { state: 'REFUSED', reason: 'DELIVERY_CLOSED', deliveryId: record.id, next: 'commit --context <file-or-> -m <message>' };
      if (record.state !== 'NEEDS_FIX') throw new Error('Dispute requires a blocked delivery');
      const objection = await input.authorContextInput(request.file);
      const scope = await captureStagedScope({ repo, env });
      const lease = await claimSnapshot({ scope, env, runId: `dispute-${record.runId}` });
      if (!lease.release) return { state: 'BUSY', action: lease.action, runId: lease.runId };
      try {
        const source = await loadResponse({ repo, env, runId: record.runId });
        const receipt = await submitObjection({ scope, env, source, findingId: request.findingId, objection });
        return { state: 'RECEIVED', deliveryId: record.id, receipt, action: source.stopAutomatic ? 'ESCALATE' : 'RESUME' };
      } finally { await lease.release(); }
    }
    if (request.command === 'plan') {
      const response = record.runId && record.state === 'NEEDS_FIX' ? await loadResponse({ repo, env, runId: record.runId }) : null;
      return planResult(record, response);
    }
    if (record.state === 'RUNNING') return runningStatus(input, store, record);
    const response = record.runId && record.state === 'NEEDS_FIX' ? await loadResponse({ repo, env, runId: record.runId }) : null;
    return shortResult(record, response, { all: request.all });
  }
  const continuing = request.command === 'continue';
  if (continuing && !request.id) {
    const scope = await captureStagedScope({ repo, env });
    const ids = await compatibleDeliveries(env, scope);
    if (ids.length !== 1) return { state: 'REFUSED', reason: ids.length ? 'AMBIGUOUS_DELIVERY' : 'NO_COMPATIBLE_DELIVERY', candidates: ids };
    request.id = ids[0];
    request.selectedTree = scope.treeOid;
    request.selectedHead = scope.headOid;
  }
  request.id ??= newDeliveryId();
  const lease = await store.claim(request.id);
  if (!lease.release) return { state: 'BUSY', deliveryId: lease.runId, action: lease.action };
  try {
    let prior = null;
    if (continuing) {
      try {
        prior = await store.read(request.id);
      } catch (error) {
        // A named delivery that does not exist is a state the caller can act on, not a raw ENOENT.
        if (error.code === 'ENOENT') {
          return { state: 'REFUSED', reason: 'NO_SUCH_DELIVERY', deliveryId: request.id, next: 'status' };
        }
        throw error;
      }
    }
    if (prior?.state === 'CLOSED') return shortResult(prior);
    if (prior?.state === 'COMMITTED') {
      if (git(repo, env, 'symbolic-ref', 'HEAD') !== prior.ref || git(repo, env, 'rev-parse', 'HEAD') !== prior.commit) throw new Error('HEAD_CHANGED');
      return shortResult(prior);
    }
    return await attempt({ ...input, store }, request, prior);
  } finally { await lease.release(); }
}
