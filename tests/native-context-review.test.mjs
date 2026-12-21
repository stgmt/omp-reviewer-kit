import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { requestCommitContext, submitCommitContext } from '../src/application/commit-context.mjs';
import { repoReportsDir } from '../src/infra/filesystem-report-store-adapter.mjs';
import { readRunRecord, readRunRecords } from '../src/infra/review-run-store.mjs';
import { main as nativeHost } from '../src/native/native-host.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { createRunRecorder } from '../src/native/review-telemetry.mjs';
import { captureStagedScope } from '../src/native/snapshot.mjs';
import { copyReviewLauncher } from './support/launcher-context-fixture.mjs';
import { completed } from './support/stage-fixtures.mjs';

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const git = (...args) => {
  const [repo, env, ...rest] = args;
  return execFileSync('git', rest, { cwd: repo, env, windowsHide: true });
};

function context(...checks) {
  return { delivery: 'partial', intent: { status: 'known', checks: checks.map(text => ({ kind: 'requirement', text, source: 'Task acceptance case' })) } };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'review-context-proof-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|OMP_REVIEW_KIT_)/i.test(key))),
    OMP_REVIEW_KIT_CONTEXT_DIR: path.join(root, 'context'),
    OMP_REVIEW_KIT_REPORTS_DIR: path.join(root, 'reports'),
    OMP_REVIEW_KIT_JOURNAL_DIR: path.join(root, 'journal'),
    OMP_REVIEW_KIT_RUNS_DIR: path.join(root, 'runs'),
    OMP_REVIEW_KIT_MAINTAINABILITY: 'off', OMP_REVIEW_KIT_REUSE: 'off',
    OMP_REVIEW_KIT_COMPAT: 'off', OMP_REVIEW_KIT_CONTRACT: 'off',
  };
  git(repo, env, 'init', '-q');
  await writeFile(path.join(repo, 'value.mjs'), 'export const limit = 3;\n');
  git(repo, env, 'add', 'value.mjs');
  const scope = await captureStagedScope({ repo, env });
  const { id } = await requestCommitContext({ scope, env });
  const attach = text => submitCommitContext({ repo, id, context: context(text), env });
  return { root, repo, kitRoot, env, parentDir: root, attach };
}

function reviewWith(observation = []) {
  return input => runNativeReview({
    ...input,
    stageRunner: { scoutProtocol: 'completion@1', async run(agent, _name, task) {
      if (agent === 'reviewer-kit') {
        assert.doesNotMatch(task, /intent_checks|The staged limit is/);
        return {
          result: { exitCode: 0, aborted: false, extractedToolData: {yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }]} },
        };
      }
      if (agent === 'review-finding-verifier') {
        assert.ok(task.includes(input.preparedContext.context.intent.checks[0].text));
        return { evidence: completed(agent, { decisions: [], confirmed_findings: [], confirmed_coverage_gaps: [], intent_checks: observation }) };
      }
      if (agent === 'review-context-scout') {
        const paths = input.preparedContext.scope.paths;
        return { evidence: completed(agent, {
          change_goal: 'Publish staged exports', changed_paths: paths, reviewed_paths: paths,
          invariants: ['The staged module exposes a constant'], test_harness: 'absent', coverage_map: [], relevant_consumers: [],
          completion: { scope_id: 'context', completed_paths: paths, unresolved: [] },
        }) };
      }
      return { evidence: completed(agent, { lane: 'correctness', candidates: [], coverage_gaps: [] }) };
    } },
  });
}

test('A changed task on the same staged bytes cannot reuse the old review; unsupported checks stay unproven', async t => {
  const fx = await fixture(t);
  const first = await fx.attach('The staged limit is three');
  const checked = await reviewWith([{ id: 'C1', status: 'met', evidence: { path: 'value.mjs', line: 1 } }])({ ...fx, preparedContext: first });
  assert.equal(checked.verdict.pass, true, checked.verdict.reasons.join('; '));
  assert.match(checked.text, /limit is three — supported by snapshot \(value\.mjs:1\)/);
  const second = await fx.attach('The staged limit is five');
  const replaced = await reviewWith()({ ...fx, preparedContext: second });
  assert.equal(replaced.journal.hit, false);
  assert.match(replaced.text, /limit is five — not proven/);
  assert.match(replaced.text, /REVIEW_RESULT=PASS$/);
  assert.doesNotMatch(replaced.text, /limit is three/);
});

