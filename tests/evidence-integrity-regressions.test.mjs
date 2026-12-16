import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  buildRecordIndex,
  composeTieredEvidence,
  lintRecords,
  reconcileEvidenceCheck,
  sha256,
} from '../src/native/evidence/manifest.mjs';
import {
  lookupAssertionCandidate,
  scanAssertionSites,
  validateAssertionAnchor,
} from '../src/native/evidence/assertion-anchor.mjs';
import { attachAssertionLines, markLateObligations } from '../src/native/native-review.mjs';
import { requireAssertions } from '../src/native/evidence/round.mjs';
import { assertionLedger, assertionSite } from '../src/domain/review-assertions.mjs';
import { checkEvidence } from '../src/application/evidence-check.mjs';
import { evidenceAdmission } from '../src/domain/review-policy.mjs';

const records = [
  '## Run',
  'Behavior: internal-test',
  JSON.stringify({
    scenario: 'tag appears on the second publication probe',
    unit: 'tests/a.test.mjs:262',
    test_name: 'publication fallback refuses when the tag appears on the second probe',
    outcome: 'PASS',
    assertions: { error: { code: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED', phase: 'pushing' } },
  }),
].join('\n');

const check = {
  id: 'F-1',
  record_id: 'E-run-1',
  scenario: 'tag appears on the second publication probe',
  field: 'error.code',
  value_type: 'string',
  unit: 'tests/a.test.mjs:239',
  test_name: 'publication fallback refuses when the tag appears on the second probe',
  behavior_kind: 'internal-test',
  test_path: 'tests/a.test.mjs',
  test_line: 261,
  expected: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED',
  verdict: 'not_proven',
  missing_fields: ['assertions.error.code'],
};

function reconcile(overrides = {}) {
  const value = { ...check, ...overrides };
  return reconcileEvidenceCheck(value, { sections: buildRecordIndex(records), records });
}

test('Given a model-returned assertions.<field> alias, When the row has that field, Then the check is proven', () => {
  assert.equal(reconcile().verdict, 'ok');
  assert.equal(reconcile({ missing_fields: ['error.code'] }).verdict, 'ok');
  assert.equal(reconcile({ missing_fields: ['error.code', 'assertions.error.code'] }).verdict, 'ok');
});

test('Given a model-returned field with an assertions. prefix, When the row carries the logical field, Then the matcher still proves it', () => {
  assert.equal(reconcile({ field: 'assertions.error.code' }).verdict, 'ok');
  const ledgerCheck = { ...check, field: 'assertions.error.code', verdict: 'ok', observed: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED',
    record_id: 'E-run-1', test_path: 'tests/a.test.mjs', test_line: 261, assertion: 'assert.equal(result.error.code, "AUTHORITY_RUNNER_RECONCILE_REQUIRED");',
    deterministic: 'exact observation error.code' };
  const matched = reconcile(ledgerCheck);
  assert.equal(matched.verdict, 'ok');
  const ledger = assertionLedger({ checks: [{ ...matched, behavior_kind: 'internal-test' }], status: 'ok', provenance: 'base',
    baseSha: 'head' }, { headOid: 'head', treeOid: 'tree', round: 1 });
  assert.equal(ledger.entries[0].identity.field, 'error.code');
});

test('Given a genuinely different missing measured field, When only the named field is measured, Then the check stays not_proven and names the extra field', () => {
  const result = reconcile({ missing_fields: ['assertions.error.code', 'error.phase'] });
  assert.equal(result.verdict, 'not_proven');
  assert.match(result.reason, /error\.phase/u);
});

test('Given a not_proven check with no reason, When a row does not match, Then the matcher supplies the concrete reason instead of returning an empty one', () => {
  const result = reconcile({ reason: undefined, scenario: 'another scenario' });
  assert.equal(result.verdict, 'not_proven');
  assert.ok(typeof result.reason === 'string' && result.reason.length > 0);
});

test('Given a check whose unit is a test locator, When a compatible row has a different locator line, Then the role of unit does not block proof', () => {
  assert.equal(reconcile().verdict, 'ok');
  assert.equal(reconcile({ unit: 'tests/a.test.mjs' }).verdict, 'ok');
  assert.equal(reconcile({ unit: 'calls' }).verdict, 'ok', 'a locator row is dimensionless, not a conflicting dimension');
  const other = reconcileEvidenceCheck({ ...check, unit: 'calls' }, {
    sections: buildRecordIndex(records.replace('tests/a.test.mjs:262', 'rows')),
    records: records.replace('tests/a.test.mjs:262', 'rows'),
  });
  assert.equal(other.verdict, 'not_proven', 'two real dimensions still have to match');
});

const source = [
  "it('falls back on a moved branch', () => {",
  '  assert.equal(result.outcome, "APPLIED");',
  '});',
  "it('rejects a moved remote without verified rejection', async () => {",
  '  const stored = await store.get();',
  '  assert.equal(stored.value.phase, "before-push");',
  '  await assert.rejects(() => run(), (error) => error.code === "AUTHORITY_RUNNER_RECONCILE_REQUIRED" && error.phase === "pushing");',
  '});',
].join('\n');

test('Given an assertion line inside another test, When the anchor is validated, Then ownership is rejected', () => {
  const line = 2;
  const wrong = validateAssertionAnchor({
    source, testPath: 'tests/a.test.mjs', testLine: line, testName: 'rejects a moved remote without verified rejection',
    field: 'outcome', expected: 'APPLIED',
  });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /belongs to test falls back on a moved branch/u);
  const right = validateAssertionAnchor({
    source, testPath: 'tests/a.test.mjs', testLine: line, testName: 'falls back on a moved branch',
    field: 'outcome', expected: 'APPLIED',
  });
  assert.equal(right.ok, true, right.reason);
});

test('Given a non-assertion line, When validated, Then the anchor is not trusted while a legitimate assertion remains usable', () => {
  const assignment = validateAssertionAnchor({
    source, testPath: 'tests/a.test.mjs', testLine: 5, testName: 'rejects a moved remote without verified rejection',
    field: 'error.code', expected: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED',
  });
  assert.equal(assignment.ok, false);
  assert.match(assignment.reason, /not inside an assertion call/u);
  const predicate = validateAssertionAnchor({
    source, testPath: 'tests/a.test.mjs', testLine: 7, testName: 'rejects a moved remote without verified rejection',
    field: 'error.code', expected: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED',
  });
  assert.equal(predicate.ok, true, predicate.reason);
});

test('Given a table-driven test whose name is built from a template, When a generated name is cited, Then ownership still resolves to its assertion', () => {
  const dynamic = [
    'test(`publication fallback ${tag ? "refuses on tag" : "verifies clean base"}`, async () => {',
    '  await assert.rejects(() => push(), (error) => error.code === "AUTHORITY_RUNNER_RECONCILE_REQUIRED");',
    '});',
  ].join('\n');
  const anchor = validateAssertionAnchor({
    source: dynamic, testPath: 'tests/a.test.mjs', testLine: 2,
    testName: 'publication fallback refuses on tag', field: 'error.code',
    expected: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED',
  });
  assert.equal(anchor.ok, true, anchor.reason);
  const candidates = scanAssertionSites(dynamic, 'tests/a.test.mjs');
  const site = candidates.find(candidate => candidate.test_line === 2).site;
  assert.equal(lookupAssertionCandidate(candidates, site, 'publication fallback verifies clean base').candidate.test_line, 2);
});

test('Given an array assertion, When the host validates the cited line, Then the JSON array expectation is checked structurally', () => {
  const arraySource = [
    "it('archive test', () => {",
    '  assert.deepEqual(stagedPaths, [".specs/kernel/TASKS.md"]);',
    '});',
  ].join('\n');
  const anchor = validateAssertionAnchor({
    source: arraySource, testPath: 'tests/a.test.mjs', testLine: 2, testName: 'archive test',
    field: 'stagedPaths', expected: '[".specs/kernel/TASKS.md"]',
  });
  assert.equal(anchor.ok, true, anchor.reason);
});

test('Given the same assertion text in two test blocks, When candidates are looked up, Then the test name chooses the right line', () => {
  const duplicate = [
    "it('first', () => {",
    '  assert.equal(result.error.code, "A");',
    '});',
    "it('second', () => {",
    '  assert.equal(result.error.code, "A");',
    '});',
  ].join('\n');
  const candidates = scanAssertionSites(duplicate, 'tests/a.test.mjs');
  const site = candidates.find(candidate => candidate.test_line === 2).site;
  assert.equal(lookupAssertionCandidate(candidates, site, 'second').candidate.test_line, 5);
  assert.equal(lookupAssertionCandidate(candidates, site, 'first').candidate.test_line, 2);
  assert.equal(lookupAssertionCandidate(candidates, site, 'third').candidate, null);
});

test('Given an internal-test check claiming another test block, When host attaches the assertion, Then an ok check becomes not_proven', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evidence-anchor-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  await writeFile(path.join(dir, 'a.test.mjs'), `${source}\n`);
  const base = {
    record_id: 'E-run-1', test_path: 'a.test.mjs', test_name: 'rejects a moved remote without verified rejection',
    behavior_kind: 'internal-test', scenario: 'moved', unit: 'calls', value_type: 'string',
    verdict: 'ok', observed: 'APPLIED',
  };
  const [wrong, right, contradicted] = await attachAssertionLines(dir, [
    { ...base, id: 'E-wrong', test_line: 2, field: 'outcome', expected: 'APPLIED' },
    { ...base, id: 'E-right', test_line: 7, field: 'error.code', expected: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED' },
    { ...base, id: 'E-conflict', test_line: 2, field: 'outcome', expected: 'OTHER', verdict: 'conflict' },
  ]);
  assert.equal(wrong.verdict, 'not_proven');
  assert.equal(wrong.assertion_trusted, false);
  assert.match(wrong.reason, /assertion citation not verified/u);
  assert.equal(right.verdict, 'ok');
  assert.equal(right.assertion_trusted, true);
  assert.equal(contradicted.verdict, 'not_proven', 'a contradiction built on the wrong test block is not retained');
  assert.equal(contradicted.assertion_trusted, false);
});

test('Given a carried obligation with no unit and an assertions.<field> alias, When the base row measures the field, Then the host selects the assertion by its test name and proves it', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evidence-legacy-anchor-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  await writeFile(path.join(dir, 'a.test.mjs'), [
    "it('target', () => {",
    '  assert.equal(result.error.code, "AUTHORITY_RUNNER_RECONCILE_REQUIRED");',
    '});',
    "it('other', () => {",
    '  assert.equal(result.error.code, "AUTHORITY_RUNNER_RECONCILE_REQUIRED");',
    '});',
  ].join('\n'));
  const site = assertionSite('assert.equal(result.error.code, "AUTHORITY_RUNNER_RECONCILE_REQUIRED");');
  const records = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 's', unit: 'a.test.mjs:5', test_name: 'target', outcome: 'PASS',
      assertions: { error: { code: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED' } } })].join('\n');
  const required = [{
    id: 'prior', line: 2, missingFields: ['assertions.error.code'],
    anchor: { path: 'a.test.mjs', site, known: {
      test_name: 'target', behavior_kind: 'internal-test', scenario: 's', field: 'error.code',
      value_type: 'string', expected: 'AUTHORITY_RUNNER_RECONCILE_REQUIRED', missing_fields: ['assertions.error.code'],
    } },
  }];
  const evidence = { checks: [], status: 'ok', provenance: 'base', baseSha: 'base' };
  const result = await requireAssertions(evidence, required, { headOid: 'base', treeOid: 'tree', round: 2 }, dir, {
    sections: buildRecordIndex(records), records,
  });
  assert.equal(result.status, 'ok', JSON.stringify(result.checks));
  assert.equal(result.checks[0].verdict, 'ok');
  assert.equal(result.checks[0].assertion_trusted, true);
  assert.equal(result.checks[0].test_line, 2);
  const ledger = assertionLedger(result, { headOid: 'base', treeOid: 'tree', round: 2 });
  assert.equal(ledger.entries[0].verified, true, JSON.stringify(ledger.entries[0]));
  assert.deepEqual(result.checks[0].missing_fields, []);
});

test('Given an asserted array, When the row carries the exact array, Then deep equality proves it and order or content changes stay not_proven/conflict', () => {
  const arrayRecords = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'archive', unit: 'tests/a.test.mjs:636', test_name: 'archive test', outcome: 'PASS',
      assertions: { stagedPaths: ['.specs/kernel/TASKS.md'] } })].join('\n');
  const arrayCheck = {
    id: 'F-array', record_id: 'E-run-1', scenario: 'archive', unit: 'tests/a.test.mjs:636',
    test_name: 'archive test', behavior_kind: 'internal-test', test_path: 'tests/a.test.mjs', test_line: 636,
    field: 'stagedPaths', value_type: 'array', expected: '[".specs/kernel/TASKS.md"]', verdict: 'not_proven',
  };
  const base = { sections: buildRecordIndex(arrayRecords), records: arrayRecords };
  const result = reconcileEvidenceCheck(arrayCheck, base);
  assert.equal(result.verdict, 'ok', result.reason);
  assert.equal(result.observed, '[".specs/kernel/TASKS.md"]');
  const conflict = reconcileEvidenceCheck({ ...arrayCheck, expected: '[".specs/kernel/README.md"]' }, base);
  assert.equal(conflict.verdict, 'conflict');
  const scalar = reconcileEvidenceCheck({ ...arrayCheck, value_type: 'string', expected: '.specs/kernel/TASKS.md' }, base);
  assert.equal(scalar.verdict, 'not_proven');
});

