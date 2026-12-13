import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectInputManifests } from '../src/native/input-manifest.mjs';

const name = 'build.inputs.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const entry = (file, bytes) => ({ path: file, bytes: Buffer.byteLength(bytes), sha256: sha(bytes) });
function manifest(entries) {
  return { schema: 'example@1', algorithm: 'sha256(path NUL sha256 NUL bytes LF), paths code-point sorted',
    aggregateSha256: sha(entries.map(row => `${row.path}\0${row.sha256}\0${row.bytes}\n`).join('')), entries };
}

// Construct immutable trees without an index, commits or checkout filters.
function fixture(t) {
  const repo = mkdtempSync(path.join(tmpdir(), 'input-manifest-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, env, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = input => git(['hash-object', '-w', '--stdin'], input);
  function tree(files) {
    return git(['mktree', '-z'], Object.entries(files).map(([file, value]) => {
      const [mode, bytes] = Array.isArray(value) ? value : ['100644', value];
      return `${mode} blob ${blob(bytes)}\t${file}\0`;
    }).join(''));
  }
  const inspect = (treeOid, changedPaths = [name]) => inspectInputManifests({ repo, env, treeOid, changedPaths });
  return { repo, tree, inspect, git, blob };
}

test('Given a manifest generated from local edits, only the matching frozen tree passes, even with a replacement ref', async t => {
  const { repo, tree, inspect, git, blob } = fixture(t);
  const bytes = Buffer.from([0, 255, 13, 10]);
  const file = 'данные a';
  const files = { [name]: JSON.stringify(manifest([entry('a', 'good'), entry(file, bytes)])), a: 'good', [file]: bytes };
  const wrong = tree({ ...files, a: 'evil' });
  const right = tree(files);
  writeFileSync(path.join(repo, 'a'), 'good');
  git(['replace', blob('evil'), blob('good')]);
  const result = await inspect(wrong);
  assert.equal(result.checked, 2);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /build\.inputs\.json.*\ba\b.*sha256/i);
  writeFileSync(path.join(repo, 'a'), 'evil');
  assert.deepEqual(await inspect(right), { problems: [], checked: 2, skipped: 0 });
});

test('Given malformed declarations, missing blobs and links, report the failures without resolving a filesystem path', async t => {
  const { tree, inspect } = fixture(t);
  const entries = [entry('a', 'abc'), entry('b', 'abc'), entry('c', 'abc')];
  entries[0].bytes++;
  const result = await inspect(tree({ [name]: JSON.stringify(manifest(entries)), a: 'abc', b: ['120000', 'abc'] }));
  assert.equal(result.problems.length, 3);
  assert.match(result.problems.join('\n'), /bytes/);
  for (const rows of [[entry('../x', 'a')], [entry('a\nb', 'a')], [entries[1], entries[1]], [entries[1], entries[0]], [null]]) {
    const bad = { ...manifest([]), entries: rows };
    assert.ok((await inspect(tree({ [name]: JSON.stringify(bad) }))).problems.length);
  }
  const bad = { ...manifest([entry('a', 'abc')]), aggregateSha256: '0'.repeat(64) };
  assert.match((await inspect(tree({ [name]: JSON.stringify(bad), a: 'abc' }))).problems.join(''), /aggregateSha256/);
});

test('Given an unrelated file, deletion or unknown algorithm, do not claim verification; reject an invalid tree argument', async t => {
  const { tree, inspect } = fixture(t);
  const oid = tree({ [name]: '{"algorithm":"another contract"}' });
  const future = { ...manifest([entry('absent', 'unrelated')]), schema: 'example@2' };
  assert.deepEqual(await inspect(tree({ [name]: JSON.stringify(future) })), { problems: [], checked: 0, skipped: 1 });
  assert.deepEqual(await inspect(oid, ['other.json']), { problems: [], checked: 0, skipped: 0 });
  assert.deepEqual(await inspect(oid, [name, 'removed.inputs.json']), { problems: [], checked: 0, skipped: 2 });
  assert.ok((await inspect('--help')).problems.length);
  assert.ok((await inspect(tree({ [name]: '{' }))).problems.length);
});

test('Given two refreshed manifests sharing a blob, count every declaration but ignore untouched historical manifests', async t => {
  const { tree, inspect } = fixture(t);
  const entries = [entry('a', ''), entry('b', '')];
  const json = JSON.stringify(manifest(entries));
  const oid = tree({ a: '', b: '', [name]: json, 'second.inputs.json': json, 'old.inputs.json': '{' });
  assert.deepEqual(await inspect(oid, [name, 'second.inputs.json', name, 'a']), { checked: 4, skipped: 0, problems: [] });
});

test('Given scan limits, then an oversized manifest or too many rows cannot be recorded as successful', async t => {
  const { tree, inspect } = fixture(t);
  const oversized = tree({ [name]: ' '.repeat(4 * 1024 * 1024 + 1) });
  assert.match((await inspect(oversized)).problems.join(''), /limits exceeded/);
  const tooMany = tree({ [name]: JSON.stringify({ ...manifest([]), entries: Array(10001).fill(null) }) });
  assert.match((await inspect(tooMany)).problems.join(''), /10000/);
});
