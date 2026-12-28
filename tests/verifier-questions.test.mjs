import test from 'node:test';
import assert from 'node:assert/strict';
import { verifierTask, verifierPlanned } from '../src/native/stage-tasks.mjs';
import { verifierQuestions, verifierAudit } from '../src/native/verifier-questions.mjs';
import { evaluateReview } from '../src/native/verdict.mjs';
import { stageJson } from './support/stage-task-json.mjs';

const hunter = (lane, ids, gaps = []) => ({ lane, data: {
  candidates: ids.map(candidate_id => ({ candidate_id, lane, title: 'Проверить ошибку' })), coverage_gaps: gaps,
} });
const decision = (candidate_id, disposition) => ({ candidate_id, disposition });
const finding = (candidate_id, lane) => ({ candidate_id, lane, priority: 'P1', title: 'Uncaught failure',
  file_path: 'api.js', line_start: 2, line_end: 3, observed_behavior: 'throws', expected_behavior: 'returns error',
  trigger_scenario: 'empty key', impact: 'service exits', evidence: ['api.js:2'] });
const gap = { coverage_id: 'edge', severity: 'blocking', file_path: 'api.js', line_start: 2, line_end: 3, impact: 'crash' };
const input = { context: { snapshot: { dir: '/snapshot', diffHash: 'a'.repeat(64), changedPaths: ['api.js'] },
  repo: '/repo', profile: 'full', lanes: ['correctness', 'security'] } };

test('06: host addresses same native ID per lane; mixed confirmation forms count twice, never max or sum', () => {
  const hunters = [hunter('correctness', ['x'], [gap]), hunter('security', ['x'])];
  const q = verifierQuestions({ profile: 'full', hunters, duplicates: [{ changedPath: 'a', changedLine: 3, existingPath: 'b', existingLine: 7 }] });
  const [a, b] = q.hunters.map(row => row.data.candidates[0].candidate_id);
  assert.notEqual(a, b);
  assert.equal(hunters[0].data.candidates[0].candidate_id, 'x');
  const prompt = verifierTask({ input, scout: {}, ...q });
  assert.deepEqual(stageJson(prompt, 'Candidates from every hunter lane').map(row => row.candidate.candidate_id), [a, b]);
  assert.deepEqual(stageJson(prompt, 'Shape duplicates').map(row => row.candidate_id), ['reuse-1']);
  const response = { decisions: [decision(a, 'confirmed')], confirmed_findings: [finding(b, 'security')],
    rejected_coverage_gaps: [{ ...gap, ground: 'already-covered' }] };
  const result = verifierAudit(q, response);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.confirmedFindings.map(row => row.candidate_id).sort(), [a, b].sort());
  response.confirmed_findings.push(finding(a, 'correctness'));
  const paired = verifierAudit(q, response);
  assert.deepEqual(paired.issues, []);
  assert.equal(paired.confirmedFindings.length, 2);
  assert.equal(paired.confirmedFindings.find(row => row.candidate_id === a).file_path, 'api.js');
  const duplicated = verifierAudit(q, { decisions: [decision(a, 'rejected'), decision(a, 'rejected')] });
  for (const [kind, id] of [['duplicate', a], ['missing', b], ['missing', 'edge']]) {
    assert.ok(duplicated.issues.some(issue => issue.includes(kind) && issue.includes(id)), duplicated.issues);
  }
  assert.ok(!duplicated.issues.join().includes('reuse-1'));
});

test('06: independent verifier evidence is retained; not_proven is an answer, not rejection or confirmation', () => {
  const q = verifierQuestions({ profile: 'full', hunters: [hunter('correctness', ['c1'])],
    prior: [{ id: 'F-old' }, { finding: { id: 'F-nested' } }], objections: [{ id: 'O-one', hash: 'receipt' }],
    authorContext: { intent: { status: 'known', checks: [{ text: 'Do not change API' }] } } });
  const observed = finding('new', 'security');
  const result = verifierAudit(q, { decisions: [decision('c1', 'not_proven'), decision('new', 'confirmed'),
    decision('F-old', 'fixed'), decision('F-nested', 'still_present')], confirmed_findings: [observed],
    objection_answers: [{ objection_id: 'O-one', objection_hash: 'stale', status: 'fixed' }],
    intent_checks: [{ id: 'C1', status: 'not_proven' }] });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.confirmedFindings, [observed]);
  assert.deepEqual(result.independentFindings, [observed]);
  assert.equal(result.answers.find(row => row.id === 'c1').status, 'not_proven');
  assert.ok(result.diagnostics.some(row => row.includes('O-one') && row.includes('stale')));
  assert.deepEqual(result.answers.filter(row => row.kind === 'prior').map(row => row.status), ['fixed', 'still_present']);
  const invalid = verifierAudit(q, { decisions: [decision('c1', 'rejected'), decision('alien', 'confirmed')], confirmed_findings: [{ candidate_id: 'alien' }] });
  assert.match(invalid.issues.join(), /unknown.*alien/);
});

