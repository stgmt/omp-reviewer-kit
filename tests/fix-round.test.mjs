import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { planFixRound } from '../src/native/fix-round.mjs';
import { reviewResponse } from '../src/domain/review-response.mjs';

// Bare objects only: no worktree, index, remote, live reviewers or evidence waiver required.
async function fixture(t) {
  const repo = await mkdtemp(path.join(tmpdir(), 'kit-fix-round-'));
  t.after(() => rm(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
  git(['init', '--bare', '-q']);
  const tree = files => git(['mktree'], Object.entries(files).map(([file, body]) =>
    typeof body === 'string' ? `100644 blob ${git(['hash-object', '-w', '--stdin'], body)}\t${file}\n`
      : `040000 tree ${tree(body)}\t${file}\n`).join(''));
  const baseTreeOid = tree({});
  const headOid = 'a'.repeat(40);
  const source = { 'api.js': 'export function saveOrder(order) { return order.id; }\n', 'fix.js': 'throw Error();\n' };
  const context = { task_id: 'ticket', intent: { status: 'known' } };
  const identity = { repoIdentity: repo, kitVersion: '1', agentsDigest: 'a' };
  const snapshots = new Map();
  async function review(files, previous, overrides = {}) {
    const key = JSON.stringify(files);
    if (!snapshots.has(key)) {
      const treeOid = tree(files);
      snapshots.set(key, { treeOid, diff: Buffer.from(git(['diff', baseTreeOid, treeOid]) + '\n') });
    }
    const { treeOid, diff } = snapshots.get(key);
    const fixRound = await planFixRound({ repo, headOid, treeOid, baseTreeOid, identity, context, previous, diff,
      config: 'cfg', evidenceIdentity: 'base', receipts: [], changedPaths: Object.keys(files), ...overrides });
    return { taskId: 'ticket', repoIdentity: repo, verdict: 'BLOCK', verdictClass: 'FINDINGS', treeOid, headOid, fixRound, blockers: [{ id: 'F-1' }], unresolved: [], notChecked: [] };
  }
  return { review, source, repo, identity, context, headOid, tree, baseTreeOid, git };
}

test('Only verified evidence-only commits can bridge a correction, and their changed blobs still invalidate negative searches', async t => {
  const { repo, source, tree, git, context, identity } = await fixture(t);
  const { sha256 } = await import('../src/native/evidence/manifest.mjs');
  const revision = (records, parent, extra = {}) => {
    const manifest = { schema: 'review-evidence@1', provider: 'local', records: 'records.md', sha256: sha256(records), scope: ['**'] };
    const files = { ...extra, evidence: { 'manifest.json': JSON.stringify(manifest), 'records.md': records } };
    const baseTreeOid = tree(files);
    const headOid = git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false',
      'commit-tree', baseTreeOid, ...(parent ? ['-p', parent] : []), '-m', 'measure']);
    const treeOid = tree({ ...files, ...source });
    const diff = Buffer.from(git(['diff', '--no-ext-diff', baseTreeOid, treeOid]) + '\n');
    return { repo, headOid, baseTreeOid, treeOid, diff, changedPaths: Object.keys(source), context, identity,
      config: 'cfg', receipts: [], evidenceIdentity: `valid:${manifest.sha256}:${JSON.stringify(manifest)}` };
  };
  const blocked = async (input, previous) => ({ repoIdentity: identity.repoIdentity, taskId: context.task_id,
    headOid: input.headOid, treeOid: input.treeOid, verdict: 'BLOCK', verdictClass: 'FINDINGS', blockers: [{ rule: 'evidence' }],
    unresolved: [], notChecked: [], fixRound: await planFixRound({ ...input, previous }) });
  const base = revision('original');
  const previous = await blocked(base);
  const updated = revision('measured', base.headOid);
  const linked = await blocked(updated, previous);
  assert.equal(linked.fixRound.mode, 'differential');
  assert.deepEqual(linked.fixRound.changedPaths, ['evidence/manifest.json', 'evidence/records.md']);
  assert.deepEqual(linked.fixRound.reusedFacts, [{ path: 'api.js', symbol: 'saveOrder', references: [] }]);
  assert.equal(linked.fixRound.evidenceCommits, 1);
  assert.notEqual(linked.fixRound.inputs.base, previous.fixRound.inputs.base);
  assert.notEqual(linked.fixRound.inputs.evidence, previous.fixRound.inputs.evidence);
  assert.notEqual(linked.fixRound.receipt, previous.fixRound.receipt);
  const mention = revision('saveOrder is now measured', updated.headOid);
  const changed = await blocked(mention, linked);
  assert.equal(changed.fixRound.mode, 'differential');
  assert.deepEqual(changed.fixRound.reusedFacts, []);
  assert.deepEqual(changed.fixRound.facts[0].references, ['evidence/records.md']);
  assert.ok(changed.fixRound.invalidations.some(row => row.reason === 'negative_search_changed'));
  const code = revision('third', updated.headOid, { 'service.js': 'changed' });
  for (const input of [code, revision('fourth', code.headOid), { ...updated, receipts: ['dispute'] },
    { ...updated, evidenceIdentity: 'waived' }, { ...updated, baseTreeOid: base.baseTreeOid },
    { ...updated, context: { ...context, focus: ['other'] } }, { ...updated, config: 'changed' }]) {
    const { fixRound } = await blocked(input, previous);
    assert.equal(fixRound.mode, 'full');
    assert.deepEqual(fixRound.reusedFacts, []);
  }
});

