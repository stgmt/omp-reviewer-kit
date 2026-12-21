import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deliveryStore, newDeliveryId } from '../src/infra/author-delivery-store.mjs';
import { prepareResponse } from '../src/infra/review-session.mjs';

const kit = fileURLToPath(new URL('../', import.meta.url));
const release = 'e9cfce47c580e5611798a31a47ad4d81bdd4ba67'; // v0.42.0: flag client, author-delivery@1

function installation(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'installed-redesign-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(root, 'repo');
  const plugin = path.join(root, 'plugin');
  mkdirSync(repo);
  mkdirSync(plugin);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|OMP_|NODE_OPTIONS|XDG_)/i.test(key)));
  Object.assign(env, { HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    OMP_REVIEW_KIT_PLUGIN_DIR: plugin, OMP_REVIEW_KIT_BUN: path.join(root, 'no-runtime') });
  for (const key of ['CONTEXT', 'SESSIONS', 'RUNS', 'REPORTS', 'JOURNAL', 'OBJECTIONS', 'EVIDENCE_CACHE', 'REUSE_CACHE']) {
    env[`OMP_REVIEW_KIT_${key}_DIR`] = path.join(root, key);
  }
  const options = { cwd: repo, env, encoding: 'utf8', windowsHide: true };
  const git = (...args) => execFileSync('git', args, options).trim();
  git('init', '-q', '-b', 'topic');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('commit', '--allow-empty', '-qm', 'base');
  writeFileSync(path.join(repo, 'app.js'), 'export const value = 1;\n');
  git('add', '--', 'app.js');
  const stub = path.join(repo, '.omp/review-kit/run-review.mjs');
  function setup() {
    const installer = pathToFileURL(path.join(plugin, 'src/application/installer-service.mjs')).href;
    execFileSync(process.execPath, ['--input-type=module', '-e',
      `import { PluginInstallerService } from ${JSON.stringify(installer)}; await new PluginInstallerService().setup(process.cwd());`], options);
    assert.deepEqual(readFileSync(stub), readFileSync(path.join(plugin, 'templates/review-kit/run-review.mjs')));
  }
  function upgrade() {
    for (const name of ['src', 'scripts', 'templates', 'package.json', 'agents']) cpSync(path.join(kit, name), path.join(plugin, name), { recursive: true });
  }
  function cli(code, ...args) {
    const child = spawnSync(process.execPath, [stub, ...args], options);
    assert.equal(child.status, code, `${args.join(' ')}: ${child.stderr}${child.stdout}`);
    return JSON.parse(child.stdout);
  }
  const record = { id: newDeliveryId(), requestId: 'e'.repeat(64), ref: 'refs/heads/topic', headOid: git('rev-parse', 'HEAD'),
    treeOid: git('write-tree'), paths: ['app.js'], state: 'RUNNING', attempt: 'old-attempt', runnerPid: process.pid,
    revision: 1, startedAt: Date.now(), context: { task_id: 'task' }, message: 'never publish this message' };
  return { root, repo, env, plugin, git, setup, stub, upgrade, cli, record };
}

