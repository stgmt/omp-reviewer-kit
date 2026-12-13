// Delivery state includes private author input. Never store it with run telemetry.
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { externalStorage, repoIdentity } from './repo-identity.mjs';
import { runsRootDir } from './review-run-store.mjs';
import { writeJsonAtomic } from './atomic-json-file.mjs';
import { acquireReview } from './review-session.mjs';

export const newDeliveryId = () => `D-${randomUUID().replaceAll('-', '')}`;

export function deliveryStore(repo, env) {
  const identity = repoIdentity(repo);
  const key = createHash('sha256').update('author-delivery@1\0' + identity).digest('hex');
  const root = env.OMP_REVIEW_KIT_SESSIONS_DIR || `${runsRootDir({ env })}-private`;
  const dir = externalStorage(repo, path.resolve(root, 'deliveries', key));
  function name(id) {
    if (!/^D-[0-9a-f]{32}$/u.test(id)) throw new Error('Invalid delivery id');
    return `${id}.json`;
  }
  return {
    claim: id => acquireReview({ repo, env, key, runId: id }),
    async forSnapshot(requestId) {
      if (!/^[0-9a-f]{64}$/u.test(requestId)) throw new Error('Invalid snapshot identity');
      try {
        const { id } = JSON.parse(await readFile(path.join(dir, `snapshot-${requestId}.json`), 'utf8'));
        name(id);
        return id;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
      }
    },
    async pending(ref) {
      const files = await readdir(dir).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const result = [];
      for (const file of files) {
        if (!/^D-[0-9a-f]{32}\.json$/u.test(file)) continue;
        const record = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
        if (record.schema === 'author-delivery@1') continue; // history only, never adopt an old transaction
        if (record.schema !== 'author-delivery@2' || record.repoIdentity !== identity || name(record.id) !== file) throw new Error('Invalid delivery record');
        if (record.ref === ref && ['RUNNING', 'NEEDS_FIX', 'INTERRUPTED'].includes(record.state)) result.push(record);
      }
      return result;
    },
    async latest() {
      try {
        const { id } = JSON.parse(await readFile(path.join(dir, 'latest.json'), 'utf8'));
        name(id);
        return id;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async remember(record) {
      if (!/^[0-9a-f]{64}$/u.test(record.requestId)) throw new Error('Invalid snapshot identity');
      await writeJsonAtomic(dir, `snapshot-${record.requestId}.json`, { id: record.id });
      await writeJsonAtomic(dir, 'latest.json', { id: record.id });
    },
    async read(id) {
      const record = JSON.parse(await readFile(path.join(dir, name(id)), 'utf8'));
      if (record?.schema === 'author-delivery@1') throw new Error('Delivery belongs to a previous reviewer-kit version and cannot be resumed');
      if (record?.schema !== 'author-delivery@2' || record.repoIdentity !== identity || record.id !== id) throw new Error('Invalid delivery record');
      return record;
    },
    save: record => writeJsonAtomic(dir, name(record.id), { ...record, schema: 'author-delivery@2', repoIdentity: identity }),
  };
}

// The hook, not the latest run in the directory, binds this attempt to a review.
// A second child cannot silently adopt the first review or replace its context.
export async function bindDeliveryRun({ repo, env, runId, preparedContext }) {
  const id = env.OMP_REVIEW_KIT_DELIVERY_ID;
  if (!id) return;
  const store = deliveryStore(repo, env);
  const record = await store.read(id);
  if (record.state !== 'RUNNING' || record.runId || !record.attempt || record.attempt !== env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT
    || record.contextDigest !== preparedContext.contextDigest || record.requestId !== preparedContext.id
    || record.treeOid !== preparedContext.scope.treeOid || record.headOid !== preparedContext.scope.headOid) {
    throw new Error('Delivery snapshot or author context changed before review');
  }
  const assertBranch = () => {
    const ref = execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: repo, env, encoding: 'utf8', windowsHide: true }).trim();
    if (ref !== record.ref) throw new Error('Delivery branch changed during review');
  };
  assertBranch();
  await store.save({ ...record, runId });
  return assertBranch;
}
