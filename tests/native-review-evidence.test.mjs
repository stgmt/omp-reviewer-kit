// Given/When/Then over the evidence gate's wiring in the native review: the base-revision evidence
// identity reaches the journal key, the evidence stage runs before the scout and is reused, and a
// staged evidence file or a citation outside the snapshot blocks. Real Git; the native task is the
// injected seam, so no model runs and no OMP library loads.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { changedFiles, runNativeReview } from '../src/native/native-review.mjs';
import { inspectBootstrap } from '../src/native/evidence/bootstrap.mjs';
import { parseRecordSections, sha256 } from '../src/native/evidence/manifest.mjs';
import { completed } from './support/stage-fixtures.mjs';

let fixtureGitEnv = null;

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...(fixtureGitEnv ?? {}) } });
}

const KIT_ROOT = path.resolve(import.meta.dirname, '..');
const PASS_REPORT = '## Review\n\nREVIEW_RESULT=PASS';

function reviewerWithYield(data) {
  return {
    exitCode: 0,
    aborted: false,
    modelRole: 'task',
    resolvedModel: 'm',
    extractedToolData: { yield: [{ status: 'success', data }] },
  };
}

async function stagedRepo({ includeUnchangedTest = false } = {}) {
  const repo = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'user.name', 'native review evidence test']);
  git(repo, ['config', 'core.hooksPath', path.join(repo, 'no-hooks')]);
  await writeFile(path.join(repo, 'base.mjs'), 'export const base = 1;\n');
  const basePaths = ['base.mjs'];
  if (includeUnchangedTest) {
    await writeFile(path.join(repo, 'unchanged.test.mjs'), 'export const assertion = true;\n');
    basePaths.push('unchanged.test.mjs');
  }
  git(repo, ['add', ...basePaths]);
  git(repo, ['commit', '-q', '-m', 'base']);
  await writeFile(path.join(repo, 'feature.mjs'), 'export const feature = 2;\n');
  git(repo, ['add', 'feature.mjs']);
  return repo;
}

async function stagedRepoWithEvidence(records, options = {}) {
  const repo = await stagedRepo(options);
  const manifest = { schema: 'review-evidence@1', scope: options.scope ?? ['feature.mjs'], records: 'records.json', sha256: sha256(records), source: 'human' };
  await mkdir(path.join(repo, 'evidence'), { recursive: true });
  await writeFile(path.join(repo, 'evidence', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(repo, 'evidence', 'records.json'), records);
  git(repo, ['add', 'evidence/manifest.json', 'evidence/records.json']);
  git(repo, ['commit', '-q', '--no-verify', '-m', 'evidence', '--', 'evidence/manifest.json', 'evidence/records.json']);
  return repo;
}

async function bootstrapRepo() {
  const repo = await mkdtemp(path.join(tmpdir(), 'native-review-bootstrap-'));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'user.name', 'native review evidence test']);
  git(repo, ['config', 'core.hooksPath', path.join(repo, 'no-hooks')]);
  await writeFile(path.join(repo, 'base.mjs'), 'export const base = 1;\n');
  git(repo, ['add', 'base.mjs']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const records = 'records\n';
  const manifest = { schema: 'review-evidence@1', scope: ['**'], records: 'records.json', sha256: sha256(records), source: 'human' };
  await mkdir(path.join(repo, 'evidence'), { recursive: true });
  await writeFile(path.join(repo, 'evidence', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(repo, 'evidence', 'records.json'), records);
  git(repo, ['add', 'evidence/manifest.json', 'evidence/records.json']);
  return repo;
}

async function stagedRepoWithBrokenEvidence() {
  const repo = await stagedRepo();
  const records = 'records\n';
  const manifest = { schema: 'review-evidence@1', scope: ['feature.mjs'], records: 'records.json', sha256: '0'.repeat(64), source: 'human' };
  await mkdir(path.join(repo, 'evidence'), { recursive: true });
  await writeFile(path.join(repo, 'evidence', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(repo, 'evidence', 'records.json'), records);
  git(repo, ['add', 'evidence/manifest.json', 'evidence/records.json']);
  git(repo, ['commit', '-q', '--no-verify', '-m', 'broken evidence', '--', 'evidence/manifest.json', 'evidence/records.json']);
  return repo;
}

async function unbornRepo() {
  const repo = await mkdtemp(path.join(tmpdir(), 'native-review-unborn-'));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'user.name', 'native review evidence test']);
  git(repo, ['config', 'core.hooksPath', path.join(repo, 'no-hooks')]);
  await writeFile(path.join(repo, 'feature.mjs'), 'export const feature = 2;\n');
  git(repo, ['add', 'feature.mjs']);
  return repo;
}

function stageRunnerWithEvidence(evidenceData, calls) {
  return {
    async run(agent, name) {
      calls.push(name);
      if (name === 'Evidence') return { evidence: completed('review-evidence-reconciler', evidenceData) };
      if (name === 'ContextScout') return { evidence: completed('review-context-scout', { test_harness: 'present', changed_paths: ['feature.mjs'], relevant_consumers: [] }) };
      if (name.startsWith('RiskHunter')) return { evidence: completed('review-risk-hunter', { lane: 'correctness', candidates: [], coverage_gaps: [] }) };
      if (name === 'FindingVerifier') return { evidence: completed('review-finding-verifier', { lane: 'correctness', confirmed_findings: [], confirmed_coverage_gaps: [] }) };
      if (name === 'Synthesis') return { result: reviewerWithYield(PASS_REPORT), evidence: completed('reviewer-kit', {}) };
      return { evidence: completed(agent, {}) };
    },
  };
}