test('Only real lines in frozen text can support an advisory task result', async t => {
  const fx = await fixture(t);
  const { repo, env } = fx;
  await writeFile(path.join(repo, 'binary.dat'), Buffer.from([0, 2, 10]));
  await writeFile(path.join(repo, 'empty.txt'), '');
  git(repo, env, 'add', 'binary.dat', 'empty.txt');
  const blob = git(repo, env, 'hash-object', '-w', 'value.mjs').toString().trim();
  await mkdir(path.join(repo, 'src'));
  await writeFile(path.join(repo, 'src', 'nested.mjs'), 'export const limit = 3;\nexport const mode = "same";');
  git(repo, env, 'add', 'src/nested.mjs');
  git(repo, env, 'update-index', '--add', '--cacheinfo', `120000,${blob},link.mjs`);
  const scope = await captureStagedScope(fx);
  const { id } = await requestCommitContext({ scope, env });
  // Only the working tree has the second line or the extra file.
  await writeFile(path.join(repo, 'value.mjs'), 'export const limit = 3;\nexport const extra = 4;\n');
  await writeFile(path.join(repo, 'worktree-only.mjs'), 'export const limit = 5;\n');
  const cases = [
    ['Usable citation', 'met', { path: 'value.mjs', line: 1 }],
    ['Usable nested citation', 'met', { path: 'src/nested.mjs', line: 2 }],
    ['Usable counterexample', 'conflict', { path: 'value.mjs', line: 1 }],
    ['Unsupported prose', 'met', 'The author confirmed it'],
    ['Unstaged file', 'met', { path: 'worktree-only.mjs', line: 1 }],
    ['Unstaged line', 'conflict', { path: 'value.mjs', line: 2 }],
    ['Generated input', 'met', { path: '.review/diff.patch', line: 1 }],
    ['Outside tree', 'met', { path: '../value.mjs', line: 1 }],
    ['Symbolic link', 'met', { path: 'link.mjs', line: 1 }],
    ['Binary file', 'met', { path: 'binary.dat', line: 1 }],
    ['Empty file', 'met', { path: 'empty.txt', line: 1 }],
  ];
  const preparedContext = await submitCommitContext({ repo, id, env, context: context(...cases.map(([text]) => text)) });
  const review = await reviewWith(cases.map(([, status, evidence], i) => ({ id: `C${i + 1}`, status, evidence })))({ ...fx, preparedContext });
  assert.match(review.text, /Usable citation — supported by snapshot \(value\.mjs:1\)/);
  assert.match(review.text, /Usable nested citation — supported by snapshot \(src\/nested\.mjs:2\)/);
  assert.match(review.text, /Usable counterexample — contradicted by snapshot \(value\.mjs:1\)/);
  for (const [text] of cases.slice(3)) assert.match(review.text, new RegExp(`${text} — not proven\\.`));
  assert.equal(review.verdict.pass, true, 'advisory findings do not amend the code-review verdict');
});

for (const drift of ['attachment', 'HEAD', 'index']) {
  test(`Changing the ${drift} during final audit I/O never publishes PASS`, async t => {
    const fx = await fixture(t);
    const attached = await fx.attach('The staged limit is three');
    let runReview = reviewWith();
    if (drift === 'attachment') {
      const seeded = await runReview({ ...fx, preparedContext: attached });
      assert.equal(seeded.verdict.pass, true, seeded.verdict.reasons.join('; '));
      runReview = async input => {
        const result = await runNativeReview({ ...input, stageRunner: {
          scoutProtocol: 'completion@1', run: () => assert.fail('journal replay must not start a stage'),
        } });
        assert.equal(result.journal.hit, true, 'stale admission must also be refused on journal reuse');
        return result;
      };
    }
    const recorder = createRunRecorder({
      repo: fx.repo, env: fx.env,
      prune: async () => {
        if (drift === 'attachment') {
          await fx.attach('The limit needs another review');
        } else if (drift === 'HEAD') {
          const oid = git(fx.repo, fx.env, '-c', 'user.name=Context test', '-c', 'user.email=test@example.invalid',
            'commit-tree', attached.scope.treeOid, '-m', 'advance HEAD without changing the index').toString().trim();
          git(fx.repo, fx.env, 'update-ref', 'HEAD', oid);
        } else {
          await writeFile(path.join(fx.repo, 'value.mjs'), 'export const limit = 5;\n');
          git(fx.repo, fx.env, 'add', 'value.mjs');
        }
      },
    });
    const output = [];
    const sink = { write: text => output.push(text) };
    const code = await nativeHost([fx.repo, attached.id, attached.requestDigest, attached.contextDigest], {
      env: fx.env, stderr: sink, stdout: sink, recorder, runReview,
    });
    assert.equal(code, 1, output.join(''));
    assert.match(output.join(''), /^review: CONTEXT_CHANGED /m);
    assert.doesNotMatch(output.join(''), /^(?:review: PASS|REVIEW_RESULT=PASS)$/m);
    assert.deepEqual(await readdir(repoReportsDir(fx.repo, { env: fx.env })), []);
    const record = await readRunRecord(recorder.path);
    assert.equal(record.state, 'failed');
    assert.equal(record.reportPath, null);
  });
}

