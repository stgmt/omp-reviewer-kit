import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_COMMIT_CONTEXT_BYTES,
  readPreparedCommitContext,
  requestCommitContext,
  sameCommitContextScope,
  showCommitContexts,
  submitCommitContext,
} from '../src/application/commit-context.mjs';

const oid = char => char.repeat(40);
const context = {
  delivery: 'complete',
  intent: { status: 'known', checks: [{ kind: 'requirement', text: 'Keep existing routes.', source: 'Task brief' }] },
  focus: [{ path: 'src/route.mjs', scenario: 'Request matches multiple routes.' }],
};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-kit-commit-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'worktree');
  const otherRepo = path.join(root, 'other-worktree');
  await Promise.all([mkdir(repo), mkdir(otherRepo)]);
  return {
    repo,
    otherRepo,
    env: { OMP_REVIEW_KIT_CONTEXT_DIR: path.join(root, 'external-state') },
    scope: { repo, headOid: oid('a'), baseTreeOid: oid('b'), treeOid: oid('c'), paths: ['src/route.mjs'], excludedPaths: [] },
  };
}

async function storedFile(env, id, name) {
  const root = env.OMP_REVIEW_KIT_CONTEXT_DIR;
  const [worktree] = await readdir(root);
  return path.join(root, worktree, id, name);
}

test('an empty review scope neither creates nor consults the context state', async t => {
  const { scope, repo, env } = await fixture(t);
  const empty = { ...scope, paths: [], excludedPaths: ['vendored-runner.mjs'] };
  assert.deepEqual(await requestCommitContext({ scope: empty, env }), { state: 'skipped' });
  await assert.rejects(stat(env.OMP_REVIEW_KIT_CONTEXT_DIR), { code: 'ENOENT' });
  assert.deepEqual(await showCommitContexts({ repo, env }), []);
  await assert.rejects(stat(env.OMP_REVIEW_KIT_CONTEXT_DIR), { code: 'ENOENT' });
  await assert.rejects(requestCommitContext({ scope, env: { OMP_REVIEW_KIT_CONTEXT_DIR: path.join(repo, 'state') } }));
});

test('a context directory inside a differently spelled repository alias is refused', async t => {
  const { scope, repo } = await fixture(t);
  const alias = path.join(path.dirname(repo), 'worktree-alias');
  await symlink(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    requestCommitContext({ scope, env: { OMP_REVIEW_KIT_CONTEXT_DIR: path.join(alias, 'state') } }),
    /must be stored outside the repository/,
  );
});

test('attaches by request ID and independently rechecks both digests before reuse', async t => {
  const { scope, repo, env } = await fixture(t);
  const request = await requestCommitContext({ scope, env });
  assert.equal(request.state, 'required');
  assert.equal(request.reason, 'missing');
  assert.deepEqual(await showCommitContexts({ repo, id: request.id, env }), [request]);

  const ready = await submitCommitContext({ repo, id: request.id, context, env });
  assert.equal(ready.state, 'ready');
  assert.deepEqual(ready.context, context);
  const prepared = { repo, id: ready.id, requestDigest: ready.requestDigest, contextDigest: ready.contextDigest, env };
  assert.deepEqual(readPreparedCommitContext(prepared), ready);
  assert.throws(() => readPreparedCommitContext({ ...prepared, requestDigest: '0'.repeat(64) }));
  assert.deepEqual(await showCommitContexts({ repo, env }), [ready]);

  const reordered = { focus: context.focus, intent: context.intent, delivery: context.delivery };
  assert.deepEqual(await submitCommitContext({ repo, id: request.id, context: reordered, env }), ready);
  const replacement = { delivery: 'partial', intent: { status: 'unknown', reason: 'Issue had no reproduction.' } };
  const updated = await submitCommitContext({ repo, id: request.id, context: replacement, env });
  assert.equal(updated.requestDigest, ready.requestDigest);
  assert.notEqual(updated.contextDigest, ready.contextDigest);
  assert.throws(() => readPreparedCommitContext(prepared));
  assert.deepEqual(await requestCommitContext({ scope, env }), updated);
});

