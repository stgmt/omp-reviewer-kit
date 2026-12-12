// Aggregate normalized run records only. Group labels are a closed vocabulary: even a
// hand-edited record cannot turn an agent or a profile into a channel for arbitrary text.
import { createHash } from 'node:crypto';
import { fixRoundCounts, hasProceduralFailure, isTerminalRun } from './review-run-summary.mjs';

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

const sum = values => values.filter(measured).reduce((total, value) => total + value, 0);
const ratio = (value, total) => total ? value / total : null;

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
    reportedCostUsd: observed('reportedCostUsd'), costSamples: observations.filter(row => measured(row.reportedCostUsd)).length,
    observedToolStarts: observed('observedToolStarts'), observedReadPreviews,
    repeatedReadPreviews: observed('repeatedReadPreviews'), readCoverage: observedReadPreviews === null ? 'unavailable' : 'partial',
    requests: sum(calls.map(call => call.requests)), tokens: sum(calls.map(call => call.tokens)),
    callsMissingRequests: calls.filter(call => !measured(call.requests)).length,
    callsMissingTokens: calls.filter(call => !measured(call.tokens)).length,
    stageReuseRate: ratio(stages.filter(stage => stage.reused).length, stages.length),
    stageClockSamples: intervals.length, stageWorkMs, stageWallMs,
    stageOverlapMs: intervals.length ? stageWorkMs - stageWallMs : null,
    runs: runs.length,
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
  const fresh = calls.filter(call => !call.reused).map(call => call.spentMs).filter(measured);
  const history = calls.map(call => call.historicalDurationMs).filter(measured);
  return {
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
    resumeCalls: count('--resume'), statusCalls: count('--delivery-status'), disputes: count('--dispute'),
    interrupted: events.filter(row => row.state === 'INTERRUPTED').length,
    responseBytes: sum(events.map(row => row.responseBytes)), medianResponseBytes: median(events.map(row => row.responseBytes)),
  };
}

/** Terminal records only. BLOCK share uses verdicts, not attempted or unfinished runs. */
export function reviewAnalytics(records, events = []) {
  const runs = records.filter(isTerminalRun);
  return {
    schema: 'review-analytics@1',
    unfinished: records.length - runs.length,
    totals: summarizeRuns(runs),
    toPass: roundsToPass(runs),
    delivery: deliverySummary(events),
    fixRound: fixRoundSummary(runs),
    byProfile: cohorts(runs, run => ['full', 'spec-docs'].includes(run.profile) ? run.profile : 'unknown', summarizeRuns),
    byReuse: cohorts(runs, run => run.journalHit ? 'replay' : run.stages.some(stage => stage.reused) ? 'partial' : 'fresh', summarizeRuns),
    byFollowUp: cohorts(runs, run => run.followUp === null ? 'unknown' : run.followUp ? 'followUp' : 'initial', summarizeRuns),
    byAgent: cohorts(runs.flatMap(agentCalls), call => AGENTS.has(call.agent) ? call.agent : 'unknown', summarizeAgent),
  };
}