test('Given a previously open assertion site, When the model rephrases its unit on unchanged test bytes, Then it is a recheck, not a new late advisory', async t => {
  const parent = await mkdtemp(path.join(tmpdir(), 'late-anchor-'));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parent, 'repo');
  // MarkLate only reads Git trees; no model or working-tree mutation is involved.
  execFileSync('git', ['init', '-q', repo]);
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
  const blob = text => git(['hash-object', '-w', '--stdin'], text);
  const tree = rows => git(['mktree'], rows.join('\n') + '\n');
  const line = 'assert.equal(row.writes, 0);';
  const previousTree = tree([`100644 blob ${blob(`${line}\n`)}\tstart.test.js`]);
  const currentTree = tree([`100644 blob ${blob(`${line}\n`)}\tstart.test.js`, `100644 blob ${blob('v2\n')}\tcode.js`]);
  const site = assertionSite(line);
  const check = {
    id: 'E-new', record_id: 'E-start-1', test_path: 'start.test.js', test_line: 1, assertion: line,
    test_name: 'restart', behavior_kind: 'internal-test', scenario: 'cold', field: 'writes',
    unit: 'start.test.js:1', value_type: 'number', expected: '0', observed: '', verdict: 'not_proven',
  };
  const previous = {
    treeOid: previousTree,
    blockers: [{ id: 'F-open', rule: 'evidence' }],
    pendingRechecks: [],
    assertions: { schema: 'review-assertions@1', entries: [{
      id: 'F-open', stable: false, verdict: 'not_proven',
      anchor: { path: 'start.test.js', site, known: {
        test_name: 'restart', behavior_kind: 'internal-test', scenario: 'cold', field: 'writes',
        value_type: 'number', expected: '0', unit: 'calls',
      } },
    }] },
  };
  const result = await markLateObligations({
    env: process.env,
    evidenceResult: { status: 'not_proven', checks: [check], provenance: 'base', baseSha: 'head' },
    previous, scope: { repo, treeOid: currentTree, headOid: 'head' }, snapshot: { treeOid: currentTree }, onProgress: () => {},
  });
  assert.equal(result.late, undefined, JSON.stringify(result.late));
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].id, 'E-new');
});

