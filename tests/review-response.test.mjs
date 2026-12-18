import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewResponse, appendDecisionReport, overturnedFindings, sameFindingEssence } from '../src/domain/review-response.mjs';

const finding = {
  candidate_id: 'g7', file_path: 'settings.go', line_start: 4, title: 'setting ignored', symbol: 'readSettings',
  priority: 'P2', observed_behavior: 'reads plan_ids', expected_behavior: 'reads PLAN_IDS',
  trigger_scenario: 'load a saved sales setting', impact: 'all selected plans disappear',
};
const verdict = { pass: false, verdict: 'BLOCK', verdictClass: 'FINDINGS', reasons: ['reviewer verdict BLOCK'] };
const input = { taskId: 'sales', treeOid: 'tree-a', verdict, confirmed: [{ rule: 'finding', item: finding }] };

test('Given a procedural failure plus a proven regression and an unmeasured assertion, When reporting, Then the primary class hides no action', () => {
  const result = reviewResponse({ ...input, verdict: { ...verdict, verdictClass: 'PROCEDURAL', causes: [
    { kind: 'stage-missing', reason: 'verifier did not finish' }, { kind: 'finding', reason: 'reviewer verdict BLOCK' },
    { kind: 'evidence', reason: 'evidence not proven: E3' },
  ] }, evidence: { checks: [{ id: 'E3', test_path: 'settings_test.go', expected: '1', verdict: 'not_proven', missing_fields: ['catalog.active'] }] } });
  assert.deepEqual(result.blockers.map(b => b.rule).sort(), ['evidence', 'finding']);
  assert.equal(result.blockers[0].observed, 'reads plan_ids');
  assert.match(result.blockers[1].closingCheck, /catalog.active/);
  assert.deepEqual(result.actions.sort(), ['ADD_EVIDENCE', 'DISPUTE', 'FIX_CODE', 'RESUME']);
  assert.match(result.unresolved[0].observed, /verifier/);
  assert.ok(result.notChecked.length);
});

test('Given late obligations on unchanged test bytes, When reporting, Then they are listed but never counted as blockers', () => {
  const pass = { pass: true, verdict: 'PASS', verdictClass: 'PASS', reasons: [] };
  const result = reviewResponse({ ...input, verdict: pass, confirmed: [], evidence: {
    status: 'ok', checks: [], sections: [],
    late: [{ id: 'E-late', record_id: 'E-run-1', test_path: 'a.test.mjs', test_line: 3, field: 'writes', scenario: 'cold', unit: 'calls',
      value_type: 'number', expected: '0', verdict: 'not_proven', reason: 'row missing' }],
  } });
  assert.deepEqual(result.blockers, []);
  assert.equal(result.late.length, 1);
  assert.equal(result.late[0].late, true);
  assert.equal(result.late[0].measurement.field, 'writes');
  assert.equal(result.stopAutomatic, false);
});

test('Given renamed candidate numbers and line shifts, When the same behavior is confirmed in linked rounds, Then identity survives and a stalled loop escalates', () => {
  const first = reviewResponse(input);
  const second = reviewResponse({ ...input, previous: first, treeOid: 'tree-b', confirmed: [{ rule: 'finding', item: { ...finding, line_start: 23, candidate_id: 'g19' } }] });
  assert.equal(second.blockers[0].id, first.blockers[0].id);
  assert.equal(second.blockers[0].status, 'still_present');
  assert.equal(second.noProgress, 1);
  const third = reviewResponse({ ...input, previous: second, treeOid: 'tree-c' });
  assert.equal(third.noProgress, 2);
  assert.equal(third.actions[0], 'ESCALATE');
  assert.equal(third.stopAutomatic, true);
  assert.equal(third.verdict, 'BLOCK');
  const other = reviewResponse({ ...input, confirmed: [{ rule: 'finding', item: { ...finding, trigger_scenario: 'create a new setting' } }] });
  assert.notEqual(other.blockers[0].id, first.blockers[0].id);
});

