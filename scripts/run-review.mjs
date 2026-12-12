// omp-reviewer-kit runner v0.42.0
// omp-reviewer-kit runner: the Node launcher of the native review. The review runs under Bun in
// src/native/native-host.mjs because OMP's library is a Bun package. The launcher checks Bun and
// prepares the pinned library outside the repository when a host install does not include it.
// Usage (the hook passes nothing): node scripts/run-review.mjs [repository]
// Context commands: node scripts/run-review.mjs [repository] --context request|show|submit …

import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coveragePlan } from '../src/domain/coverage-plan.mjs';
import { isMainModule } from '../src/infra/main-module.mjs';
import { ensureReviewRuntime } from '../src/infra/ensure-review-runtime.mjs';
import { MAX_COMMIT_CONTEXT_BYTES, commitContextTemplate, findAncestorContext, requestCommitContext, showCommitContexts, submitCommitContext, validateCommitContext } from '../src/application/commit-context.mjs';
import { previewBaseEvidence } from '../src/native/evidence/manifest.mjs';
import { formatDiffSize, formatSplitSuggestion } from '../src/domain/diff-budget.mjs';
import { evidenceAdmission, requirements, reviewBudget, POLICY_DIGEST } from '../src/domain/review-policy.mjs';
import { reviewProfileFor } from '../src/domain/file-class.mjs';
import { captureStagedScope, readFrozenChange, stagedClasses } from '../src/native/snapshot.mjs';
import { pinGitInvocationPaths, resolveRepositoryRoot, runStagedGit } from '../src/infra/git-index-identity.mjs';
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

