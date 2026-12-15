import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildRecordIndex, filterEvidenceChecks, sha256, validateEvidenceCitations } from '../src/native/evidence/manifest.mjs';
import { createMeasurementIndex } from '../src/native/evidence/measurement-index.mjs';

const sample = { scenario: 'warm', provider: 'api', live: true, unit: 'ms', timing: { latency: 42, ready: true } };
const records = [
  '## Timing', 'Behavior: external-provider', 'Covers: src/request.js',
  JSON.stringify({ ...sample, scenario: 'cold', timing: { latency: 1 } }),
  JSON.stringify(sample), JSON.stringify({ ...sample, unit: 's', timing: { latency: 2 } }),
].join('\n');
const assertion = {
  id: 'check-1', test_path: 'tests/timing.js', test_line: 3, record_id: 'E-timing-1', record: JSON.stringify(sample),
  behavior_kind: 'external-provider', scenario: 'warm', field: 'timing.latency', unit: 'ms', value_type: 'number',
  expected: '42', verdict: 'not_proven', reason: 'needs a measurement',
};

function base(text = records, manifest = {}) {
  return {
    records: text, manifest, sections: buildRecordIndex(text, manifest), minObservations: 0, repoIdentity: 'repo', kitVersion: '1',
    agentsDigest: 'agents', policy: 'policy', context: { evidence_ids: ['E-timing-1'] }, objections: [],
  };
}

function compare(inputs, index, checks, changedPaths = [assertion.test_path], snapshotDir) {
  const answer = { status: 'not_proven', checks };
  const scope = { records: inputs.records, sections: inputs.sections, changedPaths };
  const cold = filterEvidenceChecks(answer, scope);
  const indexed = filterEvidenceChecks(answer, { ...scope, rowsFor: index.rowsFor });
  assert.deepEqual(indexed, cold);
  if (snapshotDir) assert.deepEqual(validateEvidenceCitations({ checks: indexed.evidence.checks, snapshotDir, records: inputs.records }), []);
  return indexed.evidence.checks.map(check => check.verdict);
}

test('Given two typed questions about one sample, only that sample is decoded once; each comparison runs again', async () => {
  const inputs = base();
  const index = await createMeasurementIndex(inputs);
  const checks = [assertion, { ...assertion, expected: '7' }, { ...assertion, field: 'timing.ready', value_type: 'boolean', expected: 'true' }];
  assert.deepEqual(compare(inputs, index, checks), ['ok', 'conflict', 'ok']);
  assert.equal(index.stats.decodedRows, 1);
  assert.deepEqual(compare(inputs, index, [{ ...assertion, unit: 's' }, { ...assertion, unit: 'bytes' }]), ['conflict', 'not_proven']);
  assert.equal(index.stats.decodedRows, 2);
});

async function temporaryCache(t) {
  const dir = await mkdtemp(path.resolve('.measurement-index-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

test('Given two snapshots with the same base, only offsets cross trees; fresh questions, scope and test paths still decide', async t => {
  const dir = await temporaryCache(t);
  const first = base();
  const cold = await createMeasurementIndex({ dir, ...first });
  assert.equal(cold.hit, false);
  assert.deepEqual(compare(first, cold, [assertion]), ['ok']);
  const next = base();
  const warm = await createMeasurementIndex({ dir, ...next });
  assert.equal(warm.hit, true);
  assert.equal(warm.key, cold.key);
  assert.equal(warm.stats.decodedRows, 0);
  const changed = { ...assertion, expected: '43', test_line: 20, test_path: 'tests/new.js' };
  assert.deepEqual(compare(next, warm, [changed]), []);
  assert.equal(warm.stats.decodedRows, 0, 'suppressed checks never query the index');
  assert.deepEqual(compare(next, warm, [changed], ['src/request.js']), ['conflict']);
  assert.deepEqual(compare(next, warm, [
    assertion, { ...assertion, behavior_kind: 'internal-test' }, { ...assertion, field: 'unknown' },
    { ...assertion, verdict: 'conflict', reason: 'assertion contradicted' }, { ...assertion, missing_fields: ['something'] },
    { ...assertion, value_type: 'string' }, { ...assertion, scenario: 'cold' },
  ]), ['ok', 'not_proven', 'not_proven', 'not_proven', 'not_proven', 'not_proven', 'conflict']);
  assert.deepEqual(compare(next, warm, []), []);
  const saved = await readFile(path.join(dir, `measurements-${warm.key}.json`), 'utf8');
  assert.doesNotMatch(saved, /tests\/|timing|latency|provider|check-1|verdict|assertion|warm|cold/i);
});

test('Given a new consumer in another snapshot, default disk reuse of a wide table answers only the current checks', async t => {
  const dir = await temporaryCache(t);
  const small = await createMeasurementIndex({ dir, ...base(), minObservations: undefined });
  assert.equal(small.key, null, 'small records stay in memory by default');
  const fields = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`f${i}`, i]));
  const text = `${records}\n` + Array.from({ length: 1000 }, (_, i) =>
    JSON.stringify({ ...fields, ...sample, scenario: `job-${i}` })).join('\n');
  for (const [pathName, expected, verdict] of [['timer.js', '42', 'ok'], ['new-consumer.js', '99', 'conflict']]) {
    const snapshotDir = await temporaryCache(t);
    await writeFile(path.join(snapshotDir, pathName), `assert(latency === ${expected});`);
    const inputs = base(text);
    const index = await createMeasurementIndex({ dir, ...inputs, minObservations: undefined });
    assert.equal(index.hit, pathName === 'new-consumer.js');
    const checks = [{ ...assertion, id: pathName, test_path: pathName, test_line: 1, expected }];
    assert.deepEqual(compare(inputs, index, checks, [pathName], snapshotDir), [verdict]);
    assert.equal(index.stats.decodedRows, 1);
  }
});

