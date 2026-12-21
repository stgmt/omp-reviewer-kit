import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  buildRecordIndex,
  filterEvidenceChecks,
  isSupportedScopePattern,
  loadBaseEvidence,
  materializeEvidence,
  parseRecordSections,
  reconcileAcrossSections,
  reconcileEvidenceCheck,
  previewBaseEvidence,
  scopeCoverage,
  scopeMatches,
  sha256,
  validateEvidenceCitations,
} from '../src/native/evidence/manifest.mjs';
import { inspectDisclosure } from '../src/native/evidence/disclosure.mjs';

test('Given a fenced forecast disclosure, only the named test and the rows below its source belong to that section', () => {
  const marker = 'Measured test source snapshot (following code change): the rows below measure tests/forecast.test.mjs as it lands in the next code commit.';
  const code = "test('cold forecast', () => assert.equal(forecast(), 0));";
  const row = '{"scenario":"cold","unit":"1","test_name":"cold forecast","outcome":"PASS","assertions":{"forecast":0}}';
  const records = ['## Forecast', 'Behavior: internal-test', 'Covers: tests/forecast.test.mjs', marker, '```js', code, '```', row].join('\n');
  const [section] = parseRecordSections(records);
  const { snapshots, issues } = inspectDisclosure(records);
  assert.deepEqual(issues, []);
  assert.deepEqual(snapshots, [{ path: 'tests/forecast.test.mjs', source: code + '\n', rows: [
    { line: 8, scenario: 'cold', field: 'forecast', expected: 0, verified: false },
  ] }]);
  assert.equal(section.id, 'E-forecast-1');
  assert.equal(section.observations.find(o => o.key === 'test_name').line, snapshots[0].rows[0].line);
  for (const invalid of ['', null, records.replace(marker, 'Measured rows.'), records.replace('"PASS"', '"FAIL"'),
    records.replace(code, ''), records.replace(code, '// ' + code), records.replace('```\n', ''),
    records.replace(row, '```json\n' + row + '\n```'),
    records.replace('Covers: tests/forecast', 'Covers: tests/other'), records.replace('measure tests/', 'measure ../tests/'),
    records.replace('cold forecast', 'unrelated forecast'), records.replace(row, '').replace(marker, row + '\n' + marker),
    records.replace(row, '').replace(code, code + '\n/*\n' + row + '\n*/')]) {
    assert.deepEqual(inspectDisclosure(invalid).snapshots, [], invalid);
  }
});

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
}

function makeRepo(records, { scope = ['src/a.mjs'], sha = null } = {}) {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  mkdirSync(path.join(repo, 'evidence'));
  writeFileSync(path.join(repo, 'evidence', 'records.md'), records);
  writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1',
    scope,
    records: 'records.md',
    sha256: sha ?? sha256(records),
    source: 'human',
    provider: 'probe',
  }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}

test('scopeMatches supports exact paths and the two simple glob forms', () => {
  assert.equal(scopeMatches('src/a.mjs', 'src/a.mjs'), true);
  assert.equal(scopeMatches('src/**', 'src/deep/a.mjs'), true);
  assert.equal(scopeMatches('src/*', 'src/a.mjs'), true);
  assert.equal(scopeMatches('src/*', 'src/deep/a.mjs'), false);
  assert.equal(scopeMatches('src/a.mjs', 'src/b.mjs'), false);
});

test('Given a single-star segment pattern like billing_*.go, When matching, Then it covers the segment and never crosses a slash', () => {
  assert.equal(scopeMatches('gateway/model/billing_*.go', 'gateway/model/billing_foo.go'), true);
  assert.equal(scopeMatches('gateway/model/billing_*.go', 'gateway/model/other_foo.go'), false);
  assert.equal(scopeMatches('gateway/model/billing_*.go', 'gateway/model/sub/billing_foo.go'), false);
  assert.equal(scopeMatches('gateway/*/billing_*.go', 'gateway/model/billing_foo.go'), true);
  assert.equal(scopeMatches('gateway/**/billing_*.go', 'gateway/a/b/billing_foo.go'), true);
  assert.equal(scopeMatches('gateway/**/billing_*.go', 'gateway/billing_foo.go'), true);
});

test('Given unsupported scope forms, When matching and classifying, Then they match nothing and are named unsupported', () => {
  for (const pattern of ['src/?.mjs', 'src/[ab].mjs', 'src/{a,b}.mjs', 'src/a**.mjs', 'src//a.mjs', '']) {
    assert.equal(scopeMatches(pattern, 'src/a.mjs'), false, pattern);
    assert.equal(isSupportedScopePattern(pattern), false, pattern);
  }
  assert.equal(isSupportedScopePattern('gateway/model/billing_*.go'), true);
  assert.equal(isSupportedScopePattern('src/**'), true);
  assert.equal(isSupportedScopePattern('**'), true);
});