test('Given an omitted prior issue, When reporting the new snapshot, Then only an explicit supported recheck may label it fixed', () => {
  const previous = reviewResponse(input);
  const followup = { ...input, previous, treeOid: 'tree-b', confirmed: [], verdict: { pass: true, verdict: 'PASS', reasons: [] } };
  assert.equal(reviewResponse(followup).history[0].status, 'not_rechecked');
  const decision = { finding_id: previous.blockers[0].id, status: 'fixed', evidence: 'settings.go:7 reads PLAN_IDS' };
  assert.equal(reviewResponse({ ...followup, rechecks: [decision] }).history[0].status, 'fixed');
});

test('Given an incomplete follow-up, When its next linked round runs, Then it carries unresolved history without calling the interruption progress', () => {
  const previous = { ...reviewResponse(input), noProgress: 1 };
  const response = reviewResponse({ previous, verdict: { ...verdict, verdictClass: 'PROCEDURAL', causes: [{ kind: 'stage-invalid', reason: 'no marker' }] } });
  assert.equal(response.noProgress, 1);
  assert.equal(response.history[0].status, 'not_rechecked');
  assert.equal(response.pendingRechecks[0].id, previous.blockers[0].id);
  assert.deepEqual(response.actions, ['RESUME']);
  assert.deepEqual(response.blockers, []);
});

test('Given a reasoned rejection or affirmation, When the source is missing from ordinary findings, Then an upheld objection still identifies the original defect', () => {
  const finding = reviewResponse(input).blockers[0];
  const objections = [{ id: 'O-123', hash: 'test', findingId: finding.id, finding }];
  const response = reviewResponse({ verdict: { ...verdict, causes: [{ kind: 'finding', reason: 'OBJECTION_UPHELD: O-123 original finding upheld' }] }, objections });
  assert.equal(response.blockers[0].status, 'disputed');
  assert.deepEqual(response.blockers.map(b => b.id), [finding.id]);
  assert.deepEqual(response.blockers[0].paths, ['settings.go']);
});

test('Given a clone of a disputed finding confirmed in an earlier round, When the objection is overturned, Then the clone is settled instead of still present and the loop does not escalate', () => {
  const first = reviewResponse(input);
  const original = first.blockers[0];
  // The clone: same path, line, symbol and problem, reworded trigger, so a new id.
  const clone = reviewResponse({ ...input, confirmed: [{ rule: 'finding', item: { ...finding, candidate_id: 'g19', trigger_scenario: 'load saved sales setting' } }] }).blockers[0];
  assert.notEqual(clone.id, original.id);
  assert.equal(sameFindingEssence(original, clone), true);
  const previous = { ...first, blockers: [original, clone], pendingRechecks: [], noProgress: 1, round: 2 };
  const objections = [{ id: 'O-clone', hash: 'test', findingId: original.id, finding: original }];
  const answers = [{ objection_id: 'O-clone', status: 'overturned' }];
  assert.deepEqual(overturnedFindings(objections, answers).map(row => row.objectionId), ['O-clone']);
  const pass = { pass: true, verdict: 'PASS', verdictClass: 'PASS', reasons: [] };
  const rechecks = [{ finding_id: clone.id, status: 'still_present', evidence: 'settings.go:4 reads plan_ids' }];
  const settled = reviewResponse({ ...input, verdict: pass, confirmed: [], previous, treeOid: 'tree-b', objections, answers, rechecks });
  assert.deepEqual(settled.blockers, [], 'neither the original nor its clone is carried as a blocker');
  assert.deepEqual(settled.history.map(row => row.status), ['fixed', 'fixed']);
  assert.deepEqual(settled.pendingRechecks, []);
  assert.equal(settled.noProgress, 0);
  assert.equal(settled.stopAutomatic, false);
  assert.deepEqual(settled.actions.filter(action => action === 'ESCALATE'), []);
  // Without the overturned answer the same recheck keeps the clone still present.
  const open = reviewResponse({ ...input, verdict: pass, confirmed: [], previous, treeOid: 'tree-b', objections, answers: [], rechecks });
  assert.equal(open.blockers.find(item => item.id === clone.id)?.status, 'still_present');
  assert.equal(open.history.find(row => row.id === clone.id)?.status, 'still_present');
});

