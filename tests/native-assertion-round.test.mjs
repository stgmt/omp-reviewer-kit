import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runNativeReview } from '../src/native/native-review.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { sha256 } from '../src/native/evidence/manifest.mjs';
import { openAssertions, rememberAssertions, requireAssertions } from '../src/native/evidence/round.mjs';
import { assertionLedger, assertionSite } from '../src/domain/review-assertions.mjs';

import { completed } from './support/stage-fixtures.mjs';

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
  const next = await review('next', 'interrupted', [sibling], { writes2: 0 });
  assert.equal(next.evidenceCache.hit, false, 'a different set of requirements changes the question');
  assert.equal(next.verdict.pass, false, 'the current sibling is proven but writes is still missing');
  assert.equal(next.response.blockers[0].id, required);
  assert.ok(next.prompt.includes(required));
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
