// Staged snapshot: a recorded index tree exported to a temporary directory, with review inputs
// under `.review/`. Every stage reads source from this directory, never from the live index or
// working tree.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { classifyChangedPaths, reviewProfileFor, riskLanesFor } from '../domain/file-class.mjs';
import { sanitizePromptToken } from '../domain/prompt-token.mjs';
import { isTestPath } from '../domain/suspicion-map.mjs';
import { captureStagedIdentity, isGitOid, runStagedGit } from '../infra/git-index-identity.mjs';
import { StagedTree } from '../infra/staged-tree.mjs';
import { loadCanonicalVendoredFiles } from '../infra/vendored-kit-files.mjs';
import { isGeneratedPath } from './maintainability/group.mjs';

const RESERVED_DIR = '.review/';
const MAX_EVIDENCE_BLOB_BYTES = 4 * 1024 * 1024;
const MAX_MIRROR_BYTES = 4 * 1024 * 1024;
export const MIRRORS_SCHEMA = 'review-mirrors@1';

function isReserved(file) {
  const name = process.platform === 'win32' ? file.toLowerCase() : file;
  return name === '.review' || name.startsWith(RESERVED_DIR);
}

function rejectReserved(file) {
  throw new Error(`staged path ${file} collides with the reserved .review/ directory`);
}

/** Recorded tree modes and the reserved path check, including paths unchanged by this commit. */
async function stagedModes(tree) {
  const out = await tree.run(['ls-tree', '-r', '-t', '-z', tree.treeOid]);
  const modes = new Map();
  for (const record of out.toString('utf8').split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const file = record.slice(tab + 1);
    if (isReserved(file)) rejectReserved(file);
    if (record.startsWith('100755 ')) modes.set(file, '100755');
  }
  return modes;
}

/**
 * Vendored kit files that are staged byte-identical (line endings normalised) to the installed
 * plugin's canonical copy are the review plugin itself, not the committer's work, so they are
 * left out of the review. Any problem reading the canonical copy exempts nothing.
 *
 * @param {{ repo: string, treeOid: string }} identity
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string[]>}
 */
async function vendoredExemptions(tree) {
  const canonical = await loadCanonicalVendoredFiles({ env: tree.env });
  const exempt = [];
  for (const [target, content] of canonical) {
    let staged;
    try {
      staged = (await tree.run(['show', `${tree.treeOid}:${target}`])).toString('utf8');
    } catch {
      continue;
    }
    if (staged.replace(/\r\n/g, '\n') === content.replace(/\r\n/g, '\n')) exempt.push(target);
  }
  return exempt;
}

/**
 * @typedef {{
 *   repo: string, headOid: string|null, mergeHead?: string, baseTreeOid: string, treeOid: string,
 *   paths: readonly string[], excludedPaths: readonly string[],
 * }} StagedScope
 */

function diffArgs({ baseTreeOid, treeOid, excludedPaths }) {
  return [
    '--no-ext-diff', '--no-textconv', baseTreeOid, treeOid, '--', '.',
    ...excludedPaths.map(file => `:(exclude,literal)${file}`),
  ];
}

function frozenAttributes(env, treeOid) {
  return { ...env, GIT_ATTR_SOURCE: treeOid };
}

