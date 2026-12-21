// Optional owner-side adapter for authorDelivery.authorization.consume. The
// trusted caller chooses one private local directory per budget, never per D.
import path from 'node:path';
import { mkdir, readFile, rmdir } from 'node:fs/promises';
import { writeJsonAtomic } from './atomic-json-file.mjs';

const named = value => typeof value === 'string' && value.trim().length > 0;
const fingerprintOf = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const valid = row => row?.starts === 1 && named(row.executor) && named(row.generation) && named(row.attempt)
  && /^D-[a-f0-9]{32}$/u.test(row.deliveryId) && fingerprintOf(row.fingerprint);

function checked(state) {
  if (state?.schema !== 'owner-budget@1' || !named(state.executor) || !named(state.generation)
    || !Array.isArray(state.generations) || state.generations.at(-1) !== state.generation
    || new Set(state.generations).size !== state.generations.length
    || !Number.isSafeInteger(state.limit) || !Array.isArray(state.spent) || state.limit < state.spent.length
    || !state.spent.every(valid) || !Array.isArray(state.approved) || !state.approved.every(fingerprintOf)) {
    throw new Error('INVALID_OWNER_BUDGET');
  }
  return state;
}

export function ownerBudget(dir) {
  if (!path.isAbsolute(dir)) throw new Error('Private absolute directory required');
  const lock = path.join(dir, 'writer.lock');
  const read = async () => checked(JSON.parse(await readFile(path.join(dir, 'budget.json'), 'utf8')));
  // The lock covers only one short read-modify-write. A competing executor waits
  // for it instead of being reported as an authorization refusal; a lock that is
  // never released is still left untouched and refuses after the bounded wait.
  async function lockWriter() {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await mkdir(lock);
        return;
      } catch (error) {
        if (error.code !== 'EEXIST' || attempt >= 100) throw error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
  }
  // Never reclaim a dead writer automatically. Reconcile its last operation first.
  async function change(update, initializing = false) {
    await lockWriter();
    try {
      const state = await read().catch(error => {
        if (initializing && error.code === 'ENOENT') return null;
        throw error;
      });
      const next = update(state);
      if (!next) return false;
      await writeJsonAtomic(dir, 'budget.json', checked(next));
      return true;
    } finally { await rmdir(lock); }
  }
  return {
    async status() {
      const state = await read();
      return { ...state, remaining: state.limit - state.spent.length };
    },
    configure(expected, { generation, executor, limit, approved }) {
      return change(state => {
        if ((state?.generation ?? null) !== expected) throw new Error('STALE_OWNER_GENERATION');
        return { schema: 'owner-budget@1', generation, executor, limit, approved,
          generations: [...(state?.generations ?? []), generation], spent: state?.spent ?? [] };
      }, expected === null);
    },
    async consume({ executor, generation, fingerprint, deliveryId, attempt, starts }) {
      const row = { executor, generation, fingerprint, deliveryId, attempt, starts };
      if (!valid(row)) return false;
      return change(state => {
        if (state.executor !== executor || state.generation !== generation || state.spent.length >= state.limit
          || !state.approved.includes(fingerprint) || state.spent.some(item => item.fingerprint === fingerprint)) return null;
        return { ...state, spent: [...state.spent, row] };
      }).catch(() => false);
    },
  };
}