function stageRunnerWithoutEvidence(calls) {
  return {
    async run(agent, name) {
      calls.push(name);
      if (name === 'Evidence') throw new Error('the evidence-only bootstrap must not run the evidence stage');
      if (name === 'ContextScout') return { evidence: completed('review-context-scout', { test_harness: 'present', changed_paths: ['evidence/manifest.json', 'evidence/records.json'], relevant_consumers: [] }) };
      if (name.startsWith('RiskHunter')) return { evidence: completed('review-risk-hunter', { lane: 'content-risk', candidates: [], coverage_gaps: [] }) };
      if (name === 'FindingVerifier') return { evidence: completed('review-finding-verifier', { lane: 'content-risk', confirmed_findings: [], confirmed_coverage_gaps: [] }) };
      if (name === 'Synthesis') return { result: reviewerWithYield(PASS_REPORT), evidence: completed('reviewer-kit', {}) };
      return { evidence: completed(agent, {}) };
    },
  };
}

test('Given valid base evidence, When the evidence commit changes, Then the journal key changes and the evidence stage runs again', async () => {
  const repo = await stagedRepoWithEvidence('records A\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  const calls = [];
  try {
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence({ status: 'ok', checks: [] }, calls) });
    const firstKey = first.journal.key;
    const firstEvidenceCalls = calls.filter(name => name === 'Evidence').length;
    assert.ok(firstEvidenceCalls > 0, 'the first review runs the evidence stage');

    const nextRecords = 'records B\n';
    await writeFile(path.join(repo, 'evidence', 'records.json'), nextRecords);
    const manifest = JSON.parse(readFileSync(path.join(repo, 'evidence', 'manifest.json'), 'utf8'));
    manifest.sha256 = sha256(nextRecords);
    writeFileSync(path.join(repo, 'evidence', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    git(repo, ['add', 'evidence/records.json', 'evidence/manifest.json']);
    git(repo, ['commit', '--amend', '--no-edit', '--no-verify', '--', 'evidence/records.json', 'evidence/manifest.json']);

    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence({ status: 'ok', checks: [] }, calls) });
    assert.notEqual(firstKey, second.journal.key, 'a different base evidence must not reuse the first review key');
    assert.ok(calls.filter(name => name === 'Evidence').length > firstEvidenceCalls, 'the changed evidence must run the stage again');
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given identical Git objects but distinct checkout bytes, When preparing the cache inputs, Then absence, empty and lossy UTF-8 cannot collide', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evidence-checkout-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const capture = () => changedFiles(dir, ['file']);
  const absent = await capture();
  const write = async bytes => { await writeFile(path.join(dir, 'file'), Buffer.from(bytes)); return capture(); };
  assert.notDeepEqual(await write([]), absent);
  assert.notDeepEqual(await write([255]), await write([254]));
});

test('Given measured base records, When a reconciler impersonates a waiver, Then the answer cannot pass or poison a retry', async t => {
  const repo = await stagedRepoWithEvidence('Measured feature value=2\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  for (const dir of [repo, parent]) t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const env = { OMP_REVIEW_KIT_JOURNAL_DIR: path.join(parent, 'journal'), OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR: path.join(parent, 'cache') };
  const run = data => runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(data, []) });
  const first = await run({ status: 'waived', checks: [] });
  assert.equal(first.verdict.pass, false);
  assert.match(first.verdict.reasons.join('; '), /no structured evidence result/);
  for (const ids of [[], ['E1', ' E1 '], [{ trim: true }]]) {
    const invalid = await run({ status: 'ok', checks: ids.map(id => ({ id, verdict: 'ok' })) });
    assert.equal(invalid.journal.hit, false);
    assert.equal(invalid.verdict.pass, false);
    assert.deepEqual(invalid.response.actions, ['RESUME']);
  }
  const second = await run({ status: 'ok', checks: [{ id: 'E1', record: 'Measured feature value=2', test_path: 'feature.mjs', test_line: 1, expected: '2', observed: '2', verdict: 'ok' }] });
  assert.equal(second.evidenceCache.hit, false);
  assert.equal(second.verdict.pass, true, second.verdict.reasons.join('; '));
});

test('Given a conflict evidence result, When the review runs, Then the evidence stage precedes the scout and blocks with its id', async () => {
  const repo = await stagedRepoWithEvidence('Measured feature value=3\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  const calls = [];
  const evidence = {
    status: 'conflict',
    checks: [{ id: 'E1', record: 'Measured feature value=3', test_path: 'feature.mjs', test_line: 1, expected: '2', observed: '3', verdict: 'conflict', reason: 'value differs' }],
  };
  try {
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(evidence, calls) });
    assert.equal(first.verdict.pass, false);
    assert.match(first.verdict.reasons.join(' '), /evidence contradicted: E1/);
    assert.equal(first.evidenceReconciliation?.checks?.[0]?.assertion, 'export const feature = 2;', 'the cited assertion line travels with the check');
    assert.ok(calls.indexOf('Evidence') >= 0 && calls.indexOf('Evidence') < calls.indexOf('ContextScout'), 'the evidence stage runs before the scout');
    const firstEvidenceCalls = calls.filter(name => name === 'Evidence').length;

    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(evidence, calls) });
    assert.equal(calls.filter(name => name === 'Evidence').length, firstEvidenceCalls, 'a second run reuses the journaled evidence stage');
    assert.equal(second.verdict.pass, false);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given evidence cites an unchanged base test, When the review runs, Then the citation does not block', async () => {
  const repo = await stagedRepoWithEvidence('records\n', { includeUnchangedTest: true });
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  const evidence = {
    status: 'ok',
    checks: [{ id: 'E1', record: 'records', test_path: 'unchanged.test.mjs', test_line: 1, verdict: 'ok' }],
  };
  try {
    const result = await runNativeReview({
      repo,
      kitRoot: KIT_ROOT,
      parentDir: parent,
      env: {},
      stageRunner: stageRunnerWithEvidence(evidence, []),
    });
    assert.equal(result.verdict.pass, true, result.verdict.reasons.join('; '));
    assert.deepEqual(result.verdict.reasons, []);
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given a Scout with empty, missing or partial reviewed_paths, When auditing coverage, Then all paths not named stay visible, also on replay', async t => {
  const repo = await stagedRepo();
  const parentDir = await mkdtemp(path.join(tmpdir(), 'scout-audit-'));
  for (const dir of [repo, parentDir]) t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  await writeFile(path.join(repo, 'other.mjs'), 'export const added = 3;\n');
  git(repo, ['add', 'other.mjs']);
  for (const reviewed of [[], undefined, ['feature.mjs'], ['feature.mjs', 'other.mjs']]) {
    const env = { OMP_REVIEW_KIT_JOURNAL_DIR: path.join(parentDir, String(reviewed?.length ?? 'missing')) };
    const fallback = stageRunnerWithEvidence(null, []);
    const stageRunner = { run: (...args) => args[1] === 'ContextScout'
      ? { evidence: completed(args[0], { test_harness: 'present', reviewed_paths: reviewed }) } : fallback.run(...args) };
    const run = () => runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir, env, stageRunner,
      loadEvidence: async () => ({ status: 'waived', waiver: { owner: 'fixture', scope: ['**'] } }) });
    const expected = ['feature.mjs', 'other.mjs'].slice(reviewed?.length ?? 0);
    const result = await run();
    assert.deepEqual(result.unreviewedPaths, expected);
    const next = await run();
    assert.equal(next.journal.hit, true);
    assert.deepEqual(next.unreviewedPaths, expected);
  }
});

