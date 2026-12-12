// Aggregate normalized run records only. Group labels are a closed vocabulary: even a
// hand-edited record cannot turn an agent or a profile into a channel for arbitrary text.
import { createHash } from 'node:crypto';
import { hasProceduralFailure, isTerminalRun } from './review-run-summary.mjs';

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

function summarizeRuns(runs) {
  const count = matches => runs.filter(matches).length;
  const passed = count(run => run.state === 'passed');
  const blocked = count(run => run.state === 'blocked');
  return {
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

/** Terminal records only. BLOCK share uses verdicts, not attempted or unfinished runs. */
export function reviewAnalytics(records) {
  const runs = records.filter(isTerminalRun);
  return {
    schema: 'review-analytics@1',
    unfinished: records.length - runs.length,
    totals: summarizeRuns(runs),
    toPass: roundsToPass(runs),
    byProfile: cohorts(runs, run => ['full', 'spec-docs'].includes(run.profile) ? run.profile : 'unknown', summarizeRuns),
    byReuse: cohorts(runs, run => run.journalHit ? 'replay' : run.stages.some(stage => stage.reused) ? 'partial' : 'fresh', summarizeRuns),
    byFollowUp: cohorts(runs, run => run.followUp === null ? 'unknown' : run.followUp ? 'followUp' : 'initial', summarizeRuns),
    byAgent: cohorts(runs.flatMap(agentCalls), call => AGENTS.has(call.agent) ? call.agent : 'unknown', summarizeAgent),
  };
}
