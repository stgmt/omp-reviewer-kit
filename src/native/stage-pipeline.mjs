// The host-driven stage pipeline: one native task per stage, in dependency order, each result journaled the
// moment it exists. A stage with a valid journal entry is not run again, so a killed review continues
// from the first stage that has no result instead of starting over.

import { createHash } from 'node:crypto';
import { STAGE_SCHEMA, stageEntryValid } from '../domain/review-journal.mjs';
import { scoutInspection } from './stage-facts.mjs';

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
 * @returns {Promise<{ stages: object[], evidence: Map<string, object>, reused: string[], diagnostics: Map<string, object> }>}
 */
export async function runStagePipeline({ runner, steps, journal = null, onProgress = () => {}, scoutProtocol = 'completion@1' }) {
  const completed = new Map();
  const cacheHits = new Set();
  const diagnostics = new Map();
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
    const inspect = value => step.requiredPaths ? scoutInspection(step.requiredPaths, value?.data, scoutProtocol) : null;
    let scout;
    let stageEvidence = null;
    let reason = 'journal-unavailable';
    if (journal) {
      const entry = await journal.read(step.id);
      const valid = stageEntryValid(entry, { key: journal.key, stageId: step.id });
      if (valid && entry.inputs === inputs && entry.evidence?.agent === step.agent) {
        scout = inspect(entry.evidence);
        if (scout && !scout.complete) reason = 'incomplete-entry';
        else if (step.matchesInputs && !step.matchesInputs(entry.evidence, evidence)) reason = 'inputs-changed';
        else {
          stageEvidence = entry.evidence;
          reason = 'stage-journal';
          cacheHits.add(step.id);
          onProgress(`review: stage ${step.id} reused (journal)`);
        }
      } else if (!entry) reason = 'no-readable-entry';
      else if (entry.schema !== STAGE_SCHEMA) reason = 'schema-mismatch';
      else if (entry.key !== journal.key || entry.stageId !== step.id) reason = 'identity-mismatch';
      else if (!valid) reason = 'invalid-entry';
      else if (entry.inputs !== inputs) reason = 'inputs-changed';
      else reason = 'agent-mismatch';
    }
    if (!stageEvidence) {
      const task = typeof step.task === 'function' ? step.task(evidence) : step.task;
      signal?.throwIfAborted();
      const worker = slot === 0 ? runner : await runner.parallelSlot();
      signal?.throwIfAborted();
      const outcome = await worker.run(step.agent, step.name, task, signal);
      stageEvidence = outcome?.evidence ?? null;
      if (!stageEvidence) throw new Error(`stage ${step.id} produced no evidence`);
      scout = inspect(stageEvidence);
      if (stageEvidence.structuredStatus === 'valid' && scout && !scout.complete) {
        stageEvidence = { ...stageEvidence, structuredStatus: 'incomplete' };
        onProgress(`review: stage ${step.id} incomplete: ${scout.issues.join(', ')}`);
      } else if (journal) await journal.write(step.id, stageEvidence, inputs);
    }
    completed.set(step.id, stageEvidence);
    const observed = { reason, inputs };
    if (scout) {
      scout.consumers = hunterConsumers(stageEvidence);
      if (stageEvidence.structuredStatus !== 'valid' || stageEvidence.exitCode !== 0 || stageEvidence.aborted) {
        if (stageEvidence.structuredStatus !== 'incomplete') scout.issues.unshift('invalid-output');
        scout.complete = false;
      }
      observed.scout = scout;
    }
    diagnostics.set(step.id, observed);
  }
  if (parallel) await runReady(steps, execute);
  else for (const step of steps) await execute(step, 0);
  const ids = steps.map(step => step.id).filter(id => completed.has(id));
  const evidence = new Map(ids.map(id => [id, completed.get(id)]));
  return { stages: [...evidence.values()], evidence, reused: ids.filter(id => cacheHits.has(id)), diagnostics };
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

export function hunterConsumers(stage) {
  const consumers = stage?.data?.relevant_consumers;
  return stage?.structuredStatus === 'valid' && stage.exitCode === 0 && !stage.aborted
    && Array.isArray(consumers) && consumers.every(value => typeof value === 'string' && value.trim())
    ? consumers.length : null;
}

/**
 * The tool budget of one hunter lane, from what the scout found: a small diff and few consumers get
 * a short leash; anything larger gets the full one.
 *
 * @param {{ changedPaths: number, consumers: number|null, reported?: number }} input
 * @returns {number}
 */
export function hunterBudget({ changedPaths, consumers, reported }) {
  // Preserve the old threshold even for a partial list; the diagnostic count stays unknown.
  return changedPaths <= 5 && (consumers ?? reported ?? 0) <= 3 ? 15 : 30;
}
