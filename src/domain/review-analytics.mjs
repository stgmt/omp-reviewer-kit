// Aggregate normalized run records only. Group labels are a closed vocabulary: even a
// hand-edited record cannot turn an agent or a profile into a channel for arbitrary text.
import { createHash } from 'node:crypto';
import { authorReason, fixRoundCounts, hasProceduralFailure, isTerminalRun } from './review-run-summary.mjs';

const AGENTS = new Set([
  'review-evidence-reconciler', 'review-context-scout', 'review-risk-hunter',
  'review-maintainability', 'review-finding-verifier', 'reviewer-kit',
]);
const measured = ms => Number.isFinite(ms) && ms >= 0;

function median(values) {
  const sorted = values.filter(measured).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function cohorts(rows, key, summarize) {
  return Object.fromEntries(Object.entries(Object.groupBy(rows, key)).map(([label, group]) => [label, summarize(group)]));
}

const counts = codes => cohorts(codes, code => code, rows => rows.length);

function executionSummary(runs) {
  const stages = runs.flatMap(row => row.execution?.stages ?? []);
  return {
    journal: counts(runs.map(row => row.execution?.journal ?? 'unknown')),
    stageStates: counts(stages.map(stage => stage.status)),
    stageReasons: counts(stages.map(stage => stage.reason)),
    issues: counts(stages.flatMap(stage => stage.issues)),
    interruptions: counts(runs.filter(row => row.state === 'interrupted').map(row => row.interruption ?? 'unknown')),
  };
}

const sum = values => values.filter(measured).reduce((total, value) => total + value, 0);
const ratio = (value, total) => total ? value / total : null;

function durations(rows) {
  const samples = rows.filter(isTerminalRun).map(row => row.durationMs).filter(measured);
  return { runs: rows.length, durationSamples: samples.length, durationMs: samples.length ? sum(samples) : null };
}

function outcome(run) {
  if (run.state !== 'blocked') return run.state;
  if (run.requiresFullReview || run.blockKind === 'full-review-required') return 'handoff';
  if (hasProceduralFailure(run) || run.causeKinds.some(kind => ['stage-missing', 'stage-invalid', 'infrastructure'].includes(kind))) {
    if (run.blockerCount === null) return 'unknown';
    return run.blockerCount > 0 ? 'mixed' : 'procedural';
  }
  return run.blockerCount > 0 ? 'actionable' : 'unknown';
}

// A stage-minute is not a wall minute. Merge overlapping fresh stage intervals
// within each attempt, excluding synthesis and the historical durations of replays.
// A missing clock invalidates that sample, not the run's measured end-to-end time.
function stageIntervals(run) {
  const stages = run.stages.filter(stage => !stage.reused && stage.agent !== 'reviewer-kit');
  if (!stages.length) return null;
  const intervals = [];
  for (const stage of stages) {
    const start = Date.parse(stage.startedAt);
    if (!measured(start) || !measured(stage.spentMs) || stage.status === 'running') return null;
    intervals.push([start, start + stage.spentMs]);
  }
  let wall = 0;
  let end = 0;
  for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
    wall += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return { wall, work: sum(stages.map(stage => stage.spentMs)) };
}

function summarizeRuns(runs) {
  const count = matches => runs.filter(matches).length;
  const passed = count(run => run.state === 'passed');
  const blocked = count(run => run.state === 'blocked');
  const calls = runs.flatMap(agentCalls).filter(call => !call.reused);
  const stages = runs.flatMap(run => run.stages).filter(stage => stage.agent !== 'reviewer-kit' && stage.status !== 'running');
  const intervals = runs.map(stageIntervals).filter(Boolean);
  const stageWallMs = intervals.length ? sum(intervals.map(row => row.wall)) : null;
  const stageWorkMs = intervals.length ? sum(intervals.map(row => row.work)) : null;
  const observations = runs.filter(row => !row.journalHit);
  const observed = key => {
    const values = observations.map(row => row[key]).filter(measured);
    return values.length ? sum(values) : null;
  };
  const observedReadPreviews = observed('observedReadPreviews');
  return {
    ...durations(runs),
    // Positive observations are a partial reported amount, not the price of a delivery.
    reportedCostUsd: observed('reportedCostUsd') || null, costSamples: observations.filter(row => measured(row.reportedCostUsd)).length,
    zeroCostReports: observations.filter(row => row.reportedCostUsd === 0).length,
    costCoverage: observations.some(row => row.reportedCostUsd > 0) ? 'partial' : 'unknown',
    observedToolStarts: observed('observedToolStarts'), observedReadPreviews,
    repeatedReadPreviews: observed('repeatedReadPreviews'), readCoverage: observedReadPreviews === null ? 'unavailable' : 'partial',
    requests: sum(calls.map(call => call.requests)), tokens: sum(calls.map(call => call.tokens)),
    callsMissingRequests: calls.filter(call => !measured(call.requests)).length,
    callsMissingTokens: calls.filter(call => !measured(call.tokens)).length,
    stageReuseRate: ratio(stages.filter(stage => stage.reused).length, stages.length),
    stageClockSamples: intervals.length, stageWorkMs, stageWallMs,
    stageOverlapMs: intervals.length ? stageWorkMs - stageWallMs : null,
    passed,
    blocked,
    blockRate: passed + blocked ? blocked / (passed + blocked) : null,
    proceduralFailures: count(hasProceduralFailure),
    noProgress: count(run => run.noProgress > 0),
    escalations: count(run => run.actions.includes('ESCALATE')),
    medianMs: median(runs.map(run => run.durationMs)),
    historicalMedianMs: median(runs.map(run => run.historicalDurationMs)),
  };
}

function agentCalls(run) {
  // Synthesis normally lives outside stages. On timeout it is already a stage.
  const calls = run.stages.filter(stage => stage.status !== 'running');
  if (measured(run.reviewer.durationMs) && !calls.some(stage => stage.agent === 'reviewer-kit')) {
    calls.push({ ...run.reviewer, agent: 'reviewer-kit' });
  }
  return calls;
}

function summarizeAgent(calls) {
  const performed = calls.filter(call => !call.reused);
  const fresh = performed.map(call => call.spentMs).filter(measured);
  const history = calls.map(call => call.historicalDurationMs).filter(measured);
  return {
    freshCalls: performed.length,
    freshTimeouts: performed.filter(call => call.timedOut).length,
    freshStructure: cohorts(performed, call => ['valid', 'incomplete', 'invalid', 'unavailable'].includes(call.structure) ? call.structure : 'unknown', rows => rows.length),
    samples: fresh.length,
    medianMs: median(fresh),
    spentMs: fresh.reduce((sum, ms) => sum + ms, 0),
    reused: calls.filter(call => call.reused).length,
    historicalMs: history.reduce((sum, ms) => sum + ms, 0),
    historicalMedianMs: median(history),
  };
}

// No inference from timestamps, similarly named tasks or neighbouring commits. A retained
// PASS can only establish a complete series if each link has a strictly earlier round.
function roundsToPass(runs) {
  const byHash = new Map(runs.filter(run => run.runId).map(run => [createHash('sha256').update(run.runId).digest('hex'), run]));
  const rounds = [];
  const durations = [];
  let incomplete = 0;
  for (const end of runs) {
    if (!end.taskHash || end.state !== 'passed' || end.journalHit || !end.round) continue;
    const chain = [end];
    let cursor = end;
    while (cursor.round > 1) {
      const parent = byHash.get(cursor.previousRunHash);
      if (!parent || parent.taskHash !== end.taskHash || parent.repoRoot !== end.repoRoot
        || parent.round !== cursor.round - 1 || parent.journalHit || !['blocked', 'failed'].includes(parent.state)) break;
      chain.push(parent);
      cursor = parent;
    }
    if (cursor.round !== 1 || cursor.followUp !== false) { incomplete++; continue; }
    rounds.push(chain.filter(run => run.state === 'passed' || run.blockerCount > 0).length);
    if (chain.every(run => measured(run.durationMs))) durations.push(chain.reduce((sum, run) => sum + run.durationMs, 0));
  }
  return { samples: rounds.length, incomplete, medianSubstantiveRounds: median(rounds), medianReviewMs: median(durations) };
}

function fixRoundSummary(runs) {
  const plans = runs.filter(row => row.followUp && !row.journalHit).map(row => fixRoundCounts(row.fixRound)).filter(Boolean);
  const searches = plans.filter(plan => measured(plan.fullPaths) && measured(plan.searchedPaths));
  const facts = sum(plans.map(plan => plan.facts));
  const reusedFacts = sum(plans.map(plan => plan.reusedFacts));
  return {
    samples: plans.length, differential: plans.filter(plan => plan.mode === 'differential').length,
    facts, reusedFacts, factReuseRate: ratio(reusedFacts, facts),
    missedPreviousRound: sum(plans.map(plan => plan.missedPreviousRound)),
    newScope: sum(plans.map(plan => plan.newScope)), introducedByFix: sum(plans.map(plan => plan.introducedByFix)),
    // Logical paths per literal query, not measured disk reads or model time saved.
    searchSamples: searches.length, fullPaths: sum(searches.map(plan => plan.fullPaths)),
    searchedPaths: sum(searches.map(plan => plan.searchedPaths)),
    invalidations: cohorts(plans.flatMap(plan => plan.invalidations), code => code, rows => rows.length),
  };
}

function observedState(latest, end) {
  if (end) return 'committed';
  if (latest?.state === 'COMMITTED') return 'unconfirmed';
  if (latest?.state === 'CLOSED') return 'closed';
  if (latest?.state === 'INTERRUPTED') return 'interrupted';
  return latest ? 'open' : 'unknown';
}

// Membership comes from the current host invocation, never a cached response, task
// name, parent chain or timing proximity. One run can appear in many status calls.
function deliveryAttempts(rows, calls) {
  const linked = (row, call) => row.runHash && row.runHash === call.runHash && row.attemptHash && row.attemptHash === call.attemptHash;
  const missingCommandLinks = rows.filter(row => !calls.some(call => linked(row, call))).length;
  const missingRuns = new Set(calls.filter(call => call.runHash && !rows.some(row => linked(row, call))).map(call => call.runHash)).size;
  const sameInputs = Object.groupBy(rows.filter(row => row.treeOid && row.journalKey),
    row => JSON.stringify([row.treeOid, row.journalKey]));
  const attempts = new Set([...rows, ...calls].map(row => row.attemptHash).filter(Boolean));
  const ordered = calls.toSorted((a, b) => a.finishedAt - b.finishedAt);
  const end = ordered.find(call => call.state === 'COMMITTED' && call.commitHash);
  const start = ordered.find(call => call.command === '--commit' && call.revision === 1 && call.attemptHash);
  const latest = ordered.findLast(call => ['INTERRUPTED', 'RUNNING', 'NEEDS_FIX', 'COMMITTED', 'CLOSED'].includes(call.state));
  const totals = durations(rows);
  // The current author protocol numbers attempts starting at one. Reject a gap
  // even when BOTH the run and its invocation were pruned. A status is not a start.
  const numbered = calls.filter(call => call.attemptHash && call.revision > 0);
  const revisions = new Map(numbered.map(call => [call.revision, call.attemptHash]));
  const missingRevisions = revisions.size ? Math.max(...revisions.keys()) - revisions.size : null;
  const consistent = missingRevisions === 0 && revisions.size === attempts.size
    && numbered.every(call => revisions.get(call.revision) === call.attemptHash)
    && new Set(rows.map(row => row.attemptHash)).size === rows.length;
  const complete = start && end && start.startedAt <= end.finishedAt && !missingCommandLinks && !missingRuns && consistent
    && end.revision === attempts.size && rows.length === attempts.size && totals.durationSamples === rows.length
    && rows.some(row => linked(row, end) && row.state === 'passed');
  return {
    ...totals, calls: calls.length, observedAttempts: attempts.size, missingCommandLinks, missingRuns, missingRevisions,
    committed: Boolean(end), elapsedToCommitMs: complete ? end.finishedAt - start.startedAt : null,
    state: observedState(latest, end),
    repeatedInputs: Object.values(sameInputs).filter(group => group.length > 1).map(durations),
  };
}

function attemptSummary(records, events) {
  const runs = Object.groupBy(records.filter(row => row.deliveryHash), row => row.deliveryHash);
  const commands = Object.groupBy(events.filter(row => row.deliveryHash), row => row.deliveryHash);
  const ids = new Set([...Object.keys(runs), ...Object.keys(commands)]);
  const series = Array.from(ids, id => deliveryAttempts(runs[id] ?? [], commands[id] ?? []));
  const complete = series.filter(row => measured(row.elapsedToCommitMs));
  return {
    series, states: counts(series.map(row => row.state)), committed: series.filter(row => row.committed).length,
    recoveries: events.filter(row => row.recovered).length,
    commandReasons: counts(events.map(row => authorReason(row.reason)).filter(Boolean)),
    commandStates: counts(events.map(row => row.state)),
    callsWithoutAttempt: events.filter(row => !row.attemptHash).length,
    unlinkedRuns: records.filter(row => !row.deliveryHash).length, unlinkedCalls: events.filter(row => !row.deliveryHash).length,
    toCommit: { samples: complete.length, medianAttempts: median(complete.map(row => row.observedAttempts)),
      medianDurationMs: median(complete.map(row => row.durationMs)), medianElapsedMs: median(complete.map(row => row.elapsedToCommitMs)) },
  };
}

function deliverySummary(events) {
  const byDelivery = Object.groupBy(events.filter(event => event.deliveryHash), event => event.deliveryHash);
  const elapsed = [];
  const calls = [];
  let committed = 0;
  for (const series of Object.values(byDelivery)) {
    const end = series.filter(row => row.state === 'COMMITTED').sort((a, b) => a.finishedAt - b.finishedAt)[0];
    if (!end) continue;
    committed++;
    const before = series.filter(row => row.finishedAt <= end.finishedAt);
    const first = before.filter(row => row.command === '--commit').sort((a, b) => a.startedAt - b.startedAt)[0];
    if (!first) continue; // An orphaned resume or a pruned initial attempt is not a fast delivery.
    elapsed.push(end.finishedAt - first.startedAt);
    calls.push(before.filter(row => row.startedAt >= first.startedAt).length);
  }
  const count = command => events.filter(row => row.command === command).length;
  return {
    calls: events.length, committed, samples: elapsed.length,
    medianToObservedCommitMs: median(elapsed), medianCallsToCommit: median(calls),
    initialCalls: count('--commit'), continuationCalls: count('--continue'),
    resumeCalls: count('--resume'), statusCalls: count('--delivery-status'), disputes: count('--dispute'), cancelCalls: count('--cancel'),
    interrupted: events.filter(row => row.state === 'INTERRUPTED').length,
    responseBytes: sum(events.map(row => row.responseBytes)), medianResponseBytes: median(events.map(row => row.responseBytes)),
  };
}

/** Delivery linkage includes live runs. BLOCK share uses terminal verdicts only. */
export function reviewAnalytics(records, events = []) {
  const runs = records.filter(isTerminalRun);
  return {
    schema: 'review-analytics@1',
    unfinished: records.length - runs.length,
    totals: summarizeRuns(runs),
    toPass: roundsToPass(runs),
    attempts: attemptSummary(records, events),
    causes: counts(runs.flatMap(row => row.causeKinds)),
    execution: executionSummary(runs),
    byMode: cohorts(runs, row => row.reviewMode ?? 'unknown', durations),
    byOutcome: cohorts(runs, outcome, durations),
    delivery: deliverySummary(events),
    fixRound: fixRoundSummary(runs),
    byProfile: cohorts(runs, run => ['full', 'spec-docs'].includes(run.profile) ? run.profile : 'unknown', summarizeRuns),
    byReuse: cohorts(runs, run => run.journalHit ? 'replay' : run.stages.some(stage => stage.reused) ? 'partial' : 'fresh', summarizeRuns),
    byFollowUp: cohorts(runs, run => run.followUp === null ? 'unknown' : run.followUp ? 'followUp' : 'initial', summarizeRuns),
    byAgent: cohorts(runs.flatMap(agentCalls), call => AGENTS.has(call.agent) ? call.agent : 'unknown', summarizeAgent),
  };
}
