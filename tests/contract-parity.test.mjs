// Deterministic contract checks that must not wait for a model round: commands named in the
// documents must be commands the launcher accepts, blocker statuses the host produces must be
// classified by the delta, and the model-free dry run must refuse what the gate refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const VERBS = new Set(['commit', 'continue', 'resume', 'status', 'plan', 'close', 'follow', 'result', 'dispute',
  'prepare', 'preflight', 'requirements', 'evidence', 'preview-coverage', 'analytics']);

test('Given every author invocation named in the docs, When extracted, Then each starts with an accepted verb', () => {
  const files = ['README.md', 'skills/using-reviewer-kit/SKILL.md', 'AGENTS.md', 'src/domain/review-instructions.mjs'];
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const match of text.matchAll(/run-review\.mjs\s+(\[--repo <root>\]\s+)?([a-z][a-z-]+)/gu)) {
      checked += 1;
      assert.ok(VERBS.has(match[2]), `${file}: documented command "${match[2]}" is not a launcher verb`);
    }
    // `result` returns the stored answer; only status and resume accept --all.
    assert.doesNotMatch(text, /result\s+<runId>\s+--all/u, `${file}: result takes no --all flag`);
  }
  assert.ok(checked >= 5, 'the scan saw the documented commands');
});

test('Given a blocker with each status the host can produce, When the delta is built, Then every non-fixed status is either listed or counted as unchanged', async () => {
  const { shortResult } = await import('../src/application/author-delivery.mjs');
  const statuses = ['new', 'new_scope', 'introduced_by_fix', 'missed_previous_round', 'disputed', 'still_present'];
  const blockers = statuses.map((status, index) => ({ id: `F-${index}`, rule: 'finding', status, paths: ['src/a.mjs'], line: index + 1,
    expected: 'ok', observed: 'bad', closingCheck: 'fix' }));
  const record = { id: 'D-' + 'b'.repeat(32), state: 'NEEDS_FIX', runId: 'run' };
  const response = { round: 2, verdict: 'BLOCK', actions: ['FIX_CODE'], blockers,
    history: [{ id: 'F-old', status: 'fixed' }], pendingRechecks: [], unresolved: [], late: [] };
  const delta = shortResult(record, response);
  const listed = new Set(delta.findings.flatMap(item => item.ids ?? [item.id]));
  for (const blocker of blockers) {
    if (blocker.status === 'still_present') assert.equal(listed.has(blocker.id), false, 'unchanged wording is not repeated');
    else assert.ok(listed.has(blocker.id), `status ${blocker.status} must be listed in the delta`);
  }
  assert.equal(delta.unchangedGroups, 1);
  assert.equal(delta.findingCount ?? delta.groups, statuses.length - 1);
});

function repoWithHead(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-repo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  mkdirSync(path.join(dir, 'evidence'));
  return { dir, git };
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const records = '## Run\nBehavior: internal-test\n{"scenario":"cold","unit":"calls","test_name":"T","outcome":"PASS","assertions":{"writes":0}}\n';

test('Given the same manifest bytes, When the gate and the dry run judge them, Then both refuse the same invalid cases and accept the same valid one', async t => {
  const { dir, git } = repoWithHead(t);
  const { loadBaseEvidence } = await import('../src/native/evidence/manifest.mjs');
  const { checkEvidence } = await import('../src/application/evidence-check.mjs');
  const { prepareResponse } = await import('../src/infra/review-session.mjs');
  const runs = mkdtempSync(path.join(tmpdir(), 'parity-runs-'));
  t.after(() => rmSync(runs, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const env = { ...process.env, OMP_REVIEW_KIT_RUNS_DIR: runs, OMP_REVIEW_KIT_SESSIONS_DIR: path.join(runs, 'sessions') };
  const obligation = { rule: 'evidence', paths: ['tests/a.test.mjs'], line: 3, symbol: 'writes', expected: '0', disposition: 'not_proven',
    measurement: { recordId: 'E-run-1', scenario: 'cold', field: 'writes', unit: 'calls', valueType: 'number', testName: 'T', behavior: 'internal-test' } };
  (await prepareResponse({ repo: dir, env, runId: 'parity', reportPath: null, response: {
    headOid: null, treeOid: null, taskId: 't', round: 1, verdict: 'BLOCK', verdictClass: 'FINDINGS', blockers: [obligation],
    history: [], pendingRechecks: [], unresolved: [], assertions: { entries: [] }, late: [] } })).publish();
  let index = 0;
  for (const [name, manifest, expectOk] of [
    ['valid', { schema: 'review-evidence@1', scope: ['tests/**'], records: 'records.md', sha256: sha(records), source: 'human' }, true],
    ['schema', { schema: 'review-evidence@2', scope: ['tests/**'], records: 'records.md', sha256: sha(records), source: 'human' }, false],
    ['records-name', { schema: 'review-evidence@1', scope: ['tests/**'], sha256: sha(records), source: 'human' }, false],
    ['hash', { schema: 'review-evidence@1', scope: ['tests/**'], records: 'records.md', sha256: '0'.repeat(64), source: 'human' }, false],
  ]) {
    index += 1;
    writeFileSync(path.join(dir, 'evidence', 'records.md'), records);
    writeFileSync(path.join(dir, 'evidence', 'manifest.json'), JSON.stringify(manifest));
    git('add', 'evidence');
    git('commit', '-q', '--allow-empty', '-m', `case ${name}`);
    const head = git('rev-parse', 'HEAD').trim();
    const gate = await loadBaseEvidence({ repo: dir, changedPaths: ['tests/a.test.mjs'], env, headOid: head });
    const dry = await checkEvidence({ repo: dir, env, blockers: [obligation] });
    assert.equal(gate.status === 'valid', expectOk, `${name}: gate says ${gate.status} ${gate.reason ?? ''}`);
    assert.equal(dry.ok, expectOk, `${name}: dry run says ${JSON.stringify(dry.reason ?? dry.obligations)}`);
  }
});