test('Given a missing evidence result, When the review runs, Then it blocks as not proven', async () => {
  const repo = await stagedRepoWithEvidence('records\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(null, []) });
    assert.equal(result.verdict.pass, false);
    assert.match(result.verdict.reasons.join(' '), /not proven|no structured evidence result/);
    assert.equal(result.verdict.verdictClass, 'PROCEDURAL');
    assert.deepEqual(result.response.actions, ['RESUME']);
    assert.match(result.response.notChecked.join(), /no structured evidence result/);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given staged evidence and an out-of-range citation, When the review runs, Then both block', async () => {
  const repo = await stagedRepoWithEvidence('records\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    await writeFile(path.join(repo, 'evidence', 'records.json'), 'staged evidence\n');
    git(repo, ['add', 'evidence/records.json']);
    const evidence = {
      status: 'conflict',
      checks: [{ id: 'E1', record: 'records.json: forecast_before=800', test_path: 'feature.mjs', test_line: 999999, expected: 'x', observed: 'y', verdict: 'conflict', reason: 'z' }],
    };
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(evidence, []) });
    const reasons = result.verdict.reasons.join('\n');
    assert.match(reasons, /test line 999999/);
    assert.match(reasons, /evidence files are staged: evidence\/records\.json/);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given two base evidence sets and one tree, When the review runs, Then the journal key follows the evidence', async () => {
  const repo = await stagedRepo();
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  const recordsA = 'records A\n';
  const recordsB = 'records B\n';
  const manifestA = { schema: 'review-evidence@1', scope: ['feature.mjs'], records: 'records.json', sha256: sha256(recordsA), source: 'human' };
  const manifestB = { ...manifestA, sha256: sha256(recordsB) };
  const baseA = { manifest: manifestA, records: recordsA, sha256: manifestA.sha256 };
  const baseB = { manifest: manifestB, records: recordsB, sha256: manifestB.sha256 };
  try {
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence({ status: 'ok', checks: [] }, []), loadEvidence: async () => baseA });
    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence({ status: 'ok', checks: [] }, []), loadEvidence: async () => baseB });
    assert.notEqual(first.journal.key, second.journal.key, 'the base evidence identity is part of the review key');
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given a blocked evidence verdict is journaled, When the same bytes are reviewed again, Then the reused result still carries the unproven checks', async () => {
  const repo = await stagedRepoWithEvidence('records\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const env = { OMP_REVIEW_KIT_JOURNAL_DIR: path.join(parent, 'journal') };
    const evidence = {
      status: 'not_proven',
      reason: 'records do not cover the feature behaviour',
      checks: [{ id: 'E1', record: 'records', test_path: 'feature.mjs', test_line: 1, expected: 'x', observed: 'y', verdict: 'not_proven', reason: 'no measured row' }],
    };
    const firstCalls = [];
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, firstCalls) });
    assert.equal(first.verdict.pass, false, first.verdict.reasons.join('; '));
    assert.equal(first.evidenceReconciliation?.checks?.[0]?.id, 'E1');
    const secondCalls = [];
    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, secondCalls) });
    assert.equal(second.journal.hit, true, 'the second run must answer from the journal');
    assert.deepEqual(secondCalls, [], 'a journal hit runs no stage');
    assert.equal(second.verdict.pass, false);
    assert.equal(second.evidenceReconciliation?.status, 'not_proven');
    assert.equal(second.evidenceReconciliation?.checks?.[0]?.id, 'E1');
    assert.equal(second.evidenceReconciliation?.checks?.[0]?.reason, 'no measured row');
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});
test('Given a verifier stage that fails on its provider, When the review runs, Then the verdict is not journaled and the failure diagnostics are carried', async () => {
  const repo = await stagedRepoWithEvidence('records\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const journalDir = path.join(parent, 'journal');
    const env = { OMP_REVIEW_KIT_JOURNAL_DIR: journalDir };
    const transcript = path.join(parent, 'FindingVerifier.jsonl');
    await writeFile(transcript, [
      '{"type":"session_init","retryFallback":{"primary":"opencode-2/deepseek-v4.1-flash:low","chain":["ripple-deepseek-2/deepseek-v4.1-flash:low","opencode-go/deepseek-v4.1-flash:low","openai-codex/gpt-6-luna:low","opencode-go/subq-savant-1.4-free:low","opencode-go/muse-ember-1.1-free:low"]}}',
      '{"type":"message","message":{"role":"assistant","provider":"opencode-2","model":"deepseek-v4.1-flash","stopReason":"error","errorStatus":429,"errorMessage":"429 OpenCode Go usage limit reached (monthly, resets in 6d 10h)"}}',
      '',
    ].join('\n'), 'utf8');
    const okEvidence = { status: 'ok', checks: [{ id: 'E1', record: 'records', test_path: 'feature.mjs', test_line: 1, expected: 'x', observed: 'x', verdict: 'ok', reason: 'matches' }] };
    const runner = calls => ({
      async run(agent, name) {
        calls.push(name);
        if (name === 'Evidence') return { evidence: completed('review-evidence-reconciler', okEvidence) };
        if (name === 'ContextScout') return { evidence: completed('review-context-scout', { test_harness: 'present', changed_paths: ['feature.mjs'], relevant_consumers: [] }) };
        if (name.startsWith('RiskHunter')) return { evidence: completed('review-risk-hunter', { lane: 'correctness', candidates: [], coverage_gaps: [] }) };
        if (name === 'FindingVerifier') return { evidence: { agent: 'review-finding-verifier', lane: null, exitCode: 1, aborted: false, structuredStatus: 'unavailable', data: null, sessionFile: transcript } };
        if (name === 'Synthesis') return { result: reviewerWithYield(PASS_REPORT), evidence: completed('reviewer-kit', {}) };
        return { evidence: completed(agent, {}) };
      },
    });
    const firstCalls = [];
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: runner(firstCalls) });
    assert.equal(first.verdict.pass, false, first.verdict.reasons.join('; '));
    assert.equal(first.stageFailures.length, 1);
    assert.equal(first.stageFailures[0].agent, 'review-finding-verifier');
    assert.match(first.stageFailures[0].providerError, /^429 /);
    assert.deepEqual(first.stageFailures[0].attemptedModels, ['opencode-2/deepseek-v4.1-flash']);
    assert.equal(first.stageFailures[0].fallbackChainLength, 5);
    const summary = first.stages.find(stage => stage.agent === 'review-finding-verifier');
    assert.match(summary.providerError, /^429 /);
    assert.deepEqual(summary.attemptedModels, ['opencode-2/deepseek-v4.1-flash']);
    assert.equal(summary.fallbackChainLength, 5);
    assert.equal(existsSync(path.join(journalDir, first.journal.key, 'journal.json')), false, 'an infrastructure verdict must not be journaled for replay');
    const secondCalls = [];
    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: runner(secondCalls) });
    assert.equal(second.verdict.pass, false);
    assert.ok(secondCalls.includes('FindingVerifier'), 'the failed stage re-runs instead of replaying the verdict');
    assert.equal(secondCalls.includes('ContextScout'), false, 'the completed scout stage is still reused');
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});
test('Given a whole-run seam and base evidence, When the review runs, Then the seam receives the review assignment', async () => {
  const repo = await stagedRepoWithEvidence('records\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  const assignments = [];
  try {
    const result = await runNativeReview({
      repo,
      kitRoot: KIT_ROOT,
      parentDir: parent,
      env: {},
      runTask: async ({ assignment }) => {
        assignments.push(assignment);
        return {
          reviewer: reviewerWithYield(PASS_REPORT),
          stages: [
            completed('review-context-scout', { test_harness: 'present', changed_paths: ['feature.mjs'], relevant_consumers: [] }),
            completed('review-risk-hunter', { lane: 'correctness', candidates: [], coverage_gaps: [] }),
            completed('review-finding-verifier', { lane: 'correctness', confirmed_findings: [], confirmed_coverage_gaps: [] }),
          ],
        };
      },
    });
    assert.equal(assignments.length, 1);
    assert.match(assignments[0], /feature\.mjs/);
    assert.doesNotMatch(assignments[0], /independent evidence reconciliation stage/);
    assert.equal(result.verdict.pass, true);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given no base evidence, When an evidence-only bootstrap is reviewed, Then it passes without the staged-evidence block', async () => {
  const repo = await bootstrapRepo();
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  const calls = [];
  try {
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithoutEvidence(calls) });
    assert.equal(result.verdict.pass, true, result.verdict.reasons.join('; '));
    assert.doesNotMatch(result.verdict.reasons.join(' '), /evidence files are staged/);
    assert.equal(calls.includes('Evidence'), false, 'the bootstrap must not run the evidence stage');
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Following test source is disclosure, not a HEAD claim or permission to silence another finding', async t => {
  const repo = await bootstrapRepo();
  const parent = await mkdtemp(path.join(tmpdir(), 'following-review-'));
  t.after(async () => { for (const dir of [repo, parent]) await rm(dir, { recursive: true, force: true, maxRetries: 10 }); });
  const row = JSON.stringify({ scenario: 'reads edge', unit: '1', test_name: 'reads edge', outcome: 'PASS', assertions: { count: 1 } });
  const header = `## Edges\nBehavior: internal-test\nCovers: tests/edges.test.mjs\n\n${row}\n`;
  const source = '\nMeasured test source snapshot (following code change). The evidence-only base commit cannot contain the changed test file so its exact source is reproduced here; it lands in the immediately following code commit.\n\n> tests/edges.test.mjs\n> it("reads edge", () => { assert.equal(count, 1); });\n';
  async function review(records, defect = false, target = 'tests/edges.test.mjs') {
    await writeFile(path.join(repo, 'evidence/records.json'), records);
    await writeFile(path.join(repo, 'evidence/manifest.json'), JSON.stringify({ schema: 'review-evidence@1', scope: ['**'], records: 'records.json', sha256: sha256(records), source: 'human' }));
    git(repo, ['-c', 'core.autocrlf=false', 'add', 'evidence']);
    const calls = [];
    const runner = stageRunnerWithoutEvidence(calls);
    const run = runner.run;
    let informed = false;
    const line = records.split('\n').findIndex(value => value.startsWith('{')) + 1;
    const candidate = { candidate_id: 'independent', lane: 'content-risk', file_path: 'evidence/records.json', line_start: line, line_end: line,
      title: 'PASS rows claim a test absent from HEAD and Covers', impact: 'a false claim about HEAD tests',
      observed_behavior: `records claim ${target} PASS but that test is not in HEAD and not in the Covers snapshot`,
      expected_behavior: 'Covers must match the HEAD snapshot', trigger_scenario: 'evidence-only bootstrap commit' };
    if (defect && target === 'tests/edges.test.mjs') Object.assign(candidate, {
      title: 'HEAD test snapshot tests/edges.test.mjs reports a false count', impact: 'wrong count', observed_behavior: 'count mismatch',
    });
    runner.run = async (agent, name, task) => {
      if (name.startsWith('RiskHunter')) informed = task.includes('FOLLOWING_SOURCE') && task.includes(target);
      const answer = await run(agent, name, task);
      if (name.startsWith('RiskHunter')) answer.evidence.data.candidates.push(candidate);
      if (name === 'FindingVerifier') {
        if (defect) answer.evidence.data.confirmed_findings.push(candidate);
        answer.evidence.data.decisions = [{ ...candidate, disposition: defect ? 'confirmed' : 'rejected' }];
      }
      return answer;
    };
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: { OMP_REVIEW_KIT_JOURNAL: 'off' }, stageRunner: runner });
    return { ...result.verdict, informed, calls };
  }
  const missing = await review(header);
  assert.equal(missing.pass, false);
  assert.match(missing.reasons.join(' '), /UNDISCLOSED_TEST/);
  const disclosed = await review(header + source);
  assert.equal(disclosed.informed, true);
  assert.equal(disclosed.pass, true, disclosed.reasons.join('; '));
  assert.equal((await review(header + source, true)).pass, false);
  assert.equal((await review(header + source.replace('reads edge', 'other test'))).pass, false);

  const forecast = 'tests/forecast.test.mjs';
  const section = ['## Forecast', 'Behavior: internal-test', `Covers: ${forecast}`];
  const cold = '{"scenario":"cold","unit":"1","test_name":"cold forecast","outcome":"PASS","assertions":{"forecast":0}}';
  const fenced = [...section, `Measured test source snapshot (following code change): the rows below measure ${forecast} as it lands in the next code commit.`,
    '```js', "test('cold forecast', () => assert.equal(forecast(), 0));", '```', cold].join('\n');
  const clean = await review(fenced, false, forecast);
  assert.equal(clean.informed, true);
  assert.equal(clean.pass, true, clean.reasons.join('; '));
  assert.ok(clean.calls.includes('FindingVerifier'));
  assert.ok(!clean.calls.includes('Evidence'));
  const confirmed = await review(fenced, true, forecast);
  assert.equal(confirmed.pass, false);
  assert.match(confirmed.reasons.join(' '), /verifier confirmed 1 finding/u);
  const absent = await review([...section, cold].join('\n'), true, forecast);
  assert.equal(absent.pass, false);
  assert.match(absent.reasons.join(' '), /UNDISCLOSED_TEST/u);
});

