// Real CLI, synthetic run files. Neither the review host nor the user's store participates.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildRunRecord } from '../src/native/review-telemetry.mjs';
import { writeRunRecord } from '../src/infra/review-run-store.mjs';

async function store(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'review-analytics-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function run(dir, ...args) {
  const script = fileURLToPath(new URL('../scripts/review-runs.mjs', import.meta.url));
  return spawnSync(process.execPath, [script, '--analytics', '--json', ...args], {
    env: { ...process.env, OMP_REVIEW_KIT_RUNS_DIR: dir }, encoding: 'utf8',
  });
}

test('Given a replay, a follow-up and a fresh review, When asked for analytics, Then cohorts separate original and charged time', async t => {
  const dir = await store(t);
  const repo = path.join(dir, 'private-repo');
  const stages = [
    { agent: 'review-context-scout', exitCode: 0, durationMs: 200 },
    { agent: 'review-risk-hunter', exitCode: 0, durationMs: 400 },
  ];
  const put = (runId, durationMs, result) => writeRunRecord(buildRunRecord({
    runId, durationMs, record: { repoRoot: repo },
    result: {
      profile: 'full', stages, verdict: { pass: true, verdict: 'PASS' },
      response: { taskId: 'private-task', previousRunId: null, round: 1, noProgress: 0, actions: [] },
      runSummary: { reviewer: { durationMs: 300 } },
      ...result,
    },
  }), { dir });
  await put('initial', 1000, {});
  await put('retry', 1400, {
    stages: [{ ...stages[0], reused: true }, { ...stages[1], durationMs: 600 }],
    verdict: { pass: false, verdict: 'BLOCK', verdictClass: 'PROCEDURAL' },
    response: { taskId: 'private-task', previousRunId: 'initial', round: 3, noProgress: 2, actions: ['FIX_CODE', 'RESUME', 'ESCALATE'] },
  });
  await put('replay', 20, { profile: 'spec-docs', journal: { hit: true, durationMs: 50_000 } });
  await writeRunRecord({ runId: 'foreign', repoRoot: dir, state: 'blocked' }, { dir });
  const cli = run(dir, '--repo', repo);
  assert.equal(cli.status, 0, cli.stderr);
  assert.doesNotMatch(cli.stdout, /private|taskHash|repoRoot|runId/);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.schema, 'review-analytics@1');
  assert.equal(report.totals.runs, 3);
  assert.equal(report.totals.medianMs, 1000);
  assert.equal(report.totals.blockRate, 1 / 3);
  assert.equal(report.totals.proceduralFailures, 1);
  assert.equal(report.totals.noProgress, 1, 'one stuck run, not the sum of its streak');
  assert.equal(report.totals.escalations, 1);
  assert.equal(report.byProfile.full.medianMs, 1200);
  assert.equal(report.byProfile['spec-docs'].medianMs, 20);
  assert.equal(report.byReuse.fresh.runs, 1);
  assert.equal(report.byReuse.partial.runs, 1);
  assert.equal(report.byReuse.replay.medianMs, 20);
  assert.equal(report.byReuse.replay.historicalMedianMs, 50_000);
  assert.equal(report.byFollowUp.followUp.blockRate, 1);
  assert.equal(report.byFollowUp.initial.blockRate, 0);
  assert.equal(report.byAgent['review-risk-hunter'].medianMs, 500);
  assert.equal(report.byAgent['review-context-scout'].spentMs, 200);
  assert.equal(report.byAgent['review-context-scout'].reused, 2);
  assert.equal(report.byAgent['review-context-scout'].historicalMs, 400);
  assert.equal(report.byAgent['reviewer-kit'].spentMs, 600);
});

