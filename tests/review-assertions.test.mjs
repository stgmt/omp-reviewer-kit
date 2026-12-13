import test from 'node:test';
import { openAssertions, rememberAssertions, requireAssertions } from '../src/native/evidence/round.mjs';
import assert from 'node:assert/strict';
import { reviewResponse, compactBlockers } from '../src/domain/review-response.mjs';

const check = { id: 'E1', record_id: 'section-1', test_path: 'tests/start.mjs', test_line: 21, test_name: 'restart',
  behavior_kind: 'internal-test', scenario: 'cold start', field: 'writes', unit: 'calls', value_type: 'number',
  expected: '0', observed: '1', verdict: 'conflict', reason: 'wrong count', subject: 'archive' };
function report(checks, options = {}) {
  const pass = checks.every(row => row.verdict === 'ok');
  return reviewResponse({ treeOid: 'tree1', headOid: 'head1', taskId: 'task',
    verdict: { pass, verdict: pass ? 'PASS' : 'BLOCK', verdictClass: pass ? 'PASS' : 'FINDINGS', reasons: [] },
    evidence: { provenance: 'base', baseSha: options.headOid ?? 'head1', checks }, ...options });
}
const id = changes => report([{ ...check, ...changes }]).blockers[0].id;

test('Given a host error after an anchored gap, a later omission still requires a measured answer at the surviving site', async () => {
  const row = { ...check, unit: undefined, test_path: 'tests/review-assertions.test.mjs', test_line: 23,
    assertion: 'assert.equal(required.length, 2);', field: 'length', subject: 'required', expected: '2' };
  const first = report([row, check]);
  rememberAssertions(first, [], [row, check]);
  const required = openAssertions(first);
  assert.equal(required.length, 2);
  assert.ok(required[0].anchor);
  const failed = previous => JSON.parse(JSON.stringify(reviewResponse({ previous, treeOid: 'tree2', headOid: 'head1', taskId: 'task',
    verdict: { pass: false, verdict: 'BLOCK', verdictClass: 'PROCEDURAL', reasons: ['host failed'] } })));
  const interrupted = failed(failed(first));
  assert.deepEqual(interrupted.assertions.entries, []);
  const questions = openAssertions(interrupted);
  assert.deepEqual(questions, JSON.parse(JSON.stringify(required)));
  const result = await requireAssertions({ checks: [], status: 'ok' }, questions,
    { treeOid: 'tree3', headOid: 'head1', round: 4 }, process.cwd());
  assert.equal(result.status, 'not_proven');
  assert.equal(result.checks[0].id, first.blockers[0].id);
});

test('Given a new requirement after an evidence-only update, report the unchanged test without inventing a missed defect', () => {
  const previous = report([check], { fixRound: { paths: [check.test_path] } });
  const next = changedPaths => report([{ ...check, field: 'retries' }], { previous, treeOid: 'tree2',
    fixRound: { mode: 'differential', previousTreeOid: previous.treeOid, changedPaths } }).blockers[0];
  const row = next(['evidence/records.md']);
  assert.equal(row.status, 'new');
  assert.deepEqual(row.origin, { kind: 'unchanged_test', treeOid: 'tree1', path: check.test_path, priorCheck: 'not_identified' });
  assert.equal(next([check.test_path]).origin, undefined);
  assert.equal(next(undefined).origin, undefined);
});

test('Given a measurement moves and its explanation changes, When comparing linked rounds, Then only the proof changes', () => {
  const first = report([check]);
  const second = report([{ ...check, expected: 0, test_line: 34, record_id: 'section-2', id: 'E19', reason: 'changed prose', observed: 2 }],
    { previous: first, treeOid: 'tree2', headOid: 'head2' });
  assert.match(first.blockers[0].id, /^F-[0-9a-f]{24}$/u);
  assert.equal(first.blockers[0].id, second.blockers[0].id);
  assert.equal(second.history[0].status, 'still_present');
  assert.equal(second.assertions.schema, 'review-assertions@1');
  const entry = second.assertions.entries[0];
  assert.equal(entry.id, second.blockers[0].id);
  assert.equal(entry.identity.expected, 0);
  assert.equal(entry.proof.baseSha, 'head2');
  assert.equal(entry.proof.recordId, 'section-2');
  assert.equal(entry.proof.line, 34);
  const third = report([{ ...check, reason: 'again' }], { previous: second });
  assert.equal(third.stopAutomatic, true);
  assert.equal(third.actions[0], 'ESCALATE');
});

test('Given similar text, When any asserted dimension differs, Then it is not the same requirement', () => {
  for (const change of [{ test_name: 'Restart' }, { test_path: 'tests/Start.mjs' }, { scenario: 'cold  start' },
    { field: 'writes.total' }, { behavior_kind: 'deployment-execution' }, { subject: 'repository' }, { operator: 'gte' },
    { provider: 'service' }, { value_type: 'string' }, { expected: '1' }, { unit: '1' }]) assert.notEqual(id(change), id({}), JSON.stringify(change));
  assert.equal(id({ value_type: 'boolean', expected: false }), id({ value_type: 'boolean', expected: 'false' }));
  assert.notEqual(id({ value_type: 'boolean', expected: false }), id({ value_type: 'string', expected: 'false' }));
  assert.notEqual(id({ value_type: 'string', expected: 'foo.js:12' }), id({ value_type: 'string', expected: 'foo.js:24' }));
});

