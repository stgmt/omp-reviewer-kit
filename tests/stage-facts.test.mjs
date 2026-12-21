import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { hunterTask, scoutTask, synthesisTask, verifierTask } from '../src/native/stage-tasks.mjs';
import { runStagePipeline } from '../src/native/stage-pipeline.mjs';
import { completed, reviewerPass } from './support/stage-fixtures.mjs';
import { evaluateReview } from '../src/native/verdict.mjs';

test('Given a Scout yield, When the native tool validates it, Then both harness fields require the same exact enum', async () => {
  const prompt = await readFile(new URL('../agents/review-context-scout.md', import.meta.url), 'utf8');
  const schema = JSON.parse(prompt.match(/^output: (.+)$/m)[1]);
  assert.ok(schema.required.includes('test_harness'));
  assert.deepEqual(schema.properties.test_harness.enum, ['present', 'absent']);
  assert.deepEqual(schema.properties.coverage_map.items.properties.test_harness.enum, ['present', 'absent']);
});

test('Given a missing or unresolved Scout completion, When replaying and executing the native plan, Then only an explicit full pass is reusable', async () => {
  const step = { id: 'scout', agent: 'review-context-scout', name: 'ContextScout', requiredPaths: paths, dependsOn: [], task: '' };
  let saved, calls = 0;
  const journal = { key: 'root', read: () => saved, write: (id, value, inputs) => {
    saved = { schema: 'review-stage@1', key: 'root', stageId: id, ...value, evidence: value, inputs };
  } };
  const good = { ...scout, completion: { scope_id: 'context', completed_paths: paths, unresolved: [] } };
  let answer = good;
  const runner = { run: async () => {
    calls++;
    return { evidence: completed(step.agent, answer) };
  } };
  const run = () => runStagePipeline({ runner, steps: [step], journal });
  const verdict = ({ stages }) => evaluateReview({ stages, reviewer: reviewerPass(), profile: 'spec-docs', lanes: [] });
  assert.equal(verdict(await run()).pass, true);
  assert.deepEqual((await run()).reused, ['scout'], 'advisory unknowns do not invalidate a complete pass');
  const clean = saved;
  const invalid = [{}, scout, { ...good, change_goal: '' }, { ...good, invariants: [' '], coverage_map: [] },
    ...[undefined, null, false, '', 'unknown', 'present ', 'Absent'].map(test_harness => ({ ...good, test_harness })),
    { ...good, test_harness: 'absent', coverage_map: [{ ...good.coverage_map[0], test_harness: 'present' }] },
    { ...good, completion: { ...good.completion, unresolved: ['undecided reader'] } },
    { ...good, completion: { ...good.completion, completed_paths: [paths[0], paths[1], paths[1]] } }];
  for (const data of invalid) {
    saved = { ...clean, evidence: completed(step.agent, data) };
    answer = data;
    const result = await run();
    assert.deepEqual(result.reused, []);
    assert.equal(result.stages[0].structuredStatus, 'incomplete');
    assert.equal(verdict(result).pass, false, 'a successful synthesis cannot settle an unfinished inspection');
    assert.deepEqual((await run()).reused, []);
  }
  assert.equal(calls, 1 + 2 * invalid.length);
});

const paths = ['loader.mjs', 'removed.mjs', 'catalog.test.mjs'];
const input = {
  context: { snapshot: { dir: 'snapshot', changedPaths: paths }, repo: 'repo', profile: 'full', lanes: ['correctness'] },
  coveragePlan: { partial: true, checks: [
    { kind: 'entry', path: paths[0], side: 'new', line: 9 },
    { kind: 'removal', path: paths[1], side: 'old', line: 9 },
    { kind: 'default', path: paths[0], side: 'new', line: 11 },
  ] },
  fixRound: { mode: 'differential', previousTreeOid: '1'.repeat(40), changedPaths: [paths[0]], facts: [
    { path: paths[0], symbol: 'readLegacy', references: ['upgrade.mjs'] },
  ], invalidations: [{ path: paths[0], reason: 'caller-changed' }] },
};
const scout = {
  change_goal: 'NARRATIVE', changed_paths: paths, test_harness: 'present',
  completion: { scope_id: 'context', completed_paths: paths.slice(0, 2), unresolved: ['could not inspect test'] },
  unknowns: ['external requirements'], invariants: ['fallback'],
  coverage_map: [{ file_path: paths[0], line_start: 7, line_end: 9, covering_test: null }],
};

test('Given partial coverage and a linked correction, When inspecting leads, Then share bounded facts and distinguish unaddressed old-side leads from mapped lines', () => {
  const hunters = [{ lane: 'correctness', data: { coverage_summary: 'Older importer checked at legacy.mjs:4',
    suppressed_coverage_items: [{ file_path: paths[2], ground: 'test-class' }] } }];
  const verifier = verifierTask({ input, scout, hunters, coverageGaps: [], profile: 'full' });
  assert.match(verifier, /Older importer checked at legacy.mjs:4/);
  assert.match(verifier, /test-class/);
  const hunter = hunterTask({ input, scout, lane: 'correctness', budget: 15 });
  for (const text of [scoutTask(input), hunter, verifier]) {
    assert.match(text, /readLegacy/);
    assert.match(text, /upgrade\.mjs/);
    assert.match(text, /caller-changed/);
    assert.match(text, /not proof/);
  }
  for (const text of [hunter, verifier]) {
    assert.match(text, /"uncompletedPaths":\["catalog.test.mjs"\]/);
    assert.match(text, /"unmappedChecks":\[2,3\]/);
    assert.match(text, /"partial":true/);
  }
  assert.ok(verifier.includes(input.fixRound.previousTreeOid));
  assert.match(verifier, /cat-file blob/);
  assert.doesNotMatch(verifierTask({ input: { ...input, fixRound: { previousTreeOid: 'HEAD' } }, scout, hunters: [], coverageGaps: [], profile: 'full' }), /cat-file blob/);
  const synthesis = synthesisTask({ input, scout, hunters: [], profile: 'full', lanes: ['correctness'] });
  assert.doesNotMatch(synthesis, /NARRATIVE|readLegacy|caller-changed/);
});
