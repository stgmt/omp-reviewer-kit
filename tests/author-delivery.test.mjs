import test from 'node:test';
import { createHash } from 'node:crypto';
import { deliveryStore } from '../src/infra/author-delivery-store.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, mkdirSync, copyFileSync, chmodSync } from 'node:fs';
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
  const { prepareResponse } = await import('../src/infra/review-session.mjs');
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
  assert.equal(status.findings.some(row => row.id === 'F-1'), false, 'the delta still hides unchanged wording');
  assert.deepEqual(status.evidenceCauses, { 'measured-differs': 1, 'no-recheck': 1 }, 'causes count the full blocker list, not the delta');
  const plan = planResult(record, response);
  const step = plan.steps.find(row => row.rule === 'evidence');
  assert.deepEqual(step.causes, { 'measured-differs': 1, 'no-recheck': 1 });
  const findingOnly = { ...base, blockers: [{ id: 'F-9', rule: 'finding', status: 'new', paths: ['src/a.mjs'], line: 1, expected: 'x', observed: 'y' }] };
  assert.equal('evidenceCauses' in shortResult(record, findingOnly), false);
  assert.equal(planResult(record, findingOnly).steps.some(row => 'causes' in row), false);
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
function installed(t) {
  const fx = fixture(t);
  const { cwd, env } = fx;
  const root = path.dirname(path.dirname(launcher));
  for (const [source, target] of [['githooks/pre-commit', '.githooks/pre-commit'], ['review-kit/run-review.mjs', '.omp/review-kit/run-review.mjs']]) {
    const file = path.join(cwd, target);
    mkdirSync(path.dirname(file), { recursive: true });
    copyFileSync(path.join(root, 'templates', source), file);
    chmodSync(file, 0o755);
  }
  env.OMP_REVIEW_KIT_PLUGIN_DIR = path.join(path.dirname(cwd), 'plugin');
  const scripts = path.join(env.OMP_REVIEW_KIT_PLUGIN_DIR, 'scripts');
  mkdirSync(scripts, { recursive: true });
  const source = file => new URL(`../src/${file}.mjs`, import.meta.url).href;
  writeFileSync(path.join(scripts, 'run-review.mjs'), `
    import { captureStagedScope } from '${source('native/snapshot')}';
    import { requestCommitContext } from '${source('application/commit-context')}';
    import { bindDeliveryRun } from '${source('infra/author-delivery-store')}';
    import { prepareResponse } from '${source('infra/review-session')}';
    const repo = process.cwd(), env = process.env;
    const scope = await captureStagedScope({ repo, env });
    const preparedContext = await requestCommitContext({ scope, env });
    const ctx = preparedContext.context;
    const pass = !!ctx.previous_run_id;
    const runId = '2026-12-12T21-36-03-914Z-' + (pass ? 'aaaaaa' : 'bbbbbb');
    await bindDeliveryRun({ repo, env, runId, preparedContext });
    const response = { treeOid: scope.treeOid, headOid: scope.headOid, taskId: ctx.task_id, round: pass ? 2 : 1,
      verdict: pass ? 'PASS' : 'BLOCK', verdictClass: pass ? 'PASS' : 'FINDINGS', unresolved: [],
      actions: pass ? [] : ['FIX_CODE'], blockers: pass ? [] : [{id: 'F-1', observed: 'wrong value', paths: ['app.js'], line: 1}] };
    const draft = await prepareResponse({ repo, env, runId, response, reportPath: null });
    await draft.publishWithRetry();
    process.exitCode = pass ? 0 : 1;
  `);
  return fx;
}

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
  assert.deepEqual(JSON.parse(run('resume', id).stdout), result);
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
  const { run, git, cwd, env } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  const { loadResponse, prepareResponse } = await import('../src/infra/review-session.mjs');
  const response = await loadResponse({ repo: cwd, env, runId: block.runId });
  (await prepareResponse({ repo: cwd, env, runId: block.runId, response: { ...response, stopAutomatic: true }, reportPath: null })).publish();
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
  const { run, cwd, env } = installed(t);
  const block = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(block.state, 'NEEDS_FIX');
  const { loadResponse, prepareResponse } = await import('../src/infra/review-session.mjs');
  const response = await loadResponse({ repo: cwd, env, runId: block.runId });
  (await prepareResponse({ repo: cwd, env, runId: block.runId, response: { ...response, stopAutomatic: true }, reportPath: null })).publish();
  const payload = { observation: 'The staged line already returns the value', counterfact: 'Removing it breaks the fixture assertion',
    evidence: [{ path: 'app.js', line: 1, quote: 'value' }] };
  const dispute = spawnSync(process.execPath, [launcher, 'dispute', block.deliveryId, block.findings[0].id, '--evidence', '-'],
    { cwd, env, encoding: 'utf8', input: JSON.stringify(payload) });
  assert.equal(JSON.parse(dispute.stdout).state, 'RECEIVED', dispute.stdout + dispute.stderr);
  const fresh = JSON.parse(run('continue', block.deliveryId).stdout);
  assert.equal(fresh.state, 'COMMITTED', JSON.stringify(fresh));
  assert.notEqual(fresh.runId, block.runId, 'a fresh dispute receipt earns a new round even on the same tree');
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
  const input = { repo, env, runId: 'run', preparedContext: { id: record.requestId, contextDigest: record.contextDigest, scope } };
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
  const fresh = JSON.parse(run('commit', '--context', '-', '-m', 'one line').stdout);
  assert.equal(fresh.state, 'NEEDS_FIX', JSON.stringify(fresh));
  assert.notEqual(fresh.deliveryId, block.deliveryId);
  assert.deepEqual(JSON.parse(run('status', fresh.deliveryId).stdout).state, 'NEEDS_FIX');
});
