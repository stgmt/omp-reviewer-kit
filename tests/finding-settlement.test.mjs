import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { submitObjection } from '../src/application/review-objections.mjs';
import { settleFindings } from '../src/domain/finding-settlement.mjs';
import { reviewResponse } from '../src/domain/review-response.mjs';
import { loadResponse, prepareResponse } from '../src/infra/review-session.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { captureStagedScope, removeSnapshot } from '../src/native/snapshot.mjs';
import { verifierQuestions } from '../src/native/verifier-questions.mjs';
import { completed } from './support/stage-fixtures.mjs';

const scope = { repoIdentity: 'parser', treeOid: 'a'.repeat(40), headOid: 'b'.repeat(40) };
const original = { id: 'F-old', rule: 'finding', source: 'review-finding-verifier', paths: ['app.js'], line: 1,
  symbol: null, expected: 'wire handler', observed: 'handler never registered', trigger: 'boot server', impact: 'service unavailable' };
const clone = { ...original, id: 'F-copy', status: 'missed_previous_round' };
const objection = { ...scope, id: 'O-one', hash: 'c'.repeat(64), finding: original, findingId: original.id };
const answer = { findingId: original.id, status: 'overturned', receipt: objection.hash };

function decide({ prior = [original, clone], checks = [], validated = [answer], verifier = {}, objections = [objection], snapshot = scope } = {}) {
  const previous = { ...snapshot, blockers: prior, noProgress: 2 };
  const questions = verifierQuestions({ profile: 'full', prior, objections });
  const result = settleFindings({ previous, checks, validated, questions, verifier });
  const verdict = { pass: !result.reasons.length, reasons: result.reasons,
    causes: result.reasons.map(reason => ({ kind: reason.startsWith('OBJECTION_UPHELD:') ? 'finding' : 'stage-invalid', reason })) };
  return { ...result, response: reviewResponse({ previous, objections, verdict, ...result }) };
}

test('Given an old duplicate, when its one matching receipt is overturned, then both histories name the same proof', () => {
  const { reasons, response } = decide();
  assert.deepEqual(reasons, []);
  assert.deepEqual(response.history, [original, clone].map(({ id }) => ({ id, status: 'overturned', evidence: objection.hash })));
  assert.deepEqual(response.pendingRechecks, []);
  assert.deepEqual(response.blockers, []);
  assert.equal(response.noProgress, 0);
});

const live = { finding_id: clone.id, status: 'still_present', grounded: true, evidence: 'app.js:1 register(app)' };

test('Given edge.from and edge.to at one site, When only the former is overturned, Then the latter keeps its own address and proof', () => {
  for (const field of ['observed', 'expected', 'trigger', 'impact', 'symbol']) {
    const from = { ...original, [field]: 'validate edge.from against the registered nodes' };
    const to = { ...clone, [field]: 'validate edge.to against the registered nodes' };
    const { response } = decide({ prior: [from, to], objections: [{ ...objection, finding: from }], checks: [live] });
    assert.deepEqual(response.history, [{ id: from.id, status: 'overturned', evidence: objection.hash },
      { id: to.id, status: 'still_present', evidence: live.evidence }], field);
    assert.deepEqual(response.blockers.map(row => row.id), [to.id]);
  }
});

test('Given an old address without a separate legacy key, When matching an occurrence, Then require its exact cause key', () => {
  const prior = [original, { ...clone, legacyId: original.id }];
  assert.deepEqual(decide({ prior }).response.history.map(row => row.status), ['overturned', 'overturned']);
  for (const input of [{ prior: [original, { ...clone, legacyId: 'F-other' }] },
    { prior, objections: [{ ...objection, finding: null }] }, { prior, objections: [{ ...objection, finding: { ...original, legacyId: 'F-other' } }] }]) {
    const { response } = decide({ ...input, checks: [live] });
    assert.deepEqual(response.blockers.map(row => row.id), [clone.id]);
  }
});

test('Given a duplicate, when any fresh confirmation contradicts the receipt, then request a recheck instead of upholding the duplicate', () => {
  for (const input of [{ checks: [live] }, { verifier: { decisions: [{ candidate_id: clone.id, disposition: 'confirmed' }] } },
    { verifier: { confirmed_findings: [{ candidate_id: clone.id, file_path: 'app.js' }] } }]) {
    const { reasons, response } = decide(input);
    assert.match(reasons.join(), /^OBJECTION_CONFLICT: F-copy/);
    assert.deepEqual(response.pendingRechecks, [clone]);
    assert.deepEqual(response.actions, ['RESUME']);
  }
});

