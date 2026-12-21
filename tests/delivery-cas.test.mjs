import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bindDeliveryRun, deliveryStore, newDeliveryId } from '../src/infra/author-delivery-store.mjs';
import { kitFingerprint, readKitIdentity } from '../src/infra/kit-fingerprint.mjs';
import { claimSnapshot } from '../src/infra/review-session.mjs';
import { repoIdentity } from '../src/infra/repo-identity.mjs';
import { submitObjection } from '../src/application/review-objections.mjs';
import { recordLauncherFailure } from '../src/infra/native-process.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'delivery-cas-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(root, 'repo');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|OMP_REVIEW_KIT_)/i.test(key)));
  execFileSync('git', ['init', '-q', '-b', 'topic', repo], { env });
  const scope = { treeOid: execFileSync('git', ['write-tree'], { cwd: repo, env, encoding: 'utf8' }).trim(), headOid: null };
  const record = { id: newDeliveryId(), state: 'RUNNING', ref: 'refs/heads/topic', ...scope, attempt: 'attempt-A',
    revision: 1, requestId: 'snapshot', contextDigest: 'digest', protectedInputs: 'operation-A', authorizedReceipts: [],
    authorizedKit: kitFingerprint(await readKitIdentity()) };
  env.OMP_REVIEW_KIT_OBJECTIONS_DIR = path.join(root, 'objections');
  Object.assign(env, { OMP_REVIEW_KIT_SESSIONS_DIR: path.join(root, 'sessions'), OMP_REVIEW_KIT_DELIVERY_ID: record.id,
    OMP_REVIEW_KIT_DELIVERY_ATTEMPT: record.attempt, OMP_REVIEW_KIT_OPERATION: record.protectedInputs, OMP_REVIEW_KIT_PROTECTED: '1' });
  const store = deliveryStore(repo, env);
  await store.save(record);
  const preparedContext = { id: record.requestId, contextDigest: record.contextDigest, scope };
  const bind = (runId = 'R1', source = store) => bindDeliveryRun({ delivery: { repo, env, runId, store: source }, preparedContext });
  return { store, record, bind, env, repo };
}

test('a new receipt before the snapshot claim invalidates protection even when the env and delivery fingerprints match', async t => {
  const { repo, env, store, record } = await fixture(t);
  await writeFile(path.join(repo, 'api.js'), 'export const value = 1;\n');
  execFileSync('git', ['add', '--', 'api.js'], { cwd: repo, env });
  const treeOid = execFileSync('git', ['write-tree'], { cwd: repo, env, encoding: 'utf8' }).trim();
  const scope = { repo, treeOid, headOid: null };
  const source = { ...scope, repoIdentity: repoIdentity(repo), runId: 'prior', verdict: 'BLOCK', blockers: [{ id: 'F-1' }] };
  const submit = counterfact => submitObjection({ scope, env, source, findingId: 'F-1', objection: {
    observation: 'wrong', counterfact, evidence: [{ path: 'api.js', line: 1, quote: 'value' }],
  } });
  const first = await submit('the value is one');
  await store.save({ ...record, treeOid, authorizedReceipts: [first.hash] });
  const second = await submit('a second fact');
  const lease = await claimSnapshot({ scope, env, runId: 'R1' });
  assert.ok(lease.release);
  t.after(() => lease.release());
  const bind = () => bindDeliveryRun({ delivery: { repo, env, runId: 'R1' },
    preparedContext: { id: record.requestId, contextDigest: record.contextDigest, scope } });
  await assert.rejects(bind(), /STALE_OPERATION/);
  assert.equal((await store.read(record.id)).runId, undefined);
  await store.save({ ...record, treeOid, authorizedReceipts: undefined });
  await assert.rejects(bind(), /STALE_OPERATION/);
  await store.save({ ...record, treeOid, authorizedReceipts: [first.hash, second.hash].sort() });
  await bind();
  assert.equal((await store.read(record.id)).runId, 'R1');
});