test('Given changed test bytes, a warm lookup never supplies a previous citation or verdict', async t => {
  const dir = await temporaryCache(t);
  const check = { ...assertion, test_path: 'sample.test.js' };
  const file = path.join(dir, check.test_path);
  for (const [source, expected, verdict, invalid] of [
    [null, '42', 'ok', true], ['// test\n\nassert(latency === 42)', '42', 'ok', false],
    ['// test\n\nassert(latency === 1)', '1', 'conflict', false], ['// test removed', '1', 'conflict', true],
  ]) {
    if (source !== null) await writeFile(file, source);
    const inputs = base();
    const index = await createMeasurementIndex({ dir, ...inputs });
    assert.equal(index.hit, source !== null);
    const checks = [{ ...check, expected }];
    const scope = { ...inputs, changedPaths: [check.test_path] };
    const raw = { status: 'not_proven', checks };
    const actual = filterEvidenceChecks(raw, { ...scope, rowsFor: index.rowsFor });
    assert.deepEqual(actual, filterEvidenceChecks(raw, scope));
    assert.equal(actual.evidence.status, verdict);
    const reasons = validateEvidenceCitations({ checks: actual.evidence.checks, snapshotDir: dir, records });
    assert.equal(reasons.length, Number(invalid));
  }
});

test('Given identical scenario and unit across classes, the fresh check still selects its own kind, outcome and test name', async t => {
  const dir = await temporaryCache(t);
  const internal = { scenario: 'warm', unit: 'ms', test_name: 'timer', outcome: 'PASS', assertions: { timing: { latency: 9 } } };
  const deployment = { scenario: 'warm', unit: 'ms', executed: true, fake: 'clock', effect: { timing: { latency: 4 } } };
  const text = ['## Timing', ...[sample, internal, deployment].map(row => JSON.stringify(row))].join('\n');
  await createMeasurementIndex({ dir, ...base(text) });
  const inputs = base(text);
  const index = await createMeasurementIndex({ dir, ...inputs });
  const named = { ...assertion, behavior_kind: 'internal-test', test_name: 'timer', expected: '9' };
  const executed = { ...assertion, behavior_kind: 'deployment-execution', expected: '4' };
  assert.equal(index.hit, true);
  assert.deepEqual(compare(inputs, index, [assertion, named, { ...named, test_name: 'other' }, executed,
    { ...executed, expected: '42' }]), ['ok', 'ok', 'not_proven', 'ok', 'conflict']);
  assert.equal(index.stats.decodedRows, 3);
});

const conflicting = JSON.stringify({ ...sample, timing: { latency: 43 } });

