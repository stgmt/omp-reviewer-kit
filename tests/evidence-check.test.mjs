// Given/When/Then over the local evidence dry run: a real temporary repository on disk, the real
// record index and matcher the gate uses, and no model, no git and no network. The dry run exists
// to answer "is my edited evidence/records.md enough?" in milliseconds, so the tests care about
// the two things that make the answer trustworthy: the records hash decides whether anything is
// reconciled at all, and an obligation that is not proven leaves a row that is ready to paste.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkEvidence } from '../src/application/evidence-check.mjs';
import { sha256 } from '../src/native/evidence/manifest.mjs';

const RECORDS_NAME = 'records.md';

// A records file whose single structured section measures the cache forecast for one warm run.
const PROVEN_RECORDS = [
  '# Records',
  '',
  '## [E-cache-1] Cache forecast',
  '',
  'Behavior: internal-test',
  '',
  JSON.stringify({ scenario: 'warm-third', unit: 'tokens', test_name: 'TestForecast', outcome: 'PASS', assertions: { forecast: 0 } }),
  '',
].join('\n');

// The same section, measured for another scenario: every check below is a real miss, not a
// malformed file.
const OTHER_SCENARIO_RECORDS = [
  '# Records',
  '',
  '## [E-cache-1] Cache forecast',
  '',
  'Behavior: internal-test',
  '',
  JSON.stringify({ scenario: 'cold', unit: 'tokens', test_name: 'TestForecast', outcome: 'PASS', assertions: { forecast: 7 } }),
  '',
].join('\n');

function manifestFor(records, overrides = {}) {
  return {
    schema: 'review-evidence@1',
    scope: ['src/**'],
    records: RECORDS_NAME,
    sha256: sha256(records),
    source: 'human',
    ...overrides,
  };
}

function repoWithEvidence(t, { records = null, manifest = undefined, recordsName = RECORDS_NAME } = {}) {
  const repo = mkdtempSync(path.join(tmpdir(), 'evidence-check-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  mkdirSync(path.join(repo, 'evidence'), { recursive: true });
  if (records !== null) writeFileSync(path.join(repo, 'evidence', recordsName), records);
  if (manifest !== undefined) {
    const body = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), body);
  }
  return repo;
}

function evidenceBlocker({
  id,
  recordId = 'E-cache-1',
  scenario = 'warm-third',
  field = 'forecast',
  unit = 'tokens',
  valueType = 'number',
  testName = 'TestForecast',
  behavior = 'internal-test',
  expected = '0',
  observed = 'not proven',
  disposition = 'not_proven',
  impact = null,
  paths = ['tests/cache.test.mjs'],
  line = 42,
  measurement = undefined,
} = {}) {
  return {
    id,
    rule: 'evidence',
    paths,
    line,
    expected,
    observed,
    disposition,
    impact,
    measurement: measurement === undefined
      ? { recordId, scenario, field, unit, valueType, testName, behavior }
      : measurement,
  };
}

test('Given a matching records hash and a measured row, When checked, Then the obligation is proven and nothing is missing', async t => {
  const repo = repoWithEvidence(t, { records: PROVEN_RECORDS, manifest: manifestFor(PROVEN_RECORDS) });

  const result = await checkEvidence({ repo, blockers: [evidenceBlocker({ id: 'F-cache' })] });

  assert.equal(result.ok, true);
  assert.deepEqual(result.records, {
    path: 'evidence/records.md',
    sha256: sha256(PROVEN_RECORDS),
    matchesManifest: true,
  });
  assert.equal(result.obligations.length, 1);
  assert.deepEqual(Object.keys(result.obligations[0]).sort(), ['id', 'reason', 'section', 'status']);
  assert.equal(result.obligations[0].id, 'F-cache');
  assert.equal(result.obligations[0].status, 'proven');
  assert.equal(result.obligations[0].section, 'E-cache-1');
  assert.match(result.obligations[0].reason, /measured forecast in E-cache-1 for warm-third \(tokens\)/);
  assert.equal(result.proven, 1);
  assert.equal(result.uncheckable, 0);
  assert.equal(result.missing, 0);
  assert.deepEqual(result.templates, []);
});

