import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readJournal, writeJournal } from '../src/infra/review-journal-store.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';
import { BASE_EVIDENCE_WAIVER, completed } from './support/stage-fixtures.mjs';

const kitRoot = path.resolve(import.meta.dirname, '..');
const pipeline = ['ContextScout', 'RiskHunter-correctness', 'FindingVerifier', 'Synthesis'];
const pass = 'REVIEW_RESULT=PASS';
const block = 'REVIEW_RESULT=BLOCK';

// Real staged snapshots, linked responses and journals. Only evidence inputs and native
// task results are controlled: no caller supplies a review mode or delta paths.
async function fixture(t) {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'kit-transition-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  await mkdir(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|OMP_REVIEW_KIT_)/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(parentDir, 'empty-config');
  for (const name of ['JOURNAL', 'OBJECTIONS', 'SESSIONS', 'EVIDENCE_CACHE', 'REUSE_CACHE']) {
    env[`OMP_REVIEW_KIT_${name}_DIR`] = path.join(parentDir, name);
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, windowsHide: true });
  git('init', '-q', '--initial-branch=main');
  async function stage(file, content) {
    await writeFile(path.join(repo, file), content + '\n');
    git('add', '--', file);
  }
  await stage('app.js', 'export const start = () => register();');
  await stage('other.js', 'export const other = 1;');
  async function review({ previous, report = pass, verifier = {}, decisions, disabled = false, incomplete = false, allowedMode } = {}) {
    const calls = [];
    const scope = await captureStagedScope({ repo, env });
    const context = { task_id: 'registration', delivery: 'partial', intent: { status: 'unknown', reason: 'unspecified' },
      ...(previous ? { previous_run_id: previous } : {}) };
    const stageRunner = {
      scoutProtocol: 'completion@1',
      async run(agent, name, task) {
        calls.push({ name, task });
        if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: report }] } } };
        if (name === 'FindingRecheck') return { evidence: completed(agent, { decisions, confirmed_findings: [], confirmed_coverage_gaps: [] }) };
        if (name === 'FindingVerifier') return { evidence: completed(agent, { confirmed_findings: [], confirmed_coverage_gaps: [], ...verifier }) };
        if (name === 'RiskHunter-correctness') return { evidence: completed(agent, { lane: 'correctness', candidates: [], coverage_gaps: [] }) };
        assert.equal(name, 'ContextScout');
        const dir = /The staged snapshot directory is (.+)/u.exec(task)[1].trim();
        const input = file => readFile(path.join(dir, '.review', file), 'utf8');
        const files = (await input('changed-files.txt')).trim().split(/\r?\n/u);
        Object.assign(calls.at(-1), { files, diff: await input('diff.patch'), classes: JSON.parse(await input('file-classes.json')) });
        return { evidence: completed(agent, { change_goal: 'Register on startup', invariants: ['The application is registered once.'],
          test_harness: 'present', changed_paths: files, reviewed_paths: files, relevant_consumers: [],
          completion: { completed_paths: incomplete ? [] : files, unresolved: [] } }) };
      },
    };
    const result = await runNativeReview({ repo, parentDir, kitRoot, stageRunner, allowedMode,
      env: disabled ? { ...env, OMP_REVIEW_KIT_FIX_ROUND: 'off' } : env,
      preparedContext: { scope, context, id: previous ?? 'initial', contextDigest: previous ?? 'initial' },
      loadEvidence: async () => ({ status: 'waived', waiver: BASE_EVIDENCE_WAIVER.waiver }),
      loadStaged: async () => ({ status: 'absent', provenance: 'staged' }),
    });
    return { ...result, calls };
  }
  async function save(runId, response) {
    (await prepareResponse({ repo, env, runId, response, reportPath: `${runId}.md` })).publish();
  }
  return { stage, review, save, journalRoot: env.OMP_REVIEW_KIT_JOURNAL_DIR };
}

async function correction(t) {
  const fx = await fixture(t);
  const first = await fx.review({ report: block, verifier: { confirmed_findings: [{ title: 'Missing argument', file_path: 'app.js',
    trigger_scenario: 'Startup', observed_behavior: 'register receives no application' }] } });
  assert.deepEqual(first.calls.map(call => call.name), pipeline);
  assert.equal(first.verdict.pass, false);
  assert.equal(first.response.blockers.length, 1);
  await fx.save('blocked', first.response);
  await fx.stage('app.js', 'export const start = () => register(app);');
  const verifier = { prior_checks: [{ finding_id: first.response.blockers[0].id, status: 'fixed', evidence: 'app.js:1 passes app' }] };
  return { ...fx, linked: options => fx.review({ previous: 'blocked', verifier, ...options }) };
}

test('Given authorization for a delta only, disabling it cannot start a full review', async t => {
  const { linked } = await correction(t);
  await assert.rejects(linked({ allowedMode: 'fix', disabled: true }), /REVIEW_SCOPE_CHANGED/);
  assert.equal((await linked({ allowedMode: 'fix' })).response.fixRoundScope.mode, 'fix');
});

