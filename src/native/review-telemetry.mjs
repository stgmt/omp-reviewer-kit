// Bridge between the native review and the run record. The native review already receives every
// timing and usage number from OMP's own task result; this module only carries them into the
// record and onto the hook log. Every write is fail-open: a record that cannot be written never
// changes a verdict, an exit code or a stage outcome.

import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

import {
  RUN_SCHEMA,
  classifyFallbackError,
  fixRoundCounts,
  formatDuration,
  isTerminalRun,
  normalizeRunRecord,
  runStateFor,
  stageCounts,
} from '../domain/review-run-summary.mjs';
import { attemptLinks, prepareRunRecord, pruneRuns, reconcileRuns, runRecordFile, runsRootDir, writeRunRecord } from '../infra/review-run-store.mjs';
import { formatDiffSize } from '../domain/diff-budget.mjs';

/** Minimum gap between two live rewrites of the same record, so a chatty reviewer cannot spin the disk. */
const LIVE_WRITE_INTERVAL_MS = 1000;

// Cost and started-tool counts are cumulative per TaskTool task, not deltas.
// A rolling window can repeat the same completion across many progress events.
// Identical same-ms completions in one task collapse conservatively. All tokens
// are scoped to this recorder, and only numeric totals enter the run record.
function observeTaskTotals() {
  const costs = new Map();
  const starts = new Map();
  const seen = new Set();
  const previews = new Set();
  function update(map, key, value) {
    map.set(key, Math.max(map.get(key) ?? 0, value));
    return [...map.values()].reduce((total, count) => total + count, 0);
  }
  return (record, event) => {
    const observation = event.taskObservation;
    if (!observation) return;
    const { taskName, cost, toolCount, reads } = observation;
    const key = JSON.stringify([event.agent, event.lane, taskName]);
    if (Number.isFinite(cost) && cost >= 0) record.reportedCostUsd = update(costs, key, cost);
    if (Number.isSafeInteger(toolCount) && toolCount >= 0) record.observedToolStarts = update(starts, key, toolCount);
    if (record.observedToolStarts === null && !reads.length) return;
    for (const { token, at } of reads) {
      if (seen.size >= 10_000) break;
      seen.add(`${key}:${at}:${token}`);
      previews.add(token);
    }
    record.observedReadPreviews = seen.size;
    record.repeatedReadPreviews = seen.size - previews.size;
  };
}

/**
 * A run identifier that sorts by start time and stays unique: `2026-11-01T09-12-33-120Z-a1b2c3`.
 *
 * @param {number} now
 * @param {{ random?: () => string }} [options]
 * @returns {string}
 */
export function createRunId(now = Date.now(), { random = () => randomBytes(3).toString('hex') } = {}) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  return `${stamp}-${random()}`;
}

/** Tokens as the log shows them: `820`, `18k`, `410k`. */
export function formatTokens(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return 'unknown';
  if (tokens < 1000) return String(Math.round(tokens));
  return `${Math.round(tokens / 1000)}k`;
}

/**
 * One live stage event as a hook-log line. Unknown numbers are omitted, never printed as a guess.
 *
 * @param {{ agent?: string|null, lane?: string|null, status?: string|null, durationMs?: number|null, tokens?: number|null, requests?: number|null }} event
 * @returns {string}
 */
export function formatStageEvent(event) {
  const agent = event?.agent ?? 'stage';
  const lane = event?.lane ? ` lane=${event.lane}` : '';
  const facts = [];
  if (typeof event?.durationMs === 'number' && Number.isFinite(event.durationMs)) facts.push(formatDuration(event.durationMs));
  if (typeof event?.tokens === 'number' && Number.isFinite(event.tokens)) facts.push(`${formatTokens(event.tokens)} tok`);
  if (typeof event?.requests === 'number' && Number.isFinite(event.requests)) facts.push(`${event.requests} req`);
  const suffix = facts.length > 0 ? ` (${facts.join(', ')})` : '';
  return `review: stage ${agent}${lane} ${event?.status ?? 'running'}${suffix}`;
}

/**
 * The final stage list of a record: one entry per native stage, carrying timing and usage and only
 * the counts of what the stage reported — never its structured payload.
 *
 * @param {Array<object>} stages
 * @returns {Array<object>}
 */
