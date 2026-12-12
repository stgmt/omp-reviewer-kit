// Reconstruct HEAD by replacing just the changed paths in the snapshot scan. The base
// is the tree captured with the diff, never a later HEAD, a checkout or the live index.
import path from 'node:path';
import { runStagedGit } from '../../infra/git-index-identity.mjs';
import { mirrorGroupsByHash } from '../snapshot.mjs';
import { extractSignatures, supportedSource } from './extract.mjs';
import { isGeneratedPath } from './group.mjs';

export function incomplete(scan) {
  return scan.status !== 'ok' || scan.truncated || scan.unparsedFiles.some(file => file.reason !== 'unsupported-syntax');
}

export async function readBaseline({ repo, baseTreeOid, env, options }) {
  if (!repo || !baseTreeOid) return { reason: 'no-base-tree' };
  const { config, comparePaths } = options;
  const paths = [...comparePaths].filter(supportedSource);
  if (paths.length > config.maxScanFiles) return { reason: 'base-budget' };
  if (!paths.length) return { signatures: [], mirrorPaths: [] };
  try {
    const entries = await runStagedGit(repo, env, ['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', baseTreeOid, '--', ...paths]);
    const byBlob = new Map();
    const blobs = new Map();
    for (const entry of entries.toString('utf8').split('\0')) {
      if (!entry) continue;
      const match = /^(100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/u.exec(entry);
      if (!match || !comparePaths.has(match[3])) return { reason: 'unknown-base-entry' };
      const [, , oid, file] = match;
      blobs.set(file, oid);
      const key = `${path.extname(file)}:${oid}`;
      const members = byBlob.get(key) ?? [];
      members.push(file);
      byBlob.set(key, members);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const head = await extractSignatures({
      ...options, paths: [...blobs.keys()],
      async readSource(file) {
        const bytes = await runStagedGit(repo, env, ['cat-file', 'blob', blobs.get(file)], config.maxFileBytes);
        if (bytes.includes(0)) throw new Error('binary base source');
        return { source: decoder.decode(bytes) };
      },
    });
    if (incomplete(head)) return { reason: 'incomplete-base-scan' };
    const mirrors = mirrorGroupsByHash(byBlob);
    return { signatures: head.signatures, mirrors, mirrorPaths: mirrors.flatMap(group => group.copies) };
  } catch {
    return { reason: 'base-read-failed' };
  }
}

// A fresh copy of production code is a new responsibility, not an exemption. Only
// synchronized copies of the same canonical source in BOTH trees count once.
export function synchronizedMirrors(staged, baseline) {
  const previous = new Map(baseline.mirrors?.map(group => [group.canonical, group.copies]));
  return staged.map(({ canonical, copies }) => copies.filter(file => isGeneratedPath(file) || previous.get(canonical)?.includes(file)))
    .filter(copies => copies.length);
}