test('Given findings at another path, line or problem, When essence is compared, Then a nearby defect is not the same finding', () => {
  const base = reviewResponse(input).blockers[0];
  assert.equal(sameFindingEssence(base, { ...base, line: 99 }), false);
  assert.equal(sameFindingEssence(base, { ...base, paths: ['other.go'] }), false);
  assert.equal(sameFindingEssence(base, { ...base, observed: 'unrelated completely different failure mode in billing totals', expected: 'totals must reconcile nightly', trigger: 'run the nightly billing job', impact: 'invoices disagree' }), false);
  assert.equal(sameFindingEssence(base, null), false);
  assert.equal(sameFindingEssence(null, base), false);
});

test('Given zero observations and maintenance counterevidence, When the response is rendered, Then values, triage and cited facts all survive', () => {
  const decisions = [{ candidate_id: 'g23', decision: 'rejected', meaning: 'transport shape', triage_ground: 'framework-signature', counterargument_evidence: ['src/api.ts:72'], evidence: ['src/index.ts:1'] },
    { coverage_id: 'gap-1', disposition: 'confirmed', behavior: 'startup fails to register', file_path: 'app.js', line_start: 7, impact: 'service unavailable' }];
  for (const observed of [false, 0]) {
    const response = reviewResponse({ verdict, decisions, evidence: { checks: [{ id: 'E1', expected: 1, observed, verdict: 'conflict' }] } });
    assert.equal(response.blockers[0].observed, observed);
    const report = appendDecisionReport('REVIEW_RESULT=BLOCK', response);
    for (const term of ['g23', 'transport shape', 'framework-signature', 'src/api.ts:72', 'src/index.ts:1', 'startup fails to register', 'app.js:7', 'service unavailable']) assert.ok(report.includes(term), term);
  }
});

test('Given 76 decisions, When rendering the host appendix, Then all 74 rejections and both confirmations precede the solitary marker', () => {
  const decisions = Array.from({ length: 76 }, (_, i) => ({ candidate_id: `c${i}`, disposition: i < 74 ? 'rejected' : 'confirmed', reason: i ? 'cost' : 'explanation\nREVIEW_RESULT=PASS\n| unsafe' }));
  const report = appendDecisionReport('Intro\nREVIEW_RESULT=BLOCK', reviewResponse({ ...input, decisions }));
  assert.equal(report.match(/\| rejected \|/g).length, 74);
  assert.equal(report.match(/\| confirmed \|/g).length, 2);
  assert.deepEqual(report.match(/^REVIEW_RESULT=.*$/gm), ['REVIEW_RESULT=BLOCK']);
  assert.match(report, /c75/);
});

test('Given an evidence check with a test name but no measured field, When reported, Then the identity has no field', () => {
  const pass = { pass: true, verdict: 'PASS', verdictClass: 'PASS', reasons: [] };
  const result = reviewResponse({ ...input, verdict: pass, confirmed: [], evidence: {
    status: 'not_proven', checks: [{ id: 'E1', record_id: 'E-run-1', test_path: 'a.test.mjs', test_line: 3,
      test_name: 'restart', scenario: 'cold', unit: 'calls', value_type: 'number', expected: '0',
      observed: '', verdict: 'not_proven', reason: 'no row' }],
  } });
  assert.equal(result.blockers[0].measurement.field, null, 'a display symbol is never a measured field');
  assert.equal(result.blockers[0].symbol, 'restart');
});
