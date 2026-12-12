import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { runNativeReview } from '../src/native/native-review.mjs';
import { createStageRunner } from '../src/native/task-engine.mjs';
import { runStagePipeline } from '../src/native/stage-pipeline.mjs';
import { createStubEngine } from './support/stage-fixtures.mjs';

test('Given a fatal 429 in one slot, When the sibling is in flight, Then cancel it without retry, journal pollution or dispatching a dependent', async () => {
  const writes = [];
  let reject;
  const failed = new Promise((_, no) => { reject = no; });
  const stub = createStubEngine({ execute: async (_, { name }) => {
    if (name === 'one') return failed;
    reject(new Error('429 exhausted'));
    return new Promise(() => {});
  } });
  const runner = await createStageRunner({ cwd: process.cwd(), kitRoot: process.cwd(), loadEngine: async () => stub.engine, stageTimeoutMs: 200 });
  const steps = ['one', 'two', 'three'].map(id => ({ id, agent: id, name: id, task: id, dependsOn: id === 'three' ? ['one'] : [] }));
  const journal = { key: 'root', read: () => null, write: id => writes.push(id) };
  await assert.rejects(runStagePipeline({ runner, steps, journal }), /429 exhausted/);
  assert.deepEqual(stub.abortSignals.map(signal => signal.aborted), [false, true]);
  assert.deepEqual(writes, []);
});

test('Given three independent ready tasks, When one is cached, Then the parallel plan never pays for a replay and assembles evidence in plan order', async () => {
  const saved = new Map();
  const journal = { key: 'root', read: id => saved.get(id), write: (id, value, inputs) => {
    saved.set(id, { schema: 'review-stage@1', key: 'root', stageId: id, ...value, evidence: value, inputs });
  } };
  const steps = ['a', 'b', 'c', 'd'].map(id => ({ id, agent: id, name: id, task: id, dependsOn: [] }));
  let busy = 0, peak = 0;
  const calls = [];
  const stub = createStubEngine({ execute: async (_, { name }) => {
    peak = Math.max(peak, ++busy);
    calls.push(name);
    await new Promise(resolve => setImmediate(resolve));
    busy--;
    return { details: { results: [{ agent: name, exitCode: 0, structuredOutput: { status: 'valid', data: {} } }] } };
  } });
  const runner = await createStageRunner({ cwd: process.cwd(), kitRoot: process.cwd(), loadEngine: async () => stub.engine });
  await runStagePipeline({ runner, steps: steps.slice(1, 2), journal });
  const result = await runStagePipeline({ runner, steps, journal });
  assert.equal(peak, 2);
  assert.equal(stub.initCwds.length, 2);
  assert.deepEqual(result.reused, ['b']);
  assert.deepEqual(calls, ['b', 'a', 'c', 'd']);
  assert.deepEqual([...result.evidence.keys()], ['a', 'b', 'c', 'd']);
});

// Only the native library is replaced. An unborn temporary repo needs no commit or hook.
test('Given two lanes and a candidate, When reviewing a snapshot, Then two isolated tasks overlap and the verifier receives both lanes in plan order', async t => {
  const repo = await mkdtemp(path.join(tmpdir(), 'kit-stage-overlap-'));
  t.after(() => rm(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const env = { ...process.env, OMP_REVIEW_KIT_JOURNAL: 'off', OMP_REVIEW_KIT_LANES: 'correctness,security', OMP_REVIEW_KIT_MAINTAINABILITY: 'block' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  git('init', '-q');
  await writeFile(path.join(repo, 'dispatch.mjs'), ['first', 'second', 'third', 'fourth'].map((name, i) =>
    `export function ${name}(account, order, receipt, token) { return order + receipt + ${i}; }\n`).join(''));
  git('add', 'dispatch.mjs');
  const calls = [], active = new Set(), finished = new Set();
  const overlaps = [];
  let resume;
  const pending = new Promise(resolve => { resume = resolve; });
  const { engine } = createStubEngine({ execute: async (_, { name, agent, task }) => {
    calls.push(name);
    active.add(name);
    if (active.size > 1) overlaps.push([...active]);
    if (name === 'ContextScout') await pending;
    if (name === 'Maintainability') resume();
    if (name.startsWith('RiskHunter')) assert.ok(finished.has('ContextScout'));
    if (name === 'FindingVerifier') {
      assert.ok(finished.has('RiskHunter-correctness') && finished.has('RiskHunter-security'));
      assert.match(task, /lead-correctness[\s\S]*lead-security/);
    }
    if (name === 'RiskHunter-correctness') await new Promise(resolve => setImmediate(resolve));
    const lane = name.split('-')[1];
    const data = lane ? { lane, candidates: [{ candidate_id: `lead-${lane}` }] } : { candidates: [] };
    active.delete(name);
    finished.add(name);
    return { details: { results: [{ agent, exitCode: 0, structuredOutput: { status: 'valid', data } }] } };
  } });
  const result = await runNativeReview({ repo, parentDir: tmpdir(), kitRoot: process.cwd(), env, loadEngine: async () => engine, stageTimeoutMs: 1000 });
  assert.deepEqual(overlaps, [['ContextScout', 'Maintainability'], ['RiskHunter-correctness', 'RiskHunter-security']]);
  assert.equal(new Set(calls).size, calls.length);
  assert.ok(calls.includes('FindingVerifier'));
  assert.deepEqual(result.stages.slice(0, 5).map(row => row.agent), ['review-context-scout', 'review-risk-hunter', 'review-risk-hunter', 'review-maintainability', 'review-finding-verifier']);
  assert.equal(result.stages[0].structuredStatus, 'incomplete', 'missing Scout completion is rejected on the native path');
  assert.equal(result.verdict.pass, false, 'a missing synthesis yield still blocks');
});
