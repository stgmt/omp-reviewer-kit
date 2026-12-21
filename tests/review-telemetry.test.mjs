// Given/When/Then over the bridge from OMP's native task result to one run record. Every case uses
// a temporary runs folder; no case needs a model, a network or the owner's configuration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  buildRunRecord,
  createRunId,
  createRunRecorder,
  formatStageEvent,
  recordStages,
} from '../src/native/review-telemetry.mjs';
import { readRunRecord, readRunRecords } from '../src/infra/review-run-store.mjs';
import { requestCommitContext, submitCommitContext } from '../src/application/commit-context.mjs';
import { main as host } from '../src/native/native-host.mjs';
import { prepareResponse, previousResponse, loadResponse } from '../src/infra/review-session.mjs';
import { main as runs } from '../scripts/review-runs.mjs';

async function withDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'review-telemetry-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

async function hostFixture(dir) {
  const repo = path.join(dir, 'repo');
  await mkdir(repo);
  const env = { OMP_REVIEW_KIT_RUNS_DIR: path.join(dir, 'runs'), OMP_REVIEW_KIT_REPORTS_DIR: path.join(dir, 'reports'),
    OMP_REVIEW_KIT_CONTEXT_DIR: path.join(dir, 'context') };
  const scope = { repo, headOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), baseTreeOid: 'c'.repeat(40), paths: ['src/a.mjs'], excludedPaths: [] };
  const { id } = await requestCommitContext({ scope, env });
  const prepare = async (link = {}) => {
    const context = { delivery: 'complete', intent: { status: 'unknown', reason: 'unspecified' }, ...link };
    const state = await submitCommitContext({ repo, env, id, context });
    return [repo, id, state.requestDigest, state.contextDigest];
  };
  const execute = async (args, runReview) => {
    let log = '';
    const code = await host(args, { env, runReview, stdout: { write() {} }, stderr: { write: msg => { log += msg; } } });
    return { code, log };
  };
  return { repo, env, prepare, execute };
}

function result(overrides = {}) {
  return {
    staged: true,
    diffHash: 'ab'.repeat(32),
    profile: 'full',
    lanes: ['correctness'],
    changedPaths: ['src/a.mjs'],
    provenance: { role: 'task', model: 'resolved-model' },
    fallback: { applied: false, requested: null },
    stages: [
      {
        agent: 'review-context-scout',
        exitCode: 0,
        aborted: false,
        structuredStatus: 'valid',
        role: 'task',
        model: 'resolved-model',
        durationMs: 62_000,
        tokens: 18_000,
        requests: 12,
        counts: { behaviors: 5 },
      },
    ],
    verdict: { pass: true, verdict: 'PASS', reasons: [] },
    runSummary: {
      durationMs: 252_340,
      reviewer: { durationMs: 251_000, tokens: 410_000, requests: 38, sessionFile: 'C:/s/Review.jsonl' },
      timings: { snapshotMs: 1_200, nativeTaskMs: 251_000, verdictMs: 40 },
    },
    ...overrides,
  };
}

test('Given concurrent hosts on one snapshot, When the waiter exits, Then status retains the owner’s BLOCK and no failed retry', async () => {
  await withDir(async dir => {
    const { repo, env, prepare, execute } = await hostFixture(dir);
    const args = await prepare();
    let waiter;
    const owner = await execute(args, async () => {
      waiter = await execute(args, async () => { throw new Error('must not start another review'); });
      return result({ verdict: { pass: false, verdict: 'BLOCK', verdictClass: 'FINDINGS', reasons: ['reviewer verdict BLOCK'] },
        response: { verdict: 'BLOCK', blockers: [{ id: 'F-1', rule: 'finding' }], unresolved: [], actions: ['FIX_CODE'] } });
    });
    assert.equal(owner.code, 1, owner.log);
    assert.equal(waiter.code, 1, waiter.log);
    const ownerId = owner.log.match(/review: run (\S+) started/)[1];
    assert.ok(waiter.log.includes('WAIT - review already running; follow ' + ownerId), waiter.log);
    let status;
    assert.equal(await runs(['--status', '--json', '--repo', repo], { env, out: line => { status = JSON.parse(line); } }), 0);
    assert.deepEqual(status.map(row => [row.runId, row.verdict, row.nextAction]), [[ownerId, 'BLOCK', 'FIX_CODE']]);
    assert.equal((await readRunRecords({ env })).length, 1);
  });
});

