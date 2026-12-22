// Model-free inspection of real Git repositories through a copied launcher.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { submitCommitContext, validateCommitContext } from '../src/application/commit-context.mjs';
import { sha256 } from '../src/native/evidence/manifest.mjs';
import { SPLIT_GUIDANCE } from '../src/domain/diff-budget.mjs';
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

function runLauncher(launcher, args, { env = {}, input, cwd } = {}) {
  return spawnSync('node', [launcher, ...args], { cwd, encoding: 'utf8', input, env: { ...process.env, ...env } });
}

const validContext = {
  delivery: 'complete',
  intent: { status: 'known', checks: [{ kind: 'requirement', text: 'Keep routes working.', source: 'task brief' }] },
};

test('Given valid context, When checked against the author schema, Then there are no problems', () => {
  const result = validateCommitContext(validContext);
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
});

test('Given a context with an empty checks list, When validated, Then it names intent.checks', () => {
  const result = validateCommitContext({ delivery: 'complete', intent: { status: 'known', checks: [] } });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.field === 'intent.checks'));
});

test('Given malformed JSON on stdin, When preflight reads the draft, Then exit 1 with a $ problem', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const result = runLauncher(launcher, ['--repo', repo, 'preflight', '--context', '-'], { input: '{broken' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.context.ok, false);
  assert.equal(parsed.context.problems[0].field, '$');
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

test('Given staged internal-test evidence with no base manifest, When the launcher runs, Then tiered admission allows the evidence and review asks for context', async t => {
  const launcher = await copiedLauncher(t);
  const repo = await repoWithStagedEvidence(t, '# Records\n\n## Внутренний замер\n\nBehavior: internal-test\n\n- PASS\n');
  const result = runLauncher(launcher, [], { cwd: repo });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /review: EVIDENCE_STAGED/);
  assert.match(result.stderr, /CONTEXT_REQUIRED/);
});

test('Given staged external-provider evidence with no base manifest, When the launcher runs, Then it refuses EVIDENCE_STAGED even before a base is available', async t => {
  const launcher = await copiedLauncher(t);
  const repo = await repoWithStagedEvidence(t, '# Records\n\n## Внешний провайдер\n\nBehavior: external-provider\n\n- row\n');
  const result = runLauncher(launcher, [], { cwd: repo });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /review: EVIDENCE_STAGED/);
  assert.match(result.stderr, /evidence\/records\.md/);
});

test('Given a staged path outside the evidence scope, When preflight runs, Then exit 1 with the uncovered path structured', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'other.go'), 'package model\n');
  git(repo, 'add', 'gateway/model/other.go');
  const result = runLauncher(launcher, ['--repo', repo, 'preflight']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.evidence.uncovered, ['gateway/model/other.go']);
  assert.equal(parsed.evidence.records.match, true);
  assert.deepEqual(parsed.evidence.sections, ['E-records-1', 'E-billing-1']);
  assert.equal(parsed.budget.refused, false);
  assert.deepEqual(parsed.context, { checked: false, ok: null, problems: [] });
});