export function recordStages(stages) {
  return (Array.isArray(stages) ? stages : []).map(stage => ({
    agent: stage?.agent ?? null,
    lane: stage?.lane ?? null,
    status: stage?.status ?? (stage?.timedOut === true ? 'timed-out' : stage?.aborted ? 'aborted' : stage?.exitCode === 0 ? 'completed' : 'failed'),
    exitCode: stage?.exitCode ?? null,
    aborted: stage?.aborted === true,
    timedOut: stage?.timedOut === true,
    timeoutMs: stage?.timeoutMs ?? null,
    structure: stage?.structuredStatus ?? null,
    reused: stage?.reused === true,
    durationMs: stage?.durationMs ?? null,
    tokens: stage?.tokens ?? null,
    requests: stage?.requests ?? null,
    contextTokens: stage?.contextTokens ?? null,
    role: stage?.role ?? null,
    model: stage?.model ?? null,
    // Provider-failure diagnostics the stage summary already carries: the record normalizer
    // bounds them, and dropping them here made a failed stage read as a plain failure.
    providerError: stage?.providerError ?? null,
    attemptedModels: Array.isArray(stage?.attemptedModels) ? stage.attemptedModels : [],
    fallbackChainLength: stage?.fallbackChainLength ?? null,
    counts: stage?.counts ?? stageCounts(stage?.data),
  }));
}

/**
 * The finished record of one review, assembled from the native result. Pure: the caller decides
 * where it goes.
 *
 * @param {{
 *   runId: string,
 *   record: object,
 *   result: object,
 *   reportPath?: string|null,
 *   reportMs?: number|null,
 *   finishedAt: string,
 *   durationMs: number,
 * }} input
 */
/** The one line a refused run carries: the token, the observed numbers and the limits it broke. */
function refusalReason(refused) {
  if (refused.reason === 'invalid-budget') return refused.error ?? 'diff budget invalid';
  return `${refused.reason}: ${refused.paths} paths, ${formatDiffSize(refused.bytes)} (max ${refused.maxPaths} paths, ${formatDiffSize(refused.maxBytes)})`;
}

// The response belongs to its own store. Never copy a blocker, an objection or its author.
function responseMetadata(response) {
  if (!response) return {};
  const count = value => Array.isArray(value) ? value.length : null;
  const findings = status => Array.isArray(response.blockers) ? response.blockers.filter(row => row?.status === status).length : null;
  const plan = response.fixRound;
  return {
    reviewMode: response.fixRoundScope?.mode === 'fix' ? 'fix' : response.fixRoundScope === null ? 'full' : null,
    requiresFullReview: response.fixRoundScope?.requiresFullReview,
    execution: response.execution,
    fixRound: plan ? fixRoundCounts({
      mode: plan.mode, facts: count(plan.facts), reusedFacts: count(plan.reusedFacts),
      fullPaths: plan.search?.fullPaths, searchedPaths: plan.search?.searchedPaths,
      invalidations: Array.isArray(plan.invalidations) ? plan.invalidations.map(row => row?.reason) : [],
      missedPreviousRound: findings('missed_previous_round'), newScope: findings('new_scope'), introducedByFix: findings('introduced_by_fix'),
    }) : null,
    taskHash: typeof response.taskId === 'string' && response.taskId.length > 0
      ? createHash('sha256').update(response.taskId).digest('hex') : null,
    previousRunHash: typeof response.previousRunId === 'string' && response.previousRunId.length > 0
      ? createHash('sha256').update(response.previousRunId).digest('hex') : null,
    round: response.round,
    followUp: Boolean(response.previousRunId) || response.round > 1,
    actions: response.actions,
    blockerCount: count(response.blockers),
    unresolvedCount: count(response.unresolved),
    objectionCount: count(response.objections),
    noProgress: response.noProgress,
  };
}

// Only carry timestamps for an unambiguous (agent,lane) pair. In particular
// FindingRecheck can use the verifier again. Guessing its clock would manufacture overlap.
function completedStages(record, result) {
  const stages = recordStages(result?.stages ?? []);
  if (result?.journal?.hit || !record?.stages?.length) return stages;
  for (const stage of stages) {
    if (stage.reused) continue;
    const matches = row => row.agent === stage.agent && row.lane === stage.lane;
    if (stages.filter(matches).length !== 1) continue;
    const observed = record.stages.find(matches);
    if (observed?.startedAt) stage.startedAt = observed.startedAt;
  }
  return stages;
}