test('Given a linked BLOCK, When the host throws, Then the next round still receives the open finding and stalled counter', async () => {
  await withDir(async dir => {
    const { repo, env, prepare, execute } = await hostFixture(dir);
    const blocker = { id: 'F-1', rule: 'finding', observed: 'private finding' };
    const response = { taskId: 'billing', verdict: 'BLOCK', blockers: [blocker], unresolved: [], round: 2, noProgress: 1 };
    (await prepareResponse({ repo, env, runId: 'before', response, reportPath: null })).publish();
    const link = { task_id: 'billing', previous_run_id: 'before' };
    const failed = await execute(await prepare(link), async () => { throw new Error('provider unavailable'); });
    assert.equal(failed.code, 1);
    const runId = failed.log.match(/review: result (\S+)/)[1];
    const interrupted = await loadResponse({ repo, env, runId });
    assert.equal(interrupted.previousRunId, 'before');
    assert.equal(interrupted.round, 3);
    assert.equal(interrupted.noProgress, 1);
    assert.deepEqual(interrupted.blockers, []);
    assert.deepEqual(interrupted.actions, ['RESUME']);
    const next = await previousResponse({ scope: { repo }, env, context: { ...link, previous_run_id: runId } });
    assert.deepEqual(next.blockers, [blocker]);
    const [record] = await readRunRecords({ env });
    assert.equal(record.state, 'failed');
    assert.equal(record.round, 3);
    assert.equal(record.followUp, true);
    assert.doesNotMatch(JSON.stringify(record), /private finding|billing/);
  });
});

test('Given a paid coverage preview, When the Scout is reused, Then analytics charges it once and neither preview produces a verdict', async () => {
  await withDir(async dir => {
    const { repo, env, prepare, execute } = await hostFixture(dir);
    const args = [...await prepare(), '--preview-coverage'];
    const preview = (ok, reused) => execute(args, async () => ({
      staged: true, preview: true, ok, scout: { reviewed_paths: ['private-file'] },
      stages: [
        { agent: 'review-evidence-reconciler', durationMs: 200, exitCode: 0, reused },
        { agent: 'review-context-scout', durationMs: ok ? 11345 : 500, exitCode: ok ? 0 : 1, reused },
      ],
    }));
    assert.equal((await preview(true, false)).code, 0);
    assert.equal((await preview(true, true)).code, 0);
    assert.equal((await preview(false, false)).code, 1);
    const records = await readRunRecords({ env });
    assert.deepEqual(records.map(row => row.state).sort(), ['failed', 'previewed', 'previewed']);
    assert.ok(records.every(row => row.verdict === null && row.reportPath === null));
    assert.doesNotMatch(JSON.stringify(records), /private-file/);
    let report;
    assert.equal(await runs(['--analytics', '--repo', repo, '--json'], { env, out: line => { report = JSON.parse(line); } }), 0);
    assert.equal(report.totals.blockRate, null);
    assert.equal(report.totals.proceduralFailures, 1);
    assert.equal(report.byAgent['review-context-scout'].spentMs, 11845);
    assert.equal(report.byAgent['review-context-scout'].historicalMs, 11345);
    assert.equal(report.byAgent['review-evidence-reconciler'].spentMs, 400);
    assert.equal(report.byAgent['review-evidence-reconciler'].reused, 1);
  });
});

test('Given a start time, When a run id is created, Then it sorts by time and carries a random tail', () => {
  const at = Date.parse('2026-11-01T09:12:33.120Z');
  const first = createRunId(at, { random: () => 'aaaaaa' });
  const second = createRunId(at + 1, { random: () => 'bbbbbb' });
  assert.equal(first, '2026-11-01T09-12-33-120Z-aaaaaa');
  assert.ok(first < second, 'ids of later runs sort after earlier ones');
});

test('Given a live stage event, When it is formatted, Then the log names the stage, its lane and its numbers', () => {
  assert.equal(
    formatStageEvent({ agent: 'review-risk-hunter', lane: 'correctness', status: 'completed', durationMs: 130_000, tokens: 61_000, requests: 19 }),
    'review: stage review-risk-hunter lane=correctness completed (2m10s, 61k tok, 19 req)',
  );
  assert.equal(formatStageEvent({ agent: 'review-finding-verifier', status: 'running' }), 'review: stage review-finding-verifier running');
});

