import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectDisclosure } from '../src/native/evidence/disclosure.mjs';

const disclosure = 'Measured test source snapshot (following code change). The evidence-only base commit cannot contain the changed test files, so the exact sources of the following measured test files are reproduced here; they land in the immediately following code commit.';
const file = 'tests/service/access.test.mjs';
const name = 'refuses a caller without a registry token';
const row = { scenario: name, unit: '1', test_name: name, outcome: 'PASS', assertions: { 'response.status': 401 } };
const source = [
  'import assert from "node:assert/strict";',
  'import { describe, it } from "node:test";',
  '',
  'describe("registry", () => {',
  `  it("${name}", async () => {`,
  '    const response = await request();',
  '    assert.equal(response.status, 401);',
  '  });',
  '});',
  '',
].join('\n');
const quote = (path, body) => [path, ...body.split('\n')].map(line => '> ' + line).join('\n');
const records = (data = row, body = source) => ['## Registry', 'Behavior: internal-test', JSON.stringify(data), '', disclosure, '', quote(file, body)].join('\n');

test('The cited path, complete quoted source and typed observation stay together across CRLF', () => {
  assert.deepEqual(inspectDisclosure(records().replaceAll('\n', '\r\n')), { issues: [], snapshots: [{ path: file, source,
    rows: [{ line: 3, scenario: name, field: 'response.status', expected: 401, verified: true }] }] });
});

test('A later correction may append the measured row below the quoted module', () => {
  const text = records().replace(JSON.stringify(row), '') + '\n' + JSON.stringify(row);
  const [snapshot] = inspectDisclosure(text).snapshots;
  assert.equal(snapshot.rows[0].line, text.split('\n').length);
  assert.equal(snapshot.rows[0].verified, true);
});

test('A singular disclosure can name the implementation that will land with the test', () => {
  const input = records().replace('they land in the immediately following code commit.',
    'it lands in the immediately following code commit together with hosts/dsh/lib/session.js.');
  assert.equal(inspectDisclosure(input).snapshots[0].path, file);
});

test('A reproduced test is not a measured value for a different scenario, field, type or assertion', () => {
  for (const input of [records({ ...row, scenario: 'caller without registry token' }),
    records({ ...row, assertions: { 'response.status': '401' } }), records({ ...row, assertions: { 'other.status': 401 } }),
    records(row, source.replace('401', '403')), records(row, source.replace('assert.equal', 'assert.notEqual')),
    records(row, source.replace('assert.equal', 'if (false) assert.equal')),
    records(row, source.replace('assert.equal', '// assert.equal')),
    records(row, source.replace('assert.equal', 'assert.equal(response.status, 403); assert.equal')),
    records(row, source.replace('node:assert/strict', 'custom'))]) {
    assert.equal(inspectDisclosure(input).snapshots[0].rows[0].verified, false);
  }
  const explicit = records({ ...row, scenario: 'нет доступа' }, source.replace('401);', '401, "нет доступа");'));
  assert.equal(inspectDisclosure(explicit).snapshots[0].rows[0].verified, true);
});

test('Do not borrow a declaration across sections, from a comment, from an external measurement or from a conflicting path', () => {
  for (const input of [records().replace(disclosure, ''), records().replace(disclosure, '## Other\n' + disclosure),
    records().replace('internal-test', 'external-provider'), records().replace(file, 'tests/../access.test.mjs'),
    records({ ...row, test_path: 'tests/other.test.mjs' }), records({ ...row, outcome: 'FAIL' }),
    records({ ...row, test_name: name + ' elsewhere' }), records(row, '/* ' + source + ' */'),
    records(row, source.replace('it("', 'it.skip("')), records(row, source.replace('it("', 'fake("')),
    records() + '\n\n' + quote('tests/other.test.mjs', source), records() + '\n\n' + quote(file, source),
    records().replace(disclosure, JSON.stringify({ ...row, assertions: { 'response.status': 403 } }) + '\n' + disclosure),
    records().replace('"PASS"', '"FAIL","outcome":"PASS"'), records().replace('"response.status":401', '"response.status":500,"response.status":401'),
    records().replace('immediately following code commit.', 'future work.'), records().replace('they land', 'they do not land')]) {
    assert.deepEqual(inspectDisclosure(input).snapshots, [], input);
  }
});

test('Separate releases can disclose the same file, and historical source is not overwritten', () => {
  const second = source.replace('401', '400');
  const { snapshots, issues } = inspectDisclosure(records() + '\n\n' + records({ ...row, assertions: { 'response.status': 400 } }, second));
  assert.deepEqual(issues, []);
  assert.deepEqual(snapshots.map(s => [s.path, s.source, s.rows[0].expected]), [[file, source, 401], [file, second, 400]]);
});