test('Given scope ** next to an unsupported pattern, both the gate and preview reject the manifest despite full coverage', () => {
  const repo = makeRepo('# Records\n', { scope: ['**', 'unsupported?'] });
  try {
    const input = { repo, changedPaths: ['src/a.mjs'] };
    const base = loadBaseEvidence(input);
    const preview = previewBaseEvidence(input);
    assert.equal(base.status, 'failed');
    assert.match(base.reason, /unsupported scope pattern.*unsupported\?/);
    assert.equal(preview.status, base.status);
    assert.equal(preview.reason, base.reason);
    assert.deepEqual(preview.uncovered, []);
    assert.deepEqual(preview.unsupportedPatterns, ['unsupported?']);
    assert.equal(preview.records.match, true);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given a manifest scope and changed paths, When coverage is computed, Then each path names the pattern that covered it', () => {
  const coverage = scopeCoverage(['gateway/model/billing_*.go', 'src/a.mjs'], [
    'gateway/model/billing_foo.go',
    'src/a.mjs',
    'src/b.mjs',
  ]);
  assert.deepEqual(coverage, [
    { path: 'gateway/model/billing_foo.go', covered: true, pattern: 'gateway/model/billing_*.go' },
    { path: 'src/a.mjs', covered: true, pattern: 'src/a.mjs' },
    { path: 'src/b.mjs', covered: false, pattern: null },
  ]);
});

test('Given records headings with and without explicit ids, When parsed, Then stable ids are assigned and declarations travel with the section', () => {
  const sections = parseRecordSections([
    '# Records',
    '',
    '## [E-cache-forecast-1] Калибровка прогноза кэша',
    '',
    'Behavior: internal-test',
    '',
    '- тест PASS; независимого внешнего наблюдения третьего запроса нет.',
    '',
    '## Калибровка прогноза кэша',
    '',
    '## Каталог моделей',
    'Covers: gateway/model/catalog.go',
    'Test: gateway/model/catalog_test.go',
    '',
  ].join('\n'));
  assert.deepEqual(sections.map(section => section.id), [
    'E-records-1',
    'E-cache-forecast-1',
    'E-kalibrovka-prognoza-kesha-1',
    'E-katalog-modeley-1',
  ]);
  assert.equal(sections[1].behavior, 'internal-test');
  assert.deepEqual(sections[3].covers, ['gateway/model/catalog.go']);
  assert.equal(sections[3].test_path, 'gateway/model/catalog_test.go');
});

test('Given KEY=value and JSONL observation lines, When records are parsed, Then observations travel with their section', () => {
  const sections = parseRecordSections([
    '## Preflight',
    '',
    'PREFLIGHT_CONTRACT={"fingerprint":"fnv1a64-9e48"}',
    '- ADVERTISED=[a,b]',
    'plain prose line',
    '',
  ].join('\n'));
  assert.equal(sections.length, 1);
  assert.deepEqual(sections[0].observations.map(observation => observation.key), ['PREFLIGHT_CONTRACT', 'ADVERTISED']);
  assert.match(sections[0].observations[0].value, /fnv1a64-9e48/);
  assert.equal(sections[0].observations[1].value, '[a,b]');
});

const providerRow = { scenario: 'warm-third', provider: 'api', live: true, http_status: 200, unit: 'tokens', cache: { hit: 1000 } };
const providerCheck = {
  id: 'E1', record_id: 'E-cache-1', test_path: 'a_test.go', test_line: 3, behavior_kind: 'external-provider',
  scenario: 'warm-third', field: 'cache.hit', value_type: 'number', unit: 'tokens',
  expected: '1000', observed: '', verdict: 'not_proven', reason: 'missing cache.hit', missing_fields: ['cache.hit'],
};

function reconcile(row, overrides = {}, behavior = 'external-provider') {
  const body = typeof row === 'string' ? row : JSON.stringify(row);
  const records = `## Cache\nBehavior: ${behavior}\n${body}\n`;
  const check = { ...providerCheck, behavior_kind: behavior, record: body, ...overrides };
  return filterEvidenceChecks({ status: check.verdict, checks: [check] }, {
    changedPaths: ['a_test.go'], sections: buildRecordIndex(records), records,
  }).evidence;
}

test('Given a typed provider row, only the exact scenario, field, type, unit and value can close a gap', () => {
  for (const [row, check] of [
    ['unrelated=10000', {}],
    [providerRow, { field: 'unrelated' }],
    [providerRow, { scenario: 'cold-third' }],
    [providerRow, { value_type: 'string' }],
    [providerRow, { unit: 'bytes' }],
    [providerRow, { provider: 'unrelated-api' }],
    [[providerRow, { ...providerRow, provider: 'unrelated-api' }].map(row => JSON.stringify(row)).join('\n'), {}],
    [providerRow, { scenario: undefined }],
    [providerRow, { field: undefined }],
    [providerRow, { unit: undefined }],
    [providerRow, { value_type: undefined }],
    [providerRow, { missing_fields: ['cache.hit', 'cost'] }],
    [{ ...providerRow, cache: { hit: '1000' } }, {}],
    [{ ...providerRow, value_type: 'string' }, {}],
    [{ ...providerRow, behavior_kind: 'internal-test' }, {}],
    [{ ...providerRow, status: 401 }, {}],
    [{ ...providerRow, http_status: '401' }, {}],
    [{ ...providerRow, cache: { hit: 'no external observation' } }, { verdict: 'conflict', value_type: 'string' }],
    [{ ...providerRow, live: false }, {}],
    [{ ...providerRow, http_status: 401 }, {}],
    [{ ...providerRow, provider: undefined }, {}],
    [{ ...providerRow, scenario: undefined }, {}],
    [{ ...providerRow, unit: undefined }, {}],
  ]) {
    const result = reconcile(row, check);
    assert.equal(result.status, 'not_proven', JSON.stringify([row, check]));
    assert.equal(result.checks[0].verdict, 'not_proven');
    assert.deepEqual(result.suppressed, []);
  }
  const result = reconcile(providerRow);
  assert.equal(result.status, 'ok');
  assert.equal(result.checks[0].verdict, 'ok');
  assert.equal(result.checks[0].observed, '1000');
  assert.match(result.checks[0].deterministic, /cache\.hit/);
  assert.deepEqual(result.checks[0].missing_fields, []);
});

test('Given a complete KEY=value record, a nested string or boolean is compared by exact field and type', () => {
  const body = 'scenario=preflight\nunit=1\nprovider=api\nlive=true\nPREFLIGHT_CONTRACT={"fingerprint":"fnv1a64-9e48","ready":false}';
  const compare = (field, value_type, expected) => reconcile(body, {
    scenario: 'preflight', field, value_type, expected, unit: '1', missing_fields: [field],
  }).status;
  assert.equal(compare('PREFLIGHT_CONTRACT.fingerprint', 'string', 'fnv1a64-9e48'), 'ok');
  assert.equal(compare('PREFLIGHT_CONTRACT.fingerprint', 'string', 'fnv1a64'), 'conflict');
  assert.equal(compare('PREFLIGHT_CONTRACT.ready', 'boolean', 'false'), 'ok');
  assert.equal(compare('PREFLIGHT_CONTRACT.ready', 'string', 'false'), 'not_proven');
  assert.equal(compare('another.fingerprint', 'string', 'fnv1a64-9e48'), 'not_proven');
});

test('Given a not_proven check whose expected value only partially overlaps an observation, When filtered, Then it stays not_proven', () => {
  const sections = parseRecordSections('## Preflight\n\nPREFLIGHT_CONTRACT={"fingerprint":"fnv1a64-other"}\n');
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{
      id: 'E1', record_id: sections[0].id, record: 'records',
      test_path: 'feature.mjs', test_line: 1, expected: 'fnv1a64-9e48', observed: '', verdict: 'not_proven',
      reason: 'no measured record provides the fingerprint',
    }],
  }, { changedPaths: ['feature.mjs'], sections });
  assert.equal(filtered.evidence.status, 'not_proven');
  assert.equal(filtered.evidence.checks[0].verdict, 'not_proven');
});