test('coverage and candidates cannot settle each other or a different lane; conflicts survive either answer order', () => {
  const q = verifierQuestions({ profile: 'full', hunters: [hunter('correctness', ['edge', 'reuse-1'], [gap])], duplicates: [{}] });
  const [a, b] = q.hunters[0].data.candidates.map(row => row.candidate_id);
  const g = q.coverageGaps[0].coverage_id;
  assert.equal(new Set([a, b, g, 'reuse-1']).size, 4);
  const wrong = verifierAudit(q, { confirmed_findings: [finding(a, 'security'), finding(g, 'correctness')],
    rejected_coverage_gaps: [{ coverage_id: b, ground: 'already-covered' }] });
  for (const id of [a, b, g]) assert.ok(wrong.issues.some(issue => issue.includes('missing') && issue.includes(id)));
  const decisions = [decision(a, 'confirmed'), decision(a, 'rejected')];
  for (const rows of [decisions, [...decisions].reverse()]) {
    const audit = verifierAudit(q, { decisions: [...rows, decision(b, 'not_proven')],
      rejected_coverage_gaps: [{ coverage_id: g, ground: 'already-covered' }], confirmed_coverage_gaps: [{ ...gap, coverage_id: g }] });
    assert.equal(audit.issues.length, 2);
    assert.ok(audit.issues.every(issue => issue.includes('conflict')));
    assert.deepEqual(audit.confirmedFindings, [decisions[0]]);
  }
});

test('advisory, test, absent harness, optional reuse and docs-only gaps never demand an extra answer or stage', () => {
  const q = verifierQuestions({ profile: 'full', hunters: [hunter('correctness', [], [
    { ...gap, severity: 'advisory' }, { ...gap, coverage_id: 'test', file_path: 'file.txt', file_class: 'executable' },
    { ...gap, coverage_id: 'runtime', test_harness: 'absent' }, { ...gap, coverage_id: 'unit', file_path: 'api.test.js' },
  ])], fileClasses: [{ path: 'file.txt', fileClass: 'test' }], duplicates: [{}] });
  assert.deepEqual(verifierAudit(q, {}).issues, []);
  assert.deepEqual(verifierAudit(q, { decisions: [decision('reuse-1', 'confirmed')] }).confirmedFindings, [decision('reuse-1', 'confirmed')]);
  const docs = verifierQuestions({ profile: 'spec-docs', hunters: [hunter('content-risk', [], [gap])] });
  assert.equal(verifierPlanned({ profile: docs.profile, hasCandidate: docs.candidateIds.length > 0 }), false);
  assert.deepEqual(docs.coverageGaps, []);
  assert.match(docs.diagnostics.join(), /edge.*incompatible profile/);
  assert.deepEqual(verifierAudit(docs, {}).issues, []);
});

test('a late Cyrillic question survives serialization, including colliding host-shaped native IDs', () => {
  const ids = ['x', 'host-candidate-security-1', ...Array.from({ length: 512 }, (_, i) => `условие-${i}`)];
  const q = verifierQuestions({ profile: 'full', hunters: [hunter('security', ['x']), hunter('correctness', ids)] });
  assert.equal(new Set(q.candidateIds).size, 515);
  const prompt = verifierTask({ input, scout: {}, ...q });
  const delivered = stageJson(prompt, 'Candidates from every hunter lane');
  assert.deepEqual(delivered.map(row => row.candidate.candidate_id), q.candidateIds);
  assert.equal(delivered.at(-1).candidate.candidate_id, 'условие-511');
  const audit = verifierAudit(JSON.parse(JSON.stringify(q)), { decisions: q.candidateIds.slice(0, -1).map(id => decision(id, 'rejected')) });
  assert.equal(audit.issues.length, 1);
  assert.match(audit.issues[0], /missing.*условие-511/);
});

test('shadow reports the same residual IDs as required mode without changing a verdict; an adjacent confirmation still blocks', () => {
  const hunters = [hunter('correctness', ['c1', 'c2'], [gap])];
  const questions = verifierQuestions({ profile: 'full', hunters, duplicates: [{}] });
  const done = (agent, data) => ({ agent, data, exitCode: 0, structuredStatus: 'valid', aborted: false });
  const evaluate = (requireAnswers, data) => evaluateReview({ questions, requireAnswers, profile: 'full', lanes: ['correctness'],
    reviewer: { exitCode: 0, aborted: false, yieldStatus: 'success', text: '## Review\n\nREVIEW_RESULT=PASS' },
    stages: [done('review-context-scout', { test_harness: 'present' }), done('review-risk-hunter', { lane: 'correctness', ...hunters[0].data }),
      done('review-finding-verifier', data)] });
  const partial = { decisions: [decision('c1', 'not_proven')] };
  const shadow = evaluate(false, partial);
  assert.equal(shadow.pass, true);
  const collision = verifierQuestions({ profile: 'full', hunters: [hunter('correctness', ['x']), hunter('security', ['x'])] });
  const ambiguous = evaluateReview({ questions: collision, profile: 'full', lanes: ['correctness', 'security'],
    reviewer: { exitCode: 0, aborted: false, yieldStatus: 'success', text: 'REVIEW_RESULT=PASS' },
    stages: [done('review-context-scout', { test_harness: 'present' }), ...collision.hunters.map(h => done('review-risk-hunter', { ...h.data, lane: h.lane })),
      done('review-finding-verifier', { decisions: [decision('x', 'confirmed')] })] });
  assert.equal(ambiguous.pass, false);
  assert.match(ambiguous.reasons.join(), /ambiguous confirmation/);
  assert.deepEqual(shadow.verification.issues, ['missing candidate: c2', 'missing coverage: edge']);
  const strict = evaluate(true, partial);
  assert.equal(strict.pass, false);
  assert.deepEqual(strict.reasons, shadow.verification.issues);
  assert.ok(strict.causes.every(cause => cause.kind === 'stage-invalid'));
  for (const required of [false, true]) {
    const result = evaluate(required, { decisions: [decision('c1', 'confirmed')] });
    assert.equal(result.pass, false);
    assert.equal(result.confirmed[0].item.candidate_id, 'c1');
  }
  assert.equal(evaluate(true, { decisions: [decision('c1', 'not_proven'), decision('c2', 'rejected')],
    rejected_coverage_gaps: [{ ...gap, ground: 'already-covered' }] }).pass, true);
});