test('a delayed child cannot resurrect RUNNING after recovery finishes the same attempt', async t => {
  const { store, record, bind } = await fixture(t);
  const observed = Promise.withResolvers();
  const barrier = Promise.withResolvers();
  const delayed = bind('delayed', { ...store, async read(id) {
    const stale = await store.read(id);
    observed.resolve();
    await barrier.promise;
    return stale;
  } });
  await Promise.race([observed.promise, delayed.then(() => assert.fail('bind bypassed the delivery reader'))]);
  const finished = await store.update(record, latest => ({ ...latest, state: 'INTERRUPTED' }));
  barrier.resolve();
  await assert.rejects(delayed, /DELIVERY_CHANGED/);
  assert.deepEqual(await store.read(record.id), finished);
  assert.equal(finished.runId, undefined);
});

test('only one simultaneous bind wins, and finish under the author claim observes its run even with a pre-bind expectation', async t => {
  const { store, record, bind } = await fixture(t);
  const lease = await store.claim(record.id);
  t.after(() => lease.release());
  const results = await Promise.allSettled([bind('R1'), bind('R2')]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  assert.match(results.find(row => row.status === 'rejected').reason.message, /snapshot or author context changed/);
  const winner = results[0].status === 'fulfilled' ? 'R1' : 'R2';
  const finished = await store.update(record, latest => {
    assert.equal(latest.runId, winner);
    return { ...latest, state: 'NEEDS_FIX' };
  });
  assert.equal(finished.runId, winner);
  assert.equal(finished.storeVersion, 2);
  assert.equal(finished.revision, 1);
  assert.deepEqual(await store.read(record.id), finished);
});

test('operation mismatch or missing protected inputs cannot bind or publish a run', async t => {
  const { store, record, env, bind } = await fixture(t);
  env.OMP_REVIEW_KIT_OPERATION = 'other';
  await assert.rejects(bind(), /operation/i);
  await store.save({ ...record, protectedInputs: undefined });
  delete env.OMP_REVIEW_KIT_OPERATION;
  await assert.rejects(bind(), /operation/i);
  assert.equal((await store.read(record.id)).runId, undefined);
});

test('accepted cancellation fences both an unbound child and the final admission of an already bound run', async t => {
  const { store, record, bind } = await fixture(t);
  const branch = await bind();
  await branch.beforeStage.checkActive();
  const cancelled = await store.cancel(record);
  await assert.rejects(branch.beforeStage.checkActive(), /CANCEL_REQUESTED/);
  assert.equal(cancelled.cancelRequested, true);
  assert.equal(cancelled.runId, 'R1');
  await assert.rejects(branch.authorize(), /CANCEL_REQUESTED/);
  assert.ok(!(await store.read(record.id)).gitAuthorized);
  const another = await fixture(t);
  await another.store.cancel(another.record);
  await assert.rejects(another.bind(), /CANCEL_REQUESTED/);
  assert.equal((await another.store.read(another.record.id)).runId, undefined);
});

test('admission wins before cancellation but is never evidence that Git committed', async t => {
  const { store, record, bind } = await fixture(t);
  const branch = await bind();
  branch();
  await branch.authorize();
  await assert.rejects(store.cancel(record), /TOO_LATE_CHECK_GIT/);
  await assert.rejects(branch.authorize(), /TOO_LATE_CHECK_GIT/);
  const authorized = await store.read(record.id);
  assert.equal(authorized.gitAuthorized, true);
  assert.equal(authorized.state, 'RUNNING');
  assert.equal(authorized.commit, undefined);
  assert.ok(!authorized.cancelRequested);
  const result = await store.update(record, latest => ({ ...latest, state: 'INTERRUPTED', reason: 'GIT_REJECTED_AFTER_PASS' }));
  assert.equal(result.gitAuthorized, true);
  assert.equal(result.commit, undefined);
});

test('late cancellation, stale revision, wrong state and old host never act on the next attempt', async t => {
  const { store, record, bind } = await fixture(t);
  const branch = await bind();
  const stopped = await store.update(record, latest => ({ ...latest, state: 'INTERRUPTED' }));
  const next = await store.update(stopped, () => ({ ...record, attempt: 'attempt-B', revision: 2 }));
  await assert.rejects(branch.authorize(), /DELIVERY_CHANGED/);
  for (const stale of [record, { ...next, revision: 1 }, { ...next, attempt: record.attempt }, { ...next, state: 'INTERRUPTED' }]) {
    await assert.rejects(store.cancel(stale), /DELIVERY_CHANGED/);
  }
  assert.deepEqual(await store.read(record.id), next);
});

test('simultaneous cancellation and authorization settle exactly one winner across independent store handles', async t => {
  const { store, record, bind, repo, env } = await fixture(t);
  const branch = await bind();
  const peer = deliveryStore(repo, env);
  const [stop, pass] = await Promise.allSettled([peer.cancel(record), branch.authorize()]);
  assert.notEqual(stop.status, pass.status);
  const latest = await store.read(record.id);
  assert.equal(latest.storeVersion, 2);
  assert.equal(latest.runId, 'R1');
  assert.equal(!!latest.cancelRequested, stop.status === 'fulfilled');
  assert.equal(!!latest.gitAuthorized, pass.status === 'fulfilled');
  if (latest.gitAuthorized) assert.equal(stop.reason.message, 'TOO_LATE_CHECK_GIT');
  else assert.equal(pass.reason.message, 'CANCEL_REQUESTED');
});

test('authorization rechecks the operation after binding, and a rejected transform releases the write lease', async t => {
  const { store, record, bind, env } = await fixture(t);
  const branch = await bind();
  env.OMP_REVIEW_KIT_OPERATION = 'other';
  await assert.rejects(branch.authorize(), /operation/i);
  await assert.rejects(store.update(record, async latest => ({ ...latest, state: 'COMMITTED' })), /Invalid delivery update/);
  const cancelled = await store.cancel(record);
  assert.equal(cancelled.state, 'RUNNING');
  assert.equal(cancelled.storeVersion, 2);
  assert.ok(!cancelled.gitAuthorized);
});

test('Given a matching running delivery attempt, When the launcher records its failure, Then the record carries the failure and stays running', async t => {
  const { store, record, env } = await fixture(t);
  await recordLauncherFailure({ store, env, failure: 'BUN_UNAVAILABLE' });
  const stored = await store.read(record.id);
  assert.equal(stored.failure, 'BUN_UNAVAILABLE');
  assert.equal(stored.state, 'RUNNING');
  assert.equal(stored.runId, undefined);
});

test('Given a different attempt or an already bound delivery, When the launcher records its failure, Then the stored record is untouched', async t => {
  const { store, record, env } = await fixture(t);
  env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT = 'attempt-B';
  await recordLauncherFailure({ store, env, failure: 'BUN_UNAVAILABLE' });
  assert.equal((await store.read(record.id)).failure, undefined);
  env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT = record.attempt;
  await store.update(record, latest => ({ ...latest, runId: 'R1' }));
  await recordLauncherFailure({ store, env, failure: 'BUN_UNAVAILABLE' });
  const stored = await store.read(record.id);
  assert.equal(stored.failure, undefined);
  assert.equal(stored.runId, 'R1');
});

test('Given the delivery becomes bound before the failure update, When the update transform runs, Then it refuses to overwrite the bound review', async () => {
  const record = { id: 'D-0123456789abcdef0123456789abcdef', state: 'RUNNING', attempt: 'attempt-A', revision: 1 };
  let boundError = null;
  const store = {
    async read() { return { ...record }; },
    async update(_expected, transform) {
      try {
        transform({ ...record, runId: 'R1' });
      } catch (error) {
        boundError = error;
      }
    },
  };
  await recordLauncherFailure({ store, env: { OMP_REVIEW_KIT_DELIVERY_ID: record.id, OMP_REVIEW_KIT_DELIVERY_ATTEMPT: record.attempt }, failure: 'BUN_UNAVAILABLE' });
  assert.match(boundError?.message ?? '', /Review already bound/u);
});
