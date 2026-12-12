// omp-reviewer-kit runner v0.40.1
// omp-reviewer-kit runner: the Node launcher of the native review. The review runs under Bun in
// src/native/native-host.mjs because OMP's library is a Bun package. The launcher checks Bun and
// prepares the pinned library outside the repository when a host install does not include it.
// Usage (the hook passes nothing): node scripts/run-review.mjs [repository]
// Context commands: node scripts/run-review.mjs [repository] --context request|show|submit …

import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../src/infra/main-module.mjs';
import { ensureReviewRuntime } from '../src/infra/ensure-review-runtime.mjs';
import { MAX_COMMIT_CONTEXT_BYTES, requestCommitContext, showCommitContexts, submitCommitContext } from '../src/application/commit-context.mjs';
import { loadBaseEvidence } from '../src/native/evidence/manifest.mjs';
import { captureStagedScope, readFrozenChange } from '../src/native/snapshot.mjs';
import { pinGitInvocationPaths, resolveRepositoryRoot } from '../src/infra/git-index-identity.mjs';
import { sameRepository } from '../src/infra/repo-identity.mjs';

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function block(message) {
  process.stderr.write(`review: BLOCK (${message})\n`);
  process.exitCode = 1;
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
  spawnImpl = spawn,
  proc = process,
  stderr = process.stderr,
}) {
  const args = prepared
    ? [host, repo, prepared.id, prepared.requestDigest, prepared.contextDigest]
    : [host, repo];
  const child = spawnImpl(bun, args, { stdio: 'inherit', env, windowsHide: true, cwd: repo });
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

function contextSummary({ state, id, scope, reason }) {
  return { state, id, scope, reason };
}

function contextRequired({ id, reason, scope }) {
  const stub = '.omp/review-kit/run-review.mjs';
  const launcher = sameRepository(scope.repo, kitRoot)
    ? 'node scripts/run-review.mjs'
    : existsSync(path.join(scope.repo, stub)) ? `node ${stub}` : 'the same launcher with';
  process.stderr.write([
    `review: CONTEXT_REQUIRED ${id} (${reason}); review has not started`,
    `From the repo root, read the exact request: ${launcher} --context show ${id}`,
    `To inspect the frozen diff, add --diff to that command. Do not use the index after a refused partial commit.`,
    'Collect only the task decisions you can source and the riskiest scenario in this change. Separate requirements and prohibitions; name their source. Say intent is unknown if the agreement is unavailable. Do not include transcripts, secrets, or claims of approval.',
    'JSON fields: delivery (complete|partial|unknown), intent, optional focus [{path,scenario}], optional unknowns [string].',
    'For sourced intent: {"status":"known","checks":[{"kind":"requirement","text":"…","source":"…"}]}. Use kind "prohibition" for must-not behavior.',
    'If intent is unavailable: {"delivery":"unknown","intent":{"status":"unknown","reason":"Explain what source was unavailable"}}. Unknown intent does not skip review.',
    `Attach JSON: ${launcher} --context submit ${id} <file-or->`,
    'Then repeat the same git commit command. No review finding or verdict exists yet.',
    '',
  ].join('\n'));
}

async function authorContextInput(file) {
  const input = file === '-' ? process.stdin : createReadStream(path.resolve(file));
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > MAX_COMMIT_CONTEXT_BYTES) throw new Error(`context exceeds ${MAX_COMMIT_CONTEXT_BYTES} bytes`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw new Error('context input is not valid UTF-8 JSON');
  }
}

async function contextCommand({ repo, args, env }) {
  const [action, id, extra] = args;
  if (action === 'request' && args.length === 1) {
    const scope = await captureStagedScope({ repo, env });
    const result = await requestCommitContext({ scope, env });
    process.stdout.write(`${JSON.stringify(contextSummary(result))}\n`);
    return;
  }
  if (action === 'show' && (args.length <= 2 || (id && extra === '--diff' && args.length === 3))) {
    const root = await resolveRepositoryRoot({ repo, env });
    const rows = await showCommitContexts({ repo: root, id: id ?? null, env });
    if (extra === '--diff') {
      const { diff } = await readFrozenChange(rows[0].scope, env);
      process.stdout.write(diff);
    } else {
      process.stdout.write(`${JSON.stringify(rows.map(contextSummary))}\n`);
    }
    return;
  }
  if (action === 'submit' && id && extra && args.length === 3) {
    const root = await resolveRepositoryRoot({ repo, env });
    const context = await authorContextInput(extra);
    const result = await submitCommitContext({ repo: root, id, context, env });
    process.stdout.write(`review: CONTEXT_READY ${result.id}; normal review still required\n`);
    return;
  }
  throw new Error('usage: --context request | show [id [--diff]] | submit <id> <file-or->');
}

function launcherFor(repo) {
  const stub = '.omp/review-kit/run-review.mjs';
  return sameRepository(repo, kitRoot)
    ? 'node scripts/run-review.mjs'
    : existsSync(path.join(repo, stub)) ? `node ${stub}` : 'the same launcher with';
}

