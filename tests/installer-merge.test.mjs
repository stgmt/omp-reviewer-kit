import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { workspace } from './target-workspace.mjs';
import { isGitCommitCommand } from '../src/domain/git-commit-command.mjs';
import { syncTarget } from '../scripts/sync-targets.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';

test('Only the exact installed pre-merge gate is exempt from the staged review', async t => {
  const { repo, git, installer } = await fixture(t);
  assert.equal((await installer.setup(repo)).success, true);
  const file = '.githooks/pre-merge-commit';
  const scope = () => captureStagedScope({ repo, env: { ...process.env, OMP_REVIEW_KIT_PLUGIN_DIR: process.cwd() } });
  git('add', '-f', file);
  assert.deepEqual((await scope()).excludedPaths, [file]);
  await writeFile(path.join(repo, file), '#!/bin/sh\nexit 0\n');
  git('add', '-f', file);
  assert.deepEqual((await scope()).paths, [file]);
});

test('Host guards check merge-producing commands, not aborts or unrelated Git subcommands', () => {
  for (const command of ['git merge topic', 'git merge --continue', 'git pull --no-rebase', 'git -C repo merge -n topic']) {
    assert.equal(isGitCommitCommand(command), true, command);
  }
  for (const command of ['git merge --abort', 'git merge --quit', 'git merge-base main topic', 'git pull --ff-only', 'git merge --no-commit topic']) {
    assert.equal(isGitCommitCommand(command), false, command);
  }
});

test('Sync detects and repairs a missing automatic merge gate even with the ordinary hook intact', async t => {
  const { repo, installer } = await fixture(t);
  assert.equal((await installer.setup(repo)).success, true);
  await unlink(path.join(repo, '.githooks', 'pre-merge-commit'));
  assert.equal((await syncTarget(repo)).status, 'drift');
  assert.equal((await syncTarget(repo, { apply: true })).status, 'synced');
  assert.equal((await installer.assessHook(repo)).mergeHook.effective, true);
});

async function fixture(t) {
  const ws = await workspace();
  t.after(ws.cleanup);
  const repo = await ws.makeRepo('merge', { hook: false });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  return { repo, git, installer: ws.installer };
}

