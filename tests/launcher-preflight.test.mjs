// Given/When/Then over the launcher's model-free routes: --context validate/init and
// --preflight. Real Git repositories and the real copied launcher; no Bun, no review, no model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { sha256 } from '../src/native/evidence/manifest.mjs';
import { copyReviewLauncher } from './support/launcher-context-fixture.mjs';

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
}

function makeRepo(scope = ['gateway/model/billing_*.go']) {
  const repo = mkdtempSync(path.join(tmpdir(), 'launcher-preflight-repo-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  const records = '# Records\n\n## Биллинг\n\n- row\n';
  mkdirSync(path.join(repo, 'evidence'));
  writeFileSync(path.join(repo, 'evidence', 'records.md'), records);
  writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope, records: 'records.md', sha256: sha256(records), source: 'human',
  }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}

async function copiedLauncher(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'launcher-preflight-kit-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await copyReviewLauncher(root);
  return path.join(root, 'scripts', 'run-review.mjs');
}

function runLauncher(launcher, args, { env = {}, input } = {}) {
  return spawnSync('node', [launcher, ...args], { encoding: 'utf8', input, env: { ...process.env, ...env } });
}

const validContext = {
  delivery: 'complete',
  intent: { status: 'known', checks: [{ kind: 'requirement', text: 'Keep routes working.', source: 'task brief' }] },
};

test('Given a valid context file, When --context validate runs, Then exit 0 with no problems', async t => {
  const launcher = await copiedLauncher(t);
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-preflight-ctx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(dir, 'context.json');
  writeFileSync(file, JSON.stringify(validContext));
  const result = runLauncher(launcher, ['--context', 'validate', file]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, problems: [] });
});

test('Given a context with an empty checks list, When --context validate runs, Then exit 1 naming intent.checks', async t => {
  const launcher = await copiedLauncher(t);
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-preflight-ctx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(dir, 'context.json');
  writeFileSync(file, JSON.stringify({ delivery: 'complete', intent: { status: 'known', checks: [] } }));
  const result = runLauncher(launcher, ['--context', 'validate', file]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.problems.map(problem => problem.field).join(','), /intent\.checks/);
});

test('Given malformed JSON on stdin, When --context validate - runs, Then exit 1 with a $ problem', async t => {
  const launcher = await copiedLauncher(t);
  const result = runLauncher(launcher, ['--context', 'validate', '-'], { input: '{broken' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.problems[0].field, '$');
});

test('Given --context init, When its output is validated, Then the template passes', async t => {
  const launcher = await copiedLauncher(t);
  const init = runLauncher(launcher, ['--context', 'init', 'abc123']);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const template = JSON.parse(init.stdout);
  assert.equal(template.intent.status, 'unknown');
  const validated = runLauncher(launcher, ['--context', 'validate', '-'], { input: init.stdout });
  assert.equal(validated.status, 0, validated.stdout + validated.stderr);
});

async function repoWithStagedEvidence(t, records) {
  const repo = mkdtempSync(path.join(tmpdir(), 'launcher-tier-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  writeFileSync(path.join(repo, 'feature.mjs'), 'export const feature = 2;\n');
  mkdirSync(path.join(repo, 'evidence'));
  writeFileSync(path.join(repo, 'evidence', 'records.md'), records);
  writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope: ['feature.mjs'], records: 'records.md', sha256: sha256(records), source: 'human',
  }));
  git(repo, 'add', 'feature.mjs', 'evidence/manifest.json', 'evidence/records.md');
  return repo;
}

test('Given staged internal-test evidence with no base manifest, When the launcher runs, Then it refuses self-certification before requesting context', async t => {
  const launcher = await copiedLauncher(t);
  const repo = await repoWithStagedEvidence(t, '# Records\n\n## Внутренний замер\n\nBehavior: internal-test\n\n- PASS\n');
  const result = runLauncher(launcher, [repo]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /review: EVIDENCE_STAGED/);
  assert.doesNotMatch(result.stderr, /CONTEXT_REQUIRED/);
});

test('Given staged external-provider evidence with no base manifest, When the launcher runs, Then it refuses EVIDENCE_STAGED even before a base is available', async t => {
  const launcher = await copiedLauncher(t);
  const repo = await repoWithStagedEvidence(t, '# Records\n\n## Внешний провайдер\n\nBehavior: external-provider\n\n- row\n');
  const result = runLauncher(launcher, [repo]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /review: EVIDENCE_STAGED/);
  assert.match(result.stderr, /evidence\/records\.md/);
});

