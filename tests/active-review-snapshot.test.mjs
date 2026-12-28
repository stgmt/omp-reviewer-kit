import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PluginInstallerService } from '../src/application/installer-service.mjs';
import initExtension from '../src/extension.mjs';
import { beginReviewSnapshot, isActiveReviewSnapshot } from '../src/infra/active-review-snapshot.mjs';
import { runHost } from '../src/infra/native-process.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';

const entry = 'OMP_REVIEW_KIT_NATIVE_ENTRY';
const remove = { recursive: true, force: true, maxRetries: 20, retryDelay: 250 };

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test('Given a native launch, only the child receives the host entry and its guard settings stay intact', () => {
  const env = Object.freeze({ OMP_REVIEW_KIT_AUTO_SYNC: '1', OMP_REVIEW_KIT_GUARD: '1' });
  const host = path.resolve('src/native/native-host.mjs');
  const proc = new EventEmitter();
  const child = runHost({
    bun: 'bun', host, repo: process.cwd(), env, proc,
    spawnImpl(_command, args, options) {
      assert.equal(args[0], host);
      assert.deepEqual(options.env, { ...env, [entry]: host });
      return new EventEmitter();
    },
  });
  child.emit('close', 0);
  assert.equal(env[entry], undefined);
});

test('Given overlapping snapshots, a second module sees only the live directories in this host', async t => {
  const other = await import('../src/infra/active-review-snapshot.mjs?extension');
  const a = path.resolve('a');
  const b = path.resolve('b');
  const releaseA = beginReviewSnapshot(a);
  const releaseB = beginReviewSnapshot(b);
  t.after(releaseA);
  t.after(releaseB);
  setEnv(t, entry, '');
  assert.equal(other.isActiveReviewSnapshot(a), false);
  process.env[entry] = path.resolve('some-other-host.mjs');
  assert.equal(other.isActiveReviewSnapshot(a), false);
  process.env[entry] = process.argv[1];
  assert.equal(other.isActiveReviewSnapshot(a), true);
  assert.equal(other.isActiveReviewSnapshot(path.join(a, 'nested')), false);
  releaseA();
  assert.equal(other.isActiveReviewSnapshot(a), false);
  assert.equal(other.isActiveReviewSnapshot(b), true);
  releaseB();
  assert.equal(other.isActiveReviewSnapshot(b), false);
});

test('Given a real staged review, only its live snapshot skips repairs, even when the review aborts', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'kit-snapshot-session-'));
  t.after(() => rm(base, remove));
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) setEnv(t, key, undefined);
  setEnv(t, 'GIT_CONFIG_NOSYSTEM', '1');
  setEnv(t, 'GIT_CONFIG_GLOBAL', path.join(base, 'empty.gitconfig'));
  const targets = path.join(base, 'targets.json');
  setEnv(t, 'OMP_REVIEW_KIT_TARGETS', targets);
  setEnv(t, 'OMP_REVIEW_KIT_AUTO_SYNC', '1');
  setEnv(t, 'OMP_REVIEW_KIT_GUARD', '1');
  setEnv(t, entry, process.argv[1]);
  const repo = path.join(base, 'repo');
  const target = path.join(base, 'other');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true });
  for (const dir of [repo, target]) {
    await mkdir(dir);
    git(dir, 'init', '-q');
  }
  await writeFile(path.join(repo, 'app.js'), 'export const x = 1;\n');
  git(repo, 'add', '--', 'app.js');
  const installer = new PluginInstallerService();
  assert.equal((await installer.setup(target)).success, true);
  await writeFile(targets, JSON.stringify([target]));
  const stale = () => git(target, 'config', '--local', 'core.hooksPath', path.join(target, '.git', 'hooks'));
  stale();
  const handlers = {};
  const warnings = [];
  initExtension({ on: (name, fn) => { handlers[name] = fn; }, registerCommand() {}, logger: { warn: m => warnings.push(m) } });
  const start = cwd => handlers.session_start({}, { cwd });
  const stop = new Error('test cancellation');
  let snapshot;
  await assert.rejects(runNativeReview({
    repo, parentDir: base, kitRoot: path.resolve(import.meta.dirname, '..'),
    async loadEvidence() {
      snapshot = path.join(base, (await readdir(base)).find(name => name.startsWith('staged-')));
      assert.equal(isActiveReviewSnapshot(snapshot), true);
      await start(snapshot);
      assert.equal((await installer.status(target)).state, 'stale');
      await start(base);
      assert.equal((await installer.status(target)).state, 'active');
      throw stop;
    },
  }), error => error === stop);
  assert.equal(isActiveReviewSnapshot(snapshot), false);
  await mkdir(snapshot);
  stale();
  await start(snapshot);
  assert.equal((await installer.status(target)).state, 'active');
  const release = beginReviewSnapshot(target);
  t.after(release);
  stale();
  await start(target);
  assert.equal((await installer.status(target)).state, 'active');
  await rm(path.join(target, '.git', 'hooks', 'pre-commit'), remove);
  stale();
  assert.equal((await installer.assessHook(target)).effective, false);
  const command = { toolName: 'bash', input: { command: 'git commit -m probe' } };
  assert.equal(await handlers.tool_call(command, { cwd: target }), undefined);
  assert.equal((await installer.assessHook(target)).effective, true);
  const foreign = path.join(base, 'outside-hooks');
  const hook = '#!/bin/sh\nexec true\n';
  await mkdir(foreign);
  await writeFile(path.join(foreign, 'pre-commit'), hook, { mode: 0o755 });
  git(target, 'config', '--local', 'core.hooksPath', foreign);
  assert.equal((await handlers.tool_call(command, { cwd: target })).block, true);
  assert.equal(await readFile(path.join(foreign, 'pre-commit'), 'utf8'), hook);
  assert.deepEqual(warnings, []);
});