test('Given no external saveOrder reference, a local fix reuses that search but a new consumer invalidates its absence', async t => {
  const { review, source } = await fixture(t);
  const first = await review(source);
  assert.deepEqual(first.fixRound.facts, [{ path: 'api.js', symbol: 'saveOrder', references: [] }]);
  const fixed = { ...source, 'fix.js': 'return true;\n' };
  const second = await review(fixed, first);
  assert.equal(second.fixRound.mode, 'differential');
  assert.deepEqual(second.fixRound.changedPaths, ['fix.js']);
  assert.deepEqual(second.fixRound.reusedFacts, first.fixRound.facts);
  const third = await review({ ...fixed, 'reader.js': 'saveOrder(order);\n' }, second);
  assert.deepEqual(third.fixRound.newPaths, ['reader.js']);
  assert.deepEqual(third.fixRound.reusedFacts, []);
  assert.ok(third.fixRound.invalidations.some(row => row.reason === 'negative_search_changed'));
  assert.deepEqual(third.fixRound.facts[0].references, ['reader.js']);
  const fourth = await review(fixed, third);
  assert.deepEqual(fourth.fixRound.removedPaths, ['reader.js']);
  assert.deepEqual(fourth.fixRound.reusedFacts, []);
  assert.deepEqual(fourth.fixRound.facts[0].references, []);
});

test('Given a proven search, changes to inputs, a stale consumer, incomplete reviews and a corrupt receipt cannot carry the fact', async t => {
  const { review, source, context } = await fixture(t);
  source['client.js'] = 'saveOrder(x);';
  const first = await review(source);
  const update = { ...source, 'client.js': 'if (x) saveOrder(x);' };
  const second = await review(update, first);
  assert.deepEqual(second.fixRound.reusedFacts, []);
  assert.ok(second.fixRound.invalidations.some(row => row.reason === 'consumer_changed'));
  const cases = [
    [{}, { verdict: 'PASS' }, 'prior_incomplete'], [{}, { notChecked: ['api.js'] }, 'prior_incomplete'],
    [{}, { unresolved: [{}] }, 'prior_incomplete'], [{}, { taskId: 'other' }, 'scope_mismatch'],
    [{}, { headOid: 'b'.repeat(40) }, 'base_changed'], [{ config: 'strict' }, {}, 'policy_changed'],
    [{ evidenceIdentity: 'changed' }, {}, 'evidence_changed'], [{ receipts: ['new objection'] }, {}, 'objections_changed'],
    [{ context: { ...context, intent: { status: 'unknown' } } }, {}, 'context_changed'],
    [{}, { fixRound: { ...first.fixRound, facts: [] } }, 'missing_proof'],
  ];
  for (const [options, patch, reason] of cases) {
    const { fixRound } = await review(source, { ...first, ...patch }, options);
    assert.equal(fixRound.mode, 'full');
    assert.equal(fixRound.invalidations[0].reason, reason);
    assert.deepEqual(fixRound.reusedFacts, []);
    if (!patch.taskId) assert.equal(fixRound.previousTreeOid, first.treeOid);
  }
});