test('Given a staged path outside the evidence scope, When --preflight --json runs, Then exit 1 with the uncovered path structured', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'other.go'), 'package model\n');
  git(repo, 'add', 'gateway/model/other.go');
  const result = runLauncher(launcher, [repo, '--preflight', '--json']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.evidence.uncovered, ['gateway/model/other.go']);
  assert.equal(parsed.evidence.records.match, true);
  assert.deepEqual(parsed.evidence.sections, ['E-records-1', 'E-billing-1']);
  assert.equal(parsed.budget.refused, false);
  assert.deepEqual(parsed.context, { checked: false, ok: null, problems: [] });
});

test('Given an evidence-only change with no base manifest, When --preflight --json runs, Then it passes like the commit gate', async t => {
  const launcher = await copiedLauncher(t);
  const repo = mkdtempSync(path.join(tmpdir(), 'launcher-preflight-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  const records = '# Records\n\n## Замер\n\nBehavior: internal-test\n\n- PASS\n';
  mkdirSync(path.join(repo, 'evidence'));
  writeFileSync(path.join(repo, 'evidence', 'records.md'), records);
  writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope: ['feature.mjs'], records: 'records.md', sha256: sha256(records), source: 'human',
  }));
  git(repo, 'add', 'evidence/manifest.json', 'evidence/records.md');
  const env = { OMP_REVIEW_KIT_CONTEXT_DIR: repo + '-ctx' };
  t.after(() => rmSync(env.OMP_REVIEW_KIT_CONTEXT_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const prep = JSON.parse(runLauncher(launcher, [repo, '--prepare', '--json'], { env }).stdout);
  assert.equal(prep.ok, false);
  assert.deepEqual(prep.actions, ['SUBMIT_CONTEXT']);
  assert.equal(prep.requirements.some(r => r.id === 'evidence'), false);
  assert.equal(runLauncher(launcher, [repo, '--context', 'submit', prep.request.id, '-'], { env, input: JSON.stringify(validContext) }).status, 0);
  const result = runLauncher(launcher, [repo, '--preflight', '--json'], { env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.evidence.evidenceOnly, true);
});

test('Given same-commit internal records without a base, When --preflight --json runs, Then it refuses self-certification like the hook', async t => {
  const launcher = await copiedLauncher(t);
  const repo = await repoWithStagedEvidence(t, '# Records\n\n## Внутренний замер\n\nBehavior: internal-test\n\n- PASS\n');
  const result = runLauncher(launcher, [repo, '--preflight', '--json']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false, result.stdout);
  assert.equal(parsed.evidence.stagedRefused, true);
});

test('Given a valid base manifest but evidence staged with code, When --preflight --json runs, Then it predicts the EVIDENCE_STAGED refusal', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'billing_foo.go'), 'package model\n');
  const updated = '# Records\n\n## Биллинг\n\n- updated row\n';
  writeFileSync(path.join(repo, 'evidence', 'records.md'), updated);
  const manifest = JSON.parse(readFileSync(path.join(repo, 'evidence', 'manifest.json'), 'utf8'));
  manifest.sha256 = sha256(updated);
  writeFileSync(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify(manifest));
  git(repo, 'add', 'gateway/model/billing_foo.go', 'evidence/manifest.json', 'evidence/records.md');
  const result = runLauncher(launcher, [repo, '--preflight', '--json']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.evidence.stagedRefused, true);
});

test('Given a valid but unsubmitted draft, When --preflight runs, Then it validates the draft without declaring the commit ready', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'billing_foo.go'), 'package model\n');
  git(repo, 'add', 'gateway/model/billing_foo.go');
  const ctxFile = path.join(repo, '..', `ctx-${path.basename(repo)}.json`);
  writeFileSync(ctxFile, JSON.stringify(validContext));
  t.after(() => rmSync(ctxFile, { force: true }));
  const result = runLauncher(launcher, [repo, '--preflight', '--context', ctxFile]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /covered by gateway\/model\/billing_\*\.go/);
  assert.match(result.stdout, /^context: ok$/m);
  assert.match(result.stdout, /^preflight: SUBMIT_CONTEXT/m);
  assert.doesNotMatch(result.stdout, /REVIEW_RESULT=PASS/);
});