test('Given newly staged internal-test PASS rows, When their target is non-JS or not a concrete test path, Then the bootstrap gate fails closed', async () => {
  const repo = await mkdtemp(path.join(tmpdir(), 'native-review-bootstrap-targets-'));
  try {
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@example.invalid']);
    git(repo, ['config', 'user.name', 'native review evidence test']);
    git(repo, ['config', 'core.hooksPath', path.join(repo, 'no-hooks')]);
    await mkdir(path.join(repo, 'tests'), { recursive: true });
    await writeFile(path.join(repo, 'tests', 'test_real.py'), 'def test_real():\n    assert True\n');
    await writeFile(path.join(repo, 'tests', 'skipped.test.mjs'),
      'import { it, describe } from "node:test";\n'
      + 'it.skip("skipped test", () => {});\n'
      + 'describe.skip("skipped suite", () => { it("nested skipped", () => {}); });\n'
      + 'it("active test", () => {});\n');
    git(repo, ['add', 'tests/test_real.py', 'tests/skipped.test.mjs']);
    git(repo, ['commit', '-q', '-m', 'base']);
    const headOid = git(repo, ['rev-parse', 'HEAD']).trim();
    const env = { ...process.env, ...(fixtureGitEnv ?? {}) };
    const inspect = async records => {
      const sections = parseRecordSections(records);
      return inspectBootstrap({ repo, env, headOid, baseEvidence: null, stagedEvidence: { status: 'valid', records, sections } });
    };
    const real = await inspect('## Real\nBehavior: internal-test\nCovers: tests/test_real.py\n{"scenario":"real","unit":"1","test_name":"test_real","outcome":"PASS","assertions":{"ok":true}}\n');
    assert.deepEqual(real.reasons, [], 'an existing Python test definition in HEAD is still verifiable');
    const missing = await inspect('## Missing\nBehavior: internal-test\nCovers: tests/test_missing.py\n{"scenario":"fabricated","unit":"1","test_name":"test_fabricated","outcome":"PASS","assertions":{"charge":1}}\n');
    assert.match(missing.reasons.join(' '), /UNDISCLOSED_TEST/u, 'a missing Python test is not skipped as if it were a non-JS file');
    const glob = await inspect('## Glob\nBehavior: internal-test\nCovers: tests/*.py\n{"scenario":"glob","unit":"1","test_name":"test_real","outcome":"PASS","assertions":{"ok":true}}\n');
    assert.match(glob.reasons.join(' '), /UNDISCLOSED_TEST/u, 'a glob Covers entry is not a checkable target');
    const malformed = await inspect('## Malformed\nBehavior: internal-test\nCovers: tests/readme.txt\n{"scenario":"txt","unit":"1","test_name":"test_missing","outcome":"PASS","assertions":{"ok":true}}\n');
    assert.match(malformed.reasons.join(' '), /UNDISCLOSED_TEST/u, 'a non-test path fails closed instead of being skipped');
    for (const testName of ['skipped test', 'nested skipped']) {
      const skipped = await inspect(`## Skipped\nBehavior: internal-test\nCovers: tests/skipped.test.mjs\n{"scenario":"${testName}","unit":"1","test_name":"${testName}","outcome":"PASS","assertions":{"ok":true}}\n`);
      assert.match(skipped.reasons.join(' '), /UNDISCLOSED_TEST/u, `${testName} is not an active test definition`);
    }
    const active = await inspect('## Active\nBehavior: internal-test\nCovers: tests/skipped.test.mjs\n{"scenario":"active","unit":"1","test_name":"active test","outcome":"PASS","assertions":{"ok":true}}\n');
    assert.deepEqual(active.reasons, [], 'an active test definition in HEAD remains verifiable');
    const baseRecords = '## Existing\nBehavior: internal-test\nCovers: tests/skipped.test.mjs\n'
      + JSON.stringify({ scenario: 'old', unit: '1', test_name: 'old admitted test', outcome: 'PASS', assertions: { ok: true } }) + '\n';
    const appendedRecords = baseRecords
      + JSON.stringify({ scenario: 'active', unit: '1', test_name: 'active test', outcome: 'PASS', assertions: { ok: true } }) + '\n';
    const carried = await inspectBootstrap({ repo, env, headOid,
      baseEvidence: { status: 'valid', records: baseRecords, sections: parseRecordSections(baseRecords) },
      stagedEvidence: { status: 'valid', records: appendedRecords, sections: parseRecordSections(appendedRecords) } });
    assert.deepEqual(carried.reasons, [], 'appending a row does not re-open an already admitted base row');
    const rejected = await inspectBootstrap({ repo, env, headOid, baseEvidence: null,
      stagedEvidence: { status: 'failed', reason: 'staged owner waiver is not accepted; commit the waiver to the base revision' } });
    assert.match(rejected.reasons.join(' '), /staged owner waiver is not accepted/u,
      'an invalid evidence-only staged pair cannot pass through bootstrap');
    const undeclared = '## No behavior\n'
      + JSON.stringify({ scenario: 'x', unit: '1', test_name: 'ghost', outcome: 'PASS', assertions: { flag: true } }) + '\n';
    const hidden = await inspectBootstrap({ repo, env, headOid, baseEvidence: null,
      stagedEvidence: { status: 'valid', records: undeclared, sections: parseRecordSections(undeclared) } });
    assert.match(hidden.reasons.join(' '), /UNDISCLOSED_TEST: records line 2/u,
      'an internal PASS row cannot hide in a section with no Behavior declaration');
    for (const row of [{ scenario: 's', unit: '1', outcome: 'PASS', assertions: { x: 1 } },
      { scenario: 's2', unit: '1', test_name: 123, outcome: 'PASS', assertions: { x: 1 } }]) {
      const nameless = `## Missing test name\nBehavior: internal-test\n${JSON.stringify(row)}\n`;
      const hiddenName = await inspectBootstrap({ repo, env, headOid, baseEvidence: null,
        stagedEvidence: { status: 'valid', records: nameless, sections: parseRecordSections(nameless) } });
      assert.match(hiddenName.reasons.join(' '), /UNDISCLOSED_TEST: records line 3/u,
        'an internal PASS row without a string test_name fails closed');
    }
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10 });
  }
});

