import { launchNative } from '../src/infra/native-process.mjs';
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coveragePlan } from '../src/domain/coverage-plan.mjs';
import { inspectInputManifests } from '../src/native/input-manifest.mjs';
import { MAX_COMMIT_CONTEXT_BYTES, commitContextTemplate, findAncestorContext, requestCommitContext, showCommitContexts, submitCommitContext, validateCommitContext } from '../src/application/commit-context.mjs';
import { loadStagedEvidence, previewBaseEvidence } from '../src/native/evidence/manifest.mjs';
import { assessUnit, formatDiffSize, formatSplitSuggestion, formatUnitSuggestion, readUnitBudget, suggestSplitByLoad } from '../src/domain/diff-budget.mjs';
import { evidenceAdmission, requirements, reviewBudget, POLICY_DIGEST } from '../src/domain/review-policy.mjs';
import { reviewProfileFor } from '../src/domain/file-class.mjs';
import { captureStagedScope, readFrozenChange, stagedClasses } from '../src/native/snapshot.mjs';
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
    `Next: ${launcher} commit --context <file-or-> -m <message>`,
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
    'Staged evidence is accepted only for internal-test and deployment-execution sections with matching sha256/scope; staged external-provider sections are refused. A staged owner waiver is never accepted.',
    'Owner alternative: an owner-approved waiver inside evidence/manifest.json: {"schema":"review-evidence@1","scope":["**"],"source":"owner-waived","waiver":{"owner":"…","reason":"…","scope":["**"],"expiry":"YYYY-MM-DD"}}.',
    'Bootstrap:',
    `  1. ${launcher} evidence init`,
    '  2. Fill evidence/records.md with measured observations using the canonical JSONL shape in README.md/skills/using-reviewer-kit; set provider, records, scope and the sha256 of the exact records bytes in evidence/manifest.json.',
    '  3. Commit only evidence/manifest.json and its records file into a base commit.',
    '  4. Repeat the original commit.',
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
    '  3. Commit ONLY evidence/manifest.json and its records file, as a separate base commit.',
    '  4. For a merge commit: land that evidence commit on the current branch BEFORE the merge commit, then redo the merge/commit.',
    '  5. Repeat the original commit.',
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
  process.stdout.write(JSON.stringify({ state: 'EVIDENCE_TEMPLATE', manifest: 'evidence/manifest.json', records: 'evidence/records.md', next: 'Fill measured records, provider, scope and sha256; commit evidence separately.' }) + '\n');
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

async function inspectChange(scope, env, context = null) {
  const { diff, paths } = await readFrozenChange(scope, env);
  const base = previewBaseEvidence({ repo: scope.repo, changedPaths: paths, headOid: scope.headOid, env });
  const staged = loadStagedEvidence({ repo: scope.repo, treeOid: scope.treeOid, changedPaths: paths, env });
  const admission = evidenceAdmission(paths, base, context?.evidence_ids, staged);
  const budget = reviewBudget(paths, diff.length, env);
  const entries = await stagedClasses(scope, env);
  const profile = reviewProfileFor(entries);
  return { base, staged, admission, budget, profile, checklist: coveragePlan({ diff, entries, profile }) };
}

// Model-free inspection never submits context. Only prepare persists a request.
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
  const manifests = budget.refused ? null : await inspectInputManifests({ repo: scope.repo, env, treeOid: scope.treeOid, changedPaths: scope.paths });
  const problems = [...(checked?.problems ?? []), ...admission.problems,
    ...(manifests?.problems ?? []).map(reason => ({ field: 'inputs', reason }))];
  const context = { checked: !!checked, ok: checked ? !problems.length : null, problems };
  const needsContext = !!scope.paths.length && (!context.ok || current.state !== 'ready' || checked?.contextDigest !== current.contextDigest);
  const actions = [];
  if (admission.reason) actions.push('ADD_EVIDENCE');
  if (budget.refused) actions.push('SPLIT_CHANGE');
  if (manifests?.problems.length) actions.push('FIX_INPUT_MANIFEST');
  if (needsContext) actions.push('SUBMIT_CONTEXT');
  const valid = admission.ok && !budget.refused && !problems.length;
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
  return { ...inspection, manifests, context, actions, unit, valid, ok: valid && !needsContext };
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

