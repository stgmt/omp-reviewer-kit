// Given/When/Then over the diff budget: how it is configured and when it refuses a review before any
// model runs. Pure: no Git, no filesystem, no environment mutation.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_PATHS, DEFAULT_UNIT, UNIT_REASONS, assessDiff, assessUnit, formatDiffSize, formatSplitSuggestion, formatUnitSuggestion, readDiffBudget, readUnitBudget, suggestSplit, suggestSplitByLoad } from '../src/domain/diff-budget.mjs';

test('Given no configuration, When the budget is read, Then it is the documented default', () => {
  assert.deepEqual(readDiffBudget({ env: {} }), { ok: true, enabled: true, maxPaths: DEFAULT_MAX_PATHS, maxBytes: DEFAULT_MAX_BYTES, raw: '' });
  assert.equal(DEFAULT_MAX_PATHS, 40);
  assert.equal(DEFAULT_MAX_BYTES, 1_500_000);
});

test('Given off, When the budget is read, Then the check is disabled', () => {
  assert.deepEqual(readDiffBudget({ env: { OMP_REVIEW_KIT_MAX_DIFF: 'off' } }), { ok: true, enabled: false, maxPaths: null, maxBytes: null, raw: 'off' });
});

test('Given paths and megabytes, When the budget is read, Then both limits are used', () => {
  assert.deepEqual(readDiffBudget({ env: { OMP_REVIEW_KIT_MAX_DIFF: '20/2.5' } }), { ok: true, enabled: true, maxPaths: 20, maxBytes: 2_500_000, raw: '20/2.5' });
});

test('Given only a path count, When the budget is read, Then the default byte limit is kept', () => {
  assert.deepEqual(readDiffBudget({ env: { OMP_REVIEW_KIT_MAX_DIFF: '20' } }), { ok: true, enabled: true, maxPaths: 20, maxBytes: DEFAULT_MAX_BYTES, raw: '20' });
});

test('Given a malformed value, When the budget is read, Then it is refused instead of silently defaulting', () => {
  for (const raw of ['abc', '0', '40/x', '-1', '40/0']) {
    const budget = readDiffBudget({ env: { OMP_REVIEW_KIT_MAX_DIFF: raw } });
    assert.equal(budget.ok, false, raw);
    assert.equal(budget.error, `diff budget invalid: ${raw}`);
  }
});

test('Given more paths than the budget, When the diff is assessed, Then it is refused with the observed numbers', () => {
  const budget = readDiffBudget({ env: {} });
  assert.deepEqual(assessDiff({ paths: 41, bytes: 1024 }, budget), { refused: true, reason: 'too-many-paths', paths: 41, bytes: 1024, maxPaths: 40, maxBytes: DEFAULT_MAX_BYTES });
  assert.equal(assessDiff({ paths: 40, bytes: 1024 }, budget).refused, false);
});

test('Given more bytes than the budget, When the diff is assessed, Then it is refused', () => {
  const budget = readDiffBudget({ env: {} });
  const result = assessDiff({ paths: 3, bytes: DEFAULT_MAX_BYTES + 1 }, budget);
  assert.equal(result.refused, true);
  assert.equal(result.reason, 'patch-too-large');
});

test('Given a disabled budget, When any diff is assessed, Then it is never refused', () => {
  const budget = readDiffBudget({ env: { OMP_REVIEW_KIT_MAX_DIFF: 'off' } });
  assert.deepEqual(assessDiff({ paths: 5000, bytes: 999_999_999 }, budget), { refused: false, reason: null, paths: 5000, bytes: 999_999_999, maxPaths: null, maxBytes: null });
  assert.equal(assessDiff({ paths: 5000, bytes: 1 }, budget).refused, false);
});

test('Given 46 paths over a 40-path budget, When a split is suggested, Then chunks fit the budget, cover every path, and keep directories together', () => {
  const paths = [
    ...Array.from({ length: 30 }, (_, i) => `gateway/model/file_${i}.go`),
    ...Array.from({ length: 16 }, (_, i) => `web/src/page_${i}.tsx`),
  ];
  const suggestion = suggestSplit(paths, { maxPaths: 40 });
  assert.ok(suggestion);
  assert.equal(suggestion.totalPaths, 46);
  assert.ok(suggestion.chunks.every(chunk => chunk.count <= 40), JSON.stringify(suggestion.chunks.map(c => c.count)));
  assert.equal(suggestion.chunks.reduce((sum, chunk) => sum + chunk.count, 0), 46);
  assert.deepEqual(suggestion.chunks.map(chunk => chunk.count), [30, 16]);
  assert.match(suggestion.chunks[0].label, /gateway/);
  assert.match(suggestion.chunks[1].label, /web/);
  const lines = formatSplitSuggestion(suggestion);
  assert.match(lines[0], /46 path\(s\) in 2 commit\(s\) of at most 40 paths each/);
  assert.match(lines[1], /commit 1: 30 path\(s\)/);
});

