import test from 'node:test';
import { createHash } from 'node:crypto';
import { deliveryStore } from '../src/infra/author-delivery-store.mjs';
import { loadResponse, prepareResponse } from '../src/infra/review-session.mjs';
import { BASE_EVIDENCE_WAIVER, completed } from './support/stage-fixtures.mjs';
import { PRE_MERGE_HOOK } from '../src/domain/hook-shim.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync, readFileSync, readdirSync, mkdirSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../scripts/run-review.mjs', import.meta.url));
const context = { delivery: 'complete', intent: { status: 'known', checks: [{ kind: 'requirement', text: 'Keep only the staged line', source: 'partial index scenario' }] } };

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'author-round-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const cwd = path.join(root, 'project');
  const env = { ...process.env, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (/^OMP_REVIEW_KIT_|^GIT_(DIR|INDEX_FILE|WORK_TREE|COMMON_DIR|CONFIG_GLOBAL|CONFIG_COUNT)$/u.test(key)) delete env[key];
  env.OMP_REVIEW_KIT_RUNS_DIR = path.join(root, 'runs');
  env.OMP_REVIEW_KIT_OBJECTIONS_DIR = path.join(root, 'objections');
  execFileSync('git', ['init', '-q', cwd], { env });
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Author');
  git('config', 'user.email', 'author@example.org');
  git('config', 'core.hooksPath', '.githooks');
  writeFileSync(path.join(cwd, 'app.js'), 'export const value = 1;\n');
  git('add', 'app.js');
  writeFileSync(path.join(cwd, 'app.js'), 'export const value = 2;\n');
  const run = (...args) => spawnSync(process.execPath, [launcher, ...args], { cwd, env, encoding: 'utf8', input: JSON.stringify(context) });
  return { cwd, git, run, env };
}

test('Given a clean fix round, when the same tree continues, then status calls for the full review and continue runs it instead of replaying', async t => {
  const { run, cwd, env, git } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  const { deliveryStore: storeOf } = await import('../src/infra/author-delivery-store.mjs');
  const store = storeOf(cwd, env);
  const record = await store.read(block.deliveryId);
  const fixRun = '2026-12-14T00-00-00-000Z-fix001';
  (await prepareResponse({ repo: cwd, env, runId: fixRun, reportPath: null, response: {
    taskId: record.context.task_id, treeOid: record.treeOid, headOid: record.headOid, round: 2,
    verdict: 'BLOCK', verdictClass: 'PROCEDURAL', blockers: [], unresolved: [], actions: ['RESUME'], history: [],
    pendingRechecks: [], assertions: { schema: 'review-assertions@1', entries: [], pending: [] }, late: [],
    fixRoundScope: { mode: 'fix', paths: ['app.js'], bytes: 120, requiresFullReview: true },
  } })).publish();
  await store.save({ ...record, state: 'NEEDS_FIX', runId: fixRun });
  const status = JSON.parse(run('status', block.deliveryId).stdout);
  assert.equal(status.action, 'FULL_REVIEW');
  assert.equal(status.next, `continue ${block.deliveryId}`);
  assert.deepEqual(status.fixRound, { mode: 'fix', paths: ['app.js'], bytes: 120, requiresFullReview: true });
  const then = JSON.parse(run('continue', block.deliveryId).stdout);
  assert.equal(then.state, 'COMMITTED', JSON.stringify(then));
  assert.notEqual(then.runId, fixRun, 'a clean fix round hands over to a new full round');
  assert.equal(git('rev-list', '--all', '--count'), '1');
});

test('Given an open blocked delivery, when a fresh commit collides then close abandons it and the same staged tree can start fresh', t => {
  const { run, git, cwd } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  // A changed staged tree is a new snapshot, so the fresh commit reaches the open-delivery
  // refusal instead of replaying the blocked answer for the unchanged one.
  writeFileSync(path.join(cwd, 'app.js'), 'export const value = 3;\n');
  git('add', 'app.js');
  const collision = run('commit', '--context', '-', '-m', 'one line');
  assert.equal(collision.status, 1);
  const refused = JSON.parse(collision.stdout);
  assert.equal(refused.reason, 'OPEN_DELIVERY');
  assert.equal(refused.next, `continue or close ${block.deliveryId}`);
  const closed = run('close', block.deliveryId);
  assert.equal(closed.status, 0, closed.stderr || closed.stdout);
  assert.equal(JSON.parse(closed.stdout).state, 'CLOSED');
  const status = JSON.parse(run('status', block.deliveryId).stdout);
  assert.equal(status.state, 'CLOSED');
  assert.equal(status.action, 'CLOSED');
  assert.match(status.next, /^commit --context/u);
  // Closing twice is idempotent, and a dispute on a closed delivery is a structured refusal.
  assert.equal(run('close', block.deliveryId).status, 0);
  const dispute = run('dispute', block.deliveryId, 'F-x', '--evidence', '-');
  assert.equal(dispute.status, 1);
  assert.equal(JSON.parse(dispute.stdout).reason, 'DELIVERY_CLOSED');
  // The identical staged tree now starts a fresh delivery instead of replaying the closed one.
  const fresh = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(fresh.state, 'NEEDS_FIX', JSON.stringify(fresh));
  assert.notEqual(fresh.deliveryId, block.deliveryId);
  assert.equal(git('rev-list', '--all', '--count'), '0');
  const missing = run('close', 'D-' + 'e'.repeat(32));
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).reason, 'NO_SUCH_DELIVERY');
});

test('Given committed, running and lease-held deliveries, when closing, then close refuses and the records stay untouched', async t => {
  const { run, cwd, env } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  const store = deliveryStore(cwd, env);
  const record = await store.read(block.deliveryId);
  await store.save({ ...record, state: 'COMMITTED', commit: 'a'.repeat(40) });
  const committed = run('close', block.deliveryId);
  assert.equal(committed.status, 1);
  assert.equal(JSON.parse(committed.stdout).reason, 'DELIVERY_COMMITTED');
  assert.equal((await store.read(block.deliveryId)).state, 'COMMITTED');
  const runningId = 'D-' + 'b'.repeat(32);
  await store.save({ ...record, id: runningId, state: 'RUNNING' });
  const running = run('close', runningId);
  assert.equal(running.status, 1);
  const busy = JSON.parse(running.stdout);
  assert.equal(busy.state, 'BUSY');
  assert.equal(busy.action, 'WAIT');
  assert.equal((await store.read(runningId)).state, 'RUNNING');
  const lease = await store.claim(runningId);
  assert.ok(lease.release, 'the test holds the delivery lease');
  try {
    const held = run('close', runningId);
    assert.equal(held.status, 1);
    assert.equal(JSON.parse(held.stdout).state, 'BUSY');
    assert.equal((await store.read(runningId)).state, 'RUNNING');
  } finally { await lease.release(); }
});

test('Given a closed delivery, when the identical staged tree commits again, then the closed snapshot owner is superseded by a fresh delivery', t => {
  const { run, git } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  assert.equal(run('close', block.deliveryId).status, 0);
  const fresh = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(fresh.state, 'NEEDS_FIX', JSON.stringify(fresh));
  assert.notEqual(fresh.deliveryId, block.deliveryId);
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given a closed delivery and a moved HEAD, when continued, then it answers CLOSED instead of HEAD_CHANGED', t => {
  const { run, git, cwd } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(run('close', block.deliveryId).status, 0);
  writeFileSync(path.join(cwd, 'other.js'), 'export const other = 1;\n');
  git('add', 'other.js');
  git('commit', '--no-verify', '-q', '-m', 'unrelated');
  const cont = run('continue', block.deliveryId);
  assert.equal(cont.status, 0, cont.stderr || cont.stdout);
  const parsed = JSON.parse(cont.stdout);
  assert.equal(parsed.state, 'CLOSED');
  assert.equal(parsed.action, 'CLOSED');
  assert.match(parsed.next, /^commit --context/u);
});

test('Given evidence blockers of each cause, when classified, then counts name why they stand', async () => {
  const { evidenceBlockerCause, evidenceCauses } = await import('../src/application/author-delivery.mjs');
  assert.equal(evidenceBlockerCause({ disposition: 'conflict' }), 'measured-differs');
  assert.equal(evidenceBlockerCause({ observed: 'no exact recheck of F-1: writes (1)', evidence: null }), 'no-recheck');
  assert.equal(evidenceBlockerCause({ observed: 'no matching measurement for F-1: writes (1)', evidence: null }), 'no-matching-row');
  assert.equal(evidenceBlockerCause({ observed: 'x', expected: 'y', evidence: 'row', measurement: { recordId: null } }), 'no-section-match');
  assert.equal(evidenceBlockerCause({ observed: 'x', expected: 'y', evidence: 'row', measurement: { recordId: 'E-1' } }), 'no-matching-row');
  assert.equal(evidenceBlockerCause({ observed: 'y', expected: 'y', evidence: 'row', measurement: { recordId: 'E-1' } }), 'no-matching-row');
  assert.deepEqual(evidenceCauses([
    { rule: 'evidence', disposition: 'conflict' },
    { rule: 'evidence', observed: 'no exact recheck of F-1: writes (1)', evidence: null },
    { rule: 'finding', disposition: 'conflict' },
  ]), { 'measured-differs': 1, 'no-recheck': 1 });
});