test('Given an obligation whose measurement names no section, When the base rows prove it, Then the dry run proves it across sections and emits no template', async t => {
  const repo = repoWithEvidence(t, { records: PROVEN_RECORDS, manifest: manifestFor(PROVEN_RECORDS) });
  const result = await checkEvidence({ repo, blockers: [evidenceBlocker({ id: 'F-carried', recordId: null, unit: '1' })] });
  assert.equal(result.obligations[0].status, 'proven', JSON.stringify(result.obligations));
  assert.equal(result.proven, 1);
  assert.deepEqual(result.templates, []);
});

test('Given a records file that no longer matches the manifest, When checked, Then both hashes are named and no obligation claims to be proven', async t => {
  const staleSha = sha256('what the manifest still pins');
  const repo = repoWithEvidence(t, { records: PROVEN_RECORDS, manifest: manifestFor(PROVEN_RECORDS, { sha256: staleSha }) });
  const actualSha = sha256(PROVEN_RECORDS);

  const result = await checkEvidence({ repo, blockers: [evidenceBlocker({ id: 'F-cache' }), evidenceBlocker({ id: 'F-cache-2' })] });

  assert.equal(result.ok, false);
  assert.match(result.reason, /^records sha256 [0-9a-f]{64} does not match manifest [0-9a-f]{64}$/);
  assert.ok(result.reason.includes(actualSha), result.reason);
  assert.ok(result.reason.includes(staleSha), result.reason);
  assert.deepEqual(result.records, { path: 'evidence/records.md', sha256: actualSha, matchesManifest: false });
  assert.equal(result.obligations.length, 2);
  assert.equal(result.obligations.every(obligation => obligation.status !== 'proven'), true);
  assert.equal(result.obligations.every(obligation => obligation.status === 'uncheckable'), true);
  assert.match(result.obligations[0].reason, /records do not match the manifest sha256/);
  assert.equal(result.proven, 0);
  assert.equal(result.uncheckable, 2);
  // A stale hash leaves the obligations unproven, so the run cannot be green.
  assert.equal(result.missing, 2);
  assert.deepEqual(result.templates, []);
});

test('Given no manifest or a manifest that is not JSON, When checked, Then the reason names the cause instead of throwing', async t => {
  const absent = repoWithEvidence(t, { records: PROVEN_RECORDS });
  const missing = await checkEvidence({ repo: absent, blockers: [evidenceBlocker({ id: 'F-cache' })] });

  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'evidence manifest missing at evidence/manifest.json');

  const broken = repoWithEvidence(t, { records: PROVEN_RECORDS, manifest: '{ "schema": "review-evidence@1",' });
  const invalid = await checkEvidence({ repo: broken });

  assert.equal(invalid.ok, false);
  assert.match(invalid.reason, /evidence manifest is not valid JSON/);
});