test('Given one directory larger than the budget, When a split is suggested, Then it is chunked in order at the budget', () => {
  const paths = Array.from({ length: 85 }, (_, i) => `src/file_${String(i).padStart(2, '0')}.mjs`);
  const suggestion = suggestSplit(paths, { maxPaths: 40 });
  assert.deepEqual(suggestion.chunks.map(chunk => chunk.count), [40, 40, 5]);
  assert.equal(suggestion.chunks[0].paths[0], 'src/file_00.mjs');
  assert.equal(suggestion.chunks[1].paths[0], 'src/file_40.mjs');
});

test('Given no usable budget or paths, When a split is suggested, Then none is offered', () => {
  assert.equal(suggestSplit([], { maxPaths: 40 }), null);
  assert.equal(suggestSplit(['a.mjs'], { maxPaths: null }), null);
  assert.equal(suggestSplit(['a.mjs'], { maxPaths: 0 }), null);
  assert.deepEqual(formatSplitSuggestion(null), []);
});

test('Given byte counts, When they are formatted, Then they are readable and never NaN', () => {
  assert.equal(formatDiffSize(512), '512 B');
  assert.equal(formatDiffSize(2048), '2.0 KB');
  assert.equal(formatDiffSize(1_800_000), '1.8 MB');
  assert.equal(formatDiffSize(undefined), 'unknown');
});

// The review unit is a recommendation, never a refusal: these tests pin the boundary (a diff exactly
// on the limit is not over), the stable reason tokens, and the deterministic split it proposes.
test('Given no configuration, When the review unit is read, Then it is the documented soft block', () => {
  assert.deepEqual(readUnitBudget({ env: {} }), { ok: true, enabled: true, paths: 10, kilobytes: 200, assertions: 40, raw: '' });
  assert.deepEqual(DEFAULT_UNIT, { paths: 10, kilobytes: 200, assertions: 40 });
  assert.ok(Object.isFrozen(DEFAULT_UNIT), 'the default unit is frozen');
});

test('Given paths, kilobytes and an optional obligation count, When the unit is read, Then every part is used', () => {
  assert.deepEqual(readUnitBudget({ env: { OMP_REVIEW_KIT_MAX_UNIT: '8/120/25' } }), { ok: true, enabled: true, paths: 8, kilobytes: 120, assertions: 25, raw: '8/120/25' });
  assert.deepEqual(readUnitBudget({ env: { OMP_REVIEW_KIT_MAX_UNIT: ' 8/120 ' } }), { ok: true, enabled: true, paths: 8, kilobytes: 120, assertions: 40, raw: '8/120' });
});

test('Given off, When the unit is read, Then the recommendation is disabled and nothing is over', () => {
  const unit = readUnitBudget({ env: { OMP_REVIEW_KIT_MAX_UNIT: 'off' } });
  assert.deepEqual(unit, { ok: true, enabled: false, paths: null, kilobytes: null, assertions: null, raw: 'off' });
  assert.deepEqual(assessUnit({ paths: 5000, bytes: 9_000_000_000, assertions: 999 }, unit), {
    over: false,
    metrics: { paths: 5000, kilobytes: 9_000_000, assertions: 999 },
    limits: null,
    reasons: [],
  });
});

test('Given a malformed unit value, When the unit is read, Then it is refused instead of silently defaulting', () => {
  for (const raw of ['abc', '10', '10/', '/200', '0/200/40', '10/0/40', '10/200/0', '-1/200/40', '10/200/40/1']) {
    const unit = readUnitBudget({ env: { OMP_REVIEW_KIT_MAX_UNIT: raw } });
    assert.equal(unit.ok, false, raw);
    assert.equal(unit.error, `review unit invalid: ${raw}`);
  }
});

test('Given a diff exactly on every unit limit, When it is assessed, Then it is not over', () => {
  const unit = readUnitBudget({ env: {} });
  assert.deepEqual(assessUnit({ paths: 10, bytes: 200_000, assertions: 40 }, unit), {
    over: false,
    metrics: { paths: 10, kilobytes: 200, assertions: 40 },
    limits: { paths: 10, kilobytes: 200, assertions: 40 },
    reasons: [],
  });
  assert.equal(assessUnit({ paths: 11, bytes: 200_000, assertions: 40 }, unit).over, true);
});