async function preflightCommand(input) {
  const { repo, env, args } = input;
  const mode = input.mode;
  const contextFile = args[1];
  const scope = await captureStagedScope({ repo, env });
  const current = await requestCommitContext({ scope, env, inspectOnly: mode !== 'prepare' });
  const request = mode === 'prepare' ? current : null;
  const { ok, valid, context, actions, manifests, base, staged, admission, budget, unit, profile, checklist } = await readiness(scope, env, current, contextFile);
  const output = {
    ok, manifests, unit, unitSuggestion: unit?.over ? formatUnitSuggestion(unit, unit.suggestion) : [],
    profile, coveragePlan: checklist,
    actions,
    policyDigest: POLICY_DIGEST, headOid: scope.headOid, treeOid: scope.treeOid,
    requirements: requirements({ profile, evidenceOnly: admission.evidenceOnly }),
    evidence: { ...base, sections: base.sections.map(section => section.id),
      staged: { status: staged?.status ?? 'absent', sha256: staged?.sha256 ?? null,
        sections: Array.isArray(staged?.sections) ? staged.sections.map(section => section.id) : [] },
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

// The model-free dry run of the evidence gate: the obligations come from the last
// review answer, the records from the working tree the author is about to commit.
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
  const { loadResponse } = await import('../src/infra/review-session.mjs');
  let runId = options.get('--run');
  let deliveryId = options.get('--delivery');
  if (deliveryId) {
    const { deliveryStore } = await import('../src/infra/author-delivery-store.mjs');
    const record = await deliveryStore(root, env).read(deliveryId);
    if (!record.runId) throw new Error(`delivery ${deliveryId} has no review run to check against`);
    runId = record.runId;
  }
  const response = await loadResponse({ repo: root, env, runId });
  const all = [...(response.blockers ?? []), ...(response.late ?? [])];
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
  const payload = { deliveryId: deliveryId ?? null, runId, ...result,
    ...(lateCheck ? { late: lateCheck.obligations, lateMissing: lateCheck.missing } : {}),
    ...(note ? { note } : {}) };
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

export async function main(argv) {
  const inspectModes = ['preflight', 'prepare', 'requirements'];
  const explicitRoot = argv[0] === '--repo';
  const args = explicitRoot ? argv.slice(2) : argv;
  const [command] = args;
  const previewCoverage = command === 'preview-coverage';
  const author = ['commit', 'continue', 'resume', 'status', 'plan', 'close', 'dispute'].includes(command);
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
      const result = await authorDelivery({ ...invocation, repo: root, readiness, authorContextInput })
        .catch(error => ({ state: 'REFUSED', reason: error.message, ...(error.next ? { next: error.next } : {}) }));
      process.stdout.write(JSON.stringify(result) + '\n');
      process.exitCode = ['COMMITTED', 'RECEIVED', 'NONE', 'CLOSED'].includes(result.state) ? 0 : 1;
      await import('../src/infra/author-metrics.mjs').then(({ recordAuthorEvent }) =>
        recordAuthorEvent({ ...invocation, repo: root, result, startedAt })).catch(() => {});
      return;
    }
    if (command === 'result') {
      if (args.length !== 2) return invalid();
      const { loadResponse } = await import('../src/infra/review-session.mjs');
      const root = await resolveRepositoryRoot({ repo, env });
      process.stdout.write(JSON.stringify(await loadResponse({ repo: root, env, runId: args[1] })) + '\n');
      return;
    }
    if (command === 'evidence') return await evidenceCommand({ ...invocation, args: args.slice(1) });
    if (inspectModes.includes(args[0])) return await preflightCommand({ ...invocation, mode: args[0], args: args.slice(1) });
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
