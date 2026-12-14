import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateReview, evidenceReasons } from '../src/native/verdict.mjs';
import { buildRecordIndex, filterEvidenceChecks } from '../src/native/evidence/manifest.mjs';
import { appendEvidenceReport, evidenceTask } from '../src/native/stage-tasks.mjs';
import { completed } from './support/stage-fixtures.mjs';

const scoutOnly = [completed('review-context-scout', { test_harness: 'present' })];

const manifest = { source: 'human', sha256: 'a'.repeat(64) };
const conflict = {
  status: 'conflict',
  checks: [{
    id: 'E1', record: '328.5 -> 329.6: next request cached 1536', test_path: 'gateway/service/cache_history_test.go', test_line: 178,
    expected: 'next request cached 0', observed: 'next request cached 1536', verdict: 'conflict', reason: 'the next request was not cold',
  }],
};

test('a clean ok evidence result is accepted', () => {
  assert.deepEqual(evidenceReasons({ status: 'ok', checks: [{ ...conflict.checks[0], expected: 'next request cached 1536', verdict: 'ok' }] }, true), []);
});

test('a conflict blocks with its stable evidence id', () => {
  assert.deepEqual(evidenceReasons(conflict, true), ['evidence contradicted: E1']);
});

test('a conflict without an id is still a block, but names the missing identity', () => {
  assert.deepEqual(evidenceReasons({ status: 'conflict', checks: [] }, true), ['evidence conflict without a stable evidence id']);
});

test('an ok status cannot hide a conflict check', () => {
  assert.deepEqual(evidenceReasons({ status: 'ok', checks: [conflict.checks[0]] }, true), ['evidence contradicted: E1']);
});

test('an id-less conflict check blocks even under ok', () => {
  assert.deepEqual(evidenceReasons({ status: 'ok', checks: [{ id: '', verdict: 'conflict' }] }, true), ['evidence check without a stable evidence id']);
});

test('a conflict reason also names checks that could not be proven', () => {
  assert.deepEqual(evidenceReasons({
    status: 'conflict',
    checks: [conflict.checks[0], { id: 'E9', verdict: 'not_proven' }],
  }, true), ['evidence contradicted: E1; not proven: E9']);
  // Late obligations are advisory by proof, never by absence: a late-only answer
  // that still returned a block would refuse a change on nothing but advisory rows.
  assert.deepEqual(evidenceReasons({ status: 'ok', checks: [], late: [{ id: 'E-late' }] }, true), []);
});

test('staged evidence and invalid citations block the review', () => {
  const reviewer = { exitCode: 0, aborted: false, yieldStatus: 'success', text: 'Report.\n\nREVIEW_RESULT=PASS' };
  const result = evaluateReview({
    reviewer,
    stages: [],
    profile: 'spec-docs',
    lanes: [],
    stagedEvidencePaths: ['evidence/records.json'],
    evidenceCitationReasons: ['evidence E1 test line 999 is outside test.go (3 lines)'],
  });
  assert.ok(result.reasons.includes('evidence files are staged: evidence/records.json; evidence must be committed in an owner-approved base commit'));
  assert.ok(result.reasons.includes('evidence E1 test line 999 is outside test.go (3 lines)'));
});

test('missing or unproven evidence blocks when the manifest requires it', () => {
  assert.deepEqual(evidenceReasons(null, true), ['evidence required: no evidence manifest and no owner waiver in the base revision']);
  assert.deepEqual(evidenceReasons({ status: 'not_proven', reason: 'hash mismatch', checks: [] }, true), ['evidence reconciliation not proven: hash mismatch']);
  assert.deepEqual(evidenceReasons({ status: 'ok', checks: [] }, true), ['evidence reconciliation returned no checks']);
});

test('a base-revision waiver and an unborn HEAD allow the review without the evidence stage', () => {
  assert.deepEqual(evidenceReasons({ status: 'waived', checks: [], waiver: { owner: 'o', reason: 'r', scope: ['**'], expiry: '2099-01-01' } }, true), []);
  assert.deepEqual(evidenceReasons({ status: 'not-applicable', checks: [] }, true), []);
});

test('missing and failed base evidence block with the exact reason', () => {
  assert.deepEqual(
    evidenceReasons({ status: 'missing', checks: [], reason: 'evidence manifest missing at HEAD:evidence/manifest.json' }, true),
    ['evidence required: evidence manifest missing at HEAD:evidence/manifest.json'],
  );
  assert.deepEqual(
    evidenceReasons({ status: 'failed', checks: [], reason: 'hash mismatch' }, true),
    ['evidence reconciliation not proven: hash mismatch'],
  );
});

test('the host-owned report records the waiver details', () => {
  const out = appendEvidenceReport('Report.\n\nREVIEW_RESULT=PASS', {
    status: 'waived', checks: [], waiver: { owner: 'stas', reason: 'bootstrap', scope: ['**'], expiry: '2099-01-01' },
  }, { source: 'owner-waived' });
  assert.match(out, /source: owner-waived/);
  assert.match(out, /Waiver: owner stas; reason bootstrap; scope \*\*; expiry 2099-01-01/);
  assert.match(out, /REVIEW_RESULT=PASS$/);
});