test('Given ambiguous or incomplete checks, When comparing snapshots, Then each remains addressable but none is presumed equivalent', () => {
  for (const change of [{ test_name: '' }, { field: '' }, { expected: '9007199254740993' }, { scenario: null },
    { behavior_kind: 'external-provider' }, { unit: null }, { operator: {} }, { subject: {} }, {}]) {
    const checks = [ { ...check, ...change }, { ...check, ...change, id: 'E2', test_line: 45 } ];
    const first = report(checks);
    assert.equal(new Set(first.blockers.map(row => row.id)).size, 2);
    assert.ok(first.assertions.entries.every(row => !row.stable));
    const next = report(checks, { previous: first, treeOid: 'tree2' });
    assert.equal(next.pendingRechecks.length, 2);
    assert.deepEqual(next.blockers.map(row => row.status), ['new', 'new']);
  }
});

test('Given a previous gap, When it vanishes, Then only the same deterministic base observation closes it', () => {
  const first = report([check]);
  const options = { previous: first, treeOid: 'tree2', headOid: 'head2' };
  const ok = { ...check, verdict: 'ok', observed: '0', deterministic: 'exact observation writes' };
  for (const checks of [[], [{ ...ok, unit: '1' }], [{ ...ok, deterministic: undefined }], [{ ...ok, observed: '1' }], [ok, ok]]) {
    const current = report(checks, options);
    assert.equal(current.history[0].status, 'not_rechecked');
    assert.equal(current.pendingRechecks[0].id, first.blockers[0].id);
    assert.equal(current.verdict, 'PASS', 'response is not the gate');
  }
  const stale = report([ok], { ...options, evidence: { checks: [ok], provenance: 'base', baseSha: 'head1' } });
  assert.equal(stale.history[0].status, 'not_rechecked');
  const after = report([ok], { previous: report([], options) });
  assert.equal(after.history[0].status, 'fixed');
  assert.equal(after.noProgress, 0);
  assert.equal(after.assertions.entries.length, 1);
  assert.deepEqual(after.blockers, []);
});

test('Given multiple fields, When compacting, Then no ID is lost and unrelated scenarios, disputes and code findings remain separate', () => {
  const checks = [check, { ...check, field: 'attempts' }, { ...check, scenario: 'restart' }, { ...check, test_name: 'cold' }];
  const result = report(checks, { confirmed: [{ rule: 'finding', item: { title: 'runtime', file_path: check.test_path } }] });
  const before = structuredClone(result);
  const groups = compactBlockers(result);
  assert.deepEqual(result, before);
  assert.equal(groups.length, 4);
  assert.deepEqual(groups.flatMap(g => g.ids).sort(), result.blockers.map(row => row.id).sort());
  assert.deepEqual(groups.find(g => g.count === 2).fields.sort(), ['attempts', 'writes']);
  const finding = result.blockers[1];
  const disputed = report(checks, { previous: result, objections: [{ id: 'O', findingId: finding.id, finding }] });
  assert.equal(disputed.objections[0].findingId, finding.id);
  assert.equal(compactBlockers(disputed).find(g => g.id === finding.id).status, 'disputed');
  assert.equal(compactBlockers(disputed).length, 4);
});

test('Given older agent rows, When the source distinguishes operators or receivers, Then line movement alone preserves identity', () => {
  const row = { subject: undefined, assertion: 'expect(a.count).toBe(0)' };
  assert.equal(id(row), id({ ...row, test_line: 123, reason: 'entirely different explanation' }));
  assert.notEqual(id(row), id({ ...row, assertion: 'expect(b.count).toBe(0)' }));
  assert.notEqual(id(row), id({ ...row, assertion: 'expect(a.count).not.toBe(0)' }));
  assert.equal(report([{ ...check, ...row, assertion: 'x'.repeat(200) }]).assertions.entries[0].stable, false);
});

test('Given newly observed assertions, When reporting, Then origin comes only from the host, never from a self-label', () => {
  const claimed = { ...check, status: 'new_scope' };
  const witness = { path: claimed.test_path, line: claimed.test_line, quote: 'old site', reason: 'same decision' };
  assert.equal(report([claimed]).blockers[0].status, 'new');
  const trusted = new Map([[claimed, { status: 'missed_previous_round', witness }]]);
  const reviewed = report([claimed], { attribution: trusted });
  assert.equal(reviewed.blockers[0].status, 'missed_previous_round');
  assert.deepEqual(reviewed.blockers[0].witness, witness);
  assert.equal(report([claimed], { previous: reviewed, attribution: trusted }).blockers[0].status, 'still_present');
});

test('Given conflicting rechecks, When the assertion is absent, Then the previous issue stays pending', () => {
  const previous = report([check]);
  const recheck = { finding_id: previous.blockers[0].id, evidence: 'tests/start.mjs:4', status: 'fixed' };
  for (const rechecks of [[recheck, { ...recheck, status: 'still_present' }], [{ ...recheck, evidence: {} }]]) {
    assert.equal(report([], { previous, rechecks }).pendingRechecks.length, 1);
  }
});

test('Given old reports, When grouping for display, Then exact triggers are labels only and incomplete labels stay separate', () => {
  const row = { rule: 'evidence', paths: ['a'], trigger: 'start', symbol: 'count', observed: false };
  const blockers = [{ ...row }, { ...row, symbol: 'status' }, { ...row, trigger: 'Start' }, { ...row, trigger: null }, { ...row, trigger: null }]
    .map((item, i) => ({ ...item, id: `F-${i}` }));
  const groups = compactBlockers({ blockers });
  assert.equal(groups.length, 4);
  assert.equal(groups[0].problem, 'false');
  assert.deepEqual(groups[0].ids, ['F-0', 'F-1']);
});
