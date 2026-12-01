// Given/When/Then over the one bounded file read every analysis extractor shares: the cap, the
// unreadable stages and the optional NUL rejection. No parser and no repository are involved.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readBoundedSource } from '../src/native/bounded-source.mjs';

async function withFile(content, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bounded-source-'));
  const file = path.join(dir, 'file.mjs');
  try {
    await writeFile(file, content);
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

test('Given a file inside the cap, When it is read, Then its source is returned', async () => {
  await withFile('export const a = 1;\n', async file => {
    const result = await readBoundedSource(file, { maxFileBytes: 1024 });
    assert.equal(result.source, 'export const a = 1;\n');
  });
});

test('Given a file over the cap, When it is read, Then the caller gets the reason it chose', async () => {
  await withFile('x'.repeat(64), async file => {
    const result = await readBoundedSource(file, { maxFileBytes: 8, tooLargeReason: 'too-large' });
    assert.equal(result.reason, 'too-large');
    assert.equal(result.stage, 'size');
  });
});

test('Given a missing file, When it is read, Then it is unreadable at the stat stage', async () => {
  const result = await readBoundedSource(path.join(tmpdir(), 'no-such-bounded-file'), {});
  assert.equal(result.reason, 'unreadable');
  assert.equal(result.stage, 'stat');
});

test('Given NUL bytes and rejectNul, When it is read, Then the content is unreadable', async () => {
  await withFile('a\u0000b', async file => {
    const result = await readBoundedSource(file, { rejectNul: true });
    assert.equal(result.reason, 'unreadable');
    assert.equal(result.stage, 'content');
  });
});
