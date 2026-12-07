// A provider probe with an executable answer. A model selector that this returns `ok: true` for was
// reachable from this machine at this moment; a selector that fails carries the exact exit code and
// output. The report quotes this JSON, so "the provider is down" is a measurement, not an inference.

import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROMPT = 'Reply with exactly: PROVIDER_OK';
const MAX_OUTPUT = 4000;

function bounded(text) {
  const value = typeof text === 'string' ? text : '';
  return value.length > MAX_OUTPUT ? `${value.slice(0, MAX_OUTPUT)}...` : value;
}

/**
 * Runs one OMP request against exactly one model selector.
 *
 * @param {string} model
 * @param {{ spawn?: typeof spawnSync, ompBin?: string, timeoutMs?: number, prompt?: string }} [options]
 * @returns {{ model: string, ok: boolean, exitCode: number|null, stdout: string, stderr: string, durationMs: number }}
 */
export function probeModel(model, {
  spawn = spawnSync,
  ompBin = process.env.OMP_REVIEW_KIT_OMP_BIN || 'omp',
  timeoutMs = 120_000,
  prompt = PROMPT,
} = {}) {
  const started = performance.now();
  const result = spawn(ompBin, ['-p', '--model', model, prompt], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  const durationMs = Math.round(performance.now() - started);
  const exitCode = typeof result?.status === 'number' ? result.status : null;
  const stdout = bounded(result?.stdout);
  const stderr = bounded(result?.stderr);
  const ok = exitCode === 0 && stdout.trim().length > 0;
  return { model, ok, exitCode, stdout, stderr, durationMs };
}

/**
 * CLI: `node scripts/probe-model.mjs <model-selector>`. One JSON object on stdout; exit 0 only when
 * the probe answered.
 *
 * @param {string[]} argv
 * @param {{ probe?: typeof probeModel, stdout?: { write: Function }, stderr?: { write: Function } }} [io]
 * @returns {number} exit code
 */
export function runProbeCli(argv, { probe = probeModel, stdout = process.stdout, stderr = process.stderr } = {}) {
  const model = argv[0];
  if (!model) {
    stderr.write('usage: node scripts/probe-model.mjs <model-selector>\n');
    return 2;
  }
  const result = probe(model);
  stdout.write(`${JSON.stringify(result)}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runProbeCli(process.argv.slice(2));
}