test('Given an evidence-only change with no base manifest, When preflight runs, Then it passes like the commit gate', async t => {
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
  const prep = JSON.parse(runLauncher(launcher, ['--repo', repo, 'prepare'], { env }).stdout);
  assert.equal(prep.ok, false);
  assert.deepEqual(prep.actions, ['SUBMIT_CONTEXT']);
  assert.equal(prep.requirements.some(r => r.id === 'evidence'), false);
  assert.equal(prep.template.intent.status, 'unknown');
  assert.equal(validateCommitContext(prep.template).ok, true);
  assert.equal((await submitCommitContext({ repo, env, id: prep.request.id, context: validContext })).state, 'ready');
  const result = runLauncher(launcher, ['--repo', repo, 'preflight'], { env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.evidence.evidenceOnly, true);
});

test('Given same-commit internal records without a base, When preflight runs, Then tiered admission accepts them but context is still required', async t => {
  const launcher = await copiedLauncher(t);
  const repo = await repoWithStagedEvidence(t, '# Records\n\n## Внутренний замер\n\nBehavior: internal-test\n\n- PASS\n');
  const result = runLauncher(launcher, ['--repo', repo, 'preflight']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false, result.stdout);
  assert.equal(parsed.evidence.stagedRefused, false);
  assert.equal(parsed.evidence.staged.status, 'valid');
  assert.ok(parsed.actions?.includes('SUBMIT_CONTEXT'));
});

test('Given an evidence-only change carrying an invalid staged manifest, When preflight runs, Then readiness reports failed evidence instead of ready', async t => {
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
    schema: 'review-evidence@1', scope: ['feature.mjs'], records: 'records.md', sha256: sha256(records), source: 'owner-waived',
  }));
  git(repo, 'add', 'evidence/manifest.json', 'evidence/records.md');
  const env = { OMP_REVIEW_KIT_CONTEXT_DIR: repo + '-ctx' };
  t.after(() => rmSync(env.OMP_REVIEW_KIT_CONTEXT_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const prep = JSON.parse(runLauncher(launcher, ['--repo', repo, 'prepare'], { env }).stdout);
  assert.equal(prep.ok, false);
  assert.ok(prep.actions.includes('ADD_EVIDENCE'), JSON.stringify(prep.actions));
  assert.equal((await submitCommitContext({ repo, env, id: prep.request.id, context: validContext })).state, 'ready');
  const result = runLauncher(launcher, ['--repo', repo, 'preflight'], { env });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.checks.evidence, 'failed');
  assert.equal(parsed.evidence.staged.status, 'failed');
  assert.match(parsed.evidence.staged.reason, /staged owner waiver is not accepted/u);
  assert.ok(parsed.actions.includes('ADD_EVIDENCE'), JSON.stringify(parsed.actions));
  assert.equal(parsed.actions.includes('SUBMIT_CONTEXT'), false, JSON.stringify(parsed.actions));
});

test('Given a valid base manifest but evidence staged with code, When preflight runs, Then it predicts the EVIDENCE_STAGED refusal', async t => {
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
  const result = runLauncher(launcher, ['--repo', repo, 'preflight']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.evidence.stagedRefused, true);
});

test('Given a valid but unsubmitted draft, When preflight runs, Then it validates the draft without declaring the commit ready', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'billing_foo.go'), 'package model\n');
  git(repo, 'add', 'gateway/model/billing_foo.go');
  const ctxFile = path.join(repo, '..', `ctx-${path.basename(repo)}.json`);
  writeFileSync(ctxFile, JSON.stringify(validContext));
  t.after(() => rmSync(ctxFile, { force: true }));
  const result = runLauncher(launcher, ['--repo', repo, 'preflight', '--context', ctxFile]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.evidence.coverage[0].pattern, 'gateway/model/billing_*.go');
  assert.deepEqual(parsed.context, { checked: true, ok: true, problems: [] });
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.actions, ['SUBMIT_CONTEXT']);
  assert.doesNotMatch(result.stdout, /REVIEW_RESULT=PASS/);
});

