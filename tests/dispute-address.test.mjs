import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readObjections, submitObjection } from '../src/application/review-objections.mjs';
import { compactBlockers, reviewChecklist, reviewResponse } from '../src/domain/review-response.mjs';
import { repoIdentity } from '../src/infra/repo-identity.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';

const verdict = { pass: false, verdict: 'BLOCK', verdictClass: 'FINDINGS' };
const guard = 'if (input === null) return;';
const objection = {
  observation: 'The null case reaches the unsafe send.',
  counterfact: 'The guard returns before send on null.',
  evidence: [{ path: 'route.mjs', line: 2, quote: guard }],
};

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dispute-address-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(dir, 'repo');
  await mkdir(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(dir, 'no-global-config');
  env.OMP_REVIEW_KIT_OBJECTIONS_DIR = path.join(dir, 'receipts');
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, windowsHide: true });
  git('init', '-q', '--initial-branch=main');
  const file = path.join(repo, 'route.mjs');
  await writeFile(file, `function route(input) {\n  ${guard}\n  send(input);\n}\n`);
  git('add', '--', 'route.mjs');
  const scope = await captureStagedScope({ repo, env });
  await writeFile(file, 'function route(input) { send(input); }\n');
  const review = (runId, confirmed, extra = {}) => ({ runId, repoIdentity: repoIdentity(repo),
    ...reviewResponse({ verdict, confirmed, headOid: scope.headOid, treeOid: scope.treeOid, ...extra }) });
  return { scope, env, review, objection, git };
}

const gap = (...scenarios) => ({ rule: 'coverage', item: {
  file_path: 'route.mjs', line_start: 2, line_end: 3, behavior: 'Guard the input.', impact: 'send throws.',
  required_tests: scenarios.map(scenario => ({ kind: 'unit', scenario, mutant: 'remove guard' })),
} });
const scenarioOf = row => row.requiredTests[0].scenario;

test('A → B+A+A → B: contest B by its address, then fix only A; neither order nor multiplicity changes the receipt', async t => {
  const fx = await fixture(t);
  const a = gap('undefined');
  const b = gap('null');
  const first = fx.review('first', [a]);
  const second = fx.review('second', [b, a, structuredClone(a)], { previous: first });
  assert.equal(second.blockers.length, 2);
  const byScenario = new Map(second.blockers.map(row => [scenarioOf(row), row]));
  const left = byScenario.get('undefined');
  const right = byScenario.get('null');
  assert.equal(left.id, first.blockers[0].id);
  assert.equal(left.legacyId, right.legacyId);
  assert.notEqual(left.id, right.id);
  assert.deepEqual([left.status, right.status], ['still_present', 'new']);
  await assert.rejects(submitObjection({ ...fx, source: second, findingId: left.legacyId }),
    error => error.code === 'OBJECTION_SOURCE' && error.message.includes(left.id) && error.message.includes(right.id));
  assert.deepEqual(await readObjections(fx), []);
  const receipt = await submitObjection({ ...fx, source: second, findingId: right.id });
  const objections = await readObjections(fx);
  assert.deepEqual(objections, [{ ...receipt, ...objection, finding: right }]);
  const reordered = fx.review('replay', [a, b], { previous: second, objections });
  assert.deepEqual(reordered.blockers.map(row => [scenarioOf(row), row.id, row.status]).sort(),
    [['null', right.id, 'disputed'], ['undefined', left.id, 'still_present']]);
  assert.deepEqual(await submitObjection({ ...fx, source: reordered, findingId: right.id }), receipt);
  const third = fx.review('third', [b], { previous: second, objections,
    rechecks: [{ finding_id: left.id, status: 'fixed', evidence: 'undefined is tested' }] });
  assert.deepEqual(third.history.map(row => [row.id, row.status]).sort(), [[left.id, 'fixed'], [right.id, 'disputed']].sort());
  assert.deepEqual(third.blockers.map(row => row.id), [right.id]);
  assert.equal(third.verdict, 'BLOCK');
  assert.deepEqual(await readObjections(fx), objections);
  fx.git('add', '--', 'route.mjs');
  const changed = await captureStagedScope({ repo: fx.scope.repo, env: fx.env });
  assert.notEqual(changed.treeOid, fx.scope.treeOid);
  assert.deepEqual(await readObjections({ ...fx, scope: changed }), []);
  await assert.rejects(submitObjection({ ...fx, source: third, findingId: right.id, scope: changed }), { code: 'OBJECTION_SOURCE' });
});

test('A historical exact ID stays usable only on its original BLOCK, never as an alias for a new singleton', async t => {
  const fx = await fixture(t);
  const current = fx.review('current', [gap('null')]);
  const { legacyId, requiredTests, lineEnd, ...row } = current.blockers[0];
  const old = { ...current, runId: 'old', blockers: [{ ...row, id: legacyId }] };
  const receipt = await submitObjection({ ...fx, source: old, findingId: legacyId });
  assert.equal(receipt.runId, 'old');
  assert.equal(receipt.findingId, legacyId);
  await assert.rejects(submitObjection({ ...fx, source: current, findingId: legacyId }), { code: 'OBJECTION_SOURCE' });
  const objections = await readObjections(fx);
  assert.deepEqual(objections, [{ ...receipt, ...objection, finding: old.blockers[0] }]);
  const next = fx.review('next', [gap('undefined')], { previous: old, objections });
  assert.equal(next.blockers[0].status, 'new');
  assert.deepEqual(next.pendingRechecks, old.blockers);
  assert.notEqual(next.blockers[0].id, legacyId);
});

test('Seven checks differing only after character 180 remain separately actionable, including the last one', async t => {
  const fx = await fixture(t);
  const scenarios = ['null', 'undefined', 'zero', 'empty', 'false', 'NaN', 'negative'].map(name => 'guard input '.repeat(20) + name);
  const source = fx.review('seven', scenarios.map(value => gap(value)));
  const rows = source.blockers;
  assert.equal(new Set(rows.map(row => row.id)).size, 7);
  assert.equal(new Set(rows.map(row => row.legacyId)).size, 1);
  for (const list of [rows, compactBlockers(source).flatMap(group => group.items), reviewChecklist(source).flatMap(step => step.items)]) {
    assert.deepEqual(list.map(scenarioOf).sort(), scenarios.toSorted());
    for (const row of list) {
      assert.match(row.id, /^F-[0-9a-f]{24}$/);
      assert.ok(row.closingCheck.includes(scenarioOf(row)));
      assert.equal(row.id, rows.find(item => scenarioOf(item) === scenarioOf(row)).id);
    }
  }
  const last = rows.find(row => scenarioOf(row) === scenarios[6]);
  await submitObjection({ ...fx, source, findingId: last.id });
  const [stored] = await readObjections(fx);
  assert.equal(scenarioOf(stored.finding), scenarios[6]);
});

test('The same two required tests repeated in reverse order are one obligation, not two replacement addresses', () => {
  const both = gap('null', 'undefined');
  const reversed = gap('undefined', 'null');
  const first = reviewResponse({ verdict, confirmed: [both] });
  const repeated = reviewResponse({ verdict, confirmed: [reversed, both], previous: first });
  assert.deepEqual(repeated.blockers.map(row => [row.id, row.status]), [[first.blockers[0].id, 'still_present']]);
  assert.deepEqual(repeated.blockers[0].requiredTests.map(item => item.scenario).sort(), ['null', 'undefined']);
  assert.deepEqual(repeated.pendingRechecks, []);
});
