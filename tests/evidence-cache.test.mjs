// Given/When/Then over the reconciliation cache: the key of one evidence question, its on-disk
// round trip, and fail-open reads. Pure file behavior in a temporary directory; no Git, no model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { evidenceCacheDir, evidenceCacheKey, readEvidenceCache, writeEvidenceCache } from '../src/native/evidence/cache.mjs';

const base = { baseSha: 'a'.repeat(40), recordsSha256: 'b'.repeat(64), testFiles: [{ path: 'x_test.go', content: 'assert 1\n' }] };

test('Given the same base, records and test bytes, When the key is taken twice, Then it is identical and order-free', () => {
  const files = [
    { path: 'b_test.go', content: 'two\n' },
    { path: 'a_test.go', content: 'one\n' },
  ];
  const first = evidenceCacheKey({ baseSha: base.baseSha, recordsSha256: base.recordsSha256, testFiles: files });
  const second = evidenceCacheKey({ baseSha: base.baseSha, recordsSha256: base.recordsSha256, testFiles: [...files].reverse() });
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);
});

test('Given a changed records hash, base or test byte, When the key is taken, Then it differs', () => {
  const key = evidenceCacheKey(base);
  assert.notEqual(evidenceCacheKey({ ...base, inputs: ['different policy'] }), key);
  assert.notEqual(evidenceCacheKey({ ...base, recordsSha256: 'c'.repeat(64) }), key);
  assert.notEqual(evidenceCacheKey({ ...base, baseSha: 'd'.repeat(40) }), key);
  assert.notEqual(evidenceCacheKey({ ...base, testFiles: [{ path: 'x_test.go', content: 'assert 2\n' }] }), key);
});

test('Given the same base, records and bytes in another repository, When the key is taken, Then repository identity keeps the questions apart', () => {
  const input = { baseSha: base.baseSha, recordsSha256: base.recordsSha256, files: [{ path: 'feature.mjs', content: 'x\n' }] };
  const first = evidenceCacheKey({ ...input, repoIdentity: 'repo-a' });
  const second = evidenceCacheKey({ ...input, repoIdentity: 'repo-b' });
  assert.notEqual(second, first);
  assert.equal(evidenceCacheKey({ ...input, repoIdentity: 'repo-a' }), first, 'the same repository asks the same question again');
});

test('Given both files and testFiles inputs, When the key is taken, Then the staged-files list wins', () => {
  const files = [{ path: 'feature.mjs', content: 'staged\n' }];
  const both = evidenceCacheKey({ baseSha: base.baseSha, recordsSha256: base.recordsSha256, files, testFiles: base.testFiles });
  const filesOnly = evidenceCacheKey({ baseSha: base.baseSha, recordsSha256: base.recordsSha256, files });
  assert.equal(both, filesOnly);
});

test('Given a changed non-test file byte, When the key is taken over all staged files, Then it differs', () => {
  const files = [{ path: 'feature.mjs', content: 'export const feature = 2;\n' }];
  const key = evidenceCacheKey({ baseSha: base.baseSha, recordsSha256: base.recordsSha256, files });
  const other = evidenceCacheKey({
    baseSha: base.baseSha,
    recordsSha256: base.recordsSha256,
    files: [{ path: 'feature.mjs', content: 'export const feature = 3;\n' }],
  });
  assert.notEqual(other, key, 'the reconciler reads the changed code too, so its bytes are part of the question');
});

test('Given a stored result, When it is read back, Then the same result returns; a malformed entry is a miss', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evidence-cache-'));
  try {
    const key = evidenceCacheKey(base);
    assert.equal(await readEvidenceCache(dir, key), null, 'an absent entry is a miss');
    const result = { status: 'ok', checks: [{ id: 'E1', verdict: 'ok' }] };
    assert.equal(await writeEvidenceCache(dir, key, result), true);
    assert.deepEqual(await readEvidenceCache(dir, key), result);
    await writeFile(path.join(dir, `${key}.json`), '{broken');
    assert.equal(await readEvidenceCache(dir, key), null, 'a malformed entry is a miss, never an error');
    assert.equal(await writeEvidenceCache(dir, '', result), false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Given an environment override, When the cache dir is resolved, Then it is honored; otherwise it lives under ~/.omp', () => {
  assert.equal(evidenceCacheDir({ env: { OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR: 'relative-cache' } }), path.resolve('relative-cache'));
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
  assert.equal(evidenceCacheDir({ env: {} }), path.join(home, '.omp', 'review-kit-evidence-cache'));
});
