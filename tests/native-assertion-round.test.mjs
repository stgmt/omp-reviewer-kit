import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { countChangedAssertions, markLateObligations, runNativeReview } from '../src/native/native-review.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { parseRecordSections, sha256 } from '../src/native/evidence/manifest.mjs';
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

  // Full knew writes=A. A successful old observation cannot settle its contradiction.
  const baseline = assertionLedger(evidence([check({ verdict: 'ok', observed: '0' })]), { ...scope, treeOid: previousTree });
  const full = { ...previous, assertions: baseline };
  const both = evidence([check({ verdict: 'conflict', observed: '1' }), check({ id: 'E2', field: 'writes2' })]);
  for (const treeOid of [currentTree, editedTree]) {
    const classify = source => markLateObligations({ env: process.env, evidenceResult: structuredClone(both),
      previous: source, scope: { ...scope, treeOid }, snapshot: { treeOid }, onProgress: () => {} });
    const direct = await classify(full);
    const afterDelta = await classify({ treeOid, assertions: { entries: [] }, evidenceBaseline: {
      treeOid: previousTree, entries: baseline.entries.map(({ id, identity, anchor }) => ({ id, identity, anchor })),
    } });
    assert.deepEqual(afterDelta, direct);
    assert.deepEqual(afterDelta.checks.map(row => row.field), treeOid === editedTree ? ['writes', 'writes2'] : ['writes']);
    assert.deepEqual((afterDelta.late ?? []).map(row => row.field), treeOid === editedTree ? [] : ['writes2']);
  }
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
  const afterFix = await markLateObligations({ env: process.env,
    evidenceResult: evidence([{ ...knownPassing, verdict: 'conflict', observed: '1' }]),
    previous: { treeOid: currentTree, assertions: { entries: [] }, evidenceBaseline: { treeOid: previousBlank.treeOid, entries: [{ id: ledgerId }] } },
    scope, snapshot: { treeOid: currentTree }, onProgress: () => {} });
  assert.deepEqual(afterFix.checks, contradicted.checks);
  assert.equal(afterFix.late, undefined);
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

test('A carried obligation the model does not re-answer is settled deterministically from the base rows', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'assertion-deterministic-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const scope = { treeOid: 'tree', headOid: 'base', round: 1 };
  const row = { test_path: 'file.js', test_line: 1, assertion: 'assertCounts(row);', test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', value_type: 'number', expected: '0', unit: '1', verdict: 'not_proven' };
  await writeFile(path.join(dir, row.test_path), row.assertion + '\n');
  const requiredFor = checks => {
    const assertions = assertionLedger({ checks }, { ...scope, round: 2 });
    const response = { assertions, blockers: assertions.entries.map(({ id }) => ({ id, rule: 'evidence' })), pendingRechecks: [] };
    return openAssertions(response);
  };
  const required = requiredFor([row]);
  assert.equal(required.length, 1, JSON.stringify(required));
  const recordsWith = writes => ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'cold', unit: 'file.js:1', test_name: 'restart', outcome: 'PASS', assertions: { writes } })].join('\n');
  const emptyEvidence = { checks: [], provenance: 'base', baseSha: 'base', status: 'ok' };
  // The model emitted nothing for the carried obligation; the base row settles it.
  const records = recordsWith(0);
  const settled = await requireAssertions(emptyEvidence, required, scope, dir, { sections: parseRecordSections(records), records });
  assert.equal(settled.status, 'ok', JSON.stringify(settled.checks));
  assert.equal(settled.checks[0].verdict, 'ok');
  assert.equal(settled.checks[0].deterministic, 'exact observation writes');
  const ledger = assertionLedger(settled, { ...scope, round: 2 });
  assert.equal(ledger.entries[0].verified, true, JSON.stringify(ledger.entries[0]));
  assert.equal(ledger.entries[0].id, required[0].id, 'the deterministic answer keeps the obligation identity');
  // A row that measured something else is a contradiction, not a proof.
  const other = recordsWith(3);
  const conflicted = await requireAssertions(emptyEvidence, required, scope, dir, { sections: parseRecordSections(other), records: other });
  assert.equal(conflicted.checks[0].verdict, 'conflict');
  assert.equal(conflicted.checks[0].observed, '3');
  // An unrelated row leaves the obligation honestly unproven, with its own reason.
  const unrelated = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'warm', unit: 'file.js:1', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 } })].join('\n');
  const missing = await requireAssertions(emptyEvidence, required, scope, dir, { sections: parseRecordSections(unrelated), records: unrelated });
  assert.equal(missing.checks[0].verdict, 'not_proven');
  assert.match(missing.checks[0].reason, /no matching measurement/u);
  // A multi-field original question is not settled by measuring one of its fields.
  const multiRequired = requiredFor([row]);
  multiRequired[0].missingFields = ['writes', 'reads'];
  const multi = await requireAssertions(emptyEvidence, multiRequired, scope, dir, { sections: parseRecordSections(records), records });
  assert.equal(multi.checks[0].verdict, 'not_proven', JSON.stringify(multi.checks));
  assert.deepEqual(multi.checks[0].missing_fields, ['writes', 'reads']);
  // The stored blocker's extra missing fields travel with the carried obligation.
  const carried = openAssertions({
    assertions: assertionLedger({ checks: [row] }, { ...scope, round: 2 }),
    blockers: [{ id: required[0].id, rule: 'evidence', measurement: { missingFields: ['writes', 'reads'] } }],
    pendingRechecks: [],
  });
  assert.deepEqual(carried[0].missingFields, ['writes', 'reads']);
});

