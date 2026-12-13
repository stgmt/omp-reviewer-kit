// Given/When/Then over the real pre-commit hook. Every repository here is a real Git repository,
// the hook is the one `setup` installs, and git itself runs it. Nothing is mocked: the offline
// cases need no model; the live case (OMP_REVIEW_KIT_LIVE_E2E=1) runs the native review on the
// owner's OMP configuration and spends a few cents of model time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { PluginInstallerService } from '../src/index.mjs';
import { main as runNativeHost } from '../src/native/native-host.mjs';
import { sha256 } from '../src/native/evidence/manifest.mjs';
import { attachContext, copyReviewLauncher } from './support/launcher-context-fixture.mjs';

import { showCommitContexts } from '../src/application/commit-context.mjs';
import { readFrozenChange } from '../src/native/snapshot.mjs';

async function requestDiff(repo, env, id) {
  const [request] = await showCommitContexts({ repo, env, id });
  return (await readFrozenChange(request.scope, env)).diff.toString('utf8');
}

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isLive = process.env.OMP_REVIEW_KIT_LIVE_E2E === '1';

function git(cwd, args, env = process.env) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env });
}

async function hookRepo(env = {}, { evidence = true } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'omp-e2e-hook-'));
  const repo = path.join(base, 'repo');
  const reports = path.join(base, 'reports');
  const runs = path.join(base, 'runs');
  const envWith = {
    ...process.env,
    OMP_REVIEW_KIT_PLUGIN_DIR: kitRoot,
    OMP_REVIEW_KIT_REPORTS_DIR: reports,
    OMP_REVIEW_KIT_RUNS_DIR: runs,
    OMP_REVIEW_KIT_CONTEXT_DIR: path.join(base, 'context'),
    OMP_REVIEW_KIT_JOURNAL_DIR: path.join(base, 'journal'),
    ...env,
  };
  await mkdir(repo, { recursive: true });
  assert.equal(git(repo, ['init', '-q']).status, 0);
  git(repo, ['config', 'user.name', 'E2E']);
  git(repo, ['config', 'user.email', 'e2e@test.local']);
  await writeFile(path.join(repo, 'README.md'), '# seed\n');
  if (evidence) {
    await mkdir(path.join(repo, 'evidence'), { recursive: true });
    await writeFile(path.join(repo, 'evidence', 'manifest.json'), `${JSON.stringify({
      schema: 'review-evidence@1',
      scope: ['**'],
      source: 'owner-waived',
      waiver: { owner: 'e2e owner', reason: 'the fixture has no measured records', scope: ['**'], expiry: '2099-01-01' },
    }, null, 2)}\n`);
  }
  assert.equal(git(repo, ['add', '-A']).status, 0);
  assert.equal(git(repo, ['commit', '-q', '--no-verify', '-m', 'seed']).status, 0);
  const setup = await new PluginInstallerService().setup(repo);
  assert.equal(setup.success, true, JSON.stringify(setup));
  return { base, repo, reports, envWith, cleanup: () => rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) };
}

test('Given the hook is installed and nothing is staged, When git runs the hook, Then the review is skipped and the hook exits 0', async () => {
  const fx = await hookRepo();
  try {
    const run = git(fx.repo, ['hook', 'run', '--ignore-missing', 'pre-commit'], fx.envWith);
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /^review: SKIPPED \(no staged changes\)$/m);
    const hostOutput = [];
    assert.equal(await runNativeHost([fx.repo], {
      env: fx.envWith, stdout: { write: () => {} }, stderr: { write: text => hostOutput.push(text) },
    }), 0, hostOutput.join(''));
    assert.match(hostOutput.join(''), /^review: SKIPPED \(no staged changes\)$/m);
  } finally {
    await fx.cleanup();
  }
});

