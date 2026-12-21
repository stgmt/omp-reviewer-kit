import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageHandoff } from '../src/native/stage-facts.mjs';

test('Given two behaviors at one site, when Hunter repeats one, then the second remains unanswered', () => {
  const site = { file_path: 'transfer.js', line_start: 4, line_end: 4 };
  const a = { ...site, behavior: 'negative amount', covering_test: null };
  const b = { ...site, behavior: 'empty destination', covering_test: null };
  const statuses = (gaps, excluded, second = b) => coverageHandoff({ coverage_map: [a, second] },
    [{ lane: 'correctness', data: { coverage_gaps: gaps, suppressed_coverage_items: excluded } }], 'full').map(row => row.status);
  assert.deepEqual(statuses([a, a], [{ ...site, ground: 'legacy' }]), ['duplicate', 'missing']);
  assert.deepEqual(statuses([{ ...a, severity: 'advisory' }], [{ ...b, ground: 'not executable' }]), ['gap', 'excluded']);
  assert.deepEqual(statuses([a], [], { ...b, covering_test: 'transfer.test.js:12' }), ['gap', 'test-cited']);
});
