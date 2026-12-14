// The model-free evidence dry run is a promise about cost: it must answer what the gate would
// answer, in the working tree, and its exit code must never tell an author a failing dry run passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { prepareResponse } from '../src/infra/review-session.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const launcher = path.resolve(import.meta.dirname, '..', 'scripts', 'run-review.mjs');

async function repo(t, { runId, records, blockers, late = [] }) {
  const root = mkdtempSync(path.join(tmpdir(), 'evidence-check-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  // Private review state must live outside the repository, as in production.
  const state = mkdtempSync(path.join(tmpdir(), 'evidence-check-state-'));
  t.after(() => rmSync(state, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  for (const name of ['runs', 'sessions', 'context', 'reports', 'journal']) mkdirSync(path.join(state, name), { recursive: true });
  mkdirSync(path.join(root, 'evidence'));
  writeFileSync(path.join(root, 'evidence', 'records.md'), records);
  writeFileSync(path.join(root, 'evidence', 'manifest.json'), JSON.stringify({
    schema: 'review-evidence@1', scope: ['src/**'], records: 'records.md', sha256: sha(records), source: 'human',
  }));
  git('add', 'evidence');
  git('commit', '-qm', 'base');
  const env = { ...process.env };
  for (const name of ['RUNS', 'SESSIONS', 'CONTEXT', 'REPORTS', 'JOURNAL']) env[`OMP_REVIEW_KIT_${name}_DIR`] = path.join(state, name.toLowerCase());
  const response = {
    headOid: null, treeOid: null, taskId: 'task', round: 1, verdict: 'BLOCK', verdictClass: 'FINDINGS',
    blockers, late, history: [], pendingRechecks: [], unresolved: [], actions: ['ADD_EVIDENCE'],
    assertions: { schema: 'review-assertions@1', entries: [] },
  };
  (await prepareResponse({ repo: root, env, runId, response, reportPath: null })).publish();
  return { root, env };
}

function run(root, env, ...args) {
  const child = spawnSync(process.execPath, [launcher, '--repo', root, 'evidence', 'check', ...args], { env, encoding: 'utf8' });
  return { status: child.status, json: child.stdout.trim() ? JSON.parse(child.stdout) : null, stderr: child.stderr };
}

const obligation = {
  id: 'F-abc', rule: 'evidence', paths: ['tests/a.test.mjs'], line: 3, symbol: 'writes', expected: '0', observed: '',
  disposition: 'not_proven', impact: 'no row',
  measurement: { recordId: 'E-run-1', scenario: 'cold', field: 'writes', unit: 'calls', valueType: 'number', testName: 'restart', behavior: 'internal-test' },
};

test('A proven row exits zero and a missing row exits one with a typed template', async t => {
  const records = '## Run\nBehavior: internal-test\n{"scenario":"cold","unit":"calls","test_name":"restart","outcome":"PASS","assertions":{"writes":0}}\n';
  const { root, env } = await repo(t, { runId: 'run-1', records, blockers: [obligation] });
  const proven = run(root, env, '--run', 'run-1');
  assert.equal(proven.status, 0, proven.stderr);
  assert.equal(proven.json.ok, true);
  assert.equal(proven.json.proven, 1);
  assert.deepEqual(proven.json.templates, []);

  const narrower = `## Run\nBehavior: internal-test\n${JSON.stringify({ scenario: 'cold', unit: 'calls', test_name: 'restart', outcome: 'PASS', assertions: { writes: 1 } })}\n`;
  writeFileSync(path.join(root, 'evidence', 'records.md'), narrower);
  const missing = run(root, env, '--run', 'run-1');
  assert.equal(missing.status, 1);
  assert.equal(missing.json.ok, false);
  assert.match(missing.json.reason, /does not match manifest/u, 'a stale hash is named, not overwritten with a template guess');
  assert.match(missing.json.reason, new RegExp(sha(narrower).slice(0, 12), 'u'));
  assert.doesNotMatch(missing.json.note ?? '', /no measurement identity/u);
});

test('With a matching hash, a missing measurement returns its row template and exits one', async t => {
  const records = '## Run\nBehavior: internal-test\n- prose only, no rows\n';
  const { root, env } = await repo(t, { runId: 'run-2', records, blockers: [obligation] });
  const result = run(root, env, '--run', 'run-2');
  assert.equal(result.status, 1);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.missing, 1);
  assert.equal(result.json.templates.length, 1);
  assert.deepEqual(JSON.parse(result.json.templates[0].template), {
    scenario: 'cold', unit: 'calls', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 },
  });
});

test('A partial measurement is not proven by one matching row, and CRLF checkouts hash like the committed blob', async t => {
  const row = { scenario: 'cold', unit: 'calls', test_name: 'restart', outcome: 'PASS', assertions: { writes: 0 } };
  const records = `## Run\nBehavior: internal-test\n${JSON.stringify(row)}\n`;
  const partial = { ...obligation, measurement: { ...obligation.measurement, missingFields: ['writes', 'retries'] } };
  const { root, env } = await repo(t, { runId: 'run-3', records, blockers: [partial] });
  const result = run(root, env, '--run', 'run-3');
  assert.equal(result.status, 1);
  assert.equal(result.json.ok, false, 'the gate would refuse: another field is still missing');
  assert.equal(result.json.missing, 1);

  // A checkout that normalizes line endings must not look like a stale hash:
  // the committed blob has LF, the working tree has CRLF, the manifest pins LF.
  const crlf = records.replaceAll('\n', '\r\n');
  writeFileSync(path.join(root, 'evidence', 'records.md'), crlf);
  const normalized = run(root, env, '--run', 'run-3');
  assert.equal(normalized.json.records.matchesManifest, true, JSON.stringify(normalized.json.records));
  assert.equal(normalized.json.records.lineEndingsNormalized, true);
});

test('The documented --delivery form resolves the delivery run and checks against it', async t => {
  const records = '## Run\nBehavior: internal-test\n{"scenario":"cold","unit":"calls","test_name":"restart","outcome":"PASS","assertions":{"writes":0}}\n';
  const { root, env } = await repo(t, { runId: 'run-4', records, blockers: [obligation] });
  const { deliveryStore } = await import('../src/infra/author-delivery-store.mjs');
  const id = 'D-' + 'b'.repeat(32);
  await deliveryStore(root, env).save({ id, state: 'NEEDS_FIX', runId: 'run-4', ref: 'refs/heads/main',
    paths: ['tests/a.test.mjs'], treeOid: '0'.repeat(40), headOid: '0'.repeat(40), requestId: '0'.repeat(64), contextDigest: 'x' });
  const result = run(root, env, '--delivery', id);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(result.json.deliveryId, id);
  assert.equal(result.json.runId, 'run-4');
  assert.equal(result.json.proven, 1);
});

test('A late obligation that is unmeasured is reported beside the answer and never turns the dry run red', async t => {
  const records = '## Run\n- prose only\n';
  const lateness = { ...obligation, id: 'F-late', late: true };
  const { root, env } = await repo(t, { runId: 'run-5', records, blockers: [], late: [lateness] });
  const result = run(root, env, '--run', 'run-5');
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(result.json.ok, true);
  assert.equal(result.json.missing, 0);
  assert.equal(result.json.late.length, 1);
  assert.equal(result.json.late[0].status, 'not_proven');
  assert.equal(result.json.lateMissing, 1);
  assert.match(result.json.note, /late obligation\(s\) are advisory/u);
});

test('An answer written before measurement identities says so instead of reporting a false green', async t => {
  const records = '## Run\n- prose only\n';
  const { root, env } = await repo(t, {
    runId: 'run-old', records,
    blockers: [{ id: 'F-old', rule: 'evidence', paths: ['tests/a.test.mjs'], line: 3, symbol: 'writes', expected: '0', disposition: 'not_proven' }],
  });
  const result = run(root, env, '--run', 'run-old');
  assert.equal(result.status, 1);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.uncheckable, 1);
  assert.match(result.json.note, /predates the identity field/u);
});