test('Given a path budget of one, When preflight runs over two staged paths, Then the refusal carries the split suggestion', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo(['**']);
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  writeFileSync(path.join(repo, 'a.go'), 'package a\n');
  writeFileSync(path.join(repo, 'b.go'), 'package b\n');
  git(repo, 'add', 'a.go', 'b.go');
  const result = runLauncher(launcher, ['--repo', repo, 'preflight'], { env: { OMP_REVIEW_KIT_MAX_DIFF: '1' } });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.budget.refused, true);
  assert.equal(parsed.budget.reason, 'too-many-paths');
  assert.equal(parsed.budget.suggestion.totalPaths, 2);
  assert.ok(parsed.budget.suggestion.chunks.every(chunk => chunk.count <= 1));
  assert.equal(parsed.budget.suggestion.chunks.reduce((sum, chunk) => sum + chunk.count, 0), 2);
  assert.equal(parsed.splitAdvice.guidance, SPLIT_GUIDANCE);
  assert.equal(parsed.splitAdvice.required, true);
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
    const result = runLauncher(launcher, ['--repo', repo, 'prepare'], { env });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = prepare();
  assert.equal(first.request.state, 'required');
  assert.equal(first.ok, false);
  assert.deepEqual(first.actions, ['SUBMIT_CONTEXT']);
  const missing = { ...validContext, task_id: 'billing', previous_run_id: 'no-such-review' };
  const draft = runLauncher(launcher, ['--repo', repo, 'preflight', '--context', '-'], { input: JSON.stringify(missing), env });
  assert.equal(draft.status, 1);
  assert.equal(JSON.parse(draft.stdout).context.problems[0].field, 'previous_run_id');
  const submit = context => submitCommitContext({ repo, env, id: first.request.id, context });
  await assert.rejects(submit(missing), { code: 'ENOENT' });
  assert.equal(first.evidence.coverage[0].pattern, 'gateway/model/billing_*.go');
  assert.ok(first.requirements.some(rule => rule.id === 'evidence' && rule.action === 'ADD_EVIDENCE'));
  const withEvidence = (...evidence_ids) => submit({ ...validContext, evidence_ids });
  await assert.rejects(withEvidence('E-missing-1'), /missing or ambiguous base section/);
  await assert.rejects(withEvidence('E-billing-1', 'E-billing-1'), /Invalid commit context/);
  assert.equal((await withEvidence('E-billing-1')).state, 'ready');
  const ready = prepare();
  assert.equal(ready.request.state, 'ready');
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.actions, []);
  const preflight = runLauncher(launcher, ['--repo', repo, 'preflight'], { env });
  assert.equal(preflight.status, 0);
  assert.equal(JSON.parse(preflight.stdout).ok, true);
  writeFileSync(path.join(repo, file), 'package model\n// revision\n');
  git(repo, 'add', file);
  const second = prepare();
  assert.notEqual(first.request.id, second.request.id);
  assert.equal(second.request.state, 'required');
  assert.equal(second.ancestor.id, first.request.id);
  assert.deepEqual(second.ancestor.modifiedPaths, [file]);
  assert.deepEqual(second.ancestor.context.evidence_ids, ['E-billing-1']);
});

test('Given a bad context file, When preflight --context runs, Then the problems are listed and exit is 1', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'billing_foo.go'), 'package model\n');
  git(repo, 'add', 'gateway/model/billing_foo.go');
  const ctxFile = path.join(repo, '..', `bad-${path.basename(repo)}.json`);
  writeFileSync(ctxFile, JSON.stringify({ delivery: 'complete', intent: { status: 'known', checks: [] } }));
  t.after(() => rmSync(ctxFile, { force: true }));
  const result = runLauncher(launcher, ['--repo', repo, 'preflight', '--context', ctxFile]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.context.problems.some(problem => problem.field === 'intent.checks'));
  assert.equal(parsed.context.ok, false);
  assert.equal(parsed.ok, false);
});

test('Given a staged input manifest whose rows no longer match the frozen tree, When preflight runs, Then readiness refuses before any model', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const { createHash } = await import('node:crypto');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const appBytes = 'export const value = 1;\n';
  writeFileSync(path.join(repo, 'app.js'), appBytes);
  const good = [{ path: 'app.js', bytes: Buffer.byteLength(appBytes), sha256: sha(appBytes) }];
  const manifest = entries => JSON.stringify({ schema: 'example@1',
    algorithm: 'sha256(path NUL sha256 NUL bytes LF), paths code-point sorted',
    aggregateSha256: sha(entries.map(row => `${row.path}\0${row.sha256}\0${row.bytes}\n`).join('')), entries });
  writeFileSync(path.join(repo, 'build.inputs.json'), manifest([{ ...good[0], bytes: good[0].bytes + 1 }]));
  git(repo, 'add', 'app.js', 'build.inputs.json');
  const bad = runLauncher(launcher, ['--repo', repo, 'preflight']);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  const parsed = JSON.parse(bad.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.actions.includes('FIX_INPUT_MANIFEST'), JSON.stringify(parsed.actions));
  assert.ok(parsed.manifests.problems.some(problem => /bytes\/sha256 mismatch/u.test(problem)), JSON.stringify(parsed.manifests));
  assert.ok(parsed.context.problems.some(problem => problem.field === 'inputs'));
  writeFileSync(path.join(repo, 'build.inputs.json'), manifest(good));
  git(repo, 'add', 'build.inputs.json');
  const clean = JSON.parse(runLauncher(launcher, ['--repo', repo, 'preflight']).stdout);
  assert.deepEqual(clean.manifests.problems, []);
  assert.equal(clean.manifests.checked, 1);
  assert.ok(!clean.actions.includes('FIX_INPUT_MANIFEST'));
});