test('Given diverging branches, when Git merges automatically, then setup stops the commit and leaves a reviewable merge', async t => {
  const { repo, git, installer } = await fixture(t);
  git('commit', '--allow-empty', '-qm', 'base');
  const branch = git('branch', '--show-current');
  git('checkout', '-qb', 'incoming');
  await writeFile(path.join(repo, 'feature.txt'), 'incoming\n');
  git('add', 'feature.txt');
  git('commit', '-qm', 'incoming');
  const incoming = git('rev-parse', 'HEAD');
  git('checkout', '-q', branch);
  git('commit', '--allow-empty', '-qm', 'local');
  const before = git('rev-parse', 'HEAD');
  assert.equal((await installer.setup(repo)).success, true);
  const merge = spawnSync('git', ['merge', '--no-edit', 'incoming'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(merge.status, 1, merge.stderr);
  assert.match(merge.stderr, /^Next: node \.omp\/review-kit\/run-review\.mjs commit --context <file-or->$/m);
  assert.equal(git('rev-parse', 'HEAD'), before);
  assert.equal(git('rev-parse', '--verify', 'MERGE_HEAD'), incoming);
  assert.equal(git('diff', '--cached', '--name-only'), 'feature.txt');
  assert.equal(git('ls-files', '-u'), '');
});

test('Concurrent sessions upgrading an existing checkout report one merge gate installation and leave the index alone', async t => {
  const { repo, git, installer } = await fixture(t);
  await installer.setup(repo);
  const gate = path.join(repo, '.githooks', 'pre-merge-commit');
  const expected = await readFile(gate, 'utf8');
  await unlink(gate);
  const tree = git('write-tree');
  const sessions = await Promise.all(Array.from({ length: 4 }, () => installer.refreshAtSessionStart(repo)));
  assert.equal(sessions.filter(s => s.current?.state === 'updated').length, 1);
  assert.ok(sessions.every(s => !s.current || s.current.success));
  assert.equal(await readFile(gate, 'utf8'), expected);
  assert.equal(git('write-tree'), tree);
});

test('Given a missing merge gate, status detects the gap and guard repairs it without rewriting a healthy hook', async t => {
  const { repo, installer } = await fixture(t);
  const hook = path.join(repo, '.githooks', 'pre-merge-commit');
  assert.equal((await installer.setup(repo)).success, true);
  const original = await readFile(hook, 'utf8');
  const mtime = (await stat(hook)).mtimeMs;
  assert.equal((await installer.setup(repo)).state, 'active');
  assert.equal((await stat(hook)).mtimeMs, mtime);
  await unlink(hook);
  assert.equal((await installer.status(repo)).state, 'stale');
  assert.equal((await installer.assessHook(repo)).mergeHook.kind, 'missing');
  assert.equal((await installer.guardCommit(repo)).repaired, true);
  assert.equal(await readFile(hook, 'utf8'), original);
  assert.equal((await installer.assessHook(repo)).mergeHook.effective, true);
  assert.equal((await installer.status(repo)).state, 'active');
});

test('Doctor distinguishes a missing merge gate from a stale runner and flags registered targets despite a healthy primary hook', async t => {
  const { repo, installer } = await fixture(t);
  await installer.setup(repo);
  await installer.registerTarget(repo);
  const gate = path.join(repo, '.githooks/pre-merge-commit');
  await unlink(gate);
  const report = await installer.doctor(repo);
  const check = name => report.checks.find(item => item.name === name);
  assert.equal(check('Effective pre-commit hook').status, 'OK');
  assert.equal(check('Pre-commit hook').status, 'WARN');
  assert.match(check('Pre-commit hook').message, /pre-merge-commit hook is missing; automatic repair/u);
  assert.equal(check('Effective pre-merge-commit hook').status, 'FAIL');
    assert.equal(check('Effective pre-merge-commit hook').message,
      `${path.join(realpathSync.native(repo), '.githooks/pre-merge-commit')} is missing; run /reviewer-kit:setup`);
  assert.equal(check('Registered repositories').status, 'WARN');
  assert.ok(check('Registered repositories').message.includes(repo));
  assert.equal(report.ok, false);
});

test('Given Git selects the default shim directory, merging stays guarded and restoring .githooks sees no foreign hook', async t => {
  const { repo, git, installer } = await fixture(t);
  assert.equal((await installer.setup(repo)).success, true);
  git('config', 'core.hooksPath', '.git/hooks');
  const hook = await installer.assessHook(repo);
  assert.equal(hook.kind, 'shim');
  assert.equal(hook.mergeHook.effective, true);
  const gate = spawnSync('git', ['hook', 'run', 'pre-merge-commit'], { cwd: repo, encoding: 'utf8' });
  assert.equal(gate.status, 1);
  assert.match(gate.stderr, /MERGE_PENDING/);
  assert.equal((await installer.setup(repo)).state, 'updated');
  assert.equal(git('config', '--get', 'core.hooksPath'), '.githooks');
  await unlink(hook.mergeHook.hookPath);
  assert.equal((await installer.setup(repo)).state, 'active');
  assert.match(await readFile(hook.mergeHook.hookPath, 'utf8'), /MERGE_PENDING/);
});

test('A common merge shim lets an unconfigured linked worktree merge but still stops the adopted checkout', async t => {
  const { repo, git, installer } = await fixture(t);
  git('commit', '--allow-empty', '-qm', 'base');
  const sibling = path.join(path.dirname(repo), 'unconfigured');
  git('worktree', 'add', '-q', '--detach', sibling);
  git('commit', '--allow-empty', '-qm', 'incoming');
  const incoming = git('rev-parse', 'HEAD');
  git('-C', sibling, 'commit', '--allow-empty', '-qm', 'local');
  const local = git('-C', sibling, 'rev-parse', 'HEAD');
  assert.equal((await installer.setup(repo)).success, true);
  git('config', '--unset', 'core.hooksPath');
  const merge = spawnSync('git', ['merge', '--no-edit', incoming], { cwd: sibling, encoding: 'utf8' });
  assert.equal(merge.status, 0, merge.stderr);
  assert.doesNotMatch(merge.stderr, /MERGE_PENDING|run-review\.mjs/u);
  assert.equal(git('-C', sibling, 'show', '-s', '--format=%P'), `${local} ${incoming}`);
  assert.equal((await installer.assessHook(sibling)).mergeHook.effective, false);
  const gate = () => spawnSync('git', ['hook', 'run', 'pre-merge-commit'], { cwd: repo, encoding: 'utf8' });
  assert.equal(gate().status, 1);
  await unlink(path.join(repo, '.githooks/pre-commit'));
  await unlink(path.join(repo, '.githooks/pre-merge-commit'));
  assert.match(gate().stderr, /MERGE_PENDING/u, 'the runner alone is still evidence of adoption');
});

test('Setup replaces the exact old shared merge gate once and leaves local and edited gates untouched', async t => {
  const { repo, installer } = await fixture(t);
  await installer.setup(repo);
  const shared = path.join(repo, '.git/hooks/pre-merge-commit');
  const local = path.join(repo, '.githooks/pre-merge-commit');
  const legacy = await readFile(local, 'utf8');
  await writeFile(shared, legacy);
  await installer.refreshAtSessionStart(repo);
  assert.notEqual(await readFile(shared, 'utf8'), legacy);
  assert.equal(await readFile(local, 'utf8'), legacy);
  const time = (await stat(shared)).mtimeMs;
  await installer.setup(repo);
  assert.equal((await stat(shared)).mtimeMs, time);
  const edited = legacy + '# local edit\n';
  await writeFile(shared, edited);
  await installer.setup(repo);
  assert.equal(await readFile(shared, 'utf8'), edited);
});

test('Given a source checkout, the pending merge hint names its canonical launcher and preserves the Git message', async t => {
  const { repo, installer } = await fixture(t);
  await mkdir(path.join(repo, 'scripts'));
  await writeFile(path.join(repo, 'scripts/run-review.mjs'), 'throw Error("must not run");');
  await writeFile(path.join(repo, 'package.json'), '{"name":"omp-reviewer-kit"}');
  assert.equal((await installer.setup(repo)).success, true);
  const gate = spawnSync('git', ['hook', 'run', 'pre-merge-commit'], { cwd: repo, encoding: 'utf8' });
  assert.equal(gate.status, 1);
  assert.match(gate.stderr, /^Next: node scripts\/run-review\.mjs commit --context <file-or->$/m);
});

test('Given generated Husky hooks, setup preserves the host and restores its merge gate after regeneration', async t => {
  const { repo, git, installer } = await fixture(t);
  const dir = path.join(repo, '.husky/_');
  await mkdir(dir, { recursive: true });
  git('config', 'core.hooksPath', '.husky/_');
  const host = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n';
  const merge = path.join(dir, 'pre-merge-commit');
  await writeFile(path.join(dir, 'pre-commit'), host, { mode: 0o755 });
  await writeFile(merge, host, { mode: 0o755 });
  await writeFile(path.join(dir, 'h'), 'echo host-ran >&2\nexit 0\n');
  const result = await installer.setup(repo);
  assert.equal(result.success, true, result.message);
  const merged = await readFile(merge, 'utf8');
  assert.ok(merged.endsWith(host.split('\n').slice(1).join('\n')));
  assert.equal((await installer.setup(repo)).state, 'active');
  assert.equal(await readFile(merge, 'utf8'), merged);
  const run = () => spawnSync('git', ['hook', 'run', 'pre-merge-commit'], { cwd: repo, encoding: 'utf8' });
  const gate = run();
  assert.equal(gate.status, 1);
  assert.match(gate.stderr, /host-ran\s+review: MERGE_PENDING/);
  await writeFile(merge, host);
  assert.equal((await installer.status(repo)).state, 'stale');
  assert.equal((await installer.guardCommit(repo)).repaired, true);
  assert.equal(await readFile(merge, 'utf8'), merged);
  await writeFile(path.join(dir, 'h'), 'echo host-declined >&2\nexit 7\n');
  const rejected = run();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /host-declined/);
  assert.doesNotMatch(rejected.stderr, /MERGE_PENDING/);
  const misplaced = await readFile(path.join(dir, 'pre-commit'), 'utf8');
  await writeFile(merge, misplaced);
  assert.equal((await installer.assessHook(repo)).mergeHook.effective, false);
  assert.equal((await installer.setup(repo)).state, 'conflict');
  assert.equal(await readFile(merge, 'utf8'), misplaced);
});

test('Given a foreign standalone pre-merge-commit, neither setup nor the guard overwrites or activates it', async t => {
  const { repo, installer } = await fixture(t);
  assert.equal((await installer.setup(repo)).success, true);
  const hook = path.join(repo, '.githooks', 'pre-merge-commit');
  const foreign = '#!/bin/sh\necho custom\n';
  await writeFile(hook, foreign);
  assert.equal((await installer.setup(repo)).state, 'conflict');
  const guard = await installer.guardCommit(repo);
  assert.equal(guard.action, 'block');
  assert.match(guard.message, /pre-merge-commit/);
  assert.equal(await readFile(hook, 'utf8'), foreign);
});

test('Given tracked or unsafe merge hooks, setup refuses before changing either host', async t => {
  const { repo, git, installer } = await fixture(t);
  const dir = path.join(repo, '.husky/_');
  await mkdir(dir, { recursive: true });
  git('config', 'core.hooksPath', '.husky/_');
  const primary = path.join(dir, 'pre-commit');
  const merge = path.join(dir, 'pre-merge-commit');
  const host = '#!/bin/sh\nexit 0\n';
  await writeFile(primary, host, { mode: 0o755 });
  const unsafe = '#!/bin/sh\nexec true\n';
  await writeFile(merge, unsafe, { mode: 0o755 });
  assert.equal((await installer.setup(repo)).state, 'conflict');
  assert.equal(await readFile(merge, 'utf8'), unsafe);
  await writeFile(merge, host);
  git('add', '-f', '--', '.husky/_/pre-merge-commit');
  assert.equal((await installer.setup(repo)).state, 'conflict');
  assert.equal(await readFile(merge, 'utf8'), host);
  assert.equal(await readFile(primary, 'utf8'), host);
});

test('Given an owned POSIX merge gate with lost execute bits, setup restores execution without replacing the body', { skip: process.platform === 'win32' }, async t => {
  const { repo, installer } = await fixture(t);
  assert.equal((await installer.setup(repo)).success, true);
  const file = path.join(repo, '.githooks', 'pre-merge-commit');
  const body = await readFile(file);
  await chmod(file, 0o644);
  assert.equal((await installer.assessHook(repo)).mergeHook.kind, 'not-executable');
  assert.equal((await installer.setup(repo)).success, true);
  assert.equal((await stat(file)).mode & 0o111, 0o111);
  assert.deepEqual(await readFile(file), body);
  assert.equal((await installer.assessHook(repo)).mergeHook.effective, true);
  const run = spawnSync(file, [], { cwd: repo, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /MERGE_PENDING/);
});

test('Given an inactive foreign merge hook on POSIX, setup never makes it executable', { skip: process.platform === 'win32' }, async t => {
  const { repo, installer } = await fixture(t);
  const dir = path.join(repo, '.git/hooks');
  const merge = path.join(dir, 'pre-merge-commit');
  const host = '#!/bin/sh\nexit 0\n';
  await writeFile(path.join(dir, 'pre-commit'), host, { mode: 0o755 });
  await writeFile(merge, host, { mode: 0o644 });
  const result = await installer.setup(repo);
  assert.equal(result.state, 'conflict');
  assert.match(result.message, /not executable/);
  assert.equal((await stat(merge)).mode & 0o111, 0);
  assert.equal(await readFile(merge, 'utf8'), host);
});
