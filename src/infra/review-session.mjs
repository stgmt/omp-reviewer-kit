// The private review response contains findings. It is not a run record and never goes to telemetry.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { prepareAtomicFile } from './atomic-json-file.mjs';
import { CommitSnapshot } from '../domain/commit-snapshot.mjs';
import { externalStorage, repoIdentity } from './repo-identity.mjs';
import { isRunAlive, runRecordFile, runsRootDir } from './review-run-store.mjs';

const sessionRoot = env => path.resolve(env?.OMP_REVIEW_KIT_SESSIONS_DIR || `${runsRootDir({ env })}-private`);

export function prepareResponse({ repo, env, runId, response, reportPath }) {
  const dir = externalStorage(repo, path.join(sessionRoot(env), 'responses'));
  const file = runRecordFile(dir, runId);
  const result = { ...response, runId, repoIdentity: repoIdentity(repo), reportPath };
  return prepareAtomicFile(dir, path.basename(file), `${JSON.stringify(result, null, 2)}\n`);
}

export async function loadResponse({ repo, env, runId }) {
  const file = runRecordFile(externalStorage(repo, path.join(sessionRoot(env), 'responses')), runId);
  const result = JSON.parse(await readFile(file, 'utf8'));
  if (!result?.repoIdentity || result.repoIdentity !== repoIdentity(repo)) throw new Error('Review response belongs to another repository.');
  if (result.runId !== runId || !Array.isArray(result.blockers) || !Array.isArray(result.unresolved)
    || !['PASS', 'BLOCK'].includes(result.verdict)) throw new Error('Invalid review response.');
  return result;
}

export async function previousResponse({ scope, env, context }) {
  if (!context?.previous_run_id) return null;
  const source = await loadResponse({ repo: scope.repo, env, runId: context.previous_run_id });
  if (source.mergeHead !== scope?.mergeHead) throw new Error('MERGE_CHANGED: previous review belongs to another operation');
  if (!source.taskId || source.taskId !== context.task_id) throw new Error('Previous review must belong to this task.');
  // Carry unanswered history into the verifier's input, never directly into the verdict.
  return source.pendingRechecks?.length ? { ...source, blockers: [...source.blockers, ...source.pendingRechecks] } : source;
}

// Publish a nonempty directory atomically. Cleanup removes only its original, unique member;
// even two simultaneous stale-owner recoveries cannot unlink the replacement owner's token.
async function release(dir, member) {
  try {
    await rm(path.join(dir, member));
    await rmdir(dir);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
  }
}

export function claimSnapshot({ scope, env, runId }) {
  const key = createHash('sha256').update(JSON.stringify([repoIdentity(scope.repo), ...new CommitSnapshot(scope).keyParts])).digest('hex');
  return acquireReview({ key, runId, env, repo: scope.repo });
}

export async function acquireReview({ repo, env, key, runId, alive = isRunAlive, now = Date.now }) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid review identity.');
  const root = externalStorage(repo, path.join(sessionRoot(env), 'active'));
  const target = path.join(root, key);
  await mkdir(root, { recursive: true });
  const pending = await mkdtemp(path.join(root, 'claim-'));
  const token = `${path.basename(pending)}.json`;
  let published = false;
  try {
    await writeFile(path.join(pending, token), JSON.stringify({ runnerPid: process.pid, runId }));
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await rename(pending, target);
        published = true;
        // Lease freshness is independent of model progress. A suspended process may
        // still resume: never steal a stale lease on PID age alone.
        const heartbeat = setInterval(() => {
          const time = new Date();
          void utimes(path.join(target, token), time, time).catch(() => {});
        }, 30_000);
        heartbeat.unref();
        return { runId, release: () => { clearInterval(heartbeat); return release(target, token); } };
      } catch (error) {
        if (!['EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
      try {
        const members = await readdir(target);
        if (!members.length) { await rmdir(target); continue; }
        if (members.length !== 1 || !/^claim-[a-zA-Z0-9]+\.json$/.test(members[0])) throw new Error('Unknown review owner.');
        const owner = JSON.parse(await readFile(path.join(target, members[0]), 'utf8'));
        if (alive(owner)) {
          const age = now() - (await stat(path.join(target, members[0]))).mtimeMs;
          return { action: age > 120_000 ? 'ESCALATE' : 'WAIT', runId: owner.runId };
        }
        await release(target, members[0]);
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    }
    throw new Error('Review ownership changed; inspect --status.');
  } finally {
    if (!published) await rm(pending, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}