test('Given the directory is not a Git repository, When the native host runs, Then it blocks with exit 1 and names the host error', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'omp-e2e-host-error-'));
  const stderr = [];
  try {
    const code = await runNativeHost([base], {
      stderr: { write: text => stderr.push(text) },
      stdout: { write: () => {} },
    });
    assert.equal(code, 1, stderr.join(''));
    assert.match(stderr.join(''), /^review: BLOCK \[PROCEDURAL\] \(host error: /m);
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

test('Given a context attached before the first real commit, Git starts the normal review without requesting context', async () => {
  const fx = await hookRepo({ OMP_REVIEW_KIT_BUN: path.join(tmpdir(), 'omp-e2e-no-such-bun', 'bun') });
  try {
    const headBefore = git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim();
    await writeFile(path.join(fx.repo, 'feature.mjs'), 'export const value = 1;\n');
    assert.equal(git(fx.repo, ['add', 'feature.mjs']).status, 0);
    attachContext(fx.repo, fx.envWith);
    const commit = git(fx.repo, ['commit', '-q', '-m', 'add feature'], fx.envWith);
    assert.notEqual(commit.status, 0, `${commit.stdout}${commit.stderr}`);
    assert.match(`${commit.stdout}${commit.stderr}`, /^review: BLOCK \(bun is required/m);
    assert.doesNotMatch(commit.stderr, /CONTEXT_REQUIRED/);
    assert.equal(git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, 'a blocked review never creates a commit');
  } finally {
    await fx.cleanup();
  }
});

test('Given no context for a real partial commit, Git requests its exact tree and the same retry uses the recovered context', async () => {
  const fx = await hookRepo({ OMP_REVIEW_KIT_BUN: path.join(tmpdir(), 'omp-e2e-no-such-bun', 'bun') });
  try {
    const head = git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim();
    await writeFile(path.join(fx.repo, 'README.md'), '# selected change\n');
    await writeFile(path.join(fx.repo, 'unrelated.md'), '# unrelated staged change\n');
    assert.equal(git(fx.repo, ['add', '--', 'unrelated.md']).status, 0);
    const args = ['commit', '-q', '--only', '-m', 'partial change', '--', 'README.md'];
    const first = git(fx.repo, args, fx.envWith);
    assert.notEqual(first.status, 0);
    const id = first.stderr.match(/^review: CONTEXT_REQUIRED ([0-9a-f]{64})/m)?.[1];
    assert.ok(id, first.stderr);
    assert.doesNotMatch(first.stderr, /bun is required|^review: run /m);
    assert.match(first.stderr, /^Next: node \S+ commit --context <file-or-> -m <message>$/m);
    const diff = await requestDiff(fx.repo, fx.envWith, id);
    assert.match(diff, /^\+# selected change\r?$/m);
    assert.doesNotMatch(diff, /unrelated/);
    attachContext(fx.repo, fx.envWith, { id });
    const retry = git(fx.repo, args, fx.envWith);
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /^review: BLOCK \(bun is required/m);
    assert.doesNotMatch(retry.stderr, /CONTEXT_REQUIRED/);
    assert.equal(git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim(), head);
    assert.equal(git(fx.repo, ['diff', '--cached', '--name-only']).stdout.trim(), 'unrelated.md');
    await writeFile(path.join(fx.repo, 'README.md'), '# changed after submitting context\n');
    const changed = git(fx.repo, args, fx.envWith);
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /^review: CONTEXT_REQUIRED /m);
    assert.doesNotMatch(changed.stderr, new RegExp(id));
  } finally {
    await fx.cleanup();
  }
});

test('A source checkout prints a working recovery command even when its installed plugin is older', async () => {
  const fx = await hookRepo();
  try {
    const stale = path.join(fx.base, 'older-plugin');
    await mkdir(path.join(stale, 'scripts'), { recursive: true });
    await writeFile(path.join(stale, 'scripts', 'run-review.mjs'), 'process.exitCode = 2;\n');
    const env = {
      ...fx.envWith, OMP_REVIEW_KIT_PLUGIN_DIR: stale,
      OMP_REVIEW_KIT_BUN: path.join(fx.base, 'no-such-bun'),
    };
    await copyReviewLauncher(fx.repo);
    await writeFile(path.join(fx.repo, 'feature.md'), '# Recover the staged change\n');
    assert.equal(git(fx.repo, ['add', 'feature.md']).status, 0);
    const args = ['commit', '-q', '-m', 'review from source'];
    const first = git(fx.repo, args, env);
    assert.equal(first.status, 1, first.stderr);
    const command = first.stderr.match(/^Next: node (\S+) commit --context <file-or-> -m <message>$/m);
    assert.ok(command, first.stderr);
    const id = first.stderr.match(/^review: CONTEXT_REQUIRED ([0-9a-f]{64})/m)?.[1];
    assert.ok(id, first.stderr);
    const prepared = spawnSync(process.execPath, [command[1], 'prepare'], { cwd: fx.repo, env, encoding: 'utf8' });
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(JSON.parse(prepared.stdout).request.id, id);
    assert.match(await requestDiff(fx.repo, env, id), /^\+# Recover the staged change\r?$/m);
    attachContext(fx.repo, env, { id });
    const retry = git(fx.repo, args, env);
    assert.equal(retry.status, 1, retry.stderr);
    assert.match(retry.stderr, /^review: BLOCK \(bun is required/m);
    assert.doesNotMatch(retry.stderr, /CONTEXT_REQUIRED/);
  } finally {
    await fx.cleanup();
  }
});

test('Given a base revision without a manifest or waiver, When a code change is committed, Then the hook refuses with EVIDENCE_REQUIRED before any model', async () => {
  const fx = await hookRepo({ OMP_REVIEW_KIT_BUN: path.join(tmpdir(), 'omp-e2e-no-such-bun', 'bun') }, { evidence: false });
  try {
    const head = git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim();
    await writeFile(path.join(fx.repo, 'feature.mjs'), 'export const value = 1;\n');
    assert.equal(git(fx.repo, ['add', 'feature.mjs']).status, 0);
    const commit = git(fx.repo, ['commit', '-q', '-m', 'add feature'], fx.envWith);
    assert.notEqual(commit.status, 0);
    const output = `${commit.stdout}${commit.stderr}`;
    assert.match(output, /^review: EVIDENCE_REQUIRED /m);
    assert.match(output, /Changed paths: feature\.mjs/);
    assert.match(output, /review-evidence@1/);
    assert.match(output, /sha256/);
    assert.match(output, /evidence init/);
    assert.doesNotMatch(output, /bun is required|CONTEXT_REQUIRED/);
    assert.equal(git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim(), head, 'a refused gate never creates a commit');
  } finally {
    await fx.cleanup();
  }
});

test('Given a base revision without a manifest or waiver, When a documentation-only change is committed, Then the hook still refuses with EVIDENCE_REQUIRED', async () => {
  const fx = await hookRepo({ OMP_REVIEW_KIT_BUN: path.join(tmpdir(), 'omp-e2e-no-such-bun', 'bun') }, { evidence: false });
  try {
    await writeFile(path.join(fx.repo, 'README.md'), '# changed documentation\n');
    assert.equal(git(fx.repo, ['add', 'README.md']).status, 0);
    const commit = git(fx.repo, ['commit', '-q', '-m', 'edit docs'], fx.envWith);
    assert.notEqual(commit.status, 0);
    assert.match(commit.stderr, /^review: EVIDENCE_REQUIRED /m);
    assert.match(commit.stderr, /Changed paths: README\.md/);
    assert.doesNotMatch(commit.stderr, /bun is required|CONTEXT_REQUIRED/);
  } finally {
    await fx.cleanup();
  }
});

test('Given evidence staged together with a code change, When a commit runs, Then the hook refuses with EVIDENCE_STAGED before any model', async () => {
  const fx = await hookRepo({ OMP_REVIEW_KIT_BUN: path.join(tmpdir(), 'omp-e2e-no-such-bun', 'bun') });
  try {
    const head = git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim();
    await writeFile(path.join(fx.repo, 'feature.mjs'), 'export const value = 1;\n');
    const manifestPath = path.join(fx.repo, 'evidence', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.waiver.reason = 'updated waiver';
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    assert.equal(git(fx.repo, ['add', 'feature.mjs', 'evidence/manifest.json']).status, 0);
    const commit = git(fx.repo, ['commit', '-q', '-m', 'feature with staged evidence'], fx.envWith);
    assert.notEqual(commit.status, 0);
    const output = `${commit.stdout}${commit.stderr}`;
    assert.match(output, /^review: EVIDENCE_STAGED \(evidence\/manifest\.json\); review has not started$/m);
    assert.match(output, /Commit ONLY evidence\/manifest\.json and its records file/);
    assert.match(output, /BEFORE the merge commit/);
    assert.doesNotMatch(output, /bun is required|CONTEXT_REQUIRED/);
    assert.equal(git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim(), head, 'a refused gate never creates a commit');
  } finally {
    await fx.cleanup();
  }
});

test('Given no evidence, When the caller runs evidence init and commits only the evidence, Then the bootstrap commit and the original commit pass the evidence gate', async () => {
  const fx = await hookRepo({ OMP_REVIEW_KIT_BUN: path.join(tmpdir(), 'omp-e2e-no-such-bun', 'bun') }, { evidence: false });
  try {
    await writeFile(path.join(fx.repo, 'feature.mjs'), 'export const value = 1;\n');
    assert.equal(git(fx.repo, ['add', 'feature.mjs']).status, 0);
    const init = spawnSync(process.execPath, [path.join(kitRoot, 'scripts', 'run-review.mjs'), 'evidence', 'init'], {
      cwd: fx.repo, encoding: 'utf8', env: fx.envWith, windowsHide: true,
    });
    assert.equal(init.status, 0, init.stderr);
    const manifestPath = path.join(fx.repo, 'evidence', 'manifest.json');
    const recordsPath = path.join(fx.repo, 'evidence', 'records.md');
    const records = '# records\nrow 1: observed 0\n';
    await writeFile(recordsPath, records);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.provider = 'probe';
    manifest.sha256 = sha256(records);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    assert.deepEqual(manifest.scope, ['feature.mjs'], 'init scopes the template to the staged change');

    assert.equal(git(fx.repo, ['add', 'evidence/manifest.json', 'evidence/records.md']).status, 0);
    const evidenceCommit = git(fx.repo, ['commit', '-q', '-m', 'evidence', '--', 'evidence/manifest.json', 'evidence/records.md'], fx.envWith);
    assert.notEqual(evidenceCommit.status, 0);
    assert.match(evidenceCommit.stderr, /^review: CONTEXT_REQUIRED /m);
    assert.doesNotMatch(evidenceCommit.stderr, /EVIDENCE_REQUIRED/);

    const landed = git(fx.repo, ['commit', '-q', '--no-verify', '-m', 'evidence', '--', 'evidence/manifest.json', 'evidence/records.md'], fx.envWith);
    assert.equal(landed.status, 0, landed.stderr);
    const original = git(fx.repo, ['commit', '-q', '-m', 'add feature', '--', 'feature.mjs'], fx.envWith);
    assert.notEqual(original.status, 0);
    assert.match(original.stderr, /^review: CONTEXT_REQUIRED /m);
    assert.doesNotMatch(original.stderr, /EVIDENCE_REQUIRED/);
  } finally {
    await fx.cleanup();
  }
});

for (const flow of ['proactive', 'requested']) test(`Given a live OMP review and ${flow} context, real Git creates the commit`, { skip: isLive ? false : 'requires OMP_REVIEW_KIT_LIVE_E2E=1' }, async () => {
  const fx = await hookRepo();
  try {
    const headBefore = git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim();
    await writeFile(path.join(fx.repo, 'greeting.mjs'), "export function greet(name) {\n  return `hello, ${name}`;\n}\n");
    assert.equal(git(fx.repo, ['add', 'greeting.mjs']).status, 0);
    const args = ['commit', '-q', '-m', 'add greeting'];
    let id;
    if (flow === 'requested') {
      const first = git(fx.repo, args, fx.envWith);
      assert.notEqual(first.status, 0);
      id = first.stderr.match(/^review: CONTEXT_REQUIRED ([0-9a-f]{64})/m)?.[1];
      assert.ok(id, first.stderr);
      assert.equal(git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
    }
    attachContext(fx.repo, fx.envWith, {
      id,
      context: {
        delivery: 'complete',
        intent: { status: 'known', checks: [
          { kind: 'requirement', text: 'greet places the provided name after hello', source: 'Live hook acceptance scenario' },
        ] },
      },
    });
    const commit = git(fx.repo, args, fx.envWith);
    assert.equal(commit.status, 0, `${commit.stdout}${commit.stderr}`);
    assert.match(`${commit.stdout}${commit.stderr}`, /^review: PASS$/m);
    assert.notEqual(git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, 'a PASS review lets the commit through');

    const reportDir = path.join(fx.reports, (await readdir(fx.reports))[0]);
    const [report] = (await readdir(reportDir)).filter((name) => name.endsWith('.md'));
    assert.ok(report, 'the review saves its report');
    assert.match(await readFile(path.join(reportDir, report), 'utf8'), /^# reviewer-kit review: PASS$/m);
  } finally {
    await fx.cleanup();
  }
});