test('the host-owned report section names the source, hash and check', () => {
  const text = 'Report body.\n\nREVIEW_RESULT=PASS';
  const out = appendEvidenceReport(text, conflict, manifest);
  assert.match(out, /### Evidence/);
  assert.match(out, /source: human; sha256: aaaaaaaaaaaa/);
  assert.match(out, /E1 \[conflict\]: record 328\.5 -> 329\.6/);
  assert.match(out, /test gateway\/service\/cache_history_test\.go:178/);
  assert.match(out, /REVIEW_RESULT=PASS$/);
});

test('the host-owned report names missing fields and the assertion line for a not_proven check', () => {
  const out = appendEvidenceReport('Report body.\n\nREVIEW_RESULT=BLOCK', {
    status: 'not_proven',
    checks: [{
      id: 'E9', record: 'records', test_path: 'tests/contract-parity.test.mjs', test_line: 50,
      expected: 'fingerprint fnv1a64-x', observed: '', verdict: 'not_proven',
      reason: 'no measured record provides the fingerprint; append PREFLIGHT_CONTRACT={...}',
      missing_fields: ['contract.fingerprint'], assertion: 'assert.equal(preflight.fingerprint, EXPECTED)',
    }],
  }, manifest);
  assert.match(out, /E9 \[not_proven\]/);
  assert.match(out, /missing contract\.fingerprint/);
  assert.match(out, /assertion: assert\.equal\(preflight\.fingerprint, EXPECTED\)/);
  assert.match(out, /REVIEW_RESULT=BLOCK$/);
});

test('no evidence means the report is unchanged', () => {
  const text = 'Report body.\n\nREVIEW_RESULT=BLOCK';
  assert.equal(appendEvidenceReport(text, null, null), text);
});

test('an internal-test not_proven still blocks without a named, measured run', () => {
  assert.deepEqual(evidenceReasons({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'internal-test', verdict: 'not_proven',
      test_path: 'gateway/service/cache_forecast_guard_test.go', test_line: 42,
      expected: 'next forecast 0', observed: 'test PASS (internal run)', record: 'records',
      reason: 'no independent external observation of the third provider request',
    }],
  }, true), ['evidence not proven: E1']);
});

test('a deployment-execution not_proven still blocks without a measured effect', () => {
  assert.deepEqual(evidenceReasons({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'deployment-execution', verdict: 'not_proven',
      test_path: 'deploy/script_test.go', test_line: 7,
      expected: 'fake run ok', observed: 'fake run PASS', record: 'records',
      reason: 'no honest external observation of the deploy run',
    }],
  }, true), ['evidence not proven: E1']);
});

test('an internal not_proven for a never-measured behavior still blocks', () => {
  assert.deepEqual(evidenceReasons({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'deployment-execution', verdict: 'not_proven',
      test_path: 'deploy_test.go', test_line: 9,
      expected: 'fake run ok', observed: '', record: 'records',
      reason: 'the records do not cover this scenario; the deploy script was never executed under its fake',
    }],
  }, true), ['evidence not proven: E1']);
});

test('an external-provider not_proven still blocks with its id', () => {
  assert.deepEqual(evidenceReasons({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'external-provider', verdict: 'not_proven',
      test_path: 'gateway/service/cache_history_test.go', test_line: 178,
      expected: 'next forecast 0', observed: '', record: 'records',
      reason: 'no external observation covers the third request',
    }],
  }, true), ['evidence not proven: E1']);
});

test('an internal conflict that only names a missing external observation is not a contradiction', () => {
  assert.deepEqual(evidenceReasons({
    status: 'conflict',
    checks: [{
      id: 'E1', behavior_kind: 'internal-test', verdict: 'conflict',
      test_path: 'gateway/service/cache_forecast_guard_test.go', test_line: 42,
      expected: 'next forecast 0', observed: '', record: 'records.md bullet',
      reason: 'независимого внешнего наблюдения третьего запроса нет',
    }],
  }, true), ['evidence not proven: E1']);
});

