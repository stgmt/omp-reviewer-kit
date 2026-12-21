import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { sha256 } from '../src/native/evidence/manifest.mjs';

const launcher = path.resolve(import.meta.dirname, '../scripts/run-review.mjs');
const row = { scenario: 'trace', unit: '1', test_name: 'edges', outcome: 'PASS', assertions: { 'edge.from': 'DMN-1' } };
const why = '- The edge.from row describes the measured filter predicate (one trace from lab:DMN-1); it is not a separate assertion.\n';

async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'explanation-'));
  t.after(() => rmSync(root, { recursive: true, maxRetries: 10, retryDelay: 100, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(path.join(repo, 'evidence'), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|OMP_REVIEW_KIT_)/i.test(key)));
  Object.assign(env, { HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1', OMP_REVIEW_KIT_SESSIONS_DIR: path.join(root, 'private') });
  const options = { cwd: repo, env, encoding: 'utf8', windowsHide: true };
  const git = (...args) => execFileSync('git', args, options).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  const stage = ({ note = '', observation = row, source = 'human', predicate = 'DMN-1', manifest = {} } = {}) => {
    const records = `## Edges\nBehavior: internal-test\nTest: edges.test.js\n> filter(edge.from === '${predicate}')\n${JSON.stringify(observation)}\n${note}`;
    writeFileSync(path.join(repo, 'evidence/records.md'), records);
    writeFileSync(path.join(repo, 'evidence/manifest.json'), JSON.stringify({ schema: 'review-evidence@1', records: 'records.md',
      scope: ['edges.test.js'], source, sha256: sha256(records), ...manifest }));
    git('add', '--', 'evidence');
  };
  stage();
  git('commit', '-qm', 'measure');
  const runId = 'prior';
  const save = async () => {
    const response = { verdict: 'BLOCK', headOid: git('rev-parse', 'HEAD'), treeOid: git('write-tree'), unresolved: [],
      blockers: [{ rule: 'evidence', id: 'F-1', paths: ['edges.test.js'], line: 1, expected: '2',
        measurement: { scenario: 'trace', field: 'count', unit: '1', valueType: 'number', testName: 'edges', behavior: 'internal-test' } }] };
    await (await prepareResponse({ repo, env, runId, response })).publishWithRetry();
  };
  await save();
  const cli = (...args) => {
    const child = spawnSync(process.execPath, [launcher, ...args], options);
    assert.equal(child.status, 1, child.stdout + child.stderr);
    return JSON.parse(child.stdout);
  };
  return { repo, git, stage, save, preflight: () => cli('preflight'), check: () => cli('evidence', 'check', '--run', runId) };
}

test('Given only a records explanation and refreshed digest, both local commands advise inspection without clearing a missing measurement', async t => {
  const { repo, stage, preflight, check } = await fixture(t);
  stage({ note: why });
  const index = path.join(repo, '.git/index');
  const before = readFileSync(index);
  const out = preflight();
  assert.ok(out.actions.includes('INSPECT_EVIDENCE_EXPLANATION'));
  assert.equal(out.ok, false);
  assert.equal(out.checks.modelReview, 'not-checked');
  const result = check();
  assert.equal(result.ok, false);
  assert.equal(result.missing, 1);
  assert.equal(result.staged.ok, false);
  for (const hint of [out.evidence.change, result.staged.change]) {
    assert.equal(hint.kind, 'EXPLANATION_ONLY');
    assert.equal(hint.action, 'INSPECT_EVIDENCE_EXPLANATION');
    assert.equal(hint.automatic, false);
    assert.match(hint.next, /git diff/);
  }
  assert.deepEqual(readFileSync(index), before);
});

test('A changed source, scenario, value, metadata, hash, disclosure or code is not an explanation-only edit', async t => {
  const { stage, preflight, git, repo, check, save } = await fixture(t);
  for (const edit of [{ source: 'other' }, { predicate: 'DMN-2' }, { observation: { ...row, scenario: 'other' } },
    { observation: { ...row, assertions: { 'edge.from': 'DMN-2' } } }, { manifest: { sha256: '0'.repeat(64) } },
    { note: '- Covers: other.js\n' }, { note: '- тип поведения: external-provider\n' },
    { note: '- elapsed=5\n' }, { note: '- {bad json}\n' }]) {
    stage({ note: why, ...edit });
    assert.equal(preflight().evidence.change, undefined, JSON.stringify(edit));
  }
  stage({ note: why });
  writeFileSync(path.join(repo, 'edges.test.js'), 'assert.equal(edges.length, 2);\n');
  git('add', '--', 'edges.test.js');
  assert.equal(preflight().evidence.change, undefined);
  assert.equal(check().staged.change, undefined);
  await save();
  stage({ note: '- This is a more precise explanation of the filter.\n' });
  const hint = check().staged.change;
  assert.equal(hint.kind, 'EXPLANATION_ONLY');
  assert.equal(hint.comparedTo, 'prior');
});
