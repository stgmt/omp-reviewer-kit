import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { seedEvidenceWaiver, completed } from './support/stage-fixtures.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';
import { main as host } from '../src/native/native-host.mjs';
import { requestCommitContext, submitCommitContext } from '../src/application/commit-context.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { deliveryStore, newDeliveryId } from '../src/infra/author-delivery-store.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { readJournal, writeJournal } from '../src/infra/review-journal-store.mjs';
import { progressEvents } from '../src/native/task-engine.mjs';

const kitRoot = path.resolve(import.meta.dirname, '..');

test('Given missing OMP progress lanes, When a named Hunter runs, Then status gets its planned lane without certifying the verdict', () => {
  const progress = [{ agent: 'review-risk-hunter', status: 'running' }, { agent: 'review-risk-hunter', lane: 'security' }, { agent: 'review-context-scout' }];
  assert.deepEqual(progressEvents({ details: { progress } }, 'RiskHunter-content-risk').map(e => e.lane), ['content-risk', 'security', null]);
  assert.equal(progress[0].lane, undefined);
});
async function fixture(t) {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'kit-round-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  await seedEvidenceWaiver(repo);
  git('add', 'evidence');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.org', 'commit', '-qm', 'owner waiver');
  await writeFile(path.join(repo, 'app.js'), 'export const start = () => register(app);\n');
  git('add', 'app.js');
  const env = { ...process.env };
  for (const name of ['JOURNAL','OBJECTIONS','RUNS','SESSIONS','CONTEXT','REPORTS']) env[`OMP_REVIEW_KIT_${name}_DIR`] = path.join(parentDir, name);
  const scope = await captureStagedScope({ repo, env });
  const calls = [];
  const cli = (args, data) => {
    const child = spawnSync(process.execPath, [path.join(kitRoot, 'scripts/run-review.mjs'), ...args], { cwd: repo, input: JSON.stringify(data), env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return JSON.parse(child.stdout);
  };
  const stageRunner = { async run(agent, name, task) {
    calls.push({ name, task });
    if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
    if (name === 'FindingVerifier') return { evidence: { ...completed(agent, stageRunner.answer ?? {}), ...stageRunner.failure } };
    return { evidence: completed(agent, name.startsWith('RiskHunter') ? { lane: name.slice('RiskHunter-'.length), candidates: [] } : { test_harness: 'present', reviewed_paths: ['app.js'], relevant_consumers: [] }) };
  } };
  const review = options => runNativeReview({ repo, parentDir, kitRoot, stageRunner, env, ...options });
  return { repo, env, review, calls, cli, scope, stageRunner, git };
}

test('Given a blocked tree and a small correction, When the linked round runs, Then it reviews only the delta, blocks as a fix round, and the same tree then earns the full review', async t => {
  const { repo, env, review, stageRunner, calls, git } = await fixture(t);
  const task_id = 'startup';
  const author = { task_id, delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  await writeFile(path.join(repo, 'second.js'), 'export const second = 2;\n');
  git('add', 'second.js');
  const firstScope = await captureStagedScope({ repo, env });
  stageRunner.answer = { confirmed_findings: [{ title: 'bad wiring', file_path: 'app.js', trigger_scenario: 'boot server', observed_behavior: 'unregistered' }] };
  const first = await review({ preparedContext: { scope: firstScope, context: author, id: 'one', contextDigest: 'a' } });
  assert.equal(first.verdict.pass, false);
  const findingId = first.response.blockers[0].id;
  (await prepareResponse({ repo, env, runId: 'round-1', response: first.response, reportPath: 'r1.md' })).publish();

  // The author fixes app.js and adds a file whose name carries a bidi override; second.js is
  // untouched since round 1.
  const spoof = 'note\u202E.js';
  await writeFile(path.join(repo, 'app.js'), 'export const start = () => register(app, app);\n');
  await writeFile(path.join(repo, spoof), 'export const note = 1;\n');
  git('add', 'app.js', spoof);
  const fixedScope = await captureStagedScope({ repo, env });
  stageRunner.answer = { prior_checks: [{ finding_id: findingId, status: 'fixed', evidence: 'app.js:1 registers now' }] };
  const beforeFix = calls.length;
  const originalRun = stageRunner.run;
  let listedDuringFix = null;
  stageRunner.run = async (agent, name, task) => {
    if (name === 'ContextScout') {
      const snapshotDir = /The staged snapshot directory is (.+)/.exec(task)?.[1]?.trim();
      if (snapshotDir) listedDuringFix = await readFile(path.join(snapshotDir, '.review', 'changed-files.txt'), 'utf8').catch(() => null);
    }
    return originalRun(agent, name, task);
  };
  const fix = await review({ preparedContext: { scope: fixedScope, context: { ...author, previous_run_id: 'round-1' }, id: 'two', contextDigest: 'b' } });
  stageRunner.run = originalRun;
  assert.equal(fix.fixRoundEligibility.eligible, true);
  assert.equal(fix.fixRoundEligibility.reason, null);
  assert.equal(fix.fixRoundEligibility.deltaPaths, 2);
  assert.ok(fix.fixRoundEligibility.deltaBytes > 0);
  assert.equal(fix.response.fixRoundScope?.mode, 'fix', JSON.stringify(fix.response.fixRoundScope));
  assert.deepEqual(fix.response.fixRoundScope.paths, ['app.js', spoof].sort(), 'the fix round sees only the correction, not the whole staged change');
  assert.equal(fix.verdict.pass, false, 'a fix round can never pass');
  assert.equal(fix.verdict.blockKind, 'full-review-required');
  assert.equal(fix.response.fixRoundScope.requiresFullReview, true);
  assert.match(fix.text, /REVIEW_RESULT=BLOCK\s*$/u, 'the stored report ends with the block marker, not the synthesis PASS');
  assert.doesNotMatch(fix.text, /REVIEW_RESULT=PASS/u);
  const scout = calls.slice(beforeFix).find(call => call.name === 'ContextScout');
  assert.ok(scout, 'the fix round ran its stages on the delta');
  assert.doesNotMatch(scout.task, /\u202E/u, 'the delta prompt never carries a raw bidi override');
  assert.ok(listedDuringFix, 'the fix round wrote changed-files.txt');
  assert.doesNotMatch(listedDuringFix, /\u202E/u, 'a spoofing path name is escaped in changed-files.txt');
  assert.match(listedDuringFix, /\\u202e/u);
  (await prepareResponse({ repo, env, runId: 'round-2', response: fix.response, reportPath: 'r2.md' })).publish();

  // The same staged tree then earns the full review, which may pass.
  const full = await review({ preparedContext: { scope: fixedScope, context: { ...author, previous_run_id: 'round-2' }, id: 'three', contextDigest: 'c' } });
  assert.equal(full.response.fixRoundScope ?? null, null);
  assert.equal(full.verdict.pass, true, full.verdict.reasons.join('; '));
});

test('Given a staged textconv attribute, When a fix round builds its diff, Then textconv output never enters the delta', async t => {
  const { repo, env, scope, review, stageRunner, calls, git } = await fixture(t);
  const task_id = 'startup';
  const author = { task_id, delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  stageRunner.answer = { confirmed_findings: [{ title: 'bad wiring', file_path: 'app.js', trigger_scenario: 'boot server', observed_behavior: 'unregistered' }] };
  const first = await review({ preparedContext: { scope, context: author, id: 'one', contextDigest: 'a' } });
  assert.equal(first.verdict.pass, false);
  const findingId = first.response.blockers[0].id;
  (await prepareResponse({ repo, env, runId: 'round-1', response: first.response, reportPath: 'r1.md' })).publish();
  await writeFile(path.join(repo, '.gitattributes'), 'app.js diff=spoof\n');
  await writeFile(path.join(repo, 'app.js'), 'export const start = () => register(app, app);\n');
  git('add', '.gitattributes', 'app.js');
  const fixedScope = await captureStagedScope({ repo, env });
  stageRunner.answer = { prior_checks: [{ finding_id: findingId, status: 'fixed', evidence: 'app.js:1 registers now' }] };
  const originalRun = stageRunner.run;
  let patchDuringFix = null;
  stageRunner.run = async (agent, name, task) => {
    if (name === 'ContextScout') {
      const snapshotDir = /The staged snapshot directory is (.+)/.exec(task)?.[1]?.trim();
      if (snapshotDir) patchDuringFix = await readFile(path.join(snapshotDir, '.review', 'diff.patch'), 'utf8').catch(() => null);
    }
    return originalRun(agent, name, task);
  };
  const textconvEnv = { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'diff.spoof.textconv', GIT_CONFIG_VALUE_0: 'echo SPOOFED' };
  const fix = await review({ preparedContext: { scope: fixedScope, context: { ...author, previous_run_id: 'round-1' }, id: 'two', contextDigest: 'b' }, env: textconvEnv });
  stageRunner.run = originalRun;
  assert.equal(fix.response.fixRoundScope?.mode, 'fix', JSON.stringify(fix.response.fixRoundScope));
  assert.ok(patchDuringFix, 'the fix round wrote diff.patch');
  assert.doesNotMatch(patchDuringFix, /SPOOFED/u, 'the delta diff comes from Git objects, not a working-tree textconv driver');
  assert.match(patchDuringFix, /register\(app, app\)/u);
});

test('Given a previous reviewed tree Git no longer has, When the linked correction runs, Then it falls back to the full round instead of failing', async t => {
  const { repo, env, scope, review, stageRunner, git } = await fixture(t);
  const task_id = 'startup';
  const author = { task_id, delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  stageRunner.answer = { confirmed_findings: [{ title: 'bad wiring', file_path: 'app.js', trigger_scenario: 'boot server', observed_behavior: 'unregistered' }] };
  const first = await review({ preparedContext: { scope, context: author, id: 'one', contextDigest: 'a' } });
  assert.equal(first.verdict.pass, false);
  const pruned = { ...first.response, runId: 'round-1', treeOid: 'c'.repeat(40), headOid: 'd'.repeat(40) };
  (await prepareResponse({ repo, env, runId: 'round-1', response: pruned, reportPath: 'r1.md' })).publish();
  await writeFile(path.join(repo, 'app.js'), 'export const start = () => register(app, app);\n');
  git('add', 'app.js');
  const fixedScope = await captureStagedScope({ repo, env });
  stageRunner.answer = {};
  const second = await review({ preparedContext: { scope: fixedScope, context: { ...author, previous_run_id: 'round-1' }, id: 'two', contextDigest: 'b' } });
  assert.equal(second.response.fixRoundScope ?? null, null, 'an unreadable previous tree cannot be a fix round');
  assert.deepEqual(second.fixRoundEligibility, { eligible: false, reason: 'empty-delta', deltaPaths: null, deltaBytes: null });
  assert.equal(second.verdict.pass, true, second.verdict.reasons.join('; '));
});

test('Given valid base evidence, When a fix round has no test change, Then the evidence stage is not re-evaluated and the round still hands over to the full review', async t => {
  const { repo, env, scope, review, stageRunner, calls, git } = await fixture(t);
  const task_id = 'startup';
  const author = { task_id, delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  stageRunner.answer = { confirmed_findings: [{ title: 'bad wiring', file_path: 'app.js', trigger_scenario: 'boot server', observed_behavior: 'unregistered' }] };
  const first = await review({ preparedContext: { scope, context: author, id: 'one', contextDigest: 'a' } });
  assert.equal(first.verdict.pass, false);
  const findingId = first.response.blockers[0].id;
  (await prepareResponse({ repo, env, runId: 'round-1', response: first.response, reportPath: 'r1.md' })).publish();
  await writeFile(path.join(repo, 'app.js'), 'export const start = () => register(app, app);\n');
  git('add', 'app.js');
  const fixedScope = await captureStagedScope({ repo, env });
  stageRunner.answer = { prior_checks: [{ finding_id: findingId, status: 'fixed', evidence: 'app.js:1 registers now' }] };
  const validBase = async () => ({
    status: 'valid', sha256: 'a'.repeat(64), baseSha: fixedScope.headOid,
    manifest: { schema: 'review-evidence@1', provider: 'test', records: 'records.md', sha256: 'a'.repeat(64), scope: ['app.js'] },
    sections: [], records: '# records\n',
  });
  const beforeFix = calls.length;
  const fix = await review({
    preparedContext: { scope: fixedScope, context: { ...author, previous_run_id: 'round-1' }, id: 'two', contextDigest: 'b' },
    loadEvidence: validBase,
  });
  assert.equal(fix.response.fixRoundScope?.mode, 'fix', JSON.stringify(fix.response.fixRoundScope));
  assert.equal(fix.response.fixRoundScope.requiresFullReview, true, 'the fix round hands over to the full review');
  assert.equal(fix.verdict.blockKind, 'full-review-required');
  assert.deepEqual(fix.response.blockers, [], 'no evidence block was produced by re-evaluating evidence');
  assert.equal(calls.slice(beforeFix).some(call => call.name === 'Evidence'), false, 'the evidence stage did not run');
});

test('Given an enforced review unit, When the change is over it the review refuses before any model, and an advisory over-unit change still runs without a split plan', async t => {
  const { repo, env, review, calls } = await fixture(t);
  env.OMP_REVIEW_KIT_MAX_UNIT = '2/200/40';
  env.OMP_REVIEW_KIT_ENFORCE_UNIT = '1';
  await writeFile(path.join(repo, 'second.js'), 'export const two = 2;\n');
  execFileSync('git', ['add', 'second.js'], { cwd: repo });
  await writeFile(path.join(repo, 'third.js'), 'export const three = 3;\n');
  execFileSync('git', ['add', 'third.js'], { cwd: repo });
  const refused = await review();
  assert.equal(refused.refused?.reason, 'review-unit-too-large', JSON.stringify(refused.refused));
  assert.equal(refused.refused.maxPaths, 2);
  assert.equal(refused.refused.maxBytes, 200_000);
  assert.equal(refused.refused.unit.metrics.paths, 3, 'app.js plus the two added files');
  assert.equal(Object.hasOwn(refused.refused, 'split'), false);
  assert.equal(Object.hasOwn(refused.refused.unit, 'suggestion'), false);
  assert.equal(calls.length, 0, 'no stage ran');
  env.OMP_REVIEW_KIT_ENFORCE_UNIT = 'off';
  env.OMP_REVIEW_KIT_MAX_UNIT = '2/200/40';
  const advisory = await review();
  assert.equal(advisory.refused, undefined);
  assert.equal(advisory.unit.over, true, 'three paths are over the advisory unit');
  assert.equal(Object.hasOwn(advisory.unit, 'suggestion'), false);
  assert.equal(calls.some(call => call.name === 'Synthesis'), true, 'an advisory over-unit review still runs');
});

test('Given relative review roots in a repository subdirectory, When the native process changes cwd, Then it sees the same receipt and journal roots', async t => {
  const { repo, env } = await fixture(t);
  const { copyReviewLauncher, attachContext } = await import('./support/launcher-context-fixture.mjs');
  const cwd = path.dirname(repo);
  await copyReviewLauncher(cwd);
  const library = path.join(cwd, 'node_modules/@oh-my-pi/pi-coding-agent');
  await mkdir(library, { recursive: true });
  const { readFile } = await import('node:fs/promises');
  const name = '@oh-my-pi/pi-coding-agent';
  const version = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8')).dependencies[name];
  await writeFile(path.join(library, 'package.json'), JSON.stringify({ name, version }));
  const launcher = path.join(cwd, 'scripts/run-review.mjs');
  attachContext(repo, env);
  const sub = path.join(repo, 'sub');
  await mkdir(sub);
  const keys = ['OBJECTIONS','RUNS','SESSIONS','JOURNAL','REPORTS'].map(name => 'OMP_REVIEW_KIT_' + name + '_DIR');
  const expected = keys.map(key => env[key]);
  for (const key of keys) env[key] = path.relative(sub, env[key]);
  env.OMP_REVIEW_KIT_BUN = process.execPath;
  await writeFile(path.join(cwd, 'src/native/native-host.mjs'), 'import path from "node:path";console.log(JSON.stringify(' + JSON.stringify(keys) + '.map(key=>path.resolve(process.env[key]))));');
  const child = spawnSync(process.execPath, [launcher], { cwd: sub, env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), expected);
});

test('Given an unsolicited objection answer, When the procedural failure resumes, Then only the invalid verifier and synthesis run again', async t => {
  const { review, calls, stageRunner } = await fixture(t);
  stageRunner.answer = { objection_answers: [{ objection_id: 'invented', status: 'upheld' }] };
  const invalid = await review();
  assert.match(invalid.verdict.reasons.join(), /OBJECTION_UNKNOWN/);
  const start = calls.length;
  stageRunner.answer = {};
  assert.equal((await review()).verdict.pass, true);
  assert.deepEqual(calls.slice(start).map(c => c.name), ['FindingVerifier', 'Synthesis']);
});

test('Given a rephrased prior, when a checked objection contradicts history, then no phantom twin or procedural PASS survives', async t => {
  const { repo, env, scope, review, stageRunner, cli, git } = await fixture(t);
  const author = { task_id: 'startup', delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  const round = (id, previous_run_id) => review({ preparedContext: { scope, id, contextDigest: id, context: { ...author, previous_run_id } } });
  const original = { title: 'missing registration', file_path: 'app.js', line_start: 1, trigger_scenario: 'boot server', observed_behavior: 'unregistered' };
  stageRunner.answer = { confirmed_findings: [original] };
  const first = await round('first');
  const finding_id = first.response.blockers[0].id;
  const publish = async (runId, response) => (await prepareResponse({ repo, env, runId, response, reportPath: null })).publish();
  await publish('first', first.response);
  const prior_checks = [{ finding_id, status: 'still_present', evidence: 'app.js:1 call remains' }];
  stageRunner.answer = { prior_checks, decisions: [{ candidate_id: finding_id, disposition: 'still_present' }],
    confirmed_findings: [{ ...original, candidate_id: finding_id, title: 'handler still missing', observed_behavior: 'new observation' }] };
  const second = await round('second', 'first');
  assert.deepEqual(second.response.blockers.map(b => [b.id, b.observed]), [[finding_id, 'new observation']]);
  await publish('second', second.response);
  const deliveryId = newDeliveryId();
  await deliveryStore(repo, env).save({ ...scope, ref: git('symbolic-ref', 'HEAD').toString().trim(), context: author,
    id: deliveryId, state: 'NEEDS_FIX', runId: 'second' });
  const evidence = [{ path: 'app.js', line: 1, quote: 'register(app)' }];
  const { receipt } = cli(['dispute', deliveryId, finding_id, '--evidence', '-'], {
    observation: 'The current entry invokes register', counterfact: 'Omitting registration would break the boot contract', evidence });
  const objection_answers = [{ objection_id: receipt.id, objection_hash: receipt.hash, status: 'overturned',
    checked_fact: 'Execution of the exported startup callback always calls register(app).', reason: 'No condition skips this invocation, disproving the claimed absent call.', evidence }];
  stageRunner.answer = { prior_checks, objection_answers };
  const conflict = await round('third', 'second');
  assert.equal(conflict.verdict.pass, false);
  assert.match(conflict.verdict.reasons.join(), /OBJECTION_CONFLICT/);
  assert.deepEqual(conflict.response.blockers, []);
  assert.equal(conflict.response.noProgress, second.response.noProgress);
  stageRunner.answer = { objection_answers, confirmed_findings: [{ ...original, title: 'duplicate handlers', observed_behavior: 'called twice' }] };
  const independent = await round('third', 'second');
  assert.equal(independent.verdict.pass, false);
  assert.deepEqual(independent.response.blockers.map(b => b.observed), ['called twice']);
  assert.equal(independent.response.history[0].status, 'overturned');
  stageRunner.answer = { objection_answers };
  const settled = await round('fourth', 'second');
  assert.equal(settled.verdict.pass, true);
  assert.equal(settled.response.history[0].status, 'overturned');
  assert.deepEqual(settled.response.pendingRechecks, []);
  assert.equal((await round('fourth', 'second')).journal.hit, true);
});

test('Given a clone of a disputed finding, When a live recheck contradicts an overturn, Then require a consistent answer before passing both addresses', async t => {
  const { repo, env, scope, review, stageRunner, cli, git } = await fixture(t);
  const author = { task_id: 'startup', delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  const round = (id, previous_run_id) => review({ preparedContext: { scope, id, contextDigest: id, context: { ...author, previous_run_id } } });
  const publish = async (runId, response) => (await prepareResponse({ repo, env, runId, response, reportPath: null })).publish();
  const defect = { title: 'missing registration', file_path: 'app.js', line_start: 1, trigger_scenario: 'boot server',
    expected_behavior: 'wire handler', observed_behavior: 'handler never registered', impact: 'service unavailable' };
  const a = { ...defect, candidate_id: 'a', priority: 'P2' };
  stageRunner.answer = { confirmed_findings: [a] };
  const first = await round('round-1');
  assert.equal(first.verdict.pass, false);
  const original = first.response.blockers[0];
  await publish('round-1', first.response);
  // Priority changes the occurrence address without changing the defect or its trigger.
  stageRunner.answer = { confirmed_findings: [a, { ...defect, candidate_id: 'b', priority: 'P1' }] };
  const second = await round('round-2', 'round-1');
  assert.equal(second.verdict.pass, false);
  const clone = second.response.blockers.find(item => item.id !== original.id);
  assert.ok(clone);
  assert.equal(second.response.blockers.length, 2);
  assert.equal(second.response.noProgress, 1);
  await publish('round-2', second.response);
  const deliveryId = newDeliveryId();
  await deliveryStore(repo, env).save({ ...scope, ref: git('symbolic-ref', 'HEAD').toString().trim(), context: author,
    id: deliveryId, state: 'NEEDS_FIX', runId: 'round-2' });
  const evidence = [{ path: 'app.js', line: 1, quote: 'register(app)' }];
  const dispute = cli(['dispute', deliveryId, original.id, '--evidence', '-'], {
    observation: 'The current entry invokes register', counterfact: 'Omitting registration would break the boot contract', evidence });
  assert.equal(dispute.state, 'RECEIVED');
  const objection_answers = [{ objection_id: dispute.receipt.id, objection_hash: dispute.receipt.hash, status: 'overturned',
    checked_fact: 'Execution of the exported startup callback always calls register(app).',
    reason: 'No condition skips this invocation, disproving the claimed absent call.', evidence }];
  stageRunner.answer = { objection_answers, prior_checks: [{ finding_id: clone.id, status: 'still_present', evidence: 'app.js:1 register(app)' }] };
  const conflict = await round('third', 'round-2');
  assert.equal(conflict.verdict.pass, false);
  assert.match(conflict.verdict.reasons.join(), /OBJECTION_CONFLICT/);
  assert.doesNotMatch(conflict.verdict.reasons.join(), /OBJECTION_UPHELD/);
  assert.deepEqual(conflict.response.pendingRechecks.map(row => row.id), [clone.id]);
  assert.deepEqual(conflict.response.actions, ['RESUME']);
  stageRunner.answer = { objection_answers };
  const settled = await round('fourth', 'round-2');
  assert.equal(settled.verdict.pass, true, settled.verdict.reasons.join());
  assert.doesNotMatch(settled.verdict.reasons.join(), /OBJECTION_UPHELD/);
  assert.deepEqual(settled.response.blockers, []);
  assert.deepEqual(settled.response.history.map(row => row.id).sort(), [clone.id, original.id].sort());
  assert.ok(settled.response.history.every(row => row.status === 'overturned' && row.evidence === dispute.receipt.hash));
  assert.equal(settled.response.stopAutomatic, false);
  assert.equal((await round('fourth', 'round-2')).journal.hit, true);
});

test('Given a disputed BLOCK, When the verifier ignores it and synthesis passes, Then the decision is refused and only the answered retry may proceed', async t => {
  const { repo, env, review, calls, cli, stageRunner, git, scope } = await fixture(t);
  stageRunner.answer = { confirmed_findings: [{ candidate_id: 'a', title: 'missing registration', file_path: 'app.js', trigger_scenario: 'boot server', expected_behavior: 'wire handler', observed_behavior: 'handler never registered', impact: 'service unavailable' }] };
  const first = await review();
  assert.equal(first.verdict.pass, false);
  const blocker = first.response.blockers[0];
  assert.equal(blocker.observed, 'handler never registered');
  const runId = 'original';
  (await prepareResponse({ repo, env, runId, response: first.response, reportPath: 'original.md' })).publish();
  assert.equal(cli(['result', runId]).blockers[0].id, blocker.id);
  const evidence = [{ path: 'app.js', line: 1, quote: 'register(app)' }];
  const deliveryId = newDeliveryId();
  await deliveryStore(repo, env).save({ ...scope, ref: git('symbolic-ref', 'HEAD').toString().trim(), context: { task_id: first.response.taskId },
    id: deliveryId, state: 'NEEDS_FIX', runId });
  const dispute = cli(['dispute', deliveryId, blocker.id, '--evidence', '-'], { observation: 'The current entry invokes register', counterfact: 'Omitting registration would break the boot contract', evidence });
  assert.equal(dispute.state, 'RECEIVED');
  assert.equal(dispute.deliveryId, deliveryId);
  const { receipt } = dispute;
  const start = calls.length;
  stageRunner.answer = {};
  const ignored = await review();
  assert.equal(ignored.verdict.pass, false);
  assert.match(ignored.verdict.reasons.join(), /OBJECTION_MISSING/);
  const task = calls.slice(start).find(c => c.name === 'FindingVerifier').task;
  for (const term of [receipt.hash, 'handler never registered', 'Omitting registration', 'register(app)']) assert.ok(task.includes(term), term);
  const answer = { objection_id: receipt.id, objection_hash: receipt.hash, status: 'overturned', checked_fact: 'Execution of the exported startup callback always calls register(app).', reason: 'No condition skips this invocation, disproving the claimed absent call.', evidence };
  stageRunner.answer = { objection_answers: [answer, { ...answer, objection_id: 'invented' }] };
  const unexpected = await review();
  assert.equal(unexpected.verdict.pass, false);
  assert.match(unexpected.text, /Unexpected answer: .*invented/);
  stageRunner.answer = { objection_answers: [answer] };
  const settled = await review();
  assert.equal(settled.verdict.pass, true, settled.verdict.reasons.join());
  assert.match(settled.text, /No condition skips/);
  assert.ok(calls.filter(c => c.name === 'Synthesis').at(-1).task.includes(answer.checked_fact));
  assert.equal((await review()).journal.hit, true);
  const root = env.OMP_REVIEW_KIT_JOURNAL_DIR;
  const { key } = settled.journal;
  const stored = await readJournal(root, key);
  for (const patch of [{ checked_fact: 'Acknowledged' }, { objection_hash: 'stale' }, { status: 'upheld' }, { evidence: [{ ...evidence[0], line: 42 }] }]) {
    const corrupt = structuredClone(stored);
    Object.assign(corrupt.response.objections[0].answers[0], patch);
    await writeJournal(root, key, corrupt);
    stageRunner.answer = {};
    const rejected = await review();
    assert.equal(rejected.journal.hit, false, JSON.stringify(patch));
    assert.equal(rejected.verdict.pass, false);
    assert.match(rejected.verdict.reasons.join(), /OBJECTION_MISSING/);
  }
});

test('Given a real staged scope and prepared author context, When the native host publishes BLOCK, Then the CLI reads that exact private response and the same BLOCK replays', async t => {
  const { repo, env, scope, cli, stageRunner, calls } = await fixture(t);
  const { id } = await requestCommitContext({ scope, env });
  const context = { task_id: 'startup', delivery: 'complete', intent: { status: 'unknown', reason: 'task source unavailable' } };
  const state = await submitCommitContext({ repo, env, id, context });
  const prepared = cli(['preflight']);
  assert.equal(prepared.context.checked, true);
  assert.equal(prepared.coveragePlan.evidence, 'unproven');
  assert.deepEqual(prepared.actions, []);
  stageRunner.answer = { confirmed_findings: [{ title: 'server registration missing', file_path: 'app.js', trigger_scenario: 'boot', observed_behavior: 'no registration', expected_behavior: 'start', impact: 'server unavailable' }] };
  const run = async () => {
    let log = '';
    const exit = await host([repo, id, state.requestDigest, state.contextDigest], {
      env, stderr: { write: msg => { log += msg; } }, stdout: { write() {} },
      runReview: options => runNativeReview({ ...options, stageRunner }),
    });
    assert.equal(exit, 1);
    assert.match(log, /review: actions FIX_CODE, DISPUTE/);
    const result = cli(['result', log.match(/^review: result (\S+)$/m)[1]]);
    assert.equal(result.taskId, 'startup');
    assert.equal(result.blockers[0].observed, 'no registration');
    assert.equal(result.treeOid, scope.treeOid);
    assert.ok(result.reportPath);
    return result;
  };
  const blocked = await run();
  const count = calls.length;
  env.OMP_REVIEW_KIT_JOURNAL = 'off'; // not a new factual input to a commit
  const replay = await run();
  assert.equal(calls.length, count);
  assert.equal(replay.blockers[0].id, blocked.blockers[0].id);
  assert.notEqual(replay.runId, blocked.runId);
  const latest = JSON.parse(execFileSync(process.execPath, [path.join(kitRoot, 'scripts/review-runs.mjs'), '--status', '--json', '--repo', repo], { cwd: repo, env, encoding: 'utf8' }));
  assert.equal(latest[0].runId, replay.runId);
  assert.equal(latest[0].nextAction, 'FIX_CODE');
  assert.equal(cli(['analytics']).byReuse.replay.blocked, 1);
});

test('Given a prior finding, When a verifier cites an absent line, Then a claimed fix is unverified and a new confirmed regression stays actionable', async t => {
  const { repo, env, scope, review, stageRunner } = await fixture(t);
  const task_id = 'startup';
  const author = { task_id, delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  const runId = 'boot-block';
  stageRunner.answer = { confirmed_findings: [{ title: 'bad wiring', file_path: 'app.js', trigger_scenario: 'boot server', observed_behavior: 'unregistered' }] };
  const first = await review({ preparedContext: { scope, context: author, id: 'one', contextDigest: 'a' } });
  const finding_id = first.response.blockers[0].id;
  (await prepareResponse({ repo, env, runId, response: first.response, reportPath: 'r.md' })).publish();
  const context = { ...author, previous_run_id: runId };
  stageRunner.answer = { prior_checks: [{ finding_id, status: 'fixed', evidence: 'app.js:99 fixed now' }],
    confirmed_findings: [{ title: 'double registration', file_path: 'app.js', trigger_scenario: 'boot server', observed_behavior: 'duplicate routes', introduced_by_fix_of: finding_id }] };
  const second = await review({ preparedContext: { scope, context, id: 'two', contextDigest: 'b' } });
  assert.equal(second.verdict.pass, false);
  assert.equal(second.response.history[0].status, 'not_rechecked');
  assert.equal(second.response.blockers[0].status, 'introduced_by_fix');
  stageRunner.answer = { prior_checks: [{ finding_id, status: 'overturned', evidence: 'app.js:1 trust me' }] };
  const forged = await review({ preparedContext: { scope, context, id: 'three', contextDigest: 'forged' } });
  assert.equal(forged.response.history[0].status, 'not_rechecked');
  assert.equal(forged.response.pendingRechecks[0].id, finding_id);
});

test('Given an executor failure before synthesis, When the author requests the result, Then a procedural response explains what did not run', async t => {
  const { repo, scope, env, cli } = await fixture(t);
  const { id } = await requestCommitContext({ scope, env });
  const context = { task_id: 'uncertain', delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  const state = await submitCommitContext({ repo, env, id, context });
  let log = '';
  const exit = await host([repo, id, state.requestDigest, state.contextDigest], {
    env, stderr: { write: msg => { log += msg; } }, stdout: { write() {} },
    runReview: async () => { throw new Error('incomplete execution'); },
  });
  assert.equal(exit, 1);
  assert.match(log, /^review: result \S+$/m);
  const result = cli(['result', log.match(/^review: result (\S+)$/m)[1]]);
  assert.equal(result.verdict, 'BLOCK');
  assert.equal(result.verdictClass, 'PROCEDURAL');
  assert.deepEqual(result.actions, ['RESUME']);
  assert.equal(result.treeOid, scope.treeOid);
  assert.equal(result.reportPath, null);
  assert.match(result.notChecked.join(), /incomplete execution/);
});

test('Given prior blockers in a documentation round, When its planned verifier aborts, Then even a clean synthesis cannot approve', async t => {
  const { repo, env, review, stageRunner, git } = await fixture(t);
  git('restore', '--staged', '--', 'app.js');
  await writeFile(path.join(repo, 'README.md'), 'Startup wiring\n');
  git('add', 'README.md');
  const scope = await captureStagedScope({ repo, env });
  const task_id = 'docs';
  const runId = 'docs-block';
  const prior = { id: 'F-abcd', rule: 'coverage', observed: 'unguarded at startup' };
  const response = { taskId: task_id, verdict: 'BLOCK', blockers: [prior], unresolved: [] };
  (await prepareResponse({ repo, env, runId, response, reportPath: 'r.md' })).publish();
  const context = { task_id, previous_run_id: runId, delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  stageRunner.failure = { aborted: true, exitCode: 1 };
  const options = { preparedContext: { scope, context, id: 'docs', contextDigest: 'a' } };
  const interrupted = await review(options);
  assert.equal(interrupted.profile, 'spec-docs');
  assert.equal(interrupted.verdict.pass, false);
  assert.match(interrupted.verdict.reasons.join(), /review-finding-verifier/);
  stageRunner.failure = null;
  stageRunner.answer = { prior_checks: [{ finding_id: prior.id, status: 'still_present', evidence: 'README.md:1 startup' }] };
  const complete = await review(options);
  assert.equal(complete.verdict.pass, true, 'historical coverage is not a new blocking gap');
  assert.deepEqual(complete.response.blockers, []);
});

test('Given coverage preview, When a real review follows, Then preview has no verdict and only the matching Scout work is reused', async t => {
  const { review, calls, env } = await fixture(t);
  const preview = await review({ previewCoverage: true });
  assert.equal(preview.verdict, undefined);
  assert.deepEqual(preview.stages?.map(stage => stage.agent), ['review-context-scout']);
  assert.equal(preview.stages[0].data, undefined);
  assert.equal(preview.coveragePlan.evidence, 'unproven');
  assert.deepEqual(calls.map(c => c.name), ['ContextScout']);
  assert.match(calls[0].task, /Advisory checklist/);
  const decision = await review();
  assert.equal(decision.verdict.pass, true);
  assert.equal(calls.filter(c => c.name === 'ContextScout').length, 1);
  assert.ok(calls.some(c => c.name === 'FindingVerifier'));
  assert.ok(calls.some(c => c.name === 'Synthesis'));
  const root = env.OMP_REVIEW_KIT_JOURNAL_DIR;
  const { key } = decision.journal;
  const journal = await readJournal(root, key);
  await writeJournal(root, key, { ...journal, text: 'incomplete' });
  assert.equal((await review()).journal.hit, false, 'a PASS with a lost final marker is not a verdict');
});

test('Given a real prepared host preview, When Scout finishes, Then stdout is one JSON object with no verdict or report', async t => {
  const { repo, env, scope, stageRunner, calls } = await fixture(t);
  const { id } = await requestCommitContext({ scope, env });
  const context = { delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } };
  const state = await submitCommitContext({ repo, env, id, context });
  let out = '', log = '';
  const code = await host([repo, id, state.requestDigest, state.contextDigest, '--preview-coverage'], {
    env, stderr: { write: msg => { log += msg; } }, stdout: { write: msg => { out += msg; } },
    runReview: options => runNativeReview({ ...options, stageRunner }),
  });
  assert.equal(code, 0, log);
  const result = JSON.parse(out);
  assert.equal(result.preview, true);
  assert.equal(result.verdict, undefined);
  assert.deepEqual(result.scout.reviewed_paths, ['app.js']);
  assert.deepEqual(calls.map(c => c.name), ['ContextScout']);
  assert.doesNotMatch(log, /review: (?:PASS|report )/);
});
