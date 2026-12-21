import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateObjections, readObjections, submitObjection } from '../src/application/review-objections.mjs';
import { repoIdentity } from '../src/infra/repo-identity.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';

const finding = {
  id: 'correctness-1', rule: 'finding', source: 'verifier', paths: ['route.mjs'], priority: 'P1',
  expected: 'Reject null.', observed: 'Null reaches send.', trigger: 'A null request.',
  impact: 'send throws on null.', closingCheck: 'Show the guard before send.',
};
const ref = { path: 'route.mjs', line: 2, quote: 'if (input == null) return;' };
const objection = {
  observation: 'The finding assumes every request reaches send.',
  counterfact: 'An early return prevents null from reaching send.', evidence: [ref],
};

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'review-objections-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(dir, 'repo');
  await mkdir(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(dir, 'no-gitconfig');
  env.OMP_REVIEW_KIT_OBJECTIONS_DIR = path.join(dir, 'state');
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, windowsHide: true });
  git('init', '-q', '--initial-branch=main');
  const file = path.join(repo, ref.path);
  await writeFile(file, 'function route(input) {\n  if (input == null) return;\n  send(input);\n}\n');
  git('add', '--', ref.path);
  const scope = await captureStagedScope({ repo, env });
  await writeFile(file, 'function route(input) {\n  send(null);\n}\n');
  const source = {
    runId: 'run-42', repoIdentity: repoIdentity(repo), headOid: scope.headOid, treeOid: scope.treeOid,
    verdict: 'BLOCK', blockers: [finding], unresolved: [],
  };
  return { scope, env, source, findingId: finding.id, objection, git, repo };
}

test('a receipt identifies the complete original finding and argument without granting admission', async t => {
  const fx = await fixture(t);
  assert.deepEqual(await readObjections(fx), []);
  const receipt = await submitObjection(fx);
  assert.match(receipt.hash, /^[a-f0-9]{64}$/);
  assert.ok(receipt.id);
  assert.deepEqual(receipt, {
    id: receipt.id, hash: receipt.hash, runId: 'run-42', findingId: finding.id,
    repoIdentity: repoIdentity(fx.repo), headOid: null, treeOid: fx.scope.treeOid,
  });
  const reordered = { ...objection, evidence: [{ line: 2, quote: ref.quote, path: ref.path }] };
  assert.deepEqual(await submitObjection({ ...fx, objection: reordered }), receipt);
  const source = { ...fx.source, runId: 'other-replay', blockers: [{ ...finding, status: 'disputed' }] };
  assert.deepEqual(await submitObjection({ ...fx, source, objection: reordered }), receipt);
  assert.deepEqual(await readObjections(fx), [{ ...receipt, finding, ...objection }]);
});

test('an in-repository state root, including through a junction and missing suffix, is refused', async t => {
  const fx = await fixture(t);
  const alias = path.join(path.dirname(fx.repo), 'alias');
  await symlink(fx.repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const root of [fx.repo, alias]) {
    const env = { ...fx.env, OMP_REVIEW_KIT_OBJECTIONS_DIR: path.join(root, 'missing', 'state') };
    await assert.rejects(submitObjection({ ...fx, env }), /OBJECTION_STORE/);
    await assert.rejects(readObjections({ ...fx, env }), /OBJECTION_STORE/);
  }
  await assert.rejects(readdir(path.join(fx.repo, 'missing')), { code: 'ENOENT' });
});

test('changed operators and case are new arguments, not replayed receipts', async t => {
  const fx = await fixture(t);
  const ids = new Set();
  for (const counterfact of ['count < LIMIT', 'count <= LIMIT', 'count <= limit']) {
    ids.add((await submitObjection({ ...fx, objection: { ...objection, counterfact } })).id);
  }
  assert.equal(ids.size, 3);
  assert.equal((await readObjections(fx)).length, 3);
});