test('Given an obligation without a measurement identity, When checked, Then it is uncheckable and the others are still judged', async t => {
  const repo = repoWithEvidence(t, { records: PROVEN_RECORDS, manifest: manifestFor(PROVEN_RECORDS) });
  const noField = {
    recordId: 'E-cache-1', scenario: 'warm-third', unit: 'tokens', valueType: 'number',
    testName: 'TestForecast', behavior: 'internal-test',
  };

  const result = await checkEvidence({
    repo,
    blockers: [
      evidenceBlocker({ id: 'F-blind', measurement: null }),
      evidenceBlocker({ id: 'F-nofield', measurement: noField }),
      evidenceBlocker({ id: 'F-cache' }),
    ],
  });

  assert.deepEqual(result.obligations.map(obligation => [obligation.id, obligation.status]), [
    ['F-blind', 'uncheckable'],
    ['F-nofield', 'uncheckable'],
    ['F-cache', 'proven'],
  ]);
  assert.equal(result.obligations[0].reason, 'obligation carries no measurement identity');
  assert.equal(result.obligations[0].section, null);
  assert.equal(result.obligations[0].template, undefined);
  assert.equal(result.obligations[1].template, undefined);
  assert.equal(result.uncheckable, 2);
  assert.equal(result.proven, 1);
  // An obligation the review never described is not proven either: it cannot turn the run green.
  assert.equal(result.missing, 2);
  assert.deepEqual(result.templates, []);
  assert.equal(result.proven + result.missing, result.obligations.length);
  assert.equal(result.ok, false);
});

