import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recordAuthorEvent, readAuthorEvents } from '../src/infra/author-metrics.mjs';
import { attemptLinks, readRunRecords, reconcileRuns } from '../src/infra/review-run-store.mjs';
import { buildRunRecord, createRunRecorder } from '../src/native/review-telemetry.mjs';
import { reviewAnalytics } from '../src/domain/review-analytics.mjs';
import { normalizeRunRecord } from '../src/domain/review-run-summary.mjs';

async function isolated(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'attempts-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const env = { OMP_REVIEW_KIT_RUNS_DIR: dir, OMP_REVIEW_KIT_DELIVERY_ID: 'private-delivery',
    OMP_REVIEW_KIT_DELIVERY_ATTEMPT: 'private-attempt' };
  return { dir, repo: path.join(dir, 'project'), env };
}

test('A lost runner and a later status retain the same anonymous attempt, not the recovery delay', async t => {
  const options = await isolated(t);
  const { dir, repo, env } = options;
  const run = createRunRecorder(options);
  await run.start();
  await reconcileRuns({ dir, isAlive: () => false });
  const [record] = await readRunRecords({ dir });
  assert.equal(record.interruption, 'runner-gone');
  assert.equal(record.durationMs, null);
  const result = { deliveryId: env.OMP_REVIEW_KIT_DELIVERY_ID, attempt: env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT,
    runId: run.runId, revision: 3, state: 'INTERRUPTED', reason: 'NO_REVIEW_RESPONSE', recovered: true };
  for (const project of [repo, path.join(dir, 'other')]) {
    await recordAuthorEvent({ repo: project, env, args: ['status', 'private-input'], result, startedAt: Date.now() });
  }
  const [event] = await readAuthorEvents(options);
  for (const key of ['deliveryHash', 'attemptHash', 'runHash']) {
    assert.match(event[key], /^[0-9a-f]{64}$/);
    assert.equal(record[key], event[key]);
    assert.equal(new Set((await readAuthorEvents({ env })).map(row => row[key])).size, 2);
    assert.equal(normalizeRunRecord({ [key]: 'private-value' })[key], null);
  }
  assert.deepEqual([event.revision, event.reason, event.recovered], [3, 'NO_REVIEW_RESPONSE', true]);
  const { attempts, execution } = reviewAnalytics([record], [event]);
  assert.deepEqual(attempts.commandReasons, { NO_REVIEW_RESPONSE: 1 });
  assert.deepEqual(execution.interruptions, { 'runner-gone': 1 });
  assert.equal(attempts.series[0].missingRevisions, 2);
  assert.equal(attempts.series[0].state, 'interrupted');
  const folder = path.join(dir, 'author-events');
  for (const file of await readdir(folder)) {
    const text = await readFile(path.join(folder, file), 'utf8');
    assert.ok(!text.includes(run.runId) && !text.includes('private-'));
  }
  assert.doesNotMatch(JSON.stringify(record), /private-/);
});