test('Given evidence blockers in a stored answer, when status and plan are built, then causes count the full list and stay absent without evidence blockers', async () => {
  const { shortResult, planResult } = await import('../src/application/author-delivery.mjs');
  const record = { id: 'D-' + 'a'.repeat(32), state: 'NEEDS_FIX', runId: 'run-1' };
  const base = { round: 2, verdict: 'BLOCK', actions: ['FIX_CODE'], history: [{ id: 'F-0', status: 'fixed' }], pendingRechecks: [], unresolved: [], late: [] };
  const evidence = (index, overrides) => ({ id: `F-${index}`, rule: 'evidence', status: 'new', paths: ['tests/a.test.mjs'], line: 1,
    expected: '0', observed: '0', evidence: 'row', disposition: 'not_proven',
    measurement: { recordId: 'E-a-1', scenario: 'cold', field: 'writes', unit: '1', valueType: 'number', testName: 'T', behavior: 'internal-test', missingFields: ['writes'] },
    ...overrides });
  const response = { ...base, blockers: [
    evidence(1, { status: 'still_present', disposition: 'conflict', observed: '3' }),
    evidence(2, { observed: 'no exact recheck of F-2: writes (1)', evidence: null, measurement: { recordId: null, scenario: 'cold', field: 'writes', unit: '1', valueType: 'number', testName: 'T', behavior: 'internal-test', missingFields: ['writes'] } }),
  ] };
  const status = shortResult(record, response);
  assert.equal(status.reviewState, 'EVIDENCE_GAP');
  const stages = [{ id: 'review-risk-hunter:correctness', status: 'fresh', issues: ['timeout'] }];
  const mixed = { ...response, verdictClass: 'PROCEDURAL', execution: { stages }, blockers: [
    ...response.blockers, { id: 'M', rule: 'maintainability', paths: ['src/parser.js'], status: 'new' }] };
  assert.equal(shortResult(record, mixed).action, 'ADD_EVIDENCE');
  const stuck = planResult({ ...record, previousDeadlines: [stages[0].id] }, mixed);
  assert.equal(stuck.reviewState, 'REVIEW_STALLED');
  assert.deepEqual(stuck.actions, ['ESCALATE']);
  assert.equal(stuck.totals.blockers, 3);
  const claims = ['prior', 'hunter'].map(id => ({ id, rule: 'finding', paths: ['evidence/records.md'], line: 6593, status: 'new' }));
  const sameLine = planResult(record, { ...base, blockers: claims });
  assert.deepEqual(sameLine.sharedSites, [{ path: 'evidence/records.md', line: 6593, ids: ['prior', 'hunter'] }]);
  assert.equal(sameLine.steps[0].items.length, 2);
  assert.equal(sameLine.reviewState, 'CODE_DEFECT');
  assert.equal(status.findings.some(row => row.id === 'F-1'), false, 'the delta still hides unchanged wording');
  assert.deepEqual(status.evidenceCauses, { 'measured-differs': 1, 'no-recheck': 1 }, 'causes count the full blocker list, not the delta');
  const plan = planResult(record, response);
  const step = plan.steps.find(row => row.rule === 'evidence');
  assert.deepEqual(step.causes, { 'measured-differs': 1, 'no-recheck': 1 });
  const findingOnly = { ...base, blockers: [{ id: 'F-9', rule: 'finding', status: 'new', paths: ['src/a.mjs'], line: 1, expected: 'x', observed: 'y' }] };
  assert.equal('evidenceCauses' in shortResult(record, findingOnly), false);
  assert.equal(planResult(record, findingOnly).steps.some(row => 'causes' in row), false);
});

test('Given an ADD_TEST round, status distinguishes coverage from defects and keeps unaccepted verifier answers pending', async () => {
  const { shortResult, planResult } = await import('../src/application/author-delivery.mjs');
  const record = { id: 'D-' + 'b'.repeat(32), state: 'NEEDS_FIX', runId: 'fix' };
  const coverage = id => ({ id, rule: 'coverage', status: 'new', paths: ['src/api.js'], line: 42 });
  const pendingRechecks = [coverage('F-delta'), coverage('F-result')];
  const response = { round: 2, verdict: 'BLOCK', verdictClass: 'FINDINGS', actions: ['ADD_TEST', 'DISPUTE'],
    blockers: [coverage('F-orphan')], pendingRechecks, history: pendingRechecks.map(({ id }) => ({ id, status: 'not_rechecked' })),
    verification: { answers: pendingRechecks.map(({ id }) => ({ id, kind: 'prior', status: 'fixed' })) } };
  for (const result of [shortResult(record, response), planResult(record, response)]) {
    assert.equal(result.reviewState, 'COVERAGE_GAP');
    assert.equal(result.coverageGaps, 1);
    assert.equal(result.action, 'ADD_TEST');
    assert.equal(result.notRechecked, 2);
    assert.equal(result.fixed, 0);
    assert.deepEqual(result.unacceptedRechecks, [{ id: 'F-delta', reported: 'fixed' }, { id: 'F-result', reported: 'fixed' }]);
    assert.deepEqual((result.checklist ?? result.steps).find(step => step.action === 'RECHECK').items.map(item => item.id), ['F-delta', 'F-result']);
  }
  const mixed = { ...response, blockers: [...response.blockers, { ...coverage('F-defect'), rule: 'finding' }] };
  assert.equal(shortResult(record, mixed).reviewState, 'CODE_DEFECT');
  assert.equal(shortResult(record, { ...response, verdictClass: 'PROCEDURAL' }).reviewState, 'REVIEW_INCOMPLETE');
  assert.equal(shortResult(record, { ...response, verification: undefined }).unacceptedRechecks, undefined);
});

test('Given a clean fix-round handoff, When status and plan are built, Then it is a full-review transition and never an incomplete check', async () => {
  const { shortResult, planResult } = await import('../src/application/author-delivery.mjs');
  const record = { id: 'D-' + 'c'.repeat(32), state: 'NEEDS_FIX', runId: 'fix-clean' };
  const handoff = {
    round: 2, verdict: 'BLOCK', verdictClass: 'PROCEDURAL', actions: ['FULL_REVIEW'],
    blockers: [], unresolved: [], pendingRechecks: [], history: [], late: [],
    fixRoundScope: { mode: 'fix', requiresFullReview: true, paths: ['src/a.js'], bytes: 12 },
  };
  for (const result of [shortResult(record, handoff), planResult(record, handoff)]) {
    assert.equal(result.action, 'FULL_REVIEW');
    assert.equal(result.reviewState, null, 'the completed handoff is not REVIEW_INCOMPLETE');
    assert.equal(result.next, `continue ${record.id}`);
  }
  const timedOut = { ...handoff, execution: { stages: [{ id: 'review-context-scout', status: 'fresh', issues: ['timeout'] }] } };
  assert.equal(shortResult(record, timedOut).reviewState, 'REVIEW_INCOMPLETE', 'a real timeout still marks the review incomplete');
});

test('Given cancel and deferred-message commit arguments, When parsed, Then valid shapes survive and malformed ones refuse', async () => {
  const { parseDelivery } = await import('../src/application/author-delivery.mjs');
  const id = 'D-' + 'a'.repeat(32);
  assert.deepEqual(parseDelivery(['cancel', id, 'attempt-1']), { command: 'cancel', id, attempt: 'attempt-1' });
  for (const bad of [['cancel', id], ['cancel', 'D-short', 'attempt-1'], ['cancel', id, ''], ['cancel', id, 'attempt-1', 'extra']]) {
    assert.throws(() => parseDelivery(bad), /Expected commit --context/u, bad.join(' '));
  }
  assert.deepEqual(parseDelivery(['commit', '--context', 'ctx.json'], { deferMessage: true }),
    { command: 'commit', id: undefined, file: 'ctx.json', message: undefined });
  assert.throws(() => parseDelivery(['commit', '--context', 'ctx.json']), /commit requires -m/u);
});

test('Given a live owner and a disappeared wrapper, When status runs, Then live fields are reported and a moved HEAD without the attempt reflog is not COMMITTED', async t => {
  const { run, git, cwd, env } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  const store = deliveryStore(cwd, env);
  const record = await store.read(block.deliveryId);
  const { createRunRecorder } = await import('../src/native/review-telemetry.mjs');
  const liveRun = createRunRecorder({ repo: cwd, env });
  await liveRun.start();
  await liveRun.event({ agent: 'review-context-scout', status: 'running' });
  await store.save({ ...record, state: 'RUNNING', runId: liveRun.runId, runnerPid: process.pid, startedAt: Date.now() - 1000, commit: undefined });
  const live = JSON.parse(run('status', block.deliveryId).stdout);
  assert.equal(typeof live.elapsedMs, 'number');
  assert.equal(typeof live.activity, 'string');
  assert.equal(typeof live.progressAgeMs, 'number');
  assert.ok(Array.isArray(live.activeStages) && live.activeStages.length === 1);
  assert.equal(live.estimatedRemainingMs, null);

  const runId = '2026-12-12T21-36-03-914Z-recover';
  await (await prepareResponse({ repo: cwd, env, runId, reportPath: null, response: {
    taskId: record.context?.task_id, treeOid: record.treeOid, headOid: record.headOid, round: 1,
    verdict: 'PASS', verdictClass: 'PASS', blockers: [], unresolved: [], actions: [],
  } })).publishWithRetry();
  await store.save({ ...record, state: 'RUNNING', runId, runnerPid: -1, commit: undefined });
  writeFileSync(path.join(cwd, 'other.js'), 'export const other = 1;\n');
  git('add', 'other.js');
  git('commit', '--no-verify', '-q', '-m', 'unrelated');
  const lost = JSON.parse(run('status', block.deliveryId).stdout);
  assert.equal(lost.state, 'INTERRUPTED');
  assert.equal(lost.action, 'ESCALATE');
  assert.equal(lost.reason, 'HEAD_CHANGED');
});