test('Given a still-present prior, when the duplicate proof is incomplete or ambiguous, then the original block survives', () => {
  for (const patch of [{ line: 2 }, { line: null }, { paths: ['other.js'] }, { paths: ['app.js', 'test.js'] },
    { symbol: 'other' }, { trigger: 'boot the server' }, { observed: 'handler registered' }, { expected: 'wire twice' },
    { impact: 'service slow' }, { relatedId: original.id }, { source: 'other' }]) {
    const { reasons } = decide({ prior: [original, { ...clone, ...patch }], checks: [live] });
    assert.match(reasons.join(), /^OBJECTION_UPHELD:/, JSON.stringify(patch));
  }
  for (const input of [{ validated: [] }, { validated: [{ ...answer, receipt: 'wrong' }] },
    { objections: [] }, { prior: [original, clone, { ...clone, id: 'F-third' }] },
    { snapshot: { ...scope, treeOid: 'd'.repeat(40) } }, { snapshot: { ...scope, headOid: null } },
    { objections: [objection, { ...objection, id: 'O-two', findingId: 'F-extra' }] }]) {
    const { reasons } = decide({ ...input, checks: [live] });
    assert.match(reasons.join(), /OBJECTION_UPHELD: prior finding still present: F-copy/);
  }
});

test('Given an accepted fixed answer with no live confirmation, Then both histories mark fixed and progress resets', () => {
  const fixed = { ...answer, status: 'fixed' };
  const { reasons, response } = decide({ validated: [fixed] });
  assert.deepEqual(reasons, []);
  assert.deepEqual(response.history, [original, clone].map(({ id }) => ({ id, status: 'fixed', evidence: objection.hash })));
  assert.deepEqual(response.pendingRechecks, []);
  assert.equal(response.noProgress, 0);
});

test('Given an accepted fixed answer contradicted by a fresh live confirmation, Then it is a conflict, not a settled finding', () => {
  const fixed = { ...answer, status: 'fixed' };
  const { reasons, response } = decide({ validated: [fixed], checks: [live] });
  assert.match(reasons.join(), /^OBJECTION_CONFLICT: F-copy/u);
  assert.ok(response.pendingRechecks.length >= 1);
});

test('Given three priors, when two settle, then an independent live issue still blocks', () => {
  const third = { ...clone, id: 'F-third', trigger: 'restart server' };
  const { reasons, response } = decide({ prior: [clone, third, original], checks: [{ ...live, finding_id: third.id }] });
  assert.deepEqual(reasons, ['OBJECTION_UPHELD: prior finding still present: F-third']);
  assert.deepEqual(response.blockers.map(item => item.id), [third.id]);
  assert.deepEqual(response.history.map(item => item.status), ['overturned', 'still_present', 'overturned']);
});

test('Given a disputed legacy pair, when a contradictory recheck is corrected, then the host can replay the proven settlement', async t => {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'kit-duplicate-'));
  t.after(() => removeSnapshot(parentDir));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|OMP_REVIEW_KIT_)/.test(key)));
  for (const name of ['JOURNAL', 'OBJECTIONS', 'RUNS', 'SESSIONS', 'REUSE_CACHE']) env[`OMP_REVIEW_KIT_${name}_DIR`] = path.join(parentDir, name);
  const git = (args, input) => execFileSync('git', args, { cwd: repo, env, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = git(['hash-object', '-w', '--stdin'], 'export const start = () => register(app);\n');
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},app.js`]);
  const frozen = await captureStagedScope({ repo, env });
  const publish = async (runId, response) => (await prepareResponse({ repo, env, runId, response, reportPath: null })).publish();
  await publish('legacy', { headOid: frozen.headOid, treeOid: frozen.treeOid, verdict: 'BLOCK', taskId: 'boot', blockers: [original, clone], unresolved: [] });
  const evidence = [{ path: 'app.js', line: 1, quote: 'register(app)' }];
  const receipt = await submitObjection({ scope: frozen, env, source: await loadResponse({ repo, env, runId: 'legacy' }), findingId: original.id,
    objection: { observation: 'The current entry invokes register', counterfact: 'Omitting registration would break the boot contract', evidence } });
  const data = { prior_checks: [live], objection_answers: [{ objection_id: receipt.id, objection_hash: receipt.hash, status: 'overturned',
    checked_fact: 'Execution of the exported startup callback always calls register(app).',
    reason: 'No condition skips this invocation, disproving the claimed absent call.', evidence }] };
  let calls = 0;
  const stageRunner = { async run(agent, name) {
    calls++;
    if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
    if (name === 'FindingVerifier') return { evidence: completed(agent, data) };
    return { evidence: completed(agent, name.startsWith('RiskHunter') ? { lane: name.slice(11), candidates: [] } : { test_harness: 'present', reviewed_paths: ['app.js'] }) };
  } };
  const review = id => runNativeReview({ repo, env, parentDir, kitRoot: path.resolve(import.meta.dirname, '..'), stageRunner,
    preparedContext: { scope: frozen, id, contextDigest: id, context: { task_id: 'boot', previous_run_id: id, delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' } } } });
  const first = await review('legacy');
  assert.equal(first.verdict.pass, false);
  assert.equal(first.response.verdictClass, 'PROCEDURAL');
  assert.deepEqual(first.response.pendingRechecks, [clone]);
  assert.deepEqual(first.response.blockers, []);
  await publish('conflict', first.response);
  data.prior_checks = [];
  const retry = await review('conflict');
  assert.equal(retry.verdict.pass, true, retry.verdict.reasons.join());
  assert.deepEqual(retry.response.history, [{ id: clone.id, status: 'overturned', evidence: receipt.hash }]);
  const before = calls;
  assert.equal((await review('conflict')).journal.hit, true);
  assert.equal(calls, before);
});