test('Given a live v0.42 delivery, replacing the installed executor behind the same stub keeps history read-only', async t => {
  const { root, repo, env, plugin, setup, stub, upgrade, cli, record } = installation(t);
  const source = { cwd: kit, env, windowsHide: true };
  if (spawnSync('git', ['cat-file', '-e', `${release}^{commit}`], source).status !== 0) {
    return t.skip('v0.42.0 unavailable locally in this export or shallow clone; never fetch it during tests');
  }
  const archive = path.join(root, 'v042.tar');
  execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, release, 'scripts', 'src', 'templates', 'package.json', 'agents'], source);
  execFileSync('tar', ['-xf', archive, '-C', plugin], source);
  setup();
  const original = readFileSync(stub);
  const old = await import(pathToFileURL(path.join(plugin, 'src/infra/author-delivery-store.mjs')).href);
  const writer = old.deliveryStore(repo, env);
  const sessions = await import(pathToFileURL(path.join(plugin, 'src/infra/review-session.mjs')).href);
  const split = { ...record, id: old.newDeliveryId(), state: 'NEEDS_FIX', runId: '2026-12-12T21-36-03-914Z-bbbbbb' };
  const response = { verdict: 'BLOCK', taskId: split.context.task_id, headOid: split.headOid, treeOid: split.treeOid,
    history: [{ id: 'F-A', status: 'still_present' }], objections: [{ findingId: 'F-A', answers: [{ status: 'overturned' }] }],
    blockers: [{ id: 'F-B', rule: 'finding', paths: ['app.js'], line: 1 }], unresolved: [] };
  await (await sessions.prepareResponse({ repo, env, runId: split.runId, response })).publishWithRetry();
  await writer.save(split);
  await writer.save(record);
  await writer.remember(record);
  const lease = await writer.claim(record.id);
  assert.ok(lease.release);
  try {
    assert.equal(cli(1, '--delivery-status', record.id).action, 'WAIT');
    assert.equal(cli(1, '--preflight', '--json').runtime?.capabilities, undefined);
    renameSync(plugin, path.join(root, 'retired'));
    upgrade();
    const preflight = cli(1, 'preflight');
    assert.deepEqual(preflight.compatibleDeliveries, []);
    assert.equal(preflight.runtime.kitVersion, JSON.parse(readFileSync(path.join(kit, 'package.json'))).version);
    assert.deepEqual(readFileSync(stub), original);
    const legacy = cli(1, '--delivery-status', record.id);
    assert.equal(legacy.reason, 'INVALID_COMMAND');
    assert.equal(legacy.next, `use: status ${record.id}`);
    for (const command of ['status', 'plan', 'resume']) {
      const out = cli(1, command, record.id);
      assert.equal(out.state, 'REFUSED');
      assert.deepEqual(out.history, { schema: 'author-delivery@1', deliveryId: record.id, readOnly: true,
        state: 'RUNNING', runId: null, headOid: record.headOid, treeOid: record.treeOid });
      assert.doesNotMatch(JSON.stringify(out), /never publish|old-attempt/);
    }
    assert.equal(cli(1, 'continue', record.id).state, 'BUSY');
  } finally { await lease.release(); }
  const history = cli(1, 'status', split.id).history;
  assert.equal(history.readOnly, true);
  assert.equal(history.runId, split.runId);
  const result = cli(0, 'result', history.runId);
  assert.deepEqual(result.objections, response.objections);
  assert.deepEqual(result.history, response.history);
  assert.deepEqual(result.blockers, response.blockers);
  assert.equal(cli(1, 'continue', split.id).state, 'REFUSED');
  const sibling = { ...record, id: newDeliveryId(), state: 'INTERRUPTED', canResume: false };
  await deliveryStore(repo, env).save(sibling);
  assert.deepEqual(cli(1, 'preflight').compatibleDeliveries, [sibling.id]);
  assert.equal(cli(1, 'status', sibling.id).state, 'INTERRUPTED');
  for (const command of ['continue', 'close']) assert.equal(cli(1, command, record.id).state, 'REFUSED');
  assert.equal((await writer.read(record.id)).state, 'RUNNING');
});

test('Given installed capabilities, protected commands cannot spend and a moved HEAD cannot replay a historical PASS', async t => {
  const { repo, env, git, setup, upgrade, cli, record } = installation(t);
  upgrade();
  setup();
  const store = deliveryStore(repo, env);
  const active = { ...record, state: 'INTERRUPTED', canResume: true, reviewVerdict: 'PASS', runId: '2026-12-12T21-36-03-914Z-aaaaaa' };
  const draft = await prepareResponse({ repo, env, runId: active.runId, response: { verdict: 'PASS', taskId: active.context.task_id,
    treeOid: active.treeOid, headOid: active.headOid, blockers: [], unresolved: [] } });
  await draft.publishWithRetry();
  await store.save(active);
  git('branch', 'another');
  const other = { ...active, id: newDeliveryId(), ref: 'refs/heads/another' };
  await store.save(other);
  const { runtime, compatibleDeliveries } = cli(1, 'preflight');
  assert.deepEqual(compatibleDeliveries, [active.id]);
  git('symbolic-ref', 'HEAD', other.ref);
  assert.deepEqual(cli(1, 'preflight').compatibleDeliveries, [other.id]);
  git('symbolic-ref', 'HEAD', active.ref);
  assert.equal(runtime.nativeHost, 'not-checked');
  assert.deepEqual(runtime.capabilities.close, { paid: false, approves: false });
  assert.deepEqual(runtime.capabilities.continue, { paid: true, automatic: false });
  assert.equal(runtime.capabilities.cancel.stopsProvider, false);
  assert.equal(runtime.capabilities.dispute.receiptOnly, true);
  assert.equal(runtime.capabilities['preview-coverage'].paid, true);
  env.OMP_REVIEW_KIT_PROTECTED = '1';
  for (const args of [[], ['preview-coverage'], ['continue', active.id], ['commit', '--context', '-', '-m', 'new']]) {
    assert.equal(cli(1, ...args).reason, 'AUTHORIZATION_REQUIRED');
  }
  assert.equal(cli(0, 'close', active.id).state, 'CLOSED');
  assert.equal(cli(1, 'commit', '--context', '-', '-m', 'again').reason, 'AUTHORIZATION_REQUIRED');
  delete env.OMP_REVIEW_KIT_PROTECTED;
  const prior = { ...active, id: newDeliveryId() };
  await store.save(prior);
  const moved = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', active.headOid, '-m', 'another base');
  git('update-ref', 'HEAD', moved, active.headOid);
  assert.equal(git('write-tree'), active.treeOid);
  assert.equal(cli(0, 'result', prior.runId).verdict, 'PASS');
  assert.equal(cli(1, 'continue', prior.id).reason, 'HEAD_CHANGED');
  assert.equal(cli(1, 'continue').reason, 'NO_COMPATIBLE_DELIVERY');
  assert.equal(cli(1, 'status', other.id).state, 'INTERRUPTED');
  assert.equal(git('rev-parse', 'HEAD'), moved);
  assert.equal((await store.read(prior.id)).revision, 1);
});