test('Given duplicate record ids, neither the first measurement nor its coverage can settle the check', () => {
  const one = `## [E-cache-1] First\nBehavior: external-provider\n${JSON.stringify(providerRow)}\n`;
  const both = `${one}## [E-cache-1] Second\nCovers: src/a.go\n${JSON.stringify({ ...providerRow, cache: { hit: 0 } })}`;
  for (const sections of [
    buildRecordIndex(both),
    buildRecordIndex(one, { sections: [{ id: 'E-cache-1' }, { id: 'E-cache-1', covers: ['src/a.go'] }] }),
  ]) {
    for (const changedPaths of [['src/a.go'], ['a_test.go']]) {
      const { evidence, suppressed } = filterEvidenceChecks({ status: 'ok', checks: [{ ...providerCheck, verdict: 'ok' }] }, { sections, changedPaths });
      assert.deepEqual(suppressed, []);
      assert.equal(evidence.status, 'not_proven');
      assert.equal(evidence.checks[0].verdict, 'not_proven');
    }
  }
});

test('Given a manifest table of contents, When the index is built, Then manifest declarations merge by id and manifest-only sections are kept', () => {
  const index = buildRecordIndex('## Раздел один\n\nтекст\n', {
    sections: [
      { id: 'E-razdel-odin-1', behavior: 'deployment-execution' },
      { id: 'E-extra-1', heading: 'Extra', behavior: 'internal-test', covers: ['src/a.mjs'] },
    ],
  });
  assert.equal(index.length, 2);
  assert.equal(index[0].behavior, 'deployment-execution');
  assert.equal(index[1].id, 'E-extra-1');
  assert.equal(index[1].behavior, 'internal-test');
  assert.deepEqual(index[1].covers, ['src/a.mjs']);
});

test('Given a synthetic internal check on a neighbour commit, When filtered, Then it is suppressed and the status settles to ok', () => {
  const sections = parseRecordSections('## Кэш\n\nBehavior: internal-test\n\n- внешнего наблюдения нет\n');
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{
      id: 'E1', record_id: sections[0].id, record: 'внешнего наблюдения нет',
      test_path: 'gateway/service/cache_forecast_guard_test.go', test_line: 42,
      expected: '0', observed: 'test PASS', verdict: 'not_proven',
      reason: 'no independent external observation of the third request',
    }],
  }, { changedPaths: ['gateway/service/deploy.go'], sections });
  assert.equal(filtered.evidence.status, 'ok');
  assert.equal(filtered.evidence.checks.length, 0);
  assert.equal(filtered.suppressed.length, 1);
  assert.match(filtered.suppressed[0].suppression, /not in this diff|internal-test/);
});

test('Given only a claim of test PASS, When the test changed, Then absence of an external observation cannot waive the missing measurement', () => {
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'internal-test', record: 'test run', test_path: 'a_test.go', test_line: 3,
      expected: '0', observed: 'PASS', verdict: 'not_proven', reason: 'no third provider response exists',
    }],
  }, { changedPaths: ['a_test.go'] });
  assert.equal(filtered.evidence.status, 'not_proven');
  assert.equal(filtered.suppressed.length, 0);
});

test('Given an external-provider check, When filtered, Then not_proven is kept and still blocks', () => {
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'external-provider', record: 'records', test_path: 'a_test.go', test_line: 3,
      expected: '0', observed: '', verdict: 'not_proven', reason: 'no external observation covers the third request',
    }],
  }, { changedPaths: ['a_test.go'] });
  assert.equal(filtered.evidence.status, 'not_proven');
  assert.equal(filtered.evidence.checks.length, 1);
  assert.equal(filtered.suppressed.length, 0);
});

test('Given an internal oracle, a named run needs an outcome and assertion values; the absence of a third provider request is immaterial', () => {
  const row = { scenario: 'warm-third', unit: 'tokens', test_name: 'TestForecast', outcome: 'PASS', assertions: { forecast: 0 } };
  const check = {
    test_name: 'TestForecast', field: 'forecast', expected: '0', missing_fields: ['forecast'], verdict: 'conflict',
    reason: 'Независимого внешнего наблюдения кэш-токенов третьего запроса нет: ноль — это прогноз кода после калибровки, а не замер поставщика',
    observed: 'В измерении третий прогноз кода равен 0, но данных о фактически наблюдённых поставщиком кэш-токенах третьего запроса нет.',
  };
  const internal = (changes, overrides) => reconcile({ ...row, ...changes }, { ...check, ...overrides }, 'internal-test');
  for (const changes of [{ test_name: undefined }, { test_name: 'Other' }, { outcome: undefined }, { outcome: 'SKIP' }, { assertions: {} }, { outcome: 'FAIL' }]) {
    assert.equal(internal(changes).status, 'not_proven', JSON.stringify(changes));
    assert.equal(internal(changes, { verdict: 'ok' }).status, 'not_proven');
  }
  assert.equal(internal({}).status, 'ok');
  assert.equal(internal({}, { verdict: 'not_proven' }).checks[0].observed, '0');
  const contradicted = internal({ outcome: 'FAIL', assertions: { forecast: 1536 } });
  assert.equal(contradicted.status, 'conflict');
  assert.equal(contradicted.checks[0].observed, '1536');
  assert.equal(internal({ scenario: 'another', assertions: { forecast: 1536 } }).status, 'not_proven');
  assert.equal(internal({ assertions: { actualCached: 1536 } }).status, 'not_proven');
});