test('Given a base revision without evidence, When the native review runs, Then it blocks with the required-evidence reason', async () => {
  const repo = await stagedRepo();
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence({ status: 'ok', checks: [] }, []) });
    assert.equal(result.verdict.pass, false);
    assert.match(result.verdict.reasons.join(' '), /evidence required: evidence manifest missing at HEAD:evidence\/manifest\.json/);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given a base revision with a broken manifest, When the native review runs, Then it blocks as not proven with the exact reason', async () => {
  const repo = await stagedRepoWithBrokenEvidence();
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence({ status: 'ok', checks: [] }, []) });
    assert.equal(result.verdict.pass, false);
    assert.match(result.verdict.reasons.join(' '), /evidence reconciliation not proven: evidence hash mismatch/);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test('Given a synthetic internal check about a test outside this diff, When the review runs, Then it is suppressed and the neighbour commit passes', async () => {
  const records = '# Records\n\n## Калибровка прогноза кэша\n\nBehavior: internal-test\n\n- cache_forecast_guard_test.go PASS; независимого внешнего наблюдения третьего запроса нет.\n';
  const repo = await stagedRepoWithEvidence(records);
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const evidence = {
      status: 'not_proven',
      checks: [{
        id: 'E1', record_id: 'E-kalibrovka-prognoza-kesha-1', behavior_kind: 'internal-test',
        record: 'независимого внешнего наблюдения третьего запроса нет',
        test_path: 'gateway/service/cache_forecast_guard_test.go', test_line: 42,
        expected: 'next forecast 0', observed: 'test PASS (internal run)', verdict: 'not_proven',
        reason: 'no independent external observation of the third provider request exists',
      }],
    };
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(evidence, []) });
    assert.equal(result.verdict.pass, true, result.verdict.reasons.join('; '));
    assert.deepEqual(result.verdict.reasons, []);
    assert.equal(result.evidenceReconciliation?.status, 'ok');
    assert.equal(result.evidenceReconciliation?.suppressed?.length, 1);
    assert.match(result.text, /E1 \[suppressed\]/);
    assert.match(result.verdict.notes.join('\n'), /evidence E1 suppressed/);
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given the same evidence question twice with the journal off, When the review runs again, Then the reconciliation cache hits and the stage does not re-run', async () => {
  const repo = await stagedRepoWithEvidence('records\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const env = {
      OMP_REVIEW_KIT_JOURNAL: 'off',
      OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR: path.join(parent, 'evidence-cache'),
    };
    const evidence = { status: 'ok', checks: [{ id: 'E1', record: 'records', test_path: 'feature.mjs', test_line: 1, expected: 'x', observed: 'x', verdict: 'ok' }] };
    const firstCalls = [];
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, firstCalls) });
    assert.equal(first.evidenceCache?.hit, false, 'the first run is a cache miss');
    assert.ok(firstCalls.includes('Evidence'), 'the first run executes the evidence stage');
    const secondCalls = [];
    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, secondCalls) });
    assert.equal(second.evidenceCache?.hit, true, 'the identical question is a cache hit');
    assert.equal(secondCalls.includes('Evidence'), false, 'a cache hit does not re-run the reconciler');
    assert.equal(second.verdict.pass, true, second.verdict.reasons.join('; '));

    // A changed staged byte is a different question: the key is taken over every changed file,
    // not only test-class files, so the reconciler runs again instead of answering from cache.
    await writeFile(path.join(repo, 'feature.mjs'), 'export const feature = 3;\n');
    git(repo, ['add', 'feature.mjs']);
    const thirdCalls = [];
    const third = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, thirdCalls) });
    assert.equal(third.evidenceCache?.hit, false, 'a changed staged byte misses the cache');
    assert.ok(thirdCalls.includes('Evidence'), 'the changed question re-runs the evidence stage');
    assert.equal(third.verdict.pass, true, third.verdict.reasons.join('; '));
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function stagedRepoWithStagedEvidence(records, manifestExtra = {}) {
  const repo = await stagedRepo();
  const manifest = { schema: 'review-evidence@1', scope: ['feature.mjs'], records: 'records.md', sha256: sha256(records), source: 'human', ...manifestExtra };
  await mkdir(path.join(repo, 'evidence'), { recursive: true });
  await writeFile(path.join(repo, 'evidence', 'records.md'), records);
  await writeFile(path.join(repo, 'evidence', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  git(repo, ['add', 'evidence/manifest.json', 'evidence/records.md']);
  return repo;
}

test('Given staged internal-test evidence and no base manifest, When the review runs, Then tiered admission uses the staged internal records and marks their provenance', async () => {
  const records = '# Records\n\n## Внутренний замер\n\nBehavior: internal-test\n\n- feature test PASS\n';
  const repo = await stagedRepoWithStagedEvidence(records);
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const evidence = { status: 'ok', checks: [{ id: 'E1', record: 'feature test PASS', test_path: 'feature.mjs', test_line: 1, verdict: 'ok' }] };
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(evidence, []) });
    assert.equal(result.verdict.pass, false);
    assert.match(result.verdict.reasons.join('; '), /evidence not proven: E1/);
    assert.doesNotMatch(result.verdict.reasons.join('; '), /evidence files are staged/);
    assert.match(result.text, /Provenance: staged internal-test\/deployment-execution/);
    assert.match(result.text, /source: tiered/);
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given staged external-provider evidence and no base manifest, When the review runs, Then the commit blocks even if the staged records match', async () => {
  const records = '# Records\n\n## Внешний провайдер\n\nBehavior: external-provider\n\n- row\n';
  const repo = await stagedRepoWithStagedEvidence(records);
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const evidence = { status: 'ok', checks: [{ id: 'E1', record: 'row', test_path: 'feature.mjs', test_line: 1, verdict: 'ok' }] };
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(evidence, []) });
    assert.equal(result.verdict.pass, false);
    assert.match(result.verdict.reasons.join(' '), /evidence files are staged|evidence required/);
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given a value embedded in an untyped observation, When the review runs, Then the unrelated substring cannot settle an external gap', async () => {
  const records = '# Records\n\n## Preflight\n\nBehavior: external-provider\n\nPREFLIGHT_CONTRACT={"fingerprint":"fnv1a64-9e48"}\n';
  const repo = await stagedRepoWithEvidence(records);
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const evidence = {
      status: 'not_proven',
      checks: [{
        id: 'E1', record_id: 'E-preflight-1', behavior_kind: 'external-provider',
        record: 'PREFLIGHT_CONTRACT={"fingerprint":"fnv1a64-9e48"}',
        test_path: 'feature.mjs', test_line: 1,
        expected: 'fnv1a64-9e48', observed: '', verdict: 'not_proven',
        reason: 'no measured record provides the fingerprint',
        missing_fields: ['contract.fingerprint'],
      }],
    };
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence(evidence, []) });
    assert.equal(result.verdict.pass, false);
    assert.equal(result.evidenceReconciliation?.checks?.[0]?.verdict, 'not_proven');
    assert.match(result.verdict.reasons.join('; '), /evidence not proven: E1/);
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given a staged deletion and then the same path restored empty, When the review runs twice, Then the absent marker keeps the cache keys apart and the evidence stage re-runs', async () => {
  const repo = await stagedRepoWithEvidence('records\n', { scope: ['feature.mjs', 'base.mjs'] });
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const env = {
      OMP_REVIEW_KIT_JOURNAL: 'off',
      OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR: path.join(parent, 'evidence-cache'),
    };
    const evidence = { status: 'ok', checks: [{ id: 'E1', record: 'records', test_path: 'feature.mjs', test_line: 1, expected: 'x', observed: 'x', verdict: 'ok' }] };

    git(repo, ['rm', '-q', 'base.mjs']);
    const firstCalls = [];
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, firstCalls) });
    assert.equal(first.evidenceCache?.hit, false, 'a staged deletion misses the empty cache');
    assert.ok(firstCalls.includes('Evidence'), 'the evidence stage runs for the deletion state');

    // The identical changed-path set, but the path now exists with empty content: without the
    // absent marker (or with an empty-string content) the two keys would collide.
    await writeFile(path.join(repo, 'base.mjs'), '');
    git(repo, ['add', 'base.mjs']);
    const secondCalls = [];
    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, secondCalls) });
    assert.equal(second.evidenceCache?.hit, false, 'an emptied file is a different question than a deletion');
    assert.ok(secondCalls.includes('Evidence'), 'the evidence stage runs again for the emptied file');
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given staged binary bytes that differ only in invalid UTF-8 runs, When the review runs twice, Then the cache keys differ and the evidence stage re-runs', async () => {
  const repo = await stagedRepoWithEvidence('records\n', { scope: ['feature.mjs', 'data.bin'] });
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const env = {
      OMP_REVIEW_KIT_JOURNAL: 'off',
      OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR: path.join(parent, 'evidence-cache'),
    };
    const evidence = { status: 'ok', checks: [{ id: 'E1', record: 'records', test_path: 'feature.mjs', test_line: 1, expected: 'x', observed: 'x', verdict: 'ok' }] };

    await writeFile(path.join(repo, 'data.bin'), Buffer.from([0xff, 0x80]));
    git(repo, ['add', 'data.bin']);
    const firstCalls = [];
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, firstCalls) });
    assert.equal(first.evidenceCache?.hit, false, 'the first binary state misses the empty cache');
    assert.ok(firstCalls.includes('Evidence'), 'the evidence stage runs for the first binary state');

    // Both byte strings decode to the same lossy UTF-8 text; only the raw bytes (base64 into the
    // key) keep the two questions apart.
    await writeFile(path.join(repo, 'data.bin'), Buffer.from([0xff, 0x81]));
    git(repo, ['add', 'data.bin']);
    const secondCalls = [];
    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, secondCalls) });
    assert.equal(second.evidenceCache?.hit, false, 'differing invalid bytes are a different question, not a cache hit');
    assert.ok(secondCalls.includes('Evidence'), 'the evidence stage runs again for the second binary state');
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given two repositories with identical base, records and staged bytes sharing one cache directory, When both are reviewed, Then repository identity keeps their cache questions apart while a repeat in one repository still hits', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  let repoA;
  let repoB;
  try {
    // Fixed committer dates make the two fixture histories byte-identical: same base sha, same
    // records sha256, same staged bytes — only the repository identity differs.
    fixtureGitEnv = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
    repoA = await stagedRepoWithEvidence('records\n');
    repoB = await stagedRepoWithEvidence('records\n');
    fixtureGitEnv = null;
    const env = {
      OMP_REVIEW_KIT_JOURNAL: 'off',
      OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR: path.join(parent, 'shared-cache'),
    };
    const evidence = { status: 'ok', checks: [{ id: 'E1', record: 'records', test_path: 'feature.mjs', test_line: 1, expected: 'x', observed: 'x', verdict: 'ok' }] };

    const aCalls = [];
    const a = await runNativeReview({ repo: repoA, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, aCalls) });
    assert.equal(a.evidenceCache?.hit, false, 'repository A misses the empty shared cache');
    assert.ok(aCalls.includes('Evidence'), 'the evidence stage runs in repository A');

    const bCalls = [];
    const b = await runNativeReview({ repo: repoB, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, bCalls) });
    assert.equal(b.evidenceCache?.hit, false, 'repository B must not reuse repository A answer for identical inputs');
    assert.ok(bCalls.includes('Evidence'), 'the evidence stage runs again in repository B');

    const aRepeatCalls = [];
    const aRepeat = await runNativeReview({ repo: repoA, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: stageRunnerWithEvidence(evidence, aRepeatCalls) });
    assert.equal(aRepeat.evidenceCache?.hit, true, 'a repeat in repository A still hits its own entry');
    assert.equal(aRepeatCalls.includes('Evidence'), false, 'the evidence stage is not re-run for the repeat');
  } finally {
    fixtureGitEnv = null;
    if (repoA) await rm(repoA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (repoB) await rm(repoB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given a synthesis without a verdict marker, When the review runs twice on the same bytes, Then the invalid verdict is not journaled and the synthesis re-runs while finished stages are reused', async () => {
  const repo = await stagedRepoWithEvidence('records\n');
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const journalDir = path.join(parent, 'journal');
    const env = { OMP_REVIEW_KIT_JOURNAL_DIR: journalDir };
    const evidence = { status: 'ok', checks: [{ id: 'E1', record: 'records', test_path: 'feature.mjs', test_line: 1, expected: 'x', observed: 'x', verdict: 'ok', reason: 'matches' }] };
    const runner = calls => ({
      async run(agent, name) {
        calls.push(name);
        if (name === 'Evidence') return { evidence: completed('review-evidence-reconciler', evidence) };
        if (name === 'ContextScout') return { evidence: completed('review-context-scout', { test_harness: 'present', changed_paths: ['feature.mjs'], relevant_consumers: [] }) };
        if (name.startsWith('RiskHunter')) return { evidence: completed('review-risk-hunter', { lane: 'correctness', candidates: [], coverage_gaps: [] }) };
        if (name === 'FindingVerifier') return { evidence: completed('review-finding-verifier', { lane: 'correctness', confirmed_findings: [], confirmed_coverage_gaps: [] }) };
        if (name === 'Synthesis') return { result: reviewerWithYield('A report without any verdict marker.'), evidence: completed('reviewer-kit', {}) };
        return { evidence: completed(agent, {}) };
      },
    });
    const firstCalls = [];
    const first = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: runner(firstCalls) });
    assert.equal(first.verdict.pass, false);
    assert.equal(first.verdict.blockKind, 'stage-invalid', first.verdict.reasons.join('; '));
    assert.equal(first.verdict.verdictClass, 'PROCEDURAL');
    assert.equal(existsSync(path.join(journalDir, first.journal.key, 'journal.json')), false, 'an unstable synthesis verdict must not be replayed for identical bytes');
    const secondCalls = [];
    const second = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env, stageRunner: runner(secondCalls) });
    assert.equal(second.verdict.pass, false);
    assert.ok(secondCalls.includes('Synthesis'), 'the retry re-runs the synthesis instead of replaying the stored verdict');
    assert.equal(secondCalls.includes('ContextScout'), false, 'completed stages are still reused from the journal');
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given an unborn repository, When the native review runs, Then it is not refused and the report names not-applicable', async () => {
  const repo = await unbornRepo();
  const parent = await mkdtemp(path.join(tmpdir(), 'native-review-evidence-parent-'));
  try {
    const result = await runNativeReview({ repo, kitRoot: KIT_ROOT, parentDir: parent, env: {}, stageRunner: stageRunnerWithEvidence({ status: 'ok', checks: [] }, []) });
    assert.equal(result.verdict.pass, true, result.verdict.reasons.join('; '));
    assert.doesNotMatch(result.verdict.reasons.join(' '), /evidence required/);
    assert.match(result.text, /- Status: not-applicable/);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});
