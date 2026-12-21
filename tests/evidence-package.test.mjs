import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkAdmittedEvidence } from '../src/application/evidence-check.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';
import { buildRecordIndex, sha256 } from '../src/native/evidence/manifest.mjs';
import { runNativeReview } from '../src/native/native-review.mjs';
import { completed } from './support/stage-fixtures.mjs';

const kitRoot = path.resolve(import.meta.dirname, '..');
const file = 'tests/session.test.mjs';
const local = { scenario: 'retry', test_name: 'inject again', unit: 'calls', outcome: 'PASS' };
const remote = { scenario: 'retry', provider: 'service', live: true, unit: 'calls', requests: 2 };
const section = (heading, behavior, row) => `## ${heading}\nBehavior: ${behavior}\n${JSON.stringify(row)}\n`;
const base = section('Remote', 'external-provider', remote) + section('Old', 'internal-test',
  { ...local, test_name: 'other', assertions: { writes: 42 } });
const delivery = assertions => section('Remote', 'external-provider', { ...remote, requests: 3 })
  + section('New', 'internal-test', { ...local, assertions });
const checks = [
  { field: 'writes', record_id: 'E-new-1', test_line: 2, expected: '0', test_name: local.test_name, behavior_kind: 'internal-test' },
  { field: 'requests', record_id: 'E-remote-1', test_line: 3, expected: '2', provider: 'service', behavior_kind: 'external-provider' },
].map((check, index) => ({ ...check, id: `E${index + 1}`, test_path: file, scenario: 'retry', unit: 'calls', value_type: 'number',
  verdict: 'not_proven', record: '', observed: '', reason: '', missing_fields: [check.field] }));
const blockers = checks.map(c => ({ id: c.id, paths: [file], line: c.test_line, rule: 'evidence', expected: c.expected,
  measurement: { scenario: c.scenario, field: c.field, unit: c.unit, behavior: c.behavior_kind, recordId: c.record_id,
    testName: c.test_name, provider: c.provider, valueType: c.value_type } }));

async function fixture(t) {
  const parentDir = await mkdtemp(path.join(tmpdir(), 'kit-evidence-package-'));
  t.after(() => rm(parentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const repo = path.join(parentDir, 'repo');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|OMP_REVIEW_KIT_)/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(parentDir, 'empty-config');
  for (const name of ['JOURNAL', 'OBJECTIONS', 'SESSIONS', 'EVIDENCE_CACHE', 'REUSE_CACHE', 'RUNS', 'REPORTS', 'CONTEXT']) {
    env[`OMP_REVIEW_KIT_${name}_DIR`] = path.join(parentDir, name);
  }
  await mkdir(path.join(repo, 'evidence'), { recursive: true });
  await mkdir(path.join(repo, 'tests'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, windowsHide: true });
  git('init', '-q');
  async function write(records, overrides = {}) {
    await writeFile(path.join(repo, 'evidence', 'records.md'), records);
    await writeFile(path.join(repo, 'evidence', 'manifest.json'), JSON.stringify({ schema: 'review-evidence@1',
      scope: ['tests/**'], records: 'records.md', provider: 'suite', sha256: sha256(records), ...overrides }));
  }
  await write(base);
  git('add', 'evidence');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'previous measurements');
  await writeFile(path.join(repo, file), "test('inject again', () => {\n  assert.equal(writes, 0);\n  assert.equal(requests, 2);\n});\n");
  git('add', file);
  const runId = 'measurements';
  (await prepareResponse({ repo, env, runId, reportPath: null, response: { verdict: 'BLOCK', blockers, late: [], unresolved: [] } })).publish();
  function cli(...args) {
    const child = spawnSync(process.execPath, [path.join(kitRoot, 'scripts/run-review.mjs'), '--repo', repo, ...args], { env, encoding: 'utf8' });
    assert.ok(child.stdout.trim(), child.stderr);
    return JSON.parse(child.stdout);
  }
  return { repo, env, parentDir, write, git, cli, check: () => cli('evidence', 'check', '--run', runId) };
}

test('Working measurements and a staged package answer the same questions without manufacturing observations', async t => {
  const { repo, write, git, check } = await fixture(t);
  await write(delivery({}));
  git('add', 'evidence');
  await write(delivery({ writes: 0 }));
  const index = path.join(repo, '.git', 'index');
  const before = await readFile(index);
  const out = check();
  assert.deepEqual(out.obligations.map(item => item.status), ['proven', 'conflict']);
  assert.equal(out.staged.provenance, 'mixed');
  assert.deepEqual(out.staged.obligations.map(item => item.status), ['not_proven', 'proven']);
  assert.deepEqual(out.staged.obligations.map(item => item.source), ['staged', 'base']);
  assert.equal(out.staged.ok, false);
  assert.equal(out.staged.differsFromWorking, true);
  assert.deepEqual(before, await readFile(index));
  assert.doesNotMatch(JSON.stringify(out.package), /"outcome"|"live"|"assertions"|"template"/u);
  git('add', 'evidence');
  const current = check();
  assert.equal(current.staged.ok, true);
  assert.equal(current.staged.differsFromWorking, false);
  assert.equal(current.staged.obligations[1].observed, '2');
  await writeFile(path.join(repo, file), "test('other', () => {\n  assert.equal(writes, 0);\n  assert.equal(requests, 2);\n});\n");
  git('add', file);
  const wrongOwner = check().staged;
  assert.equal(wrongOwner.ok, false);
  assert.match(wrongOwner.obligations[0].reason, /belongs to test other/u);
  await write(delivery({ writes: 0 }), { sha256: '0'.repeat(64) });
  git('add', 'evidence');
  assert.match(check().staged.reason, /hash mismatch/u);
});

