import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runNativeReview } from '../src/native/native-review.mjs';
import { analyzeTree } from '../src/native/maintainability/analyze.mjs';
import { supportedSource } from '../src/native/maintainability/extract.mjs';
import { resolveConfig } from '../src/native/maintainability/config.mjs';
import { completed, seedEvidenceWaiver } from './support/stage-fixtures.mjs';

test('Given changed files, When selecting baseline sources, Then nested generated directories and unsupported syntax stay outside both scans', () => {
  for (const file of ['dir/lib.JS', 'src/view.tsx', 'src/a.py', 'pkg/stubs.pyi', 'vendor-helper/build.ts']) assert.equal(supportedSource(file), true, file);
  for (const file of ['dir/.cache/api.js', 'src/vendor/a.py', 'coverage/a.ts', 'src/node_modules/dep.mjs', 'a.go', 'a.js.map']) assert.equal(supportedSource(file), false, file);
});

async function fixture(t, base, staged) {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'maint-delta-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 10 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=no-hooks', ...args], { cwd: repo });
  const write = files => Promise.all(Object.entries(files).map(([file, source]) => writeFile(path.join(repo, file), source)));
  git('init', '-q');
  await seedEvidenceWaiver(repo);
  await write(base);
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  await write(staged);
  git('add', '-A');
  return { repo, parentDir, git, write };
}

async function review(t, base, staged, unstaged = {}) {
  const { repo, parentDir, write } = await fixture(t, base, staged);
  await write(unstaged);
  let artifact;
  const result = await runNativeReview({
    repo, kitRoot: repo, parentDir,
    env: { OMP_REVIEW_KIT_JOURNAL: 'off', OMP_REVIEW_KIT_RUNS_DIR: parentDir, OMP_REVIEW_KIT_REUSE: 'off' },
    runTask: async ({ assignment }) => {
      const snapshot = /The staged snapshot directory is (.+)/.exec(assignment)[1].trim();
      artifact = JSON.parse(await readFile(path.join(snapshot, '.review', 'maintainability.json'), 'utf8'));
      const candidates = artifact.groups.map(({ groupId }) => ({
        candidate_id: groupId, decision: 'confirmed', stated_cost: 'coordinated edits in independent declarations',
        priority: 'P2', forwarding_only: false,
      }));
      const stages = [
        completed('review-context-scout', { test_harness: 'present' }),
        completed('review-risk-hunter', { lane: 'correctness' }),
        completed('review-finding-verifier', { confirmed_findings: [], confirmed_coverage_gaps: [] }),
      ];
      if (candidates.length) stages.push(completed('review-maintainability', { candidates }));
      const reviewer = { exitCode: 0, aborted: false, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } };
      return { reviewer, stages };
    },
  });
  return { ...result, artifact };
}

const runner = 'createStageRunner({ cwd, kitRoot, loadEngine, stageTimeoutMs: stageDeadlineMs });\n';
const base = {
  'engine.mjs': `export function createReviewSession({ cwd, kitRoot, loadEngine }) { return loadEngine(cwd, kitRoot); }
export function createStageRunner({ cwd, kitRoot, loadEngine, stageTimeoutMs }) { return stageTimeoutMs; }
export function runReviewerTask({ cwd, kitRoot, loadEngine }) { return cwd; }\n`,
  'review.mjs': runner,
};

test('Given an old runner clump, when an unrelated staged line shifts its call, the host skips the stage and passes', async t => {
  const result = await review(t, base, { 'review.mjs': `export const other = 1;\n${runner}` }, { 'review.mjs': runner.repeat(2) });
  assert.equal(result.verdict.pass, true, result.verdict.reasons.join('; '));
  assert.equal(result.maintainability.planned, false);
  assert.deepEqual(result.artifact.groups, []);
  assert.equal(result.artifact.delta.unchanged, 1);
});

test('Given the same option keys, when a staged call changes a value but the worktree restores it, a confirmed group still blocks', async t => {
  const result = await review(t, base, { 'review.mjs': runner.replace('stageDeadlineMs', 'defaultMs') }, { 'review.mjs': runner });
  assert.equal(result.verdict.pass, false);
  assert.match(result.verdict.reasons.join('; '), /confirmed 1 maintainability item/);
  assert.equal(result.maintainability.planned, true);
  assert.equal(result.artifact.delta.worsened, 1);
  assert.deepEqual(result.artifact.groups[0].params, ['cwd', 'kitRoot', 'loadEngine']);
});

// Keep a fixed Git tree and vary just the snapshot source, including failure inputs.
async function analyzeEdits(t, file, source) {
  const { repo, git, write } = await fixture(t, { [file]: source }, {});
  const baseTreeOid = git('rev-parse', 'HEAD^{tree}').toString().trim();
  return async (next, options = {}) => {
    await write({ [file]: next });
    const { analysis } = await analyzeTree({
      rootDir: repo, repo, baseTreeOid, changedPaths: [file], diffHash: 'a'.repeat(64),
      config: resolveConfig(), policy: 'block', ...options,
    });
    return analysis;
  };
}