test('A prepared review cannot fall back to a successful empty-diff skip', async t => {
  const fx = await fixture(t);
  const attached = await fx.attach('The staged limit is three');
  const output = [];
  const code = await nativeHost([fx.repo, attached.id, attached.requestDigest, attached.contextDigest], {
    env: fx.env, stderr: { write: text => output.push(text) }, runReview: async () => ({ staged: false }),
  });
  assert.equal(code, 1, output.join(''));
  assert.match(output.join(''), /^review: CONTEXT_CHANGED /m);
  assert.doesNotMatch(output.join(''), /^review: SKIPPED/m);
});

test('Failure to write the terminal audit record does not change a fresh admission', async t => {
  const fx = await fixture(t);
  const attached = await fx.attach('The staged limit is three');
  const recorder = createRunRecorder({
    repo: fx.repo, env: fx.env,
    prepareWrite: async () => { throw new Error('test disk write refused'); },
  });
  const output = [];
  const sink = { write: text => output.push(text) };
  const code = await nativeHost([fx.repo, attached.id, attached.requestDigest, attached.contextDigest], {
    env: fx.env, stderr: sink, stdout: sink, recorder, runReview: reviewWith(),
  });
  assert.equal(code, 0, output.join(''));
  assert.match(output.join(''), /^review: PASS$/m);
  assert.match(output.join(''), /^review: run record not written \(write: test disk write refused\)$/m);
});

test('Failure to prune older records does not hide a successful terminal record', async t => {
  const fx = await fixture(t);
  const attached = await fx.attach('The staged limit is three');
  const recorder = createRunRecorder({
    repo: fx.repo, env: fx.env,
    prune: async () => { throw new Error('test retention refused'); },
  });
  const output = [];
  const sink = { write: text => output.push(text) };
  const code = await nativeHost([fx.repo, attached.id, attached.requestDigest, attached.contextDigest], {
    env: fx.env, stderr: sink, stdout: sink, recorder, runReview: reviewWith(),
  });
  assert.equal(code, 0, output.join(''));
  assert.equal((await readRunRecord(recorder.path)).state, 'passed');
  assert.doesNotMatch(output.join(''), /^review: run record not written/m);
});

test('Direct review from a subdirectory keeps the relative effective index through terminal admission', async t => {
  const fx = await fixture(t);
  const { repo, env } = fx;
  const sub = path.join(repo, 'sub');
  await mkdir(sub);
  await writeFile(path.join(sub, 'selected.mjs'), 'export const selected = true;\n');
  const index = 'alternate index';
  const alternate = { ...env, GIT_INDEX_FILE: path.join(repo, index) };
  git(repo, alternate, 'add', 'sub/selected.mjs');
  const scope = await captureStagedScope({ repo, env: alternate });
  assert.deepEqual(scope.paths, ['sub/selected.mjs']);
  const { id } = await requestCommitContext({ scope, env });
  const preparedContext = await submitCommitContext({ repo, id, env, context: context('Only the alternate index is reviewed') });
  // Freeze the journal fingerprint for both processes. Only the package manifest
  // is installed: a cache miss must never be able to start a model.
  const kit = path.join(fx.root, 'kit');
  await copyReviewLauncher(kit);
  await cp(path.join(kitRoot, 'agents'), path.join(kit, 'agents'), { recursive: true });
  const library = path.join('node_modules', '@oh-my-pi', 'pi-coding-agent');
  await mkdir(path.join(kit, library), { recursive: true });
  await copyFile(path.join(kitRoot, library, 'package.json'), path.join(kit, library, 'package.json'));
  const staged = await reviewWith()({ ...fx, kitRoot: kit, env: alternate, preparedContext });
  assert.equal(staged.verdict.pass, true, staged.verdict.reasons.join('; '));
  for (const metadata of [{}, { GIT_DIR: '../.git', GIT_WORK_TREE: '..' }]) {
    const result = spawnSync(process.execPath, [path.join(kit, 'scripts', 'run-review.mjs')], {
      cwd: sub, encoding: 'utf8', windowsHide: true,
      env: {
        ...env, ...metadata, OMP_REVIEW_KIT_BUN: process.execPath, GIT_INDEX_FILE: index,
        OMP_REVIEW_KIT_CONTEXT_DIR: path.relative(sub, env.OMP_REVIEW_KIT_CONTEXT_DIR),
      },
    });
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, output);
    const runId = output.match(/^review: run (\S+) started$/m)?.[1];
    assert.ok(runId, output);
    assert.equal(output.match(/^review: result (\S+)$/m)?.[1], runId);
    assert.match(output, /^review: journal hit /m);
    assert.match(output, /^review: PASS$/m);
    const report = output.match(/^review: report (.+)$/m)?.[1];
    assert.ok(report, output);
    assert.match(await readFile(report, 'utf8'), /^# reviewer-kit review: PASS$/m);
  }
  const records = await readRunRecords({ env });
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.state, 'passed');
    assert.equal(record.journalHit, true);
    assert.equal(record.treeOid, scope.treeOid);
  }
});
