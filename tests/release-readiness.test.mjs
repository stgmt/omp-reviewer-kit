// The public preflight, with all paid/long-running commands replaced at the CLI boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runPreflight, SELECTOR_CATALOG_FILE, treeFingerprint } from '../scripts/release-preflight.mjs';
import { createCertificate, gateRun } from '../src/domain/mutation-certificate.mjs';
import { readFile } from 'node:fs/promises';

const one = { id: 'one', file: 'example.js', original: 'one()', replacement: 'two()', testFile: 'test.js' };
const catalog = JSON.stringify({ schema: 'mutation-selectors@1', mappings: { one: { tests: ['example'] } } });
const read = async file => {
  if (file === one.file) return 'one();';
  if (file === one.testFile) return 'example';
  if (file === SELECTOR_CATALOG_FILE) return catalog;
  return readFile(file, 'utf8');
};

async function run(options = {}) {
  const lines = [];
  const commands = [];
  const exit = await runPreflight({
    argv: ['--status', '--json'], readFile: read, mutants: [one], log: line => lines.push(line),
    status: async () => '', findStale: async () => [], treeHash: async () => 'frozen',
    readCert: async () => null, writeCert: async () => assert.fail('unexpected certificate write'),
    runCommand: async (_, args) => { commands.push(args[0]); return 0; }, ...options,
  });
  return { exit, commands, output: lines.join('\n') };
}

test('Given a dirty change with stale selectors, when asking for status, then defer proof without paying for a suite or reporting false failures', async () => {
  const result = await run({ status: async () => ' M example.js\n', findStale: async () => [one], treeHash: async () => assert.fail('unfrozen input') });
  assert.deepEqual(result.commands, []);
  assert.equal(result.exit, 2);
  const status = JSON.parse(result.output);
  assert.equal(status.development.anchors, 'PASS');
  assert.equal(status.development.tests, 'NOT_RUN');
  assert.equal(status.review.state, 'NOT_CHECKED');
  assert.equal(status.release.mutationProof, 'PENDING_FREEZE');
  assert.equal(status.release.staleSelectors, 1);
  assert.equal(status.release.ready, false);
  assert.equal(status.action, 'FREEZE');
});

const oid = 'c'.repeat(40);
const reviewed = {
  argv: ['--status', '--json', '--review', 'first'],
  readReview: async id => ({ runId: id, treeOid: oid, headOid: 'a'.repeat(40), verdict: 'PASS', blockers: [], unresolved: [] }),
  indexTree: async () => oid,
};

test('Given a completed review of the identical tree and cached proof, when inspecting after commit, then the suite is still unknown, not a second review or release approval', async () => {
  const digest = await treeFingerprint({ mutants: [one], readFile: read, treeHash: 'frozen' });
  const certificate = createCertificate(gateRun({ digest, mutants: 1, durationMs: 384 }));
  const result = await run({ ...reviewed, readCert: async () => certificate });
  assert.deepEqual(result.commands, []);
  assert.equal(result.exit, 0);
  const status = JSON.parse(result.output);
  assert.equal(status.action, 'RUN_RELEASE_CHECKS');
  assert.equal(status.review.state, 'PASS');
  assert.equal(status.release.mutationProof, 'PASS');
  assert.equal(status.development.tests, 'NOT_RUN');
  assert.equal(status.release.ready, false);
  for (const change of [{ treeHash: async () => 'edited' }, { readCert: async () => ({ ...certificate, platform: 'other' }) }, { findStale: async () => [one] }]) {
    const pending = await run({ ...reviewed, readCert: async () => certificate, ...change });
    assert.equal(pending.exit, 2);
    assert.equal(JSON.parse(pending.output).release.mutationProof, 'PENDING_PROOF');
    assert.deepEqual(pending.commands, []);
  }
});

test('Given a dirty tree, broken anchors, or bad catalog, when preflighting, then no mutation run or full suite is spawned', async () => {
  for (const change of [
    { argv: [], status: async () => '?? new.js\n' },
    { readFile: file => file === one.file ? 'wrong' : read(file) },
    { readFile: file => file === SELECTOR_CATALOG_FILE ? '{}' : read(file) },
    { readFile: file => file === 'CHANGELOG.md' ? '' : read(file) },
    { mutants: [] },
    { status: async () => { throw new Error('Git unavailable'); } },
    { argv: ['--recalibrate', '--review', 'first'], indexTree: async () => 'b'.repeat(40) },
    { argv: ['--recalibrate', '--review', 'first'], readReview: async id => ({ runId: id, verdict: 'BLOCK', treeOid: oid }) },
    { argv: ['--recalibrate', '--status', '--json'] },
    { argv: ['--recalbirate'] },
  ]) {
    const result = await run({ ...reviewed, argv: ['--recalibrate'], ...change });
    assert.deepEqual(result.commands, [], result.output);
    assert.equal(result.exit, 1, result.output);
  }
});

test('Given a failed layout check, when asking for the full release checks, then refuse before paying for calibration', async () => {
  const launched = [];
  const { exit } = await run({ argv: ['--recalibrate'], runCommand: async (_, [file]) => { launched.push(file); return 1; } });
  assert.equal(exit, 1);
  assert.deepEqual(launched, ['scripts/check-layout.mjs']);
});

test('Given bytes changing during layout or tests, when inspecting the final state, then a different snapshot cannot ship', async () => {
  for (const editAt of ['scripts/check-layout.mjs', 'scripts/run-tests.mjs']) {
    let changed = false;
    const launched = [];
    const result = await run({
      ...reviewed, argv: ['--recalibrate', '--review', 'first'],
      status: async () => changed ? ' M example.js\n' : '',
      treeHash: async () => changed ? 'moved' : 'frozen',
      writeCert: async () => {}, pruneCert: async () => {},
      runCommand: async (_, [file]) => { launched.push(file); changed ||= file === editAt; return 0; },
    });
    assert.equal(result.exit, 1, result.output);
    assert.equal(launched.at(-1), editAt);
    assert.match(result.output, /moved|not frozen/u);
  }
});

test('Given missing or stale review evidence, when the author inspects a frozen tree, then prompt for evidence without requesting calibration', async () => {
  const missing = await run();
  assert.equal(missing.exit, 2);
  assert.equal(JSON.parse(missing.output).action, 'PROVIDE_REVIEW');
  assert.equal(JSON.parse(missing.output).release.mutationProof, 'PENDING_REVIEW');
  const stale = await run({ ...reviewed, indexTree: async () => 'f'.repeat(40) });
  assert.equal(stale.exit, 2);
  assert.equal(JSON.parse(stale.output).review.state, 'STALE');
  assert.equal(JSON.parse(stale.output).action, 'REVIEW');
  for (const change of [
    { readReview: async () => { throw new Error('response belongs to another repository'); } },
    { readReview: async id => ({ ...await reviewed.readReview(id), unresolved: ['unverified'] }) },
    { status: async () => { throw new Error('Git unavailable'); } },
    { treeHash: async () => null },
    { readFile: file => file === one.file ? 'moved()' : read(file), status: async () => ' M example.js\n' },
  ]) {
    const failed = await run({ ...reviewed, ...change });
    assert.equal(failed.exit, 1, failed.output);
    assert.deepEqual(failed.commands, []);
    const report = JSON.parse(failed.output);
    assert.equal(report.action, 'FIX');
    assert.equal(report.release.ready, false);
    assert.ok(report.problems.length > 0);
  }
});
