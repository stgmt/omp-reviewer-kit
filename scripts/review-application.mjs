import { launchNative } from '../src/infra/native-process.mjs';
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coveragePlan } from '../src/domain/coverage-plan.mjs';
import { inspectInputManifests } from '../src/native/input-manifest.mjs';
import { MAX_COMMIT_CONTEXT_BYTES, commitContextTemplate, findAncestorContext, requestCommitContext, showCommitContexts, submitCommitContext, validateCommitContext } from '../src/application/commit-context.mjs';
import { loadStagedEvidence, previewBaseEvidence } from '../src/native/evidence/manifest.mjs';
import { assessUnit, formatDiffSize, formatSplitSuggestion, formatUnitSuggestion, readUnitBudget, suggestSplitByLoad } from '../src/domain/diff-budget.mjs';
import { evidenceAdmission, requirements, reviewBudget, POLICY_DIGEST } from '../src/domain/review-policy.mjs';
import { reviewProfileFor, riskLanesFor } from '../src/domain/file-class.mjs';
import { CommitSnapshot } from '../src/domain/commit-snapshot.mjs';
import { readKitVersion } from '../src/infra/kit-fingerprint.mjs';
import { captureStagedScope, readFrozenChange, stagedClasses } from '../src/native/snapshot.mjs';
import { loadResponse, previousResponse } from '../src/infra/review-session.mjs';
import { pinGitInvocationPaths, resolveRepositoryRoot, runStagedGit } from '../src/infra/git-index-identity.mjs';
import { sameRepository } from '../src/infra/repo-identity.mjs';
import { countAssertionLines } from '../src/domain/review-assertions.mjs';
import { isTestPath } from '../src/domain/suspicion-map.mjs';

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function contextSummary({ state, id, scope, reason, context, contextDigest }) {
  return { state, id, scope, reason, ...(context ? { context, contextDigest } : {}) };
}