test('Given linked rounds, When computing rounds to PASS, Then replays, procedural-only attempts and incomplete chains cannot inflate the metric', async t => {
  const dir = await store(t);
  async function put(runId, previousRunId, round, verdictClass, journalHit = false) {
    await writeRunRecord(buildRunRecord({ runId, durationMs: 200, record: { repoRoot: dir }, result: {
      profile: 'full', journal: { hit: journalHit }, stages: [],
      verdict: { pass: verdictClass === 'PASS', verdict: verdictClass === 'PASS' ? 'PASS' : 'BLOCK', verdictClass },
      response: { taskId: 'private-task', previousRunId, round, blockers: verdictClass === 'FINDINGS' ? [{}] : [] },
    } }), { dir });
  }
  await put('blocked', null, 1, 'FINDINGS');
  await put('resumed', 'blocked', 2, 'PROCEDURAL');
  await put('passed', 'resumed', 3, 'PASS');
  await put('replay', 'resumed', 3, 'PASS', true);
  await put('missing', 'pruned', 3, 'PASS');
  await put('cyclic', 'cyclic', 2, 'PASS');
  const cli = run(dir);
  assert.doesNotMatch(cli.stdout, /private-task|previousRunHash|pruned/);
  assert.deepEqual(JSON.parse(cli.stdout).toPass, { samples: 1, incomplete: 2, medianSubstantiveRounds: 2, medianReviewMs: 600 });
});

test('Given an executor failure between BLOCK and PASS, When all three are linked, Then its time but not a substantive round is counted', async t => {
  const dir = await store(t);
  for (const [runId, previousRunId, round, state] of [['first', null, 1, 'blocked'], ['error', 'first', 2, 'failed'], ['last', 'error', 3, 'passed']]) {
    const record = buildRunRecord({ runId, durationMs: 120, record: { repoRoot: dir }, result: {
      verdict: state === 'failed' ? null : { pass: state === 'passed' },
      response: { taskId: 'private-task', previousRunId, round, blockers: state === 'blocked' ? [{}] : [] },
    } });
    await writeRunRecord(record, { dir });
  }
  const cli = run(dir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).toPass, { samples: 1, incomplete: 0, medianSubstantiveRounds: 2, medianReviewMs: 360 });
});

test('Given mixed and procedural-only blocks, When counted, Then neither the failure nor a timed-out synthesis is counted twice', async t => {
  const dir = await store(t);
  await writeRunRecord({
    runId: 'mixed', state: 'blocked', verdictClass: 'FINDINGS', actions: ['FIX_CODE', 'RESUME'], durationMs: 980,
  }, { dir });
  await writeRunRecord({
    runId: 'timeout', state: 'blocked', verdictClass: 'PROCEDURAL', actions: ['RESUME'], durationMs: 1250,
    stages: [{ agent: 'reviewer-kit', timedOut: true, durationMs: 1000 }], reviewer: { durationMs: 1000 },
  }, { dir });
  const report = JSON.parse(run(dir).stdout);
  assert.equal(report.totals.proceduralFailures, 2);
  assert.equal(report.byAgent['reviewer-kit'].samples, 1);
  assert.equal(report.byAgent['reviewer-kit'].spentMs, 1000);
});

test('Given legacy and unfinished records, When aggregating, Then all retained rows are considered without guessing a verdict or leaking text', async t => {
  const dir = await store(t);
  const empty = run(dir);
  assert.equal(empty.status, 1);
  assert.equal(JSON.parse(empty.stdout).totals.blockRate, null);
  for (let i = 0; i < 12; i++) {
    const runId = `run-${i}`;
    await writeFile(path.join(dir, `${runId}.json`), JSON.stringify({
      schema: 'review-run-record@2', runId, state: i === 0 ? 'running' : i === 1 ? 'blocked' : 'failed',
      profile: 'private-profile', reasons: ['private finding'], journalHit: i === 1,
      stages: [{ agent: 'private-agent', durationMs: i === 1 ? 300 : null }],
    }));
  }
  const cli = run(dir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.doesNotMatch(cli.stdout, /private/);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.unfinished, 1);
  assert.equal(report.totals.runs, 11);
  assert.equal(report.totals.proceduralFailures, 10);
  assert.equal(report.totals.blockRate, 1);
  assert.equal(report.totals.medianMs, null);
  assert.equal(report.byFollowUp.unknown.runs, 11);
  assert.equal(report.byAgent.unknown.medianMs, null);
  assert.equal(report.byAgent.unknown.historicalMs, 300);
  const conflict = run(dir, '--all');
  assert.equal(conflict.status, 2, 'a conflicting mode must not expose raw records');
  assert.equal(conflict.stdout, '');
});
