import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { requestCommitContext, submitCommitContext } from '../src/application/commit-context.mjs';
import { deliveryStore, newDeliveryId } from '../src/infra/author-delivery-store.mjs';
import { repoReportsDir } from '../src/infra/filesystem-report-store-adapter.mjs';
import { main } from '../src/native/native-host.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { createRunRecorder } from '../src/native/review-telemetry.mjs';
import { captureStagedScope, removeSnapshot } from '../src/native/snapshot.mjs';
import { completed } from './support/stage-fixtures.mjs';

for (const mode of ['fresh', 'replay', 'allowed']) test(`Given PASS (${mode}), When admission races cancellation, Then the hook honors the stored decision`, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-cancel-'));
  t.after(() => removeSnapshot(root));
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const id = newDeliveryId();
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|OMP_REVIEW_KIT_)/i.test(key))),
    OMP_REVIEW_KIT_CONTEXT_DIR: path.join(root, 'context'), OMP_REVIEW_KIT_REPORTS_DIR: path.join(root, 'reports'),
    OMP_REVIEW_KIT_JOURNAL_DIR: path.join(root, 'journal'), OMP_REVIEW_KIT_RUNS_DIR: path.join(root, 'runs'),
    OMP_REVIEW_KIT_MAINTAINABILITY: 'off', OMP_REVIEW_KIT_REUSE: 'off', OMP_REVIEW_KIT_COMPAT: 'off', OMP_REVIEW_KIT_CONTRACT: 'off',
    OMP_REVIEW_KIT_DELIVERY_ID: id, OMP_REVIEW_KIT_DELIVERY_ATTEMPT: 'attempt-1',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  git('init', '-q', '-b', 'main');
  await writeFile(path.join(repo, 'value.mjs'), 'export const limit = 3;\n');
  git('add', 'value.mjs');
  const scope = await captureStagedScope({ repo, env });
  const request = await requestCommitContext({ scope, env });
  const preparedContext = await submitCommitContext({ repo, id: request.id, env,
    context: { delivery: 'complete', intent: { status: 'unknown', reason: 'fixture' } } });
  const store = deliveryStore(repo, env);
  await store.save({ id, ref: 'refs/heads/main', state: 'RUNNING', runnerPid: process.pid, attempt: env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT,
    requestId: request.id, contextDigest: preparedContext.contextDigest, headOid: scope.headOid, treeOid: scope.treeOid });
  let calls = 0;
  const stageRunner = { async run(agent, name) {
    calls++;
    if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
    return { evidence: completed(agent, { reviewed_paths: ['value.mjs'], lane: 'correctness', candidates: [] }) };
  } };
  if (mode === 'replay') {
    const result = await runNativeReview({ repo, env, preparedContext, stageRunner, parentDir: root, kitRoot: path.resolve(import.meta.dirname, '..') });
    assert.equal(result.verdict.pass, true);
    calls = 0;
  }
  const recorder = createRunRecorder({ repo, env, prune: async () => {
    if (mode !== 'allowed') await store.cancel(await store.read(id));
  } });
  let output = '';
  const sink = { write: msg => { output += msg; } };
  const code = await main([repo, request.id, preparedContext.requestDigest, preparedContext.contextDigest], {
    env, recorder, stdout: sink, stderr: sink, runReview: input => runNativeReview({ ...input, stageRunner }),
  });
  const delivery = await store.read(id);
  assert.equal(delivery.runId, recorder.runId, output);
  assert.equal(calls === 0, mode === 'replay');
  if (mode === 'allowed') {
    assert.equal(code, 0, output);
    assert.equal(delivery.gitAuthorized, true);
    await assert.rejects(store.cancel(delivery), /TOO_LATE_CHECK_GIT/);
    assert.match(output, /^review: PASS$/m);
  } else {
    assert.equal(delivery.cancelRequested, true);
    assert.equal(code, 1, output);
    assert.notEqual(delivery.gitAuthorized, true);
    assert.match(output, /CANCEL_REQUESTED/);
    assert.doesNotMatch(output, /^(?:review: PASS|REVIEW_RESULT=PASS)|repeat the commit/m);
    assert.deepEqual(await readdir(repoReportsDir(repo, { env })), []);
  }
});
