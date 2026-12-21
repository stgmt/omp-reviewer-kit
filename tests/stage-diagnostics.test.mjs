import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runNativeReview } from '../src/native/native-review.mjs';
import { removeSnapshot } from '../src/native/snapshot.mjs';
import { readJournal, writeJournal } from '../src/infra/review-journal-store.mjs';
import { completed } from './support/stage-fixtures.mjs';

test('Given an invalid marker, When retried then replayed, Then current work matches actual runner calls, not historical timings', async t => {
  const repo = await mkdtemp(path.join(tmpdir(), 'stage-diagnostics-'));
  t.after(() => removeSnapshot(repo));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=no-hooks', '-c', 'core.autocrlf=false', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', ...args]);
  git('init', '-q');
  const records = 'private records\n';
  await mkdir(path.join(repo, 'evidence'));
  await writeFile(path.join(repo, 'evidence/records.json'), records);
  await writeFile(path.join(repo, 'evidence/manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope: ['private.js'], records: 'records.json',
    sha256: createHash('sha256').update(records).digest('hex'), source: 'human',
  }));
  git('add', 'evidence');
  git('commit', '-qm', 'base');
  await writeFile(path.join(repo, 'private.js'), 'export const value = 2;\n');
  git('add', 'private.js');
  const calls = [], progress = [];
  let text = 'REVIEW_RESULT=PASS', timeout = true;
  const root = path.join(repo, 'journal');
  const review = (journal = root) => runNativeReview({
    repo, kitRoot: path.resolve(import.meta.dirname, '..'), parentDir: tmpdir(),
    env: { OMP_REVIEW_KIT_JOURNAL_DIR: journal, OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR: path.join(repo, 'cache'),
      OMP_REVIEW_KIT_MAINTAINABILITY: 'off', OMP_REVIEW_KIT_REUSE: 'off' },
    onProgress: line => progress.push(line),
    stageRunner: { async run(agent, name) {
      calls.push(name);
      if (name === 'Evidence') return { evidence: completed(agent, { status: 'ok', checks: [
        { id: 'E1', record: 'private records', test_path: 'private.js', test_line: 1, expected: '2', observed: '2', verdict: 'ok' },
      ] }) };
      if (timeout && name === 'ContextScout') return { evidence: { agent, timedOut: true, aborted: true, exitCode: 1, timeoutMs: 500 } };
      if (name === 'Synthesis') return { result: { exitCode: 0, durationMs: 42, extractedToolData: { yield: [{ status: 'success', data: text }] } } };
      const data = name.startsWith('RiskHunter-') ? { lane: name.slice('RiskHunter-'.length), candidates: [] } : { reviewed_paths: ['private.js'] };
      return { evidence: completed(agent, data, { durationMs: 717 }) };
    } },
  });
  const stalled = await review();
  const stopped = stalled.response.execution;
  assert.equal(stalled.verdict.pass, false);
  assert.ok(stopped.causeKinds.includes('stage-missing') && stopped.causeKinds.includes('infrastructure'));
  assert.ok(stopped.stages.find(s => s.id === 'review-context-scout').issues.includes('timeout'));
  assert.deepEqual(stopped.stages.find(s => s.id === 'reviewer-kit').issues, []);
  calls.length = 0;
  timeout = false;
  text = 'private report';
  const first = await review();
  assert.equal(first.verdict.pass, false);
  const execution = first.response.execution;
  assert.deepEqual(execution.causeKinds, ['stage-invalid']);
  assert.equal(execution.stages.filter(s => s.status === 'fresh').length, calls.length);
  assert.equal(execution.stages.find(s => s.id === 'review-evidence-reconciler').reason, 'stage-journal');
  assert.equal(execution.stages.find(s => s.id === 'review-finding-verifier').reason, 'inputs-changed');
  assert.equal(execution.stages.find(s => s.id === 'review-maintainability').status, 'not-planned');
  assert.deepEqual(execution.stages.find(s => s.id === 'reviewer-kit').issues, ['invalid-marker']);
  assert.doesNotMatch(JSON.stringify(execution), /private/);
  assert.doesNotMatch(progress.join('\n'), /next attempt (reuses|resumes)/);
  calls.length = 0;
  text = 'REVIEW_RESULT=PASS';
  const retry = await review();
  assert.equal(retry.verdict.pass, true, retry.verdict.reasons.join());
  assert.deepEqual(calls, ['Synthesis']);
  const rows = retry.response.execution.stages;
  assert.equal(rows.find(s => s.id === 'reviewer-kit').durationMs, 42);
  assert.ok(rows.some(s => s.id === 'review-context-scout' && s.status === 'reused'));
  assert.ok(rows.every(s => s.status === 'fresh' || s.durationMs === null));
  calls.length = 0;
  for (const legacy of [false, true]) {
    if (legacy) {
      const stored = await readJournal(root, retry.journal.key);
      delete stored.response.execution;
      await writeJournal(root, retry.journal.key, stored);
    }
    const replay = await review();
    assert.deepEqual(calls, []);
    assert.equal(replay.response.execution.source, 'journal');
    assert.deepEqual(replay.response.execution.stages.map(s => s.id), rows.map(s => s.id));
    assert.ok(replay.response.execution.stages.every(s => s.status === 'not-started' && s.durationMs === null));
    assert.equal(replay.response.execution.measurementIndexHit, null);
  }
  const cacheOnly = await review(path.join(repo, 'empty-journal'));
  assert.ok(calls.includes('Synthesis') && !calls.includes('Evidence'));
  const evidence = cacheOnly.response.execution.stages.find(s => s.id === 'review-evidence-reconciler');
  assert.equal(evidence.status, 'reused');
  assert.equal(evidence.reason, 'evidence-cache');
});