test('Given a repeated TS contract, when the same names change owners, argument order, defaults or imports, only intact sites are exempt', async t => {
  const source = `import { send } from './engine';
class Job { run(agent: string, name: string, task = '') { return agent + task; } }
const step = (agent: string, name: string, task: string) => send(agent, name, task);
function start({user: agent}) { send(agent, name, task); }
function finish() { const {label: name} = request; send(agent, name, task); }
`;
  const analyze = await analyzeEdits(t, 'runner.ts', source);
  const shifted = await analyze(`// documentation\nfunction unrelated() { const task = 1; }\n${source}`);
  assert.equal(shifted.delta.unchanged, 1);
  assert.deepEqual(shifted.groups, []);
  for (const [before, after] of [
    ['class Job', 'class Queue'], ['function start', 'function retry'], ['const step', 'const retry'],
    ['agent + task', 'name + task'], ["task = ''", "task = 'other'"],
    ['send(agent, name, task)', 'send(name, agent, task)'], ['send(agent', 'retry(agent'],
    ["from './engine'", "from './other'"], ['user: agent', 'owner: agent'], ['label: name', 'title: name'],
  ]) {
    const result = await analyze(source.replace(before, after));
    assert.equal(result.groups.length, 1, `${before} → ${after}`);
    assert.equal(result.groups[0].support, 4);
  }
});

test('Given Python keyword consumers, only a subset of identical sites is an improvement', {
  skip: spawnSync('python', ['--version']).status !== 0 && 'requires python',
}, async t => {
  const call = 'send(agent=user, name=title, task=action)\n';
  const source = `from engine import send
user = current
def run(agent, name, task):
    return agent + task
def submit(agent, name, task):
    return send(agent=agent, name=name, task=task)
${call}${call}save(agent=user, name=title, task=action)\n`;
  const analyze = await analyzeEdits(t, 'runner.py', source);
  const shifted = await analyze(`# moved\ndef unrelated():\n    user = other\n${source}`);
  assert.equal(shifted.delta.unchanged, 1);
  assert.deepEqual(shifted.groups, []);
  const fewer = await analyze(source.replace(call, ''));
  assert.equal(fewer.delta.improved, 1);
  assert.deepEqual(fewer.groups, []);
  for (const [before, after] of [
    ['save(', 'send('], ['agent=user', 'agent=admin'], ['agent=agent', 'agent=other'],
    ['agent + task', 'name + task'], ['from engine', 'from other'], ['user = current', 'user = other'],
  ]) {
    const result = await analyze(source.replace(before, after));
    assert.equal(result.groups.length, 1, `${before} → ${after}`);
    assert.equal(result.groups[0].support, 5);
  }
});

test('Given old extractor signatures, when a new fourth declaration reaches support, it survives the one-group ceiling ahead of old debt', async t => {
  const old = ['compat', 'maintainability', 'reuse', 'contracts', 'versions'].map(name =>
    `export function ${name}({config, paths, rootDir}) { return config; }\n`).join('');
  const extra = name => `export function ${name}(agent, name, task) { return agent + task; }\n`;
  const source = old + ['one', 'two', 'three'].map(extra).join('');
  const analyze = await analyzeEdits(t, 'analyze.mjs', source);
  const result = await analyze(source + extra('four'), { config: resolveConfig({ maxGroups: 1 }) });
  assert.equal(result.delta.unchanged, 1);
  assert.equal(result.delta.introduced, 1);
  assert.equal(result.droppedGroups, 0);
  assert.equal(result.coverage, 'full');
  assert.equal(result.preVerdicts['staged-declarations'], 1);
  assert.deepEqual(result.groups.map(group => [group.groupId, group.params]), [['g1', ['agent', 'name', 'task']]]);
});

test('Given an unreadable base tree or a base syntax failure, the full staged group still goes to review', async t => {
  const source = base['engine.mjs'] + runner;
  const analyze = await analyzeEdits(t, 'bad.mjs', source + 'function (');
  for (const [options, reason] of [[{}, 'incomplete-base-scan'], [{ baseTreeOid: '1'.repeat(40) }, 'base-read-failed']]) {
    const result = await analyze(source, options);
    assert.equal(result.status, 'analyzed');
    assert.equal(result.delta.status, 'unknown');
    assert.equal(result.delta.reason, reason);
    assert.equal(result.delta.unknown, 1);
    assert.equal(result.groups[0].support, 4);
  }
});

test('Given a new consumer of an unchanged runner, the same cost is still evaluated and can block', async t => {
  const result = await review(t, base, { 'consumer.mjs': runner });
  assert.equal(result.artifact.delta.worsened, 1);
  assert.equal(result.artifact.groups[0].support, 5);
  assert.equal(result.verdict.pass, false);
  assert.match(result.verdict.reasons.join('; '), /confirmed 1 maintainability item/);
});

test('Given synchronized sources, only copies already synchronized in HEAD are excluded; a new identical production consumer still blocks', async t => {
  const source = base['engine.mjs'];
  const files = { 'a.mjs': source, 'b.mjs': source };
  const staged = { 'a.mjs': `// moved\n${source}`, 'b.mjs': `// moved\n${source}` };
  const old = await review(t, files, staged);
  assert.equal(old.verdict.pass, true, old.verdict.reasons.join('; '));
  assert.deepEqual(old.artifact.mirrors, { groups: 1, copies: 1 });
  assert.deepEqual(old.artifact.groups, []);
  const added = await review(t, files, { ...staged, 'c.mjs': staged['a.mjs'] });
  assert.equal(added.verdict.pass, false);
  assert.match(added.verdict.reasons.join('; '), /confirmed 1 maintainability item/);
  assert.equal(added.artifact.groups[0].support, 6);
  assert.deepEqual([...new Set(added.artifact.groups[0].occurrences.map(site => site.path))], ['a.mjs', 'c.mjs']);
});