test('All retained siblings count in the anonymized control, independently of the shorter PASS chain', async () => {
  const { attempts } = JSON.parse(await readFile(new URL('./fixtures/round-baseline.json', import.meta.url), 'utf8'));
  // The fixture supplies the independently established delivery association. No heuristic joins.
  const rows = attempts.map(a => {
    const record = attemptLinks('project', a);
    if (!a.mode) return normalizeRunRecord({ ...record, state: 'interrupted' });
    return buildRunRecord({ runId: a.runId, record: { ...record, reportedCostUsd: a.reportedCostUsd }, durationMs: a.durationMs,
      result: { verdict: { pass: a.verdict === 'PASS', verdictClass: a.verdictClass }, journal: { key: a.journalId, treeOid: a.treeId },
        response: { taskId: a.deliveryId, previousRunId: a.previousRunId, round: a.round, actions: a.actions,
          blockers: Array(a.blockerCount).fill({}), fixRoundScope: a.mode === 'fix' ? { mode: 'fix', requiresFullReview: a.requiresFullReview } : null },
        stages: a.stages.map(s => ({ ...s, structuredStatus: s.structure, durationMs: s.historicalDurationMs ?? s.spentMs })) } });
  });
  const report = reviewAnalytics(rows.reverse());
  assert.equal(report.toPass.medianReviewMs, 21_750_013);
  assert.equal(report.totals.durationMs, 61_508_310);
  assert.equal(report.totals.durationSamples, 20);
  assert.equal(report.totals.reportedCostUsd, null);
  assert.equal(report.totals.zeroCostReports, 20);
  assert.equal(report.byMode.fix.durationMs, 8_656_182);
  assert.equal(report.byMode.full.durationMs, 52_852_128);
  assert.deepEqual(report.byOutcome.procedural, { runs: 10, durationSamples: 10, durationMs: 32_236_011 });
  assert.equal(report.byOutcome.mixed.runs, 3);
  assert.equal(report.byOutcome.handoff.runs, 3);
  assert.deepEqual(report.byAgent['review-context-scout'].freshStructure, { incomplete: 9, invalid: 2, valid: 7 });
  const hunter = report.byAgent['review-risk-hunter'];
  assert.deepEqual([hunter.freshCalls, hunter.freshTimeouts, hunter.spentMs], [19, 4, 36_695_534]);
  const first = report.attempts.series.find(row => row.runs === 13);
  assert.equal(first.durationMs, 44_891_220);
  assert.equal(first.missingCommandLinks, 13);
  const second = report.attempts.series.find(row => row.runs === 8);
  assert.equal(second.durationSamples, 7);
  assert.deepEqual(second.repeatedInputs, [{ runs: 5, durationSamples: 5, durationMs: 6_402_813 }]);
});