test('Given a native stage with a structured payload, When the record stage is built, Then it keeps counts and drops the payload', () => {
  const [stage] = recordStages([{ agent: 'review-risk-hunter', exitCode: 0, structuredStatus: 'valid', data: { candidates: [{}], coverage_gaps: [{}, {}], note: 'private text' } }]);
  assert.equal(stage.status, 'completed');
  assert.deepEqual(stage.counts, { candidates: 1, coverage_gaps: 2 });
  assert.equal(JSON.stringify(stage).includes('private text'), false);
});

test('Given a failed stage with provider diagnostics, When the record stage is built, Then the diagnostics survive into the record', () => {
  const [stage] = recordStages([{
    agent: 'review-finding-verifier', exitCode: 1, structuredStatus: null,
    providerError: '429 OpenCode Go usage limit reached',
    attemptedModels: ['opencode-2/deepseek-v4.1-flash', 'opencode-go/deepseek-v4.1-flash'],
    fallbackChainLength: 6,
  }]);
  assert.equal(stage.providerError, '429 OpenCode Go usage limit reached');
  assert.deepEqual(stage.attemptedModels, ['opencode-2/deepseek-v4.1-flash', 'opencode-go/deepseek-v4.1-flash']);
  assert.equal(stage.fallbackChainLength, 6);
});

test('Given a blocked result with causes and a raw fallback error, When the record is built, Then only kinds and the error class cross, never the texts', () => {
  const record = buildRunRecord({
    runId: 'run-eco',
    record: { startedAt: '2026-12-16T09:00:00.000Z' },
    result: result({
      verdict: {
        pass: false, verdict: 'BLOCK', verdictClass: 'EVIDENCE_GAP', blockKind: 'evidence',
        reasons: ['evidence not proven: E-secret-1'],
        causes: [
          { kind: 'evidence', reason: 'evidence not proven: E-secret-1 with private path src/secret.mjs' },
          { kind: 'finding', reason: 'private finding text' },
          { kind: 'evidence', reason: 'second evidence reason' },
        ],
      },
      fallback: { applied: true, requested: 'opencode-2/deepseek-v4.1-flash:low', chainLength: 6, error: '429 OpenCode Go usage limit reached (monthly) https://example.invalid/workspace/private-id' },
      fixRoundEligibility: { eligible: false, reason: 'too-many-paths', deltaPaths: 12, deltaBytes: 400_000 },
      // The production result always carries its response; with one, reason sentences stay in
      // the response store by design and only codes cross into the record.
      response: { actions: ['ADD_EVIDENCE'], blockers: [{ rule: 'evidence' }], unresolved: [], objections: [] },
    }),
    finishedAt: '2026-12-16T09:05:00.000Z',
    durationMs: 300_000,
  });
  assert.equal(record.blockKind, 'evidence');
  assert.deepEqual(record.causeKinds, ['evidence', 'finding']);
  assert.deepEqual(record.fixEligibility, { eligible: false, reason: 'too-many-paths', deltaPaths: 12, deltaBytes: 400_000 });
  assert.equal(record.reviewer.fallbackApplied, true);
  assert.equal(record.reviewer.fallbackChainLength, 6);
  assert.equal(record.reviewer.fallbackErrorClass, 'usage-limit');
  const bytes = JSON.stringify(record);
  assert.equal(bytes.includes('private-id'), false, 'the raw provider error never enters the record');
  assert.equal(bytes.includes('E-secret-1'), false, 'reason text never enters the record');
  assert.equal(bytes.includes('src/secret.mjs'), false);
});

test('Given a finished review, When the record is built, Then state, verdict and every timing are carried over', () => {
  const record = buildRunRecord({
    runId: 'run-1',
    record: { startedAt: '2026-11-01T09:12:33.120Z', repoRoot: 'E:/repos/x' },
    result: result(),
    reportPath: 'C:/reports/x.md',
    reportMs: 15,
    finishedAt: '2026-11-01T09:16:45.460Z',
    durationMs: 252_340,
  });
  assert.equal(record.state, 'passed');
  assert.equal(record.verdict, 'PASS');
  assert.equal(record.durationMs, 252_340);
  assert.equal(record.reviewer.tokens, 410_000);
  assert.equal(record.timings.reportMs, 15);
  assert.equal(record.changedPaths, 1);
  assert.equal(record.reportPath, 'C:/reports/x.md');
});

