import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { acquireReview, prepareResponse, loadResponse, previousResponse } from '../src/infra/review-session.mjs';

async function isolated(t) {
  const parent = await mkdtemp(path.join(tmpdir(), 'review-session-'));
  const repo = path.join(parent, 'repo');
  await mkdir(repo);
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  return { repo, env: { OMP_REVIEW_KIT_RUNS_DIR: path.join(parent, 'runs') } };
}

test('Given two callers on one key, When admitted concurrently, Then one runs and the other waits for its runId', async t => {
  const inputs = await isolated(t);
  const claim = runId => acquireReview({ ...inputs, key: 'a'.repeat(64), runId });
  const claims = await Promise.all(['run-1', 'run-2'].map(claim));
  const [owner] = claims.filter(item => item.release);
  const [waiter] = claims.filter(item => !item.release);
  assert.equal(waiter.runId, owner.runId);
  assert.equal(waiter.action, 'WAIT');
  await owner.release();
  const next = await claim('run-3');
  assert.equal(next.runId, 'run-3');
  await next.release();
});

test('Given a killed executor, When ownership is recovered, Then late cleanup cannot erase a newer claim', async t => {
  const inputs = await isolated(t);
  const claim = (runId, alive) => acquireReview({ ...inputs, key: 'f'.repeat(64), runId, alive });
  const old = await claim('stopped');
  const current = await claim('continuation', () => false);
  assert.equal(current.runId, 'continuation');
  await old.release();
  assert.equal((await claim('other')).runId, 'continuation');
  await current.release();
});

test('Given a stale token and a live PID, When PID reuse is possible, Then escalate instead of promising progress or starting another executor', async t => {
  const input = { ...await isolated(t), key: '5'.repeat(64), runId: 'original' };
  const first = await acquireReview(input);
  const paused = await acquireReview({ ...input, runId: 'followup', now: () => Date.now() + 86400000 });
  assert.deepEqual(paused, { action: 'ESCALATE', runId: 'original' });
  await first.release();
});

test('Given a response being prepared for terminal admission, When it is published, Then only its repository and linked task can reuse its history', async t => {
  const input = await isolated(t);
  const runId = '2026-12-11T00-00-00-000Z-123456';
  const draft = await prepareResponse({ ...input, runId, response: { taskId: 'billing', verdict: 'BLOCK', blockers: [], unresolved: [], treeOid: 'tree-a' }, reportPath: 'report.md' });
  await assert.rejects(loadResponse({ ...input, runId }));
  const env = { OMP_REVIEW_KIT_SESSIONS_DIR: path.join(input.repo, 'private') };
  await assert.rejects(async () => prepareResponse({ ...input, env, runId, response: {}, reportPath: 'r' }), /outside the repository/);
  draft.publish();
  const context = { task_id: 'billing', previous_run_id: runId };
  const linked = await previousResponse({ scope: input, env: input.env, context });
  assert.equal(linked.reportPath, 'report.md');
  assert.equal(linked.runId, runId);
  assert.equal(await previousResponse({ scope: input, env: input.env, context: { task_id: 'billing' } }), null);
  await assert.rejects(previousResponse({ scope: input, env: input.env, context: { ...context, task_id: 'other' } }), /task/);
  await assert.rejects(loadResponse({ ...input, repo: tmpdir(), runId }), /repository/);
  await assert.rejects(loadResponse({ ...input, runId: '../x' }), /invalid run id/);
});