test('Two interchangeable verified answers for one anchored site still cannot be settled deterministically', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'assertion-ambiguous-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const scope = { treeOid: 'tree', headOid: 'base', round: 2 };
  await writeFile(path.join(dir, 'file.js'), 'assertCounts(row);\n');
  const anchor = { path: 'file.js', site: assertionSite('assertCounts(row);'),
    known: { test_name: 'restart', behavior_kind: 'internal-test', scenario: 'cold', field: 'writes',
      value_type: 'number', expected: '0', unit: 'calls' } };
  const required = [{ id: 'prior', anchor, line: 1 }];
  const proof = id => ({ id, test_path: 'file.js', test_line: 1, assertion: 'assertCounts(row);', test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', value_type: 'number', expected: '0', unit: 'calls',
    record_id: 'sample', verdict: 'ok', observed: '0', deterministic: 'exact observation writes' });
  const records = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'cold', unit: 'calls', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 } })].join('\n');
  const evidence = { checks: [proof('E1'), proof('E2')], provenance: 'base', baseSha: 'base', status: 'ok' };
  const settled = await requireAssertions(evidence, required, scope, dir, { sections: parseRecordSections(records), records });
  assert.equal(settled.status, 'not_proven', JSON.stringify(settled.checks));
  assert.ok(settled.checks.some(row => row.verdict === 'not_proven'), 'the duplicated answers leave a gap, not a deterministic ok');
});

test('Anchored obligations keep extra missing fields, and duplicates stay unsettled by the ambiguity guard alone', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'assertion-anchor-multi-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const scope = { treeOid: 'tree', headOid: 'base', round: 2 };
  await writeFile(path.join(dir, 'file.js'), 'assertCounts(row);\n');
  const records = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'cold', unit: 'calls', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 } })].join('\n');
  const base = { sections: parseRecordSections(records), records };
  const proof = id => ({ id, test_path: 'file.js', test_line: 1, assertion: 'assertCounts(row);', test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', value_type: 'number', expected: '0', unit: 'calls',
    record_id: 'sample', verdict: 'ok', observed: '0', deterministic: 'exact observation writes' });
  // Duplicated prior answers survive only as anchors whose known carries missing_fields as an
  // array. With a single-element array the multi-field guard cannot mask the ambiguity guard:
  // only the candidates exclusion keeps the duplicates from being settled deterministically.
  const priorRow = { test_path: 'file.js', test_line: 1, assertion: 'assertCounts(row);', test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', value_type: 'number', expected: '0', unit: 'calls',
    missing_fields: ['writes'], verdict: 'not_proven' };
  const assertions = assertionLedger({ checks: [priorRow, priorRow] }, { ...scope, round: 2 });
  const response = { assertions, blockers: assertions.entries.map(({ id }) => ({ id, rule: 'evidence' })), pendingRechecks: [] };
  rememberAssertions(response, [], [priorRow, priorRow]);
  const anchored = openAssertions(response);
  assert.equal(anchored.length, 2, 'each duplicated prior answer survives as its own anchored obligation');
  assert.deepEqual(anchored[0].anchor.known.missing_fields, ['writes']);
  const duplicated = await requireAssertions(
    { checks: [proof('E1'), proof('E2')], provenance: 'base', baseSha: 'base', status: 'ok' },
    anchored, scope, dir, base);
  assert.equal(duplicated.checks.some(row => anchored.some(item => item.id === row.id) && row.verdict === 'ok'), false,
    'duplicated answers are not settled deterministically: ' + JSON.stringify(duplicated.checks));
  assert.ok(anchored.every(item => duplicated.checks.some(row => row.id === item.id && row.verdict === 'not_proven')));
  // The known-equality match branch (no identity on the obligation): one verified answer whose
  // check omits missing_fields still matches the anchor that stored it as an array.
  const manualAnchor = { path: 'file.js', site: assertionSite('assertCounts(row);'),
    known: { test_name: 'restart', behavior_kind: 'internal-test', scenario: 'cold', field: 'writes',
      value_type: 'number', expected: '0', unit: 'calls', missing_fields: ['writes'] } };
  const matched = await requireAssertions(
    { checks: [proof('E1')], provenance: 'base', baseSha: 'base', status: 'ok' },
    [{ id: 'prior', anchor: manualAnchor, line: 1 }], scope, dir, base);
  assert.equal(matched.checks.length, 1, JSON.stringify(matched.checks));
  assert.equal(matched.checks[0].id, 'E1');
  // Anchor fallback gap (no structured base) preserves the extra missing field.
  const gapAnchor = { ...manualAnchor, known: { ...manualAnchor.known, missing_fields: ['writes', 'reads'] } };
  const gap = await requireAssertions({ checks: [], provenance: 'base', baseSha: 'base', status: 'ok' },
    [{ id: 'prior', anchor: gapAnchor, line: 1 }], scope, dir);
  assert.equal(gap.checks[0].verdict, 'not_proven');
  assert.deepEqual(gap.checks[0].missing_fields, ['writes', 'reads']);
  // Fact-path gap fallback (no base at all) preserves extras the same way.
  const fact = assertionLedger({ checks: [priorRow] }, { ...scope, round: 2 }).entries[0];
  const factRequired = [{ id: fact.id, identity: fact.identity, line: 1, missingFields: ['writes', 'reads'] }];
  const factGap = await requireAssertions({ checks: [], provenance: 'base', baseSha: 'base', status: 'ok' }, factRequired, scope, dir);
  assert.equal(factGap.checks[0].verdict, 'not_proven');
  assert.deepEqual(factGap.checks[0].missing_fields, ['writes', 'reads']);
  assert.match(factGap.checks[0].reason, /no exact recheck/u);
});