async function block(message, repo, env, failure) {
  process.stderr.write(`review: BLOCK (${message})\n`);
  process.exitCode = 1;
  if (!env?.OMP_REVIEW_KIT_DELIVERY_ID) return;
  try {
    const { deliveryStore } = await import('../src/infra/author-delivery-store.mjs');
    const store = deliveryStore(repo, env);
    const record = await store.read(env.OMP_REVIEW_KIT_DELIVERY_ID);
    if (record.state === 'RUNNING' && record.attempt === env.OMP_REVIEW_KIT_DELIVERY_ATTEMPT && !record.runId) {
      await store.save({ ...record, failure });
    }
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

function contextSummary({ state, id, scope, reason, context, contextDigest }) {
  return { state, id, scope, reason, ...(context ? { context, contextDigest } : {}) };
}

function contextRequired({ id, reason, scope }, ancestor = null) {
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
    ...(ancestor ? [
      `A context was already submitted for an ancestor commit (${String(ancestor.headOid ?? 'pre-first-commit').slice(0, 12)}); compare changed paths with --prepare --json, check task intent and update this draft before explicit submission:`,
      '```json',
      JSON.stringify(ancestor.context),
      '```',
    ] : []),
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
  if (action === 'validate' && id && args.length === 2) {
    let verdict;
    try {
      verdict = validateCommitContext(await authorContextInput(id));
    } catch (error) {
      verdict = { ok: false, problems: [{ field: '$', reason: error instanceof Error ? error.message : String(error) }] };
    }
    process.stdout.write(`${JSON.stringify({ ok: verdict.ok, problems: verdict.problems })}\n`);
    process.exitCode = verdict.ok ? 0 : 1;
    return;
  }
  if (action === 'init' && args.length <= 2) {
    process.stdout.write(`${JSON.stringify(commitContextTemplate(), null, 2)}\n`);
    return;
  }
  throw new Error('usage: --context request | show [id [--diff]] | submit <id> <file-or-> | validate <file-or-> | init [id]');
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

async function inspectChange(scope, env, context = null) {
  const { diff, paths } = await readFrozenChange(scope, env);
  const base = previewBaseEvidence({ repo: scope.repo, changedPaths: paths, headOid: scope.headOid, env });
  const admission = evidenceAdmission(paths, base, context?.evidence_ids);
  const budget = reviewBudget(paths, diff.length, env);
  const entries = await stagedClasses(scope, env);
  const profile = reviewProfileFor(entries);
  return { base, admission, budget, profile, checklist: coveragePlan({ diff, entries, profile }) };
}

// Model-free inspection never submits context. Only --prepare persists a request.
// A file is a draft. It cannot satisfy the author's gate until this exact digest is submitted.
async function readiness(scope, env, current, contextFile) {
  let checked;
  try {
    if (contextFile) checked = validateCommitContext(await authorContextInput(contextFile));
    else if (current.state === 'ready') checked = validateCommitContext(current.context);
    if (checked?.context?.previous_run_id) {
      const { previousResponse } = await import('../src/infra/review-session.mjs');
      try { await previousResponse({ repo: scope.repo, env, context: checked.context }); }
      catch (error) { checked.problems.push({ field: 'previous_run_id', reason: error.message }); }
    }
  } catch (error) {
    checked = { problems: [{ field: '$', reason: error.message }] };
  }
  const inspection = await inspectChange(scope, env, checked?.context);
  const { admission, budget } = inspection;
  const problems = [...(checked?.problems ?? []), ...admission.problems];
  const context = { checked: !!checked, ok: checked ? !problems.length : null, problems };
  const needsContext = !!scope.paths.length && (!context.ok || current.state !== 'ready' || checked?.contextDigest !== current.contextDigest);
  const actions = [];
  if (admission.reason) actions.push('ADD_EVIDENCE');
  if (budget.refused) actions.push('SPLIT_CHANGE');
  if (needsContext) actions.push('SUBMIT_CONTEXT');
  const valid = admission.ok && !budget.refused && context.ok !== false;
  return { ...inspection, context, actions, valid, ok: valid && !needsContext };
}

async function preflightCommand({ repo, mode, args, env }) {
  let contextFile;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') continue;
    if (arg === '--context') contextFile = args[++index];
    else if (arg.startsWith('--context=')) contextFile = arg.slice('--context='.length);
    else throw new Error('usage: ' + mode + ' [--json] [--context <file-or->]');
    if (!contextFile || contextFile.startsWith('--')) throw new Error('missing --context file or -');
  }
  const scope = await captureStagedScope({ repo, env });
  const current = await requestCommitContext({ scope, env, inspectOnly: mode !== '--prepare' });
  const request = mode === '--prepare' ? current : null;
  const { ok, valid, context, actions, base, admission, budget, profile, checklist } = await readiness(scope, env, current, contextFile);
  const output = {
    ok, profile, coveragePlan: checklist,
    actions,
    policyDigest: POLICY_DIGEST, headOid: scope.headOid, treeOid: scope.treeOid,
    requirements: requirements({ profile, evidenceOnly: admission.evidenceOnly }),
    evidence: { ...base, sections: base.sections.map(section => section.id),
      stagedRefused: admission.stagedRefused, evidenceOnly: admission.evidenceOnly, reason: admission.reason },
    budget: { suggestion: null, ...budget }, context,
    notChecked: [...(context.checked || !scope.paths.length ? [] : ['context']), 'model review'],
  };
  if (request) {
    output.request = contextSummary(request);
    if (request.state === 'required') {
      output.template = commitContextTemplate();
      output.ancestor = await findAncestorContext({ repo: scope.repo, headOid: scope.headOid, env }).catch(() => null);
      if (output.ancestor) {
        const [previous] = await showCommitContexts({ repo: scope.repo, id: output.ancestor.id, env });
        output.ancestor.addedPaths = scope.paths.filter(file => !previous.scope.paths.includes(file));
        output.ancestor.removedPaths = previous.scope.paths.filter(file => !scope.paths.includes(file));
        output.ancestor.treeChanged = previous.scope.treeOid !== scope.treeOid;
        const diff = await runStagedGit(scope.repo, env, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', previous.scope.treeOid, scope.treeOid]).catch(() => null);
        output.ancestor.modifiedPaths = diff ? diff.toString('utf8').split('\0').filter(file => scope.paths.includes(file) && previous.scope.paths.includes(file)) : null;
      }
    }
  }
  if (args.includes('--json') || mode !== '--preflight') {
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    const { formatEvidencePreview } = await import('./evidence-preview.mjs');
    const lines = admission.evidenceOnly ? ['evidence: separate bootstrap; not proof for another change']
      : formatEvidencePreview({ preview: base }).lines;
    if (admission.stagedRefused) lines.push('staged evidence: REFUSED (EVIDENCE_STAGED)');
    lines.push('budget: ' + (budget.refused ? 'REFUSED (' + budget.reason + ') ' : '') + budget.paths + ' paths, ' + formatDiffSize(budget.bytes));
    lines.push(...formatSplitSuggestion(budget.suggestion));
    if (!context.checked) lines.push('context: not checked (pass --context <file> to validate author context)');
    else if (context.ok) lines.push('context: ok');
    else for (const problem of context.problems) lines.push('context problem ' + problem.field + ': ' + problem.reason);
    lines.push('preflight: ' + (ok ? 'READY' : valid ? 'SUBMIT_CONTEXT' : 'FAIL') + ' — no model ran; not a review verdict');
    process.stdout.write(lines.join('\n') + '\n');
  }
  process.exitCode = (mode === '--preflight' ? ok : valid) ? 0 : 1;
}

async function evidenceCommand({ repo, args, env }) {
  const [action] = args;
  if (action === 'init' && args.length === 1) return evidenceInit({ repo, env });
  if (action === 'preview') return evidencePreview({ repo, args: args.slice(1), env });
  throw new Error('usage: --evidence init | --evidence preview [--paths a.mjs,b.mjs]');
}

export async function main(argv) {
  const inspectModes = ['--preflight', '--prepare', '--requirements'];
  const atRoot = argv[0]?.startsWith('--');
  const repo = path.resolve(atRoot ? process.cwd() : (argv[0] ?? process.cwd()));
  const args = argv.slice(atRoot ? 0 : 1);
  let env = { ...process.env };
  delete env.OMP_REVIEW_KIT_RUNTIME_ROOT;
  // Resolve shared stores before the host switches to the repository root.
  for (const store of ['CONTEXT', 'OBJECTIONS', 'SESSIONS', 'RUNS', 'REPORTS', 'JOURNAL', 'EVIDENCE_CACHE', 'REUSE_CACHE']) {
    const key = `OMP_REVIEW_KIT_${store}_DIR`;
    if (env[key]) env[key] = path.resolve(env[key]);
  }
  let prepared;
  const previewCoverage = args[0] === '--preview-coverage' && args.length === 2 && args[1] === '--json';
  try {
    if (['--analytics', '--status', '--follow'].includes(args[0])) {
      if (args[0] === '--follow') {
        if (![2, 4].includes(args.length) || (args.length === 4 && args[2] !== '--timeout')) throw new Error('usage: --follow <runId> [--timeout <seconds>]');
      } else if (args.slice(1).some(arg => arg !== '--json')) throw new Error('usage: ' + args[0] + ' [--json]');
      const { main: runs } = await import('./review-runs.mjs');
      process.exitCode = await runs([...args, '--repo', repo], { env });
      return;
    }
    env = await pinGitInvocationPaths(repo, env);
    if (['--commit', '--resume', '--delivery-status'].includes(args[0]) || (args[0] === '--dispute' && args[1]?.startsWith('D-'))) {
      const { authorDelivery } = await import('../src/application/author-delivery.mjs');
      const startedAt = Date.now();
      const root = await resolveRepositoryRoot({ repo, env });
      const result = await authorDelivery({ repo: root, args, env, readiness, authorContextInput })
        .catch(error => ({ state: 'REFUSED', reason: error.message }));
      process.stdout.write(JSON.stringify(result) + '\n');
      process.exitCode = ['COMMITTED', 'RECEIVED'].includes(result.state) ? 0 : 1;
      await import('../src/infra/author-metrics.mjs').then(({ recordAuthorEvent }) =>
        recordAuthorEvent({ repo: root, env, args, result, startedAt })).catch(() => {});
      return;
    }
    if (args[0] === '--result' || args[0] === '--dispute') {
      const { claimSnapshot, loadResponse } = await import('../src/infra/review-session.mjs');
      const root = await resolveRepositoryRoot({ repo, env });
      if (args[0] === '--result' && args.length === 3 && args[2] === '--json') {
        process.stdout.write(JSON.stringify(await loadResponse({ repo: root, env, runId: args[1] })) + '\n');
        return;
      }
      if (args[0] !== '--dispute' || args.length !== 4 || args[3] !== '--json') throw new Error('usage: --result <runId> --json | --dispute <findingId> <file-or-> --json');
      const { submitObjection } = await import('../src/application/review-objections.mjs');
      const { runId, ...objection } = await authorContextInput(args[2]);
      const source = await loadResponse({ repo: root, env, runId });
      const scope = await captureStagedScope({ repo: root, env });
      const lease = await claimSnapshot({ scope, env, runId: 'dispute-' + runId });
      if (!lease.release) throw new Error(lease.action + ': inspect ' + lease.runId + ' before submitting a dispute');
      try {
        const receipt = await submitObjection({ scope, env, source, findingId: args[1], objection });
        process.stdout.write(JSON.stringify(receipt) + '\n');
      } finally { await lease.release(); }
      return;
    }
    if (args[0] === '--context') return await contextCommand({ repo, args: args.slice(1), env });
    if (args[0] === '--evidence') return await evidenceCommand({ repo, args: args.slice(1), env });
    if (inspectModes.includes(args[0])) return await preflightCommand({ repo, mode: args[0], args: args.slice(1), env });
    if (args.length !== 0 && !previewCoverage) throw new Error('usage: node run-review.mjs [repository] [--context command | --evidence init | --evidence preview [--paths a.mjs,b.mjs] | --preflight [--json] [--context <file-or->]]');
    const scope = await captureStagedScope({ repo, env });
    const changedPaths = [...scope.paths];
    const current = await requestCommitContext({ scope, env, inspectOnly: true });
    const { admission, budget, context, ok } = await readiness(scope, env, current);
    if (admission.reason) {
      if (admission.stagedRefused) evidenceStaged({ stagedPaths: admission.stagedPaths, changedPaths, launcher: launcherFor(scope.repo) });
      else evidenceRequired({ reason: admission.reason, changedPaths, launcher: launcherFor(scope.repo) });
    }
    if (budget.refused) {
      process.stderr.write('review: ' + (budget.error ?? ('diff too large (' + budget.paths + ' paths, ' + formatDiffSize(budget.bytes) + '; budget ' + budget.maxPaths + ' paths, ' + formatDiffSize(budget.maxBytes) + ')')) + '\n');
      for (const line of formatSplitSuggestion(budget.suggestion)) process.stderr.write('review: ' + line + '\n');
    }
    if (context.problems.length) throw new Error(context.problems.map(p => p.reason).join('; '));
    if (!admission.ok || budget.refused) { process.exitCode = 1; return; }
    prepared = ok ? current : await requestCommitContext({ scope, env });
    if (!ok && prepared.state !== 'required') throw new Error('Context changed during admission; inspect --preflight.');
    if (prepared.state === 'skipped') {
      process.stderr.write('review: SKIPPED (no staged changes)\n');
      return;
    }
    if (prepared.state === 'required') {
      const ancestor = await findAncestorContext({ repo: scope.repo, headOid: scope.headOid, env }).catch(() => null);
      contextRequired(prepared, ancestor);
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

if (isMainModule(import.meta.url)) {
  await main(process.argv.slice(2));
}