// Git keeps MERGE_HEAD in the individual worktree. Only an absent file means
// an ordinary commit. A tag supplied to merge is peeled to the actual parent.
async function mergeField(identity, env) {
  const file = (await runStagedGit(identity.repo, env, ['rev-parse', '--git-path', 'MERGE_HEAD'])).toString().trimEnd();
  let contents;
  try {
    contents = await readFile(path.resolve(identity.repo, file), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const rows = contents.replace(/\r?\n$/u, '').split(/\r?\n/u);
  if (rows.length !== 1) throw new Error('UNSUPPORTED_MERGE: merge one branch at a time');
  const [oid] = rows;
  if (!identity.headOid || !isGitOid(oid) || oid.length !== identity.headOid.length) throw new Error('Invalid MERGE_HEAD');
  const parent = (await runStagedGit(identity.repo, env, ['rev-parse', '--verify', `${oid}^{commit}`])).toString().trim();
  if (!isGitOid(parent)) throw new Error('Git returned an invalid object ID');
  if (parent === identity.headOid) throw new Error('Invalid MERGE_HEAD: same as HEAD');
  if ((await runStagedGit(identity.repo, env, ['ls-files', '--unmerged', '-z'])).length) {
    throw new Error('UNRESOLVED_CONFLICTS: resolve and stage all conflicts before committing the merge');
  }
  return { mergeHead: parent };
}

/** The staged identity plus the ordered merge parent, when a merge is in progress. */
export async function captureMergeIdentity({ repo, env = process.env }) {
  const headOid = await runStagedGit(repo, env, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    .then(out => out.toString().trim(), () => null);
  const probe = { repo, headOid };
  const field = await mergeField(probe, env);
  const identity = await captureStagedIdentity({ repo, env });
  return Object.freeze({ ...identity, ...field });
}

/** @returns {Promise<StagedScope>} */
export async function captureStagedScope({ repo, env = process.env }) {
  const identity = await captureMergeIdentity({ repo, env });
  const excludedPaths = Object.freeze(await vendoredExemptions(StagedTree.from({ repo: identity.repo, env, treeOid: identity.treeOid })));
  const names = await runStagedGit(identity.repo, frozenAttributes(env, identity.treeOid), [
    'diff', '--name-only', '--no-renames', '-z', ...diffArgs({ ...identity, excludedPaths }),
  ]);
  const paths = Object.freeze(names.toString('utf8').split('\0').filter(Boolean));
  return Object.freeze({ ...identity, paths, excludedPaths });
}

/** @param {StagedScope} scope */
export async function readFrozenChange(scope, env = process.env) {
  const diff = scope.paths.length === 0 ? Buffer.alloc(0) : await runStagedGit(
    scope.repo, frozenAttributes(env, scope.treeOid), ['diff', '--binary', ...diffArgs(scope)],
  );
  return { diff, paths: scope.paths };
}

/** Count lines in regular UTF-8 blobs from the frozen tree, never the worktree or review artifacts. */
export async function snapshotLineCounts({ repo, treeOid }, paths, env) {
  const counts = new Map();
  if (paths.size === 0) return counts;
  let entries;
  try {
    entries = await runStagedGit(repo, env, ['--literal-pathspecs', 'ls-tree', '-t', '-z', treeOid, '--', ...paths]);
  } catch {
    return counts; // Unreadable evidence cannot support an advisory conclusion.
  }
  const blobs = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const entry of entries.toString('utf8').split('\0')) {
    const match = /^(100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/u.exec(entry);
    if (!match || !paths.has(match[3])) continue;
    const [, , oid, file] = match;
    if (!blobs.has(oid)) {
      try {
        const bytes = await runStagedGit(repo, env, ['cat-file', 'blob', oid], MAX_EVIDENCE_BLOB_BYTES);
        const text = bytes.includes(0) ? '' : decoder.decode(bytes);
        let lines = text.length && !text.endsWith('\n') ? 1 : 0;
        for (let offset = text.indexOf('\n'); offset >= 0; offset = text.indexOf('\n', offset + 1)) lines++;
        blobs.set(oid, lines);
      } catch {
        blobs.set(oid, 0);
      }
    }
    counts.set(file, blobs.get(oid));
  }
  return counts;
}

/**
 * The staged diff exactly as the review hashes it, and the changed paths it names.
 *
 * @param {string} repo
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{ diff: Buffer, paths: string[] }>}
 */
export async function readStagedChange(repo, env = process.env) {
  const { diff, paths } = await readFrozenChange(await captureStagedScope({ repo, env }), env);
  return { diff, paths: [...paths] };
}

/**
 * Exports the staged index into a fresh temporary directory and writes the review inputs.
 *
 * @param {{
 *   repo: string,
 *   parentDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   checkoutIndex?: (repo: string, dir: string, env: NodeJS.ProcessEnv) => Promise<void>,
 *   scope?: StagedScope,
 * }} input `checkoutIndex` is the export step; it defaults to `git checkout-index` into `dir`.
 * @returns {Promise<null|{
 *   dir: string,
 *   treeOid: string,
 *   diffHash: string,
 *   profile: 'full'|'spec-docs',
 *   lanes: string[],
 *   changedPaths: string[],
 *   patchBytes: number,
 *   fileClasses: Array<{ path: string, fileClass: string }>,
 *   pathBytes: Array<{ path: string, bytes: number }>,
 *   mirrors: Array<{ sha256: string, canonical: string, copies: string[] }>,
 * }>} null when nothing is staged
 */
export async function materializeStagedSnapshot({ repo, parentDir, env = process.env, checkoutIndex = exportIndex, scope }) {
  scope ??= await captureStagedScope({ repo, env });
  const { diff, paths } = await readFrozenChange(scope, env);
  if (diff.length === 0) return null;
  const reserved = paths.find(isReserved);
  if (reserved) rejectReserved(reserved);

  const entries = await stagedClasses(scope, env);
  const dir = await mkdtemp(path.resolve(parentDir, 'staged-'));
  try {
    const indexDir = await mkdtemp(path.resolve(parentDir, 'staged-index-'));
    try {
      const checkoutEnv = {
        ...frozenAttributes(env, scope.treeOid),
        GIT_INDEX_FILE: path.join(indexDir, 'index'),
      };
      await runStagedGit(scope.repo, checkoutEnv, ['read-tree', scope.treeOid]);
      await checkoutIndex(scope.repo, dir, checkoutEnv);
    } finally {
      await rm(indexDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }

    const profile = reviewProfileFor(entries);
    const lanes = riskLanesFor(profile, env);
    const diffHash = createHash('sha256').update(diff).digest('hex');

    const review = path.join(dir, '.review');
    await mkdir(review, { recursive: true });
    await writeFile(path.join(review, 'diff.patch'), diff);
    // One manifest line per path: a name with a newline or a bidi mark is escaped, never split or forged.
    await writeFile(path.join(review, 'changed-files.txt'), `${paths.map(file => sanitizePromptToken(file)).join('\n')}\n`, 'utf8');
    await writeFile(
      path.join(review, 'file-classes.json'),
      `${JSON.stringify({ profile, files: entries.map(entry => ({ path: entry.path, fileClass: entry.fileClass })) }, null, 2)}\n`,
      'utf8',
    );
    // Byte sizes and synchronized mirrors: changed files whose staged bytes are identical are
    // one behavior written several times (src + dist/upstream copies). The canonical copy is
    // the non-generated path first; copies stay in the diff and the budget — they are only
    // named once so stages do not spend their budgets re-reading the same bytes.
    const pathBytes = [];
    const byHash = new Map();
    for (const file of paths) {
      let bytes = 0;
      try {
        const info = await stat(path.join(dir, file));
        bytes = info.size;
        if (info.size <= MAX_MIRROR_BYTES) {
          const digest = createHash('sha256').update(await readFile(path.join(dir, file))).digest('hex');
          if (!byHash.has(digest)) byHash.set(digest, []);
          byHash.get(digest).push(file);
        }
      } catch {
        bytes = 0;
      }
      pathBytes.push({ path: file, bytes });
    }
    const mirrors = mirrorGroupsByHash(byHash);
    if (mirrors.length > 0) {
      await writeFile(path.join(review, 'mirrors.json'), `${JSON.stringify({ schema: MIRRORS_SCHEMA, groups: mirrors }, null, 2)}\n`, 'utf8');
    }
    return {
      dir,
      treeOid: scope.treeOid,
      baseTreeOid: scope.baseTreeOid,
      headOid: scope.headOid,
      ...(scope.mergeHead ? { mergeHead: scope.mergeHead } : {}),
      diffHash,
      profile,
      lanes,
      changedPaths: [...paths],
      patchBytes: diff.length,
      fileClasses: entries.map(entry => ({ path: entry.path, fileClass: entry.fileClass })),
      pathBytes,
      mirrors,
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    throw error;
  }
}

export async function stagedClasses(scope, env) {
  return classifyChangedPaths(scope.paths, isTestPath,
    await stagedModes(StagedTree.from({ repo: scope.repo, env, treeOid: scope.treeOid })));
}

/** Compare mirrors in the base and index with identical canonical ordering. */
export function mirrorGroupsByHash(byHash) {
  return [...byHash.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([digest, members]) => {
      const sorted = [...members].sort((a, b) => Number(isGeneratedPath(a)) - Number(isGeneratedPath(b)) || a.localeCompare(b));
      return { sha256: digest, canonical: sorted[0], copies: sorted.slice(1) };
    })
    .sort((a, b) => a.canonical.localeCompare(b.canonical));
}

/**
 * Writes the staged index into `dir` with `git checkout-index`.
 *
 * @param {string} repo
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} env
 */
async function exportIndex(repo, dir, env) {
  await runStagedGit(repo, { ...env, GIT_WORK_TREE: dir }, ['checkout-index', '-a', `--prefix=${toGitPrefix(dir)}/`]);
}

/** Git accepts forward slashes on every platform, including Windows drive paths. */
function toGitPrefix(dir) {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * @param {string} dir
 */
export async function removeSnapshot(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
