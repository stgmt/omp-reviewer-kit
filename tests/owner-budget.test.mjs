import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ownerBudget } from '../src/infra/owner-budget.mjs';

test('Given two approved deliveries and one start, concurrent executors share the last slot even after restart', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'owner-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const budget = ownerBudget(dir);
  const operations = ['a', 'b'].map(letter => ({ executor: 'local', generation: 'g1', starts: 1,
    deliveryId: 'D-' + letter.repeat(32), fingerprint: letter.repeat(64), attempt: 'attempt-' + letter }));
  assert.equal(await budget.consume(operations[0]), false);
  const policy = { executor: 'local', generation: 'g1', limit: 1, approved: operations.map(x => x.fingerprint) };
  await budget.configure(null, policy);
  for (const mismatch of [{ starts: 2 }, { executor: 'other' }, { generation: 'g0' }, { fingerprint: 'f'.repeat(64) }]) {
    assert.equal(await budget.consume({ ...operations[0], ...mismatch }), false);
  }
  const results = await Promise.all(operations.map(op => ownerBudget(dir).consume(op)));
  assert.deepEqual(results.toSorted(), [false, true]);
  const used = operations[results.indexOf(true)];
  assert.deepEqual((await budget.status()).spent, [used]);
  for (const op of operations) assert.equal(await ownerBudget(dir).consume(op), false);
  await budget.configure('g1', { ...policy, generation: 'g2', limit: 2, approved: [] });
  assert.equal(await budget.consume(operations[results.indexOf(false)]), false);
  assert.equal((await budget.status()).remaining, 1);
  await assert.rejects(budget.configure('g1', policy));
  await writeFile(path.join(dir, 'budget.json'), '{}');
  assert.equal(await budget.consume(used), false);
  await assert.rejects(budget.configure(null, policy));
});

test('Given one unused start and two approved deliveries, concurrent consumes both record their start while capacity remains', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'owner-budget-concurrent-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const budget = ownerBudget(dir);
  const operations = ['a', 'b'].map(letter => ({ executor: 'local', generation: 'g1', starts: 1,
    deliveryId: 'D-' + letter.repeat(32), fingerprint: letter.repeat(64), attempt: 'attempt-' + letter }));
  await budget.configure(null, { executor: 'local', generation: 'g1', limit: 2, approved: operations.map(row => row.fingerprint) });
  const results = await Promise.all(operations.map(op => ownerBudget(dir).consume(op)));
  assert.deepEqual(results, [true, true], 'lock contention must not masquerade as an authorization refusal');
  const status = await budget.status();
  assert.deepEqual(status.spent, operations);
  assert.equal(status.remaining, 0);
});