function evidenceRequired({ reason, changedPaths, launcher }) {
  process.stderr.write([
    `review: EVIDENCE_REQUIRED (${reason}); review has not started`,
    `Changed paths: ${changedPaths.length > 0 ? changedPaths.join(', ') : '(none)'}`,
    'Required in the base revision (HEAD), never staged: evidence/manifest.json with schema "review-evidence@1", provider, records (a basename), sha256 (the SHA-256 of the records file bytes) and scope (glob patterns covering every changed path).',
    'A staged manifest or records cannot certify the change; the base revision must carry them.',
    'Owner alternative: an owner-approved waiver inside evidence/manifest.json: {"schema":"review-evidence@1","scope":["**"],"source":"owner-waived","waiver":{"owner":"…","reason":"…","scope":["**"],"expiry":"YYYY-MM-DD"}}.',
    'Bootstrap:',
    `  1. ${launcher} --evidence init`,
    '  2. Fill evidence/records.md with measured observations; set provider, records, scope and the sha256 of the exact records bytes in evidence/manifest.json.',
    '  3. Commit only evidence/manifest.json and its records file into a base commit.',
    '  4. Repeat the original commit.',
    `Preview coverage, the records hash and the record sections without committing: ${launcher} --evidence preview [--paths a.mjs,b.mjs]`,
    'Scope patterns: exact paths, `*` inside one path segment (e.g. dir/billing_*.go), a whole `**` segment, or `**` alone. Records sections carry stable ids (E-<slug>-<n>) and may declare `Behavior: internal-test|external-provider|deployment-execution`.',
    '',
  ].join('\n'));
}

function evidenceStaged({ stagedPaths, changedPaths, launcher }) {
  process.stderr.write([
    `review: EVIDENCE_STAGED (${stagedPaths.join(', ')}); review has not started`,
    'Evidence is read only from the base revision (HEAD): a manifest or records file staged with this change cannot certify it, so the review has not started and no model ran.',
    `Changed paths: ${changedPaths.join(', ')}`,
    'Do this instead, in order:',
    '  1. Run the tests or probe that measure the changed behaviour and append the measured rows to the records file named in evidence/manifest.json (no manifest yet? create the template with the bootstrap command below).',
    '  2. Set the manifest sha256 to the SHA-256 of the exact records bytes.',
    '  3. Commit ONLY evidence/manifest.json and its records file, as a separate base commit.',
    '  4. For a merge commit: land that evidence commit on the current branch BEFORE the merge commit, then redo the merge/commit.',
    '  5. Repeat the original commit.',
    `Bootstrap template (only when no manifest exists yet): ${launcher} --evidence init`,
    '',
  ].join('\n'));
}

async function evidenceInit({ repo, env }) {
  const scope = await captureStagedScope({ repo, env });
  const changed = scope.paths.filter(file => file !== 'evidence/manifest.json' && !file.startsWith('evidence/'));
  const dir = path.join(scope.repo, 'evidence');
  const manifestPath = path.join(dir, 'manifest.json');
  if (existsSync(manifestPath)) throw new Error('evidence/manifest.json already exists; edit it instead of re-initializing');
  mkdirSync(dir, { recursive: true });
  const manifest = {
    schema: 'review-evidence@1',
    provider: '<provider or probe that produced the records>',
    records: 'records.md',
    sha256: '<sha256 of the exact records file bytes>',
    scope: changed.length > 0 ? changed : ['<glob patterns covering every changed path>'],
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const recordsPath = path.join(dir, 'records.md');
  if (!existsSync(recordsPath)) {
    writeFileSync(recordsPath, '# Measured records\n\nRaw observations (provider responses, probe rows) that evidence checks cite. Replace this line with measured bytes.\n', 'utf8');
  }
  process.stdout.write([
    'review: EVIDENCE_TEMPLATE evidence/manifest.json and evidence/records.md',
    'Fill the records with measured observations, then set records, provider, scope and the sha256 of the exact records bytes.',
    'Commit only the evidence into a base commit; a staged manifest cannot certify another change.',
    'Then repeat the original commit; the review reads the evidence from that base revision and the journal key changes.',
    '',
  ].join('\n'));
}

async function evidencePreview({ repo, args, env }) {
  let paths = null;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--paths') {
      paths = (args[index + 1] ?? '').split(',').map(value => value.trim()).filter(Boolean);
      index += 1;
    } else if (args[index].startsWith('--paths=')) {
      paths = args[index].slice('--paths='.length).split(',').map(value => value.trim()).filter(Boolean);
    } else {
      throw new Error('usage: --evidence preview [--paths a.mjs,b.mjs]');
    }
  }
  const changedPaths = paths ?? [...(await captureStagedScope({ repo, env })).paths];
  // Loaded on demand: the preview is an auxiliary command, and a launcher copied without it
  // (a partial runtime tree) must still start a review.
  const { formatEvidencePreview } = await import('./evidence-preview.mjs');
  const { lines, ok } = formatEvidencePreview({ repo, changedPaths, env });
  for (const line of lines) process.stdout.write(`${line}\n`);
  process.exitCode = ok ? 0 : 1;
}

