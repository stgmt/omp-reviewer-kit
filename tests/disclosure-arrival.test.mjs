import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadBaseEvidence, sha256 } from '../src/native/evidence/manifest.mjs';
import { materializeStagedSnapshot } from '../src/native/snapshot.mjs';
import { checkDisclosureArrival } from '../src/native/evidence/disclosure-arrival.mjs';

const file = 'tests/a.test.mjs';
const source = value => ['import assert from "node:assert/strict";', 'import { it } from "node:test";',
  `it("projects traces", () => { assert.equal(edge.from, "${value}"); });`, ''].join('\n');
function disclosure(value) {
  const row = { scenario: 'projects traces', unit: '1', test_name: 'projects traces', outcome: 'PASS', assertions: { 'edge.from': value } };
  return [`## Run ${value}`, 'Behavior: internal-test', `Test: ${file}`, JSON.stringify(row), '',
    'Measured test source snapshot (following code change). The evidence-only base commit cannot contain the changed test files, so the exact sources of the following measured test files are reproduced here; they land in the immediately following code commit.',
    '', `> ${file}`, ...source(value).trimEnd().split('\n').map(line => `> ${line}`), ''].join('\n');
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'disclosure-arrival-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const repo = path.join(root, 'repo');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|OMP_REVIEW_KIT_)/i.test(name)));
  Object.assign(env, { HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1' });
  mkdirSync(path.join(repo, 'tests'), { recursive: true });
  mkdirSync(path.join(repo, 'evidence'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  function stage(name, text) {
    writeFileSync(path.join(repo, name), text);
    git('add', '--', name);
  }
  function records(text) {
    stage('evidence/records.md', text);
    stage('evidence/manifest.json', JSON.stringify({ schema: 'review-evidence@1', records: 'records.md',
      scope: ['tests/**', 'app.js'], source: 'human', sha256: sha256(text) }));
  }
  const commit = () => git('commit', '-qm', 'fixture');
  async function check() {
    const { dir, headOid, changedPaths } = await materializeStagedSnapshot({ repo, env, parentDir: root });
    const baseEvidence = loadBaseEvidence({ repo, env, headOid, changedPaths });
    assert.equal(baseEvidence.status, 'valid');
    return checkDisclosureArrival({ repo, env, dir, headOid, changedPaths, baseEvidence });
  }
  return { repo, stage, records, commit, check };
}

test('A disclosed new test must arrive in the frozen code change, not merely in the working tree or as a matching substring', async t => {
  const { repo, stage, records, commit, check } = fixture(t);
  records(disclosure('a'));
  commit();
  stage('app.js', 'export const edge = { from: "a" };\n');
  writeFileSync(path.join(repo, file), source('a'));
  assert.match((await check()).join('\n'), /tests\/a\.test\.mjs/u);
  stage(file, source('a') + 'throw Error();\n');
  assert.match((await check()).join('\n'), /tests\/a\.test\.mjs/u);
  stage(file, source('a').trimEnd());
  assert.deepEqual(await check(), []);
  stage(file, source('a').trimEnd() + ' ');
  assert.match((await check()).join('\n'), /tests\/a\.test\.mjs/u);
  stage(file, source('a').replaceAll('\n', '\r\n'));
  writeFileSync(path.join(repo, file), source('wrong'));
  assert.deepEqual(await check(), []);
});

test('Two fresh incompatible sources for one path cannot be settled by delivering only the last one', async t => {
  const { stage, records, commit, check } = fixture(t);
  stage('app.js', 'export const edge = { from: "second" };\n');
  commit();
  records(disclosure('first') + '\n' + disclosure('second'));
  commit();
  stage(file, source('second'));
  assert.match((await check()).join('\n'), /DISCLOSURE_MISMATCH: tests\/a\.test\.mjs/u);
});

test('An evidence-only follow-up preserves a fresh promise for an existing path, but earlier disclosures do not bind later edits', async t => {
  const { stage, records, commit, check } = fixture(t);
  stage(file, source('old'));
  records(disclosure('old'));
  commit();
  const both = disclosure('old') + '\n' + disclosure('new');
  records(both);
  commit();
  records('Earlier measurements\n\n' + both + '\n- An explanation.\n');
  assert.deepEqual(await check(), []);
  commit();
  stage('app.js', 'export const edge = { from: "new" };\n');
  assert.match((await check()).join('\n'), /tests\/a\.test\.mjs/u);
  stage(file, source('new'));
  assert.deepEqual(await check(), []);
  commit();
  stage(file, source('later'));
  assert.deepEqual(await check(), []);
  commit();
  records('New preamble\n' + both);
  commit();
  stage(file, source('another'));
  assert.deepEqual(await check(), []);
});