test('Given stage reuse and a verdict replay, When recorded, Then only this attempt is charged and the original durations survive', async () => {
  await withDir(async dir => {
    for (const hit of [false, true]) {
      let now = Date.now();
      const recorder = createRunRecorder({ repo: dir, env: { OMP_REVIEW_KIT_RUNS_DIR: dir }, now: () => now });
      const file = await recorder.start();
      now += hit ? 37 : 2500;
      await recorder.complete({ result: result({
        journal: { hit, durationMs: 111_000 },
        stages: [
          { agent: 'review-context-scout', exitCode: 0, durationMs: 60_000, reused: true },
          { agent: 'review-risk-hunter', exitCode: 0, durationMs: 800 },
        ],
        runSummary: { reviewer: { durationMs: 1200 } },
      }) });
      const record = await readRunRecord(file);
      assert.equal(record.durationMs, hit ? 37 : 2500);
      assert.equal(record.historicalDurationMs, hit ? 111_000 : null);
      assert.deepEqual(record.stages.map(stage => [stage.reused, stage.spentMs, stage.historicalDurationMs]), [
        [true, 0, 60_000], [hit, hit ? 0 : 800, hit ? 800 : null],
      ]);
      assert.equal(record.reviewer.spentMs, hit ? 0 : 1200);
      assert.equal(record.reviewer.historicalDurationMs, hit ? 1200 : null);
      assert.equal(record.stages[0].durationMs, 60_000, 'the original v2 observation remains readable');
    }
  });
});

test('Given a mixed BLOCK, When written, Then response metadata survives without task, author, argument or finding text', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({ repo: dir, env: { OMP_REVIEW_KIT_RUNS_DIR: dir } });
    const file = await recorder.start();
    await recorder.complete({ result: result({
      verdict: { pass: false, verdict: 'BLOCK', verdictClass: 'PROCEDURAL', reasons: ['private finding'], notes: ['private prompt'] },
      response: {
        taskId: 'abc', previousRunId: 'private id', round: 3, noProgress: 2,
        blockers: [{ rule: 'procedural', id: 'private blocker', text: 'private code' }],
        actions: ['FIX_CODE', 'RESUME', 'private action', 'ESCALATE'], unresolved: ['private data'],
        objections: [{ author: 'private name', argument: 'private statement' }],
      },
    }) });
    const bytes = await readFile(file, 'utf8');
    assert.doesNotMatch(bytes, /"private |"abc"|"taskId"/);
    const record = await readRunRecord(file);
    assert.equal(record.taskHash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(record.verdictClass, 'PROCEDURAL');
    assert.deepEqual(record.actions, ['FIX_CODE', 'RESUME', 'ESCALATE']);
    assert.equal(record.round, 3);
    assert.equal(record.followUp, true);
    assert.equal(record.noProgress, 2);
    assert.equal(record.blockerCount, 1);
    assert.equal(record.unresolvedCount, 1);
    assert.equal(record.objectionCount, 1);
  });
});

test('Given a review that never reached a verdict, When the record is built, Then it is skipped or failed, never passed', () => {
  const skipped = buildRunRecord({
    runId: 'run-2',
    record: {},
    result: { staged: false, runSummary: { timings: { snapshotMs: 9 } } },
    finishedAt: '2026-11-01T09:16:45.460Z',
    durationMs: 10,
  });
  assert.equal(skipped.state, 'skipped');
  assert.equal(skipped.verdict, null);
  const failed = buildRunRecord({ runId: 'run-3', record: {}, result: {}, finishedAt: '2026-11-01T09:16:45.460Z', durationMs: 10 });
  assert.equal(failed.state, 'failed');
});

