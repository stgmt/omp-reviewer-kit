import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, copyFile, cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { authorDelivery } from '../src/application/author-delivery.mjs';
import { requestCommitContext } from '../src/application/commit-context.mjs';
import { PRE_MERGE_HOOK } from '../src/domain/hook-shim.mjs';
import { bindDeliveryRun, deliveryStore, newDeliveryId } from '../src/infra/author-delivery-store.mjs';
import { main } from '../src/native/native-host.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { captureStagedScope, removeSnapshot } from '../src/native/snapshot.mjs';

const source = path.resolve(import.meta.dirname, '..');

test('Given an approved reviewer, when version or instructions drift, then neither a fresh operation nor a bound host can start with the changed kit', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'protected-kit-'));
  t.after(() => removeSnapshot(root));
  const repo = path.join(root, 'repo'), kitRoot = path.join(root, 'kit');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:GIT_|OMP_REVIEW_KIT_)/i.test(k)));
  for (const key of ['CONTEXT', 'SESSIONS', 'OBJECTIONS', 'RUNS', 'REPORTS', 'JOURNAL']) env[`OMP_REVIEW_KIT_${key}_DIR`] = path.join(root, key);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  await mkdir(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'core.hooksPath', '.githooks');
  await writeFile(path.join(repo, 'app.js'), 'export const value = 1;\n');
  git('add', 'app.js');
  for (const [from, to] of [['githooks/pre-commit', '.githooks/pre-commit'], ['review-kit/run-review.mjs', '.omp/review-kit/run-review.mjs']]) {
    const target = path.join(repo, to);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(source, 'templates', from), target);
    await chmod(target, 0o755);
  }
  await writeFile(path.join(repo, '.githooks', 'pre-merge-commit'), PRE_MERGE_HOOK, { mode: 0o755 });
  await cp(path.join(source, 'agents'), path.join(kitRoot, 'agents'), { recursive: true });
  env.OMP_REVIEW_KIT_PLUGIN_DIR = kitRoot;
  await mkdir(path.join(kitRoot, 'scripts'));
  await writeFile(path.join(kitRoot, 'scripts/run-review.mjs'), 'throw new Error("unexpected Git start");');
  const manifest = path.join(kitRoot, 'package.json');
  const prompt = path.join(kitRoot, 'agents/reviewer-kit.md');
  const restore = async () => {
    await copyFile(path.join(source, 'package.json'), manifest);
    await copyFile(path.join(source, 'agents/reviewer-kit.md'), prompt);
  };
  await restore();
  const id = newDeliveryId();
  const inspect = { generation: 'g1', executor: 'fixture', deliveryId: id, inspect: true };
  const input = { repo, env, kitRoot, args: ['commit', '--context', '-', '-m', 'one'], readiness: async () => ({ ok: true }),
    authorContextInput: async () => ({ delivery: 'complete', intent: { status: 'unknown', reason: 'control' } }) };
  const plan = await authorDelivery({ ...input, authorization: inspect });
  assert.equal(plan.state, 'AWAITING_AUTHORIZATION');
  let starts = 0;
  const execute = () => authorDelivery({ ...input, authorization: { ...inspect, inspect: false, fingerprint: plan.fingerprint,
    consume: async () => { starts++; return false; } } });
  await writeFile(manifest, JSON.stringify({ version: '123.45.67' }));
  assert.equal((await execute()).reason, 'STALE_OPERATION');
  await restore();
  await appendFile(prompt, '\nChanged instructions');
  assert.equal((await execute()).reason, 'STALE_OPERATION');
  assert.equal(starts, 0);
  await restore();
  assert.equal((await execute()).reason, 'AUTHORIZATION_REQUIRED');
  assert.equal(starts, 1);

  // Mutate after consumption. The final refresh must reject before spawning Git.
  let spent = false;
  const interrupted = await authorDelivery({ ...input, authorization: { ...inspect, inspect: false, fingerprint: plan.fingerprint,
    consume: async () => { spent = true; return true; } }, readiness: async () => {
      if (spent) await appendFile(prompt, '\nReplacement');
      return { ok: true };
    } });
  assert.equal(interrupted.state, 'INTERRUPTED');
  const store = deliveryStore(repo, env);
  const record = await store.read(id);
  assert.match(record.authorizedKit, /^[a-f0-9]{64}$/);
  const scope = await captureStagedScope({ repo, env });
  const preparedContext = await requestCommitContext({ scope, env });
  const child = { ...env, OMP_REVIEW_KIT_PROTECTED: '1', OMP_REVIEW_KIT_OPERATION: record.protectedInputs,
    OMP_REVIEW_KIT_DELIVERY_ATTEMPT: record.attempt, OMP_REVIEW_KIT_DELIVERY_ID: id };
  // Recreate the pre-bind window on the same real snapshot and private store.
  const running = { ...record, state: 'RUNNING', runId: undefined };
  await store.save({ ...running, authorizedKit: undefined });
  let output = '', calls = 0;
  const sink = { write: msg => { output += msg; } };
  const code = await main([repo, preparedContext.id, preparedContext.requestDigest, preparedContext.contextDigest],
    { env: child, stdout: sink, stderr: sink, runReview: async () => { calls++; throw new Error('unexpected review'); } });
  assert.equal(code, 1);
  assert.match(output, /STALE_OPERATION/);
  assert.equal(calls, 0);
  await store.save(running);
  const bind = () => bindDeliveryRun({ delivery: { repo, env: child, kitRoot, runId: 'run' }, preparedContext });
  await assert.rejects(bind(), /STALE_OPERATION/);
  assert.equal((await store.read(id)).runId, undefined);
  await restore();
  const bound = await bind();
  await bound.beforeStage();
  await appendFile(prompt, '\nChanged after bind');
  assert.throws(() => bound(), /STALE_OPERATION/);
  await assert.rejects(bound.beforeStage(), /STALE_OPERATION/);
  await assert.rejects(bound.authorize(), /STALE_OPERATION/);
  await assert.rejects(runNativeReview({ repo, env: child, kitRoot, parentDir: root, preparedContext, authorizedKit: bound.authorizedKit,
    stageRunner: { async run() { calls++; throw new Error('unexpected stage'); } } }), /STALE_OPERATION/);
  assert.equal(calls, 0);
});