export function buildRunRecord({ runId, record, result, reportPath = null, reportMs = null, finishedAt, durationMs }) {
  const state = runStateFor(result?.verdict, result);
  return normalizeRunRecord({
    ...record,
    schema: RUN_SCHEMA,
    runId,
    state,
    verdict: result?.verdict?.verdict ?? (result?.refused ? 'REFUSED' : null),
    verdictClass: result?.verdict?.verdictClass,
    // Codes only (round-economics T0-lite): the verdict's block kind, its cause kinds and the
    // fix-round eligibility question with the measured delta size. The reason sentences stay
    // in the response store and the report, never in this record.
    blockKind: result?.verdict?.blockKind ?? null,
    causeKinds: Array.isArray(result?.verdict?.causes) ? result.verdict.causes.map(cause => cause?.kind) : [],
    fixEligibility: result?.fixRoundEligibility ?? null,
    reasons: result?.refused ? [refusalReason(result.refused)] : result?.response ? [] : result?.verdict?.reasons ?? [],
    notes: result?.refused || result?.response ? [] : result?.verdict?.notes ?? [],
    ...responseMetadata(result?.response),
    finishedAt,
    durationMs,
    profile: result?.profile ?? null,
    lanes: result?.lanes ?? [],
    diffHash: result?.diffHash ?? null,
    changedPaths: Array.isArray(result?.changedPaths) ? result.changedPaths.length : null,
    reportPath,
    journalKey: result?.journal?.key ?? null,
    treeOid: result?.journal?.treeOid ?? null,
    journalHit: result?.journal?.hit === true,
    historicalDurationMs: result?.journal?.durationMs ?? null,
    ignoredStagedPaths: Array.isArray(result?.ignoredStagedPaths) ? result.ignoredStagedPaths : [],
    reviewer: {
      role: result?.provenance?.role ?? null,
      model: result?.provenance?.model ?? null,
      fallbackApplied: result?.fallback?.applied === true,
      fallbackChainLength: result?.fallback?.chainLength ?? null,
      fallbackErrorClass: classifyFallbackError(result?.fallback?.error),
      durationMs: result?.runSummary?.reviewer?.durationMs ?? null,
      tokens: result?.runSummary?.reviewer?.tokens ?? null,
      requests: result?.runSummary?.reviewer?.requests ?? null,
      contextTokens: result?.runSummary?.reviewer?.contextTokens ?? null,
      sessionFile: result?.runSummary?.reviewer?.sessionFile ?? null,
    },
    timings: {
      snapshotMs: result?.runSummary?.timings?.snapshotMs ?? null,
      nativeTaskMs: result?.runSummary?.timings?.nativeTaskMs ?? null,
      verdictMs: result?.runSummary?.timings?.verdictMs ?? null,
      reportMs: reportMs ?? null,
    },
    stages: completedStages(record, result),
  });
}

/**
 * Owns the lifecycle of one run record: `running` before the reviewer starts, a throttled rewrite
 * while stages report progress, and the final record once the verdict exists. Every method is
 * fail-open: an unwritable record is reported once by the caller and never throws.
 *
 * @param {{
 *   repo: string,
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   kitVersion?: string|null,
 *   pid?: number,
 *   now?: () => number,
 *   write?: typeof writeRunRecord,
 *   prepareWrite?: typeof prepareRunRecord,
 *   prune?: typeof pruneRuns,
 *   reconcile?: typeof reconcileRuns,
 * }} options
 */