test('A measurement plan combines only compatible missing fields, without publishing simulated values', () => {
  const sources = new Map([[file, "test('inject again', () => {\n assert.equal(writes, 0);\n assert.equal(done, false);\n});"]]);
  const second = { ...blockers[0], id: 'B', line: 3, expected: 'false',
    measurement: { ...blockers[0].measurement, field: 'done', valueType: 'boolean' } };
  const plan = other => checkAdmittedEvidence({ evidence: { sections: [], records: '', manifest: {} }, sources,
    blockers: [blockers[0], other] }).groups;
  assert.deepEqual(plan(second), [['E1', 'B']]);
  assert.deepEqual(plan({ ...second, measurement: { ...second.measurement, unit: 'rows' } }), []);
  assert.deepEqual(plan({ ...second, measurement: { ...second.measurement, missingFields: ['done', 'extra'] } }), []);
  assert.deepEqual(plan({ ...blockers[0], id: 'C', expected: '1' }), []);
});

test('An external-provider or deployment-execution staged check is proven from records even when its cited line is not an assertion', () => {
  const cases = [
    {
      behavior: 'external-provider', path: 'deploy/run.sh',
      records: '## [E-provider-1] Provider catalog\nBehavior: external-provider\n'
        + JSON.stringify({ scenario: 'cold', unit: '1', provider: 'catalog', live: true, http_status: 200, variants: 2 }) + '\n',
      measurement: { recordId: 'E-provider-1', scenario: 'cold', field: 'variants', unit: '1', valueType: 'number',
        behavior: 'external-provider', provider: 'catalog' }, expected: '2',
    },
    {
      behavior: 'deployment-execution', path: 'deploy/seed.sh',
      records: '## [E-seed-1] Seed twice\nBehavior: deployment-execution\n'
        + JSON.stringify({ scenario: 'seed-twice', unit: 'rows', executed: true, fake: 'database', effect: { kept: 2 } }) + '\n',
      measurement: { recordId: 'E-seed-1', scenario: 'seed-twice', field: 'kept', unit: 'rows', valueType: 'number',
        behavior: 'deployment-execution' }, expected: '2',
    },
  ];
  for (const { behavior, path, records, measurement, expected } of cases) {
    const evidence = { records, sha256: sha256(records), manifest: {}, sections: buildRecordIndex(records), provenance: 'staged' };
    const blocker = {
      id: 'F-value', rule: 'evidence', paths: [path], line: 2, expected, observed: 'not proven', disposition: 'not_proven', measurement,
    };
    const result = checkAdmittedEvidence({ evidence, blockers: [blocker], sources: new Map([[path, '#!/bin/sh\necho deploy\n']]) });
    assert.equal(result.obligations[0].status, 'proven', JSON.stringify(result.obligations));
    assert.equal(result.uncheckable, 0, behavior);
  }
});

for (const [assertions, expected] of [[{ writes: 0 }, 'ok'], [{}, 'not_proven'], [{ writes: 1 }, 'conflict']]) {
  test(`Staged local measurement ${expected} and changed external row: admission, check and native inputs agree`, async t => {
    const fx = await fixture(t);
    await fx.write(delivery(assertions));
    fx.git('add', 'evidence');
    const preflight = fx.cli('preflight');
    assert.equal(preflight.evidence.stagedRefused, false);
    assert.equal(preflight.evidence.staged.status, 'valid');
    const seen = [];
    const stageRunner = { async run(agent, name, task) {
      if (name === 'Evidence') {
        const records = await readFile(/^Measured records: (.+)$/mu.exec(task)[1], 'utf8');
        seen.push({ task, records });
        return { evidence: completed(agent, { status: 'not_proven', checks }) };
      }
      if (name === 'Synthesis') return { result: { exitCode: 0, extractedToolData: { yield: [{ status: 'success', data: 'REVIEW_RESULT=PASS' }] } } };
      return { evidence: completed(agent, name === 'ContextScout' ? { test_harness: 'present', relevant_consumers: [] }
        : name === 'FindingVerifier' ? { confirmed_findings: [], confirmed_coverage_gaps: [] } : { lane: 'correctness', candidates: [] }) };
    } };
    const result = await runNativeReview({ ...fx, kitRoot, stageRunner });
    assert.equal(seen.length, 1);
    assert.match(seen[0].records, /"requests":2/u);
    assert.doesNotMatch(seen[0].records, /"requests":3|"writes":42/u);
    assert.match(seen[0].records, /"test_name":"inject again"/u);
    assert.equal(result.verdict.pass, expected === 'ok', JSON.stringify(result.verdict.reasons));
    assert.match(seen[0].task, /provenance: mixed/u);
    assert.match(seen[0].task, /external-provider.+base only/iu);
    const staged = fx.check().staged;
    assert.equal(staged.treeOid, preflight.treeOid);
    assert.deepEqual(staged.obligations.map(item => item.status), [expected === 'ok' ? 'proven' : expected, 'proven']);
  });
}