test('Given a late finding, only a substantiated previous witness distinguishes a miss from an unknown origin or new scope', async t => {
  const { review, source, repo } = await fixture(t);
  const previous = await review(source);
  const current = await review({ ...source, 'fix.js': 'return true;', 'new.js': 'export const brand = true;' }, previous);
  const { attributeFindings } = await import('../src/native/fix-round.mjs');
  const witness = { path: 'api.js', line: 1, quote: 'return order.id;', reason: 'Existing null input already crashed when evaluating return order.id; before the unrelated fix.' };
  const finding = { file_path: 'api.js', line_start: 1, observed_behavior: 'throws on null', title: 'null input' };
  async function check(patch) {
    const confirmed = [{ rule: 'finding', item: { ...finding, ...patch } }];
    const attribution = await attributeFindings({ repo, confirmed, fixRound: current.fixRound, treeOid: current.treeOid });
    const response = reviewResponse({ confirmed, attribution, previous, verdict: { verdict: 'BLOCK', pass: false } });
    return response.blockers[0];
  }
  assert.equal((await check({ previous_witness: witness })).status, 'missed_previous_round');
  assert.equal((await check({ file_path: 'new.js' })).status, 'new_scope');
  assert.equal((await check({ file_path: 'new.js', line_start: 88 })).status, 'new');
  assert.equal((await check({ file_path: 'new.js', previous_witness: witness })).status, 'new');
  assert.equal((await check({ previous_witness: { ...witness, quote: 'order', reason: 'order was already here' }, observed_behavior: 'order was already here' })).status, 'new');
  assert.equal((await check({})).status, 'new');
  for (const patch of [{ line: 2 }, { quote: 'return other.id;' }, { reason: 'OK' }, { reason: 'return order.id;' }, { path: 'fix.js' }, { reason: 'This is a very old problem' }]) {
    assert.equal((await check({ previous_witness: { ...witness, ...patch } })).status, 'new');
  }
  assert.equal((await check({ file_path: 'fix.js', previous_witness: { path: 'fix.js', line: 1, quote: 'return true;', reason: 'Earlier return true; skipped the validation step' } })).status, 'new');
});