export function createRunRecorder({
  repo,
  env = process.env,
  home,
  kitVersion = null,
  pid = process.pid,
  now = () => Date.now(),
  write = writeRunRecord,
  prepareWrite = prepareRunRecord,
  prune = pruneRuns,
  reconcile = reconcileRuns,
} = {}) {
  const observeTotals = observeTaskTotals();
  const startedMs = now();
  const runId = createRunId(startedMs);
  const dir = runsRootDir({ env, home });
  let file = null;
  let lastWriteAt = 0;
  let failure = null;
  const record = normalizeRunRecord({
    schema: RUN_SCHEMA,
    runId,
    kitVersion,
    ...attemptLinks(repo, { runId, deliveryId: env.OMP_REVIEW_KIT_DELIVERY_ID, attempt: env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT }),
    repoRoot: path.resolve(repo),
    repoName: path.basename(path.resolve(repo)),
    state: 'running',
    startedAt: new Date(startedMs).toISOString(),
    runnerPid: pid,
  });

  const noteWriteFailure = error => {
    failure ??= `write: ${error instanceof Error ? error.message : String(error)}`;
  };
  const attemptWrite = async work => {
    if (failure) return null;
    try {
      return await work();
    } catch (error) {
      noteWriteFailure(error);
      return null;
    }
  };
  const pruneOldRuns = async () => {
    if (failure) return;
    try {
      await prune({ dir });
    } catch {
      // A failed retention pass must not prevent or hide a later write.
    }
  };

  const writeOnce = async () => {
    const written = await attemptWrite(() => write(record, { dir }));
    if (written) file = written;
    lastWriteAt = now();
    return written;
  };
  // Writes are serialized. The host fires progress events without awaiting them, so two writes of
  // one record would otherwise overlap and a settled record could lose to a stale one, or two
  // renames could collide on one temporary path.
  let writeChain = null;
  const persist = () => {
    const next = writeChain ? writeChain.then(writeOnce) : writeOnce();
    writeChain = next.then(() => undefined, () => undefined);
    return next;
  };
  const completion = (input) => {
    const finishedMs = now();
    return buildRunRecord({
      ...input, runId, record,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - startedMs,
    });
  };

  return {
    runId,
    dir,
    get path() {
      return file ?? runRecordFile(dir, runId);
    },
    get record() {
      return record;
    },
    /** The first write: the record exists before the reviewer does, so a killed run is still visible. */
    async start() {
      // A killed or orphaned review from an earlier call must not read as running forever. This is
      // fail-open: reconciliation never blocks the record of the review that is starting.
      try {
        await reconcile({ dir });
      } catch {
        // The reader still sees a dead pid; a reconciliation failure never fails a review.
      }
      await persist();
      return file;
    },
    /**
     * Merges one live stage event into the record. Only start and finish events matter, and the
     * rewrite is throttled; a stage that reports the same status twice updates its numbers only.
     *
     * @param {object} event
     */
    async event(event) {
      if (!event || typeof event !== 'object' || failure || isTerminalRun(record)) return;
      const agent = event.agent ?? null;
      const lane = event.lane ?? null;
      if (!agent) return;
      observeTotals(record, event);
      const existing = record.stages.find(stage => stage.agent === agent && stage.lane === lane);
      const status = event.status ?? 'running';
      const at = now();
      const started = status === 'running' && existing?.status !== 'running';
      const age = Number.isFinite(event.durationMs) && event.durationMs >= 0 && event.durationMs <= at ? event.durationMs : 0;
      const patch = {
        agent,
        lane,
        status,
        startedAt: started ? new Date(at - age).toISOString() : existing?.startedAt ?? null,
        lastProgressAt: new Date(at).toISOString(),
        durationMs: event.durationMs ?? null,
        tokens: event.tokens ?? null,
        requests: event.requests ?? null,
        contextTokens: event.contextTokens ?? null,
        role: event.role ?? null,
        model: event.model ?? null,
      };
      if (existing) Object.assign(existing, patch);
      else record.stages.push(normalizeRunRecord({ stages: [patch] }).stages[0]);
      if (!started && status === 'running' && at - lastWriteAt < LIVE_WRITE_INTERVAL_MS) return;
      await persist();
    },
    /**
     * The final record: the verdict, the timings, the report path and the settled stage list.
     *
     * @param {{ result: object, reportPath?: string|null, reportMs?: number|null }} input
     */
    async complete({ result, reportPath = null, reportMs = null }) {
      // A signal may have written `interrupted` while the review was finishing. The terminal record
      // is evidence about how the run ended and must not be overwritten by a late completion.
      if (isTerminalRun(record)) return file;
      Object.assign(record, completion({ result, reportPath, reportMs }));
      await persist();
      await pruneOldRuns();
      return file;
    },
    /**
     * Finish slow audit I/O before the hook checks its binding. Until publication the observed run
     * remains running; discarding the draft still allows the host to record a failed admission.
     */
    async prepareCompletion(input) {
      await writeChain;
      if (isTerminalRun(record)) return null;
      const final = completion(input);
      const pending = await attemptWrite(() => prepareWrite(final, { dir }));
      await pruneOldRuns();
      return {
        discard: () => pending?.discard(),
        publish() {
          if (isTerminalRun(record)) {
            void pending?.discard();
            return;
          }
          Object.assign(record, final);
          if (!pending) return;
          try {
            pending.publish();
            file = pending.file;
          } catch (error) {
            noteWriteFailure(error);
            void pending.discard();
          }
        },
      };
    },
    /** A run that threw before a verdict: recorded as failed, so the log never hides a crash. */
    async fail(error, response = null) {
      if (isTerminalRun(record)) return file;
      Object.assign(record, normalizeRunRecord({ ...record, ...responseMetadata(response) }));
      record.state = 'failed';
      record.verdict = 'FAILED';
      record.reasons = [error instanceof Error ? error.message : String(error)].slice(0, 1);
      record.finishedAt = new Date(now()).toISOString();
      record.durationMs = now() - startedMs;
      await persist();
      return file;
    },
    /**
     * A run stopped by a signal: terminated by its caller, by the shell, or by the operating system.
     * Unlike `fail`, this is not a crash of the review and not a finding about the change; the
     * record says the review never reached a verdict, so the next attempt resumes instead of
     * reading a zombie "running" forever.
     *
     * @param {string} [reason]
     */
    async interrupt(reason = 'the runner process was terminated') {
      if (isTerminalRun(record)) return file;
      record.state = 'interrupted';
      record.interruption = 'signal';
      record.verdict = 'INTERRUPTED';
      record.reasons = [String(reason)].slice(0, 1);
      record.finishedAt = new Date(now()).toISOString();
      record.durationMs = now() - startedMs;
      await persist();
      return file;
    },
    /** Why the record could not be written, once. Null while everything works. */
    get writeFailure() {
      return failure;
    },
  };
}

export { isTerminalRun };
