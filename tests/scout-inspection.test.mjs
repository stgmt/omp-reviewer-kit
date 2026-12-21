import test from 'node:test';
import assert from 'node:assert/strict';
import { harnessKnown, scoutComplete } from '../src/native/stage-facts.mjs';
import { runStagePipeline, hunterBudget } from '../src/native/stage-pipeline.mjs';
import { completed } from './support/stage-fixtures.mjs';

const paths = ['removed', 'new-name', 'mirror'];
const scout = { change_goal: 'change guides', test_harness: 'absent', changed_paths: paths,
  reviewed_paths: ['new-name', 'mirror', 'consumer'], invariants: ['deletion inspected in patch'], relevant_consumers: [],
  completion: { completed_paths: paths, unresolved: [] } };
const step = { id: 'scout', agent: 'review-context-scout', name: 'ContextScout', requiredPaths: paths, dependsOn: [], task: '' };
const run = data => runStagePipeline({ steps: [step], runner: { run: async () => ({ evidence: completed(step.agent, data) }) } });

test('Given two runtimes, When interpreting harness evidence, Then only an explicit contradiction invalidates a known answer', () => {
  const row = { file_path: 'a', line_start: 4, line_end: 5, behavior: 'startup', test_harness: 'present' };
  const known = other => harnessKnown({ test_harness: 'present', coverage_map: [row, { ...row, ...other, test_harness: 'absent' }] });
  assert.equal(known({}), false);
  assert.equal(known({ behavior: 'browser' }), true);
  assert.equal(known({ runtime: 'browser' }), true);
  assert.equal(harnessKnown(scout), true);
  assert.equal(harnessKnown({}), false);
  assert.equal(scoutComplete(paths, {}, 'legacy'), true);
  assert.equal(scoutComplete(paths, { test_harness: 'absent ' }, 'legacy'), false);
  assert.equal(scoutComplete(paths, { ...scout, test_harness: undefined }, 'legacy'), false);
});

test('Given duplicate and foreign paths replacing required ones, When lists have the expected size, Then each remainder is visible without echoing foreign data', async () => {
  const result = await run({ ...scout, changed_paths: ['removed', 'mirror', 'mirror'],
    completion: { completed_paths: ['removed', 'new-name', '/private'], unresolved: ['private detail'] } });
  const { scout: inspection } = result.diagnostics.get('scout');
  assert.equal(result.stages[0].structuredStatus, 'incomplete');
  assert.equal(inspection.expected, 3);
  assert.deepEqual(inspection.changed, { count: 3, missing: ['new-name'], extra: [], duplicates: [3] });
  assert.deepEqual(inspection.completed, { count: 3, missing: ['mirror'], extra: [3], duplicates: [] });
  assert.equal(inspection.unresolvedCount, 1);
  assert.ok(inspection.issues.includes('unresolved'));
  assert.equal(inspection.consumers, null);
  assert.equal(hunterBudget({ changedPaths: 3, consumers: inspection.consumers, reported: 4 }), 30);
  assert.doesNotMatch(JSON.stringify(inspection), /private/);
});

test('Given inspected removals and a read-only consumer, When consumer discovery is unknown, Then the budget stays unchanged but unknown is not a measured zero', async () => {
  for (const [data, count] of [[scout, 0], [{ ...scout, relevant_consumers: undefined }, null], [{ ...scout, relevant_consumers: ['caller'] }, 1]]) {
    const result = await run(data);
    const { scout: inspection } = result.diagnostics.get('scout');
    assert.equal(result.stages[0].structuredStatus, 'valid');
    assert.equal(inspection.consumers, count);
    assert.equal(inspection.reviewedCount, 3);
    assert.deepEqual(inspection.completed.missing, []);
    assert.equal(hunterBudget({ changedPaths: 3, consumers: inspection.consumers }), 15);
  }
});