async function evidenceCommand({ repo, args, env }) {
  const [action] = args;
  if (action === 'init' && args.length === 1) return evidenceInit({ repo, env });
  if (action === 'preview') return evidencePreview({ repo, args: args.slice(1), env });
  throw new Error('usage: --evidence init | --evidence preview [--paths a.mjs,b.mjs]');
}

async function main(argv) {
  const atRoot = argv[0] === '--context' || argv[0] === '--evidence';
  const repo = path.resolve(atRoot ? process.cwd() : (argv[0] ?? process.cwd()));
  const args = argv.slice(atRoot ? 0 : 1);
  let env = { ...process.env };
  delete env.OMP_REVIEW_KIT_RUNTIME_ROOT;
  if (env.OMP_REVIEW_KIT_CONTEXT_DIR) env.OMP_REVIEW_KIT_CONTEXT_DIR = path.resolve(env.OMP_REVIEW_KIT_CONTEXT_DIR);
  let prepared;
  try {
    env = await pinGitInvocationPaths(repo, env);
    if (args[0] === '--context') return await contextCommand({ repo, args: args.slice(1), env });
    if (args[0] === '--evidence') return await evidenceCommand({ repo, args: args.slice(1), env });
    if (args.length !== 0) throw new Error('usage: node run-review.mjs [repository] [--context command | --evidence init | --evidence preview [--paths a.mjs,b.mjs]]');
    const scope = await captureStagedScope({ repo, env });
    const changedPaths = [...scope.paths];
    // The mandatory evidence gate runs before the context request and before any model: a base
    // revision without a manifest and without an owner waiver refuses the commit. A change that
    // adds only the evidence is the bootstrap: it becomes the base revision it cannot read yet.
    const evidenceOnly = changedPaths.length > 0
      && changedPaths.every(file => file === 'evidence/manifest.json' || file.startsWith('evidence/'));
    if (!evidenceOnly && changedPaths.length > 0) {
      // Staged evidence mixed into another change can never certify it (the host reads HEAD only),
      // and that fact is deterministic: refuse before any model with the evidence-first recipe
      // instead of spending a full review to say the same thing at the verdict.
      const stagedEvidencePaths = changedPaths.filter(file => file === 'evidence/manifest.json' || file.startsWith('evidence/'));
      if (stagedEvidencePaths.length > 0) {
        evidenceStaged({ stagedPaths: stagedEvidencePaths, changedPaths, launcher: launcherFor(scope.repo) });
        process.exitCode = 1;
        return;
      }
      const evidence = loadBaseEvidence({ repo: scope.repo, changedPaths, env });
      if (evidence.status === 'missing' || evidence.status === 'failed') {
        evidenceRequired({ reason: evidence.reason, changedPaths, launcher: launcherFor(scope.repo) });
        process.exitCode = 1;
        return;
      }
    }
    prepared = await requestCommitContext({ scope, env });
    if (prepared.state === 'skipped') {
      process.stderr.write('review: SKIPPED (no staged changes)\n');
      return;
    }
    if (prepared.state === 'required') {
      contextRequired(prepared);
      process.exitCode = 1;
      return;
    }
  } catch (error) {
    process.stderr.write(`review: CONTEXT_ERROR (${error instanceof Error ? error.message : String(error)})\n`);
    process.exitCode = 1;
    return;
  }
  let bun = process.env.OMP_REVIEW_KIT_BUN || 'bun';
  let probe = spawnSync(bun, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (!process.env.OMP_REVIEW_KIT_BUN && process.platform === 'win32' &&
      probe.error?.code === 'ENOENT' && process.env.USERPROFILE) {
    bun = path.join(process.env.USERPROFILE, '.bun', 'bin', 'bun.exe');
    probe = spawnSync(bun, ['--version'], { encoding: 'utf8', windowsHide: true });
  }
  if (probe.error || probe.status !== 0) {
    return block(`bun is required for the native review (set OMP_REVIEW_KIT_BUN or install https://bun.sh): ${probe.error?.message ?? `exit ${probe.status}`}`);
  }
  if (!findLibrary()) {
    try {
      process.stderr.write('review: preparing the pinned OMP runtime outside the repository\n');
      const runtime = ensureReviewRuntime({ kitRoot, repoRoot: prepared.scope.repo, bun, bunVersion: String(probe.stdout).trim() });
      env.OMP_REVIEW_KIT_RUNTIME_ROOT = runtime;
      env.NODE_PATH = [path.join(runtime, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
    } catch (error) {
      return block(`the OMP library (@oh-my-pi/pi-coding-agent) is not installed and its runtime could not be prepared: ${error.message}`);
    }
  }
  runHost({ bun, host, repo: prepared.scope.repo, env, prepared });
}

if (isMainModule(import.meta.url)) {
  await main(process.argv.slice(2));
}