test('Given a repository with no delivery yet, when asking status or plan, then it is an empty state with a next command and exit 0', t => {
  const { run, git } = fixture(t);
  for (const args of [['status'], ['plan'], ['resume']]) {
    const result = run(...args);
    assert.equal(result.status, 0, `${args.join(' ')} ${result.stdout}${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.state, 'NONE', args.join(' '));
    assert.match(parsed.next, /^commit --context <file-or-> -m <message>$/u);
    assert.equal(parsed.reason, 'no delivery recorded for this repository yet');
  }
  const dispute = run('dispute', 'D-' + 'a'.repeat(32), 'F-x', '--evidence', '-');
  assert.equal(dispute.status, 1);
  assert.equal(JSON.parse(dispute.stdout).reason, 'NO_DELIVERY');
  assert.equal(git('rev-list', '--all', '--count'), '0');
  // An explicit ID that names no record is a structured refusal, never a raw ENOENT.
  const missing = run('status', 'D-' + 'c'.repeat(32));
  assert.equal(missing.status, 1);
  const parsedMissing = JSON.parse(missing.stdout);
  assert.equal(parsedMissing.state, 'REFUSED');
  assert.equal(parsedMissing.reason, 'NO_SUCH_DELIVERY');
  assert.equal(parsedMissing.deliveryId, 'D-' + 'c'.repeat(32));
  const missingContinue = run('continue', 'D-' + 'd'.repeat(32));
  assert.equal(missingContinue.status, 1);
  assert.equal(JSON.parse(missingContinue.stdout).reason, 'NO_SUCH_DELIVERY');
  assert.doesNotMatch(missingContinue.stdout, /ENOENT/u);
});

test('Given a missing effective hook, when committing through the author command, then no Git commit or index expansion is possible', t => {
  const { git, run } = fixture(t);
  const before = git('write-tree');
  const result = run('commit', '--context', '-', '-m', 'deliver one line');
  assert.equal(result.status, 1);
  assert.equal(git('write-tree'), before);
  assert.equal(git('rev-list', '--all', '--count'), '0');
  assert.equal(git('diff', '--name-only'), 'app.js');
  assert.match(result.stdout, /HOOK_REQUIRED/u, result.stderr);
  assert.equal(JSON.parse(result.stdout).state, 'REFUSED');
});

// Real Git and shipped hook/stub; a deterministic review producer at the plugin
// boundary exercises the transaction, not the native model or its verdict.
function installed(t, { passFirst = false, conflict = false, scoutSequence = null } = {}) {
  const fx = fixture(t);
  const { cwd, env } = fx;
  const root = path.dirname(path.dirname(launcher));
  for (const [source, target] of [['githooks/pre-commit', '.githooks/pre-commit'], ['review-kit/run-review.mjs', '.omp/review-kit/run-review.mjs']]) {
    const file = path.join(cwd, target);
    mkdirSync(path.dirname(file), { recursive: true });
    copyFileSync(path.join(root, 'templates', source), file);
    chmodSync(file, 0o755);
  }
  const preMerge = path.join(cwd, '.githooks', 'pre-merge-commit');
  writeFileSync(preMerge, PRE_MERGE_HOOK);
  chmodSync(preMerge, 0o755);
  env.OMP_REVIEW_KIT_PLUGIN_DIR = path.join(path.dirname(cwd), 'plugin');
  const scripts = path.join(env.OMP_REVIEW_KIT_PLUGIN_DIR, 'scripts');
  mkdirSync(scripts, { recursive: true });
  const source = file => new URL(`../src/${file}.mjs`, import.meta.url).href;
  writeFileSync(path.join(scripts, 'run-review.mjs'), `
    import { captureStagedScope } from '${source('native/snapshot')}';
    import { requestCommitContext } from '${source('application/commit-context')}';
    import { bindDeliveryRun } from '${source('infra/author-delivery-store')}';
    import { prepareResponse } from '${source('infra/review-session')}';
    import { deliveryStore } from '${source('infra/author-delivery-store')}';
    const repo = process.cwd(), env = process.env;
    const scope = await captureStagedScope({ repo, env });
    const preparedContext = await requestCommitContext({ scope, env });
    const ctx = preparedContext.context;
    const series = ${JSON.stringify(scoutSequence)};
    const revision = series && (await deliveryStore(repo, env).read(env.OMP_REVIEW_KIT_DELIVERY_ID)).revision;
    const pass = !series && (${passFirst} || (!!ctx.previous_run_id && !${Boolean(conflict)}));
    const runId = '2026-12-12T21-36-03-914Z-' + (series ? String(revision).padStart(6, '0') : pass ? 'aaaaaa' : ctx.previous_run_id ? 'cccccc' : 'bbbbbb');
    await bindDeliveryRun({ delivery: { repo, env, runId }, preparedContext });
    const response = { treeOid: scope.treeOid, headOid: scope.headOid, mergeHead: scope.mergeHead, taskId: ctx.task_id, round: pass ? 2 : 1,
      verdict: pass ? 'PASS' : 'BLOCK', verdictClass: pass ? 'PASS' : 'FINDINGS', unresolved: [],
      actions: pass ? [] : ['FIX_CODE'], blockers: pass ? [] : [{id: 'F-1', observed: 'wrong value', paths: ['app.js'], line: 1}] };
    if (${Boolean(conflict)}) Object.assign(response, {
      verdictClass: 'PROCEDURAL', stopAutomatic: ${conflict === true}, actions: ${conflict === true} ? ['ESCALATE', 'RESUME'] : ['RESUME'],
      history: [{ id: 'F-1', status: 'conflict', evidence: 'OBJECTION_CONFLICT: F-1' }],
      pendingRechecks: response.blockers, blockers: [], unresolved: [{ observed: 'OBJECTION_CONFLICT: F-1' },
        ...(${conflict === 'marker'} ? [{ observed: 'reviewer verdict BLOCK without stage confirmation' }] : [])],
    });
    if (series) Object.assign(response, {
      verdictClass: 'PROCEDURAL', blockers: [], history: [], actions: ['RESUME'],
      unresolved: [{ observed: series[revision - 1] }], scoutStatus: series[revision - 1],
      ...(series[revision - 1]?.startsWith('deadline:') ? { execution: { source: 'pipeline', stages: [
        { id: series[revision - 1].slice(9), status: 'fresh', issues: ['timeout'] }] } } : {}),
      ...(series[revision - 1] === 'valid' ? { actions: ['FULL_REVIEW'], unresolved: [], fixRoundScope: { mode: 'fix', requiresFullReview: true } } : {}),
    });
    const draft = await prepareResponse({ repo, env, runId, response, reportPath: null });
    await draft.publishWithRetry();
    process.exitCode = pass ? 0 : 1;
  `);
  const responseOf = runId => loadResponse({ repo: cwd, env, runId });
  async function escalate(runId) {
    const response = { ...await responseOf(runId), stopAutomatic: true };
    (await prepareResponse({ repo: cwd, env, runId, response, reportPath: null })).publish();
  }
  return { ...fx, responseOf, escalate };
}

test('Repeated deadline stops continue before a third launch, but changed code can resume', t => {
  const { run, git } = installed(t, { scoutSequence: ['deadline:correctness', 'deadline:correctness', 'deadline:other'] });
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'test').stdout);
  const id = first.deliveryId;
  assert.equal(first.reviewState, 'REVIEW_INCOMPLETE');
  const second = JSON.parse(run('continue', id).stdout);
  for (const result of [second, ...['status', 'plan', 'continue'].map(cmd => JSON.parse(run(cmd, id).stdout))]) {
    assert.equal(result.reviewState, 'REVIEW_STALLED');
    assert.deepEqual(result.stalledStages, ['correctness']);
    assert.equal(result.action, 'ESCALATE');
    assert.equal(result.revision, 2);
    assert.equal(result.runId, second.runId);
  }
  git('add', 'app.js');
  const changed = JSON.parse(run('continue', id).stdout);
  assert.equal(changed.revision, 3);
  assert.equal(changed.reviewState, 'REVIEW_INCOMPLETE');
});

test('Given protected inspection, invalid intent and a rejected staged manifest never yield a grant or write a request', async t => {
  const { cwd, env, git } = installed(t);
  const { authorDelivery } = await import('../src/application/author-delivery.mjs');
  const { readiness } = await import('../scripts/review-application.mjs');
  env.OMP_REVIEW_KIT_CONTEXT_DIR = path.join(path.dirname(cwd), 'context');
  const inspect = value => authorDelivery({ repo: cwd, env, args: ['commit', '--context', '-', '-m', 'inspect'], readiness,
    authorization: { inspect: true, deliveryId: 'D-' + 'a'.repeat(32), generation: 'g1', executor: 'fixture' },
    authorContextInput: async () => structuredClone(value) });
  const invalid = await inspect({ delivery: 'complete' });
  assert.equal(invalid.state, 'REFUSED');
  assert.ok(invalid.problems.some(row => row.field === 'intent'));
  assert.equal(invalid.fingerprint, undefined);
  writeFileSync(path.join(cwd, 'bad.inputs.json'), '{');
  git('add', '--', 'bad.inputs.json');
  const rejected = await inspect(context);
  assert.equal(rejected.state, 'REFUSED');
  assert.ok(rejected.actions.includes('FIX_INPUT_MANIFEST'));
  assert.equal(rejected.fingerprint, undefined);
  assert.throws(() => readdirSync(env.OMP_REVIEW_KIT_CONTEXT_DIR), { code: 'ENOENT' });
});

test('Given approved bytes, a readiness refusal preserves the owner grant until admission, then the submitted context is checked again', async t => {
  const { cwd, env, git } = installed(t);
  const { authorDelivery } = await import('../src/application/author-delivery.mjs');
  const { readiness } = await import('../scripts/review-application.mjs');
  const { ownerBudget } = await import('../src/infra/owner-budget.mjs');
  const dir = path.join(path.dirname(cwd), 'owner');
  mkdirSync(dir);
  const budget = ownerBudget(dir);
  env.OMP_REVIEW_KIT_CONTEXT_DIR = path.join(path.dirname(cwd), 'context');
  const inspect = { inspect: true, deliveryId: 'D-' + 'a'.repeat(32), generation: 'g1', executor: 'fixture' };
  const input = { repo: cwd, env, args: ['commit', '--context', '-', '-m', 'approved'],
    authorContextInput: async () => structuredClone(context), readiness };
  const { fingerprint } = await authorDelivery({ ...input, authorization: inspect });
  assert.ok(fingerprint);
  await budget.configure(null, { generation: 'g1', executor: 'fixture', limit: 1, approved: [fingerprint] });
  const noRequest = () => assert.throws(() => readdirSync(env.OMP_REVIEW_KIT_CONTEXT_DIR), { code: 'ENOENT' });
  const authorization = { ...inspect, inspect: false, fingerprint, consume: operation => {
    noRequest();
    return budget.consume(operation);
  } };
  // Change only the local admission decision, not the fingerprint or staged tree.
  const tooLarge = (scope, settings, candidate) => readiness(scope, { ...settings, OMP_REVIEW_KIT_MAX_DIFF: '1/0.0001' }, candidate);
  const refused = await authorDelivery({ ...input, authorization, readiness: tooLarge });
  assert.ok(refused.actions.includes('SPLIT_CHANGE'));
  assert.equal((await budget.status()).remaining, 1);
  noRequest();
  const phases = [];
  const rechecked = await authorDelivery({ ...input, authorization, readiness: async (...args) => {
    phases.push(args[2].contextDigest);
    return phases.length === 1 ? readiness(...args) : tooLarge(...args);
  } });
  assert.equal(rechecked.state, 'REFUSED');
  assert.ok(rechecked.actions.includes('SPLIT_CHANGE'));
  assert.equal(phases.length, 2);
  assert.equal(phases[0], phases[1]);
  assert.ok(phases[0]);
  assert.equal((await budget.status()).remaining, 0);
  assert.ok(readdirSync(env.OMP_REVIEW_KIT_CONTEXT_DIR).length);
  await assert.rejects(deliveryStore(cwd, env).read(inspect.deliveryId), { code: 'ENOENT' });
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given an evidence-only invalid staged manifest, When author readiness refuses, Then the concrete evidence cause and problem are returned', async t => {
  const { cwd, env, git } = installed(t);
  const { authorDelivery } = await import('../src/application/author-delivery.mjs');
  const { readiness } = await import('../scripts/review-application.mjs');
  git('rm', '--cached', '-f', 'app.js');
  mkdirSync(path.join(cwd, 'evidence'), { recursive: true });
  const records = '# Records\n\n## Замер\n\nBehavior: internal-test\n\n- PASS\n';
  writeFileSync(path.join(cwd, 'evidence', 'records.md'), records);
  writeFileSync(path.join(cwd, 'evidence', 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope: ['app.js'], records: 'records.md',
    sha256: createHash('sha256').update(records).digest('hex'), source: 'owner-waived',
  }));
  git('add', 'evidence/manifest.json', 'evidence/records.md');
  const input = { repo: cwd, env, args: ['commit', '--context', '-', '-m', 'evidence'],
    authorContextInput: async () => structuredClone(context), readiness };
  const refused = await authorDelivery({ ...input, authorization: {
    inspect: true, deliveryId: 'D-' + 'a'.repeat(32), generation: 'g1', executor: 'fixture',
  } });
  assert.equal(refused.state, 'REFUSED');
  assert.match(refused.reason, /staged owner waiver is not accepted/u);
  assert.ok(refused.problems.some(row => row.field === 'evidence' && /staged owner waiver is not accepted/u.test(row.reason)));
  assert.ok(refused.actions.includes('ADD_EVIDENCE'));
});

test('Given protected execution, when a grant is stale, concurrent or replayed, then only one attempt can reach Git', async t => {
  const { run, cwd, env, git } = installed(t);
  const { authorDelivery } = await import('../src/application/author-delivery.mjs');
  env.OMP_REVIEW_KIT_PROTECTED = '1';
  env.OMP_REVIEW_KIT_CONTEXT_DIR = path.join(path.dirname(cwd), 'context');
  const args = ['commit', '--context', '-', '-m', 'one line'];
  assert.equal(JSON.parse(run(...args).stdout).reason, 'AUTHORIZATION_REQUIRED');
  const id = 'D-' + 'f'.repeat(32);
  const input = { repo: cwd, env, args, readiness: async () => ({ ok: true }),
    authorContextInput: async () => ({ delivery: 'complete', intent: { status: 'known', checks: [{ kind: 'requirement', text: 'one line', source: 'test' }] } }) };
  const inspect = { inspect: true, deliveryId: id, generation: 'g1', executor: 'fixture' };
  const plan = await authorDelivery({ ...input, authorization: inspect });
  assert.equal(plan.state, 'AWAITING_AUTHORIZATION');
  const { ownerBudget } = await import('../src/infra/owner-budget.mjs');
  const dir = path.join(path.dirname(cwd), 'owner');
  mkdirSync(dir);
  const budget = ownerBudget(dir);
  await budget.configure(null, { generation: 'g1', executor: 'fixture', limit: 1, approved: [plan.fingerprint] });
  const authorization = { ...inspect, inspect: false, fingerprint: plan.fingerprint,
    consume: budget.consume };
  const execute = () => authorDelivery({ ...input, authorization });
  assert.equal((await authorDelivery({ ...input, authorization, args: [...args, '-m', 'other'] })).reason, 'STALE_OPERATION');
  assert.equal((await budget.status()).remaining, 1);
  const outcomes = await Promise.all([execute(), execute()]);
  assert.deepEqual(outcomes.map(o => o.state).sort(), ['BUSY', 'NEEDS_FIX']);
  assert.deepEqual((await deliveryStore(cwd, env).read(id)).authorizedReceipts, []);
  assert.equal((await execute()).runId, outcomes.find(o => o.state === 'NEEDS_FIX').runId);
  assert.deepEqual((await budget.status()).spent.map(row => row.attempt), [(await deliveryStore(cwd, env).read(id)).attempt]);
  assert.equal(git('rev-list', '--all', '--count'), '0');
  assert.equal(JSON.parse(run('continue', id).stdout).reason, 'AUTHORIZATION_REQUIRED');
});

test('Given five Scout outcomes on identical bytes, when a grant is replayed, then each new start requires its own reservation', async t => {
  const scoutSequence = ['incomplete', 'incomplete', 'invalid', 'incomplete', 'valid'];
  const { cwd, env, git, responseOf } = installed(t, { scoutSequence });
  env.OMP_REVIEW_KIT_CONTEXT_DIR = path.join(path.dirname(cwd), 'context');
  const { authorDelivery } = await import('../src/application/author-delivery.mjs');
  const deliveryId = 'D-' + 'd'.repeat(32);
  const store = deliveryStore(cwd, env);
  const attempts = new Set(), charged = new Set(), results = [];
  const tree = git('write-tree');
  for (const [i, expected] of scoutSequence.entries()) {
    const input = { repo: cwd, env, args: i ? ['continue', deliveryId] : ['commit', '--context', '-', '-m', 'five attempts'],
      readiness: async () => ({ ok: true }), authorContextInput: async () => structuredClone(context) };
    const inspect = { inspect: true, deliveryId, generation: 'g1', executor: 'fixture' };
    const operation = await authorDelivery({ ...input, authorization: inspect });
    assert.equal(operation.state, 'AWAITING_AUTHORIZATION');
    const execute = consume => authorDelivery({ ...input, authorization: { ...inspect, inspect: false, fingerprint: operation.fingerprint, consume } });
    assert.equal((await execute(() => false)).reason, 'AUTHORIZATION_REQUIRED');
    if (i) assert.equal((await store.read(deliveryId)).revision, i);
    const grant = ({ fingerprint }) => { assert.ok(!charged.has(fingerprint)); charged.add(fingerprint); return true; };
    if (i === 2) {
      const outcomes = await Promise.all([execute(grant), execute(grant)]);
      assert.deepEqual(outcomes.map(result => result.state).sort(), ['BUSY', 'NEEDS_FIX']);
    } else await execute(grant);
    const row = await store.read(deliveryId);
    assert.equal(row.treeOid, tree);
    assert.equal(row.revision, i + 1);
    attempts.add(row.attempt);
    results.push(row.runId);
    assert.equal((await responseOf(row.runId)).scoutStatus, expected);
    await execute(() => assert.fail('duplicate was billed'));
    assert.equal((await store.read(deliveryId)).attempt, row.attempt);
  }
  assert.deepEqual([attempts.size, charged.size, new Set(results).size], [5, 5, 5]);
  assert.equal((await store.read(deliveryId)).pastAttempts.length, 4);
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given rollback at the grant boundary, when a writer resumes, then revoked and already spent operations cannot start Git', async t => {
  const { cwd, env, git } = installed(t);
  const { authorDelivery } = await import('../src/application/author-delivery.mjs');
  const deliveryId = 'D-' + 'e'.repeat(32);
  const input = { repo: cwd, env, args: ['commit', '--context', '-', '-m', 'rollback'],
    readiness: async () => ({ ok: true }), authorContextInput: async () => structuredClone(context) };
  const inspect = { inspect: true, deliveryId, generation: 'old', executor: 'fixture' };
  const { fingerprint } = await authorDelivery({ ...input, authorization: inspect });
  const ledger = new Map();
  let generation = 'new';
  const consume = async operation => {
    if (operation.generation !== generation || ledger.has(operation.fingerprint)) return false;
    ledger.set(operation.fingerprint, operation.attempt);
    throw new Error('writer lost after owner consumed grant');
  };
  const start = () => authorDelivery({ ...input, authorization: { ...inspect, inspect: false, fingerprint, consume } });
  assert.equal((await start()).reason, 'AUTHORIZATION_REQUIRED');
  assert.equal(ledger.size, 0);
  // Independent ordering: consumption won the race, but the writer never saw the acknowledgement.
  generation = 'old';
  await assert.rejects(start(), /writer lost/);
  assert.ok(ledger.get(fingerprint));
  assert.equal((await start()).reason, 'AUTHORIZATION_REQUIRED');
  await assert.rejects(deliveryStore(cwd, env).read(deliveryId), { code: 'ENOENT' });
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given a correction, when Git commits, then both attempts and only the verified SHA remain observable', async t => {
  const { run, cwd, env, git } = installed(t);
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(first.state, 'NEEDS_FIX');
  assert.equal(first.revision, 1);
  assert.equal(first.git, 'not-committed');
  git('add', 'app.js');
  const second = JSON.parse(run('continue', first.deliveryId).stdout);
  assert.equal(second.state, 'COMMITTED');
  assert.equal(second.commit, git('rev-parse', 'HEAD'));
  assert.notEqual(second.attempt, first.attempt);
  assert.equal(second.previousResult, first.runId);
  const record = await deliveryStore(cwd, env).read(first.deliveryId);
  assert.deepEqual(record.pastAttempts.map(a => [a.attempt, a.runId, a.state]), [[first.attempt, first.runId, 'NEEDS_FIX']]);
  assert.equal(record.pastAttempts[0].context, undefined);
  assert.deepEqual(JSON.parse(run('resume', first.deliveryId).stdout), second);
});

test('Given a missing private response, when inspecting a blocked delivery, then report missing data, not zero findings', async t => {
  const { run, cwd, env } = installed(t);
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  const store = deliveryStore(cwd, env);
  const record = await store.read(first.deliveryId);
  await store.save({ ...record, runId: '2026-12-12T21-36-03-914Z-cccccc', previousResult: first.runId });
  for (const command of ['plan', 'resume', 'status']) {
    const observed = JSON.parse(run(command, record.id).stdout);
    assert.equal(observed.reason, 'RESPONSE_MISSING');
    assert.equal(observed.previousResult, first.runId);
    assert.equal(observed.remaining, undefined);
    assert.equal(observed.action, 'ESCALATE');
  }
});

// Build divergent parents before asking real Git to merge. The fixture has
// app.js v1 staged and v2 in the worktree; v2 becomes the incoming change.
function merging(t, { conflict = false, passFirst = false } = {}) {
  const fx = installed(t, { passFirst });
  const { cwd, env, git } = fx;
  mkdirSync(path.join(cwd, 'evidence'));
  writeFileSync(path.join(cwd, 'evidence', 'manifest.json'), JSON.stringify(BASE_EVIDENCE_WAIVER));
  git('add', 'evidence');
  const base = git('commit-tree', git('write-tree'), '-m', 'base');
  git('add', 'app.js');
  const incoming = git('commit-tree', git('write-tree'), '-p', base, '-m', 'incoming');
  git('update-ref', 'refs/heads/topic', incoming);
  git('restore', '--source', base, '--staged', '--worktree', 'app.js');
  const local = conflict ? 'app.js' : 'local.txt';
  writeFileSync(path.join(cwd, local), 'export const value = 3;\n');
  git('add', local);
  const head = git('commit-tree', git('write-tree'), '-p', base, '-m', 'local');
  git('update-ref', 'HEAD', head);
  const merge = spawnSync('git', ['merge', '--no-commit', '-m', 'planned merge', 'topic'], { cwd, env, encoding: 'utf8' });
  assert.equal(merge.status, conflict ? 1 : 0, merge.stdout + merge.stderr);
  assert.equal(git('diff', '--name-only', '--diff-filter=U'), conflict ? 'app.js' : '');
  assert.equal(git('rev-parse', 'MERGE_HEAD'), incoming);
  return { ...fx, head, incoming };
}

function assertMerge({ git, head, incoming }, result, tree, subject) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.equal(answer.state, 'COMMITTED');
  assert.equal(answer.commit, git('rev-parse', 'HEAD'));
  assert.equal(git('show', '-s', '--format=%P'), `${head} ${incoming}`);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
  assert.equal(git('show', '-s', '--format=%s'), subject);
  return answer;
}

test('Given an existing installation without a session hook, author commit installs the merge gate silently without staging it', t => {
  const { cwd, git, run } = installed(t, { passFirst: true });
  const gate = path.join(cwd, '.githooks', 'pre-merge-commit');
  unlinkSync(gate);
  const tree = git('write-tree');
  const answer = run('commit', '--context', '-', '-m', 'only the staged line');
  assert.equal(JSON.parse(answer.stdout).state, 'COMMITTED', answer.stdout + answer.stderr);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
  assert.equal(readFileSync(gate, 'utf8'), PRE_MERGE_HOOK);
  assert.doesNotMatch(answer.stderr, /reviewer-kit:setup/);
});

test('Given a clean pending merge, when author commit omits -m, then Git keeps the planned message and both parents', t => {
  const fx = merging(t, { passFirst: true });
  const tree = fx.git('write-tree');
  const prompt = fx.run();
  assert.match(prompt.stderr, /CONTEXT_REQUIRED/);
  assert.match(prompt.stderr, /Next: .* commit --context <file-or->\r?$/m);
  assertMerge(fx, fx.run('commit', '--context', '-'), tree, 'planned merge');
});

test('Unresolved conflicts and unsupported multi-parent merges cannot start a delivery', t => {
  const { git, run, cwd, head, incoming } = merging(t, { conflict: true });
  const refused = reason => {
    const result = run('commit', '--context', '-');
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).reason, reason);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(JSON.parse(run('status').stdout).state, 'NONE');
  };
  refused(/UNRESOLVED_CONFLICTS/);
  const marker = path.resolve(cwd, git('rev-parse', '--git-path', 'MERGE_HEAD'));
  writeFileSync(marker, `${incoming}\n${git('rev-parse', 'HEAD^')}\n`);
  refused(/UNSUPPORTED_MERGE/);
  writeFileSync(marker, 'invalid\n');
  refused(/Invalid MERGE_HEAD/);
});

test('A merge without a first-parent diff is explicitly skipped, never labelled reviewed', t => {
  const { run, git, head } = merging(t);
  git('restore', '--source', 'HEAD', '--staged', '--worktree', 'app.js');
  const result = JSON.parse(run('commit', '--context', '-').stdout);
  assert.equal(result.reason, 'NO_REVIEWABLE_CHANGES');
  assert.equal(result.state, 'REFUSED');
  assert.match(run().stderr, /SKIPPED \(no staged changes\)/);
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('Given a resolved merge conflict, when review blocks then continue commits the correction, both parents and the explicit message survive', t => {
  const fx = merging(t, { conflict: true });
  const { git, cwd, run, head, incoming } = fx;
  function resolve(value) {
    writeFileSync(path.join(cwd, 'app.js'), `export const value = ${value};\n`);
    git('add', 'app.js');
  }
  resolve(4);
  const first = run('commit', '--context', '-', '-m', 'resolved topic');
  const block = JSON.parse(first.stdout);
  assert.equal(block.state, 'NEEDS_FIX', first.stdout + first.stderr);
  assert.equal(block.verdict, 'BLOCK');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), incoming);
  resolve(5);
  const tree = git('write-tree');
  const result = assertMerge(fx, run('continue'), tree, 'resolved topic');
  assert.equal(result.deliveryId, block.deliveryId);
  assert.deepEqual(JSON.parse(run('resume', block.deliveryId).stdout), result);
});

test('Given a blocked merge, when another target yields the same staged tree, then the old delivery and context cannot follow it', t => {
  const { git, run, head, incoming } = merging(t);
  const tree = git('write-tree');
  const first = run('commit', '--context', '-', '-m', 'first topic');
  const block = JSON.parse(first.stdout);
  assert.equal(block.state, 'NEEDS_FIX', first.stdout + first.stderr);
  const before = JSON.parse(run('prepare').stdout).request;
  assert.equal(before.state, 'ready');
  git('merge', '--abort');
  const other = git('commit-tree', git('rev-parse', `${incoming}^{tree}`), '-p', git('rev-parse', `${incoming}^`), '-m', 'different topic');
  git('merge', '--no-commit', other);
  assert.equal(git('write-tree'), tree);
  const next = JSON.parse(run('prepare').stdout).request;
  assert.notEqual(next.id, before.id);
  assert.equal(next.state, 'required');
  const retry = run('continue', block.deliveryId);
  assert.equal(retry.status, 1);
  assert.equal(JSON.parse(retry.stdout).reason, 'MERGE_CHANGED', retry.stdout);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), other);
});

for (const replace of [false, true]) {
  test(`Given a merge parent ${replace ? 'replaced' : 'unchanged'} during final audit, native admission binds PASS to the exact merge`, async t => {
    const { cwd: repo, git, env, incoming, responseOf } = merging(t);
    const { main } = await import('../src/native/native-host.mjs');
    const { runNativeReview } = await import('../src/native/native-review.mjs');
    const { createRunRecorder } = await import('../src/native/review-telemetry.mjs');
    const { captureStagedScope } = await import('../src/native/snapshot.mjs');
    const { requestCommitContext, submitCommitContext } = await import('../src/application/commit-context.mjs');
    env.OMP_REVIEW_KIT_REPORTS_DIR = path.join(env.HOME, 'reports');
    env.OMP_REVIEW_KIT_JOURNAL_DIR = path.join(env.HOME, 'journal');
    const scope = await captureStagedScope({ repo, env });
    const { id } = await requestCommitContext({ scope, env });
    const attached = await submitCommitContext({ repo, env, id, context });
    const other = git('commit-tree', git('rev-parse', `${incoming}^{tree}`), '-p', git('rev-parse', `${incoming}^`), '-m', 'other');
    const recorder = createRunRecorder({ repo, env, prune: async () => {
      if (replace) writeFileSync(path.resolve(repo, git('rev-parse', '--git-path', 'MERGE_HEAD')), `${other}\n`);
    } });
    const output = [];
    const sink = { write: text => output.push(text) };
    const code = await main([repo, id, attached.requestDigest, attached.contextDigest], {
      env, stderr: sink, stdout: sink, recorder, runReview: input => runNativeReview({ ...input,
        runTask: async () => ({ reviewer: { exitCode: 0, aborted: false,
          extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] },
        }, stages: [
          completed('review-context-scout', { test_harness: 'absent', coverage_map: [], relevant_consumers: [] }),
          completed('review-risk-hunter', { lane: 'correctness', candidates: [], coverage_gaps: [] }),
          completed('review-finding-verifier', { decisions: [], confirmed_findings: [], confirmed_coverage_gaps: [] }),
        ] }),
      }),
    });
    assert.equal(git('write-tree'), scope.treeOid);
    assert.equal(git('rev-parse', 'MERGE_HEAD'), replace ? other : incoming);
    assert.equal(code, replace ? 1 : 0, output.join(''));
    if (replace) assert.match(output.join(''), /^review: CONTEXT_CHANGED /m);
    else assert.equal((await responseOf(recorder.runId)).mergeHead, incoming);
  });
}

test('Given Git rejects a pending merge after PASS, when resuming and correcting the message, then only the reviewed merge lands', async t => {
  const fx = merging(t, { passFirst: true });
  const { git, run, cwd, env, head, incoming } = fx;
  const tree = git('write-tree');
  const gate = path.join(cwd, '.githooks', 'commit-msg');
  writeFileSync(gate, '#!/bin/sh\ngrep -q corrected "$1"\n');
  chmodSync(gate, 0o755);
  const first = run('commit', '--context', '-', '-m', 'rejected');
  const refused = JSON.parse(first.stdout);
  assert.equal(refused.reason, 'GIT_REJECTED_AFTER_PASS', first.stdout + first.stderr);
  assert.equal(refused.state, 'INTERRUPTED');
  assert.equal(refused.verdict, 'PASS');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), incoming);
  const id = refused.deliveryId;
  assert.deepEqual(JSON.parse(run('resume', id).stdout), refused);
  const result = assertMerge(fx, run('continue', id, '-m', 'corrected'), tree, 'corrected');
  // Recover the same two-parent result if the wrapper died after Git updated the ref.
  const store = deliveryStore(cwd, env);
  const saved = await store.read(id);
  await store.save({ ...saved, state: 'RUNNING', commit: undefined, runnerPid: -1 });
  assert.deepEqual(JSON.parse(run('resume', id).stdout), { ...result, recovered: true });
  const swapped = git('commit-tree', tree, '-p', incoming, '-p', head, '-m', 'wrong order');
  // Preserve the attempt marker so recovery reaches the ordered-parent check.
  git('update-ref', '-m', `review-kit ${saved.attempt}: wrong order`, 'HEAD', swapped, result.commit);
  await store.save({ ...saved, state: 'RUNNING', commit: undefined, runnerPid: -1 });
  assert.equal(JSON.parse(run('resume', id).stdout).reason, 'UNVERIFIED_COMMIT');
});

test('Given a real staged subset, when a new process resumes BLOCK and continues the fix, then exactly one reviewed Git tree is committed', async t => {
  const { run, git, cwd, env } = installed(t);
  const store = deliveryStore(cwd, env);
  const first = run('commit', '--context', '-', '-m', 'commit only staged code');
  assert.equal(first.status, 1, first.stderr);
  const block = JSON.parse(first.stdout);
  assert.equal(block.state, 'NEEDS_FIX', first.stdout + first.stderr);
  assert.equal(block.remaining, 1);
  const id = block.deliveryId;
  assert.deepEqual(JSON.parse(run('resume', id).stdout), block);
  assert.deepEqual(JSON.parse(run('resume').stdout), block);
  const { readFileSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const bin = fileURLToPath(new URL(pkg.bin['review-kit'], new URL('../package.json', import.meta.url)));
  assert.equal(bin, launcher);
  const status = spawnSync(process.execPath, [bin, 'status', id], { cwd, env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(status.stdout), block);
  const plan = JSON.parse(spawnSync(process.execPath, [bin, 'plan', id], { cwd, env, encoding: 'utf8' }).stdout);
  assert.equal(plan.state, 'NEEDS_FIX');
  assert.equal(plan.deliveryId, id);
  assert.ok(Array.isArray(plan.steps));
  assert.match(plan.next, new RegExp(`continue ${id}`, 'u'));
  assert.ok(JSON.parse(spawnSync(process.execPath, [bin, 'status', id, '--all'], { cwd, env, encoding: 'utf8' }).stdout).findings.length >= 1);
  const retry = run('commit', '--context', '-', '-m', 'new message, same tree');
  assert.deepEqual(JSON.parse(retry.stdout), block);
  assert.doesNotMatch(retry.stderr, /review: delivery/u);
  assert.deepEqual(JSON.parse(run('continue', id).stdout), block);
  assert.equal(git('rev-list', '--all', '--count'), '0');
  git('add', 'app.js');
  const tree = git('write-tree');
  writeFileSync(path.join(cwd, 'app.js'), 'export const value = 3;\n');
  const fixed = run('continue');
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  const result = JSON.parse(fixed.stdout);
  assert.equal(result.state, 'COMMITTED');
  assert.equal(result.commit, git('rev-parse', 'HEAD'));
  assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
  assert.equal(git('diff', '--name-only'), 'app.js');
  const saved = await store.read(id);
  assert.match(git('reflog', '-1', '--format=%gs', 'HEAD'), new RegExp(`^review-kit ${saved.attempt}:`));
  // Recreate loss of the wrapper between Git's ref update and final save.
  await store.save({ ...saved, state: 'RUNNING', commit: undefined, runnerPid: -1 });
  assert.deepEqual(JSON.parse(run('resume', id).stdout), { ...result, recovered: true });
  assert.deepEqual(JSON.parse(run('continue', id).stdout), result);
  assert.equal(git('rev-list', '--all', '--count'), '1');
});

test('Given a disputed delivery, when the author cites the staged line, then the receipt is scoped and a changed index cannot use it', t => {
  const { run, git, cwd } = installed(t);
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  const file = path.join(cwd, 'objection.json');
  writeFileSync(file, JSON.stringify({ observation: 'review claims value equals two', counterfact: 'staged value is one', evidence: [{ path: 'app.js', line: 1, quote: 'export const value = 1;' }] }));
  const dispute = () => run('dispute', first.deliveryId, 'F-1', '--evidence', file);
  const received = dispute();
  assert.equal(received.status, 0, received.stdout + received.stderr);
  const receipt = JSON.parse(received.stdout).receipt;
  assert.equal(receipt.runId, first.runId);
  assert.deepEqual(JSON.parse(dispute().stdout).receipt, receipt);
  git('add', 'app.js');
  const stale = dispute();
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /SOURCE/u);
});

test('Given two competing authors, when another owner holds the delivery lease, then commit returns WAIT without starting Git', async t => {
  const { run, git, cwd, env } = installed(t);
  const owner = 'D-' + 'b'.repeat(32);
  const lease = await deliveryStore(cwd, env).claim(owner);
  try {
    const busy = run('commit', '--context', '-', '-m', 'concurrent commit');
    assert.deepEqual(JSON.parse(busy.stdout), { state: 'BUSY', deliveryId: owner, action: 'WAIT' });
    assert.equal(git('rev-list', '--all', '--count'), '0');
  } finally { await lease.release(); }
});

test('Given an expanded scope, when continuing, then the prior intent is not silently submitted', t => {
  const { run, git, cwd } = installed(t);
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  writeFileSync(path.join(cwd, 'another.js'), 'export const added = 42;\n');
  git('add', 'another.js');
  const next = run('continue', first.deliveryId);
  assert.match(JSON.parse(next.stdout).reason, /SCOPE_EXPANDED/u);
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given a foreign hook, when the author requests a commit, then it cannot manufacture COMMITTED', t => {
  const { run, git, cwd } = installed(t);
  writeFileSync(path.join(cwd, '.githooks/pre-commit'), '#!/bin/sh\nexit 0\n');
  const result = run('commit', '--context', '-', '-m', 'commit without receipt');
  assert.equal(JSON.parse(result.stdout).reason, 'HOOK_REQUIRED');
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given a commit command, when supplied flags or pathspecs outside its protocol, then no extra arguments reach Git', async () => {
  const { parseDelivery } = await import('../src/application/author-delivery.mjs');
  for (const extra of [['-a'], ['--no-verify'], ['--', 'app.js'], ['--context', 'other']]) {
    assert.throws(() => parseDelivery(['commit', '--context', '-', '-m', 'ok', ...extra]), /Duplicate --context|Unknown option/u);
  }
});

test('Given Git-shaped author arguments, when parsing, then paragraphs join and every refusal names its cause and next step', async () => {
  const { parseDelivery } = await import('../src/application/author-delivery.mjs');
  assert.deepEqual(parseDelivery(['commit', '--context', 'ctx.json', '-m', 'fix: subject', '-m', 'body paragraph']),
    { command: 'commit', id: undefined, file: 'ctx.json', message: 'fix: subject\n\nbody paragraph' });
  assert.deepEqual(parseDelivery(['commit', '--context=ctx.json', '--message', 'msg']),
    { command: 'commit', id: undefined, file: 'ctx.json', message: 'msg' });
  assert.equal(parseDelivery(['continue', '-m', 'subject', '--message=body']).message, 'subject\n\nbody');
  assert.equal(parseDelivery(['dispute', 'D-1', 'F-1', '--evidence=ev.json']).file, 'ev.json');
  assert.equal(parseDelivery(['close', 'D-' + 'a'.repeat(32)]).command, 'close');
  const refused = args => { try { parseDelivery(args); } catch (error) { return error; } throw new Error('accepted'); };
  assert.match(refused(['commit', '--context', 'ctx.json']).message, /requires -m/u);
  assert.match(refused(['commit', '-m', 'msg']).message, /requires --context/u);
  assert.match(refused(['commit', '--context', 'ctx.json', '-m']).message, /Missing value for -m/u);
  assert.match(refused(['commit', '--context', 'ctx.json', '-m', 'msg', '--json']).message, /Unknown option --json/u);
  assert.match(refused(['commit', '--context', 'a', '--context', 'b', '-m', 'msg']).message, /Duplicate --context/u);
  assert.match(refused(['close']).message, /close requires/u);
  assert.match(refused(['close', 'D-1']).message, /close requires/u);
  for (const args of [['commit'], ['dispute', 'D-1']]) assert.match(refused(args).next, /commit --context/u);
});

test('Given an escalated delivery, when the staged tree is unchanged then replay, when it changes then a new round runs', async t => {
  const { run, git, cwd, escalate } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  await escalate(block.runId);
  const frozen = JSON.parse(run('continue', block.deliveryId).stdout);
  assert.equal(frozen.runId, block.runId, 'unchanged tree still replays the escalated verdict');
  assert.equal(frozen.action, 'ESCALATE');
  writeFileSync(path.join(cwd, 'app.js'), 'export const value = 3;\n');
  git('add', 'app.js');
  const fresh = JSON.parse(run('continue', block.deliveryId).stdout);
  assert.equal(fresh.state, 'COMMITTED', JSON.stringify(fresh));
  assert.notEqual(fresh.runId, block.runId, 'changed tree earns a new review round');
});

test('Given an escalated delivery, when a dispute receipt is filed, then continue on the same tree runs a new round', async t => {
  const { run, cwd, env, escalate } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  await escalate(block.runId);
  const payload = { observation: 'The staged line already returns the value', counterfact: 'Removing it breaks the fixture assertion',
    evidence: [{ path: 'app.js', line: 1, quote: 'value' }] };
  const dispute = spawnSync(process.execPath, [launcher, 'dispute', block.deliveryId, block.findings[0].id, '--evidence', '-'],
    { cwd, env, encoding: 'utf8', input: JSON.stringify(payload) });
  const received = JSON.parse(dispute.stdout);
  assert.equal(received.state, 'RECEIVED', dispute.stdout + dispute.stderr);
  assert.equal(received.duplicate, false);
  assert.equal(received.action, 'RESUME');
  assert.equal(received.pendingDisputes[0].id, received.receipt.id);
  const duplicate = JSON.parse(spawnSync(process.execPath, [launcher, 'dispute', block.deliveryId, block.findings[0].id, '--evidence', '-'],
    { cwd, env, encoding: 'utf8', input: JSON.stringify({ ...payload, observation: `  ${payload.observation}  ` }) }).stdout);
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(duplicate.pendingDisputes, received.pendingDisputes);
  for (const command of ['status', 'plan', 'resume']) {
    const pending = JSON.parse(run(command, block.deliveryId).stdout);
    assert.equal(pending.state, 'NEEDS_FIX');
    assert.equal(pending.action, 'RESUME');
    assert.equal(pending.reason, 'PENDING_DISPUTE');
    assert.deepEqual(pending.pendingDisputes, received.pendingDisputes);
    assert.equal(pending.remaining, 1);
    assert.match(pending.next, new RegExp(`continue ${block.deliveryId}`));
  }
  const fresh = JSON.parse(run('continue', block.deliveryId).stdout);
  assert.equal(fresh.state, 'COMMITTED', JSON.stringify(fresh));
  assert.notEqual(fresh.runId, block.runId, 'a fresh dispute receipt earns a new round even on the same tree');
});

test('Given a delivery that changes while reading dispute evidence, then a stale author cannot file a receipt', async t => {
  const { run, cwd: repo, env } = installed(t);
  const { authorDelivery } = await import('../src/application/author-delivery.mjs');
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'old').stdout);
  const store = deliveryStore(repo, env);
  const record = await store.read(block.deliveryId);
  const stale = await authorDelivery({ repo, env, args: ['dispute', block.deliveryId, 'F-1', '--evidence', '-'],
    authorContextInput: async () => {
      await store.update(record, latest => ({ ...latest, revision: latest.revision + 1, attempt: 'newer' }));
      return { observation: 'wrong', counterfact: 'correct', evidence: [{ path: 'app.js', line: 1, quote: 'value' }] };
    } });
  assert.equal(stale.reason, 'DELIVERY_CHANGED');
  assert.equal(JSON.parse(run('status', block.deliveryId).stdout).pendingDisputes, undefined);
});

for (const conflict of [true, 'marker']) test(`Given a procedural objection conflict, only one explicit recheck is available even when both responses conflict (${conflict === true ? 'escalated' : 'extra BLOCK marker'})`, async t => {
  const { run, git } = installed(t, { conflict });
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'conflict').stdout);
  assert.equal(first.reason, 'OBJECTION_CONFLICT');
  assert.equal(first.action, 'RESUME');
  assert.match(first.next, /F-1/);
  const second = JSON.parse(run('continue', first.deliveryId).stdout);
  assert.equal(second.state, 'NEEDS_FIX');
  assert.equal(second.revision, 2);
  assert.notEqual(second.runId, first.runId);
  assert.equal(second.action, 'ESCALATE');
  assert.equal(second.reason, 'OBJECTION_CONFLICT');
  assert.deepEqual(JSON.parse(run('status', first.deliveryId).stdout), second);
  const retry = run('continue', first.deliveryId);
  assert.deepEqual(JSON.parse(retry.stdout), second);
  assert.doesNotMatch(retry.stderr, /review: delivery/);
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given a correction round, when reading the result, then the delta leads and the full list stays one flag away', async () => {
  const { shortResult, planResult } = await import('../src/application/author-delivery.mjs');
  const blocker = (id, status, rule = 'finding') => ({ id, rule, status, paths: ['src/a.mjs'], line: 7, symbol: 'x',
    expected: 'ok', observed: 'bad', closingCheck: 'fix it', measurement: { field: 'writes' } });
  const response = {
    round: 2, verdict: 'BLOCK', actions: ['FIX_CODE'], history: [{ id: 'F-old', status: 'fixed' }], pendingRechecks: [],
    blockers: [blocker('F-new', 'new'), blocker('F-mid', 'still_present'), blocker('E-1', 'new', 'evidence')],
    late: [{ id: 'F-late', rule: 'evidence', paths: ['tests/a.test.mjs'], measurement: { field: 'writes' } }],
  };
  const record = { id: 'D-' + 'a'.repeat(32), state: 'NEEDS_FIX', runId: 'run-2' };
  const delta = shortResult(record, response);
  assert.deepEqual(delta.findings.map(item => item.id).sort(), ['E-1', 'F-new']);
  assert.equal(delta.unchangedGroups, 1);
  assert.equal(delta.stillPresent, 1);
  assert.equal(delta.late, 1);
  assert.match(delta.next, /continue D-a/u);
  assert.deepEqual(shortResult(record, response, { all: true }).findings.map(item => item.id).sort(), ['E-1', 'F-mid', 'F-new']);
  const plan = planResult(record, response);
  assert.deepEqual(plan.steps.map(step => step.rule), ['finding', 'evidence', 'late']);
  assert.equal(plan.steps[1].verify, `evidence check --delivery ${record.id}`);
  assert.equal(plan.steps.at(-1).advisory, true, 'late obligations carry their own advisory step');
  const escalated = shortResult(record, { ...response, stopAutomatic: true, blockers: [blocker('F-new', 'new')] });
  assert.equal(escalated.action, 'ESCALATE');
  assert.match(escalated.next, /change the staged tree or dispute F-new, then continue/u);
});

test('Given two -m paragraphs, when committing through the launcher, then the stored message keeps subject and body', async t => {
  const { run, cwd, env } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'fix: subject', '-m', 'body paragraph').stdout);
  assert.equal(block.state, 'NEEDS_FIX', JSON.stringify(block));
  assert.equal((await deliveryStore(cwd, env).read(block.deliveryId)).message, 'fix: subject\n\nbody paragraph');
});

test('Given a delivery on an unborn branch, when HEAD is redirected without changing its OID, then both admission and final authorization reject it', async t => {
  const { cwd: repo, git, env } = fixture(t);
  const { newDeliveryId, bindDeliveryRun } = await import('../src/infra/author-delivery-store.mjs');
  const store = deliveryStore(repo, env);
  const id = newDeliveryId();
  const ref = git('symbolic-ref', 'HEAD');
  const scope = { treeOid: git('write-tree'), headOid: null };
  const record = { id, ...scope, ref, requestId: 'snapshot', contextDigest: 'digest', state: 'RUNNING', attempt: 'nonce' };
  await store.save(record);
  env.OMP_REVIEW_KIT_DELIVERY_ID = id;
  env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT = record.attempt;
  const input = { delivery: { repo, env, runId: 'run' }, preparedContext: { id: record.requestId, contextDigest: record.contextDigest, scope } };
  git('symbolic-ref', 'HEAD', 'refs/heads/another');
  await assert.rejects(bindDeliveryRun(input), /branch changed/u);
  git('symbolic-ref', 'HEAD', ref);
  const check = await bindDeliveryRun(input);
  check();
  await assert.rejects(bindDeliveryRun(input), /snapshot or author context changed/u);
  git('symbolic-ref', 'HEAD', 'refs/heads/another');
  assert.throws(check, /branch changed/u);
});

test('Given missing Bun on the real launcher, when a new process continues, then it rechecks the runtime and preserves a safe diagnostic', t => {
  const { run, git, env, cwd } = installed(t);
  env.OMP_REVIEW_KIT_PLUGIN_DIR = path.dirname(path.dirname(launcher));
  env.OMP_REVIEW_KIT_BUN = path.join(cwd, 'missing-first');
  const first = run('commit', '--context', '-', '-m', 'no model calls');
  const result = JSON.parse(first.stdout);
  assert.equal(result.reason, 'BUN_UNAVAILABLE', first.stderr);
  assert.equal(result.action, 'RESUME');
  assert.equal(JSON.parse(run('resume').stdout).reason, 'BUN_UNAVAILABLE');
  env.OMP_REVIEW_KIT_BUN = path.join(cwd, 'missing-second');
  const retry = run('continue', result.deliveryId);
  assert.match(retry.stderr, /missing-second/u);
  assert.doesNotMatch(retry.stdout, /missing-second/u);
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given Git rejects the message after PASS, when explicitly correcting the subject, then only the reviewed tree is committed', t => {
  const { run, git, cwd } = installed(t);
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'initial').stdout);
  git('add', 'app.js');
  const gate = path.join(cwd, '.githooks', 'commit-msg');
  writeFileSync(gate, '#!/bin/sh\ngrep -q corrected "$1"\n');
  chmodSync(gate, 0o755);
  const refused = JSON.parse(run('continue', first.deliveryId).stdout);
  assert.equal(refused.state, 'INTERRUPTED');
  assert.equal(refused.reason, 'GIT_REJECTED_AFTER_PASS');
  assert.equal(refused.verdict, 'PASS');
  assert.equal(git('rev-list', '--all', '--count'), '0');
  const ok = run('continue', first.deliveryId, '-m', 'corrected');
  assert.equal(JSON.parse(ok.stdout).state, 'COMMITTED', ok.stderr);
  assert.equal(git('show', '-s', '--format=%s'), 'corrected');
});

test('Given a reduced index, when continuing, then the removed path requires explicit confirmation', t => {
  const { run, git, cwd } = installed(t);
  writeFileSync(path.join(cwd, 'extra.js'), 'export const extra = 1;\n');
  git('add', 'extra.js');
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'two paths').stdout);
  git('rm', '--cached', '--', 'extra.js');
  assert.match(JSON.parse(run('continue', first.deliveryId).stdout).reason, /SCOPE_REDUCED/u);
});

test('Given a dead owner without a response, when resuming, then it is recoverable unless a Git lock remains', async t => {
  const { run, cwd, env } = installed(t);
  const id = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout).deliveryId;
  const store = deliveryStore(cwd, env);
  const lost = { ...await store.read(id), state: 'RUNNING', runId: undefined, runnerPid: -1 };
  await store.save(lost);
  assert.equal(JSON.parse(run('resume', id).stdout).action, 'RESUME');
  assert.equal((await store.read(id)).state, 'INTERRUPTED');
  assert.equal(JSON.parse(run('continue', id).stdout).state, 'NEEDS_FIX');
  await store.save(lost);
  writeFileSync(path.join(cwd, '.git', 'index.lock'), '');
  const stopped = JSON.parse(run('resume', id).stdout);
  assert.equal(stopped.action, 'ESCALATE');
  assert.equal(stopped.reason, 'INDEX_LOCK_WITHOUT_OWNER');
});

test('Given two matching deliveries, when no ID is supplied, then neither is silently selected', async t => {
  const { run, cwd, env, git } = installed(t);
  const first = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  const store = deliveryStore(cwd, env);
  const other = 'D-' + 'e'.repeat(32);
  await store.save({ ...await store.read(first.deliveryId), id: other });
  git('add', 'app.js');
  const result = JSON.parse(run('continue').stdout);
  assert.equal(result.reason, 'AMBIGUOUS_DELIVERY');
  assert.deepEqual(result.candidates.sort(), [first.deliveryId, other].sort());
  assert.equal(git('rev-list', '--all', '--count'), '0');
});

test('Given a separate evidence commit after BLOCK, when using plain Git then continue, then link the original attempt and commit exactly its staged fix', async t => {
  const { run, cwd, env, git } = installed(t);
  const store = deliveryStore(cwd, env);
  const evidence = path.join(cwd, 'evidence');
  mkdirSync(evidence);
  function evidenceBase(text, parent) {
    writeFileSync(path.join(evidence, 'records.md'), text);
    const sha256 = createHash('sha256').update(text).digest('hex');
    writeFileSync(path.join(evidence, 'manifest.json'), JSON.stringify({ schema: 'review-evidence@1', provider: 'local', records: 'records.md', scope: ['**'], sha256 }));
    git('read-tree', '--empty');
    git('-c', 'core.autocrlf=false', 'add', '--', 'evidence');
    const commit = git('commit-tree', git('write-tree'), ...(parent ? ['-p', parent] : []), '-m', 'measure');
    git('update-ref', 'HEAD', commit);
    return commit;
  }
  const before = evidenceBase('# original\n');
  git('add', 'app.js');
  const blocked = JSON.parse(run('commit', '--context', '-', '-m', 'the original intent').stdout);
  assert.equal(blocked.state, 'NEEDS_FIX');
  const after = evidenceBase('# updated\n', before);
  git('add', 'app.js');
  const tree = git('write-tree');
  const hint = run();
  assert.equal(hint.status, 1);
  const duplicate = run('commit', '--context', '-', '-m', 'mistaken new attempt');
  assert.equal(JSON.parse(duplicate.stdout).reason, 'OPEN_DELIVERY');
  assert.doesNotMatch(duplicate.stderr, /review: delivery/u);
  assert.match(hint.stderr, /OPEN_DELIVERY.* continue/u);
  assert.doesNotMatch(hint.stderr, /--context submit|review: run /u);
  const result = JSON.parse(run('continue').stdout);
  assert.equal(result.state, 'COMMITTED', JSON.stringify(result));
  assert.equal(result.deliveryId, blocked.deliveryId);
  assert.equal((await store.read(result.deliveryId)).previousRunId, blocked.runId);
  assert.equal(git('rev-parse', 'HEAD^'), after);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
  assert.equal(git('show', '-s', '--format=%s'), 'the original intent');
});

test('Given the latest delivery belongs to a previous kit version, when asking status, then refuse without adopting it', async t => {
  const { run, cwd, env } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  const recordFile = readdirSync(env.OMP_REVIEW_KIT_RUNS_DIR + '-private', { recursive: true })
    .map(row => String(row)).find(row => row.endsWith(`${block.deliveryId}.json`));
  assert.ok(recordFile, 'delivery record exists');
  const file = path.join(env.OMP_REVIEW_KIT_RUNS_DIR + '-private', recordFile);
  const record = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...record, schema: 'author-delivery@1' }));
  const { deliveryStore: storeOf } = await import('../src/infra/author-delivery-store.mjs');
  await assert.rejects(storeOf(cwd, env).read(block.deliveryId), /previous reviewer-kit version/u);
  const latest = JSON.parse(run('status').stdout);
  assert.equal(latest.state, 'REFUSED');
  assert.equal(latest.reason, 'PREVIOUS_VERSION_DELIVERY');
  const explicit = JSON.parse(run('status', block.deliveryId).stdout);
  assert.match(explicit.reason, /previous reviewer-kit version/u);
  assert.equal(explicit.history.readOnly, true);
  assert.equal(explicit.history.runId, record.runId);
  assert.equal(explicit.history.treeOid, record.treeOid);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, 'author-delivery@1');
  assert.equal(Object.hasOwn(explicit.history, 'context'), false);
  const fresh = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(fresh.state, 'NEEDS_FIX', JSON.stringify(fresh));
  assert.notEqual(fresh.deliveryId, block.deliveryId);
  assert.deepEqual(JSON.parse(run('status', fresh.deliveryId).stdout).state, 'NEEDS_FIX');
});

test('Given an emptied index, when admission runs under a delivery then it refuses instead of reporting SKIPPED success', t => {
  const { cwd, git, env } = fixture(t);
  git('rm', '-q', '--cached', '-f', 'app.js');
  const plain = spawnSync(process.execPath, [launcher], { cwd, env, encoding: 'utf8', windowsHide: true });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stderr, /review: SKIPPED \(no staged changes\)/u);
  const delivery = spawnSync(process.execPath, [launcher], {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...env, OMP_REVIEW_KIT_DELIVERY_ID: 'D-' + '0'.repeat(32) },
  });
  assert.equal(delivery.status, 1);
  assert.match(delivery.stderr, /Delivery index changed: the prepared change is no longer staged/u);
  assert.doesNotMatch(delivery.stderr, /SKIPPED/u);
});

test('Given an owner-managed launcher, the agent cannot grant itself a second start after closing a delivery', async t => {
  const { cwd, env, run } = installed(t);
  const { ownerBudget } = await import('../src/infra/owner-budget.mjs');
  const directory = path.join(path.dirname(cwd), 'allowance');
  mkdirSync(directory);
  const ledger = ownerBudget(directory);
  const { cpSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const plugin = env.OMP_REVIEW_KIT_PLUGIN_DIR;
  for (const file of ['src', 'agents', 'templates', 'package.json', 'scripts']) {
    cpSync(path.join(path.dirname(launcher), '..', file), path.join(plugin, file), { recursive: true, force: false });
  }
  const app = pathToFileURL(path.join(plugin, 'scripts', 'review-application.mjs')).href;
  env.OMP_REVIEW_KIT_PLUGIN_DIR = path.join(directory, 'wrong-installation');
  const invoke = owner => {
    const source = `import { main } from ${JSON.stringify(app)}; await main(['commit','--context','-','-m','test'], ${JSON.stringify(owner)});`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd, env, encoding: 'utf8', input: JSON.stringify(context) });
    assert.ok(child.stdout, child.stderr);
    return JSON.parse(child.stdout);
  };
  for (const [i, letter] of ['c', 'd'].entries()) {
    const deliveryId = 'D-' + letter.repeat(32);
    const owner = { directory, executor: 'launcher', deliveryId, generation: letter, allowedMode: 'full' };
    if (!i) {
      assert.equal(invoke({ ...owner, inspect: true, allowedMode: 'fix' }).reason, 'REVIEW_SCOPE_CHANGED');
      writeFileSync(path.join(cwd, 'extra.js'), 'export const extra = 1;');
      execFileSync('git', ['add', 'extra.js'], { cwd, env });
      env.OMP_REVIEW_KIT_MAX_UNIT = '1/200';
      env.OMP_REVIEW_KIT_ENFORCE_UNIT = '1';
      const unitRefused = invoke({ ...owner, inspect: true });
      assert.equal(unitRefused.reason, 'review-unit-too-large');
      assert.deepEqual(unitRefused.actions, ['SPLIT_CHANGE']);
      assert.equal(Object.hasOwn(unitRefused, 'split'), false);
      delete env.OMP_REVIEW_KIT_ENFORCE_UNIT;
    }
    const plan = invoke({ ...owner, inspect: true });
    assert.equal(plan.state, 'AWAITING_AUTHORIZATION', JSON.stringify(plan));
    await ledger.configure(i ? 'c' : null, { generation: letter, executor: owner.executor, approved: [plan.fingerprint], limit: 1 });
    const result = invoke({ ...owner, fingerprint: plan.fingerprint });
    if (!i) {
      assert.equal(result.state, 'NEEDS_FIX', JSON.stringify(result));
      assert.equal(JSON.parse(run('close', deliveryId).stdout).state, 'CLOSED');
    } else assert.equal(result.reason, 'AUTHORIZATION_REQUIRED');
    assert.equal((await ledger.status()).remaining, 0);
  }
});
