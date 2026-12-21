import { evidenceLineage } from './evidence-lineage.mjs';
import { compactBlockers, reviewChecklist } from '../domain/review-response.mjs';
import { PluginInstallerService } from './installer-service.mjs';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hookBodyDigest } from '../domain/hook-template.mjs';
import { isOwnedChain } from '../domain/hook-chain.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { POLICY_DIGEST } from '../domain/review-policy.mjs';
import { kitFingerprint, readKitIdentity } from '../infra/kit-fingerprint.mjs';
import { isRunAlive, readRunRecords, runsRootDir } from '../infra/review-run-store.mjs';
import { probeRun, indexLockExists } from '../infra/review-liveness-probe.mjs';
import { runningStages } from '../domain/review-liveness.mjs';
import { captureStagedScope } from '../native/snapshot.mjs';
import { CommitSnapshot } from '../domain/commit-snapshot.mjs';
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

export function parseDelivery(args, { deferMessage = false } = {}) {
  const [command, ...rest] = args;
  if (command === 'cancel' && rest.length === 2 && /^D-[0-9a-f]{32}$/u.test(rest[0]) && rest[1]) {
    return { command, id: rest[0], attempt: rest[1] };
  }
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
      if (!message && !deferMessage) throw argumentError('commit requires -m <message>');
    }
    return { command, id, file, message };
  }
  throw argumentError(`Expected ${ARGUMENT_USAGE}`);
}

function git(directory, environment, ...argv) {
  return execFileSync('git', ['--no-replace-objects', ...argv], { cwd: directory, env: environment, encoding: 'utf8', windowsHide: true }).trim();
}

