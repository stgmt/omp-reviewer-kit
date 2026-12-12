// The host-driven stage pipeline: one native task per stage, in dependency order, each result journaled the
// moment it exists. A stage with a valid journal entry is not run again, so a killed review continues
// from the first stage that has no result instead of starting over.

import { createHash } from 'node:crypto';
import { stageEntryValid } from '../domain/review-journal.mjs';
import { scoutComplete } from './stage-facts.mjs';

/**
 * Runs the plan, reusing journaled stages.
 *
 * Independent work overlaps only with explicit dependencies and an isolated runner slot.
 * Legacy plans and injected single-session runners retain sequential semantics.
 *
 * @param {{
 *   runner: { run: (agent: string, name: string, task: string, signal?: AbortSignal) => Promise<{ evidence: object }>, parallelSlot?: Function },
 *   scoutProtocol?: 'completion@1'|'legacy',
 *   steps: Array<{
 *     id: string,
 *     agent: string,
 *     name: string,
 *     task: string | ((evidence: Map<string, object>) => string),
 *     when?: (evidence: Map<string, object>) => boolean,
 *     dependsOn?: string[], facts?: unknown, requiredPaths?: string[],
 *   }>,
 *   journal?: {
 *     key: string,
 *     read: (id: string) => Promise<object|null>,
 *     write: (id: string, evidence: object) => Promise<void>,
 *   } | null,
 *   onProgress?: (line: string) => void,
 * }} input
 * @returns {Promise<{ stages: object[], evidence: Map<string, object>, reused: string[] }>}
 */
export async function runStagePipeline({ runner, steps, journal = null, onProgress = () => {}, scoutProtocol = 'completion@1' }) {
  const completed = new Map();
  const cacheHits = new Set();
  const parallel = typeof runner.parallelSlot === 'function' && steps.every(step => Array.isArray(step.dependsOn));
  async function execute(step, slot, signal) {
    const evidence = parallel ? new Map(step.dependsOn.filter(id => completed.has(id)).map(id => [id, completed.get(id)])) : completed;
    if (typeof step.when === 'function' && !step.when(evidence)) return;
    // The tree is immutable but a resumed predecessor can have new findings. A missing
    // input and a successful empty search are different dependencies.
    const inputs = step.dependsOn ? createHash('sha256').update(JSON.stringify([
      step.facts, ...step.dependsOn.map(id => {
        const source = evidence.get(id);
        return [id, source?.exitCode, source?.aborted, source?.structuredStatus, source?.data];
      }),
    ])).digest('hex') : undefined;
    const complete = value => scoutComplete(step.requiredPaths, value?.data, scoutProtocol);
    let stageEvidence = null;
    if (journal) {
      const entry = await journal.read(step.id);
      if (stageEntryValid(entry, { key: journal.key, stageId: step.id }) && entry.inputs === inputs && entry.evidence?.agent === step.agent && complete(entry.evidence)) {
        stageEvidence = entry.evidence;
        cacheHits.add(step.id);
        onProgress(`review: stage ${step.id} reused (journal)`);
      }
    }
    if (!stageEvidence) {
      const task = typeof step.task === 'function' ? step.task(evidence) : step.task;
      signal?.throwIfAborted();
      const worker = slot === 0 ? runner : await runner.parallelSlot();
      signal?.throwIfAborted();
      const outcome = await worker.run(step.agent, step.name, task, signal);
      stageEvidence = outcome?.evidence ?? null;
      if (!stageEvidence) throw new Error(`stage ${step.id} produced no evidence`);
      if (stageEvidence.structuredStatus === 'valid' && !complete(stageEvidence)) {
        stageEvidence = { ...stageEvidence, structuredStatus: 'incomplete' };
        onProgress(`review: stage ${step.id} incomplete: missing paths or unresolved inspection`);
      } else if (journal) await journal.write(step.id, stageEvidence, inputs);
    }
    completed.set(step.id, stageEvidence);
  }
  if (parallel) await runReady(steps, execute);
  else for (const step of steps) await execute(step, 0);
  const ids = steps.map(step => step.id).filter(id => completed.has(id));
  const evidence = new Map(ids.map(id => [id, completed.get(id)]));
  return { stages: [...evidence.values()], evidence, reused: ids.filter(id => cacheHits.has(id)) };
}

// Keep at most two tasks in flight. A skipped conditional is settled but supplies no
// evidence. Completion order never determines journal inputs, lane order or the report.
async function runReady(steps, execute) {
  const pending = new Set(steps);
  const settled = new Set();
  const active = new Map();
  const batch = new AbortController();
  if (new Set(steps.map(step => step.id)).size !== steps.length) throw new Error('duplicate stage id');
  try {
    while (pending.size || active.size) {
      for (const slot of [0, 1]) {
        if (active.has(slot)) continue;
        const step = [...pending].find(item => item.dependsOn.every(id => settled.has(id)));
        if (!step) break;
        pending.delete(step);
        active.set(slot, execute(step, slot, batch.signal).then(() => ({ slot, id: step.id })));
      }
      if (!active.size) throw new Error('missing or cyclic stage dependency');
      const { slot, id } = await Promise.race(active.values());
      active.delete(slot);
      settled.add(id);
    }
  } finally {
    // Never let snapshot cleanup race an outstanding sibling or its journal write.
    if (active.size) batch.abort();
    await Promise.allSettled(active.values());
  }
}

/**
 * The tool budget of one hunter lane, from what the scout found: a small diff and few consumers get
 * a short leash; anything larger gets the full one.
 *
 * @param {{ changedPaths: number, consumers: number }} input
 * @returns {number}
 */
export function hunterBudget({ changedPaths, consumers }) {
  return changedPaths <= 5 && consumers <= 3 ? 15 : 30;
}