test('Given a catalog-input fixture, the transformation is internal; a 401 or fixture cannot certify a live catalog', () => {
  const check = { test_name: 'TestVariants', scenario: 'catalog-input', field: 'catalogVariants', unit: '1', expected: '2', missing_fields: ['catalogVariants'] };
  const fixture = 'scenario=catalog-input\nunit="1"\ntest_name=TestVariants\noutcome=PASS\nassertions={"catalogVariants":2}';
  assert.equal(reconcile(fixture, check, 'internal-test').status, 'ok');
  assert.equal(reconcile(fixture, { ...check, verdict: 'ok' }).status, 'not_proven');
  const live = { scenario: 'catalog-input', unit: '1', live: true, http_status: 200, provider: 'api', catalogVariants: 2 };
  for (const changes of [{ http_status: 401 }, { fixture: 'catalog-input' }, { live: false }]) {
    assert.equal(reconcile({ ...live, ...changes }, { ...check, verdict: 'ok' }).status, 'not_proven');
  }
});

test('Given a deployment check, a named fake, actual execution and the observed effect are all required', () => {
  const row = { scenario: 'seed-twice', unit: 'rows', fake: 'database', executed: true, effect: { kept: 1 } };
  const check = { scenario: 'seed-twice', unit: 'rows', field: 'kept', expected: '1', missing_fields: ['kept'], reason: 'no external observation' };
  const deploy = changes => reconcile({ ...row, ...changes }, check, 'deployment-execution');
  for (const changes of [{ executed: false }, { executed: undefined }, { effect: undefined }, { fake: '' }, { fake: undefined }]) {
    assert.equal(deploy(changes).status, 'not_proven', JSON.stringify(changes));
  }
  assert.equal(deploy({}).status, 'ok');
  assert.equal(deploy({ effect: { kept: 0 } }).status, 'conflict');
});

test('Given JSONL or KEY=value, only one unambiguous sample can certify a field', () => {
  const json = JSON.stringify(providerRow);
  assert.equal(reconcile(`${json}\n${JSON.stringify({ ...providerRow, cache: { hit: 0 } })}`).status, 'not_proven');
  assert.equal(reconcile(`${json}\n${JSON.stringify({ ...providerRow, scenario: 'other', cache: { hit: 0 } })}`).status, 'ok');
  assert.equal(reconcile(`${JSON.stringify({ ...providerRow, cache: undefined })}\n{"cache":{"hit":1000}}`).status, 'not_proven');
  const kv = 'scenario=warm-third\nprovider=api\nlive=true\nunit=tokens\ncache.hit=1000';
  assert.equal(reconcile(kv).status, 'ok');
  assert.equal(reconcile(`${kv}\nscenario=other`).status, 'not_proven');
  assert.equal(reconcile(kv.replace('cache.hit=', '\nIn a separate run:\ncache.hit=')).status, 'not_proven');
  assert.equal(reconcile(`${kv}\ncache={"hit":20}`).status, 'not_proven');
  assert.equal(reconcile({ ...providerRow, cache: { hit: 10000 } }).status, 'conflict');
  const explicit = { ...providerRow, cache: undefined, field: 'cache.hit', value_type: 'number', value: 1000 };
  assert.equal(reconcile(explicit).status, 'ok');
  assert.equal(reconcile({ ...explicit, field: 'other' }).status, 'not_proven');
  assert.equal(reconcile({ ...explicit, cache: { hit: 5 } }).status, 'not_proven');
});

test('Given legacy prose, preserve cited decisions but not negative admissions, fabricated excerpts or inferred upgrades', () => {
  const record = 'Third provider response: 1536 tokens';
  const records = `## Cache\n${record}\nHTTP 401 Unauthorized\n`;
  const legacy = overrides => {
    const check = { id: 'E1', record_id: 'E-cache-1', test_path: 'a_test.go', test_line: 3, record, expected: '0', observed: '1536', verdict: 'conflict', ...overrides };
    return filterEvidenceChecks({ status: check.verdict, checks: [check] }, { records, sections: buildRecordIndex(records), changedPaths: ['a_test.go'] }).evidence;
  };
  assert.equal(legacy({}).status, 'conflict');
  assert.equal(legacy({ expected: '1536', verdict: 'ok' }).status, 'ok');
  assert.equal(legacy({ expected: '1536', verdict: 'not_proven' }).status, 'not_proven');
  assert.equal(legacy({ observed: 'данных о фактически наблюдённых поставщиком кэш-токенах третьего запроса нет.' }).status, 'not_proven');
  assert.equal(legacy({ record: 'HTTP 401 Unauthorized', verdict: 'ok' }).status, 'not_proven');
  assert.equal(legacy({ record: 'fictional sample' }).status, 'not_proven');
});

test('Given a check with no test path, When filtered, Then relevance is not guessed and the check is kept', () => {
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{ id: 'E1', record: 'r', test_path: '', test_line: 1, verdict: 'not_proven', reason: 'unclear' }],
  }, { changedPaths: ['src/a.mjs'] });
  assert.equal(filtered.evidence.checks.length, 1);
  assert.equal(filtered.evidence.status, 'not_proven');
});

