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
  previewBaseEvidence,
  scopeCoverage,
  scopeMatches,
  sha256,
  validateEvidenceCitations,
} from '../src/native/evidence/manifest.mjs';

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

test('Given an internal check whose test changed, When filtered, Then a missing external observation still does not block', () => {
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{
      id: 'E1', behavior_kind: 'internal-test', record: 'test run', test_path: 'a_test.go', test_line: 3,
      expected: '0', observed: 'PASS', verdict: 'not_proven', reason: 'no third provider response exists',
    }],
  }, { changedPaths: ['a_test.go'] });
  assert.equal(filtered.evidence.status, 'ok');
  assert.equal(filtered.suppressed.length, 1);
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

test('Given an internal conflict with contradicted values, When filtered, Then the conflict is kept', () => {
  const filtered = filterEvidenceChecks({
    status: 'conflict',
    checks: [{
      id: 'E1', behavior_kind: 'internal-test', record: 'row: cached 1536', test_path: 'a_test.go', test_line: 3,
      expected: 'next forecast 0', observed: 'next request cached 1536 tokens', verdict: 'conflict', reason: 'the zero did not prove a cold cache',
    }],
  }, { changedPaths: ['a_test.go'] });
  assert.equal(filtered.evidence.status, 'conflict');
  assert.equal(filtered.evidence.checks.length, 1);
});

test('Given a check with no test path, When filtered, Then relevance is not guessed and the check is kept', () => {
  const filtered = filterEvidenceChecks({
    status: 'not_proven',
    checks: [{ id: 'E1', record: 'r', test_path: '', test_line: 1, verdict: 'not_proven', reason: 'unclear' }],
  }, { changedPaths: ['src/a.mjs'] });
  assert.equal(filtered.evidence.checks.length, 1);
  assert.equal(filtered.evidence.status, 'not_proven');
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
