import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureReviewRuntime } from './ensure-review-runtime.mjs';
import { nativeHostEnvironment } from './active-review-snapshot.mjs';

const kitRoot = fileURLToPath(new URL('../../', import.meta.url));
const host = path.join(kitRoot, 'src', 'native', 'native-host.mjs');
// Resolution of the manifest is not a reliable way to find this package: it exports neither
// `./package.json` nor, for `require`, its own entry points (they are `import`-only). The launcher only
// needs the directory, so it walks up the way Node would and checks the one path that must exist in a
// workspace or plugin install.
const LIBRARY_NAME = '@oh-my-pi/pi-coding-agent';
const LIBRARY_ENTRY = '@oh-my-pi/pi-coding-agent/sdk';
const LIBRARY_SUFFIX = path.join('node_modules', '@oh-my-pi', 'pi-coding-agent', 'package.json');

/**
 * Finds an installed OMP library matching the plugin's exact dependency pin. The kit's own
 * folder is checked first, then hoisted parents and finally module resolution.
 *
 * @param {string} root
 * @param {{ resolveEntry?: (specifier: string) => string, exists?: (file: string) => boolean }} [options]
 * @returns {string|null}
 */
export function findLibrary(root = kitRoot, { resolveEntry = specifier => import.meta.resolve(specifier), exists = existsSync } = {}) {
  let expected;
  try {
    expected = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies?.[LIBRARY_NAME];
  } catch {
    return null;
  }
  if (typeof expected !== 'string' || expected === '') return null;
  const matches = manifest => {
    if (!exists(manifest)) return false;
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      return pkg.name === LIBRARY_NAME && pkg.version === expected;
    } catch {
      return false;
    }
  };
  let dir = path.resolve(root);
  for (;;) {
    const candidate = path.join(dir, LIBRARY_SUFFIX);
    if (matches(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  try {
    const entry = resolveEntry(LIBRARY_ENTRY);
    const manifest = packageRootOf(entry.startsWith('file:') ? fileURLToPath(entry) : entry);
    if (manifest && matches(manifest)) return manifest;
  } catch {
    // A layout neither the walk nor the resolver can see is reported as missing, with the fix to run.
  }
  return null;
}

/**
 * The `package.json` of the package an entry point belongs to.
 *
 * @param {string} entry
 * @returns {string|null}
 */
export function packageRootOf(entry) {
  let dir = path.dirname(entry);
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        if (JSON.parse(readFileSync(manifest, 'utf8')).name === LIBRARY_NAME) return manifest;
      } catch {
        // A manifest that cannot be parsed is not the library; keep walking.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Records a launcher failure on the delivery attempt that is still waiting for its review.
 * A different attempt, a settled delivery or a delivery that became bound before this update
 * must keep its record untouched. The caller decides whether a store error is reportable.
 *
 * @param {{ store: { read: Function, update: Function }, env: object, failure: string }} input
 */
export async function recordLauncherFailure({ store, env, failure }) {
  const record = await store.read(env.OMP_REVIEW_KIT_DELIVERY_ID);
  if (record.state === 'RUNNING' && record.attempt && record.attempt === env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT && !record.runId) {
    await store.update(record, latest => {
      if (latest.runId) throw new Error('Review already bound');
      return { ...latest, failure };
    });
  }
}

async function block(message, repo, env, failure) {
  process.stderr.write(`review: BLOCK (${message})\n`);
  process.exitCode = 1;
  if (!env?.OMP_REVIEW_KIT_DELIVERY_ID) return;
  try {
    const { deliveryStore } = await import('./author-delivery-store.mjs');
    await recordLauncherFailure({ store: deliveryStore(repo, env), env, failure });
  } catch { /* The original launcher diagnostic and failure status still stand. */ }
}

/**
 * Runs the native host as a child and keeps the launcher's exit code equal to the host's verdict.
 * `spawnSync` blocked Node and could not forward a signal: a launcher killed by its caller left the
 * Bun host running detached, and a review looked alive after its caller was gone. The child is now
 * asynchronous, every termination signal is forwarded to it, and a child that ends by signal is a
 * failed review, never a pass.
 *
 * @param {{
 *   bun: string,
 *   host: string,
 *   repo: string,
 *   env: NodeJS.ProcessEnv,
 *   prepared?: { id: string, requestDigest: string, contextDigest: string }|null,
 *   spawnImpl?: typeof spawn,
 *   proc?: { on: Function, off: Function, exitCode?: number, platform?: string },
 *   stderr?: { write: (text: string) => void },
 * }} input
 */
export function runHost({
  bun,
  host,
  repo,
  env,
  prepared = null,
  previewCoverage = false,
  spawnImpl = spawn,
  proc = process,
  stderr = process.stderr,
}) {
  const args = prepared
    ? [host, repo, prepared.id, prepared.requestDigest, prepared.contextDigest]
    : [host, repo];
  if (previewCoverage) args.push('--preview-coverage');
  const child = spawnImpl(bun, args, { stdio: 'inherit', env: nativeHostEnvironment(env, host), windowsHide: true, cwd: repo });
  const platform = proc.platform ?? process.platform;
  const signals = platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = new Map();
  let settled = false;
  const settle = code => {
    if (settled) return;
    settled = true;
    for (const [signal, handler] of handlers) proc.off(signal, handler);
    proc.exitCode = code;
  };
  for (const signal of signals) {
    const handler = () => {
      try {
        child.kill(signal);
      } catch {
        // The child is already gone; its close event carries the verdict.
      }
    };
    handlers.set(signal, handler);
    proc.on(signal, handler);
  }
  child.on('error', error => {
    stderr.write(`review: BLOCK [PROCEDURAL] (cannot start the native review host: ${error.message})\n`);
    settle(1);
  });
  child.on('close', code => settle(code ?? 1));
  return child;
}

export async function launchNative({ prepared, env, previewCoverage }) {
  let bun = process.env.OMP_REVIEW_KIT_BUN || 'bun';
  let probe = spawnSync(bun, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (!process.env.OMP_REVIEW_KIT_BUN && process.platform === 'win32' &&
      probe.error?.code === 'ENOENT' && process.env.USERPROFILE) {
    bun = path.join(process.env.USERPROFILE, '.bun', 'bin', 'bun.exe');
    probe = spawnSync(bun, ['--version'], { encoding: 'utf8', windowsHide: true });
  }
  if (probe.error || probe.status !== 0) {
    return block(`bun is required for the native review (set OMP_REVIEW_KIT_BUN or install https://bun.sh): ${probe.error?.message ?? `exit ${probe.status}`}`, prepared.scope.repo, env, 'BUN_UNAVAILABLE');
  }
  if (!findLibrary()) {
    try {
      process.stderr.write('review: preparing the pinned OMP runtime outside the repository\n');
      const runtime = ensureReviewRuntime({ kitRoot, repoRoot: prepared.scope.repo, bun, bunVersion: String(probe.stdout).trim() });
      env.OMP_REVIEW_KIT_RUNTIME_ROOT = runtime;
      env.NODE_PATH = [path.join(runtime, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
    } catch (error) {
      return block(`the OMP library (@oh-my-pi/pi-coding-agent) is not installed and its runtime could not be prepared: ${error.message}`, prepared.scope.repo, env, 'RUNTIME_UNAVAILABLE');
    }
  }
  runHost({ bun, host, repo: prepared.scope.repo, env, prepared, previewCoverage });
}
