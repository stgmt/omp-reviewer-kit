import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Redesign §2.1: exact-repository run records joined by runId to private responses,
// then by (taskId, headOid) to deliveries. Events use deliveryHash, never proximity.
// The interruption has no response: delivery.runId identifies it, the delivery
// supplies its tree and parent. mode/transfer come from response.fixRoundScope,
// not the legacy fact-search mode. Synthesis uses reviewer metrics when absent
// from stages; a null status there does not establish successful completion.
// IDs preserve equality only; startMs uses a shared relative origin. No journal
// stage bodies: later retries can replace them. Zero reported cost is not a price.
const { attempts, deliveries, events } = JSON.parse(readFileSync(new URL('./fixtures/round-baseline.json', import.meta.url)));
const finished = attempts.filter(a => a.verdict !== 'INTERRUPTED');
const duration = rows => rows.reduce((ms, a) => ms + a.durationMs, 0);

test('all attempts count, not just ancestors of the committed PASS', () => {
  assert.deepEqual(deliveries.map(d => d.state), ['COMMITTED', 'INTERRUPTED']);
  const [first, second] = deliveries.map(d => finished.filter(a => a.deliveryId === d.deliveryId));
  assert.deepEqual([first.length, second.length, attempts.length], [13, 7, 21]);
  assert.equal(duration(finished), 61_508_310);
  assert.equal(duration(first), 44_891_220);
  assert.ok(finished.every(a => a.reportedCostUsd === 0));
  const chain = [];
  for (let id = deliveries[0].runId; id; ) {
    const run = first.find(a => a.runId === id);
    assert.ok(run && !chain.includes(run));
    chain.push(run);
    id = run.previousRunId;
  }
  assert.equal(chain[0].verdict, 'PASS');
  assert.deepEqual([chain.length, duration(chain)], [8, 21_750_013]);
  const last = attempts.find(a => a.runId === deliveries[1].runId);
  assert.deepEqual([last.verdict, last.durationMs, last.blockerCount], ['INTERRUPTED', null, null]);
  assert.deepEqual(['commit', 'continue', 'status', 'dispute'].map(c => events.filter(e => e.command === c).length), [2, 19, 22, 2]);
  assert.equal(events.length, 46);
  assert.equal(events.filter(e => e.command === 'plan').length, 1);
  assert.deepEqual(events.filter(e => e.state === 'INTERRUPTED').map(e => e.command), ['status']);
  assert.deepEqual(events.filter(e => !e.deliveryId).map(e => e.state), ['REFUSED']);
});

test('procedural results retain actionable obligations and distinguish clean fix transfers', () => {
  const procedural = finished.filter(a => a.verdictClass === 'PROCEDURAL');
  const mixed = procedural.filter(a => a.blockerCount > 0);
  assert.deepEqual(mixed.map(a => a.blockerCount), [3, 2, 3]);
  assert.ok(mixed.every(a => ['invalid', 'incomplete'].includes(a.stages.find(s => s.agent === 'review-context-scout').structure)));
  const pure = procedural.filter(a => a.blockerCount === 0 && !a.requiresFullReview);
  assert.deepEqual([pure.length, duration(pure)], [10, 32_236_011]);
  const full = finished.filter(a => a.mode === 'full');
  const fixes = finished.filter(a => a.mode === 'fix');
  assert.deepEqual([full.length, duration(full), fixes.length, duration(fixes)], [12, 52_852_128, 8, 8_656_182]);
  assert.ok(fixes.every(a => a.blockerCount === 0 && a.verdict === 'BLOCK'));
  assert.equal(fixes.filter(a => a.requiresFullReview).length, 3);
  const retries = fixes.filter(a => a.deliveryId === 'D2');
  assert.deepEqual([retries.length, duration(retries)], [5, 6_402_813]);
  assert.equal(new Set(retries.map(a => `${a.round}:${a.treeId}:${a.journalId}`)).size, 1);
  assert.deepEqual(retries.map(a => a.requiresFullReview), [false, false, false, false, true]);
  assert.ok(retries.every(a => a.fixed === 2 && a.noProgress === 0 && a.stages.every(s => s.reused === false)));
});

test('fresh stage work excludes historical time and the unfinished attempt', () => {
  const stages = finished.flatMap(a => a.stages);
  const reused = stages.filter(s => s.reused);
  assert.equal(reused.length, 6);
  assert.ok(reused.every(s => s.spentMs === 0 && s.historicalDurationMs > 0));
  const fresh = stages.filter(s => !s.reused);
  const scouts = fresh.filter(s => s.agent === 'review-context-scout');
  assert.equal(scouts.length, 18);
  assert.deepEqual(['incomplete', 'invalid', 'valid'].map(k => scouts.filter(s => s.structure === k).length), [9, 2, 7]);
  const hunters = fresh.filter(s => s.agent === 'review-risk-hunter');
  assert.deepEqual([hunters.length, hunters.filter(s => s.timedOut).length], [19, 4]);
  assert.equal(hunters.reduce((ms, s) => ms + s.spentMs, 0), 36_695_534);
});
