// Offline counterfactuals, not timings or acceptance evidence for a live model.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_UNIT } from '../src/domain/diff-budget.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';
import { runStagePipeline } from '../src/native/stage-pipeline.mjs';
import { hunterTask, scoutTask } from '../src/native/stage-tasks.mjs';
import { completed, seedEvidenceWaiver } from './support/stage-fixtures.mjs';

const baseline = JSON.parse(await readFile(new URL('./fixtures/round-baseline.json', import.meta.url), 'utf8'));
const finished = baseline.attempts.filter(a => a.durationMs !== null);
const fresh = agent => finished.flatMap(a => a.stages.filter(s => !s.reused && s.agent === agent));
const total = (rows, key) => rows.reduce((sum, row) => sum + row[key], 0);
const inputFor = changedPaths => ({ context: { snapshot: { changedPaths, dir: '/snapshot', diffHash: 'fixture' },
  repo: '/repo', profile: 'full', lanes: ['correctness'] } });

// Both arms start with exactly the same published BLOCK and staged tree. Only
// the arm taking a clean transfer may request a second review of that tree.
test('E1: Given eligible corrections, when choosing full up front, then recheck the prior and catch a new delta defect', async t => {
  const fixes = finished.filter(a => a.mode === 'fix');
  assert.deepEqual([fixes.length, fixes.filter(a => a.requiresFullReview).length, total(fixes, 'durationMs')], [8, 3, 8656182]);
  const parentDir = await mkdtemp(path.join(tmpdir(), 'kit-e1-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  await seedEvidenceWaiver(repo);
  git('add', 'evidence');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.org', 'commit', '-qm', 'fixture');
  const env = { ...process.env };
  for (const name of ['OBJECTIONS','RUNS','SESSIONS','CONTEXT','REPORTS','REUSE_CACHE']) env[`OMP_REVIEW_KIT_${name}_DIR`] = path.join(parentDir, name);
  const author = { task_id: 'pair', delivery: 'partial', intent: { status: 'unknown', reason: 'control' } };
  await writeFile(path.join(repo, 'caller.js'), 'export const start = () => boot();\n');
  async function stage(body) {
    await writeFile(path.join(repo, 'app.js'), `export const boot = () => ${body};\n`);
    git('add', 'app.js', 'caller.js');
    return captureStagedScope({ repo, env });
  }
  let prior;
  async function run(scope, id, parent, direct = false) {
    const calls = [];
    const stageRunner = { async run(agent, name, task) {
      calls.push(name);
      if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
      if (name === 'FindingVerifier') {
        const dir = /The staged snapshot directory is (.+)/.exec(task)[1].trim();
        const body = await readFile(path.join(dir, 'app.js'), 'utf8');
        const title = body.includes('broken()') ? 'bad boot' : body.includes('null') ? 'null handle' : null;
        const prior_checks = parent === 'seed' ? [{ finding_id: prior, status: 'fixed', evidence: 'app.js:1 removed broken call' }] : [];
        if (parent === 'seed') assert.ok(task.includes(prior));
        return { evidence: completed(agent, { prior_checks, confirmed_findings: title ? [{ title, file_path: 'app.js', trigger_scenario: 'boot', observed_behavior: title }] : [] }) };
      }
      if (name.startsWith('RiskHunter-')) return { evidence: completed(agent, { lane: name.slice('RiskHunter-'.length), candidates: [] }) };
      if (name === 'ContextScout') {
        const dir = /The staged snapshot directory is (.+)/.exec(task)[1].trim();
        const paths = (await readFile(path.join(dir, '.review', 'changed-files.txt'), 'utf8')).trim().split(/\r?\n/);
        assert.deepEqual(paths, id.startsWith('delta-') ? ['app.js'] : ['app.js', 'caller.js']);
        return { evidence: completed(agent, { test_harness: 'present', relevant_consumers: ['caller.js'], reviewed_paths: paths }) };
      }
      return { evidence: completed(agent, { candidates: [] }) };
    } };
    const review = await runNativeReview({ repo, parentDir, kitRoot: path.resolve(import.meta.dirname, '..'), stageRunner,
      env: { ...env, OMP_REVIEW_KIT_JOURNAL_DIR: path.join(parentDir, id), OMP_REVIEW_KIT_FIX_ROUND: direct ? 'off' : 'on' },
      preparedContext: { scope, context: { ...author, previous_run_id: parent }, id, contextDigest: id } });
    for (const role of ['ContextScout', 'RiskHunter-correctness', 'FindingVerifier', 'Synthesis']) assert.ok(calls.includes(role), role);
    return { ...review, calls };
  }
  const publish = async (runId, response) => (await prepareResponse({ repo, env, runId, response, reportPath: 'fixture.md' })).publish();
  const first = await run(await stage('broken()'), 'seed');
  assert.deepEqual(first.response.unresolved, []);
  prior = first.response.blockers[0].id;
  await publish('seed', first.response);
  for (const body of ['null', 'true']) {
    const scope = await stage(body);
    const delta = await run(scope, `delta-${body}`, 'seed');
    const full = await run(scope, `direct-${body}`, 'seed', true);
    assert.deepEqual(delta.response.fixRoundScope.paths, ['app.js']);
    assert.equal(full.response.fixRoundScope, null);
    assert.equal(delta.verdict.pass, false);
    assert.equal(full.verdict.pass, body === 'true', full.verdict.reasons.join('; '));
    assert.equal(delta.calls.length, full.calls.length);
    if (body === 'null') {
      assert.deepEqual(delta.response.blockers.map(b => b.id), full.response.blockers.map(b => b.id));
      assert.equal(full.response.blockers.length, 1);
      assert.notEqual(full.response.blockers[0].id, prior);
    } else {
      assert.equal(delta.response.fixRoundScope.requiresFullReview, true);
      await publish('handoff', delta.response);
      const final = await run(scope, 'after', 'handoff');
      assert.equal(final.verdict.pass, true);
      assert.deepEqual(final.calls, full.calls);
      t.diagnostic(`clean runner calls: ${delta.calls.length + final.calls.length} vs ${full.calls.length}`);
    }
  }
});

test('E2: Given scoped leads, when avoiding a second lookup, then still open changed config, producer and hidden caller', async () => {
  const hunters = fresh('review-risk-hunter');
  assert.deepEqual([hunters.length, hunters.filter(s => s.timedOut).length, total(hunters, 'spentMs')], [19, 4, 36695534]);
  for (const active of ['hidden', 'main']) {
    const snapshot = { 'writer.json': { emits: 2 }, 'config.json': { active }, 'main.json': { accepts: 2 }, 'hidden.json': { accepts: 1 } };
    const input = inputFor(['writer.json', 'config.json']);
    const plain = hunterTask({ input, scout: { relevant_consumers: ['main.json'] }, lane: 'correctness', budget: 15 });
    const hints = { writer: 'writer.json', negative: { key: 'legacy', scope: ['main.json'] } };
    for (const task of [plain, `${plain}\nLeads: ${JSON.stringify(hints)}`]) {
      assert.ok(!task.includes('hidden.json'));
      const visits = [], queries = [];
      const open = file => { visits.push(file); return snapshot[file]; };
      const lookup = (scope, key) => { queries.push(key); return scope.find(file => Object.hasOwn(snapshot[file], key)); };
      const runner = { async run(agent, name, text) {
        if (name === 'Verifier') {
          const target = open('config.json').active;
          return { evidence: completed(agent, { conflict: open('writer.json').emits !== open(`${target}.json`).accepts }) };
        }
        const leads = JSON.parse(text.match(/^Leads: (.+)$/m)?.[1] ?? 'null');
        const writer = leads?.writer ?? lookup(Object.keys(snapshot), 'emits');
        const target = `${open('config.json').active}.json`;
        const version = open(writer).emits;
        const negative = leads?.negative;
        if (negative?.key !== 'legacy' || !negative.scope.includes('main.json')) assert.equal(lookup(['main.json'], 'legacy'), undefined);
        return { evidence: completed(agent, { conflict: version !== open(target).accepts }) };
      } };
      const { stages } = await runStagePipeline({ runner, steps: [
        { id: 'hunt', agent: 'review-risk-hunter', name: 'Hunter', task },
        { id: 'verify', agent: 'review-finding-verifier', name: 'Verifier', task: 'Check the active consumer independently' },
      ] });
      assert.deepEqual(stages.map(s => s.data.conflict), [active === 'hidden', active === 'hidden']);
      assert.deepEqual(visits, [...Array(2)].flatMap(() => ['config.json', 'writer.json', `${active}.json`]));
      assert.equal(queries.length, task === plain ? 2 : 0);
    }
  }
});

test('E3: Given frozen Scout outputs, when factoring the path prefix, then retain schema errors and all missing obligations', async t => {
  const scouts = fresh('review-context-scout');
  assert.deepEqual(['invalid', 'incomplete', 'valid'].map(k => scouts.filter(s => s.structure === k).length), [2, 9, 7]);
  const prefix = 'src/payments/transfers/';
  const names = ['deleted.js', 'to.js', 'mirror.js', 'caller.js', 'writer.js', 'guide.md'];
  const paths = names.map(name => prefix + name);
  const original = scoutTask(inputFor(paths));
  const compact = original.replace(paths.map(p => `- ${p}`).join('\n'), JSON.stringify({ prefix, names }));
  assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(original));
  t.diagnostic(`path table bytes removed: ${Buffer.byteLength(original) - Buffer.byteLength(compact)}`);
  const good = { changed_paths: paths, completion: { completed_paths: paths, unresolved: [] },
    invariants: ['no other callers in inspected module'], test_harness: 'absent', change_goal: 'replace transport' };
  const frozen = [good, { ...good, test_harness: '?' }, { ...good, completion: { ...good.completion, unresolved: ['failed search'] } },
    { ...good, changed_paths: [...paths.slice(1), paths[1]] }, { ...good, change_goal: ' ' }, null];
  for (const task of [original, compact]) {
    const statuses = [];
    for (const data of frozen) {
      const runner = { async run(agent, name, text) {
        const table = text.split('Changed paths:\n')[1].split('\n\n')[0];
        const group = table.startsWith('{') ? JSON.parse(table) : null;
        assert.deepEqual(group ? group.names.map(n => group.prefix + n) : table.split('\n').map(s => s.slice(2)), paths);
        const evidence = completed(agent, structuredClone(data));
        if (!data) evidence.structuredStatus = 'invalid'; // upstream schema rejection, not inferred from text
        return { evidence };
      } };
      const result = await runStagePipeline({ runner, steps: [{ id: 'scout', agent: 'review-context-scout', name: 'Scout', requiredPaths: paths, task }] });
      statuses.push(result.stages[0].structuredStatus);
    }
    assert.deepEqual(statuses, ['valid', 'incomplete', 'incomplete', 'incomplete', 'incomplete', 'invalid']);
  }
});

test('E4: Given a layer-wise split of six contracts, when reviewing each part separately, then account for every part and identify severed checks', async () => {
  assert.deepEqual([baseline.deliveries.length, baseline.deliveries.filter(d => d.state === 'COMMITTED').length,
    finished.length, baseline.attempts.length, total(finished, 'durationMs')], [2, 1, 20, 21, 61508310]);
  const pairs = Array.from({ length: 6 }, (_, i) => [`producer/${i}.js`, `reader/${i}.js`]);
  const paths = pairs.flat();
  const contracts = new Map(pairs.flatMap(([writer, reader], i) => [[writer, 2], [reader, i === 5 ? 1 : 2]]));
  // Freeze the old path-prefix split as a counterexample: it packed every producer before the
  // readers, severing the last two producer/reader pairs and hiding the only real conflict.
  const producers = pairs.map(([writer]) => writer);
  const readers = pairs.map(([, reader]) => reader);
  const layerSplit = [
    [...producers, ...readers.slice(0, DEFAULT_UNIT.paths - producers.length)],
    readers.slice(DEFAULT_UNIT.paths - producers.length),
  ];
  for (const [parts, expected] of [[[paths], [1, 6, 1]], [layerSplit, [2, 4, 0]],
    [[paths.slice(0, 6), paths.slice(6)], [2, 6, 1]]]) {
    assert.deepEqual(parts.flat().sort(), [...paths].sort());
    let runs = 0;
    let mismatches = 0;
    const checked = new Set();
    for (const part of parts) {
      const runner = { async run(agent, name, task) {
        runs++;
        const scope = JSON.parse(task);
        const together = pairs.filter(pair => pair.every(p => scope.includes(p)));
        const conflicts = together.filter(([writer, reader]) => contracts.get(writer) !== contracts.get(reader));
        return { evidence: completed(agent, { together: together.map(pair => pair[0]), conflicts }) };
      } };
      const { stages } = await runStagePipeline({ runner, steps: [{ id: 'cross', agent: 'review-risk-hunter', name: 'Pair check', task: JSON.stringify(part) }] });
      stages[0].data.together.forEach(writer => checked.add(writer));
      mismatches += stages[0].data.conflicts.length;
    }
    assert.deepEqual([runs, checked.size, mismatches], expected);
  }
});