test('Given a path budget of one, When --preflight --json runs over two staged paths, Then the refusal carries the split suggestion', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo(['**']);
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  writeFileSync(path.join(repo, 'a.go'), 'package a\n');
  writeFileSync(path.join(repo, 'b.go'), 'package b\n');
  git(repo, 'add', 'a.go', 'b.go');
  const result = runLauncher(launcher, [repo, '--preflight', '--json'], { env: { OMP_REVIEW_KIT_MAX_DIFF: '1' } });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.budget.refused, true);
  assert.equal(parsed.budget.reason, 'too-many-paths');
  assert.equal(parsed.budget.suggestion.totalPaths, 2);
  assert.ok(parsed.budget.suggestion.chunks.every(chunk => chunk.count <= 1));
  assert.equal(parsed.budget.suggestion.chunks.reduce((sum, chunk) => sum + chunk.count, 0), 2);
});

test('Given billing scope, When preparing the change, Then IDs bind to the exact base and no ancestor is submitted implicitly', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  const env = { OMP_REVIEW_KIT_CONTEXT_DIR: `${repo}-context` };
  for (const dir of [repo, env.OMP_REVIEW_KIT_CONTEXT_DIR]) t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  mkdirSync(path.join(repo, 'gateway/model'), { recursive: true });
  const file = 'gateway/model/billing_foo.go';
  writeFileSync(path.join(repo, file), 'package model\n');
  git(repo, 'add', file);
  const prepare = () => {
    const result = runLauncher(launcher, [repo, '--prepare', '--json'], { env });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = prepare();
  assert.equal(first.request.state, 'required');
  assert.equal(first.ok, false);
  assert.deepEqual(first.actions, ['SUBMIT_CONTEXT']);
  const missing = { ...validContext, task_id: 'billing', previous_run_id: 'no-such-review' };
  const draft = runLauncher(launcher, [repo, '--preflight', '--json', '--context', '-'], { input: JSON.stringify(missing), env });
  assert.equal(draft.status, 1);
  assert.equal(JSON.parse(draft.stdout).context.problems[0].field, 'previous_run_id');
  assert.equal(runLauncher(launcher, [repo, '--context', 'submit', first.request.id, '-'], { input: JSON.stringify(missing), env }).status, 1);
  assert.equal(first.evidence.coverage[0].pattern, 'gateway/model/billing_*.go');
  assert.ok(first.requirements.some(rule => rule.id === 'evidence' && rule.action === 'ADD_EVIDENCE'));
  const submit = ids => runLauncher(launcher, [repo, '--context', 'submit', first.request.id, '-'], { env, input: JSON.stringify({ ...validContext, evidence_ids: ids }) });
  assert.equal(submit(['E-missing-1']).status, 1);
  assert.equal(submit(['E-billing-1', 'E-billing-1']).status, 1);
  assert.equal(submit(['E-billing-1']).status, 0);
  const ready = prepare();
  assert.equal(ready.request.state, 'ready');
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.actions, []);
  const human = runLauncher(launcher, [repo, '--preflight'], { env });
  assert.equal(human.status, 0);
  assert.match(human.stdout, /^preflight: READY/m);
  writeFileSync(path.join(repo, file), 'package model\n// revision\n');
  git(repo, 'add', file);
  const second = prepare();
  assert.notEqual(first.request.id, second.request.id);
  assert.equal(second.request.state, 'required');
  assert.equal(second.ancestor.id, first.request.id);
  assert.deepEqual(second.ancestor.modifiedPaths, [file]);
  assert.deepEqual(second.ancestor.context.evidence_ids, ['E-billing-1']);
});

test('Given a bad context file, When --preflight --context runs, Then the problems are listed and exit is 1', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'billing_foo.go'), 'package model\n');
  git(repo, 'add', 'gateway/model/billing_foo.go');
  const ctxFile = path.join(repo, '..', `bad-${path.basename(repo)}.json`);
  writeFileSync(ctxFile, JSON.stringify({ delivery: 'complete', intent: { status: 'known', checks: [] } }));
  t.after(() => rmSync(ctxFile, { force: true }));
  const result = runLauncher(launcher, [repo, '--preflight', '--context', ctxFile]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /context problem intent\.checks:/);
  assert.match(result.stdout, /^preflight: FAIL/m);
});