test('Linked native review settles a carried obligation the evidence stage omits, from the base rows', async t => {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'assertion-wiring-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = text => git(['hash-object', '-w', '--stdin'], text);
  const tree = rows => git(['mktree'], rows.join('\n') + '\n');
  const env = { ...process.env };
  for (const key of ['JOURNAL', 'SESSIONS', 'EVIDENCE_CACHE', 'REUSE_CACHE', 'OBJECTIONS']) env[`OMP_REVIEW_KIT_${key}_DIR`] = path.join(parentDir, key);
  const source = 'assert.equal(row.writes, 0);\nassert.equal(row.reads, 1);\n';
  const check = { id: 'E1', record_id: 'E-start-1', test_path: 'start.test.js', test_line: 1, test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'writes', unit: 'calls', value_type: 'number',
    expected: '0', observed: '', verdict: 'not_proven', reason: 'needs a sample' };
  const readsCheck = { id: 'E2', record_id: 'E-start-1', test_path: 'start.test.js', test_line: 2, test_name: 'restart',
    behavior_kind: 'internal-test', scenario: 'cold', field: 'reads', unit: 'calls', value_type: 'number',
    expected: '1', observed: '1', verdict: 'ok' };
  let requiredId = null;
  async function review(id, prior, checks, assertions) {
    const records = '## Start\nBehavior: internal-test\n' + JSON.stringify({ scenario: 'cold', unit: 'calls', test_name: 'restart', outcome: 'PASS', assertions }) + '\n';
    const manifest = { schema: 'review-evidence@1', scope: ['**'], records: 'records.md', sha256: sha256(records), source: 'human' };
    const dir = tree([`100644 blob ${blob(JSON.stringify(manifest))}\tmanifest.json`, `100644 blob ${blob(records)}\trecords.md`]);
    const headOid = tree([`040000 tree ${dir}\tevidence`]);
    const treeOid = tree([`040000 tree ${dir}\tevidence`, `100644 blob ${blob(source)}\tstart.test.js`]);
    const scope = { repo, headOid, baseTreeOid: headOid, treeOid, paths: ['start.test.js'], excludedPaths: [] };
    const preparedContext = { id, contextDigest: id, scope, context: { task_id: 'start', intent: { status: 'unknown', reason: 'fixture' }, previous_run_id: prior, evidence_ids: [] } };
    const stageRunner = { async run(agent, name) {
      if (name === 'Evidence') return { evidence: completed(agent, { status: checks[0]?.verdict === 'ok' ? 'ok' : 'not_proven', checks }) };
      if (name === 'FindingVerifier' && prior) return { evidence: completed(agent, {
        prior_checks: [{ finding_id: requiredId, status: 'fixed', evidence: 'start.test.js:1 looks fixed' }],
      }) };
      if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
      return { evidence: completed(agent, name.startsWith('RiskHunter') ? { lane: name.slice(11), candidates: [] } : { test_harness: 'present', reviewed_paths: scope.paths, relevant_consumers: [] }) };
    } };
    const result = await runNativeReview({ repo, parentDir, kitRoot: path.resolve(import.meta.dirname, '..'), env, preparedContext, stageRunner });
    (await prepareResponse({ repo, env, runId: id, response: result.response })).publish();
    return result;
  }
  const first = await review('det-1', null, [check], { reads: 1 });
  assert.equal(first.verdict.pass, false);
  requiredId = first.response.blockers[0].id;
  // The evidence stage answers the reads assertion but omits the carried writes obligation;
  // the base row for writes appeared in the new base revision.
  const second = await review('det-2', 'det-1', [readsCheck], { writes: 0, reads: 1 });
  assert.equal(second.verdict.pass, true, second.verdict.reasons.join('; '));
  assert.equal(second.response.blockers.some(row => String(row.observed).includes('no exact recheck')), false);
  assert.equal(second.response.history.find(row => row.id === requiredId)?.status, 'fixed');
});
