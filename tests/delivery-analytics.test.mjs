import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../scripts/review-runs.mjs';
import { createHash } from 'node:crypto';
import { progressEvents } from '../src/native/task-engine.mjs';
import { readRunRecord } from '../src/infra/review-run-store.mjs';
import { reviewAnalytics } from '../src/domain/review-analytics.mjs';
import { buildRunRecord, createRunRecorder } from '../src/native/review-telemetry.mjs';
import { runActivity } from '../src/domain/review-liveness.mjs';
import { probeRun } from '../src/infra/review-liveness-probe.mjs';

async function isolated(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ux-analytics-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  return { dir, repo: path.join(dir, 'private-project'), env: { OMP_REVIEW_KIT_RUNS_DIR: dir } };
}

test('Given concurrent lanes with different ages, live status retains both clocks and cannot hide one stalled task behind another', async t => {
  const { dir, repo, env } = await isolated(t);
  let now = 100_000;
  const run = createRunRecorder({ repo, env, now: () => now });
  await run.start();
  const agent = 'review-risk-hunter';
  await run.event({ agent, lane: 'security', status: 'running' });
  now += 305_000;
  await run.event({ agent, lane: 'correctness', status: 'running', durationMs: 2000 });
  const probe = await probeRun(run.record, { dir, now, stat: () => ({ mtimeMs: now }), alive: () => true, waiter: () => null });
  const row = runActivity(run.record, probe, now);
  assert.equal(row.kind, 'stalled');
  assert.equal(row.nextAction, 'ESCALATE');
  assert.deepEqual(row.activeStages.map(s => [s.lane, s.elapsedMs, s.progressAgeMs]), [['security', 305_000, 305_000], ['correctness', 2000, 0]]);
  assert.match(row.text, /security/);
  assert.match(row.text, /correctness/);
  now += 10;
  await run.event({ agent, lane: 'security', status: 'completed', durationMs: 305_010 });
  const resumed = await probeRun(run.record, { dir, now, stat: () => ({ mtimeMs: now }), alive: () => true, waiter: () => null });
  assert.equal(resumed.kind, 'working');
  assert.equal(runActivity(run.record, resumed, now).activeStages.length, 1);
});

test('Given overlapping stage intervals, wall time counts overlap once and cached stages cost no requests', async t => {
  const { env, repo } = await isolated(t);
  let now = 10_000;
  const run = createRunRecorder({ repo, env, now: () => now });
  await run.start();
  const a = { agent: 'review-maintainability' };
  const b = { agent: 'review-context-scout' };
  await run.event({ ...a, status: 'running' });
  now += 500;
  await run.event({ ...b, status: 'running' });
  now += 2_500;
  await run.complete({ result: { verdict: { pass: true }, response: { round: 1 }, stages: [
    { ...a, durationMs: 2000, requests: 2, tokens: 200, exitCode: 0 },
    { ...b, durationMs: 1500, requests: 1, tokens: 100, exitCode: 0 },
    { agent: 'review-risk-hunter', reused: true, durationMs: 10_000, requests: 27, tokens: 999, exitCode: 0 },
  ], runSummary: { reviewer: { durationMs: 600, requests: 3, tokens: 50 } } } });
  const report = reviewAnalytics([run.record]);
  assert.equal(report.byFollowUp.initial.medianMs, 3000);
  assert.equal(report.byFollowUp.initial.requests, 6);
  assert.equal(report.byFollowUp.initial.tokens, 350);
  assert.equal(report.totals.stageWallMs, 2000);
  assert.equal(report.totals.stageWorkMs, 3500);
  assert.equal(report.totals.stageOverlapMs, 1500);
  assert.equal(report.totals.stageReuseRate, 1 / 3);
});

test('Given private fix-round evidence and a replay, telemetry retains only closed reason labels, counts and actual work', () => {
  const raw = 'PRIVATE_PATH_OR_SOURCE';
  const fact = { path: raw, symbol: raw, references: [raw] };
  const sample = hit => buildRunRecord({ record: {}, runId: hit ? 'replay' : 'first', durationMs: 100, result: {
    verdict: { pass: false }, journal: { hit }, response: { round: 2, previousRunId: raw,
      blockers: [{ status: 'missed_previous_round', witness: { quote: raw } }, { status: 'new_scope' }, { status: 'introduced_by_fix' }],
      fixRound: { mode: 'differential', facts: [fact, fact], reusedFacts: [fact], changedPaths: [raw],
        search: { fullPaths: 10, searchedPaths: 7 }, invalidations: [{ path: raw, reason: 'consumer_changed' }, { reason: raw }] } },
  } });
  const rows = [sample(false), sample(true)];
  const aggregate = reviewAnalytics(rows);
  assert.equal(aggregate.fixRound.missedPreviousRound, 1);
  assert.equal(aggregate.fixRound.newScope, 1);
  assert.equal(aggregate.fixRound.introducedByFix, 1);
  assert.equal(aggregate.fixRound.factReuseRate, 0.5);
  assert.equal(aggregate.fixRound.fullPaths, 10);
  assert.equal(aggregate.fixRound.searchedPaths, 7);
  assert.deepEqual(aggregate.fixRound.invalidations, { consumer_changed: 1, unknown: 1 });
  assert.doesNotMatch(JSON.stringify({ rows, aggregate }), /PRIVATE_PATH_OR_SOURCE/);
});

