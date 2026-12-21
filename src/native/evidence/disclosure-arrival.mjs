// A disclosure promises source in the next code change, not in every future
// change. Compare the latest evidence-only chain to its first non-evidence base.
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isGitOid, runStagedGit } from '../../infra/git-index-identity.mjs';
import { inspectDisclosure } from './disclosure.mjs';
import { loadBaseEvidence, sha256 } from './manifest.mjs';

async function beforeEvidence(repo, env, head) {
  let oid = head;
  for (let depth = 0; depth < 16; depth++) {
    // Read real parents, even in a shallow checkout. Never turn a truncated
    // history into a root and consequently revive old obligations.
    const raw = await runStagedGit(repo, env, ['cat-file', 'commit', oid], 1024 * 1024);
    const headers = raw.toString('latin1').split('\n\n', 1)[0].split('\n');
    const parents = headers.filter(line => line.startsWith('parent '));
    if (parents.length > 1) return oid;
    const parent = parents[0]?.slice(7);
    if (parent && !isGitOid(parent)) throw new Error('Invalid parent');
    // Root entries suffice: any changed or removed sibling of evidence ends the chain.
    const args = parent ? ['diff-tree', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', parent, oid]
      : ['ls-tree', '--name-only', '-z', oid];
    const names = (await runStagedGit(repo, env, args)).toString().split('\0').filter(Boolean);
    if (names.length !== 1 || names[0] !== 'evidence') return oid;
    if (!parent) return null;
    oid = parent;
  }
  throw new Error('Evidence history limit');
}

async function matches(dir, snapshot) {
  let file = dir;
  const parts = snapshot.path.split('/');
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    const info = await lstat(file);
    if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.size > 2 * Buffer.byteLength(snapshot.source)) return false;
  }
  const actual = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file)).replaceAll('\r\n', '\n');
  // Markdown needs a line separator before the next record, even when the
  // quoted file ends at its last character. Do not trim source whitespace.
  return actual === snapshot.source || (!actual.endsWith('\n') && actual + '\n' === snapshot.source);
}

export async function checkDisclosureArrival(options) {
  const { repo, env = process.env, headOid, dir, changedPaths, baseEvidence } = options;
  if (!isGitOid(headOid) || baseEvidence?.status !== 'valid' || !baseEvidence.records
    || !changedPaths.some(file => !file.startsWith('evidence/'))) return [];
  const { snapshots } = inspectDisclosure(baseEvidence.records);
  if (!snapshots.length) return [];
  const local = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '' };
  const previous = new Map();
  const identity = item => JSON.stringify([item.path, sha256(item.source)]);
  try {
    const before = await beforeEvidence(repo, local, headOid);
    if (before === headOid) return [];
    if (before) {
      const old = loadBaseEvidence({ repo, env: local, headOid: before, changedPaths: [] });
      if (old.status === 'failed') throw new Error('Unreadable evidence baseline');
      for (const snapshot of inspectDisclosure(old.records ?? '').snapshots) {
        const key = identity(snapshot);
        previous.set(key, (previous.get(key) ?? 0) + 1);
      }
    }
  } catch {
    return ['DISCLOSURE_HISTORY: cannot establish the previous evidence boundary; verify local Git history before review'];
  }
  // Line numbers and prose can move; neither creates a fresh promise. Keep
  // distinct new sources for one path: a conflicting promise must not vanish.
  const pending = new Map();
  for (const snapshot of snapshots) {
    const key = identity(snapshot);
    if (previous.get(key)) previous.set(key, previous.get(key) - 1);
    else pending.set(key, snapshot);
  }
  const reasons = [];
  for (const snapshot of pending.values()) {
    if (!await matches(dir, snapshot).catch(() => false)) {
      reasons.push(`DISCLOSURE_MISMATCH: ${snapshot.path} is missing or differs from the measured source disclosed at HEAD (records line ${snapshot.rows[0].line}); supply the measured file or correct the evidence`);
    }
  }
  return reasons;
}