test('Given two linked frozen snapshots, native review shares a literal fact but still requires all mandatory tasks and blocks the late finding', async t => {
  const { runNativeReview } = await import('../src/native/native-review.mjs');
  const { prepareResponse } = await import('../src/infra/review-session.mjs');
  const { completed } = await import('./support/stage-fixtures.mjs');
  const { repo, source, tree, baseTreeOid, headOid } = await fixture(t);
  const parentDir = await mkdtemp(path.join(tmpdir(), 'kit-linked-run-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const env = { ...process.env };
  for (const name of ['JOURNAL','SESSIONS','RUNS','OBJECTIONS','REUSE_CACHE']) env[`OMP_REVIEW_KIT_${name}_DIR`] = path.join(parentDir, name);
  // This case proves the full linked round: literal-fact sharing and a late finding outside the
  // correction. The delta-scoped fix round has its own cases in tests/native-round.test.mjs.
  env.OMP_REVIEW_KIT_FIX_ROUND = 'off';
  const calls = [];
  async function run(files, prior) {
    const scope = { repo, treeOid: tree(files), headOid, baseTreeOid, paths: Object.keys(files), excludedPaths: [] };
    const context = { task_id: 'ticket', delivery: 'partial', intent: { status: 'unknown', reason: 'not supplied' }, previous_run_id: prior };
    const stageRunner = { async run(agent, name, task) {
      calls.push({ name, task });
      if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=BLOCK' }] } } };
      if (name === 'FindingVerifier') return { evidence: completed(agent, { confirmed_findings: [prior
        ? { file_path: 'api.js', line_start: 1, title: 'null order', observed_behavior: 'throws', previous_witness: { path: 'api.js', line: 1, quote: 'return order.id;', reason: 'Even before correction the null order crashes at return order.id; independently of the caller.' } }
        : { file_path: 'fix.js', line_start: 1, title: 'always throws', observed_behavior: 'throws' }] }) };
      return { evidence: completed(agent, name.startsWith('RiskHunter') ? { lane: name.slice(11), candidates: [] } : { reviewed_paths: scope.paths, relevant_consumers: [], test_harness: 'present' }) };
    } };
    return runNativeReview({ repo, parentDir, kitRoot: path.resolve(import.meta.dirname, '..'), env, stageRunner,
      preparedContext: { scope, context, id: scope.treeOid, contextDigest: 'a' }, loadEvidence: async () => ({ status: 'not-applicable' }) });
  }
  const first = await run(source);
  assert.equal(first.response.verdictClass, 'FINDINGS', first.verdict.reasons.join());
  (await prepareResponse({ repo, env, runId: 'original', response: first.response, reportPath: 'r.md' })).publish();
  calls.length = 0;
  const second = await run({ ...source, 'fix.js': 'export default true;' }, 'original');
  assert.equal(second.response.fixRound.mode, 'differential');
  assert.equal(second.response.fixRound.reusedFacts[0].symbol, 'saveOrder');
  assert.equal(second.response.blockers[0].status, 'missed_previous_round');
  assert.equal(second.verdict.pass, false);
  assert.equal(second.journal.hit, false);
  for (const name of ['ContextScout', 'RiskHunter-correctness', 'FindingVerifier', 'Synthesis']) assert.ok(calls.some(call => call.name === name), name);
  for (const { name, task } of calls.filter(call => call.name !== 'Synthesis')) {
    assert.match(task, /"symbol":"saveOrder"/, name);
    assert.match(task, /"reusedCount":1/, name);
  }
  assert.match(second.text, /Previous witness: api.js:1/);
  // Hold current snapshot, blocker list and submitted context fingerprint constant.
  // A different predecessor proof must not replay even an otherwise settled result.
  const alternate = { ...first.response, fixRound: { ...first.response.fixRound, receipt: 'broken' } };
  (await prepareResponse({ repo, env, runId: 'alternate', response: alternate, reportPath: 'r.md' })).publish();
  calls.length = 0;
  const third = await run({ ...source, 'fix.js': 'export default true;' }, 'alternate');
  assert.notEqual(third.journal.key, second.journal.key);
  assert.equal(third.journal.hit, false);
  assert.equal(third.response.fixRound.mode, 'full');
  assert.ok(calls.some(call => call.name === 'ContextScout'));
});

test('Given a consumer edit, deletion, addition and an unrelated fix, differential search equals cold search and reopens fewer paths', async t => {
  const { review, source } = await fixture(t);
  const files = { ...source, 'obj.js': 'obj.saveOrder(x)', 'client.js': 'saveOrder(data)', 'README': 'hello' };
  let previous = await review(files);
  for (const change of [{ 'README': 'save' }, { ':special.js': 'saveOrder(x)' }, { 'obj.js': 'saveOrder(y)' }, { 'client.js': null }, { 'api.js': 'export function saveOrder(order) { return order?.id; }' }]) {
    for (const [file, value] of Object.entries(change)) {
      if (value === null) delete files[file];
      else files[file] = value;
    }
    const next = await review(files, previous);
    const cold = await review(files);
    assert.deepEqual(next.fixRound.facts, cold.fixRound.facts);
    assert.equal(next.fixRound.facts.length, 1);
    if ('README' in change) {
      assert.deepEqual(next.fixRound.search, { fullPaths: 5, searchedPaths: 2 });
      assert.deepEqual(cold.fixRound.search, { fullPaths: 5, searchedPaths: 5 });
    }
    if (':special.js' in change) assert.ok(next.fixRound.facts[0].references.includes(':special.js'));
    if ('api.js' in change) assert.equal(next.fixRound.invalidations[0].reason, 'source_changed');
    previous = next;
  }
  const empty = await review({ 'empty.js': 'void 0;' }, previous);
  assert.ok(empty.fixRound.invalidations.some(row => row.reason === 'no_literal_queries'));
});
