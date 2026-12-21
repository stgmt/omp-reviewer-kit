// Redesign §2.2: model-free counterexamples at the host's decision and presentation boundaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planResult } from '../src/application/author-delivery.mjs';
import { fixRoundScope, fixRoundVerdict } from '../src/domain/fix-round-scope.mjs';
import { reviewResponse } from '../src/domain/review-response.mjs';
import { scoutComplete } from '../src/native/stage-facts.mjs';
import { verifierQuestions } from '../src/native/verifier-questions.mjs';
import { synthesisTask } from '../src/native/stage-tasks.mjs';
import { evaluateReview, HUNTER_AGENT, SCOUT_AGENT, VERIFIER_AGENT } from '../src/native/verdict.mjs';
import { completed, reviewerPass } from './support/stage-fixtures.mjs';

const file = 'src/transfer.js';
const record = { id: 'D-transfer', state: 'NEEDS_FIX', runId: 'R-transfer' };
const profile = 'full';
const lanes = ['correctness'];

function scout(harness) {
  return {
    test_harness: harness, change_goal: 'Validate transfers', changed_paths: [file], reviewed_paths: [file],
    invariants: ['An invalid transfer must not debit the account'],
    completion: { scope_id: 'transfer', completed_paths: [file], unresolved: [] },
  };
}

function gap(line, scenario, behavior = 'reject an invalid transfer') {
  return {
    coverage_id: `coverage-${line}`, file_path: file, line_start: line, line_end: line + 1,
    behavior, severity: 'blocking', impact: 'An invalid transfer can debit the account', file_class: 'executable',
    test_harness: 'present', required_tests: [{ kind: 'edge', scenario, mutant: '' }],
  };
}

function decide({ gaps = [], harness = 'present', candidates = [], decisions = [], requireAnswers = false } = {}) {
  return evaluateReview({
    requireAnswers, questions: verifierQuestions({ profile, hunters: [{ lane: 'correctness', data: { candidates, coverage_gaps: gaps } }] }),
    reviewer: reviewerPass(), profile, lanes, fileClasses: [{ path: file, fileClass: 'executable' }],
    stages: [
      completed(SCOUT_AGENT, scout(harness)),
      completed(HUNTER_AGENT, { lane: 'correctness', candidates, coverage_gaps: gaps }),
      completed(VERIFIER_AGENT, { decisions, confirmed_findings: [], confirmed_coverage_gaps: gaps, rejected_coverage_gaps: [] }),
    ],
  });
}

function coverageResponse(gaps) {
  const verdict = decide({ gaps });
  assert.equal(verdict.verdict, 'BLOCK');
  assert.equal(verdict.confirmed.length, gaps.length);
  return reviewResponse({ verdict, confirmed: verdict.confirmed });
}

test('Given two gaps with one behavior, when their order changes, then each required test keeps its own address', () => {
  const debit = gap(8, 'negative amount');
  const credit = gap(76, 'unknown recipient');
  const addresses = gaps => {
    const { blockers } = coverageResponse(gaps);
    assert.deepEqual(blockers.map(row => row.line).sort((a, b) => a - b), [8, 76]);
    const byLine = new Map(blockers.map(row => [row.line, row]));
    assert.match(byLine.get(8).closingCheck, /negative amount/);
    assert.match(byLine.get(76).closingCheck, /unknown recipient/);
    const ids = [byLine.get(8).id, byLine.get(76).id];
    assert.ok(ids.every(Boolean));
    assert.notEqual(ids[0], ids[1]);
    return ids;
  };
  addresses([debit, { ...credit, behavior: 'validate recipient' }]);
  assert.deepEqual(addresses([debit, credit]), addresses([credit, debit]));
});

test('Given A → A+B → B, when the same proof repeats, then a receipt for B never selects A', () => {
  const a = gap(8, 'negative amount'), b = gap(76, 'unknown recipient');
  const first = coverageResponse([a]).blockers[0];
  const last = coverageResponse([b]).blockers[0];
  assert.notEqual(first.id, last.id);
  const gaps = [b, a, structuredClone(b)];
  const verdict = decide({ gaps });
  const both = reviewResponse({ verdict, confirmed: verdict.confirmed, previous: coverageResponse([a]),
    objections: [{ id: 'O-b', findingId: last.id }] });
  assert.deepEqual(both.blockers.map(row => [row.id, row.status]), [[last.id, 'disputed'], [first.id, 'still_present']]);
  const remaining = decide({ gaps: [b] });
  const next = reviewResponse({ verdict: remaining, confirmed: remaining.confirmed, previous: both,
    rechecks: [{ finding_id: first.id, status: 'fixed', evidence: 'tested debit rejection' }] });
  assert.deepEqual(next.history.map(h => [h.id, h.status]), [[last.id, 'still_present'], [first.id, 'fixed']]);
  assert.deepEqual(next.blockers[0].requiredTests, b.required_tests);
});