test('Given a missed internal-test check, When checked, Then its row template keeps numbers and booleans typed and parses as one line', async t => {
  const repo = repoWithEvidence(t, { records: OTHER_SCENARIO_RECORDS, manifest: manifestFor(OTHER_SCENARIO_RECORDS) });

  const result = await checkEvidence({
    repo,
    blockers: [
      evidenceBlocker({ id: 'F-forecast', scenario: 'warm', field: 'forecast', valueType: 'number', expected: '0' }),
      evidenceBlocker({
        id: 'F-hit', scenario: 'warm', field: 'hit', valueType: 'boolean', expected: 'false',
        impact: 'the warm hit is not measured',
      }),
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.missing, 2);
  assert.equal(result.templates.length, 2);

  const forecastLine = result.obligations[0].template;
  assert.equal(forecastLine.includes('\n'), false);
  const forecast = JSON.parse(forecastLine);
  assert.deepEqual(Object.keys(forecast), ['scenario', 'unit', 'test_name', 'outcome', 'assertions']);
  assert.equal(forecast.scenario, 'warm');
  assert.equal(forecast.unit, 'tokens');
  assert.equal(forecast.test_name, 'TestForecast');
  assert.equal(forecast.outcome, 'PASS');
  assert.equal(forecast.assertions.forecast, 0);
  assert.equal(typeof forecast.assertions.forecast, 'number');

  const hit = JSON.parse(result.obligations[1].template);
  assert.equal(hit.assertions.hit, false);
  assert.equal(typeof hit.assertions.hit, 'boolean');
  // A gap the review already declared keeps the review's own words; the matcher never invents a
  // reason for a check it merely confirms.
  assert.equal(result.obligations[1].reason, 'the warm hit is not measured');
});

test('Given a string or undeclared value type, When templated, Then the value is carried as text and never coerced', async t => {
  const repo = repoWithEvidence(t, { records: OTHER_SCENARIO_RECORDS, manifest: manifestFor(OTHER_SCENARIO_RECORDS) });

  const result = await checkEvidence({
    repo,
    blockers: [
      evidenceBlocker({ id: 'F-phase', scenario: 'warm', field: 'phase', valueType: 'string', expected: 'before-push' }),
      evidenceBlocker({ id: 'F-raw', scenario: 'warm', field: 'raw', valueType: null, expected: '7' }),
    ],
  });

  assert.equal(result.missing, 2);
  assert.deepEqual(JSON.parse(result.obligations[0].template).assertions, { phase: 'before-push' });
  assert.deepEqual(JSON.parse(result.obligations[1].template).assertions, { raw: '7' });
  assert.equal(typeof JSON.parse(result.obligations[1].template).assertions.raw, 'string');
});

test('Given a contradicted obligation whose records row is absent, When checked, Then it is missing with the matcher reason and its row template', async t => {
  const repo = repoWithEvidence(t, { records: OTHER_SCENARIO_RECORDS, manifest: manifestFor(OTHER_SCENARIO_RECORDS) });

  const result = await checkEvidence({
    repo,
    blockers: [evidenceBlocker({
      id: 'F-conflict', scenario: 'warm', field: 'forecast', disposition: 'conflict',
      expected: '0', observed: '7', impact: 'the report says the forecast is zero',
    })],
  });

  assert.equal(result.ok, false);
  assert.equal(result.obligations[0].status, 'not_proven');
  assert.equal(result.obligations[0].reason, 'no unambiguous internal-test measurement for warm: forecast (number, tokens)');
  assert.equal(result.missing, 1);
  assert.equal(result.proven, 0);
  assert.equal(result.uncheckable, 0);
  assert.equal(result.templates.length, 1);
  assert.equal(result.templates[0].template, result.obligations[0].template);
  assert.deepEqual(JSON.parse(result.obligations[0].template).assertions, { forecast: 0 });
});

test('Given two obligations asking the same measurement identity, When checked, Then one template is returned in obligation order', async t => {
  const repo = repoWithEvidence(t, { records: OTHER_SCENARIO_RECORDS, manifest: manifestFor(OTHER_SCENARIO_RECORDS) });

  const result = await checkEvidence({
    repo,
    blockers: [
      evidenceBlocker({ id: 'F-a', scenario: 'warm', field: 'forecast' }),
      { id: 'F-finding', rule: 'finding', paths: ['src/cache.mjs'], line: 7 },
      evidenceBlocker({ id: 'F-b', scenario: 'warm', field: 'forecast' }),
      evidenceBlocker({ id: 'F-c', scenario: 'warm', field: 'hits', valueType: 'number', expected: '3' }),
    ],
  });

  assert.deepEqual(result.obligations.map(obligation => obligation.id), ['F-a', 'F-b', 'F-c']);
  assert.deepEqual(result.obligations.map(obligation => obligation.status), ['not_proven', 'not_proven', 'not_proven']);
  assert.equal(result.missing, 3);
  assert.equal(result.templates.length, 2);
  assert.deepEqual(result.templates.map(entry => [entry.scenario, entry.field, entry.unit]), [
    ['warm', 'forecast', 'tokens'],
    ['warm', 'hits', 'tokens'],
  ]);
  assert.equal(result.templates[0].template, result.obligations[0].template);
  assert.equal(result.templates[0].template, result.obligations[1].template);
  assert.equal(result.templates[1].template, result.obligations[2].template);
});

test('Given a manifest the gate would refuse, When checked, Then the dry run refuses it too instead of reconciling rows the commit never reads', async t => {
  const records = '# Records\n\n## Run\n\nBehavior: internal-test\n\n{"scenario":"cold","unit":"1","test_name":"T","outcome":"PASS","assertions":{"writes":0}}\n';
  for (const [overrides, pattern] of [[{ schema: 'review-evidence@2' }, /unsupported evidence schema: review-evidence@2/u], [{ records: '' }, /records path is unsafe or missing/u]]) {
    const repo = repoWithEvidence(t, { records, manifest: manifestFor(records, overrides) });
    const result = await checkEvidence({ repo, blockers: [evidenceBlocker({ field: 'writes', expected: '0' })] });
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.match(result.reason, pattern);
  }
});

test('Given a missed external-provider check, When checked, Then the row template carries a live 2xx observation with the field at the top level', async t => {
  const records = [
    '# Records',
    '',
    '## [E-provider-1] Provider catalog',
    '',
    'Behavior: external-provider',
    '',
    JSON.stringify({ scenario: 'cold', unit: '1', provider: 'catalog', live: true, http_status: 200, variants: 2 }),
    '',
  ].join('\n');
  const repo = repoWithEvidence(t, { records, manifest: manifestFor(records) });

  const result = await checkEvidence({
    repo,
    blockers: [evidenceBlocker({
      id: 'F-variants', recordId: 'E-provider-1', scenario: 'catalog-input', field: 'variants',
      unit: '1', valueType: 'number', testName: null, behavior: 'external-provider', expected: '3',
    })],
  });

  assert.equal(result.obligations[0].status, 'not_proven');
  const row = JSON.parse(result.obligations[0].template);
  assert.deepEqual(Object.keys(row), ['scenario', 'provider', 'live', 'http_status', 'unit', 'variants']);
  assert.equal(row.scenario, 'catalog-input');
  assert.equal(row.provider, '<provider>');
  assert.equal(row.live, true);
  assert.equal(row.http_status, 200);
  assert.equal(row.unit, '1');
  assert.equal(row.variants, 3);
  assert.equal(typeof row.variants, 'number');

  // `http_status` is itself a measured field the matcher reads: a template for it
  // must carry the obligation's expected value, not the wire default of 200.
  const status = await checkEvidence({
    repo,
    blockers: [evidenceBlocker({
      id: 'F-status', recordId: 'E-provider-1', scenario: 'catalog-input', field: 'http_status',
      unit: '1', valueType: 'number', testName: null, behavior: 'external-provider', expected: '503',
    })],
  });
  const statusRow = JSON.parse(status.obligations[0].template);
  assert.equal(statusRow.http_status, 503);
});

test('Given a missed deployment-execution check, When checked, Then the row template names the fake and the typed effect', async t => {
  const records = [
    '# Records',
    '',
    '## [E-seed-1] Seed twice',
    '',
    'Behavior: deployment-execution',
    '',
    JSON.stringify({ scenario: 'other', unit: 'rows', executed: true, fake: 'database', effect: { kept: 2 } }),
    '',
  ].join('\n');
  const repo = repoWithEvidence(t, { records, manifest: manifestFor(records) });

  const result = await checkEvidence({
    repo,
    blockers: [evidenceBlocker({
      id: 'F-kept', recordId: 'E-seed-1', scenario: 'seed-twice', field: 'kept',
      unit: 'rows', valueType: 'number', testName: null, behavior: 'deployment-execution', expected: '1',
    })],
  });

  assert.equal(result.obligations[0].status, 'not_proven');
  const row = JSON.parse(result.obligations[0].template);
  assert.deepEqual(Object.keys(row), ['scenario', 'unit', 'executed', 'fake', 'effect']);
  assert.equal(row.executed, true);
  assert.equal(row.fake, '<fake>');
  assert.equal(row.effect.kept, 1);
  assert.equal(typeof row.effect.kept, 'number');
});

test('Given a recordsPath override, When checked, Then that file is hashed instead of the manifest records file', async t => {
  const custom = [
    '# Records',
    '',
    '## [E-cache-1] Cache forecast',
    '',
    'Behavior: internal-test',
    '',
    JSON.stringify({ scenario: 'warm-third', unit: 'tokens', test_name: 'TestForecast', outcome: 'PASS', assertions: { forecast: 0 } }),
    '',
  ].join('\n');
  const repo = repoWithEvidence(t, { records: 'not the measured bytes\n', manifest: manifestFor(custom) });
  writeFileSync(path.join(repo, 'evidence', 'custom.md'), custom);

  const fromManifest = await checkEvidence({ repo, blockers: [evidenceBlocker({ id: 'F-cache' })] });
  assert.equal(fromManifest.ok, false);
  assert.equal(fromManifest.records.path, 'evidence/records.md');

  const overridden = await checkEvidence({ repo, blockers: [evidenceBlocker({ id: 'F-cache' })], recordsPath: 'evidence/custom.md' });
  assert.equal(overridden.ok, true);
  assert.deepEqual(overridden.records, {
    path: 'evidence/custom.md',
    sha256: sha256(custom),
    matchesManifest: true,
  });
  assert.equal(overridden.obligations[0].status, 'proven');

  const escaped = await checkEvidence({ repo, recordsPath: '../outside.md' });
  assert.equal(escaped.ok, false);
  assert.match(escaped.reason, /outside the repository/);
});
