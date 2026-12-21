// One anonymous event per completed author CLI invocation. A commit can block
// before there is a run record, and a passing review need not create a commit.
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { attemptLinks, runsRootDir } from './review-run-store.mjs';
import { authorReason, hashOrNull } from '../domain/review-run-summary.mjs';
import { externalStorage, repoIdentity } from './repo-identity.mjs';
import { writeJsonAtomic } from './atomic-json-file.mjs';

const COMMANDS = new Set(['--commit', '--continue', '--resume', '--delivery-status', '--plan', '--close', '--dispute', '--cancel']);
const STATES = new Set(['COMMITTED', 'RUNNING', 'BUSY', 'INTERRUPTED', 'REFUSED', 'NEEDS_FIX', 'RECEIVED', 'NONE', 'CLOSED', 'AWAITING_AUTHORIZATION']);

function outcome(row) {
  return {
    state: STATES.has(row.state) ? row.state : 'unknown',
    reason: authorReason(row.reason),
    revision: Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : null,
    recovered: typeof row.recovered === 'boolean' ? row.recovered : null,
  };
}

const digest = value => createHash('sha256').update(value).digest('hex');
const root = env => path.join(runsRootDir({ env }), 'author-events');
const ageLimit = 30 * 24 * 60 * 60 * 1000;
const managed = /^event-(\d{13})-[0-9a-f]{32}\.json$/u;

async function inventory(dir, now) {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && managed.test(entry.name)).map(entry => entry.name).sort().reverse();
  const cutoff = names.findIndex((name, i) => i >= 1000 || Number(managed.exec(name)[1]) < now - ageLimit);
  return cutoff < 0 ? { kept: names, stale: [] } : { kept: names.slice(0, cutoff), stale: names.slice(cutoff) };
}

export async function recordAuthorEvent(input) {
  const { repo, env, args, result, startedAt, now = Date.now } = input;
  try {
    const finishedAt = now();
    if (!Number.isSafeInteger(startedAt) || startedAt < 0 || startedAt > finishedAt) return;
    const dir = externalStorage(repo, root(env));
    // Persist the analytics vocabulary, not arbitrary arguments.
    const command = args[0] === 'status' ? '--delivery-status' : '--' + args[0];
    if (!COMMANDS.has(command)) return;
    const links = attemptLinks(repo, result);
    const event = {
      schema: 'author-event@1', ...links, startedAt, finishedAt, command, ...outcome(result),
      commitHash: result.state === 'COMMITTED' && typeof result.commit === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(result.commit)
        ? digest(`${links.repoHash}:${result.commit}`) : null,
      responseBytes: Buffer.byteLength(JSON.stringify(result)),
    };
    await writeJsonAtomic(dir, `event-${finishedAt}-${randomUUID().replaceAll('-', '')}.json`, event);
    const { stale } = await inventory(dir, finishedAt);
    for (const name of stale) await rm(path.join(dir, name), { force: true });
  } catch {
    // An unwritable or racing observation must not change the result of Git.
  }
}

export async function readAuthorEvents({ repo, env, now = Date.now() }) {
  const dir = root(env);
  const repoHash = repo ? digest(repoIdentity(repo)) : null;
  const rows = [];
  const { kept } = await inventory(dir, now).catch(() => ({ kept: [] }));
  for (const name of kept) {
    try {
      const row = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
      if (row?.schema !== 'author-event@1' || (repoHash && row.repoHash !== repoHash)
        || !COMMANDS.has(row.command) || !Number.isSafeInteger(row.startedAt) || row.startedAt < 0
        || !Number.isSafeInteger(row.finishedAt) || row.finishedAt < row.startedAt || row.finishedAt > now
        || !Number.isSafeInteger(row.responseBytes) || row.responseBytes < 0) continue;
      rows.push({ command: row.command, ...outcome(row),
        deliveryHash: hashOrNull(row.deliveryHash), attemptHash: hashOrNull(row.attemptHash),
        runHash: hashOrNull(row.runHash), commitHash: row.state === 'COMMITTED' ? hashOrNull(row.commitHash) : null,
        startedAt: row.startedAt, finishedAt: row.finishedAt, responseBytes: row.responseBytes });
    } catch { /* Corrupt or pruned while reading. */ }
  }
  return rows;
}