test('Given malformed and contradictory author rows, When records are linted, Then reserved outcome, misplaced keys and duplicate conflicts are named', () => {
  const malformed = [
    '## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 's', unit: 'u', test_name: 't', outcome: 'APPLIED', assertions: { outcome: 'APPLIED' } }),
    JSON.stringify({ scenario: 's', unit: 'u', test_name: 't', outcome: 'PASS', ok: false, assertions: { ok: false } }),
    JSON.stringify({ scenario: 'dup', unit: 'u', test_name: 't', outcome: 'PASS', assertions: { x: 1 } }),
    JSON.stringify({ scenario: 'dup', unit: 'u', test_name: 't', outcome: 'PASS', assertions: { x: 2 } }),
  ].join('\n');
  const issues = lintRecords(malformed);
  const codes = issues.map(issue => issue.code);
  assert.ok(codes.includes('reserved-outcome'), JSON.stringify(issues));
  assert.ok(codes.includes('misplaced-assertion-key'), JSON.stringify(issues));
  assert.ok(codes.includes('conflicting-rows'), JSON.stringify(issues));
});

test('Given an obligation with another genuinely missing field, When dry-run templates are generated, Then no template claims that one row closes it', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evidence-template-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const evidenceDir = path.join(dir, 'evidence');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(evidenceDir, { recursive: true });
  const records = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'warm', unit: '1', test_name: 'T', outcome: 'PASS', assertions: { x: 0 } })].join('\n');
  await writeFile(path.join(evidenceDir, 'records.md'), records);
  await writeFile(path.join(evidenceDir, 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope: ['src/**'], records: 'records.md', sha256: sha256(records), source: 'human',
  }));
  const blocker = {
    id: 'F-extra', rule: 'evidence', paths: ['src/a.mjs'], line: 1, expected: '0', observed: '', disposition: 'not_proven',
    measurement: { recordId: 'E-run-1', scenario: 'warm', field: 'x', unit: '1', valueType: 'number',
      testName: 'T', behavior: 'internal-test', missingFields: ['assertions.x', 'y'] },
  };
  const result = await checkEvidence({ repo: dir, blockers: [blocker] });
  assert.equal(result.missing, 1);
  assert.equal(result.templates.length, 0);
  assert.equal(result.obligations[0].template, undefined);
  assert.match(result.obligations[0].templateUnavailable, /y|settle/u);
});