test('Given a warm index, changes to base bytes, declarations or host inputs miss; added and deleted measurements count', async t => {
  const dir = await temporaryCache(t);
  const original = await createMeasurementIndex({ dir, ...base() });
  const without = records.replace(`${JSON.stringify(sample)}\n`, '');
  const duplicate = `${records}\n## Timing [E-timing-1]\n${JSON.stringify(sample)}`;
  for (const [inputs, expected] of [
    [base(`${records}\n${conflicting}`), 'not_proven'], [base(without), 'not_proven'],
    [base(records.replace(JSON.stringify(sample), conflicting)), 'conflict'], [base(duplicate), 'not_proven'],
    [base(records.replaceAll('\n', '\r\n')), 'ok'],
    [base(records, { sections: [{ id: assertion.record_id, test_path: 'tests/other.js' }] }), 'not_proven'],
    ...Object.entries({ repoIdentity: 'different', kitVersion: '2', agentsDigest: 'changed', policy: 'off',
      context: { evidence_ids: [] }, objections: ['dispute'] }).map(([field, value]) => [{ ...base(), [field]: value }, 'ok']),
  ]) {
    const index = await createMeasurementIndex({ dir, ...inputs });
    assert.notEqual(index.key, original.key);
    assert.equal(index.hit, false);
    assert.deepEqual(compare(inputs, index, [assertion]), [expected]);
  }
  const restored = base();
  const index = await createMeasurementIndex({ dir, ...restored });
  assert.equal(index.hit, true);
  assert.deepEqual(compare(restored, index, [assertion]), ['ok']);
});

test('Given a corrupt or forged index, even a new checksum cannot hide a contradictory row or change its scenario', async t => {
  const dir = await temporaryCache(t);
  const inputs = base(`${records}\n${conflicting}`);
  const original = await createMeasurementIndex({ dir, ...inputs });
  const file = path.join(dir, `measurements-${original.key}.json`);
  const entry = JSON.parse(await readFile(file, 'utf8'));
  const forged = positions => {
    const offsets = [positions];
    return JSON.stringify({ ...entry, offsets, digest: sha256(JSON.stringify(offsets)) });
  };
  const [offsets] = entry.offsets;
  for (const invalid of [
    '{broken', JSON.stringify({ ...entry, key: 'other' }), JSON.stringify({ ...entry, digest: 'bad' }),
    forged(offsets.slice(0, -3)), forged(offsets.slice(3)), forged(offsets.with(4, offsets[1])),
    forged(offsets.with(3, offsets[3] + 1)), forged(offsets.with(1, -1)), forged(offsets.with(2, 1.5)),
  ]) {
    await writeFile(file, invalid);
    const result = await createMeasurementIndex({ dir, ...inputs });
    assert.equal(result.hit, false);
    assert.deepEqual(compare(inputs, result, [assertion]), ['not_proven']);
  }
  const unavailable = await createMeasurementIndex({ dir: file, ...inputs });
  assert.equal(unavailable.hit, false);
  assert.deepEqual(compare(inputs, unavailable, [assertion]), ['not_proven']);
});

test('Given a mixed section, KEY blocks, repeated names and legacy citations keep their original interpretation', async () => {
  const keyed = 'scenario=warm\nunit=ms\nprovider=api\nlive=true\ntiming={"latency":42}';
  for (const [body, expected] of [
    [keyed, 'ok'], [`${keyed}\nunit=ms`, 'not_proven'], [`${keyed}\n${conflicting}`, 'not_proven'],
    [keyed.replace('live=true', '\nlive=true'), 'not_proven'],
  ]) {
    const inputs = base(`## Timing\n${body}`);
    const index = await createMeasurementIndex(inputs);
    assert.deepEqual(compare(inputs, index, [assertion, assertion]), [expected, expected]);
    if (body === keyed) assert.equal(index.stats.decodedRows, 1);
  }
  const inputs = base('## Timing\nprovider response normal');
  const index = await createMeasurementIndex(inputs);
  const legacy = { id: assertion.record_id, record: 'provider response', observed: 'normal', expected: 'normal', verdict: 'ok' };
  assert.deepEqual(compare(inputs, index, [legacy, { ...legacy, record: 'invented text' }]), ['ok', 'not_proven']);
  assert.equal(index.stats.decodedRows, 0);
});

test('Given scenario and unit pairs that concatenate to the same string, When rows are looked up, Then each query gets only its own rows', async () => {
  const text = ['## Timing', 'Behavior: external-provider',
    JSON.stringify({ ...sample, scenario: 'a|b', unit: 'c' }),
    JSON.stringify({ ...sample, scenario: 'a', unit: 'b|c' })].join('\n');
  const inputs = base(text);
  const index = await createMeasurementIndex(inputs);
  const section = inputs.sections[0];
  assert.deepEqual(index.rowsFor(section, { scenario: 'a|b', unit: 'c' }).map(row => row.scenario), ['a|b']);
  assert.deepEqual(index.rowsFor(section, { scenario: 'a', unit: 'b|c' }).map(row => row.scenario), ['a']);
});
