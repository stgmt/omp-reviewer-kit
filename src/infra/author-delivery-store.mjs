// Delivery state includes private author input. Never store it with run telemetry.
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { externalStorage, repoIdentity } from './repo-identity.mjs';
import { runsRootDir } from './review-run-store.mjs';
import { writeJsonAtomic } from './atomic-json-file.mjs';
import { acquireReview } from './review-session.mjs';
import { CommitSnapshot } from '../domain/commit-snapshot.mjs';
import { readObjections } from '../application/review-objections.mjs';
import { kitFingerprint, readKitIdentity } from './kit-fingerprint.mjs';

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
  async function read(id) {
    const record = JSON.parse(await readFile(path.join(dir, name(id)), 'utf8'));
    if (record?.schema === 'author-delivery@1') {
      const error = new Error('Delivery belongs to a previous reviewer-kit version and cannot be resumed');
      if (record.repoIdentity === identity && record.id === id) {
        error.history = { schema: record.schema, deliveryId: id, readOnly: true,
          state: record.state, runId: record.runId ?? null, headOid: record.headOid ?? null, treeOid: record.treeOid ?? null };
      }
      throw error;
    }
    if (record?.schema !== 'author-delivery@2' || record.repoIdentity !== identity || record.id !== id) throw new Error('Invalid delivery record');
    return record;
  }
  const save = record => writeJsonAtomic(dir, name(record.id), { ...record, schema: 'author-delivery@2', repoIdentity: identity });

  // The author may hold the long repository claim while waiting for the hook.
  // A writer takes only this separate per-delivery lease, never the reverse.
  async function update(expected, transform) {
    const { id, attempt, revision, state } = expected;
    const writeKey = createHash('sha256').update(`${key}\0update\0${name(id)}`).digest('hex');
    for (let tries = 0; tries < 40; tries++) {
      const lease = await acquireReview({ repo, env, key: writeKey, runId: id });
      if (!lease.release) {
        if (lease.action !== 'WAIT') break;
        await delay(25);
        continue;
      }
      try {
        const latest = await read(id);
        if (latest.attempt !== attempt || latest.revision !== revision || latest.state !== state) throw new Error('DELIVERY_CHANGED');
        // storeVersion is a write counter, not a new attempt: finish must see a
        // legitimate intervening bind instead of losing R or rejecting the attempt.
        const storeVersion = (latest.storeVersion ?? 0) + 1;
        if (!Number.isSafeInteger(storeVersion) || storeVersion < 1) throw new Error('Invalid delivery store version');
        const next = transform(Object.freeze(latest));
        if (next?.id !== id || !next.state || typeof next.then === 'function') throw new Error('Invalid delivery update');
        const record = { ...next, schema: latest.schema, repoIdentity: identity, storeVersion };
        if (record.attempt === attempt) {
          if (latest.runId && record.runId && latest.runId !== record.runId) throw new Error('DELIVERY_CHANGED');
          if (latest.runId) record.runId = latest.runId;
          if (latest.cancelRequested) record.cancelRequested = true;
          if (latest.gitAuthorized) record.gitAuthorized = true;
          if (record.cancelRequested && record.gitAuthorized) throw new Error('Conflicting delivery decisions');
        }
        await save(record);
        return record;
      } finally { await lease.release(); }
    }
    throw new Error('DELIVERY_BUSY');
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
    read, update,
    save, // Initial creation under the repository claim; existing deliveries use update.
    cancel(expected) {
      return update(expected, latest => {
        if (latest.state !== 'RUNNING' || !latest.attempt || latest.runnerPid !== expected.runnerPid
          || (expected.runId && latest.runId !== expected.runId)) throw new Error('DELIVERY_CHANGED');
        if (latest.gitAuthorized) throw new Error('TOO_LATE_CHECK_GIT');
        return { ...latest, cancelRequested: true };
      });
    },
  };
}

// The hook, not the latest run in the directory, binds this attempt to a review.
// A second child cannot silently adopt the first review or replace its context.
export async function bindDeliveryRun({ delivery, preparedContext }) {
  const { repo, env, runId } = delivery;
  const id = env.OMP_REVIEW_KIT_DELIVERY_ID;
  if (!id) return;
  const store = delivery.store ?? deliveryStore(repo, env);
  const record = await store.read(id);
  // The host now owns the snapshot claim. Read the actual receipts outside
  // the short writer lease, then compare against its current delivery record.
  const receipts = record.protectedInputs
    ? (await readObjections({ scope: { ...preparedContext.scope, repo }, env })).map(row => row.hash).sort()
    : null;
  // The native host always supplies its own root. Never upgrade an older
  // protected record without a reviewer binding into a native authorization.
  function checkKit() {
    if (!record.protectedInputs) return;
    if (!record.authorizedKit || record.authorizedKit !== kitFingerprint(readKitIdentity(delivery.kitRoot))) {
      throw new Error('STALE_OPERATION');
    }
  }
  const assertBranch = () => {
    const ref = execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: repo, env, encoding: 'utf8', windowsHide: true }).trim();
    if (ref !== record.ref) throw new Error('Delivery branch changed during review');
    checkKit();
  };
  function checkAttempt(latest, bound, checkBranch = true) {
    if (latest.state !== 'RUNNING' || !runId || (bound ? latest.runId !== runId : latest.runId)
      || !latest.attempt || latest.attempt !== env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT || latest.ref !== record.ref
      || latest.contextDigest !== preparedContext.contextDigest || latest.requestId !== preparedContext.id
      || !new CommitSnapshot(latest).matches(preparedContext.scope)) {
      throw new Error('Delivery snapshot or author context changed before review');
    }
    if ((latest.protectedInputs !== undefined && latest.protectedInputs !== env.OMP_REVIEW_KIT_OPERATION)
      || (env.OMP_REVIEW_KIT_PROTECTED === '1' && !latest.protectedInputs)) throw new Error('Delivery operation changed');
    if (latest.authorizedKit !== record.authorizedKit) throw new Error('STALE_OPERATION');
    if (latest.cancelRequested) throw new Error('CANCEL_REQUESTED');
    if (latest.gitAuthorized) throw new Error('TOO_LATE_CHECK_GIT');
    if (checkBranch) assertBranch();
  }
  const bound = await store.update(record, latest => {
    checkAttempt(latest, false);
    if (latest.protectedInputs && (!receipts || !Array.isArray(latest.authorizedReceipts)
      || latest.authorizedReceipts.length !== receipts.length
      || receipts.some((hash, i) => latest.authorizedReceipts[i] !== hash))) throw new Error('STALE_OPERATION');
    return { ...latest, runId };
  });
  assertBranch.authorizedKit = bound.authorizedKit;
  assertBranch.beforeStage = async () => {
    checkAttempt(await store.read(id), true);
  };
  assertBranch.allowedMode = bound.allowedMode;
  assertBranch.beforeStage.checkActive = async () => checkAttempt(await store.read(id), true, false);
  // This is the one decision shared by cancellation and fresh/replayed PASS.
  // The host still checks the branch and snapshot synchronously before publication.
  assertBranch.authorize = async () => {
    return store.update(bound, latest => {
      checkAttempt(latest, true);
      return { ...latest, gitAuthorized: true };
    });
  };
  return assertBranch;
}
