import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadBaseEvidence, materializeEvidence, scopeMatches, sha256, validateEvidenceCitations } from '../src/native/evidence/manifest.mjs';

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

test('base-revision evidence is read, while a staged poison is ignored', () => {
  const real = '# records\nrow 1: observed 0\nrow 2: observed 1536\n';
  const repo = makeRepo(real);
  try {
    const before = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.equal(before.status, undefined);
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

test('a scope miss means no evidence applies', () => {
  const repo = makeRepo('# records\n', { scope: ['other/file.go'] });
  try {
    assert.equal(loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] }), null);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a hash mismatch is not_proven, not trusted', () => {
  const repo = makeRepo('# records\n', { sha: '0'.repeat(64) });
  try {
    const result = loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] });
    assert.ok(result, 'the malformed or incomplete evidence must be not_proven, not absent');
    assert.equal(result.status, 'not_proven');
    assert.match(result.reason, /hash mismatch/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an unreadable repository is not_proven, while a missing manifest is absent', () => {
  const missing = loadBaseEvidence({ repo: path.join(tmpdir(), 'review-evidence-no-repo'), changedPaths: ['src/a.mjs'] });
  assert.equal(missing.status, 'not_proven');
  assert.match(missing.reason, /unreadable/);
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-empty-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    git(repo, 'commit', '--allow-empty', '-qm', 'base');
    assert.equal(loadBaseEvidence({ repo, changedPaths: ['src/a.mjs'] }), null);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('citations must name a staged test line and a measured record', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-evidence-citation-'));
  try {
    mkdirSync(path.join(dir, 'gateway', 'service'), { recursive: true });
    writeFileSync(path.join(dir, 'gateway', 'service', 'cache_history_test.go'), 'one\ntwo\nthree\n');
    const records = '{"forecast_before":800,"next_cached":3584}\n';
    const valid = validateEvidenceCitations({
      checks: [{ id: 'E1', record: '{"forecast_before":800', test_path: 'gateway/service/cache_history_test.go', test_line: 2, verdict: 'conflict' }],
      snapshotDir: dir,
      changedPaths: ['gateway/service/cache_history_test.go'],
      records,
      recordsName: 'records.json',
    });
    assert.deepEqual(valid, []);
    const invalid = validateEvidenceCitations({
      checks: [{ id: 'E9', record: 'FAKE ROW', test_path: 'gateway/service/cache_history_test.go', test_line: 999999, verdict: 'conflict' }],
      snapshotDir: dir,
      changedPaths: ['gateway/service/cache_history_test.go'],
      records,
      recordsName: 'records.json',
    });
    assert.match(invalid.join('\n'), /test line 999999/);
    assert.match(invalid.join('\n'), /record citation is not a measured excerpt from records\.json/);
    const notStaged = validateEvidenceCitations({
      checks: [{ id: 'E2', record: '{"forecast_before":800', test_path: 'b.mjs', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      changedPaths: ['gateway/service/cache_history_test.go'],
      records,
      recordsName: 'records.json',
    });
    assert.match(notStaged.join('\n'), /test path is not staged/);
    const escaped = validateEvidenceCitations({
      checks: [{ id: 'E3', record: '{"forecast_before":800', test_path: '../outside_test.go', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      changedPaths: ['gateway/service/cache_history_test.go'],
      records,
      recordsName: 'records.json',
    });
    assert.match(escaped.join('\n'), /escapes the snapshot/);
    const emptyPath = validateEvidenceCitations({
      checks: [{ id: 'E4', record: '{"forecast_before":800', test_path: '', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      changedPaths: ['gateway/service/cache_history_test.go'],
      records,
      recordsName: 'records.json',
    });
    assert.match(emptyPath.join('\n'), /has no test path/);
    const okShort = validateEvidenceCitations({
      checks: [{ id: 'E5', record: 'row 1', test_path: 'gateway/service/cache_history_test.go', test_line: 1, verdict: 'ok' }],
      snapshotDir: dir,
      changedPaths: ['gateway/service/cache_history_test.go'],
      records,
      recordsName: 'records.json',
    });
    assert.deepEqual(okShort, []);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    assert.equal(result.status, 'not_proven');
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
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an unborn HEAD means no evidence, not a read error', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'review-evidence-unborn-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    writeFileSync(path.join(repo, 'staged.mjs'), 'export const staged = 1;\n');
    git(repo, 'add', 'staged.mjs');
    assert.equal(loadBaseEvidence({ repo, changedPaths: ['staged.mjs'] }), null);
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
    assert.equal(result.status, 'not_proven');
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
    assert.equal(result.status, 'not_proven');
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
    assert.equal(result.status, 'not_proven');
    assert.match(result.reason, /records missing/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