test('Given seven coverage blockers, when the author opens the plan, then all seven IDs and closing checks are available', () => {
  const scenarios = ['negative', 'zero', 'overflow', 'missing', 'expired', 'duplicate', 'frozen'];
  const response = coverageResponse(scenarios.map((name, i) => gap(i + 1, `${name} transfer`, `reject ${name}`)));
  assert.equal(response.blockers.length, 7);
  const items = planResult(record, response).steps.flatMap(step => step.items);
  const checks = rows => rows.map(({ id, line, closingCheck }) => ({ id, line, closingCheck })).sort((a, b) => a.line - b.line);
  assert.deepEqual(checks(items), checks(response.blockers));
});

test('Given a confirmed gap, when Scout returns an unknown harness, then it is incomplete rather than proven absent', () => {
  const gaps = [gap(8, 'negative amount')];
  const outcome = harness => {
    const verdict = decide({ gaps, harness });
    return { complete: scoutComplete([file], scout(harness), 'completion@1'), verdict };
  };
  const present = outcome('present');
  const absent = outcome('absent');
  assert.deepEqual([present.complete, present.verdict.verdict], [true, 'BLOCK']);
  assert.deepEqual([absent.complete, absent.verdict.verdict], [true, 'PASS']);
  const unknown = ['present ', '?'].map(outcome);
  assert.deepEqual(unknown.map(({ complete, verdict }) => [complete, verdict.verdict]), [[false, 'BLOCK'], [false, 'BLOCK']]);
  for (const { verdict } of unknown) {
    // The test is conditional, not a confirmed code defect or a silently discarded observation.
    assert.deepEqual(verdict.confirmed, []);
    assert.match(JSON.stringify(verdict), /negative amount/);
  }
});

test('Given two hunter candidates, when h-1 is rejected twice, then the duplicate and missing h-2 are procedural gaps', () => {
  const candidates = ['h-1', 'h-2'].map(candidate_id => ({ candidate_id, file_path: file }));
  const reject = candidate_id => ({ candidate_id, disposition: 'rejected', triage: 'not_applicable',
    reason: 'Rejected before debit', evidence: `${file}:8` });
  const review = ids => decide({ candidates, decisions: ids.map(reject), requireAnswers: true });
  const shadow = decide({ candidates, decisions: [reject('h-1'), reject('h-1')] });
  assert.equal(shadow.verdict, 'PASS');
  assert.match(shadow.verification.issues.join('; '), /h-2/);
  assert.equal(review(['h-1', 'h-2']).verdict, 'PASS');
  const verdict = review(['h-1', 'h-1']);
  assert.equal(verdict.verdict, 'BLOCK');
  assert.deepEqual(verdict.confirmed, []);
  const response = reviewResponse({ verdict, confirmed: verdict.confirmed });
  assert.deepEqual(response.blockers, []);
  const diagnostic = verdict.reasons.join('; ');
  assert.match(diagnostic, /h-1/);
  assert.match(diagnostic, /h-2/);
});

test('Given a fix delta, when synthesis and the author plan are built, then neither permits PASS or requests RESUME', () => {
  const delta = { paths: [file], bytes: 120 };
  const context = { profile, lanes, repo: '/repo', snapshot: { dir: '/snapshot', changedPaths: [file], diffHash: 'a'.repeat(64) } };
  const prompt = fixRoundScope => synthesisTask({ input: { context, fixRoundScope }, profile, lanes,
    scout: scout('present'), hunters: [], verifier: { confirmed_findings: [], confirmed_coverage_gaps: [] } });
  const instruction = /FIX ROUND[\s\S]*REVIEW_RESULT=BLOCK/i;
  assert.doesNotMatch(prompt(null), instruction);
  assert.match(prompt({ mode: 'fix', ...delta }), instruction);
  const verdict = fixRoundVerdict(decide());
  assert.equal(verdict.pass, false);
  assert.equal(verdict.blockKind, 'full-review-required');
  const response = reviewResponse({ verdict, confirmed: verdict.confirmed });
  response.fixRoundScope = { mode: 'fix', ...delta, requiresFullReview: true };
  assert.deepEqual({ instructed: instruction.test(prompt(fixRoundScope(delta))), actions: response.actions, plan: planResult(record, response).action },
    { instructed: true, actions: ['FULL_REVIEW'], plan: 'FULL_REVIEW' });
});
