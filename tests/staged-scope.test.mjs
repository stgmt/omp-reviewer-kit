import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureStagedIdentity, resolveRepositoryRoot } from '../src/infra/git-index-identity.mjs';
import { captureStagedScope, materializeStagedSnapshot, readFrozenChange, readStagedChange } from '../src/native/snapshot.mjs';

const kitRoot = fileURLToPath(new URL('../', import.meta.url));
const vendoredHook = '.githooks/pre-commit';

async function fixture(t, { unborn = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'staged-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const parentDir = path.join(dir, 'snapshots');
  await mkdir(repo);
  await mkdir(parentDir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(dir, 'unused-gitconfig');
  env.OMP_REVIEW_KIT_PLUGIN_DIR = kitRoot;
  const git = (args, { gitEnv = env, input } = {}) => execFileSync('git', args, {
    cwd: repo, env: gitEnv, input, windowsHide: true,
  });
  const put = async (file, data) => {
    const absolute = path.join(repo, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, data);
  };
  git(['init', '-q', '--initial-branch=main']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'user.name', 'Frozen scope test']);
  git(['config', 'core.hooksPath', path.join(dir, 'no-hooks')]);
  git(['config', 'core.autocrlf', 'false']);
  if (!unborn) {
    await put('base.txt', 'base\n');
    git(['add', '--', 'base.txt']);
    git(['commit', '-qm', 'base']);
  }
  return { dir, repo, parentDir, env, git, put };
}

test('captured paths, patch and exported blobs survive changes to HEAD, the index and the working tree', async t => {
  const { repo, parentDir, env, git, put } = await fixture(t);
  const canonical = await readFile(path.join(kitRoot, 'templates/githooks/pre-commit'), 'utf8');
  await put(vendoredHook, canonical.replace(/\r?\n/g, '\r\n'));
  await put('payload.dat', 'frozen payload\n');
  git(['add', '--', vendoredHook, 'payload.dat']);
  git(['update-index', '--chmod=+x', 'payload.dat']);
  const expectedPatch = git(['diff', '--cached', '--binary', '--no-ext-diff', '--', 'payload.dat']);
  const scope = await captureStagedScope({ repo, env });
  assert.deepEqual(scope.paths, ['payload.dat']);
  assert.deepEqual(scope.excludedPaths, [vendoredHook]);

  await put(vendoredHook, 'locally modified hook\n');
  await put('payload.dat', 'different committed payload\n');
  await put('new-only.mjs', 'export const afterCapture = true;\n');
  git(['add', '--', vendoredHook, 'payload.dat', 'new-only.mjs']);
  git(['commit', '-qm', 'after capture']);
  await put('payload.dat', 'different staged payload\n');
  git(['add', '--', 'payload.dat']);
  await put('payload.dat', 'different unstaged payload\n');

  assert.notEqual(git(['rev-parse', 'HEAD']).toString().trim(), scope.headOid);
  assert.deepEqual(await readFrozenChange(scope, env), { diff: expectedPatch, paths: ['payload.dat'] });
  const indexBefore = await readFile(path.join(repo, '.git', 'index'));
  const snapshot = await materializeStagedSnapshot({ repo, parentDir, env, scope });
  assert.equal(snapshot.treeOid, scope.treeOid);
  assert.deepEqual(snapshot.changedPaths, ['payload.dat']);
  assert.deepEqual(snapshot.fileClasses, [{ path: 'payload.dat', fileClass: 'executable' }]);
  assert.equal(await readFile(path.join(snapshot.dir, 'payload.dat'), 'utf8'), 'frozen payload\n');
  assert.deepEqual(await readFile(path.join(snapshot.dir, '.review', 'diff.patch')), expectedPatch);
  await assert.rejects(readFile(path.join(snapshot.dir, 'new-only.mjs')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path.join(repo, '.git', 'index')), indexBefore);
  assert.deepEqual(await readdir(parentDir), [path.basename(snapshot.dir)]);
});

test('a scope captured with no staged changes stays empty after a later add', async t => {
  const { repo, parentDir, env, git, put } = await fixture(t);
  const scope = await captureStagedScope({ repo, env });
  assert.equal(scope.baseTreeOid, scope.treeOid);
  await put('later.mjs', 'export const later = true;\n');
  git(['add', '--', 'later.mjs']);
  assert.deepEqual(await readFrozenChange(scope, env), { diff: Buffer.alloc(0), paths: [] });
  assert.equal(await materializeStagedSnapshot({ repo, parentDir, env, scope }), null);
  assert.deepEqual(await readdir(parentDir), []);
});

test('the first commit has a null HEAD and its patch is against the empty Git tree', async t => {
  const { repo, parentDir, env, git, put } = await fixture(t, { unborn: true });
  await put('first.mjs', 'export const first = true;\n');
  git(['add', '--', 'first.mjs']);
  const scope = await captureStagedScope({ repo, env });
  assert.equal(scope.headOid, null);
  assert.equal(scope.baseTreeOid, git(['hash-object', '-t', 'tree', '--stdin'], { input: '' }).toString().trim());
  assert.deepEqual(scope.paths, ['first.mjs']);
  assert.match((await readFrozenChange(scope, env)).diff.toString(), /new file mode 100644[\s\S]*\+export const first = true;/);
  const snapshot = await materializeStagedSnapshot({ repo, parentDir, env, scope });
  assert.equal(await readFile(path.join(snapshot.dir, 'first.mjs'), 'utf8'), 'export const first = true;\n');
});

test('an alternate hook index is honored when capture starts from a subdirectory', async t => {
  const { dir, repo, parentDir, env, git, put } = await fixture(t);
  await put('normal.mjs', 'export const normal = true;\n');
  git(['add', '--', 'normal.mjs']);
  const index = path.join(dir, 'alternate index');
  const hookEnv = { ...env, GIT_INDEX_FILE: index };
  git(['read-tree', 'HEAD'], { gitEnv: hookEnv });
  await put('subdir/alternate.mjs', 'export const alternate = true;\n');
  git(['add', '--', 'subdir/alternate.mjs'], { gitEnv: hookEnv });
  const subdir = path.join(repo, 'subdir');
  const root = path.normalize(git(['rev-parse', '--show-toplevel']).toString().trim());
  assert.equal(await resolveRepositoryRoot({ repo: subdir, env: hookEnv }), root);
  const scope = await captureStagedScope({ repo: subdir, env: hookEnv });
  assert.equal(scope.repo, root);
  assert.deepEqual(scope.paths, ['subdir/alternate.mjs']);
  const expectedPatch = git(['diff', '--cached', '--binary', '--no-ext-diff'], { gitEnv: hookEnv });
  assert.deepEqual(await readStagedChange(subdir, hookEnv), { diff: expectedPatch, paths: ['subdir/alternate.mjs'] });
  const indexBefore = await readFile(index);
  const snapshot = await materializeStagedSnapshot({ repo: subdir, parentDir, env: hookEnv, scope });
  assert.equal(await readFile(path.join(snapshot.dir, 'subdir/alternate.mjs'), 'utf8'), 'export const alternate = true;\n');
  await assert.rejects(readFile(path.join(snapshot.dir, 'normal.mjs')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(index), indexBefore);
});

test('a broken branch ref is not treated as an unborn branch', async t => {
  const { repo, env } = await fixture(t);
  await writeFile(path.join(repo, '.git', 'refs', 'heads', 'main'), 'not an object id\n');
  await assert.rejects(captureStagedIdentity({ repo, env }));
});

test('a dangling symbolic branch is not treated as an unborn branch', async t => {
  const { repo, env, git } = await fixture(t, { unborn: true });
  git(['symbolic-ref', 'refs/heads/main', 'refs/heads/missing']);
  await assert.rejects(captureStagedIdentity({ repo, env }));
});

test('a previously committed .review directory cannot collide with the generated review inputs', async t => {
  const { repo, parentDir, env, git, put } = await fixture(t);
  await put('.review/diff.patch', 'committed reserved path\n');
  git(['add', '--', '.review']);
  git(['commit', '-qm', 'reserved path already committed']);
  await put('next.mjs', 'export const next = true;\n');
  git(['add', '--', 'next.mjs']);
  await assert.rejects(materializeStagedSnapshot({ repo, parentDir, env }), /collides with the reserved \.review\//);
  assert.deepEqual(await readdir(parentDir), []);
});
