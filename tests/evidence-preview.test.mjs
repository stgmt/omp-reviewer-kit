// Given/When/Then over the evidence preview dry-run: a real repository with base evidence, the
// real preview script, and its exit code. The preview must say "not covered" before the commit —
// the commit itself must never be the first place a scope pattern is judged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sha256 } from '../src/native/evidence/manifest.mjs';
import { copyReviewLauncher } from './support/launcher-context-fixture.mjs';

const KIT_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(KIT_ROOT, 'scripts', 'evidence-preview.mjs');

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
}

function makeRepo(records, scope) {
  const repo = mkdtempSync(path.join(tmpdir(), 'evidence-preview-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  mkdirSync(path.join(repo, 'evidence'));
  writeFileSync(path.join(repo, 'evidence', 'records.md'), records);
  writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope, records: 'records.md', sha256: sha256(records), source: 'human',
  }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}

function runPreview(repo, args) {
  return spawnSync('node', [SCRIPT, repo, ...args], { encoding: 'utf8' });
}

test('Given a covered path under a single-star pattern, When previewed, Then exit 0 and the pattern is named', () => {
  const repo = makeRepo('# Records\n\n## Биллинг\n\n- row\n', ['gateway/model/billing_*.go']);
  try {
    const result = runPreview(repo, ['--paths', 'gateway/model/billing_foo.go']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /gateway\/model\/billing_foo\.go: covered by gateway\/model\/billing_\*\.go/);
    assert.match(result.stdout, /records: records\.md sha256 [0-9a-f]{12} vs manifest [0-9a-f]{12} \(match\)/);
    assert.match(result.stdout, /E-billing-1/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given an uncovered path, When previewed, Then exit 1 and the path is named NOT COVERED before any commit', () => {
  const repo = makeRepo('# Records\n\n## Биллинг\n\n- row\n', ['gateway/model/billing_*.go']);
  try {
    const result = runPreview(repo, ['--paths', 'gateway/model/other.go']);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /gateway\/model\/other\.go: NOT COVERED/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given an unsupported scope pattern, When previewed, Then it is named out loud and the exit is 1', () => {
  const repo = makeRepo('# Records\n', ['src/?.mjs']);
  try {
    const result = runPreview(repo, ['--paths', 'src/a.mjs']);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /unsupported scope pattern\(s\): src\/\?\.mjs/);
    assert.match(result.stdout, /src\/a\.mjs: NOT COVERED/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given the launcher --evidence preview route, When a path is outside the scope, Then it exits 1 naming NOT COVERED and starts no review', async () => {
  const repo = makeRepo('# Records\n\n## Биллинг\n\n- row\n', ['gateway/model/billing_*.go']);
  const kitCopy = mkdtempSync(path.join(tmpdir(), 'evidence-preview-launcher-'));
  try {
    await copyReviewLauncher(kitCopy);
    const runsDir = path.join(kitCopy, 'runs');
    const result = spawnSync('node', [
      path.join(kitCopy, 'scripts', 'run-review.mjs'), '--repo', repo, 'evidence', 'preview', '--paths', 'gateway/model/other.go',
    ], { encoding: 'utf8', env: { ...process.env, OMP_REVIEW_KIT_RUNS_DIR: runsDir } });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /gateway\/model\/other\.go: NOT COVERED/);
    assert.doesNotMatch(result.stdout + result.stderr, /review: run \S+ started/, 'no review starts for a preview');
    assert.equal(existsSync(runsDir), false, 'no run record is written for a preview');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(kitCopy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given the launcher --evidence preview route, When a path is covered, Then it exits 0 naming the covering pattern', async () => {
  const repo = makeRepo('# Records\n\n## Биллинг\n\n- row\n', ['gateway/model/billing_*.go']);
  const kitCopy = mkdtempSync(path.join(tmpdir(), 'evidence-preview-launcher-'));
  try {
    await copyReviewLauncher(kitCopy);
    const result = spawnSync('node', [
      path.join(kitCopy, 'scripts', 'run-review.mjs'), '--repo', repo, 'evidence', 'preview', '--paths', 'gateway/model/billing_foo.go',
    ], { encoding: 'utf8', env: { ...process.env } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /gateway\/model\/billing_foo\.go: covered by gateway\/model\/billing_\*\.go/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(kitCopy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given staged paths and no --paths, When previewed, Then the staged list is the preview input', () => {
  const repo = makeRepo('# Records\n\n## Биллинг\n\n- row\n', ['gateway/model/billing_*.go']);
  try {
    writeFileSync(path.join(repo, 'staged.go'), 'package x\n');
    git(repo, 'add', 'staged.go');
    // staged.go is outside the scope: the preview must refuse with exit 1, naming it.
    const result = runPreview(repo, []);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /staged\.go: NOT COVERED/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