test('Given a recorder, When a run starts and settles, Then the file goes from running to the final verdict and stays outside the repository', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({ repo: path.join(dir, 'repo'), env: { OMP_REVIEW_KIT_RUNS_DIR: dir }, kitVersion: '0.24.0', pid: 4242 });
    const started = await recorder.start();
    const running = await readRunRecord(started);
    assert.equal(running.state, 'running');
    assert.equal(running.runnerPid, 4242);
    assert.equal(running.kitVersion, '0.24.0');
    assert.equal(path.dirname(started), dir);

    await recorder.event({ agent: 'review-context-scout', status: 'completed', durationMs: 62_000, tokens: 18_000, requests: 12 });
    const live = await readRunRecord(started);
    assert.equal(live.stages.length, 1);
    assert.equal(live.stages[0].status, 'completed');

    await recorder.complete({ result: result(), reportPath: 'C:/reports/x.md', reportMs: 15 });
    const finished = await readRunRecord(started);
    assert.equal(finished.state, 'passed');
    assert.equal(finished.reviewer.tokens, 410_000);
    assert.equal(finished.stages.length, 1);
    assert.equal(finished.stages[0].durationMs, 62_000);
    assert.equal(recorder.writeFailure, null);
  });
});

test('Given a new stage just after another write, When progress starts, Then the watcher can time it immediately through heartbeats and a repeat', async () => {
  await withDir(async dir => {
    let now = Date.parse('2026-12-01T10:00:00Z');
    const recorder = createRunRecorder({ repo: dir, env: { OMP_REVIEW_KIT_RUNS_DIR: dir }, now: () => now });
    const file = await recorder.start();
    const event = { agent: 'review-finding-verifier', status: 'running' };
    now += 100;
    await recorder.event(event);
    assert.equal((await readRunRecord(file)).stages[0]?.startedAt, '2026-12-01T10:00:00.100Z');
    now += 40_000;
    await recorder.event({ ...event, tokens: 41 });
    assert.equal((await readRunRecord(file)).stages[0].startedAt, '2026-12-01T10:00:00.100Z');
    await recorder.event({ ...event, status: 'completed' });
    now += 100;
    await recorder.event(event);
    assert.equal((await readRunRecord(file)).stages[0].startedAt, '2026-12-01T10:00:40.200Z');
  });
});

test('Given a run that throws, When the recorder records the failure, Then the record says failed and names the reason', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({ repo: path.join(dir, 'repo'), env: { OMP_REVIEW_KIT_RUNS_DIR: dir } });
    const file = await recorder.start();
    await recorder.fail(new Error('reviewer task exit 1'));
    const record = await readRunRecord(file);
    assert.equal(record.state, 'failed');
    assert.equal(record.verdict, 'FAILED');
    assert.deepEqual(record.reasons, ['reviewer task exit 1']);
  });
});

test('Given a store that refuses every write, When the recorder runs, Then it reports the failure once and never throws', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({
      repo: path.join(dir, 'repo'),
      env: { OMP_REVIEW_KIT_RUNS_DIR: dir },
      write: async () => {
        throw new Error('disk is a brick');
      },
    });
    await assert.doesNotReject(() => recorder.start());
    await assert.doesNotReject(() => recorder.complete({ result: result() }));
    await assert.doesNotReject(() => recorder.fail(new Error('later')));
    assert.match(recorder.writeFailure, /disk is a brick/);
    assert.deepEqual(await readdir(dir), [], 'a failed write leaves no partial file');
  });
});

test('Given a live event with no agent, When the recorder sees it, Then nothing is recorded and nothing throws', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({ repo: path.join(dir, 'repo'), env: { OMP_REVIEW_KIT_RUNS_DIR: dir } });
    const file = await recorder.start();
    await recorder.event({});
    await recorder.event(null);
    const record = await readFile(file, 'utf8');
    assert.equal(JSON.parse(record).stages.length, 0);
  });
});

test('Given finished events and the terminal write fired without awaiting, When the record is persisted, Then writes never overlap and the settled state is the last one written', async () => {
  await withDir(async dir => {
    let active = 0;
    let maxActive = 0;
    const states = [];
    const write = async (record, { dir: target }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      states.push(record.state);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      return path.join(target, `${record.runId}.json`);
    };
    const recorder = createRunRecorder({
      repo: 'repo',
      env: { OMP_REVIEW_KIT_RUNS_DIR: dir },
      now: () => 1_000,
      write,
      prune: async () => {},
    });
    await recorder.start();
    const first = recorder.event({ agent: 'review-context-scout', status: 'completed', durationMs: 1_000 });
    const second = recorder.event({ agent: 'review-risk-hunter', status: 'completed', durationMs: 2_000 });
    const done = recorder.complete({ result: { staged: true, verdict: { pass: true, reasons: [] }, stages: [] } });
    await Promise.all([first, second, done]);
    assert.equal(maxActive, 1);
    assert.equal(recorder.writeFailure, null);
    // The terminal write is the last one, so no queued progress write can leave the record running.
    assert.equal(states.at(-1), 'passed');
    assert.ok(states.length >= 2);
  });
});

