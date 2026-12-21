// The fix round is a filter over the difference from the last reviewed tree. These tests pin the
// boundary: it may only run for a small, self-contained correction of a blocked tree, and its
// verdict can never be PASS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixRoundEligibility, fixRoundVerdict, FIX_ROUND_MAX_PATHS, FIX_ROUND_MAX_BYTES } from '../src/domain/fix-round-scope.mjs';

const blocked = {
  verdict: 'BLOCK', treeOid: 'a'.repeat(40), blockers: [{ id: 'F-1', rule: 'finding' }], unresolved: [],
};
const base = {
  previous: blocked,
  deltaPaths: ['src/a.mjs'],
  deltaBytes: 1200,
  stagedPaths: ['src/a.mjs', 'tests/a.test.mjs'],
  baseEvidenceStatus: 'waived',
  env: {},
};

test('Given a small correction of a blocked tree, When checked, Then it may run as a fix round', () => {
  assert.deepEqual(fixRoundEligibility(base), { eligible: true, reason: null });
  assert.deepEqual(fixRoundEligibility({ ...base, env: { OMP_REVIEW_KIT_FIX_ROUND: 'off' } }), { eligible: false, reason: 'disabled' });
  assert.deepEqual(fixRoundEligibility({ ...base, previous: { ...blocked, verdict: 'PASS' } }), { eligible: false, reason: 'no-block' });
  assert.deepEqual(fixRoundEligibility({ ...base, previous: null }), { eligible: false, reason: 'no-block' });
  assert.deepEqual(fixRoundEligibility({ ...base, previous: { ...blocked, blockers: [{ rule: 'evidence' }] } }), { eligible: false, reason: 'evidence-open' });
  assert.deepEqual(fixRoundEligibility({ ...base, previous: { ...blocked, unresolved: [{ rule: 'procedural' }] } }), { eligible: false, reason: 'unresolved' });
  assert.deepEqual(fixRoundEligibility({ ...base, baseEvidenceStatus: 'missing' }), { eligible: false, reason: 'evidence-gate' });
  assert.deepEqual(fixRoundEligibility({ ...base, baseEvidenceStatus: 'failed' }), { eligible: false, reason: 'evidence-gate' });
  assert.deepEqual(fixRoundEligibility({ ...base, deltaPaths: ['src/new.mjs'], stagedPaths: ['src/a.mjs'] }), { eligible: false, reason: 'outside-staged' });
  assert.deepEqual(fixRoundEligibility({ ...base, deltaPaths: ['evidence/records.md'], stagedPaths: ['evidence/records.md'] }), { eligible: false, reason: 'evidence-path' });
  assert.deepEqual(fixRoundEligibility({ ...base, deltaPaths: [], stagedPaths: [] }), { eligible: false, reason: 'empty-delta' });
  const many = Array.from({ length: FIX_ROUND_MAX_PATHS + 1 }, (_, index) => `src/f${index}.mjs`);
  assert.deepEqual(fixRoundEligibility({ ...base, deltaPaths: many, stagedPaths: many }), { eligible: false, reason: 'too-many-paths' });
  assert.deepEqual(fixRoundEligibility({ ...base, deltaBytes: FIX_ROUND_MAX_BYTES + 1 }), { eligible: false, reason: 'too-large' });
  assert.deepEqual(fixRoundEligibility({ ...base, previewCoverage: true }), { eligible: false, reason: 'preview' });
});

test('Given a test change with active evidence, When checked, Then the fix round is refused because the full gate must judge it', () => {
  const active = { ...base, baseEvidenceStatus: 'valid', deltaPaths: ['tests/a.test.mjs'] };
  assert.deepEqual(fixRoundEligibility(active), { eligible: false, reason: 'tests-changed' });
  assert.deepEqual(fixRoundEligibility({ ...active, deltaPaths: ['src/a.mjs'] }), { eligible: true, reason: null });
});

test('Given a clean or unexplained fix round, When the verdict is read, Then it blocks and requires the full round; a real finding is kept', () => {
  const pass = { pass: true, verdict: 'PASS', verdictClass: 'PASS', blockKind: null, reasons: [], causes: [], markerVerdict: 'PASS' };
  const clean = fixRoundVerdict(pass);
  assert.equal(clean.pass, false);
  assert.equal(clean.verdict, 'BLOCK');
  assert.equal(clean.blockKind, 'full-review-required');
  assert.equal(clean.verdictClass, 'PROCEDURAL');
  assert.equal(clean.markerVerdict, 'PASS');
  const unexplained = fixRoundVerdict({ pass: false, verdict: 'BLOCK', reasons: ['reviewer verdict BLOCK without stage confirmation'], causes: [] });
  assert.equal(unexplained.blockKind, undefined, 'legacy prose is not proof of a clean fix');
  const typed = fixRoundVerdict({ pass: false, verdict: 'BLOCK', markerVerdict: 'BLOCK', unsupportedCleanBlock: true,
    reasons: ['different text'], causes: [{ kind: 'stage-invalid' }], confirmed: [] });
  assert.equal(typed.blockKind, 'full-review-required');
  const finding = { pass: false, verdict: 'BLOCK', blockKind: 'finding', reasons: ['reviewer verdict BLOCK'], causes: [] };
  assert.equal(fixRoundVerdict(finding), finding);
  const findingWithUnsupported = { pass: false, verdict: 'BLOCK', blockKind: 'finding', reasons: ['reviewer verdict BLOCK', 'report lists 1 confirmed finding(s) that no stage confirmed'], causes: [] };
  assert.equal(fixRoundVerdict(findingWithUnsupported), findingWithUnsupported);
});
