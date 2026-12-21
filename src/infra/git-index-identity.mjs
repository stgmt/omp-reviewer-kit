// The identity of the staged state. `git write-tree` names the exact tree the index holds, so two
// reviews of the same OID read the same bytes even when the working tree is full of junk. An ignored
// file that reaches the index changes the OID, so junk cannot hide behind an older verdict.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { GitContext, GIT_BUFFER } from './git-context.mjs';

const execFileAsync = promisify(execFile);
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const isGitOid = value => typeof value === 'string' && OBJECT_ID.test(value);

/** Git always receives the caller's environment, including a commit hook's alternate index. */
export async function runStagedGit(...args) {
  // Keep the positional call sites working while all invocation policy lives in GitContext.
  const legacy = typeof args[0] === 'string';
  const context = legacy
    ? GitContext.from({ repo: args[0], env: args[1] })
    : GitContext.from(args[0]);
  const gitArgs = legacy ? args[2] : args[1];
  const maxBuffer = legacy ? args[3] : args[2];
  return context.run(gitArgs, maxBuffer ?? GIT_BUFFER);
}

function objectId(stdout) {
  const oid = stdout.toString('utf8').trim();
  if (!isGitOid(oid)) throw new Error('Git returned an invalid object ID');
  return oid;
}

export async function resolveRepositoryRoot({ repo, env = process.env }) {
  const root = (await runStagedGit(repo, env, ['rev-parse', '--show-toplevel']))
    .toString('utf8').replace(/\r?\n$/, '');
  if (!path.isAbsolute(root)) throw new Error('Git did not return an absolute repository root');
  return path.normalize(root);
}

/** Preserve Git's path resolution when the launcher later moves to the worktree root. */
export async function pinGitInvocationPaths(repo, env) {
  const paths = [
    ['GIT_DIR', '--git-dir'],
    ['GIT_COMMON_DIR', '--git-common-dir'],
    ['GIT_WORK_TREE', '--show-toplevel'],
    ['GIT_INDEX_FILE', '--git-path', 'index'],
  ].filter(([key]) => env[key] !== undefined && !path.isAbsolute(env[key]));
  if (paths.length === 0) return env;
  const pinned = { ...env };
  await Promise.all(paths.map(async ([key, ...args]) => {
    const absolute = (await runStagedGit(repo, env, ['rev-parse', '--path-format=absolute', ...args]))
      .toString('utf8').replace(/\r?\n$/, '');
    if (!path.isAbsolute(absolute)) throw new Error(`Git did not resolve ${key} to an absolute path`);
    pinned[key] = path.normalize(absolute);
  }));
  return pinned;
}

async function readHeadOid(repo, env) {
  try {
    return objectId(await runStagedGit(repo, env, ['rev-parse', '--verify', '--quiet', 'HEAD']));
  } catch (headError) {
    if (headError.code !== 1) throw headError;
    // A missing symbolic branch is unborn. A corrupt ref, detached or broken HEAD, or
    // a ref that points at a missing object must not be reviewed against an empty tree.
    const ref = (await runStagedGit(repo, env, ['symbolic-ref', '--no-recurse', '--quiet', 'HEAD']))
      .toString('utf8').trim();
    if (!ref.startsWith('refs/heads/')) throw headError;
    try {
      // A direct ref would have resolved above. An existing symbolic ref is returned even if
      // its target is missing; a corrupt ref is an error, not the quiet non-symbolic status.
      await runStagedGit(repo, env, ['symbolic-ref', '--no-recurse', '--quiet', ref]);
    } catch (refError) {
      if (refError.code === 1) return null;
      throw refError;
    }
    throw headError;
  }
}

/** Record object identities before any patch, path or source reads. */
export async function captureStagedIdentity({ repo, env = process.env }) {
  const root = await resolveRepositoryRoot({ repo, env });
  // Use the original cwd for the index read: relative GIT_INDEX_FILE belongs to that invocation.
  const headOid = await readHeadOid(repo, env);
  const baseTreeOid = objectId(await runStagedGit(repo, env, headOid === null
    ? ['hash-object', '-w', '-t', 'tree', '--stdin']
    : ['rev-parse', '--verify', `${headOid}^{commit}^{tree}`]));
  const treeOid = objectId(await runStagedGit(repo, env, ['write-tree']));
  return Object.freeze({ repo: root, headOid, baseTreeOid, treeOid });
}

/**
 * The tree object of the current index, or null when git cannot write one (an unmerged index, a
 * missing repository). A null identity disables reuse; it never blocks a review.
 *
 * @param {string} repo
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string|null>}
 */
export async function readIndexTreeOid(repo, env = process.env) {
  try {
    return objectId(await runStagedGit(repo, env, ['write-tree']));
  } catch {
    return null;
  }
}

/**
 * The staged paths that the repository's ignore rules would ignore. A file like that in the index is
 * usually junk that slipped past a `.gitignore`; the review names it instead of silently reviewing it.
 *
 * @param {string} repo
 * @param {string[]} paths
 * @returns {Promise<string[]>} the ignored subset, in input order
 */
export async function stagedIgnoredPaths(repo, paths) {
  const candidates = (Array.isArray(paths) ? paths : []).filter(entry => typeof entry === 'string' && entry.length > 0);
  if (candidates.length === 0) return [];
  try {
    const { stdout } = await execFileAsync('git', ['-C', repo, 'check-ignore', '--no-index', '--', ...candidates], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const ignored = new Set(stdout.split('\n').map(line => line.trim()).filter(Boolean));
    return candidates.filter(entry => ignored.has(entry));
  } catch {
    // Exit code 1 means "nothing ignored", which is the common and healthy answer.
    return [];
  }
}