function checkHandoff(run) {
  assert.equal(run.verdict.pass, false);
  assert.equal(run.verdict.blockKind, 'full-review-required');
  assert.equal(run.response.verdict, 'BLOCK');
  assert.deepEqual(run.response.actions, ['FULL_REVIEW']);
  assert.deepEqual(run.response.unresolved, []);
  assert.deepEqual(run.response.blockers, []);
  assert.equal(run.response.noProgress, 0);
  assert.equal(run.response.fixRoundScope.mode, 'fix');
  assert.equal(run.response.fixRoundScope.requiresFullReview, true);
  assert.deepEqual(run.text.match(/^REVIEW_RESULT=.*$/gmu), [block]);
  assert.ok(run.text.trimEnd().endsWith(block));
}

for (const report of [pass, block]) {
  test(`Native delta with ${report}: one clean handoff, zero calls on replay, full control on the same tree`, async t => {
    const { linked, review, save, journalRoot } = await correction(t);
    const fix = await linked({ report });
    assert.deepEqual(fix.calls.map(call => call.name), pipeline);
    const scout = fix.calls[0];
    assert.deepEqual(scout.files, ['app.js']);
    assert.deepEqual(scout.classes.files.map(file => file.path), ['app.js']);
    assert.match(scout.diff, /^-export const start = \(\) => register\(\);/mu);
    assert.doesNotMatch(scout.diff, /other\.js/u);
    assert.match(fix.calls.at(-1).task, /FIX ROUND[^\n]*never PASS[^\n]*REVIEW_RESULT=BLOCK/u);
    for (const call of fix.calls) {
      assert.match(call.task, /FIX ROUND/u, call.name);
      assert.doesNotMatch(call.task, /complete staged diff/iu, call.name);
    }
    checkHandoff(fix);
    assert.equal(fix.journal.hit, false);
    const replay = await linked({ report });
    assert.deepEqual(replay.calls, []);
    assert.equal(replay.journal.hit, true);
    assert.equal(replay.journal.key, fix.journal.key);
    checkHandoff(replay);
    const stored = await readJournal(journalRoot, fix.journal.key);
    if (report === pass) stored.text = stored.text.replace(/REVIEW_RESULT=BLOCK\s*$/u, pass);
    else stored.response.actions.push('RESUME');
    await writeJournal(journalRoot, fix.journal.key, stored);
    const repaired = await linked({ report });
    assert.equal(repaired.journal.hit, false, 'a stale report or ambiguous transition must not replay');
    assert.deepEqual(repaired.calls.map(call => call.name), ['Synthesis']);
    checkHandoff(repaired);
    const disabled = await linked({ disabled: true });
    assert.notEqual(disabled.journal.key, fix.journal.key);
    assert.equal(disabled.fixRoundEligibility.reason, 'disabled');
    assert.deepEqual(disabled.calls.map(call => call.name), pipeline);
    assert.equal(disabled.verdict.pass, true);
    assert.deepEqual(disabled.calls[0].files, ['app.js', 'other.js']);
    assert.doesNotMatch(disabled.calls.at(-1).task, /FIX ROUND/u);
    await save('handoff', fix.response);
    const full = await review({ previous: 'handoff' });
    assert.deepEqual(full.calls.map(call => call.name), pipeline);
    assert.equal(full.journal.hit, false);
    assert.equal(full.response.fixRoundScope ?? null, null);
    assert.deepEqual(full.calls[0].files, ['app.js', 'other.js']);
    assert.equal(full.verdict.pass, true);
    assert.deepEqual(full.text.match(/^REVIEW_RESULT=.*$/gmu), [pass]);
  });
}

test('An incomplete strict Scout does not turn a synthesis PASS into a clean handoff', async t => {
  const { linked } = await correction(t);
  const fix = await linked({ incomplete: true });
  assert.deepEqual(fix.calls.map(call => call.name), pipeline);
  assert.equal(fix.stages.find(stage => stage.agent === 'review-context-scout').structuredStatus, 'incomplete');
  assert.equal(fix.verdict.pass, false);
  assert.equal(fix.response.fixRoundScope.requiresFullReview, false);
  assert.ok(!fix.response.actions.includes('FULL_REVIEW'));
  assert.ok(fix.response.unresolved.length > 0);
});

test('A conflicting answer for report-1 in either order cannot settle both claims, even with report-2 rejected', async t => {
  const report = '### Confirmed findings\n- **R1**: missing registration\n- **R2**: duplicate invocation\n\nREVIEW_RESULT=BLOCK';
  const decision = (candidate_id, disposition) => ({ candidate_id, disposition, triage: 'stale_record',
    reason: 'Checked registration', evidence: 'app.js:1' });
  const rejected = decision('report-1', 'rejected');
  const unknown = decision('report-1', 'not_proven');
  const other = decision('report-2', 'rejected');
  for (const decisions of [[rejected, other], [rejected, unknown, other], [unknown, rejected, other]]) {
    const { review } = await fixture(t);
    const result = await review({ report, decisions });
    assert.deepEqual(result.calls.map(call => call.name), [...pipeline, 'FindingRecheck']);
    assert.equal(result.verdict.pass, decisions.length === 2, JSON.stringify(decisions));
  }
});