test('Given a stage the host stopped at its deadline, When the record stage is built, Then it is reported as timed-out with its deadline, not as an ordinary abort', () => {
  const [stage] = recordStages([{ agent: 'review-context-scout', exitCode: null, aborted: true, timedOut: true, timeoutMs: 1_200_000, structuredStatus: null, data: null }]);
  assert.equal(stage.status, 'timed-out');
  assert.equal(stage.timedOut, true);
  assert.equal(stage.timeoutMs, 1_200_000);
});

test('Given a run record whose stage was stopped at its deadline, When it is normalized, Then the deadline survives the write and read', () => {
  const record = buildRunRecord({
    runId: 'run-deadline',
    record: { startedAt: '2026-11-15T09:00:00.000Z', repoRoot: 'E:/repos/x' },
    result: {
      staged: true,
      profile: 'full',
      lanes: ['correctness'],
      changedPaths: ['a.mjs'],
      stages: [{ agent: 'review-context-scout', exitCode: null, aborted: true, timedOut: true, timeoutMs: 1_200_000 }],
      verdict: { pass: false, verdict: 'BLOCK', reasons: ['review-context-scout stage did not finish within 20m00s and was stopped'] },
    },
    finishedAt: '2026-11-15T09:20:00.000Z',
    durationMs: 1_200_000,
  });
  assert.equal(record.stages[0].timedOut, true);
  assert.equal(record.stages[0].timeoutMs, 1_200_000);
  assert.equal(record.stages[0].status, 'timed-out');
});

test('Given a recorder, When it starts, Then stale runs are reconciled before the running record is written', async () => {
  await withDir(async dir => {
    const calls = [];
    const recorder = createRunRecorder({
      repo: path.join(dir, 'repo'),
      env: { OMP_REVIEW_KIT_RUNS_DIR: dir },
      reconcile: async options => { calls.push(options); },
    });
    const file = await recorder.start();
    assert.deepEqual(calls, [{ dir }]);
    assert.equal((await readRunRecord(file)).state, 'running');
  });
});

test('Given reconciliation throws, When the recorder starts, Then it still writes its running record', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({
      repo: path.join(dir, 'repo'),
      env: { OMP_REVIEW_KIT_RUNS_DIR: dir },
      reconcile: async () => { throw new Error('locked'); },
    });
    const file = await recorder.start();
    assert.equal((await readRunRecord(file)).state, 'running');
    assert.equal(recorder.writeFailure, null);
  });
});

test('Given a running review, When it is interrupted, Then the record says interrupted with the reason and a settled time', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({ repo: path.join(dir, 'repo'), env: { OMP_REVIEW_KIT_RUNS_DIR: dir } });
    const file = await recorder.start();
    await recorder.interrupt('the review was interrupted by SIGTERM');
    const record = await readRunRecord(file);
    assert.equal(record.state, 'interrupted');
    assert.equal(record.verdict, 'INTERRUPTED');
    assert.deepEqual(record.reasons, ['the review was interrupted by SIGTERM']);
    assert.ok(record.finishedAt);
    assert.equal(typeof record.durationMs, 'number');
  });
});

test('Given a settled review, When a late interrupt arrives, Then the finished verdict is kept', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({ repo: path.join(dir, 'repo'), env: { OMP_REVIEW_KIT_RUNS_DIR: dir } });
    const file = await recorder.start();
    await recorder.complete({ result: result() });
    await recorder.interrupt('late signal');
    assert.equal((await readRunRecord(file)).state, 'passed');
  });
});

test('Given a review interrupted by a signal, When the review later completes or crashes, Then the terminal interrupted record is kept', async () => {
  await withDir(async dir => {
    const recorder = createRunRecorder({ repo: path.join(dir, 'repo'), env: { OMP_REVIEW_KIT_RUNS_DIR: dir } });
    const file = await recorder.start();
    await recorder.interrupt('the review was interrupted by SIGTERM');
    await recorder.complete({ result: result() });
    await recorder.fail(new Error('late crash'));
    const record = await readRunRecord(file);
    assert.equal(record.state, 'interrupted');
    assert.equal(record.verdict, 'INTERRUPTED');
  });
});