test('Given an array-typed obligation, When dry-run builds a row template, Then the template carries an array that the matcher actually proves', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evidence-array-template-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const evidenceDir = path.join(dir, 'evidence');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(evidenceDir, { recursive: true });
  const records = ['## Run', 'Behavior: internal-test', '- prose only'].join('\n');
  await writeFile(path.join(evidenceDir, 'records.md'), records);
  await writeFile(path.join(evidenceDir, 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope: ['src/**'], records: 'records.md', sha256: sha256(records), source: 'human',
  }));
  const blocker = {
    id: 'F-array', rule: 'evidence', paths: ['src/a.mjs'], line: 1, expected: '[".specs/kernel/TASKS.md"]',
    observed: '', disposition: 'not_proven',
    measurement: { recordId: 'E-run-1', scenario: 'archive', field: 'stagedPaths', unit: 'tests/a.test.mjs:636',
      valueType: 'array', testName: 'archive test', behavior: 'internal-test', missingFields: ['stagedPaths'] },
  };
  const result = await checkEvidence({ repo: dir, blockers: [blocker] });
  assert.equal(result.missing, 1);
  assert.equal(result.templates.length, 1);
  assert.deepEqual(JSON.parse(result.templates[0].template).assertions.stagedPaths, ['.specs/kernel/TASKS.md']);
});