test('a broken or tampered record blocks reading the whole set and cannot be silently replaced', async t => {
  const fx = await fixture(t);
  const [receipt] = await Promise.all([
    submitObjection(fx), submitObjection({ ...fx, objection: { ...objection, counterfact: 'Null is excluded at entry.' } }),
  ]);
  const rows = await readObjections(fx);
  assert.equal(rows.length, 2);
  const row = rows.find(item => item.id === receipt.id);
  const root = fx.env.OMP_REVIEW_KIT_OBJECTIONS_DIR;
  const [repo] = await readdir(root);
  const [scope] = await readdir(path.join(root, repo));
  const file = path.join(root, repo, scope, `${receipt.id}.json`);
  for (const patch of [{ hash: '0'.repeat(64) }, { observation: 'rewritten' }, { finding: { ...finding, impact: 'none' } },
    { repoIdentity: 'foreign' }, { headOid: 'f'.repeat(40) }, { verdict: 'PASS' }, null]) {
    const bad = patch ? JSON.stringify({ ...row, ...patch }) : '{';
    await writeFile(file, bad);
    await assert.rejects(readObjections(fx), /OBJECTION_STORE/);
  }
  await assert.rejects(submitObjection(fx), /OBJECTION_STORE/);
  assert.equal(await readFile(file, 'utf8'), '{');
});

const answer = ({ id, hash }) => ({
  objection_id: id, objection_hash: hash, status: 'overturned',
  checked_fact: 'The equality guard returns for both null and undefined.',
  reason: 'Execution stops on line two, so the alleged exception at send is unreachable.',
  evidence: [ref, { path: ref.path, line: 3, quote: 'send(input)' }],
});

test('every ID needs exactly one current answer; uphold and unsettled still block with answers intact', async t => {
  const fx = await fixture(t);
  await submitObjection(fx);
  await submitObjection({ ...fx, objection: { ...objection, counterfact: 'Undefined is also guarded.' } });
  const objections = await readObjections(fx);
  const [first, second] = objections.map(answer);
  const evaluate = decisions => evaluateObjections({ ...fx, objections, decisions });
  const complete = [{ ...second, status: 'fixed' }, first];
  assert.deepEqual(await evaluate(complete), { answers: complete, reasons: [], validated: objections.map(row => ({
    findingId: row.findingId, status: complete.find(item => item.objection_id === row.id).status, receipt: row.hash })) });
  for (const [extra, expected] of [
    [[], 'MISSING'], [[second, second], 'DUPLICATE'], [[{ ...second, objection_hash: first.objection_hash }], 'STALE'],
    [[{ ...second, status: 'upheld' }], 'UPHELD'], [[{ ...second, status: 'unsettled' }], 'UNSETTLED'],
    [[second, { ...second, objection_id: 'invented' }], 'UNKNOWN'],
  ]) {
    const decisions = [first, ...extra];
    const result = await evaluate(decisions);
    assert.deepEqual(result.answers, decisions);
    assert.match(result.reasons.join('; '), new RegExp(`OBJECTION_${expected}:`));
  }
  assert.ok((await evaluate(undefined)).reasons.length);
  assert.ok((await evaluateObjections({ ...fx, objections: [{ ...objections[0], treeOid: '0'.repeat(40) }], decisions: [first] })).reasons.length);
});

test('truncated, echoed or fabricated decisions cannot discharge the original argument', async t => {
  const fx = await fixture(t);
  const receipt = await submitObjection(fx);
  const objections = await readObjections(fx);
  const valid = answer(receipt);
  for (const patch of [
    { truncated: true }, { reason: 'Execution stops…' }, { reason: 'OK' }, { status: 'accepted' },
    { checked_fact: `Neither ${ref.quote} nor the caller dispatches.`, reason: `Neither ${ref.quote} nor the caller dispatches.` },
    { checked_fact: 'There are multiple inputs available.', reason: 'The available information is sufficient for approval.' },
    { checked_fact: 'Acknowledged', reason: 'Thank you' },
    { checked_fact: 'All concerns have been carefully considered.', reason: 'The available information is sufficient for approval.' },
    { evidence: [{ ...ref, quote: '(' }] }, { evidence: [valid.evidence[1]] },
    { checked_fact: ' ' }, { checked_fact: valid.reason }, { checked_fact: ref.quote },
    { reason: ` ${objection.counterfact.toUpperCase()}!` }, { checked_fact: objection.observation },
    { reason: `${objection.observation} ${objection.counterfact}` }, { reason: 'overturned' },
    { reason: finding.observed }, { evidence: [] }, { evidence: [{ ...ref, quote: 'send(null);' }] },
    { evidence: [ref, { ...ref, line: 99 }] },
  ]) {
    const decisions = [{ ...valid, ...patch }];
    const result = await evaluateObjections({ ...fx, objections, decisions });
    assert.deepEqual(result.answers, decisions);
    assert.ok(result.reasons.length, JSON.stringify(patch));
  }
  fx.git('add', '--', ref.path);
  const result = await evaluateObjections({ ...fx, objections, decisions: [valid] });
  assert.deepEqual(result.reasons, [], 'a later index edit cannot change the frozen answer');
});