test('Two siblings and a committed replay count once each; a missing run or start removes the complete sample', async t => {
  const options = await isolated(t);
  const { env, dir } = options;
  let time = Date.now() - 10_000;
  const issued = [];
  for (const revision of [1, 2, 3]) {
    const attempt = `private-attempt-${revision}`;
    env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT = attempt;
    const run = createRunRecorder({ ...options, now: () => time });
    const startedAt = time;
    await run.start();
    time += revision === 3 ? 10 : 100;
    await run.complete({ result: { journal: { hit: revision === 3, durationMs: 900 },
      verdict: { pass: revision === 3, causes: revision === 3 ? [] : [{ kind: 'stage-invalid' }] },
      response: { previousRunId: 'private-parent', execution: revision === 3 ? { journal: 'hit' } : { journal: 'rejected',
        stages: [{ status: 'fresh', inputs: 'private-key', reason: 'inputs-changed', issues: ['invalid-result', 'private-error'] }] } },
      stages: [{ agent: 'review-context-scout', durationMs: 80, structuredStatus: 'invalid' }] } });
    const result = { deliveryId: env.OMP_REVIEW_KIT_DELIVERY_ID, runId: run.runId, attempt, revision,
      state: revision === 3 ? 'COMMITTED' : 'NEEDS_FIX', commit: 'a'.repeat(40), reason: 'private-message' };
    const call = { ...options, result, startedAt, now: () => time };
    await recordAuthorEvent({ ...call, args: [revision === 1 ? 'commit' : 'continue'] });
    issued.push(call);
    time += 200;
  }
  await recordAuthorEvent({ ...issued[2], args: ['resume'], startedAt: time, result: { ...issued[2].result, recovered: true } });
  const records = await readRunRecords({ dir });
  const events = await readAuthorEvents(options);
  const report = reviewAnalytics(records, events);
  assert.equal(report.byAgent['review-context-scout'].spentMs, 160);
  assert.deepEqual(report.causes, { 'stage-invalid': 2 });
  assert.deepEqual(report.execution.stageReasons, { 'inputs-changed': 2 });
  assert.deepEqual(report.execution.stageStates, { fresh: 2 });
  assert.deepEqual(report.execution.issues, { 'invalid-result': 2 });
  assert.deepEqual(report.execution.journal, { rejected: 2, hit: 1 });
  assert.equal(report.attempts.recoveries, 1);
  assert.equal(report.attempts.committed, 1);
  assert.deepEqual(report.attempts.toCommit, { samples: 1, medianAttempts: 3, medianDurationMs: 210, medianElapsedMs: 610 });
  assert.doesNotMatch(JSON.stringify({ records, events, report }), /private-|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.doesNotMatch(JSON.stringify(report), /[a-f0-9]{64}/);
  const lost = reviewAnalytics([records[0], records[2]], events).attempts;
  assert.equal(lost.series[0].missingRuns, 1);
  assert.equal(lost.toCommit.samples, 0);
  assert.equal(reviewAnalytics(records, events.filter(row => row.revision !== 1)).attempts.toCommit.samples, 0);
  assert.equal(reviewAnalytics(records, events.filter(row => row.revision !== 2)).attempts.toCommit.samples, 0);
  const pruned = reviewAnalytics([records[0], records[2]], events.filter(row => row.revision !== 2)).attempts;
  assert.equal(pruned.toCommit.samples, 0);
  assert.equal(pruned.series[0].missingRevisions, 1);
  assert.equal(reviewAnalytics(records, events.map(row => ({ ...row, commitHash: null }))).attempts.committed, 0);
});

test('Legacy command-only history is neither a verified commit nor a zero-cost linked delivery', async t => {
  const options = await isolated(t);
  await recordAuthorEvent({ ...options, args: ['commit'], startedAt: Date.now(), result: {
    state: 'COMMITTED', deliveryId: 'old', reason: 'private-error', commit: 'not-an-oid',
  } });
  const records = [normalizeRunRecord({ state: 'passed', durationMs: 52 })];
  const report = reviewAnalytics(records, await readAuthorEvents(options));
  assert.equal(report.delivery.committed, 1);
  assert.equal(report.attempts.unlinkedRuns, 1);
  assert.equal(report.attempts.callsWithoutAttempt, 1);
  assert.deepEqual(report.attempts.states, { unconfirmed: 1 });
  assert.deepEqual(report.attempts.commandReasons, { unknown: 1 });
  assert.equal(report.attempts.series[0].durationMs, null);
  assert.equal(report.attempts.series[0].missingRevisions, null);
  assert.equal(report.byMode.unknown.runs, 1);
  assert.equal(report.totals.costCoverage, 'unknown');
});

test('Given cancel, protected inspection and stalled outcomes, When author events are read and analyzed, Then their bounded commands, states and reasons stay distinguishable', async t => {
  const options = await isolated(t);
  const { env, repo } = options;
  const base = Date.now() - 5000;
  const cases = [
    [['cancel'], 'INTERRUPTED', 'CANCELLED', '--cancel'],
    [['cancel'], 'RUNNING', 'CANCELLATION_REQUESTED', '--cancel'],
    [['status'], 'NEEDS_FIX', 'REVIEW_INCOMPLETE', '--delivery-status'],
    [['status'], 'NEEDS_FIX', 'REVIEW_STALLED', '--delivery-status'],
    [['continue'], 'NEEDS_FIX', 'PENDING_DISPUTE', '--continue'],
    [['continue'], 'NEEDS_FIX', 'OBJECTION_CONFLICT', '--continue'],
    [['commit'], 'AWAITING_AUTHORIZATION', 'AUTHORIZATION_REQUIRED', '--commit'],
  ];
  for (const [index, [command, state, reason]] of cases.entries()) {
    const startedAt = base + index * 20;
    await recordAuthorEvent({ repo, env, args: [...command, 'private-input'], result: { state, reason }, startedAt, now: () => startedAt + 10 });
  }
  const events = await readAuthorEvents({ repo, env, now: base + 10_000 });
  assert.deepEqual(events.map(row => [row.command, row.state, row.reason]).sort(),
    cases.map(([, state, reason, command]) => [command, state, reason]).sort());
  const report = reviewAnalytics([], events);
  assert.equal(report.delivery.cancelCalls, 2);
  assert.equal(report.attempts.commandStates.AWAITING_AUTHORIZATION, 1);
  assert.deepEqual(report.attempts.commandReasons, {
    CANCELLED: 1, CANCELLATION_REQUESTED: 1, REVIEW_INCOMPLETE: 1, REVIEW_STALLED: 1,
    PENDING_DISPUTE: 1, OBJECTION_CONFLICT: 1, AUTHORIZATION_REQUIRED: 1,
  });
});
