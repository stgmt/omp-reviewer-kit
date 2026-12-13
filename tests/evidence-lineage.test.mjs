import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evidenceLineage } from '../src/application/evidence-lineage.mjs';
import { sha256 } from '../src/native/evidence/manifest.mjs';

// Only bare Git objects; no author index, working copy or external service.
async function fixture(t, format = 'sha1') {
  const repo = await mkdtemp(path.join(tmpdir(), 'kit-lineage-'));
  t.after(() => rm(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
  git(['init', '--bare', '-q', `--object-format=${format}`]);
  const put = (type, text) => git(['hash-object', '-w', '-t', type, '--stdin'], text);
  const blob = text => put('blob', text);
  const tree = rows => git(['mktree'], rows.join('\n') + '\n');
  const app = blob('baseline');
  const commit = (parents, records, options = {}) => {
    const manifest = { schema: 'review-evidence@1', provider: 'local release, service and DSH Docker E2E measurements',
      records: 'records.md', sha256: sha256(records), scope: ['.github/**', 'src/**', 'tests/**', 'package.json'], ...options.policy };
    const evidence = tree([
      `${options.manifestMode ?? '100644'} blob ${blob(options.text ?? JSON.stringify(manifest, null, 2))}\tmanifest.json`,
      `${options.mode ?? '100644'} blob ${blob(records)}\t${options.file ?? 'records.md'}`,
      ...(options.extra ? [`100644 blob ${app}\tother.md`] : []),
    ]);
    const root = tree([`040000 tree ${evidence}\tevidence`, `${options.appMode ?? '100644'} blob ${options.app ?? app}\tapp.js`]);
    const who = 'Fixture <fixture@example.org> 1700000000 +0000';
    return put('commit', [`tree ${root}`, ...parents.map(id => `parent ${id}`), `author ${who}`, `committer ${who}`, '', 'measurements', ''].join('\n'));
  };
  const check = (fromHead, toHead) => evidenceLineage({ repo, env: process.env, fromHead, toHead });
  return { git, blob, commit, check, base: commit([], 'original\n') };
}

for (const format of ['sha1', 'sha256']) {
  test(`Given a ${format} spec-kit style chain, only actual measured updates connect the two heads`, async t => {
    const { git, base, check, commit } = await fixture(t, format);
    const middle = commit([base], 'original\nизмерение\r\n');
    const end = commit([middle], 'original\nизмерение\r\nnew\n');
    git(['config', 'diff.external', 'never-run-this-command']);
    git(['config', 'filter.records.smudge', 'never-run-this-command']);
    assert.deepEqual(await check(base, end), { ok: true, reason: 'evidence_only', commits: 2 });
    assert.equal((await check(end, base)).ok, false);
    assert.equal((await check(base, base)).ok, false);
    assert.equal((await check(base, commit([base], 'original\n'))).ok, false);
  });
}

test('Even restored endpoints cannot conceal a code, mode, evidence path, hash or policy change in between', async t => {
  const { base, check, commit, blob } = await fixture(t);
  for (const options of [
    { app: blob('unreviewed') }, { appMode: '100755' }, { extra: true }, { mode: '120000' },
    { manifestMode: '100755' }, { policy: { sha256: 'a'.repeat(64) } }, { text: '{' },
    { policy: { scope: ['**'] } }, { policy: { provider: 'someone else' } }, { policy: { exclusions: ['src/**'] } },
    { policy: { records: 'other.md' }, file: 'other.md' }, { policy: { source: 'owner-waived' } },
  ]) {
    const middle = commit([base], 'changed', options);
    const end = commit([middle], 'final');
    assert.equal((await check(base, end)).ok, false, JSON.stringify(options));
  }
});

test('Invalid evidence at either endpoint, even with an unchanged unsafe policy, is not a bridge', async t => {
  const { base, check, commit } = await fixture(t);
  for (const policy of [{ records: '../app.js' }, { records: '..\\app.js' }, { schema: 'unknown' }, { scope: [] },
    { scope: ['unsafe?'] }, { waiver: {} }, { source: 'owner-waived' }, { sha256: '0'.repeat(64) }]) {
    const start = commit([], 'old', { policy });
    assert.equal((await check(start, commit([start], 'new', { policy }))).ok, false);
  }
  const corrupt = commit([], 'bad', { policy: { sha256: 'a'.repeat(64) } });
  assert.equal((await check(corrupt, commit([corrupt], 'fixed'))).ok, false);
  for (const records of ['', Buffer.from([255]), 'a\0b', Buffer.alloc(8 * 1024 * 1024 + 1, 97)]) {
    assert.equal((await check(base, commit([base], records))).ok, false);
  }
});

test('Merge, replacement refs, unrelated histories, malformed inputs and missing objects never authorize a transition', async t => {
  const { base, check, commit, git, blob } = await fixture(t);
  const sibling = commit([], 'different history');
  const valid = commit([base], 'valid');
  const rewritten = commit([sibling], 'valid');
  git(['replace', rewritten, valid]);
  for (const id of [null, '--help', 'HEAD', base.slice(0, 12), 'f'.repeat(40), blob('not a commit'),
    commit([base, sibling], 'merged'), rewritten, commit(['a'.repeat(40)], 'unavailable')]) {
    const result = await check(base, id);
    assert.equal(result.ok, false, String(id));
    assert.ok(result.reason && Number.isSafeInteger(result.commits));
  }
});

test('The chain limit includes the sixteenth change but not the seventeenth', async t => {
  const { base, check, commit } = await fixture(t);
  let end = base;
  for (let n = 1; n <= 16; n++) end = commit([end], String(n));
  assert.deepEqual(await check(base, end), { ok: true, reason: 'evidence_only', commits: 16 });
  assert.equal((await check(base, commit([end], '17'))).ok, false);
});