test('author data cannot replace the source or cite an unstaged line, binary or symlink as proof', async t => {
  const fx = await fixture(t);
  for (const patch of [
    { source: fx.source }, { finding }, { runId: 'other' }, { verdict: 'PASS' },
    { observation: '' }, { counterfact: '  ' }, { counterfact: objection.observation },
  ]) {
    await assert.rejects(submitObjection({ ...fx, objection: { ...objection, ...patch } }), /OBJECTION_INPUT/);
  }
  await writeFile(path.join(fx.repo, 'binary'), 'not text\0');
  fx.git('add', 'binary');
  const oid = fx.git('rev-parse', ':route.mjs').toString().trim();
  fx.git('update-index', '--add', '--cacheinfo', `120000,${oid},link`);
  const scope = await captureStagedScope(fx);
  const source = { ...fx.source, treeOid: scope.treeOid };
  for (const evidence of [
    [], [{ ...ref, quote: '(' }], [{ ...ref, source }], [{ ...ref, quote: ' ' }], [{ ...ref, line: 0 }], [{ ...ref, line: '2' }],
    [{ ...ref, path: '../route.mjs' }], [{ ...ref, path: 'link' }], [{ path: 'binary', line: 1, quote: 'not text' }],
    [{ ...ref, quote: 'send(null);' }], [ref, { ...ref, line: 3 }],
  ]) {
    await assert.rejects(submitObjection({ scope, env: fx.env, source, findingId: finding.id, objection: { ...objection, evidence } }), /OBJECTION_EVIDENCE/);
  }
  assert.deepEqual(await readObjections({ scope, env: fx.env }), []);
});

test('only an unambiguous BLOCK in the same repository, HEAD and tree accepts an objection', async t => {
  const fx = await fixture(t);
  await submitObjection(fx);
  for (const patch of [
    { verdict: 'PASS' }, { blockers: [finding, finding] }, { blockers: [], unresolved: [finding] },
    { runId: '' }, { repoIdentity: 'foreign' }, { treeOid: '0'.repeat(40) }, { headOid: '1'.repeat(40) },
  ]) {
    await assert.rejects(submitObjection({ ...fx, source: { ...fx.source, ...patch } }), /OBJECTION_SOURCE/);
  }
  await assert.rejects(submitObjection({ ...fx, findingId: 'other' }), /OBJECTION_SOURCE/);
  const other = await fixture(t);
  assert.equal(other.scope.treeOid, fx.scope.treeOid);
  assert.deepEqual(await readObjections({ ...fx, scope: other.scope }), []);
  await assert.rejects(submitObjection({ ...fx, scope: other.scope }), /OBJECTION_SOURCE/);
  fx.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'same tree, new HEAD');
  const next = await captureStagedScope(fx);
  assert.equal(next.treeOid, fx.scope.treeOid);
  assert.deepEqual(await readObjections({ ...fx, scope: next }), []);
  await assert.rejects(submitObjection({ ...fx, scope: next }), /OBJECTION_SOURCE/);
  fx.git('add', '--', ref.path);
  const changed = await captureStagedScope(fx);
  assert.notEqual(changed.treeOid, next.treeOid);
  assert.deepEqual(await readObjections({ ...fx, scope: changed }), []);
  await assert.rejects(submitObjection({ ...fx, scope: changed, source: { ...fx.source, headOid: next.headOid } }), /OBJECTION_SOURCE/);
});