function contextRequired({ id, reason, scope }, ancestor = null) {
  const launcher = launcherFor(scope.repo);
  process.stderr.write([
    `review: CONTEXT_REQUIRED ${id} (${reason}); review has not started`,
    'Collect only the task decisions you can source and the riskiest scenario in this change. Separate requirements and prohibitions; name their source. Say intent is unknown if the agreement is unavailable. Do not include transcripts, secrets, or claims of approval.',
    'JSON fields: delivery (complete|partial|unknown), intent, optional focus [{path,scenario}], optional unknowns [string].',
    'For sourced intent: {"status":"known","checks":[{"kind":"requirement","text":"…","source":"…"}]}. Use kind "prohibition" for must-not behavior.',
    'If intent is unavailable: {"delivery":"unknown","intent":{"status":"unknown","reason":"Explain what source was unavailable"}}. Unknown intent does not skip review.',
    ...(scope.mergeHead ? ['Pending merge: omit -m to keep the Git merge message.'] : []),
    `Next: ${launcher} commit --context <file-or->${scope.mergeHead ? '' : ' -m <message>'}`,
    ...(ancestor ? [
      `A context was already submitted for an ancestor commit (${String(ancestor.headOid ?? 'pre-first-commit').slice(0, 12)}); compare changed paths with prepare, check task intent and update this draft before explicit submission:`,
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
    'Evidence: base revision (HEAD) or, for internal-test/deployment-execution only, a valid staged manifest/records pair. The manifest needs schema "review-evidence@1", provider, records (a basename), sha256 (the SHA-256 of the records file bytes) and scope (glob patterns covering every changed path). External-provider observations must be in the base revision.',
    'Staged evidence is accepted only for internal-test and deployment-execution sections with matching sha256/scope; staged external-provider sections cannot supply observations. A staged owner waiver is never accepted.',
    'Owner alternative: an owner-approved waiver inside evidence/manifest.json: {"schema":"review-evidence@1","scope":["**"],"source":"owner-waived","waiver":{"owner":"…","reason":"…","scope":["**"],"expiry":"YYYY-MM-DD"}}.',
    'Bootstrap:',
    `  1. ${launcher} evidence init`,
    '  2. Fill evidence/records.md with measured observations using the canonical JSONL shape in README.md/skills/using-reviewer-kit; set provider, records, scope and the sha256 of the exact records bytes in evidence/manifest.json.',
    '  3. Stage internal-test or deployment-execution measurements with the tests. For external-provider observations, commit only the manifest and records into the base before the code change.',
    '  4. Resume the original delivery; an evidence-only commit does not deliver the code.',
    `Preview coverage, the records hash and the record sections without committing: ${launcher} evidence preview [--paths a.mjs,b.mjs]`,
    'Scope patterns: exact paths, `*` inside one path segment (e.g. dir/billing_*.go), a whole `**` segment, or `**` alone. Records sections carry stable ids (E-<slug>-<n>) and may declare `Behavior: internal-test|external-provider|deployment-execution`.',
    '',
  ].join('\n'));
}

function evidenceStaged({ stagedPaths, changedPaths, launcher }) {
  process.stderr.write([
    `review: EVIDENCE_STAGED (${stagedPaths.join(', ')}); review has not started`,
    'Staged evidence is accepted only for internal-test/deployment-execution sections with a valid staged manifest and matching records sha256/scope; external-provider evidence must be committed to the base revision. No model ran.',
    `Changed paths: ${changedPaths.join(', ')}`,
    'Do this instead, in order:',
    '  1. Run the tests or probe that measure the changed behaviour and add or replace the measured rows in the records file named in evidence/manifest.json. Internal-test/deployment rows may be staged with the change when the manifest sha256 and scope match; external-provider rows must be committed to base (no manifest yet? create the template with the bootstrap command below). Do not append a conflicting duplicate for an existing identity.',
    '  2. Set the manifest sha256 to the SHA-256 of the exact records bytes.',
    '  3. Stage local measurements with the tests. For external-provider measurements: Commit ONLY evidence/manifest.json and its records file as a separate base commit.',
    '  4. If external measurements are required, land them BEFORE the merge commit. Check the merge parents before resuming.',
    '  5. Resume the original code delivery separately.',
    `Bootstrap template (only when no manifest exists yet): ${launcher} evidence init`,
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
    writeFileSync(recordsPath, [
      '# Measured records',
      '',
      '## Measured rows',
      'Behavior: internal-test',
      '',
      '# Replace these comments with measured rows. One JSON object per line.',
      '# Top-level outcome is PASS or FAIL; asserted values belong under assertions (including ok/error/outcome).',
      '# Use value_type array with a JSON array for an array assertion; never replace an array with a scalar string.',
      '# Internal: {"scenario":"<scenario>","unit":"1","test_name":"<test name>","outcome":"PASS","assertions":{"<field>":<value>}}',
      '# Deployment: {"scenario":"<scenario>","unit":"<unit>","executed":true,"fake":"<fake>","effect":{"<field>":<value>}}',
      '# Provider: {"scenario":"<scenario>","provider":"<provider>","live":true,"http_status":200,"unit":"<unit>","<field>":<value>}',
      '# Replace or remove a stale row for the same scenario/unit/test_name; conflicting duplicates are lint errors.',
      '',
    ].join('\n'), 'utf8');
  }
  process.stdout.write(JSON.stringify({ state: 'EVIDENCE_TEMPLATE', manifest: 'evidence/manifest.json', records: 'evidence/records.md', next: 'Fill measured records, provider, scope and sha256. Stage internal-test or deployment-execution with tests; external-provider requires a base commit.' }) + '\n');
}

// One invocation object carries the CLI context through the handlers, so the tuple
// (repo, args, env) is assembled once instead of being rebuilt in every signature.
async function evidencePreview(input) {
  const { repo, args, env } = input;
  let paths = null;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--paths') {
      paths = (args[index + 1] ?? '').split(',').map(value => value.trim()).filter(Boolean);
      index += 1;
    } else if (args[index].startsWith('--paths=')) {
      paths = args[index].slice('--paths='.length).split(',').map(value => value.trim()).filter(Boolean);
    } else {
      throw new Error('usage: evidence preview [--paths a.mjs,b.mjs]');
    }
  }
  const changedPaths = paths ?? [...(await captureStagedScope({ repo, env })).paths];
  // Loaded on demand: the preview is an auxiliary command, and a launcher copied without it
  // (a partial runtime tree) must still start a review.
  const { formatEvidencePreview } = await import('./evidence-preview.mjs');
  const { lines, ok } = formatEvidencePreview({ repo, changedPaths, env });
  process.stdout.write(JSON.stringify({ ok, lines }) + '\n');
  process.exitCode = ok ? 0 : 1;
}

async function inspectChange(scope, env, checkedContext = null) {
  const { diff, paths } = await readFrozenChange(scope, env);
  const base = previewBaseEvidence({ repo: scope.repo, changedPaths: paths, headOid: scope.headOid, env });
  const staged = loadStagedEvidence({ repo: scope.repo, treeOid: scope.treeOid, changedPaths: paths, env });
  const admission = evidenceAdmission(paths, base, checkedContext?.evidence_ids, staged);
  const budget = reviewBudget(paths, diff.length, env);
  const entries = await stagedClasses(scope, env);
  const profile = reviewProfileFor(entries);
  return { base, staged, admission, budget, profile, entries, checklist: coveragePlan({ diff, entries, profile, diagnostics: true }) };
}

// Model-free inspection never submits context. Only prepare persists a request.
// A file is a draft. It cannot satisfy the author's gate until this exact digest is submitted.
export async function readiness(scope, env, current, contextFile) {
  let checked;
  try {
    if (contextFile) checked = validateCommitContext(await authorContextInput(contextFile));
    else if (current.state === 'ready') checked = validateCommitContext(current.context);
    if (checked?.context?.previous_run_id) {
      try { await previousResponse({ scope, env, context: checked.context }); }
      catch (error) { checked.problems.push({ field: 'previous_run_id', reason: error.message }); }
    }
  } catch (error) {
    checked = { problems: [{ field: '$', reason: error.message }] };
  }
  const inspection = await inspectChange(scope, env, checked?.context);
  const { admission, budget, staged } = inspection;
  const evidenceOnlyFailure = admission.evidenceOnly && staged?.status !== 'valid'
    ? { field: 'evidence', reason: staged?.reason ?? `staged evidence ${staged?.status ?? 'missing'}` }
    : null;
  const manifests = budget.refused ? null : await inspectInputManifests({ repo: scope.repo, env, treeOid: scope.treeOid, changedPaths: scope.paths });
  const problems = [...(checked?.problems ?? []), ...admission.problems,
    ...(manifests?.problems ?? []).map(reason => ({ field: 'inputs', reason }))];
  const context = { checked: !!checked, ok: checked ? !problems.length : null, problems };
  const contextSubmitted = current.state === 'ready' && checked?.contextDigest === current.contextDigest;
  const needsContext = !!scope.paths.length && (!context.ok || !contextSubmitted);
  const actions = [];
  if (admission.reason || evidenceOnlyFailure) actions.push('ADD_EVIDENCE');
  if (budget.refused) actions.push('SPLIT_CHANGE');
  if (manifests?.problems.length) actions.push('FIX_INPUT_MANIFEST');
  if (needsContext) actions.push('SUBMIT_CONTEXT');
  const valid = admission.ok && !evidenceOnlyFailure && !budget.refused && !problems.length;
  // The review unit is advisory here: it names the comfortable size and a split,
  // and never adds an action of its own.
  const unitConfig = readUnitBudget({ env });
  const sizes = await stagedPathSizes(scope, env);
  const assertionSites = await stagedAssertionSites(scope, env);
  let unit = assessUnit({ paths: scope.paths.length, bytes: budget.bytes ?? 0, assertions: assertionSites }, unitConfig);
  if (!unitConfig.ok) unit = { ...unit, invalid: unitConfig.error };
  if (unit.over) {
    unit = { ...unit, suggestion: suggestSplitByLoad(scope.paths, sizes, {
      maxPaths: unit.limits?.paths ?? null,
      maxBytes: unit.limits?.kilobytes ? unit.limits.kilobytes * 1_000 : null,
    }) };
  }
  return { ...inspection, manifests, context, contextSubmitted, actions, unit, valid, ok: valid && !needsContext, evidenceOnlyFailure };
}

// Per-path sizes of the staged tree, so a split can pack by bytes as well as by
// count before any snapshot is materialized. A tree that cannot be listed yields
// an empty map: the split then packs by count, never by an invented size.
async function stagedPathSizes(scope, env) {
  try {
    const listing = await runStagedGit(scope.repo, env, ['ls-tree', '-r', '-z', '-l', scope.treeOid]);
    const sizes = new Map();
    for (const row of listing.toString('utf8').split('\0')) {
      const tab = row.indexOf('\t');
      if (tab < 0) continue;
      const size = Number(row.slice(0, tab).split(/ +/u)[3]);
      if (Number.isFinite(size)) sizes.set(row.slice(tab + 1), size);
    }
    return sizes;
  } catch {
    return new Map();
  }
}

// Assertion call sites among the staged test files, read from the staged tree so
// prepare reports the same metric the review will. A file that cannot be read
// adds nothing; the metric is advisory and never blocks here.
async function stagedAssertionSites(scope, env) {
  let count = 0;
  for (const file of scope.paths.filter(candidate => isTestPath(candidate))) {
    try {
      const text = await runStagedGit(scope.repo, env, ['show', `${scope.treeOid}:${file}`]);
      count += countAssertionLines(text.toString('utf8'));
    } catch {
      // A deleted or unreadable test contributes no assertion site.
    }
  }
  return count;
}

// write-tree may refresh the cache-tree extension even with optional locks disabled.
// Only prepare needs durable tree objects (for the request and later ancestor comparisons).
async function preflightCommand(input, inspect = reportPreflight) {
  const { repo } = input;
  const env = { ...input.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
  const gitPath = async name => (await runStagedGit(repo, env,
    ['rev-parse', '--path-format=absolute', '--git-path', name])).toString().replace(/\r?\n$/, '');
  const dir = await mkdtemp(path.join(tmpdir(), 'review-inspect-'));
  try {
    const index = await gitPath('index');
    env.GIT_INDEX_FILE = path.join(dir, 'index');
    try { await copyFile(index, env.GIT_INDEX_FILE); }
    catch (error) { if (error.code !== 'ENOENT') throw error; } // Unborn, nothing staged yet.
    if (input.mode !== 'prepare') {
      const objects = await gitPath('objects');
      env.GIT_OBJECT_DIRECTORY = path.join(dir, 'objects');
      await mkdir(env.GIT_OBJECT_DIRECTORY);
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [JSON.stringify(objects), env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(path.delimiter);
    }
    return await inspect({ ...input, env });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function riskSummary(entries, checklist) {
  const paths = type => entries.filter(entry => entry.fileClass === type).map(entry => entry.path);
  const leads = kinds => [...new Set(checklist.checks.filter(row => kinds.includes(row.kind)).map(row => row.path))];
  const executable = paths('executable'), tests = paths('test');
  return { executable, tests, failure: leads(['error', 'boundary', 'default']), compatibility: leads(['format', 'key', 'binary', 'removal']),
    partial: checklist.partial, coverage: 'unproven',
    possibleGaps: executable.length && !tests.length ? ['No staged test changes; check existing coverage at the caller.'] : [] };
}

function inspectionState(scope, deliveries, ok) {
  if (!scope.paths.length) {
    if (scope.mergeHead) return 'NO_REVIEWABLE_CHANGES';
    return scope.treeOid === scope.baseTreeOid ? 'NO_STAGED_CHANGES' : 'EXEMPT_ONLY';
  }
  if (deliveries?.length) return deliveries.length === 1 ? 'OPEN_DELIVERY' : 'AMBIGUOUS_DELIVERY';
  return ok ? 'INPUTS_READY' : 'NOT_READY';
}

function localChecks(inspection, current, manifests) {
  const { context, contextSubmitted, admission, base, staged } = inspection;
  const status = {
    context: 'not-applicable', evidence: 'not-applicable', manifests: 'not-applicable',
    modelReview: 'not-checked', measuredObligations: 'not-checked',
  };
  if (context.checked) {
    status.context = context.problems.some(row => row.field !== 'inputs') ? 'failed' : contextSubmitted ? 'ok' : 'draft';
  } else if (current.state === 'required') status.context = current.reason;
  if (!admission.ok || (admission.evidenceOnly && staged?.status !== 'valid')) status.evidence = 'failed';
  else if (current.state !== 'skipped' && !admission.evidenceOnly) {
    if (admission.stagedPaths.length || base.status === 'valid') status.evidence = 'ok';
    else if (base.status === 'waived') status.evidence = 'waived';
  }
  if (manifests.problems.length) status.manifests = 'failed';
  else if (manifests.skipped) status.manifests = 'partial';
  else if (manifests.checked) status.manifests = 'ok';
  return status;
}

// Compare the complete trees (including modes and excluded paths), not a
// working-file override. Missing historical objects can never justify reuse.
async function explanationHint(options) {
  const { scope, env, staged, previous } = options;
  if (staged.status !== 'valid' || scope.mergeHead || (!previous && !scope.paths.every(file => file.startsWith('evidence/')))) return;
  if (previous && (previous.headOid !== scope.headOid || previous.mergeHead !== scope.mergeHead)) return;
  const from = previous ? previous.treeOid : scope.headOid;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(from) || from === scope.treeOid) return;
  const raw = await runStagedGit(scope.repo, env, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--ignore-submodules=none', from, scope.treeOid]);
  const changes = raw.toString('utf8').split('\0');
  const modified = /^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/u;
  if (changes.length !== 5 || !modified.test(changes[0]) || !modified.test(changes[2])) return;
  const files = [changes[1], changes[3]];
  if (!files.includes('evidence/manifest.json') || !files.includes(`evidence/${staged.manifest.records}`)) return;
  const { explanationOnly } = await import('../src/application/evidence-check.mjs');
  const before = loadStagedEvidence({ repo: scope.repo, env, treeOid: from, changedPaths: scope.paths });
  if (!explanationOnly(before, staged)) return;
  return { kind: 'EXPLANATION_ONLY', comparedTo: previous?.runId ?? 'HEAD', action: 'INSPECT_EVIDENCE_EXPLANATION', automatic: false,
    next: `Inspect git diff --cached ${from} -- evidence/. Measurements are unchanged. Check the original assertion and any open findings locally; do not restart review for wording alone. Required checks still apply.` };
}

async function reportPreflight(input) {
  const { repo, env, args } = input;
  const mode = input.mode;
  const contextFile = args[1];
  const scope = await captureStagedScope({ repo, env });
  const current = await requestCommitContext({ scope, env, inspectOnly: mode !== 'prepare' });
  const request = mode === 'prepare' ? current : null;
  const inspection = await readiness(scope, env, current, contextFile);
  const { context, actions, base, staged, admission, budget, unit, profile, checklist, entries } = inspection;
  const ref = (await runStagedGit(scope.repo, env, scope.headOid
    ? ['rev-parse', '--symbolic-full-name', 'HEAD'] : ['symbolic-ref', 'HEAD'])).toString().trimEnd();
  const changed = scope.paths.length > 0;
  const { compatibleDeliveries } = await import('../src/application/author-delivery.mjs');
  let deliveries = [], deliveryError, lanes = [], laneError;
  if (changed) {
    try { deliveries = await compatibleDeliveries(env, scope); }
    catch (error) { deliveries = null; deliveryError = error.message; actions.push('CHECK_DELIVERIES'); }
    try { lanes = riskLanesFor(profile, env); }
    catch (error) { lanes = null; laneError = error.message; actions.push('FIX_LANES'); }
  }
  // The host short-circuits at the hard budget. Still run this bounded local check
  // for the author so the next attempt need not discover a second independent error.
  const manifests = inspection.manifests ?? await inspectInputManifests({ repo: scope.repo, env, treeOid: scope.treeOid, changedPaths: scope.paths });
  if (!inspection.manifests && manifests.problems.length) actions.push('FIX_INPUT_MANIFEST');
  unit.enforced = !!unit.limits && /^(?:1|true|on)$/i.test(String(env.OMP_REVIEW_KIT_ENFORCE_UNIT ?? '').trim());
  unit.refused = unit.enforced && unit.over;
  if (budget.error) actions.splice(actions.indexOf('SPLIT_CHANGE'), 1, 'FIX_BUDGET');
  if (unit.refused && !actions.includes('SPLIT_CHANGE')) actions.push('SPLIT_CHANGE');
  const exceeded = [];
  if (budget.maxPaths !== null && budget.paths > budget.maxPaths) exceeded.push('paths');
  if (budget.maxBytes !== null && budget.bytes > budget.maxBytes) exceeded.push('bytes');
  const valid = inspection.valid && !unit.refused && lanes !== null && deliveries !== null;
  const ok = valid && inspection.ok;
  const change = await explanationHint({ scope, env, staged }).catch(() => undefined);
  if (change) actions.unshift(change.action);
  const output = {
    runtime: { node: process.version, kitVersion: await readKitVersion(kitRoot), nativeHost: 'not-checked', capabilities: {
      preflight: { paid: false, writesRequest: false }, prepare: { paid: false, writesRequest: true },
      close: { paid: false, approves: false }, cancel: { paid: false, requires: 'delivery and attempt', stopsProvider: false },
      dispute: { paid: false, receiptOnly: true }, continue: { paid: true, automatic: false },
      'evidence check': { paid: false, verdict: false, requires: 'delivery or run ID', records: 'working tree or explicit file, and admitted staged inputs' },
      'preview-coverage': { paid: true, optional: true, verdict: false, mayRun: ['Evidence', 'Scout'] },
    } },
    operation: scope.mergeHead ? 'merge' : scope.headOid ? 'commit' : 'initial',
    parents: new CommitSnapshot(scope).parents, branch: ref === 'HEAD' ? null : ref,
    paths: scope.paths, exclusions: scope.excludedPaths.map(path => ({ path, reason: 'canonical-vendored-file' })),
    compatibleDeliveries: deliveries, deliveryError, lanes, laneError,
    state: inspectionState(scope, deliveries, ok),
    risks: riskSummary(entries, checklist),
    checks: localChecks(inspection, current, manifests),
    ok, manifests, unit, unitSuggestion: unit?.over ? formatUnitSuggestion(unit, unit.suggestion) : [],
    profile, coveragePlan: checklist,
    actions,
    policyDigest: POLICY_DIGEST, headOid: scope.headOid, treeOid: scope.treeOid,
    requirements: requirements({ profile, evidenceOnly: admission.evidenceOnly }),
    evidence: { ...base, change, baseReason: base.reason, sections: base.sections.map(section => section.id),
      staged: { status: staged?.status ?? 'absent', reason: staged?.reason ?? null, sha256: staged?.sha256 ?? null,
        sections: Array.isArray(staged?.sections) ? staged.sections.map(section => section.id) : [] },
      stagedRefused: admission.stagedRefused, evidenceOnly: admission.evidenceOnly, reason: admission.reason },
    budget: { suggestion: null, ...budget, exceeded }, context,
    splitAdvice: unit.over || exceeded.length ? {
      required: unit.refused || exceeded.length > 0,
      guidance: 'Split by contract. Keep implementation, callers, all format readers, failure handling, tests and required migration together. Size chunks are estimates, not safe commit boundaries.',
      cost: 'An indivisible contract may require a larger review and more verification work. Hard limits still apply.',
    } : null,
    notChecked: [...(context.checked || !scope.paths.length ? [] : ['context']), 'model review'],
  };
  if (scope.mergeHead) output.mergeHead = scope.mergeHead;
  if (request) {
    output.request = contextSummary(request);
    if (request.state === 'required') {
      output.template = commitContextTemplate();
      output.ancestor = await findAncestorContext({ repo: scope.repo, headOid: scope.headOid, env }).catch(() => null);
      if (output.ancestor) {
        const [previous] = await showCommitContexts({ repo: scope.repo, id: output.ancestor.id, env });
        output.ancestor.suggestionOnly = true;
        output.ancestor.parents = new CommitSnapshot(previous.scope).parents;
        output.ancestor.addedPaths = scope.paths.filter(file => !previous.scope.paths.includes(file));
        output.ancestor.removedPaths = previous.scope.paths.filter(file => !scope.paths.includes(file));
        output.ancestor.treeChanged = previous.scope.treeOid !== scope.treeOid;
        const diff = await runStagedGit(scope.repo, env, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', previous.scope.treeOid, scope.treeOid]).catch(() => null);
        output.ancestor.modifiedPaths = diff ? diff.toString('utf8').split('\0').filter(file => scope.paths.includes(file) && previous.scope.paths.includes(file)) : null;
      }
    }
  }
  process.stdout.write(JSON.stringify(output) + '\n');
  process.exitCode = (mode === 'preflight' ? ok : valid) ? 0 : 1;
}

async function evidenceCommand(input) {
  const { repo, args, env } = input;
  const [action] = args;
  if (action === 'init' && args.length === 1) return evidenceInit({ repo, env });
  if (action === 'preview') return evidencePreview({ ...input, args: args.slice(1) });
  if (action === 'check') return evidenceCheckCommand({ ...input, args: args.slice(1) });
  throw new Error('usage: evidence init | evidence preview [--paths a.mjs,b.mjs] | evidence check --delivery <id>|--run <runId> [--records <path>]');
}

// Freeze the index in the same disposable object database as preflight. The
// working file override never reaches the host's tiered selection or matcher.
async function stagedMeasurements({ repo, env, blockers, late, working, response }) {
  const { loadBaseEvidence, composeTieredEvidence, sha256 } = await import('../src/native/evidence/manifest.mjs');
  const { checkAdmittedEvidence } = await import('../src/application/evidence-check.mjs');
  const scope = await captureStagedScope({ repo, env });
  const { treeOid, headOid, paths } = scope;
  const base = loadBaseEvidence({ repo, env, headOid, changedPaths: paths });
  const staged = loadStagedEvidence({ repo, env, treeOid, changedPaths: paths });
  const admission = evidenceAdmission(paths, base, [], staged);
  const evidence = composeTieredEvidence({ base, staged, headOid });
  const change = await explanationHint({ scope, env, staged, previous: response }).catch(() => undefined);
  const summary = { headOid, treeOid, change, provenance: evidence.provenance, admission: admission.ok,
    differsFromWorking: staged.status !== 'valid' || working.records?.sha256 !== staged.sha256
      || working.manifestDigest !== sha256(JSON.stringify(staged.manifest)) };
  if (!admission.ok || admission.evidenceOnly || !paths.length || evidence.status !== 'valid') {
    return { ...summary, ok: false, reason: admission.reason ?? (!paths.length ? 'no staged changes'
      : admission.evidenceOnly ? 'evidence-only change; code delivery not checked' : evidence.reason ?? evidence.status) };
  }
  const sources = new Map();
  for (const file of new Set([...blockers, ...late].map(item => item.paths?.[0]).filter(Boolean))) {
    try {
      const blob = await runStagedGit(repo, env, ['cat-file', 'blob', `${treeOid}:${file}`]);
      sources.set(file, new TextDecoder('utf-8', { fatal: true }).decode(blob));
    } catch { /* Missing or unreadable assertion sites remain uncheckable. */ }
  }
  const result = checkAdmittedEvidence({ evidence, blockers, sources });
  const advisory = late.length ? checkAdmittedEvidence({ evidence, blockers: late, sources }) : null;
  return { ...summary, ...result, ...(advisory ? { late: advisory.obligations, lateMissing: advisory.missing } : {}) };
}

// Keep the working-file exit code for existing callers. The staged answer uses
// the same questions, not a second list of requirements or a hook verdict.
async function evidenceCheckCommand(input) {
  const { repo, args, env } = input;
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!['--delivery', '--run', '--records'].includes(key) || options.has(key) || !args[i + 1]?.trim()) {
      throw new Error('usage: evidence check --delivery <id>|--run <runId> [--records <path>]');
    }
    options.set(key, args[i + 1]);
  }
  if (!options.has('--delivery') && !options.has('--run')) throw new Error('usage: evidence check --delivery <id>|--run <runId> [--records <path>]');
  const root = await resolveRepositoryRoot({ repo, env });
  let runId = options.get('--run');
  let deliveryId = options.get('--delivery');
  if (deliveryId) {
    const { deliveryStore } = await import('../src/infra/author-delivery-store.mjs');
    const record = await deliveryStore(root, env).read(deliveryId);
    if (!record.runId) throw new Error(`delivery ${deliveryId} has no review run to check against`);
    runId = record.runId;
  }
  const response = await loadResponse({ repo: root, env, runId });
  const all = [...response.blockers, ...(response.pendingRechecks ?? []), ...(response.late ?? [])];
  const blockers = all.filter(item => item?.rule === 'evidence' && item.late !== true);
  const { checkEvidence } = await import('../src/application/evidence-check.mjs');
  const recordsPath = options.get('--records') ?? null;
  const result = await checkEvidence({ repo: root, env, blockers, recordsPath });
  // A late obligation is advisory in the gate, so an unmeasured late row must not
  // turn the dry run red: it is reported beside the answer, never inside `ok`.
  const late = all.filter(item => item?.rule === 'evidence' && item.late === true);
  const lateCheck = late.length ? await checkEvidence({ repo: root, env, blockers: late, recordsPath }) : null;
  // An uncheckable set has two different causes and they must not share one
  // sentence: a stale records hash names its own hashes in `reason`, while an
  // answer written before the identity field has nothing to name.
  const identityMissing = result.uncheckable === blockers.length
    && (result.obligations ?? []).every(item => item.reason === 'obligation carries no measurement identity');
  const note = !blockers.length && !late.length
    ? `${all.length} blocker(s) in this answer are not evidence obligations; nothing to verify locally (see result ${runId})`
    : !blockers.length && late.length
      ? `${late.length} late obligation(s) are advisory; this dry run reports them but the gate does not block on them`
      : identityMissing
        ? 'this answer carries no measurement identity for its evidence obligations (it predates the identity field); continue the delivery to get a fresh answer that a local check can verify'
        : null;
  let staged;
  try {
    staged = await preflightCommand({ repo: root, env, blockers, late, working: result, response }, stagedMeasurements);
  } catch (error) {
    staged = { ok: false, reason: `staged inputs unavailable: ${error.message}` };
  }
  const { groups = [], ...snapshot } = staged;
  const payload = { deliveryId: deliveryId ?? null, runId, ...result, staged: snapshot,
    scope: 'ok and exit code describe working records only. Compare staged.ok before review; neither result is a hook verdict.',
    package: { groups, instructions: 'Each group lists questions that can share one local run. Measure other fields separately. Templates are hypothetical shapes, not observations. Investigate conflicts before replacing any row.',
      questions: blockers.map(({ id, paths, line, measurement, expected }, i) => ({ id, path: paths?.[0], line,
        measurement, expected, working: result.obligations?.[i]?.status ?? 'uncheckable',
        staged: staged.obligations?.[i]?.status ?? 'uncheckable' })) },
    ...(lateCheck ? { late: lateCheck.obligations, lateMissing: lateCheck.missing } : {}),
    ...(staged.change ? { note: staged.change.next } : note ? { note } : {}) };
  process.stdout.write(JSON.stringify(payload) + '\n');
  process.exitCode = result.ok ? 0 : 1;
}

// Translate a retired flag form into the one-line verb command that replaces it.
// The table only produces advice for the error message; nothing here runs.
function legacyCommand(args) {
  const [first, ...rest] = args;
  const value = (name) => {
    for (let index = 0; index < rest.length; index += 1) {
      const token = rest[index];
      if (token === name) return rest[index + 1];
      if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
    }
    return undefined;
  };
  const id = () => rest.find(token => /^D-[0-9a-f]{32}$/u.test(token));
  const tail = () => {
    const pieces = [];
    const file = value('--context');
    if (file) pieces.push(`--context ${file}`);
    const message = value('-m') ?? value('--message');
    if (message) pieces.push(`-m ${JSON.stringify(message)}`);
    return pieces.length ? ' ' + pieces.join(' ') : '';
  };
  if (first === '--commit') {
    if (rest.includes('--continue')) return `continue${id() ? ' ' + id() : ''}${tail()}`;
    const message = value('-m') ?? value('--message');
    return `commit --context ${value('--context') ?? '<file|->'} -m ${message ? JSON.stringify(message) : '<message>'}`;
  }
  if (first === '--context') {
    const sub = rest[0];
    if (sub === 'submit') return `commit --context ${rest[2] ?? '<file|->'} -m <message>`;
    if (sub === 'show' || sub === 'request' || sub === 'init') return 'prepare';
    if (sub === 'validate') return `preflight --context ${rest[1] ?? '<file|->'}`;
    return null;
  }
  if (first === '--resume') return `resume${id() ? ' ' + id() : ''}`;
  if (first === '--delivery-status') return `status${id() ? ' ' + id() : ''}`;
  if (first === '--result') return `result ${rest.find(token => !token.startsWith('-')) ?? '<runId>'}`;
  if (first === '--dispute') return `dispute ${id() ?? '<deliveryId>'} ${rest.find(token => /^F-[0-9a-f]{24}$/u.test(token)) ?? '<findingId>'} --evidence ${value('--evidence') ?? '<file|->'}`;
  if (first === '--prepare') return 'prepare';
  if (first === '--requirements') return 'requirements';
  if (first === '--preflight') return `preflight${value('--context') ? ` --context ${value('--context')}` : ''}`;
  if (first === '--evidence') return `evidence ${rest.filter(token => token !== '--json').join(' ')}`.trim();
  if (first === '--analytics') return 'analytics';
  if (first === '--follow') return `follow ${rest.find(token => !token.startsWith('-')) ?? '<runId>'}`;
  if (first === '--preview-coverage') return `preview-coverage${value('--context') ? ` --context ${value('--context')}` : ' --context <file|->'}`;
  return null;
}

// Only the embedding executor supplies owner. Never take the ledger path or
// permission from repository arguments, context, or an agent-controlled flag.
export async function main(argv, owner) {
  const inspectModes = ['preflight', 'prepare', 'requirements'];
  const explicitRoot = argv[0] === '--repo';
  const args = explicitRoot ? argv.slice(2) : argv;
  const [command] = args;
  const previewCoverage = command === 'preview-coverage';
  const author = ['commit', 'continue', 'resume', 'status', 'plan', 'close', 'dispute', 'cancel'].includes(command);
  // A session that started before the verb grammar keeps sending the old flags.
  // Refuse them exactly as before, but say which new command means the same
  // thing: a hint saves a guess, never executes the old form.
  const legacy = args[0] !== undefined && args[0].startsWith('-') ? legacyCommand(args) : null;
  const invalid = () => {
    process.stdout.write(JSON.stringify({ state: 'REFUSED', reason: 'INVALID_COMMAND',
      next: legacy
        ? `use: ${legacy}`
        : 'commit --context <file-or-> -m <message> | continue | plan | status | close <deliveryId> | prepare | preflight | requirements | evidence check | result <runId>',
      ...(legacy ? { migratedFrom: args.join(' ') } : {}) }) + '\n');
    process.exitCode = 1;
  };
  if (explicitRoot && (!argv[1]?.trim() || argv[1].startsWith('-') || !command)) return invalid();
  if (command !== undefined && !author && ![...inspectModes, 'analytics', 'follow', 'result', 'evidence', 'preview-coverage'].includes(command)) return invalid();
  if ((inspectModes.includes(command) || previewCoverage) && args.length !== 1 &&
      !(args.length === 3 && args[1] === '--context' && args[2] && !args[2].startsWith('--'))) return invalid();
  const repo = path.resolve(explicitRoot ? argv[1] : process.cwd());
  let env = { ...process.env };
  if (owner !== undefined) {
    if (!owner || !['commit', 'continue'].includes(command)) return invalid();
    env.OMP_REVIEW_KIT_PROTECTED = '1';
    // The vendored Git stub must dispatch to the very installation inspected
    // by this executor, even when the caller inherited an older plugin path.
    env.OMP_REVIEW_KIT_PLUGIN_DIR = kitRoot;
  }
  delete env.OMP_REVIEW_KIT_RUNTIME_ROOT;
  // Resolve shared stores before the host switches to the repository root.
  for (const store of ['CONTEXT', 'OBJECTIONS', 'SESSIONS', 'RUNS', 'REPORTS', 'JOURNAL', 'EVIDENCE_CACHE', 'REUSE_CACHE']) {
    const key = `OMP_REVIEW_KIT_${store}_DIR`;
    if (env[key]) env[key] = path.resolve(env[key]);
  }
  let prepared;
  try {
    if (command === 'analytics' || command === 'follow') {
      if (command === 'analytics' ? args.length !== 1 : ![2, 4].includes(args.length) || args[1]?.startsWith('-') || (args.length === 4 && (args[2] !== '--timeout' || !/^\d+$/.test(args[3])))) return invalid();
      const { main: runs } = await import('./review-runs.mjs');
      const options = command === 'analytics' ? ['--analytics', '--json'] : ['--follow', ...args.slice(1)];
      process.exitCode = await runs([...options, '--repo', repo], { env });
      return;
    }
    env = await pinGitInvocationPaths(repo, env);
    const invocation = { repo, env, args };
    if (author) {
      const { authorDelivery } = await import('../src/application/author-delivery.mjs');
      const startedAt = Date.now();
      const root = await resolveRepositoryRoot({ repo, env });
      let authorization;
      if (owner) {
        const { ownerBudget } = await import('../src/infra/owner-budget.mjs');
        const { directory, executor, generation, deliveryId, allowedMode, inspect, fingerprint } = owner;
        authorization = { executor, generation, deliveryId, allowedMode, inspect, fingerprint,
          consume: ownerBudget(directory).consume };
      }
      const result = await authorDelivery({ ...invocation, repo: root, kitRoot, readiness, authorContextInput, authorization })
        .catch(error => ({ state: 'REFUSED', reason: error.message, ...(error.next ? { next: error.next } : {}) }));
      process.stdout.write(JSON.stringify(result) + '\n');
      process.exitCode = ['COMMITTED', 'RECEIVED', 'NONE', 'CLOSED'].includes(result.state) ? 0 : 1;
      await import('../src/infra/author-metrics.mjs').then(({ recordAuthorEvent }) =>
        recordAuthorEvent({ ...invocation, repo: root, result, startedAt })).catch(() => {});
      return;
    }
    if (command === 'result') {
      if (args.length !== 2) return invalid();
      const root = await resolveRepositoryRoot({ repo, env });
      process.stdout.write(JSON.stringify(await loadResponse({ repo: root, env, runId: args[1] })) + '\n');
      return;
    }
    if (command === 'evidence') return await evidenceCommand({ ...invocation, args: args.slice(1) });
    if (inspectModes.includes(args[0])) return await preflightCommand({ ...invocation, mode: args[0], args: args.slice(1) });
    if (env.OMP_REVIEW_KIT_PROTECTED === '1' && (previewCoverage || !env.OMP_REVIEW_KIT_DELIVERY_ID || !env.OMP_REVIEW_KIT_OPERATION)) {
      process.stdout.write(JSON.stringify({ state: 'REFUSED', reason: 'AUTHORIZATION_REQUIRED' }) + '\n');
      process.exitCode = 1;
      return;
    }
    const scope = await captureStagedScope({ repo, env });
    const changedPaths = [...scope.paths];
    let current = await requestCommitContext({ scope, env, inspectOnly: true });
    if (previewCoverage && args[2]) {
      const request = await requestCommitContext({ scope, env });
      current = await submitCommitContext({ repo: scope.repo, env, id: request.id, context: await authorContextInput(args[2]) });
    }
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
    if (!ok && prepared.state !== 'required') throw new Error('Context changed during admission; inspect preflight.');
    if (prepared.state === 'skipped') {
      if (env.OMP_REVIEW_KIT_DELIVERY_ID) throw new Error('Delivery index changed: the prepared change is no longer staged');
      process.stderr.write('review: SKIPPED (no staged changes)\n');
      return;
    }
    if (!previewCoverage && !env.OMP_REVIEW_KIT_DELIVERY_ID && scope.paths.length) {
      const { compatibleDeliveries } = await import('../src/application/author-delivery.mjs');
      const ids = await compatibleDeliveries(env, scope);
      if (ids.length) {
        process.stderr.write(ids.length === 1
          ? `review: OPEN_DELIVERY. Next: ${launcherFor(scope.repo)} continue\n`
          : `review: AMBIGUOUS_DELIVERY ${ids.join(', ')}. Next: ${launcherFor(scope.repo)} continue <deliveryId>\n`);
        process.exitCode = 1;
        return;
      }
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
  return launchNative({ prepared, env, previewCoverage });
}