test('Given retries, repeated status and a foreign repository, the CLI reports one observed delivery without storing author material', async t => {
  const { recordAuthorEvent } = await import('../src/infra/author-metrics.mjs');
  const { dir, env, repo } = await isolated(t);
  const started = Date.now() - 10_000;
  const secret = 'private-task-evidence';
  const sample = async (ms, command, state, project = repo, extra = {}) => {
    const result = { deliveryId: secret, runId: secret, state, findings: [secret], action: secret, ...extra };
    await recordAuthorEvent({ repo: project, env, args: [...command, secret], result, startedAt: started + ms, now: () => started + ms + 100 });
    return Buffer.byteLength(JSON.stringify(result));
  };
  let bytes = await sample(0, ['commit'], 'NEEDS_FIX');
  bytes += await sample(100, ['resume'], 'NEEDS_FIX');
  bytes += await sample(200, ['dispute'], 'RECEIVED');
  bytes += await sample(1000, ['continue'], 'COMMITTED');
  bytes += await sample(2000, ['resume'], 'COMMITTED');
  await sample(4000, ['commit'], 'COMMITTED', path.join(dir, 'foreign'));
  const lines = [];
  assert.equal(await main(['--repo', repo, '--analytics', '--json'], { env, out: line => lines.push(line) }), 0);
  const delivery = JSON.parse(lines[0]).delivery;
  assert.equal(delivery.calls, 5);
  assert.equal(delivery.committed, 1);
  assert.equal(delivery.medianToObservedCommitMs, 1100);
  assert.equal(delivery.responseBytes, bytes);
  assert.equal(delivery.resumeCalls, 2);
  assert.equal(delivery.disputes, 1);
  assert.doesNotMatch(lines[0], /private|foreign/);
  const events = path.join(dir, 'author-events');
  const files = await readdir(events);
  assert.equal(files.length, 6);
  for (const file of files) assert.doesNotMatch(file + await readFile(path.join(events, file), 'utf8'), /private|foreign/);
});

test('Given a close invocation, when the event is recorded and read back, then the command and CLOSED state survive', async t => {
  const { recordAuthorEvent, readAuthorEvents } = await import('../src/infra/author-metrics.mjs');
  const { env, repo } = await isolated(t);
  const started = Date.now() - 1000;
  await recordAuthorEvent({ repo, env, args: ['close', 'D-' + 'a'.repeat(32)],
    result: { state: 'CLOSED', deliveryId: 'D-' + 'a'.repeat(32) }, startedAt: started, now: () => started + 50 });
  const rows = await readAuthorEvents({ repo, env, now: started + 100 });
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].command, '--close');
  assert.equal(rows[0].state, 'CLOSED');
});

test('Given duplicated rolling previews across lanes, only unambiguous successful reads and cumulative reported cost count, without persisting any preview identity', async t => {
  const { env, repo } = await isolated(t);
  const run = createRunRecorder({ repo, env });
  const file = await run.start();
  const secret = 'src/sensitive-key.ts';
  const marker = createHash('sha256').update(secret).digest('hex');
  const read = { tool: 'read', args: secret, argsKey: 'path', isError: false, endMs: 111 };
  async function emit(target, lane, recentTools, cost, toolCount) {
    const [event] = progressEvents({ details: { progress: [{ agent: 'review-risk-hunter', status: 'running', recentTools, cost, toolCount }] } }, `RiskHunter-${lane}`);
    assert.ok(!JSON.stringify(event).includes(marker));
    assert.ok(!JSON.stringify(event).includes(secret));
    await target.event(event);
    assert.ok(!JSON.stringify(target.record).includes(marker));
  }
  await emit(run, 'security', [read], 0.125, 1);
  await emit(run, 'security', [read], 0.125, 1);
  await emit(run, 'security', [{ ...read, endMs: 112 }, read], 0.25, 2);
  await emit(run, 'security', [
    { ...read, args: 'src/long…', endMs: 117 }, { ...read, args: 'src/long...', endMs: 116 },
    { ...read, args: 'x'.repeat(80), endMs: 115 }, { ...read, isError: true, endMs: 114 }, { ...read, tool: 'grep', endMs: 113 },
  ], 0.25, 7);
  await emit(run, 'security', [{ ...read, argsKey: undefined, endMs: 120 }, { ...read, isError: undefined, endMs: 119 }, { ...read, argsKey: 'query', endMs: 118 }], 0.25, 10);
  await emit(run, 'correctness', [read], 0.5, 1);
  await emit(run, 'correctness', [read], 0.5, 1);
  await run.complete({ result: { verdict: { pass: true }, response: { round: 1 }, stages: [] } });
  const disk = await readFile(file, 'utf8');
  assert.ok(!disk.includes(secret));
  assert.ok(!disk.includes(marker));
  const report = reviewAnalytics([await readRunRecord(file)]).byFollowUp.initial;
  assert.equal(report.reportedCostUsd, 0.75);
  assert.equal(report.observedToolStarts, 11);
  assert.equal(report.observedReadPreviews, 3);
  assert.equal(report.repeatedReadPreviews, 2);
  assert.equal(report.readCoverage, 'partial');
  const other = createRunRecorder({ repo, env });
  await other.start();
  await emit(other, 'security', [read], undefined, 1);
  await other.complete({ result: { verdict: { pass: true }, stages: [] } });
  assert.equal(reviewAnalytics([other.record]).totals.repeatedReadPreviews, 0);
  assert.equal(reviewAnalytics([other.record]).totals.reportedCostUsd, null);
});