test('never reuses context from another worktree, staged tree, or HEAD', async t => {
  const { scope, repo, otherRepo, env } = await fixture(t);
  const initial = await requestCommitContext({ scope, env });
  const ready = await submitCommitContext({ repo, id: initial.id, context, env });
  await assert.rejects(submitCommitContext({ repo: otherRepo, id: initial.id, context, env }));
  await assert.rejects(showCommitContexts({ repo: otherRepo, id: initial.id, env }));
  assert.throws(() => readPreparedCommitContext({ ...ready, repo: otherRepo, env }));
  assert.ok(sameCommitContextScope(scope, { repo: path.join(repo, '.'), headOid: scope.headOid, treeOid: scope.treeOid }));
  for (const changed of [{ repo: otherRepo }, { treeOid: oid('d') }, { headOid: null }]) {
    const next = { ...scope, ...changed };
    assert.equal(sameCommitContextScope(scope, next), false);
    const request = await requestCommitContext({ scope: next, env });
    assert.equal(request.reason, 'missing');
    assert.notEqual(request.id, initial.id);
  }
  await assert.rejects(showCommitContexts({ repo, id: '../request', env }));
});

test('rejects invalid authored context without replacing the previous submission', async t => {
  const { scope, repo, env } = await fixture(t);
  const { id } = await requestCommitContext({ scope, env });
  const base = { repo, id, env };
  const ready = await submitCommitContext({ ...base, context });
  const invalid = [
    { ...context, verdict: 'PASS' },
    { ...context, delivery: 'verified' },
    { ...context, intent: { status: 'unknown', reason: ' ' } },
    { ...context, intent: { status: 'known', checks: [{ ...context.intent.checks[0], support: 'verified' }] } },
    { ...context, unknowns: [true] },
    { ...context, unknowns: ['я'.repeat(MAX_COMMIT_CONTEXT_BYTES / 2)] },
    ...['/etc/file', 'C:\\outside', 'C:outside', 'src/../file', 'src/./file', 'src\\file', 'src/file:stream', 'src//file'].map(
      path => ({ ...context, focus: [{ path, scenario: 'Check the route.' }] }),
    ),
  ];
  for (const candidate of invalid) {
    await assert.rejects(submitCommitContext({ ...base, context: candidate }), /invalid commit context/i);
  }
  assert.deepEqual(await requestCommitContext({ scope, env }), ready);
});

test('reconciles an internally valid request with the newly frozen review scope', async t => {
  const { scope, repo, env } = await fixture(t);
  const narrow = { ...scope, paths: ['src/other.mjs'], excludedPaths: ['src/route.mjs'] };
  const { id } = await requestCommitContext({ scope: narrow, env });
  const prior = await submitCommitContext({ repo, id, context, env });
  const required = await requestCommitContext({ scope, env });
  assert.equal(required.id, id);
  assert.equal(required.state, 'required');
  assert.equal(required.reason, 'invalid');
  assert.deepEqual(required.scope.paths, scope.paths);
  assert.deepEqual(required.scope.excludedPaths, scope.excludedPaths);
  assert.throws(() => readPreparedCommitContext({ ...prior, repo, env }));
  assert.equal((await requestCommitContext({ scope, env })).reason, 'invalid');
  assert.equal((await submitCommitContext({ repo, id, context, env })).state, 'ready');
});

test('treats malformed persisted JSON as invalid but propagates a filesystem failure', async t => {
  const { scope, repo, env } = await fixture(t);
  const { id } = await requestCommitContext({ scope, env });
  const ready = await submitCommitContext({ repo, id, context, env });
  const pack = await storedFile(env, id, 'context.json');
  await writeFile(pack, '{', 'utf8');
  assert.equal((await requestCommitContext({ scope, env })).reason, 'invalid');
  assert.throws(() => readPreparedCommitContext({ ...ready, repo, env }));

  const request = await storedFile(env, id, 'request.json');
  await writeFile(request, '{', 'utf8');
  await assert.rejects(submitCommitContext({ repo, id, context, env }));
  assert.equal((await requestCommitContext({ scope, env })).reason, 'invalid');
  assert.equal((await submitCommitContext({ repo, id, context, env })).state, 'ready');

  await rm(pack);
  await mkdir(pack);
  await assert.rejects(requestCommitContext({ scope, env }), error => Boolean(error.code && error.code !== 'ENOENT'));
});
