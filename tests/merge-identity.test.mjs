import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CommitSnapshot } from '../src/domain/commit-snapshot.mjs';
import { requestCommitContext, sameCommitContextScope } from '../src/application/commit-context.mjs';
import { claimSnapshot, previousResponse, prepareResponse } from '../src/infra/review-session.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { completed } from './support/stage-fixtures.mjs';
import { attachContext } from './support/launcher-context-fixture.mjs';

test('Given a linked worktree merging an annotated tag, aborting with identical index bytes cannot reuse merge intent', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'kit-merge-identity-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const env = { ...process.env, OMP_REVIEW_KIT_CONTEXT_DIR: path.join(root, 'contexts') };
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, env, encoding: 'utf8', windowsHide: true }).trim();
  git(root, 'init', '-q', repo);
  git(repo, 'commit', '--allow-empty', '-qm', 'base');
  git(repo, 'worktree', 'add', '-qb', 'pending', linked);
  await writeFile(path.join(repo, 'change.txt'), 'incoming\n');
  git(repo, 'add', 'change.txt');
  git(repo, 'commit', '-qm', 'incoming');
  git(repo, 'tag', '-a', 'topic', '-m', 'annotated');
  git(linked, 'merge', '--no-ff', '--no-commit', 'topic');
  const capture = () => captureStagedScope({ repo: linked, env });
  const merge = await capture();
  assert.equal(merge.mergeHead, git(repo, 'rev-parse', 'HEAD'));
  assert.notEqual(merge.mergeHead, git(repo, 'rev-parse', 'topic'));
  assert.equal((await captureStagedScope({ repo, env })).mergeHead, undefined);
  const id = attachContext(linked, env);
  assert.equal((await requestCommitContext({ scope: merge, env })).state, 'ready');
  const unprepared = await runNativeReview({ repo: linked, kitRoot: path.resolve(import.meta.dirname, '..'), parentDir: root,
    env: { ...env, OMP_REVIEW_KIT_JOURNAL: 'off' }, stageRunner: { async run(agent, name) {
      if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: '## Review\n\nREVIEW_RESULT=PASS' }] } } };
      if (name === 'ContextScout') return { evidence: completed(agent, { test_harness: 'present', changed_paths: ['change.txt'], relevant_consumers: [] }) };
      if (name.startsWith('RiskHunter')) return { evidence: completed(agent, { lane: 'correctness', candidates: [], coverage_gaps: [] }) };
      if (name === 'FindingVerifier') return { evidence: completed(agent, { confirmed_findings: [], confirmed_coverage_gaps: [], decisions: [] }) };
      return { evidence: completed(agent, {}) };
    } } });
  assert.equal(unprepared.response.mergeHead, merge.mergeHead, 'an unprepared merge review binds both parents');
  // Refresh Git's stat cache for the new entry before aborting the merge.
  git(linked, 'update-index', '--refresh');
  git(linked, 'merge', '--abort');
  git(linked, 'restore', '--source=topic', '--staged', '--worktree', 'change.txt');
  const ordinary = await capture();
  assert.equal(ordinary.mergeHead, undefined);
  assert.equal(ordinary.headOid, merge.headOid);
  assert.equal(ordinary.treeOid, merge.treeOid);
  assert.equal(sameCommitContextScope(merge, ordinary), false);
  const next = await requestCommitContext({ scope: ordinary, env });
  assert.notEqual(next.id, id);
  assert.equal(next.state, 'required');
});

test('Given stored responses straddling a merge, when the parents differ then previousResponse refuses the other operation', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'kit-merge-previous-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(root, 'repo');
  const env = { ...process.env, OMP_REVIEW_KIT_RUNS_DIR: path.join(root, 'runs') };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd: repo, env, encoding: 'utf8', windowsHide: true }).trim();
  execFileSync('git', ['init', '-q', repo], { cwd: root, env, encoding: 'utf8', windowsHide: true });
  git('commit', '--allow-empty', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  const mergeHead = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const store = async (runId, extra) => {
    const response = { taskId: 'billing', verdict: 'BLOCK', blockers: [], unresolved: [], ...extra };
    (await prepareResponse({ repo, env, runId, response, reportPath: null })).publish();
  };
  await store('merge-run', { mergeHead });
  await store('ordinary-run', {});
  const linked = context => previousResponse({ scope: context.scope, env, context: context.payload });
  assert.equal((await linked({ scope: { repo, mergeHead }, payload: { task_id: 'billing', previous_run_id: 'merge-run' } })).runId, 'merge-run');
  await assert.rejects(linked({ scope: { repo, mergeHead: other }, payload: { task_id: 'billing', previous_run_id: 'merge-run' } }), /MERGE_CHANGED/u);
  await assert.rejects(linked({ scope: { repo }, payload: { task_id: 'billing', previous_run_id: 'merge-run' } }), /MERGE_CHANGED/u);
  await assert.rejects(linked({ scope: { repo, mergeHead }, payload: { task_id: 'billing', previous_run_id: 'ordinary-run' } }), /MERGE_CHANGED/u);
  assert.equal((await linked({ scope: { repo }, payload: { task_id: 'billing', previous_run_id: 'ordinary-run' } })).runId, 'ordinary-run');
  const snapshot = new CommitSnapshot({ headOid: head, treeOid: 'c'.repeat(40), mergeHead });
  assert.equal(snapshot.matches({ headOid: head, treeOid: 'c'.repeat(40), mergeHead }), true);
  assert.equal(snapshot.matches({ headOid: head, treeOid: 'c'.repeat(40), mergeHead: other }), false);
  assert.equal(snapshot.matches({ headOid: head, treeOid: 'c'.repeat(40) }), false);
});