test('Given a cache test, the gate trusts HEAD assertions over model ok, conflict and claimed deterministic hits', () => {
  const check = {
    id: 'E1', behavior_kind: 'internal-test', verdict: 'ok', test_path: 'guard_test.go', test_line: 102,
    scenario: 'warm-third', field: 'forecast', value_type: 'number', unit: 'tokens', test_name: 'TestForecast',
    expected: '0', observed: '0', record: 'forecast=0', record_id: 'E-cache-1', deterministic: 'exact observation forecast',
  };
  const assess = row => evidenceReasons({ status: 'ok', checks: [check], sections: buildRecordIndex(`## Cache\nBehavior: internal-test\n${JSON.stringify(row)}`) }, true);
  const data = { test_name: 'TestForecast', outcome: 'PASS', scenario: 'warm-third', unit: 'tokens', assertions: { forecast: 0 } };
  assert.deepEqual(assess(data), []);
  assert.deepEqual(assess({ ...data, assertions: {} }), ['evidence not proven: E1']);
  assert.deepEqual(assess({ ...data, assertions: { forecast: 1536 } }), ['evidence contradicted: E1']);
  assert.deepEqual(assess({ ...data, scenario: 'cold-third', assertions: { forecast: 1536 } }), ['evidence not proven: E1']);
  assert.deepEqual(evidenceReasons({ status: 'ok', checks: [check] }, true), ['evidence not proven: E1']);
});

test('Given a nonempty admission of missing third-request data, the gate names the gap instead of contradiction or suppression', () => {
  const check = {
    id: 'E1', verdict: 'conflict', test_path: 'guard_test.go', test_line: 102, expected: 'Cached[guard-fb] == 0',
    observed: 'В измерении третий прогноз кода равен 0, но данных о фактически наблюдённых поставщиком кэш-токенах третьего запроса нет.',
    record: 'Независимого внешнего наблюдения кэш-токенов третьего запроса нет: ноль — это прогноз кода после калибровки, а не замер поставщика',
  };
  const input = { status: 'conflict', checks: [check] };
  const { evidence } = filterEvidenceChecks(input, { records: check.record, changedPaths: ['guard_test.go'] });
  for (const evidenceReconciliation of [input, evidence]) {
    const result = evaluateReview({
      reviewer: { exitCode: 0, aborted: false, yieldStatus: 'success', text: 'REVIEW_RESULT=PASS' },
      stages: scoutOnly, profile: 'spec-docs', lanes: [], evidenceReconciliation, evidenceRequired: true,
    });
    assert.deepEqual(result.reasons, ['evidence not proven: E1']);
    assert.equal(result.verdictClass, 'EVIDENCE_GAP');
    assert.match(result.notes.join(' '), /evidence E1 not proven:/);
    assert.doesNotMatch(result.notes.join(' '), /suppressed|contradicted/);
  }
});

test('suppressed checks are recorded as one deduped note each and never as a blocker', () => {
  const reviewer = { exitCode: 0, aborted: false, yieldStatus: 'success', text: 'Report.\n\nREVIEW_RESULT=PASS' };
  const result = evaluateReview({
    reviewer,
    stages: scoutOnly,
    profile: 'spec-docs',
    lanes: [],
    evidenceReconciliation: {
      status: 'ok',
      checks: [],
      suppressed: [
        { id: 'E1', suppression: 'unrelated to the changed paths: gateway/service/cache_forecast_guard_test.go is not in this diff' },
        { id: 'E1', suppression: 'unrelated to the changed paths: gateway/service/cache_forecast_guard_test.go is not in this diff' },
      ],
    },
    evidenceRequired: true,
  });
  assert.equal(result.pass, true, result.reasons.join('; '));
  assert.equal(result.verdictClass, 'PASS');
  assert.equal(result.notes.filter(note => note.includes('evidence E1 suppressed')).length, 1);
});

test('a blocking external gap is classified EVIDENCE_GAP in the header class', () => {
  const reviewer = { exitCode: 0, aborted: false, yieldStatus: 'success', text: 'Report.\n\nREVIEW_RESULT=BLOCK' };
  const result = evaluateReview({
    reviewer,
    stages: scoutOnly,
    profile: 'spec-docs',
    lanes: [],
    evidenceReconciliation: {
      status: 'not_proven',
      checks: [{
        id: 'E9', behavior_kind: 'external-provider', verdict: 'not_proven',
        test_path: 'a_test.go', test_line: 1, expected: 'x', observed: '', record: 'r',
        reason: 'The provider was never observed for the third request. A second sentence follows.',
      }],
    },
    evidenceRequired: true,
  });
  assert.equal(result.pass, false);
  assert.equal(result.verdictClass, 'EVIDENCE_GAP');
  assert.ok(result.notes.some(note => note.startsWith('evidence E9 not proven: The provider was never observed')), result.notes.join('\n'));
  assert.equal(result.notes.filter(note => note.startsWith('evidence E9 not proven')).length, 1);
});

test('the evidence task names the materialized manifest, records and conflict rule', () => {
  const task = evidenceTask({
    snapshotDir: '/tmp/snap',
    evidenceDir: '/tmp/snap/.review/evidence',
    manifest: { records: 'records.json', sha256: 'abc' },
    changedPaths: ['gateway/service/cache_history_test.go'],
  });
  assert.match(task, /\/tmp\/snap\/\.review\/evidence\/manifest\.json/);
  assert.match(task, /\/tmp\/snap\/\.review\/evidence\/records\.json/);
  assert.match(task, /gateway\/service\/cache_history_test\.go/);
  assert.match(task, /different observed behavior/);
});