test('Given a pinned HEAD, both the gate and the scope-miss preview read only that revision after HEAD moves', () => {
  const records = '## Cache\nBehavior: external-provider\n' + JSON.stringify(providerRow) + '\n';
  const repo = makeRepo(records);
  try {
    const headOid = git(repo, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(repo, 'evidence', 'records.md'), 'new records\n');
    git(repo, 'commit', '-qam', 'change records');
    const input = { repo, headOid, changedPaths: ['src/a.mjs'] };
    assert.equal(loadBaseEvidence({ ...input, headOid: undefined }).status, 'failed');
    assert.equal(loadBaseEvidence({ ...input, headOid: null }).status, 'not-applicable');
    const base = loadBaseEvidence(input);
    assert.equal(base.status, 'valid');
    assert.equal(base.baseSha, headOid);
    assert.equal(base.records, records);
    const preview = previewBaseEvidence({ ...input, changedPaths: ['outside.go'] });
    assert.equal(preview.status, 'missing');
    assert.equal(preview.baseSha, headOid);
    assert.equal(preview.records.match, true);
    assert.equal(preview.records.sha256, sha256(records));
    assert.deepEqual(preview.sections, base.sections);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given base evidence, When previewed for paths, Then coverage, unsupported patterns, hash and sections are all named', () => {
  const records = '# Records\n\n## Кэш\n\nBehavior: internal-test\n\n- PASS, внешнего наблюдения нет\n';
  const repo = makeRepo(records, { scope: ['gateway/model/billing_*.go', 'src/?.mjs'] });
  try {
    const preview = previewBaseEvidence({
      repo,
      changedPaths: ['gateway/model/billing_foo.go', 'gateway/model/other.go'],
    });
    assert.equal(preview.status, 'missing', 'the preview still diagnoses hash and sections when coverage already refused');
    assert.deepEqual(preview.coverage, [
      { path: 'gateway/model/billing_foo.go', covered: true, pattern: 'gateway/model/billing_*.go' },
      { path: 'gateway/model/other.go', covered: false, pattern: null },
    ]);
    assert.deepEqual(preview.uncovered, ['gateway/model/other.go']);
    assert.deepEqual(preview.unsupportedPatterns, ['src/?.mjs']);
    assert.equal(preview.records.match, true);
    assert.equal(preview.records.sha256, sha256(records));
    assert.ok(preview.sections.some(section => section.id.startsWith('E-kesh-')), JSON.stringify(preview.sections));
    assert.equal(preview.sections.find(section => section.id.startsWith('E-kesh-'))?.behavior, 'internal-test');
    assert.ok(preview.baseSha, 'the preview names the base revision it read');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('base-revision evidence is read, while a staged poison is ignored', () => {
  const real = '# records\nrow 1: observed 0\nrow 2: observed 1536\n';
  const repo = makeRepo(real);
  try {
    const before = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(before.status, 'valid');
    assert.equal(before.sha256, sha256(real));
    assert.equal(before.records, real);

    const fake = '# fake\nrow 1: observed 999\n';
    writeFileSync(path.join(repo, 'evidence', 'records.md'), fake);
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
      schema: 'review-evidence@1', scope: ['src/a.mjs'], records: 'records.md', sha256: sha256(fake), source: 'human',
    }));
    git(repo, 'add', 'evidence/records.md', 'evidence/manifest.json');

    const after = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(after.sha256, sha256(real));
    assert.equal(after.records, real);
    assert.notEqual(after.sha256, sha256(fake));
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a scope miss is missing evidence and names the uncovered path', () => {
  const repo = makeRepo('# records\n', { scope: ['other/file.go'] });
  try {
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(result.status, 'missing');
    assert.deepEqual(result.uncovered, ['src/a.mjs']);
    assert.match(result.reason, /scope does not cover: src\/a\.mjs/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a hash mismatch is not_proven, not trusted', () => {
  const repo = makeRepo('# records\n', { sha: '0'.repeat(64) });
  try {
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.ok(result, 'the malformed or incomplete evidence must be not_proven, not absent');
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /hash mismatch/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an unreadable repository is failed, while a missing manifest is missing', () => {
  const missing = loadBaseEvidence({ repo: path.join(tmpdir(), 'review-evidence-no-repo'), changedPaths: ['src/a.mjs'] });
  assert.equal(missing.status, 'failed');
  assert.match(missing.reason, /unreadable/);
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-empty-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    git(repo, 'commit', '--allow-empty', '-qm', 'base');
    const absent = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(absent.status, 'missing');
    assert.match(absent.reason, /manifest missing/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given evidence citations, When test paths are checked against the staged snapshot, Then unchanged paths are accepted only if present and line and record checks still apply', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-evidence-citation-'));
  try {
    mkdirSync(path.join(dir, 'gateway', 'service'), { recursive: true });
    writeFileSync(path.join(dir, 'gateway', 'service', 'cache_history_test.go'), 'one\ntwo\nthree\n');
    writeFileSync(path.join(dir, 'b.mjs'), 'unchanged test line\n');
    const records = '{"forecast_before":800,"next_cached":3584}\n';
    const valid = validateEvidenceCitations({
      checks: [{ id: 'E1', record: '{"forecast_before":800', test_path: 'gateway/service/cache_history_test.go', test_line: 2, verdict: 'conflict' }],
      snapshotDir: dir,
      records,
      recordsName: 'records.json',
    });
    assert.deepEqual(valid, []);
    const invalid = validateEvidenceCitations({
      checks: [{ id: 'E9', record: 'FAKE ROW', test_path: 'gateway/service/cache_history_test.go', test_line: 999999, verdict: 'conflict' }],
      snapshotDir: dir,
      records,
      recordsName: 'records.json',
    });
    assert.match(invalid.join('\n'), /test line 999999/);
    assert.match(invalid.join('\n'), /record citation is not a measured excerpt from records\.json/);
    const unchanged = validateEvidenceCitations({
      checks: [{ id: 'E2', record: '{"forecast_before":800', test_path: 'b.mjs', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      records,
      recordsName: 'records.json',
    });
    assert.deepEqual(unchanged, [], 'an unchanged test in the staged snapshot can support the evidence citation');
    const missing = validateEvidenceCitations({
      checks: [{ id: 'E3', test_path: 'missing.mjs', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      records,
      recordsName: 'records.json',
    });
    assert.match(missing.join('\n'), /test path missing from the snapshot: missing\.mjs/);
    const escaped = validateEvidenceCitations({
      checks: [{ id: 'E4', record: '{"forecast_before":800', test_path: '../outside_test.go', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      records,
      recordsName: 'records.json',
    });
    assert.match(escaped.join('\n'), /escapes the snapshot/);
    const emptyPath = validateEvidenceCitations({
      checks: [{ id: 'E4', record: '{"forecast_before":800', test_path: '', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      records,
      recordsName: 'records.json',
    });
    assert.match(emptyPath.join('\n'), /has no test path/);
    const okShort = validateEvidenceCitations({
      checks: [{ id: 'E5', record: 'row 1', test_path: 'gateway/service/cache_history_test.go', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      records,
      recordsName: 'records.json',
    });
    assert.deepEqual(okShort, []);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given a test path through a snapshot link, When evidence is validated, Then an external target is rejected', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-evidence-symlink-snapshot-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'review-evidence-symlink-outside-'));
  try {
    writeFileSync(path.join(outside, 'outside.test.mjs'), 'outside test\n');
    symlinkSync(outside, path.join(dir, 'linked-tests'), 'junction');
    const reasons = validateEvidenceCitations({
      checks: [{ id: 'E8', test_path: 'linked-tests/outside.test.mjs', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
    });
    assert.match(reasons.join('\\n'), /escapes the snapshot/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('empty measured records are not_proven', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-empty-records-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    mkdirSync(path.join(repo, 'evidence'), { recursive: true });
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({ schema: 'review-evidence@1', scope: ['src/a.mjs'], records: 'empty.json', sha256: sha256('') }));
    writeFileSync(path.join(repo, 'evidence', 'empty.json'), '');
    git(repo, 'add', 'evidence/manifest.json', 'evidence/empty.json');
    git(repo, 'commit', '-qm', 'base');
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.ok(result, 'empty records must be not_proven, not absent');
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /records are empty/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('materializeEvidence writes the hash-pinned manifest and exact records bytes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-evidence-materialize-'));
  try {
    const records = '# records\nrow 1: observed 0\n';
    const manifest = { schema: 'review-evidence@1', scope: ['src/a.mjs'], records: 'records.md', sha256: sha256(records), source: 'human' };
    const out = await materializeEvidence(dir, { manifest, records, sha256: sha256(records) });
    assert.equal(out, path.join(dir, '.review', 'evidence'));
    assert.equal(existsSync(path.join(out, 'records.md')), true, 'the records file is materialized');
    assert.deepEqual(JSON.parse(readFileSync(path.join(out, 'manifest.json'), 'utf8')), manifest);
    assert.equal(readFileSync(path.join(out, 'records.md'), 'utf8'), records);
    assert.equal(existsSync(path.join(out, 'index.json')), true, 'index.json is materialized next to the records');
    const index = JSON.parse(readFileSync(path.join(out, 'index.json'), 'utf8'));
    assert.equal(index.schema, 'review-evidence-index@1', 'the index the reconciler task names carries its schema');
    assert.deepEqual(index.sections, buildRecordIndex(records, manifest), 'the materialized index is the deterministic record index');
    assert.equal(index.sections[0].id, 'E-records-1');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given records with a named section, When materialized, Then index.json carries the stable section id the task names', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-evidence-materialize-'));
  try {
    const records = '# Records\n\n## Биллинг\n\nBehavior: external-provider\n\n- row\n';
    const manifest = {
      schema: 'review-evidence@1', scope: ['src/a.mjs'], records: 'records.md', sha256: sha256(records), source: 'human',
      sections: [{ id: 'E-billing-1', covers: ['gateway/model/billing_foo.go'] }],
    };
    const out = await materializeEvidence(dir, { manifest, records, sha256: sha256(records) });
    assert.equal(existsSync(path.join(out, 'index.json')), true, 'index.json is materialized next to the records');
    const index = JSON.parse(readFileSync(path.join(out, 'index.json'), 'utf8'));
    assert.equal(index.schema, 'review-evidence-index@1');
    const billing = index.sections.find(section => section.id === 'E-billing-1');
    assert.ok(billing, JSON.stringify(index.sections));
    assert.equal(billing.behavior, 'external-provider');
    assert.deepEqual(billing.covers, ['gateway/model/billing_foo.go']);
    assert.deepEqual(index.sections, buildRecordIndex(records, manifest));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given an internal check that was never measured, When filtered, Then it is kept and still blocks', () => {
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'deployment-execution', record: 'records', test_path: 'deploy_test.go', test_line: 9,
      expected: 'fake run ok', observed: '', verdict: 'not_proven',
      reason: 'the records do not cover this scenario; the deploy script was never executed under its fake',
    }],
  }, { changedPaths: ['deploy_test.go'] });
  assert.equal(filtered.evidence.status, 'not_proven', 'silence is not agreement: an unmeasured behavior keeps blocking');
  assert.equal(filtered.evidence.checks.length, 1);
  assert.equal(filtered.suppressed.length, 0);
});

test('an unborn HEAD is not applicable evidence, not a read error', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-unborn-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    writeFileSync(path.join(repo, 'staged.mjs'), 'export const staged = 1;\n');
    git(repo, 'add', 'staged.mjs');
    const result = loadBaseEvidence({ repo, changedPaths: ['staged.mjs'] });
    assert.equal(result.status, 'not-applicable');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a malformed base manifest is not_proven', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-malformed-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    mkdirSync(path.join(repo, 'evidence'), { recursive: true });
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), '{not json');
    git(repo, 'add', 'evidence/manifest.json');
    git(repo, 'commit', '-qm', 'base');
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.ok(result, 'the malformed or incomplete evidence must be not_proven, not absent');
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /not valid JSON/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a foreign evidence schema is not_proven', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-schema-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    mkdirSync(path.join(repo, 'evidence'), { recursive: true });
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({ schema: 'review-evidence@2', scope: ['src/a.mjs'], records: 'records.md' }));
    git(repo, 'add', 'evidence/manifest.json');
    git(repo, 'commit', '-qm', 'base');
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.ok(result, 'the malformed or incomplete evidence must be not_proven, not absent');
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /unsupported evidence schema/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('records missing at HEAD is not_proven', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-missing-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    mkdirSync(path.join(repo, 'evidence'), { recursive: true });
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({ schema: 'review-evidence@1', scope: ['src/a.mjs'], records: 'missing.md', sha256: sha256('x') }));
    git(repo, 'add', 'evidence/manifest.json');
    git(repo, 'commit', '-qm', 'base');
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.ok(result, 'the malformed or incomplete evidence must be not_proven, not absent');
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /records missing/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('scopeMatches accepts ** as a match-all scope', () => {
  assert.equal(scopeMatches('**', 'README.md'), true);
  assert.equal(scopeMatches('**', 'src/deep/a.mjs'), true);
});

test('a manifest scope must cover every changed path', () => {
  const repo = makeRepo('# records\n', { scope: ['src/a.mjs'] });
  try {
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs', 'src/b.mjs'] });
    assert.equal(result.status, 'missing');
    assert.deepEqual(result.uncovered, ['src/b.mjs']);
    assert.match(result.reason, /scope does not cover: src\/b\.mjs/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an owner waiver in the base revision allows the review without records', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-waiver-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    mkdirSync(path.join(repo, 'evidence'));
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
      schema: 'review-evidence@1',
      scope: ['**'],
      source: 'owner-waived',
      waiver: { owner: 'owner', reason: 'bootstrap', scope: ['**'], expiry: '2099-01-01' },
    }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'base');
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(result.status, 'waived');
    assert.equal(result.waiver.owner, 'owner');
    assert.equal(result.waiver.reason, 'bootstrap');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an expired waiver is failed, never accepted', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-waiver-expired-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    mkdirSync(path.join(repo, 'evidence'));
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
      schema: 'review-evidence@1',
      scope: ['**'],
      source: 'owner-waived',
      waiver: { owner: 'owner', reason: 'bootstrap', scope: ['**'], expiry: '2000-01-01' },
    }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'base');
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /expired/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a staged waiver cannot change the base evidence', () => {
  const repo = makeRepo('# records\n');
  try {
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
      schema: 'review-evidence@1',
      scope: ['src/a.mjs'],
      source: 'owner-waived',
      waiver: { owner: 'staged', reason: 'staged', scope: ['src/a.mjs'], expiry: '2099-01-01' },
    }));
    git(repo, 'add', 'evidence/manifest.json');
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(result.status, 'valid', 'the base-revision manifest still decides');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('staged evidence paths are rejected separately, not as a scope miss', () => {
  const repo = makeRepo('# records\n', { scope: ['src/a.mjs'] });
  try {
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs', 'evidence/records.md'] });
    assert.equal(result.status, 'valid');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('the base-evidence reads honor the caller environment, not process.env', () => {
  const repoA = makeRepo('# records\nrow 1\n');
  const repoB = mkdtempSync(path.join(tmpdir(), 'review-evidence-other-'));
  try {
    git(repoB, 'init', '-q');
    git(repoB, 'config', 'user.email', 'test@example.invalid');
    git(repoB, 'config', 'user.name', 'test');
    git(repoB, 'commit', '--allow-empty', '-qm', 'base');
    const result = loadBaseEvidence({
      repo: repoA,
      changedPaths: ['src/a.mjs'],
      env: { ...process.env, GIT_DIR: path.join(repoB, '.git'), GIT_WORK_TREE: repoB },
    });
    assert.equal(result.status, 'missing');
    assert.match(result.reason, /manifest missing/);
  } finally {
    rmSync(repoA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(repoB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given a section that only declares Behavior, When a legacy prose check cites it, Then prose matching still resolves', () => {
  const record = 'Third provider response: 1536 tokens';
  const records = `## Cache\nBehavior: external-provider\n${record}\n`;
  const check = { id: 'E1', record_id: 'E-cache-1', test_path: 'a_test.go', test_line: 3, record, expected: '1536', observed: '1536', verdict: 'ok' };
  const out = filterEvidenceChecks({ status: 'ok', checks: [check] },
    { records, sections: buildRecordIndex(records), changedPaths: ['a_test.go'] }).evidence;
  assert.equal(out.checks[0].verdict, 'ok');
});

test('Given a typed check on a Behavior-only section, When reconciled, Then the reason names the missing observation rows', () => {
  const records = '## Cache\nBehavior: internal-test\n- prose only, no rows\n';
  const check = { id: 'E1', record_id: 'E-cache-1', behavior_kind: 'internal-test', test_path: 'a_test.go', test_line: 3,
    scenario: 'cold', field: 'writes', value_type: 'number', unit: 'calls', expected: '0', observed: '', verdict: 'ok' };
  const out = filterEvidenceChecks({ status: 'not_proven', checks: [check] },
    { records, sections: buildRecordIndex(records), changedPaths: ['a_test.go'] }).evidence;
  assert.equal(out.checks[0].verdict, 'not_proven');
  assert.match(out.checks[0].reason, /carries no observation rows/u);
});

test('Given a prose bullet starting with test:, When sections are parsed, Then it does not become the section test_path', () => {
  const polluted = parseRecordSections('## Run\n\n- test:unit checkpoint on the merged tree: 796 passed\n- more prose\n');
  assert.equal(polluted[0].test_path, null);
  const declared = parseRecordSections('## Run\n\nTest: tests/service/writepath.test.mjs\n\n- test:unit checkpoint with trailing words\n');
  assert.equal(declared[0].test_path, 'tests/service/writepath.test.mjs');
});

test('Given an internal-test row whose assertions use a literal dotted key, When reconciled, Then the measurement resolves', () => {
  const row = { scenario: 'lease-reset', unit: '1', test_name: 'restart', outcome: 'PASS', assertions: { 'pushing.value.phase': 'before-push' } };
  const out = reconcile(row, { behavior_kind: 'internal-test', field: 'pushing.value.phase', value_type: 'string',
    expected: 'before-push', unit: '1', scenario: 'lease-reset', test_name: 'restart', missing_fields: ['pushing.value.phase'] }, 'internal-test');
  assert.equal(out.checks[0].verdict, 'ok', out.checks[0].reason);
});

test('Given disagreeing nested and literal spellings of one field, When reconciled, Then neither can silently win', () => {
  const agreeing = { ...providerRow, 'cache.hit': 1000 };
  assert.equal(reconcile(agreeing).checks[0].verdict, 'ok');
  const disagreeing = { ...providerRow, cache: { hit: 5 }, 'cache.hit': 1000 };
  assert.equal(reconcile(disagreeing).checks[0].verdict, 'not_proven');
});

test('Given a typed check citing a missing section, When reconciled, Then the reason names the section', () => {
  const check = { id: 'E1', record_id: 'E-missing-1', behavior_kind: 'internal-test', test_path: 'a_test.go', test_line: 3,
    scenario: 'cold', field: 'writes', value_type: 'number', unit: 'calls', expected: '0', observed: '', verdict: 'ok' };
  const out = filterEvidenceChecks({ status: 'not_proven', checks: [check] },
    { records: '', sections: [], changedPaths: ['a_test.go'] }).evidence;
  assert.equal(out.checks[0].verdict, 'not_proven');
  assert.match(out.checks[0].reason, /missing base section E-missing-1/u);
});

test('Given a row whose unit is a test locator, When the check asks with the dimensionless sentinel, Then it resolves; a different real unit still does not', () => {
  const row = { scenario: 'lease-reset', unit: 'tests/restart.test.mjs:7', test_name: 'restart', outcome: 'PASS', assertions: { phase: 'before-push' } };
  const base = { behavior_kind: 'internal-test', field: 'phase', value_type: 'string', expected: 'before-push',
    scenario: 'lease-reset', test_name: 'restart', missing_fields: ['phase'] };
  assert.equal(reconcile(row, { ...base, unit: '1' }, 'internal-test').checks[0].verdict, 'ok');
  assert.equal(reconcile({ ...row, unit: '1' }, { ...base, unit: 'tests/restart.test.mjs:7' }, 'internal-test').checks[0].verdict, 'ok');
  assert.equal(reconcile(row, { ...base, unit: 'tests/other.test.mjs:9' }, 'internal-test').checks[0].verdict, 'not_proven');
});

test('Given a measured JSON null, When the check expects the string "null", Then it resolves; another expectation does not', () => {
  const row = { scenario: 'clean', unit: '1', test_name: 'restart', outcome: 'PASS', assertions: { stored: { tag: null } } };
  const base = { behavior_kind: 'internal-test', field: 'stored.tag', value_type: 'string', unit: '1',
    scenario: 'clean', test_name: 'restart', missing_fields: ['stored.tag'] };
  assert.equal(reconcile(row, { ...base, expected: 'null' }, 'internal-test').checks[0].verdict, 'ok');
  assert.notEqual(reconcile(row, { ...base, expected: 'v1' }, 'internal-test').checks[0].verdict, 'ok');
});

test('Given a check with no section and the sentinel unit, When reconciled across sections through the measurement index, Then the row resolves', async () => {
  const { createMeasurementIndex } = await import('../src/native/evidence/measurement-index.mjs');
  const records = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'cold', unit: 'tests/a.test.mjs:3', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 } })].join('\n');
  const sections = parseRecordSections(records);
  const check = { id: 'F-carried', record_id: null, verdict: 'not_proven', behavior_kind: 'internal-test',
    test_path: 'a_test.go', test_line: 3, scenario: 'cold', field: 'writes', value_type: 'number', unit: '1',
    test_name: 'restart', expected: '0', missing_fields: ['writes'] };
  assert.equal(reconcileEvidenceCheck(check, { sections, records }).verdict, 'not_proven');
  assert.equal(reconcileAcrossSections(check, { sections, records }).verdict, 'ok');
  const index = await createMeasurementIndex({ sections });
  const viaIndex = reconcileAcrossSections(check, { sections, records, rowsFor: index.rowsFor });
  assert.equal(viaIndex.verdict, 'ok', viaIndex.reason);
  // The symmetric direction: a row written with the sentinel unit must reach a located check
  // through the index bucket for "1", not be filtered out before the matcher sees it.
  const sentinelRecords = ['## Run', 'Behavior: internal-test',
    JSON.stringify({ scenario: 'cold', unit: '1', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 } })].join('\n');
  const sentinelSections = parseRecordSections(sentinelRecords);
  const sentinelIndex = await createMeasurementIndex({ sections: sentinelSections });
  const located = reconcileAcrossSections({ ...check, unit: 'tests/a.test.mjs:3' }, { sections: sentinelSections, records: sentinelRecords, rowsFor: sentinelIndex.rowsFor });
  assert.equal(located.verdict, 'ok', located.reason);
});

test('Given a check citing a structured section that itself rejects it, When reconciled across sections, Then the named verdict stands and no other section is retried', () => {
  const row = JSON.stringify({ scenario: 'cold', unit: '1', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 } });
  const records = ['## A', 'Behavior: external-provider', row, '## B', 'Behavior: internal-test', row].join('\n');
  const check = { id: 'F-named', record_id: 'E-a-1', verdict: 'ok', behavior_kind: 'internal-test',
    test_path: 'a_test.go', test_line: 3, scenario: 'cold', field: 'writes', value_type: 'number', unit: '1',
    test_name: 'restart', expected: '0', missing_fields: ['writes'] };
  const settled = reconcileAcrossSections(check, { sections: parseRecordSections(records), records });
  assert.equal(settled.verdict, 'not_proven');
  assert.match(settled.reason, /declares Behavior: external-provider/u);
});

test('Given two structured sections measuring one identity differently, When reconciled across sections, Then neither order can prove it', () => {
  const row = writes => JSON.stringify({ scenario: 'cold', unit: '1', test_name: 'restart', outcome: 'PASS', assertions: { writes } });
  const check = { id: 'F-carried', record_id: null, verdict: 'not_proven',
    test_path: 'a_test.go', test_line: 3, scenario: 'cold', field: 'writes', value_type: 'number', unit: '1',
    test_name: 'restart', expected: '0', missing_fields: ['writes'] };
  for (const first of [0, 3]) {
    const records = ['## A', 'Behavior: internal-test', row(first), '## B', 'Behavior: internal-test', row(first === 0 ? 3 : 0)].join('\n');
    const settled = reconcileAcrossSections(check, { sections: parseRecordSections(records), records });
    assert.equal(settled.verdict, 'not_proven', settled.reason);
    assert.match(settled.reason, /ambiguous measurement/u);
    assert.equal(settled.behavior_kind, 'internal-test', 'the behavior resolved from the section declaration travels with the answer');
  }
});