test('Given base external records and staged internal records, When tiered evidence is composed, Then external comes only from base and staged external is ignored', () => {
  const baseRecords = [
    '## [E-ext-1] Provider', 'Behavior: external-provider',
    JSON.stringify({ scenario: 'provider', provider: 'api', live: true, http_status: 200, unit: '1', value: 3 }),
  ].join('\n');
  const stagedRecords = [
    '## [E-int-1] Internal', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'internal', unit: '1', test_name: 'T', outcome: 'PASS', assertions: { x: 1 } }),
    '## [E-ext-staged] Staged provider', 'Behavior: external-provider',
    JSON.stringify({ scenario: 'provider', provider: 'api', live: true, http_status: 200, unit: '1', value: 99 }),
  ].join('\n');
  const base = {
    status: 'valid', baseSha: 'head', manifest: { provider: 'base', scope: ['src/**'] },
    records: baseRecords, sections: buildRecordIndex(baseRecords, null),
  };
  const staged = {
    status: 'valid', manifest: { provider: 'staged', scope: ['src/**'] },
    records: stagedRecords, sections: buildRecordIndex(stagedRecords, null),
  };
  const effective = composeTieredEvidence({ base, staged, headOid: 'head' });
  assert.equal(effective.provenance, 'mixed');
  assert.deepEqual(effective.sections.map(section => section.id), ['E-ext-1', 'E-int-1']);
  assert.match(effective.records, /E-ext-1/);
  assert.match(effective.records, /E-int-1/);
  assert.doesNotMatch(effective.records, /E-ext-staged/);
  assert.equal(effective.manifest.sha256, sha256(effective.records));
});

test('Given tiered admission, When staged internal evidence is valid without a base, Then it is accepted; staged external without a base is refused', () => {
  const baseMissing = { status: 'missing', sections: [] };
  const internal = { status: 'valid', sections: [{ id: 'E-int', behavior: 'internal-test', observations: [{ key: 'x' }] }] };
  const external = { status: 'valid', sections: [{ id: 'E-ext', behavior: 'external-provider', observations: [{ key: 'x' }] }] };
  assert.equal(evidenceAdmission(['src/a.mjs', 'evidence/records.md'], baseMissing, [], internal).stagedRefused, false);
  assert.equal(evidenceAdmission(['src/a.mjs', 'evidence/records.md'], baseMissing, [], external).stagedRefused, true);
  assert.equal(evidenceAdmission(['src/a.mjs', 'evidence/records.md'], { status: 'valid', sections: [] }, [], { status: 'valid', sections: [{ id: 'E-mix', behavior: 'internal-test', observations: [] }, { id: 'E-ext', behavior: 'external-provider', observations: [{ key: 'x' }] }] }).stagedRefused, false);
  assert.equal(evidenceAdmission(['src/a.mjs', 'evidence/records.md'], baseMissing, [], { status: 'failed', reason: 'bad hash' }).stagedRefused, true);
});
