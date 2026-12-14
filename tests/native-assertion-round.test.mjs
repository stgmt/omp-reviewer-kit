import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { countChangedAssertions, markLateObligations, runNativeReview } from '../src/native/native-review.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { sha256 } from '../src/native/evidence/manifest.mjs';
import { openAssertions, rememberAssertions, requireAssertions } from '../src/native/evidence/round.mjs';
import { assertionLedger, assertionSite } from '../src/domain/review-assertions.mjs';

import { completed } from './support/stage-fixtures.mjs';

test('A new obligation on unchanged test bytes is advisory; changed bytes or a known obligation still block', async t => {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'late-obligation-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = text => git(['hash-object', '-w', '--stdin'], text);
  const tree = rows => git(['mktree'], rows.join('\n') + '\n');
  const testBytes = 'assert.equal(row.writes, 0);\n';
  const previousTree = tree([`100644 blob ${blob(testBytes)}\tstart.test.js`, `100644 blob ${blob('v1\n')}\tcode.js`]);
  // Same test bytes, different code: the delivery already reviewed this test.
  const currentTree = tree([`100644 blob ${blob(testBytes)}\tstart.test.js`, `100644 blob ${blob('v2\n')}\tcode.js`]);
  const editedTree = tree([`100644 blob ${blob(testBytes + 'assert.equal(row.writes2, 0);\n')}\tstart.test.js`, `100644 blob ${blob('v2\n')}\tcode.js`]);
  const check = overrides => ({ id: 'E1', record_id: 'E-start-1', test_path: 'start.test.js', test_line: 1,
    test_name: 'restart', behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', unit: 'calls',
    value_type: 'number', expected: '0', observed: '', verdict: 'not_proven', ...overrides });
  const evidence = checks => ({ status: 'not_proven', checks, sections: [], provenance: 'base', baseSha: 'head' });
  const previous = { treeOid: previousTree, blockers: [{ id: 'F-known', rule: 'evidence' }], pendingRechecks: [] };
  const scope = { repo, treeOid: currentTree, headOid: 'head' };
  const late = await markLateObligations({ env: process.env, evidenceResult: evidence([check({ field: 'writes2' })]),
    previous, scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.equal(late.late?.length, 1, JSON.stringify(late.late));
  assert.deepEqual(late.checks, []);
  assert.equal(late.status, 'ok');
  const changedTest = await markLateObligations({ env: process.env, evidenceResult: evidence([check({ field: 'writes2' })]),
    previous, scope, snapshot: { treeOid: editedTree }, onProgress: () => {} });
  assert.equal(changedTest.late, undefined, 'edited test bytes keep the obligation blocking');
  assert.equal(changedTest.checks.length, 1);
  assert.equal(changedTest.status, 'not_proven');
  const editedCode = await markLateObligations({ env: process.env, evidenceResult: evidence([check({ field: 'writes2' })]),
    previous, scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.equal(editedCode.late.length, 1);
  const unknownTree = await markLateObligations({ env: process.env, evidenceResult: evidence([check({ field: 'writes2' })]),
    previous: { ...previous, treeOid: '0'.repeat(40) }, scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.equal(unknownTree.late, undefined, 'an unreadable previous tree never grants the advisory path');
});

test('Only stable identities can be late, and the assertion metric counts changed test sites only', async t => {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'late-stable-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = text => git(['hash-object', '-w', '--stdin'], text);
  const tree = rows => git(['mktree'], rows.join('\n') + '\n');
  const testBytes = 'assert.equal(row.writes, 0);\n';
  const previousTree = tree([`100644 blob ${blob(testBytes)}\tstart.test.js`]);
  const currentTree = tree([`100644 blob ${blob(testBytes)}\tstart.test.js`, `100644 blob ${blob('v2\n')}\tcode.js`]);
  const stable = { id: 'E1', record_id: 'E-start-1', test_path: 'start.test.js', test_line: 1, test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', unit: 'calls', value_type: 'number',
    expected: '0', observed: '', verdict: 'not_proven' };
  const evidence = checks => ({ status: 'not_proven', checks, sections: [], provenance: 'base', baseSha: 'head' });
  const scope = { repo, treeOid: currentTree, headOid: 'head' };
  const previousBlank = { treeOid: previousTree, blockers: [], pendingRechecks: [] };
  const first = await markLateObligations({ env: process.env, evidenceResult: evidence([stable]), previous: previousBlank,
    scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  const knownId = first.late[0].id;
  assert.match(knownId, /^F-[0-9a-f]{24}$/u);
  // The same measured obligation, already known to the delivery, keeps blocking.
  const known = await markLateObligations({ env: process.env, evidenceResult: evidence([stable]),
    previous: { ...previousBlank, blockers: [{ id: knownId, rule: 'evidence' }] }, scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.equal(known.late, undefined);
  assert.equal(known.checks.length, 1);
  // Two interchangeable checks share no stable identity: ambiguity is never advisory.
  const ambiguous = evidence([stable, { ...stable, id: 'E2' }]);
  const twins = await markLateObligations({ env: process.env, evidenceResult: ambiguous, previous: previousBlank,
    scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.equal(twins.late, undefined, 'an unstable identity cannot prove it is new');
  assert.equal(twins.checks.length, 2);
  // A duplicate last round carried a round-local id; the same identity appearing
  // once now must stay blocking instead of being mistaken for a new obligation.
  const beforeTwins = assertionLedger(ambiguous, scope);
  const onceAfterTwins = await markLateObligations({ env: process.env, evidenceResult: evidence([stable]),
    previous: { ...previousBlank, assertions: beforeTwins }, scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.equal(onceAfterTwins.late, undefined, 'a known identity stays blocking even when its id changes');
  assert.equal(onceAfterTwins.checks.length, 1);
  const dir = path.join(parentDir, 'snapshot');
  await mkdir(dir);
  await writeFile(path.join(dir, 'start.test.js'), [
    "import assert from 'node:assert/strict';", '', '// assert.equal(row.commented, 1);',
    'const helper = () => row.value;', testBytes.trimEnd(), 'assert.equal(row.writes2, 0);', 't.is(row.flag, true);', '',
  ].join('\n'));
  await writeFile(path.join(dir, 'helper.mjs'), 'assert.equal(row.other, 1);\n');
  assert.equal(await countChangedAssertions({ dir, paths: ['start.test.js'] }), 3, 'only assertion calls count');
  assert.equal(await countChangedAssertions({ dir, paths: ['helper.mjs', 'start.test.js'] }), 3, 'non-test files add nothing');
  assert.equal(await countChangedAssertions({ dir, paths: ['deleted.test.js'] }), 0, 'a deleted test adds nothing');
  // A check that passed in the previous round is not new when it later contradicts.
  const knownPassing = { ...stable };
  const passingRound = await markLateObligations({ env: process.env, evidenceResult: evidence([{ ...stable, verdict: 'ok' }]),
    previous: previousBlank, scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  const ledgerId = assertionLedger(passingRound, scope).entries[0].id;
  const contradicted = await markLateObligations({ env: process.env,
    evidenceResult: evidence([{ ...knownPassing, verdict: 'conflict', observed: '1' }]),
    previous: { ...previousBlank, assertions: { schema: 'review-assertions@1', entries: [{ id: ledgerId }] } },
    scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.equal(contradicted.late, undefined, 'a known identity that now contradicts still blocks');
  assert.equal(contradicted.checks.length, 1);
  assert.equal(contradicted.checks[0].verdict, 'conflict');
});

function recheckSite(dir, file) {
  const anchor = { path: file, site: assertionSite('assertCounts(row);'), known: { field: 'writes' } };
  return requireAssertions({ checks: [], status: 'ok' }, [{ id: 'prior', anchor, line: 42 }],
    { treeOid: 'tree', headOid: 'base', round: 2 }, dir);
}

function assertUnproven(result, file) {
  assert.equal(result.status, 'not_proven', file);
  assert.equal(result.checks.length, 1);
  const [{ id, test_path, test_line, verdict }] = result.checks;
  assert.deepEqual({ id, test_path, test_line, verdict },
    { id: 'prior', test_path: file, test_line: 42, verdict: 'not_proven' });
}

test('Linked assertions reject both lexical escapes and links outside the snapshot before reading bytes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'assertion-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const dir = path.join(root, 'work', 'snapshot');
  const outside = dir + '-other'; // Shares the prefix but not the directory boundary.
  await mkdir(dir, { recursive: true });
  await mkdir(outside);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(outside, path.join(dir, 'linked'), kind);
  // Without the lexical guard this out-of-tree name would pass realpath containment.
  await symlink(dir, path.join(root, 'return'), kind);
  for (const folder of [root, outside, dir]) await writeFile(path.join(folder, 'other.js'), 'assertOther(row);\n');

  // Observe actual IO, with an in-tree positive control and no substitute file contents.
  const reads = t.mock.method(fs, 'readFile');
  syncBuiltinESMExports();
  try {
    for (const file of ['../../other.js', '../../return/other.js', 'linked/other.js']) {
      assertUnproven(await recheckSite(dir, file), file);
      assert.equal(reads.mock.callCount(), 0, file);
    }
    assert.equal((await recheckSite(dir, 'other.js')).status, 'ok');
    assert.equal(reads.mock.callCount(), 1);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Linked assertions skip only missing files, not unreadable directories or malformed UTF-8', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'assertion-read-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  await mkdir(path.join(dir, 'directory.js'));
  await writeFile(path.join(dir, 'sibling.js'), 'assertCounts(row);\n');
  await writeFile(path.join(dir, 'invalid.js'), Buffer.from([0xc3, 0x28]));
  assert.deepEqual(await recheckSite(dir, 'missing.js'), { status: 'ok', checks: [] });
  for (const file of ['directory.js', 'invalid.js']) assertUnproven(await recheckSite(dir, file), file);
});

// Frozen Git trees only: no HEAD updates, index edits, or model calls.
test('Linked native evidence: a sibling observation cannot replace a surviving assertion', async t => {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'assertion-round-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = text => git(['hash-object', '-w', '--stdin'], text);
  const tree = rows => git(['mktree'], rows.join('\n') + '\n');
  const env = { ...process.env };
  for (const key of ['JOURNAL', 'SESSIONS', 'EVIDENCE_CACHE', 'REUSE_CACHE', 'OBJECTIONS']) env[`OMP_REVIEW_KIT_${key}_DIR`] = path.join(parentDir, key);
  const source = 'assert.equal(row.writes, 0);\nassert.equal(row.writes2, 0);\n';
  const check = { id: 'E1', record_id: 'E-start-1', test_path: 'start.test.js', test_line: 1, test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', unit: 'calls', value_type: 'number',
    expected: '0', observed: '', verdict: 'not_proven', reason: 'needs a sample' };
  const sibling = { ...check, field: 'writes2', test_line: 2 };
  async function review(id, prior, checks, assertions, code = source) {
    const records = '## Start\nBehavior: internal-test\n' + JSON.stringify({ scenario: 'cold', unit: 'calls', test_name: 'restart', outcome: 'PASS', assertions }) + '\n';
    const manifest = { schema: 'review-evidence@1', scope: ['**'], records: 'records.md', sha256: sha256(records), source: 'human' };
    const dir = tree([`100644 blob ${blob(JSON.stringify(manifest))}\tmanifest.json`, `100644 blob ${blob(records)}\trecords.md`]);
    const base = `040000 tree ${dir}\tevidence`;
    const headOid = tree([base]);
    const treeOid = tree([base, `100644 blob ${blob(code)}\tstart.test.js`]);
    const scope = { repo, headOid, baseTreeOid: headOid, treeOid, paths: ['start.test.js'], excludedPaths: [] };
    const preparedContext = { id, contextDigest: id, scope, context: { task_id: 'start', intent: { status: 'unknown', reason: 'fixture' }, previous_run_id: prior, evidence_ids: [] } };
    let prompt;
    const stageRunner = { async run(agent, name, task) {
      if (name === 'Evidence') { prompt = task; return { evidence: completed(agent, { status: 'not_proven', checks }) }; }
      if (name === 'FindingVerifier' && prior) return { evidence: completed(agent, {
        prior_checks: [{ finding_id: required, status: 'fixed', evidence: 'start.test.js:1 looks fixed' }],
      }) };
      if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
      return { evidence: completed(agent, name.startsWith('RiskHunter') ? { lane: name.slice(11), candidates: [] } : { test_harness: 'present', reviewed_paths: scope.paths, relevant_consumers: [] }) };
    } };
    const result = await runNativeReview({ repo, parentDir, kitRoot: path.resolve(import.meta.dirname, '..'), env, preparedContext, stageRunner });
    (await prepareResponse({ repo, env, runId: id, response: result.response })).publish();
    return { ...result, prompt };
  }
  const first = await review('first', null, [check], {});
  assert.equal(first.verdict.pass, false);
  const required = first.response.blockers[0].id;
  const interrupted = await review('interrupted', 'first', [], { writes2: 0 });
  assert.equal(interrupted.verdict.pass, false);
  assert.equal(interrupted.response.history.find(row => row.id === required).status, 'not_rechecked');
  const unrelated = await review('unrelated', null, [sibling], { writes2: 0 });
  assert.equal(unrelated.verdict.pass, true);
  // The sibling is unmeasured here: it is a new obligation on test bytes this
  // delivery already reviewed, so it must be advisory rather than a blocker.
  const next = await review('next', 'interrupted', [sibling], {});
  assert.equal(next.evidenceCache.hit, false, 'a different set of requirements changes the question');
  assert.equal(next.verdict.pass, false, 'writes is still missing');
  assert.equal(next.response.blockers[0].id, required);
  assert.ok(next.prompt.includes(required));
  // The sibling is a new obligation on test bytes this delivery already reviewed:
  // it must travel as an advisory late item, not as a second blocker.
  assert.equal(next.response.late.length, 1, JSON.stringify(next.response.late));
  assert.equal(next.response.late[0].measurement.field, sibling.field);
  assert.equal(next.response.blockers.some(row => row.measurement?.field === sibling.field), false);
  assert.equal(unrelated.response.late.length, 0, 'without a linked round nothing is late');
  const moved = await review('moved', 'next', [{ ...sibling, test_line: 3 }], { writes2: 0 }, '\n' + source);
  assert.equal(moved.verdict.pass, false);
  assert.equal(moved.response.blockers[0].id, required);
  const duplicates = await review('duplicates', 'moved', [check, { ...check, id: 'E2' }], { writes: 0 });
  assert.equal(duplicates.verdict.pass, false, 'two interchangeable responses cannot prove one site');
  const fixed = await review('fixed', 'duplicates', [check], { writes: 0, writes2: 0 });
  assert.equal(fixed.verdict.pass, true, fixed.verdict.reasons.join());
  assert.equal(fixed.response.history.find(row => row.id === required).status, 'fixed');
  const removed = await review('removed', 'next', [{ ...sibling, test_line: 1 }], { writes2: 0 }, source.split('\n')[1]);
  assert.equal(removed.verdict.pass, true, removed.verdict.reasons.join());
});

test('Incomplete prior assertions need distinct fresh proofs at a surviving site, never just a matching line', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'assertion-site-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const scope = { treeOid: 'tree', headOid: 'base', round: 1 };
  const row = { test_path: 'file.js', test_line: 1, assertion: 'assertCounts(row);', test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', value_type: 'number', expected: '0', verdict: 'not_proven' };
  await writeFile(path.join(dir, row.test_path), row.assertion);
  function required(checks, carried = []) {
    const assertions = assertionLedger({ checks }, { ...scope, round: carried.length + 1 });
    const pendingRechecks = carried.map(({ id }) => ({ id, rule: 'evidence' }));
    const response = { assertions, blockers: [...pendingRechecks, ...assertions.entries.map(({ id }) => ({ id, rule: 'evidence' }))], pendingRechecks };
    rememberAssertions(response, carried, checks);
    return openAssertions(response);
  }
  const proof = { ...row, unit: 'calls', record_id: 'sample', verdict: 'ok', observed: '0', deterministic: 'exact observation writes' };
  const recheck = (prior, current) => requireAssertions({ checks: [current], provenance: 'base', baseSha: 'base', status: 'ok' }, required(prior), scope, dir);
  assert.equal(required([row], required([row])).length, 1, 'a repeated gap is not a second assertion');
  assert.equal((await recheck([row, row], proof)).status, 'not_proven');
  assert.equal((await recheck([row], { ...proof, field: 'writes2', deterministic: 'exact observation writes2' })).status, 'not_proven');
  assert.equal((await recheck([row], proof)).status, 'ok');
  await writeFile(path.join(dir, row.test_path), 'assertOther(row);');
  assert.equal((await recheck([row], { ...proof, assertion: 'assertOther(row);' })).status, 'ok');
});