test('Given one unit limit passed, When the diff is assessed, Then exactly that reason is reported', () => {
  const unit = readUnitBudget({ env: {} });
  assert.deepEqual(assessUnit({ paths: 11, bytes: 1_000, assertions: 0 }, unit).reasons, [UNIT_REASONS.paths]);
  assert.deepEqual(assessUnit({ paths: 1, bytes: 200_001, assertions: 0 }, unit).reasons, [UNIT_REASONS.kilobytes]);
  assert.deepEqual(assessUnit({ paths: 1, bytes: 1_000, assertions: 41 }, unit).reasons, [UNIT_REASONS.assertions]);
});

test('Given every unit limit passed, When the diff is assessed, Then the reasons keep the documented order', () => {
  const unit = readUnitBudget({ env: {} });
  const result = assessUnit({ paths: 17, bytes: 412_000, assertions: 68 }, unit);
  assert.equal(result.over, true);
  assert.deepEqual(result.metrics, { paths: 17, kilobytes: 412, assertions: 68 });
  assert.deepEqual(result.reasons, ['unit-too-many-paths', 'unit-too-many-kilobytes', 'unit-too-many-assertions']);
});

test('Given negative or missing measurements, When the diff is assessed, Then the load floors at zero and nothing is over', () => {
  const unit = readUnitBudget({ env: {} });
  assert.deepEqual(assessUnit({ paths: -5, bytes: -1_000, assertions: -1 }, unit), {
    over: false,
    metrics: { paths: 0, kilobytes: 0, assertions: 0 },
    limits: { paths: 10, kilobytes: 200, assertions: 40 },
    reasons: [],
  });
  assert.deepEqual(assessUnit({}, unit).metrics, { paths: 0, kilobytes: 0, assertions: 0 });
});

test('Given no ceiling or no paths, When a split is suggested by load, Then none is offered', () => {
  assert.equal(suggestSplitByLoad([], [1], { maxPaths: 10 }), null);
  assert.equal(suggestSplitByLoad(['a.mjs'], [1]), null);
  assert.equal(suggestSplitByLoad(['a.mjs'], [1], { maxPaths: 0, maxBytes: 0 }), null);
  assert.equal(suggestSplitByLoad(null, null, { maxBytes: 1_000 }), null);
  assert.deepEqual(formatUnitSuggestion(null, null), []);
  assert.deepEqual(formatUnitSuggestion(null, { chunks: [] }), []);
});

test('Given the same input twice, When a split is suggested by load, Then both suggestions are deep-equal', () => {
  const paths = [
    ...Array.from({ length: 9 }, (_, i) => `src/domain/module_${i}.mjs`),
    ...Array.from({ length: 5 }, (_, i) => `tests/module_${i}.test.mjs`),
    ...Array.from({ length: 3 }, (_, i) => `docs/page_${i}.md`),
    ...Array.from({ length: 2 }, (_, i) => `package_${i}.json`),
  ];
  const sizes = paths.map((_, i) => (i * 7_919) % 90_000);
  const first = suggestSplitByLoad(paths, sizes, { maxPaths: 10, maxBytes: 200_000, maxExecutableBytes: 120_000 });
  const second = suggestSplitByLoad(paths, sizes, { maxPaths: 10, maxBytes: 200_000, maxExecutableBytes: 120_000 });
  assert.ok(first);
  assert.deepEqual(second, first);
  assert.equal(first.totalPaths, paths.length);
  assert.equal(first.totalBytes, sizes.reduce((sum, size) => sum + size, 0));
  const placed = first.chunks.flatMap(chunk => chunk.paths);
  assert.equal(placed.length, paths.length);
  assert.deepEqual([...placed].sort(), [...paths].sort());
});

