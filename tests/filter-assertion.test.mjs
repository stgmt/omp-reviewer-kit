import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateAssertionAnchor } from '../src/native/evidence/assertion-anchor.mjs';
import { requireAssertions } from '../src/native/evidence/round.mjs';
import { buildRecordIndex } from '../src/native/evidence/manifest.mjs';
import { attachAssertionLines } from '../src/native/native-review.mjs';
import { assertionLedger, assertionSite } from '../src/domain/review-assertions.mjs';

const source = [
  'import assert from "node:assert/strict";',
  'const SLUG = "bpmn-lab";',
  'it("projects traces", () => {',
  '  const { graph } = buildGraph();',
  '  const matches = graph.edges.filter(edge => edge.type === "TRACE" && edge.from === `${SLUG}:DMN-1` && edge.to === `${SLUG}:FR-1`);',
  '  assert.equal(matches.length, 1);',
  '});',
].join('\n');
const citation = { source, testPath: 'graph.test.mjs', testLine: 5, testName: 'projects traces', scenario: 'projects traces',
  field: 'edge.from', valueType: 'string', expected: 'bpmn-lab:DMN-1' };

test('One matching edge proves its predicate without a second comparison of the selected edge', () => {
  const result = validateAssertionAnchor(citation);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.test_line, 5);
  assert.equal(result.trusted, true);
});

test('A Unicode scenario still requires an unmodified collection and the exact local constant', () => {
  const name = 'проверяет переход';
  const text = source.replace(citation.testName, name).replaceAll('edge.', 'ребро.').replace('edge =>', 'ребро =>');
  const check = value => validateAssertionAnchor({ ...citation, source: value, testName: name, scenario: name, field: 'ребро.from' }).ok;
  assert.equal(check(text), true);
  assert.equal(check(text.replace('bpmn-lab', 'другой')), false);
  for (const before of ['graph.edges.push(fake); ', 'const copy = graph.edges; copy.push(fake); ']) {
    assert.equal(check(text.replace('const matches', before + 'const matches')), false);
  }
  assert.equal(check(text.replace('assert.equal', 'const alias = matches; alias.length = 1; assert.equal')), false);
});

test('A witness needs a fresh local const collection, not a mutable, shared, module-scoped or parameter binding', () => {
  const check = text => validateAssertionAnchor({ ...citation, source: text }).ok;
  assert.equal(check(source), true);
  for (const replacement of [
    ['const { graph } = buildGraph();', 'let { graph } = buildGraph();'],
    ['const { graph } = buildGraph();', 'var { graph } = buildGraph();'],
    ['const { graph } = buildGraph();', 'const { graph } = fixture;'],
    ['const { graph } = buildGraph();', 'const { graph } = fixture.graph;'],
    ['it("projects traces", () => {', 'it("projects traces", (graph) => {'],
    ['  const { graph } = buildGraph();\n', ''],
  ]) {
    assert.equal(check(source.replace(replacement[0], replacement[1])), false, replacement[1]);
  }
  const moduleGraph = 'const graph = buildGraph();\n' + source.replace('  const { graph } = buildGraph();\n', '');
  assert.equal(check(moduleGraph), false, 'a module-scoped collection is not a fresh local const');
});

test('A count is not an unrelated field or scenario and cannot attest a modified filter', () => {
  for (const testLine of [5, 6]) {
    const check = changes => validateAssertionAnchor({ ...citation, testLine, ...changes }).ok;
    assert.equal(check({}), true);
    for (const changes of [{ scenario: 'other' }, { testName: 'other' }, { field: 'other.from' }, { expected: 'bpmn-lab:FR-1' },
      { valueType: 'number' }, { field: 'edge.unknown' }, { field: 'from' }]) {
      assert.equal(check(changes), false, JSON.stringify({ testLine, changes }));
    }
    for (const [before, after] of [['&&', '||'], ['edge.from ===', 'edge.from !=='], ['edge.from ===', 'edge.from =='],
      ['edge.from', 'other.from'], ['edge =>', 'async edge =>'], ['.filter(', '.map('], ['const SLUG', 'let SLUG'], ['const matches', 'let matches'],
      ['() => {', '(SLUG) => {'], ['matches.length', 'other.length'], ['length, 1', 'length, 0'], ['assert.equal', 'assert.notEqual'],
      ['assert.equal', 'matches.push({}); assert.equal'], ['${SLUG}', '${runtime()}'], ['edge.from', 'edge.alias']]) {
      assert.equal(check({ source: source.replace(before, after) }), false, `${testLine}: ${after}`);
    }
  }
});

test('A carried filter predicate needs both a current witness and an exact PASS measurement', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'filter-witness-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const scope = { headOid: 'base', treeOid: 'tree', round: 2 };
  const evidence = { checks: [], status: 'ok', provenance: 'base', baseSha: 'base' };
  const required = [{ id: 'prior', line: 5, identity: { site: assertionSite(source.split('\n')[4]), path: citation.testPath,
    test: citation.testName, scenario: citation.scenario, field: citation.field, type: 'string', expected: citation.expected,
    unit: '1', behavior: 'internal-test', operator: 'eq' } }];
  const recheck = async (text, override = {}) => {
    await writeFile(path.join(dir, citation.testPath), text);
    const records = ['## Run', 'Behavior: internal-test', JSON.stringify({ scenario: citation.scenario, unit: '1',
      test_name: citation.testName, outcome: 'PASS', assertions: { 'edge.from': citation.expected }, ...override })].join('\n');
    return requireAssertions(evidence, required, scope, dir, { sections: buildRecordIndex(records), records });
  };
  const moved = await recheck('\n' + source);
  assert.equal(moved.checks[0].verdict, 'ok', moved.checks[0].reason);
  assert.equal(moved.checks[0].test_line, 6);
  assert.equal(assertionLedger(moved, scope).entries[0].verified, true);
  for (const result of [await recheck(source, { scenario: 'other' }), await recheck(source, { assertions: {} }),
    await recheck(source.replace('length, 1', 'length, 0')), await recheck(source.replace('bpmn-lab', 'different'))]) {
    assert.equal(result.checks[0].verdict, 'not_proven');
  }
});

test('The native attachment keeps the measured obligation and isolates an unrelated count', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'filter-attachment-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  await writeFile(path.join(dir, citation.testPath), source + '\nit("another", () => { assert.equal(rows.length, 2); });');
  const check = { test_path: citation.testPath, test_line: 5, test_name: citation.testName, scenario: citation.scenario,
    behavior_kind: 'internal-test', field: citation.field, expected: citation.expected, value_type: 'string', verdict: 'ok' };
  const results = await attachAssertionLines(dir, [check, { ...check, scenario: 'other' }, { ...check, verdict: 'not_proven' },
    { ...check, test_line: 8, test_name: 'another', field: 'metrics.rowCount', expected: '2', value_type: 'number' }]);
  assert.deepEqual(results.map(row => [row.verdict, row.assertion_trusted]), [
    ['ok', true], ['not_proven', false], ['not_proven', true], ['ok', true],
  ]);
});
