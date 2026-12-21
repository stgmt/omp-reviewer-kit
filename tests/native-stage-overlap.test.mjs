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

test('Given identical inputs, when a warm scan adds a mandatory group, then a cold PASS cannot waive its inspection', async t => {
  const repo = await mkdtemp(path.join(tmpdir(), 'kit-cold-scan-'));
  const journal = await mkdtemp(path.join(tmpdir(), 'kit-warm-journal-'));
  for (const dir of [repo, journal]) t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const env = { ...process.env, OMP_REVIEW_KIT_JOURNAL_DIR: journal, OMP_REVIEW_KIT_MAINTAINABILITY: 'block',
    OMP_REVIEW_KIT_COMPAT: 'off', OMP_REVIEW_KIT_CONTRACT: 'off', OMP_REVIEW_KIT_REUSE: 'off', OMP_REVIEW_KIT_LANES: 'correctness' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  git('init', '-q');
  await writeFile(path.join(repo, 'dispatch.mjs'), ['first', 'second', 'third', 'fourth'].map((name, i) =>
    `export function ${name}(account, order, receipt, token) { return order + receipt + ${i}; }\n`).join(''));
  git('add', 'dispatch.mjs');
  const calls = [];
  const stageRunner = { async run(agent, name) {
    calls.push(name);
    if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
    const data = name === 'ContextScout' ? { test_harness: 'present' }
      : name === 'Maintainability' ? { candidates: [{ candidate_id: 'dispatch', decision: 'confirmed', priority: 'P2',
        forwarding_only: false, stated_cost: 'All four fee formulas must change together', file_path: 'dispatch.mjs', line_start: 1 }] }
        : { lane: 'correctness', candidates: [] };
    return { evidence: { agent, data, structuredStatus: 'valid', exitCode: 0, aborted: false } };
  } };
  let time = Date.now();
  const inspect = tick => runNativeReview({ repo, parentDir: tmpdir(), kitRoot: process.cwd(), env, stageRunner, now: () => time += tick });
  const cold = await inspect(10000);
  assert.ok(!calls.includes('Maintainability'));
  assert.equal(cold.verdict.pass, true, cold.verdict.reasons.join());
  calls.length = 0;
  const warm = await inspect(1);
  assert.notEqual(warm.journal.key, cold.journal.key);
  assert.equal(warm.journal.hit, false);
  assert.ok(calls.includes('Maintainability'));
  assert.equal(warm.verdict.pass, false, 'newly confirmed cost cannot be waived by the cold PASS');
  assert.match(warm.verdict.reasons.join(), /confirmed 1 maintainability/);
  calls.length = 0;
  assert.equal((await inspect(2)).journal.hit, true);
  assert.deepEqual(calls, []);
});

test('Given cancellation after bind, when either native slot starts a task, then neither reaches TaskTool', async () => {
  const stub = createStubEngine({ execute: async () => assert.fail('cancelled call reached the provider') });
  let checks = 0;
  const runner = await createStageRunner({ cwd: process.cwd(), kitRoot: process.cwd(), loadEngine: async () => stub.engine,
    beforeStage: async () => { checks++; throw new Error('CANCEL_REQUESTED'); } });
  for (const slot of [runner, await runner.parallelSlot()]) await assert.rejects(slot.run('reviewer-kit', 'Synthesis', 'task'), /CANCEL_REQUESTED/);
  assert.equal(checks, 2);
  assert.equal(stub.abortSignals.length, 0);
});

test('Given cancellation during two silent native calls, when the delivery check fails, then abort both without retry or journal writes', async () => {
  const calls = [], writes = [];
  const stub = createStubEngine({ execute: async (_, { name }) => {
    calls.push(name);
    return new Promise(() => {}); // no progress and no response even to abort
  } });
  const beforeStage = async () => {};
  let probes = 0;
  beforeStage.checkActive = async () => {
    probes++;
    if (calls.length === 2) throw new Error('CANCEL_REQUESTED');
  };
  const runner = await createStageRunner({ cwd: process.cwd(), kitRoot: process.cwd(), loadEngine: async () => stub.engine,
    beforeStage, stageTimeoutMs: 6000 });
  const steps = ['one', 'two', 'next'].map(id => ({ id, agent: id, name: id, task: id, dependsOn: id === 'next' ? ['one'] : [] }));
  const journal = { key: 'root', read: () => null, write: id => writes.push(id) };
  await assert.rejects(runStagePipeline({ runner, steps, journal }), /CANCEL_REQUESTED/);
  assert.equal(probes, 1);
  assert.deepEqual(calls, ['one', 'two']);
  assert.deepEqual(stub.abortSignals.map(signal => signal.aborted), [true, true]);
  for (const signal of stub.abortSignals) assert.equal(signal.reason.message, 'CANCEL_REQUESTED');
  assert.deepEqual(writes, []);
});

test('Given cancellation during synthesis with no batch signal, when TaskTool is silent, then stop waiting without a timeout verdict', async () => {
  const stub = createStubEngine({ execute: async () => new Promise(() => {}) });
  const beforeStage = async () => {};
  beforeStage.checkActive = async () => { throw new Error('CANCEL_REQUESTED'); };
  const runner = await createStageRunner({ cwd: process.cwd(), kitRoot: process.cwd(), loadEngine: async () => stub.engine,
    beforeStage, stageTimeoutMs: 6000 });
  await assert.rejects(runner.run('reviewer-kit', 'Synthesis', 'task'), /CANCEL_REQUESTED/);
  assert.deepEqual(stub.abortSignals.map(signal => signal.aborted), [true]);
});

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