function commit({ repo, env }, record) {
  return new Promise((resolve, reject) => {
    const message = record.mergeHead && !record.message ? ['--no-edit'] : ['-m', record.message];
    const child = spawn('git', ['commit', ...message], {
      cwd: repo, windowsHide: true, stdio: ['ignore', process.stderr, 'inherit'],
      env: { ...env, GIT_REFLOG_ACTION: `review-kit ${record.attempt}`, OMP_REVIEW_KIT_DELIVERY_ID: record.id, OMP_REVIEW_KIT_DELIVERY_ATTEMPT: record.attempt,
        ...(record.protectedInputs ? { OMP_REVIEW_KIT_OPERATION: record.protectedInputs, OMP_REVIEW_KIT_PROTECTED: '1' } : {}) },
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

// Attempt history is private delivery state, not the semantic parent chain. A
// recovery with identical review inputs still costs a distinct attempt.
function attemptSummary({ attempt, revision, runId, state, treeOid, headOid, mergeHead, startedAt, finishedAt, reason, reviewVerdict, commit }) {
  return { attempt, revision, runId, state, treeOid, headOid, mergeHead, startedAt, finishedAt, reason, reviewVerdict, commit };
}

function pendingDisputes(record, response, receipts) {
  const seen = new Set([...(record.submittedDisputes ?? []), ...(response.objections ?? []).map(row => row.hash)]);
  return receipts.filter(row => row.runId === record.runId && !seen.has(row.hash))
    .map(({ id, hash, findingId }) => ({ id, hash, findingId, status: 'RECEIVED' }));
}

// The run ID changes on a retry; the evidence and snapshot, not that ID, bound
// this recovery. The allowance is spent by the RUNNING transition, not by status.
function conflictRecovery(record, response) {
  // Synthesis can add its own procedural BLOCK. Its wording cannot grant a
  // second retry or hide the conflict recorded by the host's settlement.
  if (response.verdictClass !== 'PROCEDURAL' || response.blockers.length) return null;
  const ids = response.history?.filter(row => row.status === 'conflict').map(row => row.id) ?? [];
  if (!ids.length || !ids.every(id => response.pendingRechecks?.some(row => row.id === id))) return null;
  const key = createHash('sha256').update(JSON.stringify([new CommitSnapshot(record).keyParts,
    (response.objections ?? []).map(row => row.hash).sort()])).digest('hex');
  return { ids, key, spent: record.conflictRetries?.includes(key) === true };
}

function deadlines(response) {
  return (response?.execution?.stages ?? []).filter(stage => stage.status === 'fresh' && stage.issues?.includes('timeout')).map(stage => stage.id);
}

function reviewHealth(record, response) {
  const timedOutStages = deadlines(response);
  const stalledStages = timedOutStages.filter(id => record.previousDeadlines?.includes(id));
  const gaps = response.blockers.filter(row => row.rule === 'evidence').length;
  const coverageGaps = response.blockers.filter(row => row.rule === 'coverage').length;
  // The verifier's answer is a claim; only host history can close a prior item.
  const pending = new Set(response.pendingRechecks?.map(item => item.id));
  const unacceptedRechecks = (response.verification?.answers ?? [])
    .filter(row => row.kind === 'prior' && pending.has(row.id) && ['fixed', 'pre_existing'].includes(row.status))
    .map(row => ({ id: row.id, reported: row.status }));
  const sites = new Map();
  for (const row of response.blockers) {
    if (row.rule !== 'finding' || row.paths?.length !== 1 || !Number.isInteger(row.line) || row.line < 1) continue;
    const path = row.paths[0];
    const key = JSON.stringify([path, row.line]);
    if (!sites.has(key)) sites.set(key, { path, line: row.line, ids: [] });
    sites.get(key).ids.push(row.id);
  }
  // A clean fix round is a completed transition to the full review (the jail uses the
  // PROCEDURAL class only to stay out of PASS), not an unfinished check. Real stalls and
  // unresolved causes still win because they are checked before and after this exception.
  const fullReviewHandoff = response.fixRoundScope?.mode === 'fix' && response.fixRoundScope.requiresFullReview === true;
  const incomplete = timedOutStages.length || (response.verdictClass === 'PROCEDURAL' && !fullReviewHandoff) || response.unresolved?.length;
  const reviewState = stalledStages.length ? 'REVIEW_STALLED' : incomplete ? 'REVIEW_INCOMPLETE'
    : response.blockers.length > gaps + coverageGaps ? 'CODE_DEFECT'
      : gaps ? 'EVIDENCE_GAP' : coverageGaps ? 'COVERAGE_GAP' : null;
  // Two reports at one location are a single inspection site, not proof
  // that they are the same defect. Keep both dispute addresses actionable.
  return { reviewState, timedOutStages, stalledStages, evidenceGaps: gaps, coverageGaps,
    ...(unacceptedRechecks.length ? { unacceptedRechecks } : {}),
    sharedSites: [...sites.values()].filter(site => site.ids.length > 1) };
}

export function shortResult(record, response, { all = false, pending = [] } = {}) {
  const base = { deliveryId: record.id, state: record.state, runId: record.runId,
    revision: record.revision ?? null, attempt: record.attempt ?? null, previousResult: record.previousResult ?? null,
    git: record.state === 'COMMITTED' && record.commit ? 'committed' : record.state === 'NEEDS_FIX' ? 'not-committed' : 'unknown',
    ...(all ? { attempts: [...(record.pastAttempts ?? []), attemptSummary(record)] } : {}) };
  if (base.git === 'committed') return { ...base, commit: record.commit };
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
  let action = fixNeedsFull ? 'FULL_REVIEW' : response.stopAutomatic ? 'ESCALATE' : response.actions?.[0] ?? 'ESCALATE';
  let next = fixNeedsFull
    ? `continue ${record.id}`
    : response.stopAutomatic
      ? `change the staged tree or dispute ${response.blockers[0]?.id ?? '<findingId>'}, then continue ${record.id}`
       : `inspect plan ${record.id}; resolve all applicable items before an authorized continue ${record.id}`;
  const conflict = conflictRecovery(record, response);
  let actions = response.actions ?? [];
  if (pending.length || conflict) {
    action = pending.length || !conflict.spent ? 'RESUME' : 'ESCALATE';
    actions = [action, ...actions.filter(value => !['RESUME', 'ESCALATE'].includes(value))];
    next = pending.length ? `Disputes received, not decided. With authorization continue ${record.id} once on this snapshot.`
      : conflict.spent ? `Conflicting review of ${conflict.ids.join(', ')} persists. Escalate; do not retry unchanged inputs.`
        : `Conflicting review of ${conflict.ids.join(', ')}. With authorization continue ${record.id} once to recheck.`;
  }
  const health = reviewHealth(record, response);
  if (health.stalledStages.length) {
    action = 'ESCALATE';
    actions = [action];
    next = `Owner intervention required: ${health.stalledStages.join(', ')} timed out twice. Do not retry or edit code to clear a timeout. Inspect result ${record.runId}.`;
  } else if (health.timedOutStages.length && !pending.length && !conflict) {
    action = response.stopAutomatic ? 'ESCALATE' : health.evidenceGaps ? 'ADD_EVIDENCE' : response.blockers.length ? 'INSPECT' : 'RESUME';
    actions = [action];
    next = `${health.timedOutStages.join(', ')} timed out; this is not a code defect. ` + (health.evidenceGaps
      ? `Run evidence check --delivery ${record.id} locally before another review.`
      : `Inspect plan ${record.id} for independent findings. Do not retry automatically.`);
  }
  return { ...base, ...health, round: response.round, verdict: response.verdict, action,
    ...(pending.length ? { pendingDisputes: pending, reason: 'PENDING_DISPUTE' } : conflict ? { reason: 'OBJECTION_CONFLICT' } : {}),
    ...(health.stalledStages.length || (health.timedOutStages.length && !pending.length && !conflict) ? { reason: health.reviewState } : {}),
    execution: response.execution ? { ...response.execution, runId: record.runId } : null,
    actions, verdictClass: response.verdictClass ?? null,
    checklist: reviewChecklist(response), notChecked: response.notChecked ?? [],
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

export function planResult(record, response, options) {
  if (!response) return { ...shortResult(record, response), steps: [] };
  const { checklist: steps, ...base } = shortResult(record, response, options);
  for (const step of steps) {
    if (step.rule === 'evidence') {
      step.verify = `evidence check --delivery ${record.id}`;
      const causes = evidenceCauses(step.items);
      if (Object.keys(causes).length) step.causes = causes;
    }
  }
  return {
    ...base,
    steps,
    next: response.stopAutomatic || base.reason || !steps.length ? base.next : `Inspect all steps and collect disputes before changing the index. Verify independent repairs together; only with authorization continue ${record.id}.`,
    totals: { steps: steps.length, blockers: response.blockers.length },
  };
}

async function finish({ repo, env, store }, record, success) {
  const response = record.runId && await loadResponse({ repo, env, runId: record.runId }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const expected = new CommitSnapshot(record);
  if (response && (!expected.matches(response) || response.taskId !== record.context.task_id)) throw new Error('Mismatched delivery response');
  const result = { ...record, state: 'INTERRUPTED', finishedAt: Date.now(), reviewVerdict: response?.verdict };
  if (response?.verdict === 'BLOCK' && !success) result.state = 'NEEDS_FIX';
  if (response?.verdict === 'PASS' && success) {
    const [oid, tree, parents = ''] = git(repo, env, 'show', '-s', '--format=%H%n%T%n%P', 'HEAD').split('\n');
    if (expected.confirms(tree, parents) && git(repo, env, 'symbolic-ref', 'HEAD') === record.ref) {
      result.commit = oid;
      result.state = 'COMMITTED';
    }
  }
  if (result.state === 'INTERRUPTED') {
    result.reason = success ? 'UNVERIFIED_COMMIT' : response?.verdict === 'PASS' ? 'GIT_REJECTED_AFTER_PASS' : record.failure ?? 'NO_REVIEW_RESPONSE';
    result.canResume = !success && !indexLockExists(repo);
  }
  try {
    const saved = await store.update(record, latest => {
      if (!record.runId && latest.runId) throw Object.assign(new Error('RUN_BOUND'), { bound: latest });
      if (latest.runId !== record.runId) throw new Error('DELIVERY_CHANGED');
      if (latest.cancelRequested) return { ...latest, state: 'INTERRUPTED', finishedAt: result.finishedAt, reason: 'CANCELLED', canResume: false };
      return { ...latest, ...result };
    });
    return shortResult(saved, response);
  } catch (error) {
    // At most one bind per attempt. Read its response outside the writer lease.
    if (!record.runId && error.bound?.runId) return finish({ repo, env, store }, error.bound, success);
    throw error;
  }
}

function verifiedEntry(repo, hook) {
  if (!hook?.effective) return false;
  const target = hook.kind === 'shim' ? path.join(repo, '.githooks', 'pre-commit') : hook.hookPath;
  const text = readFileSync(target, 'utf8');
  if (hook.kind === 'chained') return isOwnedChain(text);
  const shipped = fileURLToPath(new URL('../../templates/githooks/pre-commit', import.meta.url));
  return hookBodyDigest(text) === hookBodyDigest(readFileSync(shipped, 'utf8'));
}

async function baseMismatch(env, prior, scope) {
  if (prior.mergeHead !== scope.mergeHead) return 'MERGE_CHANGED';
  if (prior.headOid === scope.headOid) return null;
  if (prior.state !== 'NEEDS_FIX' || scope.mergeHead) return 'HEAD_CHANGED';
  const lineage = await evidenceLineage({ repo: scope.repo, env, fromHead: prior.headOid, toHead: scope.headOid });
  return lineage.ok ? null : 'HEAD_CHANGED';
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
    if (!await baseMismatch(env, prior, scope)) candidates.push(prior.id);
  }
  return candidates;
}

// Only an embedding owner can supply consume. The CLI has no flag or token
// that grants a start. The owner fences its generation and budget atomically.
async function operationFor({ repo, env, authorization, kitRoot }, request, prior, scope, ref, context) {
  const { generation, executor } = authorization;
  const reviewer = kitFingerprint(await readKitIdentity(kitRoot));
  if (!reviewer) return { reviewer: null, fingerprint: null };
  const operation = { deliveryId: request.id, revision: prior?.revision ?? 0, action: request.command, generation, executor, starts: 1,
    allowedMode: authorization.allowedMode ?? 'either' };
  const previous = prior?.runId && prior.state === 'NEEDS_FIX' ? await loadResponse({ repo, env, runId: prior.runId }) : null;
  const receipts = (await readObjections({ scope, env })).map(row => row.hash).sort();
  const settings = Object.keys(env).filter(key => key.startsWith('OMP_REVIEW_KIT_')).sort().map(key => [key, env[key]]);
  const message = request.message ?? prior?.message ?? readFileSync(git(repo, env, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_MSG'), 'utf8');
  const inputs = [operation, scope, ref, context, message, request.message ?? prior?.message ? 'message' : 'no-edit',
    prior?.attempt, prior?.state, prior?.storeVersion, previous, receipts, settings, POLICY_DIGEST, reviewer];
  return { ...operation, receipts, reviewer, fingerprint: createHash('sha256').update(JSON.stringify(inputs)).digest('hex') };
}

async function attempt(input, request, prior) {
  const { repo, env, store, readiness, authorContextInput } = input;
  const installer = new PluginInstallerService();
  const hook = await installer.assessHook(repo);
  if (!verifiedEntry(repo, hook)) return { state: 'REFUSED', reason: 'HOOK_REQUIRED', hook: hook?.kind ?? 'missing' };
  // CLI-only hosts have no SessionStart. Upgrade an adopted checkout before
  // capturing the index, but never bootstrap an unverified pre-commit entry.
  if (!hook.mergeHook.effective) {
    if (input.authorization) return { state: 'REFUSED', reason: 'HOOK_REQUIRED', hook: 'pre-merge-commit' };
    const guard = await installer.guardCommit(repo);
    if (guard.action === 'block') return { state: 'REFUSED', reason: 'HOOK_REQUIRED', hook: 'pre-merge-commit', next: guard.message };
  }
  const ref = git(repo, env, 'symbolic-ref', 'HEAD');
  const scope = await captureStagedScope({ repo, env });
  if (!prior && !scope.mergeHead && !request.message) throw argumentError('commit requires -m <message>');
  if (request.selected && !request.selected.matches(scope)) throw new Error('INDEX_CHANGED');
  const id = prior?.id ?? request.id;
  // A closed delivery is abandoned history: continuing it answers with that state, never a
  // HEAD_CHANGED or empty-index accident from comparing against a record nobody resumes.
  if (prior?.state === 'CLOSED') return shortResult(prior);
  if (prior) {
    const mismatch = prior.ref !== ref ? 'HEAD_CHANGED' : await baseMismatch(env, prior, scope);
    if (mismatch) throw new Error(mismatch);
  }
  if (!scope.paths.length && scope.mergeHead) return { state: 'REFUSED', reason: 'NO_REVIEWABLE_CHANGES', next: 'git commit --no-edit (hook checks the index; empty diff is SKIPPED, not PASS)' };
  if (!scope.paths.length) throw new Error('No staged changes');
  let resumeInputs = false;
  let previousDeadlines = prior?.state === 'INTERRUPTED' ? prior.previousDeadlines : [];
  let retryKey;
  let pending = [];
  if (prior?.state === 'INTERRUPTED') {
    if (!prior.canResume || indexLockExists(repo)) return { ...shortResult(prior), action: 'ESCALATE' };
    if (scope.treeOid !== prior.treeOid) throw new Error('INDEX_CHANGED: start a new delivery with explicit context');
    resumeInputs = true;
  } else if (prior) {
    if (prior.state !== 'NEEDS_FIX') return shortResult(prior);
    const source = await loadResponse({ repo, env, runId: prior.runId });
    if (!new CommitSnapshot(prior).matches(source) || source.taskId !== prior.context.task_id || source.verdict !== 'BLOCK') throw new Error('RESPONSE_UNREADABLE');
    // A separate measurements commit can advance HEAD without changing the
    // submitted program. It is not a new chance to repeat a stalled hunter.
    const timeouts = deadlines(source);
    if (timeouts.length && (prior.treeOid === scope.treeOid || (prior.headOid !== scope.headOid &&
      !git(repo, env, 'diff', '--cached', '--no-ext-diff', '--name-only', prior.treeOid, '--', '.', ':(exclude)evidence/**')))) {
      if (reviewHealth(prior, source).stalledStages.length) return shortResult(prior, source);
      previousDeadlines = timeouts;
    }
    if (prior.treeOid === scope.treeOid) {
      const receipts = await readObjections({ scope, env });
      pending = pendingDisputes(prior, source, receipts);
      if (!pending.length) {
        const conflict = conflictRecovery(prior, source);
        if (conflict) {
          if (conflict.spent || !new CommitSnapshot(prior).matches(scope)) return shortResult(prior, source);
          retryKey = conflict.key;
        } else if (source.fixRoundScope?.requiresFullReview) {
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
  const current = await requestCommitContext({ scope, env, inspectOnly: true });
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
  const attemptId = randomUUID();
  const auth = input.authorization;
  let authorizedReceipts, authorizedKit;
  const refusal = check => {
    const evidenceFailure = check.evidenceOnlyFailure ? { field: 'evidence', reason: check.evidenceOnlyFailure.reason } : null;
    return { state: 'REFUSED', actions: check.actions,
      problems: evidenceFailure ? [...check.context.problems, evidenceFailure] : check.context.problems,
      reason: check.admission.reason ?? check.evidenceOnlyFailure?.reason ?? check.budget.error, split: check.budget.suggestion };
  };
  if (auth) {
    // Validate the proposed submission, not stale context already on disk.
    // Only the post-consumption submission below can publish the request.
    const { validateCommitContext } = await import('./commit-context.mjs');
    const candidate = validateCommitContext(context);
    if (!candidate.ok) return { state: 'REFUSED', reason: 'INVALID_CONTEXT', actions: ['SUBMIT_CONTEXT'], problems: candidate.problems };
    const preview = await readiness(scope, env, { ...current, state: 'ready', context: candidate.context, contextDigest: candidate.contextDigest });
    if (!preview.ok) return refusal(preview);
    if (!context.previous_run_id && auth.allowedMode === 'fix') return { state: 'REFUSED', reason: 'REVIEW_SCOPE_CHANGED' };
    if ((!context.previous_run_id || auth.allowedMode === 'full') && preview.unit?.over
      && /^(?:1|true|on)$/i.test(String(env.OMP_REVIEW_KIT_ENFORCE_UNIT ?? '').trim())) {
      return { state: 'REFUSED', reason: 'review-unit-too-large', actions: ['SPLIT_CHANGE'], split: preview.unit.suggestion };
    }
    const { receipts, reviewer, ...operation } = await operationFor(input, request, prior, scope, ref, context);
    if (!reviewer) return { state: 'REFUSED', reason: 'STALE_OPERATION', deliveryId: id };
    authorizedKit = reviewer;
    authorizedReceipts = receipts;
    if (auth.inspect === true) return { state: 'AWAITING_AUTHORIZATION', ...operation };
    if (operation.fingerprint !== auth.fingerprint) return { state: 'REFUSED', reason: 'STALE_OPERATION', deliveryId: id };
    if (await auth.consume?.({ ...operation, attempt: attemptId }) !== true) return { state: 'REFUSED', reason: 'AUTHORIZATION_REQUIRED', deliveryId: id };
    const refreshed = await operationFor(input, request, prior, await captureStagedScope({ repo, env }), git(repo, env, 'symbolic-ref', 'HEAD'), context);
    if (refreshed.fingerprint !== auth.fingerprint) return { state: 'REFUSED', reason: 'STALE_OPERATION', deliveryId: id };
  }
  await requestCommitContext({ scope, env });
  const prepared = await submitCommitContext({ repo, env, id: current.id, context });
  const check = await readiness(scope, env, prepared);
  if (!check.ok) return refusal(check);
  const record = { id, ref, message: request.message ?? prior?.message, context, paths: scope.paths, headOid: scope.headOid, mergeHead: scope.mergeHead,
    treeOid: scope.treeOid, requestId: prepared.id, contextDigest: prepared.contextDigest, state: 'RUNNING',
    attempt: attemptId, startedAt: Date.now(), previousRunId: prior?.runId, runnerPid: process.pid,
    submittedDisputes: [...(prior?.submittedDisputes ?? []), ...pending.map(row => row.hash)],
    conflictRetries: [...(prior?.conflictRetries ?? []), ...(retryKey ? [retryKey] : [])],
    ...(auth ? { protectedInputs: auth.fingerprint, generation: auth.generation, authorizedKit, authorizedReceipts, allowedMode: auth.allowedMode ?? 'either' } : {}),
    revision: (prior?.revision ?? 0) + 1,
    previousDeadlines, pastAttempts: prior ? [...(prior.pastAttempts ?? []), attemptSummary(prior)] : [],
    previousResult: prior?.state === 'NEEDS_FIX' || prior?.reviewVerdict ? prior.runId : prior?.previousResult };
  if (prior) await store.update(prior, () => record);
  else await store.save(record);
  await store.remember(record);
  if (auth) {
    const refreshed = await operationFor(input, request, prior, await captureStagedScope({ repo, env }), git(repo, env, 'symbolic-ref', 'HEAD'), context);
    if (refreshed.fingerprint !== auth.fingerprint) return finish(input, record, false);
  }
  process.stderr.write(`review: delivery ${id}\n`);
  const success = await commit(input, record);
  return finish(input, await store.read(id), success);
}

async function runningStatus(input, record) {
  const { repo, env, store } = input;
  const rows = await readRunRecords({ repoRoot: repo, env });
  const run = rows.find(row => row.runId === record.runId);
  const live = run && await probeRun(run, { dir: runsRootDir({ env }) });
  const elapsedMs = Math.max(0, Date.now() - record.startedAt);
  const liveOwner = isRunAlive(record) || (run && isRunAlive(run));
  if (!liveOwner && indexLockExists(repo)) return { ...shortResult(record), action: 'ESCALATE', reason: 'INDEX_LOCK_WITHOUT_OWNER' };
  if (liveOwner) {
    return { ...shortResult(record), elapsedMs, activity: live?.kind, progressAgeMs: live?.progressAgeMs,
      action: ['unknown', 'stalled'].includes(live?.kind) ? 'ESCALATE' : 'WAIT',
      activeStages: run ? runningStages(run, Date.now()).activeStages : null,
      active: run?.stages.filter(s => s.status === 'running').map(s => s.agent),
      completed: run?.stages.filter(s => s.status === 'completed').length,
      estimatedRemainingMs: null };
  }
  // The wrapper disappeared. Never infer commit success from a review verdict
  // or from the current HEAD tree alone: require this attempt's reflog entry.
  const lease = await store.claim(record.id);
  if (!lease.release) return { state: 'BUSY', deliveryId: lease.runId, action: lease.action };
  try {
    const latest = await store.read(record.id);
    if (latest.attempt !== record.attempt || latest.revision !== record.revision || latest.state !== 'RUNNING') return shortResult(latest);
    if (latest.runId !== record.runId) {
      const current = (await readRunRecords({ repoRoot: repo, env })).find(row => row.runId === latest.runId);
      if (current && isRunAlive(current)) return shortResult(latest);
    }
    if (indexLockExists(repo)) return { ...shortResult(latest), action: 'ESCALATE', reason: 'INDEX_LOCK_WITHOUT_OWNER' };
    const response = latest.runId && await loadResponse({ repo, env, runId: latest.runId }).catch(() => null);
    const scope = await captureStagedScope({ repo, env });
    const headMoved = scope.headOid !== latest.headOid || git(repo, env, 'symbolic-ref', 'HEAD') !== latest.ref;
    const committed = headMoved && response?.verdict === 'PASS' && git(repo, env, 'reflog', '-1', '--format=%gs', 'HEAD').startsWith(`review-kit ${latest.attempt}:`);
    if (headMoved && !committed) return { ...shortResult(latest), state: 'INTERRUPTED', action: 'ESCALATE', reason: 'HEAD_CHANGED' };
    return { ...await finish(input, latest, committed), recovered: true };
  } finally { await lease.release(); }
}

export async function authorDelivery(input) {
  const { repo, env, args } = input;
  const request = parseDelivery(args, { deferMessage: true });
  const store = deliveryStore(repo, env);
  if (['commit', 'continue'].includes(request.command) && (input.authorization || env.OMP_REVIEW_KIT_PROTECTED === '1')) {
    const auth = input.authorization;
    if (!auth?.generation || !auth.executor || !['either', 'fix', 'full'].includes(auth.allowedMode ?? 'either') || !/^D-[0-9a-f]{32}$/u.test(auth.deliveryId) ||
      (request.command === 'continue' && request.id !== auth.deliveryId)) return { state: 'REFUSED', reason: 'AUTHORIZATION_REQUIRED' };
    request.id = auth.deliveryId;
  }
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
      if (error.history && ['status', 'plan', 'resume'].includes(request.command)) {
        return { state: 'REFUSED', reason: request.id ? error.message : 'PREVIOUS_VERSION_DELIVERY',
          history: error.history, next: 'Inspect the historical result and current Git state. This delivery cannot be resumed.' };
      }
      // An explicit ID that names no record is answered with a state, not a raw ENOENT.
      if (error.code === 'ENOENT' && request.id) {
        return { state: 'REFUSED', reason: request.command === 'dispute' ? 'NO_DELIVERY' : 'NO_SUCH_DELIVERY',
          deliveryId: request.id, next: request.command === 'dispute' ? 'commit --context <file-or-> -m <message>' : 'status' };
      }
      throw error;
    }
    if (request.command === 'cancel') {
      if (request.attempt !== record.attempt || record.state !== 'RUNNING') return { state: 'REFUSED', reason: 'DELIVERY_CHANGED' };
      const saved = await store.cancel(record);
      return { ...shortResult(saved), reason: 'CANCELLATION_REQUESTED', action: 'WAIT' };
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
        await store.update(record, current => ({ ...current, state: 'CLOSED', closedAt: Date.now() }));
        return closed;
      } finally { await lease.release(); }
    }
    if (request.command === 'dispute') {
      if (record.state === 'CLOSED') return { state: 'REFUSED', reason: 'DELIVERY_CLOSED', deliveryId: record.id, next: 'commit --context <file-or-> -m <message>' };
      if (record.state !== 'NEEDS_FIX') throw new Error('Dispute requires a blocked delivery');
      const objection = await input.authorContextInput(request.file);
      // Input may have waited on stdin. Serialize the compare and receipt write
      // with close/continue in the same order used by commit (delivery, snapshot).
      const owner = await store.claim(record.id);
      if (!owner.release) return { state: 'BUSY', action: owner.action, deliveryId: owner.runId };
      try {
        const latest = await store.read(record.id);
        if (latest.attempt !== record.attempt || latest.revision !== record.revision || latest.state !== record.state
          || latest.runId !== record.runId || latest.storeVersion !== record.storeVersion) {
          return { state: 'REFUSED', deliveryId: record.id, reason: 'DELIVERY_CHANGED' };
        }
        const scope = await captureStagedScope({ repo, env });
        const lease = await claimSnapshot({ scope, env, runId: `dispute-${latest.runId}` });
        if (!lease.release) return { state: 'BUSY', action: lease.action, runId: lease.runId };
        try {
          const source = await loadResponse({ repo, env, runId: latest.runId });
          if (source.taskId !== latest.context.task_id || !new CommitSnapshot(latest).matches(source)
            || latest.ref !== git(repo, env, 'symbolic-ref', 'HEAD')) throw new Error('OBJECTION_SOURCE: stale delivery');
          const receipts = await readObjections({ scope, env });
          const receipt = await submitObjection({ scope, env, source, findingId: request.findingId, objection });
          const duplicate = receipts.some(row => row.hash === receipt.hash);
          const pending = pendingDisputes(latest, source, duplicate ? receipts : [...receipts, receipt]);
          const { action, next, reason } = shortResult(latest, source, { pending });
          return { state: 'RECEIVED', deliveryId: latest.id, receipt, duplicate, pendingDisputes: pending, action, next, reason };
        } finally { await lease.release(); }
      } finally { await owner.release(); }
    }
    if (record.state === 'RUNNING' && request.command !== 'plan') return runningStatus({ ...input, store }, record);
    let response = null;
    if (record.state === 'NEEDS_FIX') {
      try {
        response = await loadResponse({ repo, env, runId: record.runId });
        if (!new CommitSnapshot(record).matches(response) || response.taskId !== record.context.task_id) throw new Error('Unbound result');
      } catch (error) {
        return { ...shortResult(record), action: 'ESCALATE', reason: !record.runId || error.code === 'ENOENT' ? 'RESPONSE_MISSING' : 'RESPONSE_UNREADABLE' };
      }
    }
    const pending = response ? pendingDisputes(record, response, await readObjections({ scope: { ...record, repo }, env })) : [];
    if (request.command === 'plan') return planResult(record, response, { pending });
    return shortResult(record, response, { all: request.all, pending });
  }
  const continuing = request.command === 'continue';
  if (continuing && !request.id) {
    const scope = await captureStagedScope({ repo, env });
    const ids = await compatibleDeliveries(env, scope);
    if (ids.length !== 1) return { state: 'REFUSED', reason: ids.length ? 'AMBIGUOUS_DELIVERY' : 'NO_COMPATIBLE_DELIVERY', candidates: ids };
    request.id = ids[0];
    request.selected = new CommitSnapshot(scope);
  }
  request.id ??= newDeliveryId();
  const lease = await store.claim(request.id);
  if (!lease.release) return { state: 'BUSY', deliveryId: lease.runId, action: lease.action };
  try {
    let prior = null;
    if (!continuing && input.authorization) {
      const existing = await store.read(request.id).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (existing) return existing.protectedInputs === input.authorization.fingerprint && existing.protectedInputs
        ? shortResult(existing) : { state: 'REFUSED', reason: 'STALE_OPERATION', deliveryId: existing.id };
    }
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
    if (prior?.protectedInputs && !input.authorization) return { state: 'REFUSED', reason: 'AUTHORIZATION_REQUIRED', deliveryId: prior.id };
    if (prior?.protectedInputs && input.authorization?.fingerprint === prior.protectedInputs) return shortResult(prior);
    if (prior?.state === 'CLOSED') return shortResult(prior);
    if (prior?.state === 'COMMITTED') {
      if (git(repo, env, 'symbolic-ref', 'HEAD') !== prior.ref || git(repo, env, 'rev-parse', 'HEAD') !== prior.commit) throw new Error('HEAD_CHANGED');
      return shortResult(prior);
    }
    return await attempt({ ...input, store }, request, prior);
  } finally { await lease.release(); }
}
