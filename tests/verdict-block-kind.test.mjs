// Given/When/Then over the typed block kind. Each case constructs the stage evidence that produces
// one kind; the header and the report use this field to keep a procedural block from reading as a
// product defect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK_KINDS, evaluateReview } from '../src/native/verdict.mjs';
import { completed, reviewerPass } from './support/stage-fixtures.mjs';

const scout = completed('review-context-scout', { test_harness: 'present' });
const hunter = completed('review-risk-hunter', { lane: 'correctness', candidates: [] });

function evaluate({ reviewer = reviewerPass(), stages = [scout, hunter], profile = 'spec-docs', ...rest } = {}) {
  return evaluateReview({ reviewer, stages, profile, lanes: ['correctness'], ...rest });
}

test('Given a reviewer task failure, When evaluated, Then the block kind is infrastructure', () => {
  const result = evaluate({ reviewer: { exitCode: 1, aborted: false, yieldStatus: 'error', text: '' } });
  assert.equal(result.blockKind, 'infrastructure');
  assert.equal(result.markerVerdict, null);
});

test('Given a full profile without a verifier stage, When evaluated, Then the block kind is stage-missing', () => {
  const result = evaluate({ profile: 'full' });
  assert.equal(result.pass, false);
  assert.equal(result.blockKind, 'stage-missing');
});

test('Given a BLOCK report that no stage confirmed, When evaluated, Then the block kind is stage-invalid, not finding', () => {
  const result = evaluate({ reviewer: reviewerPass('### Confirmed findings\n\nNone.\n\nREVIEW_RESULT=BLOCK') });
  assert.equal(result.pass, false);
  assert.equal(result.blockKind, 'stage-invalid');
  assert.match(result.reasons.join('\n'), /without stage confirmation/);
});

test('Given a PASS report that lists a priority finding, When evaluated, Then the block kind is finding', () => {
  const result = evaluate({ reviewer: reviewerPass('### Confirmed findings\n\n- P1 a real defect\n\nREVIEW_RESULT=PASS') });
  assert.equal(result.pass, false);
  assert.equal(result.blockKind, 'finding');
});

test('Given a confirmed blocking coverage gap, When evaluated, Then the block kind is coverage', () => {
  const verifier = completed('review-finding-verifier', {
    confirmed_findings: [],
    confirmed_coverage_gaps: [{ coverage_id: 'c1', file_path: 'src/a.mjs', severity: 'blocking', impact: 'the uncovered branch ships wrong output' }],
  });
  const result = evaluate({ stages: [scout, hunter, verifier], fileClasses: [{ path: 'src/a.mjs', fileClass: 'executable' }] });
  assert.equal(result.pass, false);
  assert.equal(result.blockKind, 'coverage');
});

test('Given a blocking maintainability candidate, When evaluated, Then the block kind is maintainability', () => {
  const maintainability = completed('review-maintainability', {
    candidates: [{ candidate_id: 'g1', decision: 'confirmed', stated_cost: 'two copies of one parameter group', priority: 'P2', forwarding_only: false }],
  });
  const result = evaluate({
    stages: [scout, hunter, maintainability],
    maintainability: { policy: 'block', status: 'analyzed', coverage: 'full', planned: true },
  });
  assert.equal(result.pass, false);
  assert.equal(result.blockKind, 'maintainability');
});

test('Given a BLOCK that a verifier confirmed, When evaluated, Then the block kind is finding', () => {
  const verifier = completed('review-finding-verifier', { confirmed_findings: [{ candidate_id: 'c1', priority: 'P1' }], confirmed_coverage_gaps: [] });
  const result = evaluate({
    reviewer: reviewerPass('### Confirmed findings\n\n- P1 a real defect\n\nREVIEW_RESULT=BLOCK'),
    stages: [scout, hunter, verifier],
  });
  assert.equal(result.blockKind, 'finding');
});

test('Given no verdict marker at all (host failure), When evaluated, Then the class is PROCEDURAL, not a finding', () => {
  const result = evaluate({
    reviewer: { exitCode: 1, aborted: false, yieldStatus: 'error', text: 'provider 429, no report produced' },
  });
  assert.equal(result.pass, false);
  assert.equal(result.markerVerdict, null);
  assert.match(result.reasons.join('\n'), /reviewer verdict markers: 0/);
  assert.equal(result.verdictClass, 'PROCEDURAL');
});

test('Given two verdict markers, When evaluated, Then the class is PROCEDURAL', () => {
  const result = evaluate({
    reviewer: reviewerPass('Report.\n\nREVIEW_RESULT=PASS\nREVIEW_RESULT=BLOCK'),
  });
  assert.equal(result.pass, false);
  assert.equal(result.verdictClass, 'PROCEDURAL');
});

test('Given a confirmed finding, When evaluated, Then the class is FINDINGS', () => {
  const verifier = completed('review-finding-verifier', { confirmed_findings: [{ candidate_id: 'c1', priority: 'P1' }], confirmed_coverage_gaps: [] });
  const result = evaluate({
    reviewer: reviewerPass('### Confirmed findings\n\n- P1 a real defect\n\nREVIEW_RESULT=BLOCK'),
    stages: [scout, hunter, verifier],
  });
  assert.equal(result.verdictClass, 'FINDINGS');
});

test('Given a PASS, When evaluated, Then no block kind is claimed', () => {
  const result = evaluate();
  assert.equal(result.pass, true);
  assert.equal(result.blockKind, null);
  assert.equal(result.markerVerdict, 'PASS');
  assert.deepEqual([...BLOCK_KINDS].sort(), ['coverage', 'evidence', 'finding', 'infrastructure', 'maintainability', 'stage-invalid', 'stage-missing']);
});