test('Given files that fit the path budget but not the byte budget, When a split is suggested by load, Then the bytes force two chunks', () => {
  const paths = ['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'docs/x.md', 'docs/y.md', 'docs/z.md', 'docs/w.md'];
  const sizes = [3_000, 3_000, 3_000, 3_000, 1_000, 1_000, 1_000, 1_000];
  assert.equal(suggestSplitByLoad(paths, sizes, { maxPaths: 10 }).chunks.length, 1);
  const byLoad = suggestSplitByLoad(paths, sizes, { maxPaths: 10, maxBytes: 10_000 });
  assert.deepEqual(byLoad.chunks.map(chunk => chunk.count), [3, 5]);
  assert.ok(byLoad.chunks.every(chunk => chunk.bytes <= 10_000), JSON.stringify(byLoad.chunks.map(chunk => chunk.bytes)));
  assert.equal(byLoad.totalBytes, 16_000);
  assert.deepEqual(byLoad.chunks.flatMap(chunk => chunk.paths).sort(), [...paths].sort());
});

test('Given more paths than the path ceiling, When a split is suggested by load, Then every chunk fits it and no path is lost', () => {
  const paths = Array.from({ length: 12 }, (_, i) => `src/file_${String(i).padStart(2, '0')}.mjs`);
  const suggestion = suggestSplitByLoad(paths, paths.map(() => 10), { maxPaths: 5 });
  assert.deepEqual(suggestion.chunks.map(chunk => chunk.count), [5, 5, 2]);
  assert.deepEqual(suggestion.chunks.flatMap(chunk => chunk.paths), paths);
  assert.equal(suggestion.maxPaths, 5);
  assert.equal(suggestion.maxBytes, null);
});

test('Given one file larger than the byte budget, When a split is suggested by load, Then it keeps a chunk of its own and is never sliced', () => {
  const paths = ['src/huge.mjs', 'src/small.mjs', 'tests/small.test.mjs'];
  const sizes = [500_000, 100, 200];
  const suggestion = suggestSplitByLoad(paths, sizes, { maxPaths: 10, maxBytes: 200_000 });
  const oversized = suggestion.chunks.filter(chunk => chunk.oversized);
  assert.deepEqual(oversized, [{ index: 1, label: 'src (executable)', count: 1, bytes: 500_000, oversized: true, paths: ['src/huge.mjs'] }]);
  assert.equal(suggestion.chunks.length, 2);
  assert.equal(suggestion.chunks[1].oversized, false);
  assert.deepEqual([...suggestion.chunks[1].paths].sort(), ['src/small.mjs', 'tests/small.test.mjs']);
});

test('Given sizes for some paths only, When a split is suggested by load, Then a missing or negative size counts as zero', () => {
  const paths = ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'];
  const sizes = new Map([['src/a.mjs', 150_000], ['src/b.mjs', -5]]);
  const suggestion = suggestSplitByLoad(paths, sizes, { maxPaths: 10, maxBytes: 200_000 });
  assert.equal(suggestion.totalBytes, 150_000);
  assert.deepEqual(suggestion.chunks.map(chunk => [chunk.count, chunk.bytes]), [[3, 150_000]]);
  assert.deepEqual(suggestion.chunks[0].paths, paths);
});

test('Given many chunks, When the unit suggestion is formatted, Then it stops at 8 lines and drops no path into the tail', () => {
  const unit = readUnitBudget({ env: {} });
  const assessment = assessUnit({ paths: 17, bytes: 412_000, assertions: 68 }, unit);
  const chunks = Array.from({ length: 10 }, (_, i) => ({
    index: i + 1,
    label: `group_${i} (executable)`,
    count: 1,
    bytes: 1_000 * (i + 1),
    oversized: false,
    paths: [`hidden/chunk_${i}.mjs`],
  }));
  const lines = formatUnitSuggestion(assessment, { chunks, totalPaths: 10, totalBytes: 55_000, maxPaths: 10, maxBytes: 200 });
  assert.equal(lines.length, 8);
  assert.equal(lines[0], 'review unit: 17 path(s), 412 KB, 68 obligation(s) — over 10/200/40');
  assert.equal(lines[1], '  chunk 1: 1 path(s), 1 KB — group_0 (executable) (hidden/chunk_0.mjs)');
  assert.equal(lines.at(-1), '  … (+4 more chunk(s))');
  const text = lines.join('\n');
  for (let i = 6; i < 10; i += 1) {
    assert.ok(!text.includes(`hidden/chunk_${i}.mjs`), `dropped chunk ${i + 1} leaks no path`);
    assert.ok(!text.includes(`chunk ${i + 1}:`), `dropped chunk ${i + 1} leaks no line`);
  }
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(text), 'no emoji');
});

test('Given a disabled or a satisfied unit, When the unit suggestion is formatted, Then the first line says so', () => {
  const off = readUnitBudget({ env: { OMP_REVIEW_KIT_MAX_UNIT: 'off' } });
  assert.deepEqual(formatUnitSuggestion(assessUnit({ paths: 2, bytes: 1_000 }, off), null), [
    'review unit: 2 path(s), 1 KB, 0 obligation(s) — unit check off',
  ]);
  const unit = readUnitBudget({ env: {} });
  assert.deepEqual(formatUnitSuggestion(assessUnit({ paths: 2, bytes: 1_000, assertions: 3 }, unit), null), [
    'review unit: 2 path(s), 1 KB, 3 obligation(s) — within 10/200/40',
  ]);
});
