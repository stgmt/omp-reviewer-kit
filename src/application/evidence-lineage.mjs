// An evidence-only bridge links attempts, never verdicts. Validate each original
// commit, including both endpoints, independently of refs, grafts and the index.
import { createHash } from 'node:crypto';
import { isGitOid, runStagedGit } from '../infra/git-index-identity.mjs';
import { EVIDENCE_DIR, EVIDENCE_SCHEMA, isSupportedScopePattern, sha256 } from '../native/evidence/manifest.mjs';

const MAX_COMMITS = 16;
const MiB = 1024 * 1024;
class Rejected extends Error {}
function requireProof(condition, reason) {
  if (!condition) throw new Rejected(reason);
}

// Read only raw object contents. No diff drivers, filters, submodules, lazy
// fetches or arbitrary revision expressions. cat-file <type> can peel a tag or
// a commit; require the hash of the requested type, not a dereferenced object.
function objectReader(repo, env, length) {
  const local = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
  return async (type, oid, limit = MiB) => {
    requireProof(isGitOid(oid) && oid.length === length, 'invalid_object');
    const bytes = await runStagedGit(repo, local, ['cat-file', type, oid], limit);
    const actual = createHash(length === 40 ? 'sha1' : 'sha256')
      .update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
    requireProof(actual === oid, 'wrong_object_type');
    return bytes;
  };
}

async function commitAt(read, oid) {
  const commit = await read('commit', oid);
  const end = commit.indexOf('\n\n');
  requireProof(end > 0, 'invalid_commit');
  const headers = commit.toString('latin1', 0, end).split('\n');
  const tree = headers[0].slice(5);
  requireProof(headers[0].startsWith('tree ') && isGitOid(tree), 'invalid_commit');
  const parents = headers.filter(line => line.startsWith('parent '));
  requireProof(parents.length <= 1, 'merge');
  if (parents.length) requireProof(headers[1] === parents[0], 'invalid_commit');
  return { tree, parent: parents[0]?.slice(7) };
}

// Compare every unselected entry byte-for-byte, including its type, mode and
// object ID. Only the root and evidence directory need opening, not all files.
async function directory(read, tree, selected) {
  const bytes = await read('tree', tree, 2 * MiB);
  const other = createHash('sha256');
  const entries = new Map();
  for (let start = 0; start < bytes.length;) {
    const nul = bytes.indexOf(0, start);
    const next = nul + 1 + tree.length / 2;
    requireProof(nul > start && next <= bytes.length, 'invalid_tree');
    const header = bytes.toString('utf8', start, nul);
    const space = header.indexOf(' ');
    const name = header.slice(space + 1);
    requireProof(space > 0 && name && !name.includes('/'), 'invalid_tree');
    if (selected.has(name)) {
      requireProof(!entries.has(name) && header.slice(0, space) === selected.get(name), 'invalid_mode');
      entries.set(name, bytes.toString('hex', nul + 1, next));
    } else other.update(bytes.subarray(start, next));
    start = next;
  }
  requireProof(entries.size === selected.size, 'missing_evidence');
  return { entries, fingerprint: other.digest('hex') };
}

function parsePolicy(bytes) {
  const text = bytes.toString('utf8');
  requireProof(Buffer.from(text).equals(bytes), 'invalid_manifest');
  const m = JSON.parse(text);
  requireProof(m?.schema === EVIDENCE_SCHEMA && m.source !== 'owner-waived' && !Object.hasOwn(m, 'waiver')
    && Array.isArray(m.scope) && m.scope.length > 0
    && m.scope.every(pattern => typeof pattern === 'string' && isSupportedScopePattern(pattern))
    && typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(m.sha256), 'invalid_manifest');
  requireProof(typeof m.records === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,254}$/u.test(m.records)
    && !m.records.endsWith('.') && m.records.toLowerCase() !== 'manifest.json', 'unsafe_records_path');
  // Permit only a change to the digest field. This also pins unknown policy
  // extensions and avoids losing precision in JSON numeric policy attributes.
  const digest = /"sha256"\s*:\s*"([a-f0-9]{64})"/gu;
  const matches = [...text.matchAll(digest)];
  requireProof(matches.length === 1 && matches[0][1] === m.sha256, 'invalid_manifest');
  return { name: m.records, hash: m.sha256, policy: text.replace(digest, '"sha256":""') };
}

async function measurement(read, tree, previous) {
  const root = await directory(read, tree, new Map([[EVIDENCE_DIR, '40000']]));
  requireProof(!previous || previous.root === root.fingerprint, 'base_changed');
  const evidence = root.entries.get(EVIDENCE_DIR);
  const files = new Map([['manifest.json', '100644']]);
  if (previous) files.set(previous.name, '100644');
  let dir = await directory(read, evidence, files);
  const manifest = parsePolicy(await read('blob', dir.entries.get('manifest.json'), 128 * 1024));
  if (!previous) {
    files.set(manifest.name, '100644');
    dir = await directory(read, evidence, files);
  } else {
    requireProof(previous.policy === manifest.policy, 'policy_changed');
    requireProof(previous.other === dir.fingerprint, 'extra_evidence_change');
    requireProof(previous.hash !== manifest.hash, 'no_records_change');
  }
  const records = await read('blob', dir.entries.get(manifest.name), 8 * MiB);
  requireProof(records.length && !records.includes(0) && Buffer.from(records.toString('utf8')).equals(records), 'invalid_records');
  requireProof(sha256(records) === manifest.hash, 'records_hash_mismatch');
  return { ...manifest, root: root.fingerprint, other: dir.fingerprint };
}

export async function evidenceLineage({ repo, env = process.env, fromHead, toHead }) {
  let commits = 0;
  try {
    requireProof(isGitOid(fromHead) && isGitOid(toHead) && fromHead.length === toHead.length, 'invalid_head');
    requireProof(fromHead !== toHead, 'same_head');
    const read = objectReader(repo, env, fromHead.length);
    let cursor = toHead;
    const trees = [];
    while (cursor !== fromHead) {
      requireProof(trees.length < MAX_COMMITS, 'history_limit');
      const { tree, parent } = await commitAt(read, cursor);
      requireProof(parent, 'not_descendant');
      trees.push(tree);
      cursor = parent;
    }
    let previous = await measurement(read, (await commitAt(read, fromHead)).tree);
    for (const tree of trees.reverse()) {
      previous = await measurement(read, tree, previous);
      commits++;
    }
    return { ok: true, reason: 'evidence_only', commits };
  } catch (error) {
    return { ok: false, reason: error instanceof Rejected ? error.message : 'unreadable_evidence', commits };
  }
}