test('Given the same HEAD and tree, when leases are claimed for merge and ordinary scopes, then each operation owns its row', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'kit-merge-lease-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(root, 'repo');
  const env = { OMP_REVIEW_KIT_RUNS_DIR: path.join(root, 'runs') };
  execFileSync('git', ['init', '-q', repo], { cwd: root, env, encoding: 'utf8', windowsHide: true });
  const scope = { repo, headOid: 'a'.repeat(40), treeOid: 'b'.repeat(40) };
  const merge = await claimSnapshot({ scope: { ...scope, mergeHead: 'c'.repeat(40) }, env, runId: 'merge-run' });
  assert.equal(typeof merge.release, 'function');
  const ordinary = await claimSnapshot({ scope, env, runId: 'ordinary-run' });
  assert.equal(typeof ordinary.release, 'function', 'the ordinary scope must not wait on the merge lease');
  const blocked = await claimSnapshot({ scope: { ...scope, mergeHead: 'c'.repeat(40) }, env, runId: 'late-merge-run' });
  assert.equal(blocked.action, 'WAIT');
  assert.equal(blocked.runId, 'merge-run');
  await merge.release();
  const fresh = await claimSnapshot({ scope: { ...scope, mergeHead: 'c'.repeat(40) }, env, runId: 'fresh-run' });
  assert.equal(typeof fresh.release, 'function');
  await fresh.release();
  await ordinary.release();
});

test('Given octopus, self-parent and unresolved merges, when the scope is captured then each refuses before review', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'kit-merge-guards-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(root, 'repo');
  const env = { ...process.env, OMP_REVIEW_KIT_CONTEXT_DIR: path.join(root, 'contexts') };
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, env, encoding: 'utf8', windowsHide: true }).trim();
  const mergeQuiet = (...args) => {
    try { git(repo, 'merge', '--no-ff', '--no-commit', ...args); } catch { /* a conflicted merge stops here */ }
  };
  execFileSync('git', ['init', '-q', repo], { cwd: root, env, encoding: 'utf8', windowsHide: true });
  await writeFile(path.join(repo, 'version.txt'), 'base\n');
  git(repo, 'add', 'version.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'switch', '-qc', 'one');
  await writeFile(path.join(repo, 'one.txt'), 'one\n');
  git(repo, 'add', 'one.txt');
  git(repo, 'commit', '-qm', 'one');
  git(repo, 'switch', '-q', '-');
  git(repo, 'switch', '-qc', 'two');
  await writeFile(path.join(repo, 'two.txt'), 'two\n');
  git(repo, 'add', 'two.txt');
  git(repo, 'commit', '-qm', 'two');
  git(repo, 'switch', '-q', '-');
  const mergeHeadFile = () => path.join(repo, git(repo, 'rev-parse', '--git-path', 'MERGE_HEAD'));
  mergeQuiet('one', 'two');
  if (!existsSync(mergeHeadFile())) {
    await writeFile(mergeHeadFile(), `${git(repo, 'rev-parse', 'one')}\n${git(repo, 'rev-parse', 'two')}\n`);
  }
  await assert.rejects(captureStagedScope({ repo, env }), /UNSUPPORTED_MERGE/u);
  try { git(repo, 'merge', '--abort'); } catch { /* an octopus that committed itself leaves nothing to abort */ }
  await writeFile(mergeHeadFile(), `${git(repo, 'rev-parse', 'HEAD')}\n`);
  await assert.rejects(captureStagedScope({ repo, env }), /same as HEAD/u);
  await rm(mergeHeadFile());
  git(repo, 'switch', '-qc', 'topic');
  await writeFile(path.join(repo, 'version.txt'), 'topic\n');
  git(repo, 'commit', '-qam', 'topic change');
  git(repo, 'switch', '-q', '-');
  await writeFile(path.join(repo, 'version.txt'), 'main\n');
  git(repo, 'commit', '-qam', 'main change');
  mergeQuiet('topic');
  await assert.rejects(captureStagedScope({ repo, env }), /UNRESOLVED_CONFLICTS/u);
});
