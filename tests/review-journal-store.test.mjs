// The journal on disk: atomic writes, foreign files ignored, retention that never removes the newest
// review. Real file system in a temporary directory, no mocks.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir, utimes, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  journalDir,
  journalRootDir,
  pruneJournals,
  readJournal,
  readStageEntry,
  stageFileName,
  writeJournal,
  writeStageEntry,
} from '../src/infra/review-journal-store.mjs';

async function tempRoot() {
  return mkdtemp(path.join(tmpdir(), 'review-journal-'));
}

test('Given a journal record, When it is written and read back, Then it is the same document', async () => {
  const root = await tempRoot();
  try {
    const record = { schema: 'review-journal@1', key: 'k1', state: 'done', verdict: { pass: true, verdict: 'PASS', reasons: [] } };
    const file = await writeJournal(root, 'k1', record);
    assert.ok(file && file.endsWith('journal.json'));
    assert.deepEqual(await readJournal(root, 'k1'), record);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given no journal for a key, When it is read, Then the answer is null rather than an error', async () => {
  const root = await tempRoot();
  try {
    assert.equal(await readJournal(root, 'missing'), null);
    assert.equal(await readStageEntry(root, 'missing', 'review-context-scout'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given a stage entry, When it is written and read back, Then the lane in its id survives the file name', async () => {
  const root = await tempRoot();
  try {
    const entry = { schema: 'review-stage@1', key: 'k1', stageId: 'review-risk-hunter:correctness', lane: 'correctness', exitCode: 0 };
    await writeStageEntry(root, 'k1', 'review-risk-hunter:correctness', entry);
    const file = path.join(journalDir(root, 'k1'), 'stages', stageFileName('review-risk-hunter:correctness'));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), entry);
    assert.deepEqual(await readStageEntry(root, 'k1', 'review-risk-hunter:correctness'), entry);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given a corrupt journal file, When it is read, Then the answer is null and the review is not blocked', async () => {
  const root = await tempRoot();
  try {
    await mkdir(journalDir(root, 'k1'), { recursive: true });
    await writeFile(path.join(journalDir(root, 'k1'), 'journal.json'), '{not json', 'utf8');
    assert.equal(await readJournal(root, 'k1'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given more journals than the retention keeps, When pruning runs, Then the newest stay and the rest go', async () => {
  const root = await tempRoot();
  try {
    const now = Date.now();
    for (let index = 0; index < 4; index += 1) {
      const key = `k${index}`;
      await writeJournal(root, key, { schema: 'review-journal@1', key, state: 'done', verdict: { pass: true, verdict: 'PASS', reasons: [] } });
      const stamp = (now - (4 - index) * 60_000) / 1000;
      await utimes(journalDir(root, key), stamp, stamp);
    }
    const removed = await pruneJournals(root, { keep: 2, maxAgeDays: 30, now: () => now });
    assert.equal(removed, 2);
    assert.notEqual(await readJournal(root, 'k3'), null, 'the newest review is never pruned');
    assert.equal(await readJournal(root, 'k0'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given an unrelated directory under the journal root, When pruning runs, Then it is never deleted', async () => {
  const root = await tempRoot();
  try {
    const foreign = path.join(root, 'owner-notes');
    await mkdir(foreign, { recursive: true });
    await writeFile(path.join(foreign, 'keep.txt'), 'do not delete me\n', 'utf8');
    const now = Date.now();
    for (let index = 0; index < 3; index += 1) {
      const key = `k${index}`;
      await writeJournal(root, key, { schema: 'review-journal@1', key, state: 'done', verdict: { pass: true, verdict: 'PASS', reasons: [] } });
      const stamp = (now - (3 - index) * 60_000) / 1000;
      await utimes(journalDir(root, key), stamp, stamp);
    }
    const removed = await pruneJournals(root, { keep: 1, maxAgeDays: 30, now: () => now });
    assert.equal(removed, 2);
    assert.equal(await readFile(path.join(foreign, 'keep.txt'), 'utf8'), 'do not delete me\n');
    assert.notEqual(await readJournal(root, 'k2'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given a configured directory, When the root is resolved, Then the environment wins over the home default', () => {
  assert.equal(journalRootDir({ env: { OMP_REVIEW_KIT_JOURNAL_DIR: 'E:/tmp/journals' }, home: 'C:/home' }), 'E:/tmp/journals');
  assert.equal(journalRootDir({ env: {}, home: 'C:/home' }), path.join('C:/home', '.omp', 'review-kit-journal'));
});

test('Given stage directories without a finished journal, When pruning runs, Then only the aged ones go and recent resume state stays', async () => {
  const root = await tempRoot();
  try {
    const now = Date.parse('2026-12-16T00:00:00.000Z');
    const stampDir = async (dir, daysAgo) => {
      const stamp = (now - daysAgo * 24 * 60 * 60 * 1000) / 1000;
      await utimes(dir, stamp, stamp);
      const stages = path.join(dir, 'stages');
      await utimes(stages, stamp, stamp);
    };
    // An aged orphan: stages were journaled, the verdict never arrived, and the key is long dead.
    await writeStageEntry(root, 'orphan-old', 'review-context-scout', { schema: 'review-stage@1', key: 'orphan-old', stageId: 'review-context-scout', exitCode: 0 });
    await stampDir(journalDir(root, 'orphan-old'), 60);
    await writeStageEntry(root, 'damaged', 'review-context-scout', { schema: 'review-stage@1', key: 'damaged', stageId: 'review-context-scout', exitCode: 0 });
    await writeFile(path.join(journalDir(root, 'damaged'), 'journal.json'), '{');
    await stampDir(journalDir(root, 'damaged'), 60);
    await writeStageEntry(root, 'dangling', 'review-context-scout', { schema: 'review-stage@1', key: 'dangling', stageId: 'review-context-scout', exitCode: 0 });
    const link = path.join(journalDir(root, 'dangling'), 'journal.json');
    await symlink(path.join(root, 'missing-target'), link, process.platform === 'win32' ? 'junction' : 'file');
    await assert.rejects(readFile(link), { code: 'ENOENT' });
    await stampDir(journalDir(root, 'dangling'), 60);
    // A recent orphan: a killed or still-resumable run — its stages are the resume state.
    await writeStageEntry(root, 'orphan-new', 'review-context-scout', { schema: 'review-stage@1', key: 'orphan-new', stageId: 'review-context-scout', exitCode: 0 });
    await stampDir(journalDir(root, 'orphan-new'), 1);
    // A foreign directory is not kit-shaped even when old: no stages folder, no journal.
    const foreign = path.join(root, 'owner-notes');
    await mkdir(foreign, { recursive: true });
    await writeFile(path.join(foreign, 'keep.txt'), 'do not delete me\n', 'utf8');
    const foreignStamp = (now - 60 * 24 * 60 * 60 * 1000) / 1000;
    await utimes(foreign, foreignStamp, foreignStamp);

    const removed = await pruneJournals(root, { keep: 100, maxAgeDays: 30, now: () => now });
    assert.equal(removed, 1, 'only the aged kit-shaped orphan is removed');
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.ok(await readStageEntry(root, 'dangling', 'review-context-scout'));
    assert.ok(await readStageEntry(root, 'damaged', 'review-context-scout'), 'an unreadable verdict is not an absent verdict');
    assert.equal(await readStageEntry(root, 'orphan-old', 'review-context-scout'), null);
    assert.notEqual(await readStageEntry(root, 'orphan-new', 'review-context-scout'), null, 'recent stages stay resumable');
    assert.equal(await readFile(path.join(foreign, 'keep.txt'), 'utf8'), 'do not delete me\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given a foreign directory that merely contains a stages folder, When pruning runs, Then it survives even when aged', async () => {
  const root = await tempRoot();
  try {
    const now = Date.parse('2026-12-16T00:00:00.000Z');
    const foreign = path.join(root, 'other-tool');
    await mkdir(path.join(foreign, 'stages'), { recursive: true });
    await writeFile(path.join(foreign, 'stages', 'keep.json'), '{"keep":"mine"}\n', 'utf8');
    const stamp = (now - 60 * 24 * 60 * 60 * 1000) / 1000;
    await utimes(path.join(foreign, 'stages'), stamp, stamp);
    await utimes(foreign, stamp, stamp);
    const removed = await pruneJournals(root, { keep: 100, maxAgeDays: 30, now: () => now });
    assert.equal(removed, 0, 'a stages/ folder name alone is not kit-shaped evidence');
    assert.equal(await readFile(path.join(foreign, 'stages', 'keep.json'), 'utf8'), '{"keep":"mine"}\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