test('Given a change over the review unit, When prepare runs, Then it reports measured load and contract guidance with no commit plan', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  writeFileSync(path.join(repo, 'a.txt'), 'a'.repeat(900));
  writeFileSync(path.join(repo, 'b.txt'), 'b'.repeat(900));
  git(repo, 'add', 'a.txt', 'b.txt');
  const prepared = JSON.parse(runLauncher(launcher, ['--repo', repo, 'prepare'], { env: { OMP_REVIEW_KIT_MAX_UNIT: '10/1/40' } }).stdout);
  assert.equal(prepared.unit.over, true, JSON.stringify(prepared.unit));
  assert.ok(prepared.unit.reasons.includes('unit-too-many-kilobytes'), JSON.stringify(prepared.unit.reasons));
  assert.ok(prepared.unit.metrics.kilobytes > 2, 'the staged patch carries both files');
  assert.equal(Object.hasOwn(prepared.unit, 'suggestion'), false, JSON.stringify(prepared.unit));
  assert.equal(prepared.unitSuggestion.length, 2, JSON.stringify(prepared.unitSuggestion));
  assert.match(prepared.unitSuggestion[0], /^review unit: 2 path\(s\), \d+ KB, 0 obligation\(s\) — over 10\/1\/40$/u);
  assert.equal(prepared.unitSuggestion[1], SPLIT_GUIDANCE);
  assert.doesNotMatch(JSON.stringify(prepared.unitSuggestion), /chunk|a\.txt|b\.txt|commit \d/u);
  assert.equal(prepared.splitAdvice.required, false);
  assert.equal(prepared.splitAdvice.guidance, SPLIT_GUIDANCE);
});

test('Given staged test assertions and a malformed unit, When prepare runs, Then the metric is counted and the bad value is named', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  writeFileSync(path.join(repo, 'start.test.mjs'), [
    "import assert from 'node:assert/strict';", '// assert.equal(commented, 1);', 'const helper = () => 1;',
    'assert.equal(row.writes, 0);', 'assert.equal(row.retries, 1);', 't.is(row.flag, true);',
  ].join('\n'));
  git(repo, 'add', 'start.test.mjs');
  const counted = JSON.parse(runLauncher(launcher, ['--repo', repo, 'prepare'], { env: { OMP_REVIEW_KIT_MAX_UNIT: '10/200/2' } }).stdout);
  assert.equal(counted.unit.metrics.assertions, 3, JSON.stringify(counted.unit));
  assert.ok(counted.unit.reasons.includes('unit-too-many-assertions'), JSON.stringify(counted.unit.reasons));
  const broken = JSON.parse(runLauncher(launcher, ['--repo', repo, 'prepare'], { env: { OMP_REVIEW_KIT_MAX_UNIT: 'oops' } }).stdout);
  assert.match(broken.unit.invalid, /review unit invalid: oops/u);
  assert.equal(broken.unit.over, false, 'a malformed value is named, never treated as a real ceiling');
});

test('Given a repository with a submitted context, When a mistyped verb or retired flag is used, Then refuse before any review starts', async t => {
  const launcher = await copiedLauncher(t);
  const repo = makeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(repo, 'gateway', 'model'), { recursive: true });
  writeFileSync(path.join(repo, 'gateway', 'model', 'billing_foo.go'), 'package model\n');
  git(repo, 'add', 'gateway/model/billing_foo.go');
  const prepared = runLauncher(launcher, ['prepare'], { cwd: repo });
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  for (const args of [['commmit'], ['--commit', '--context', '-', '-m', 'x'], ['--repo', '  ', 'status']]) {
    const result = runLauncher(launcher, args, { cwd: repo, input: JSON.stringify(validContext) });
    assert.equal(result.status, 1, args.join(' '));
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.state, 'REFUSED', args.join(' '));
    assert.equal(parsed.reason, 'INVALID_COMMAND', args.join(' '));
    assert.doesNotMatch(result.stderr, /review: (PASS|BLOCK|CONTEXT_REQUIRED|run)/u, args.join(' '));
  }
});
