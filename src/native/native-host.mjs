#!/usr/bin/env bun
// Entry point of the native review. Run by the Node launcher (`scripts/run-review.mjs`) under Bun,
// because OMP's library runs on Bun. The launcher passes the staged-context identifiers.
// Exit 0 only when the reviewer's single verdict marker is PASS; any other outcome exits 1.
// The run record and the live stage lines are observations: neither can change that exit code.

import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readObjections } from '../application/review-objections.mjs';
import { reviewChecklist, reviewResponse } from '../domain/review-response.mjs';
import { claimSnapshot, prepareResponse, previousResponse } from '../infra/review-session.mjs';
import { isMainModule } from '../infra/main-module.mjs';
import { repoReportsDir } from '../infra/filesystem-report-store-adapter.mjs';
import { prepareAtomicFile } from '../infra/atomic-json-file.mjs';
import { formatDuration } from '../domain/review-run-summary.mjs';
import { createRunRecorder, formatStageEvent } from './review-telemetry.mjs';
import { formatDiffSize, formatSplitSuggestion, formatUnitSuggestion } from '../domain/diff-budget.mjs';
import { runNativeReview } from './native-review.mjs';
import { readPreparedCommitContext, sameCommitContextScope } from '../application/commit-context.mjs';
import { captureMergeIdentity } from './snapshot.mjs';
import { readEnvironmentClaims } from '../domain/claim-ledger.mjs';

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// JSON escapes keep terminal controls and embedded protocol tokens inert while
// allowing checklist readers to recover the exact paths and criteria.
function displayLine(value) {
  return String(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
    .replaceAll('REVIEW_RESULT=', 'REVIEW_RESULT\\u003d')
    .replace(/review:/gu, (token, offset) => offset === 0 ? token : 'review\\u003a');
}

function printReport(text, verdict) {
  if (!text) return '';
  const lines = text.trimEnd().split(/\r?\n/u);
  return lines.map((line, i) => {
    if (i === lines.length - 1 && verdict.markerVerdict && line.trim() === `REVIEW_RESULT=${verdict.markerVerdict}`) {
      return verdict.markerVerdict === verdict.verdict ? line.trim() : `> ${line.trim()}`;
    }
    return displayLine(`> ${line}`);
  }).join('\n') + '\n';
}

function logChecklist(log, response) {
  for (const { rule, action, items, advisory = false } of reviewChecklist(response)) {
    for (const item of items) log('review: checklist ' + JSON.stringify({ rule, action, advisory, item }));
  }
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} exit code
 */
export async function main(argv, { env = process.env, stderr = process.stderr, stdout = process.stdout, runReview = runNativeReview, recorder = null, interrupts = false, requirePreparedContext = false } = {}) {
  const repo = path.resolve(argv[0] ?? process.cwd());
  let lastProgress = '';
  const log = line => {
    if (line === lastProgress) return;
    lastProgress = line;
    stderr.write(`${displayLine(line)}\n`);
  };
  // Live stage lines are on by default — the point of them is to see the review working — and
  // `OMP_REVIEW_KIT_PROGRESS=0` silences them for CI. The final summary line stays either way.
  const live = env.OMP_REVIEW_KIT_PROGRESS !== '0';
  const run = recorder ?? createRunRecorder({ repo, env, kitVersion: await kitVersion() });
  const observe = async work => {
    try {
      return await work();
    } catch {
      // Observation is fail-open by construction: a record that cannot be written, or a recorder
      // that throws, must never reach the verdict or the exit code.
    }
  };
  const seenStages = new Map();
  const observeEvent = event => {
    try {
      const pending = run.event?.(event);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      // A broken recorder never reaches the review.
    }
  };
  let releaseSignals;
  const contextChanged = async error => {
    await observe(() => run.fail(error));
    log(`review: CONTEXT_CHANGED (${error instanceof Error ? error.message : String(error)}); inspect the delivery and current context before any new attempt`);
    logRunRecord(log, run);
    return 1;
  };
  let preparedContext = null;
  let lease;
  let responseDraft;
  let assertDeliveryBranch;
  const previewCoverage = argv[4] === '--preview-coverage';
  let reportDraft;
  let recordDraft;
  try {
    const binding = { repo, id: argv[1], requestDigest: argv[2], contextDigest: argv[3], env };
    if (requirePreparedContext || argv.length > 1) {
      try {
        preparedContext = readPreparedCommitContext(binding);
      } catch (error) {
        return await contextChanged(error);
      }
    }
    if (preparedContext) {
      lease = await claimSnapshot({ scope: preparedContext.scope, env, runId: run.runId });
      if (!lease.release) {
        log(lease.action === 'WAIT' ? 'review: WAIT - review already running; follow ' + lease.runId
          : 'review: ESCALATE - stale ownership, PID may have been reused; inspect --status for ' + lease.runId);
        return 1;
      }
    }
    if (env.OMP_REVIEW_KIT_PROTECTED === '1' && !env.OMP_REVIEW_KIT_DELIVERY_ID) throw new Error('STALE_OPERATION');
    if (env.OMP_REVIEW_KIT_DELIVERY_ID) {
      const { bindDeliveryRun } = await import('../infra/author-delivery-store.mjs');
      assertDeliveryBranch = await bindDeliveryRun({ delivery: { repo, env, runId: run.runId, kitRoot: KIT_ROOT }, preparedContext });
    }
    // A waiter owns no run: a newer failed record would hide the executor's actual verdict.
    releaseSignals = interrupts ? interruptOnSignals(run) : null;
    await observe(() => run.start());
    log(`review: run ${run.runId} started`);
    const result = await runReview({
      previewCoverage,
      beforeStage: assertDeliveryBranch?.beforeStage,
      authorizedKit: assertDeliveryBranch?.authorizedKit,
      allowedMode: assertDeliveryBranch?.allowedMode,
      repo,
      kitRoot: KIT_ROOT,
      parentDir: tmpdir(),
      env,
      ...(preparedContext ? { preparedContext } : {}),
      onProgress: log,
      onEvent: event => {
        if (!event || !event.agent) return;
        observeEvent(event);
        if (!live) return;
        const key = `${event.agent}|${event.lane ?? ''}`;
        const status = event.status ?? 'running';
        if (seenStages.get(key) === status) return;
        seenStages.set(key, status);
        log(formatStageEvent(status === 'running' ? { agent: event.agent, lane: event.lane, status } : event));
      },
    });
    if (previewCoverage && result.preview) {
      stdout.write(JSON.stringify(result) + '\n');
      await observe(() => run.complete({ result }));
      return result.ok ? 0 : 1;
    }
    if (!result.staged) {
      if (preparedContext) return await contextChanged(new Error('the prepared staged diff is no longer available'));
      log('review: SKIPPED (no staged changes)');
      await observe(() => run.complete({ result }));
      logRunRecord(log, run);
      return 0;
    }

    if (result.refused) {
      const refused = result.refused;
      log(refused.reason === 'invalid-budget'
        ? `review: ${refused.error ?? 'diff budget invalid'}; the diff was not reviewed`
        : refused.reason === 'review-unit-too-large'
          ? `review: review unit too large (${refused.paths} paths, ${formatDiffSize(refused.bytes)}; unit ${refused.maxPaths} paths, ${formatDiffSize(refused.maxBytes)}) — this owner enforces the unit; the diff was not reviewed`
          : `review: diff too large (${refused.paths} paths, ${formatDiffSize(refused.bytes)}; budget ${refused.maxPaths} paths, ${formatDiffSize(refused.maxBytes)})`);
      if (refused.unit) for (const line of formatUnitSuggestion(refused.unit, refused.unit.suggestion)) log(`review: ${line}`);
      for (const line of formatSplitSuggestion(refused.suggestion)) log(`review: ${line}`);
      await observe(() => run.complete({ result }));
      logRunRecord(log, run);
      return 1;
    }
    const { verdict, provenance, stages, fallback, budget, unit } = result;
    log(budget && budget.maxPaths !== null
      ? `review: diff ${budget.paths} paths, ${formatDiffSize(budget.bytes)} (budget ${budget.maxPaths} paths, ${formatDiffSize(budget.maxBytes)})`
      : `review: diff ${budget?.paths ?? 'unknown'} paths, ${formatDiffSize(budget?.bytes)} (budget off)`);
    // A review unit is a recommendation: it never refuses a commit by itself,
    // and its suggested split is printed so the next change starts smaller.
    if (unit?.invalid) log(`review: ${unit.invalid}; the review unit is disabled for this run`);
    if (unit?.over) for (const line of formatUnitSuggestion(unit, unit.suggestion)) log(`review: ${line}`);
    log(`review: reviewer role=${provenance.role ?? 'none'} model=${provenance.model ?? 'none'}`);
    log(`review: reviewer fallback=${fallback?.applied ? 'applied' : 'not-applied'} candidates=${fallback?.chainLength ?? 'unknown'}`);
    for (const stage of stages) {
      log(`review: stage ${stage.agent} role=${stage.role ?? 'none'} model=${stage.model ?? 'none'} exit=${stage.exitCode} structured=${stage.structuredStatus ?? 'none'}`);
    }
    const reportStarted = Date.now();
    reportDraft = await prepareReport(repo, result, env);
    const reportPath = reportDraft.file;
    if (result.response) responseDraft = await prepareResponse({ repo, env, runId: run.runId, response: result.response, reportPath });
    const reportMs = Date.now() - reportStarted;
    if (verdict.pass && preparedContext) {
      recordDraft = await observe(() => run.prepareCompletion({ result, reportPath, reportMs }));
      // The final context read is the admission point. Slow report and record writes happen
      // before it; publish the prepared artifacts and emit the decision without yielding.
      try {
        if (result.receipts) {
          const hashes = (await readObjections({ scope: preparedContext.scope, env })).map(row => row.hash);
          if (JSON.stringify(hashes) !== JSON.stringify(result.receipts)) throw new Error('objections changed during review');
        }
        const identity = await captureMergeIdentity({ repo, env });
        if (!sameCommitContextScope(preparedContext.scope, identity)) throw new Error('the staged tree or HEAD changed during review (including merge parents)');
        if (assertDeliveryBranch) {
          // Both a fresh PASS and a journal PASS race cancellation at this write.
          // Do not admit a snapshot that changed while waiting for the writer.
          await assertDeliveryBranch.authorize();
          if (result.receipts) {
            const hashes = (await readObjections({ scope: preparedContext.scope, env })).map(row => row.hash);
            if (JSON.stringify(hashes) !== JSON.stringify(result.receipts)) throw new Error('objections changed during authorization');
          }
          if (!sameCommitContextScope(preparedContext.scope, await captureMergeIdentity({ repo, env }))) {
            throw new Error('the staged tree or HEAD changed during authorization (including merge parents)');
          }
        }
        assertDeliveryBranch?.();
        readPreparedCommitContext(binding);
      } catch (error) {
        return await contextChanged(error);
      }
      responseDraft?.publish();
      responseDraft = null;
      reportDraft.publish();
      reportDraft = null;
      recordDraft?.publish();
      recordDraft = null;
    } else {
      await reportDraft.publishWithRetry();
      await responseDraft?.publishWithRetry();
      responseDraft = null;
      reportDraft = null;
      await observe(() => run.complete({ result, reportPath, reportMs }));
    }
    stdout.write(printReport(result.text, verdict));
    // The PASS line stays byte-identical for every consumer that parses it (`^review: PASS$`), and
    // a BLOCK line still starts `^review: BLOCK`; between them sits the verdict class —
    // FINDINGS, EVIDENCE_GAP or PROCEDURAL — so a host failure (429, no marker, a stall) never
    // has to be told apart from a defect by reading the whole report.
    log(verdict.pass ? 'review: PASS' : `review: BLOCK [${verdict.verdictClass ?? 'BLOCK'}] (${verdict.reasons.join('; ')})`);
    // An evidence block names its checks by opaque id (E1, E2, …) in the verdict line; the caller
    // cannot act on an id, so each unproven or contradicted check is spelled out on its own line
    // next to the verdict instead of only at the end of the report.
    const evidenceBlock = !verdict.pass && (verdict.blockKind === 'evidence' || result.response?.actions.includes('ADD_EVIDENCE'));
    if (result.response) {
      log('review: result ' + run.runId);
      logChecklist(log, result.response);
      if (!verdict.pass) log('review: actions ' + result.response.actions.join(', '));
      if (result.response.actions.includes('ESCALATE')) log('review: STOP - two substantive rounds without progress. Escalate with evidence; do not loop.');
    }
    if (evidenceBlock) for (const line of evidenceCheckLines(result.evidenceReconciliation)) log(line);
    // A failed stage names its provider error and its actually-attempted models here, next to the
    // verdict: the caller must not have to open session transcripts to learn whether fallback ran.
    if (!verdict.pass) for (const line of stageFailureLines(result)) log(line);
    if (result.journal?.hit) log(`review: journal replay (verdict stored ${result.journal.finishedAt ?? 'unknown'}; unchanged inputs reuse the decision)`);
    if (result.evidenceCache?.key) log(`review: evidence cache ${result.evidenceCache.hit ? 'hit' : 'miss'} ${String(result.evidenceCache.key).slice(0, 12)}`);
    for (const note of Array.isArray(verdict.notes) ? verdict.notes : []) log(`review: note ${note}`);
    log(`review: report ${reportPath}`);
    log(verdict.pass
      ? 'review: next - this commit continues; no action needed'
      : result.response
        ? 'review: next - inspect the complete checklist and resolve or dispute all blockers together; address procedural failures too. Advisory items do not block. Stop before any unplanned retry.'
      : evidenceBlock
        ? 'review: next - evidence first: run the named test(s), append the measured rows to the records file named in evidence/manifest.json, update the manifest sha256 of the exact records bytes, and commit ONLY evidence/manifest.json and the records file first; address all other blockers before a planned review'
        : verdict.verdictClass === 'PROCEDURAL'
          ? 'review: next - resume unfinished checks after correcting the procedural failure; other blockers still apply'
          : verdict.blockKind === 'infrastructure'
            ? 'review: next - inspect the infrastructure failure and all other blockers before any planned retry; only matching valid stages may be reused'
            : 'review: next - fix and test the confirmed findings, or dispute by id with evidence; do not retry an unchanged BLOCK');
    if (evidenceBlock && !result.response) log('review: next - for a merge commit, check the evidence policy BEFORE the merge commit; do not retry an unchanged BLOCK');
    log('review: next - never bypass the gate with --no-verify to get past a finding; a stage stopped at its deadline is a stall of the review, not a finding about the change');
    // In context on purpose: the tempting mistake after a BLOCK is to recalibrate an expensive
    // mutation gate for a diff that is about to change again. The gate belongs after the PASS.
    log('review: mutation gate - not part of this hook; run it once after PASS on the frozen diff, never per review round');
    logRunRecord(log, run);
    return verdict.pass ? 0 : 1;
  } catch (error) {
    const response = preparedContext && !previewCoverage && await observe(async () => {
      const reason = 'host error: ' + (error instanceof Error ? error.message : String(error));
      const verdict = { pass: false, verdict: 'BLOCK', verdictClass: 'PROCEDURAL', causes: [{ kind: 'infrastructure', reason }] };
      const { scope, context } = preparedContext;
      const previous = await previousResponse({ scope, env, context });
      return reviewResponse({ ...scope, verdict, taskId: context?.task_id, previous });
    });
    await observe(() => run.fail(error, response));
    logRunRecord(log, run);
    if (response) {
      await observe(async () => {
        const draft = await prepareResponse({ repo, env, runId: run.runId, response, reportPath: null });
        await draft.publishWithRetry();
        log('review: result ' + run.runId);
        logChecklist(log, response);
      });
    }
    log('review: next - the review did not finish; inspect the run before any planned retry; never guess a verdict');
    log(`review: BLOCK [PROCEDURAL] (host error: ${error instanceof Error ? error.message : String(error)})`);
    return 1;
  } finally {
    releaseSignals?.();
    await lease?.release?.();
    if (responseDraft) await responseDraft.discard();
    if (reportDraft) await reportDraft.discard();
    if (recordDraft) await recordDraft.discard();
  }
}

/**
 * One line naming the record and the wall-clock duration of the whole review. Printed after the
 * verdict so the existing `review: PASS` / `review: report` lines stay exactly as they were.
 *
 * @param {(line: string) => void} log
 * @param {object} run
 */
function logRunRecord(log, run) {
  try {
    const record = run.record;
    const duration = formatDuration(record?.durationMs);
    log(`review: run ${run.runId} ${record?.state ?? 'running'} ${duration}`);
    const failure = run.writeFailure;
    if (failure) log(`review: run record not written (${failure})`);
  } catch {
    log('review: run record unavailable');
  }
}

/** Collapse a diagnostic value to one bounded stderr line: model output is never trusted multiline. */
function singleLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * One stderr line per stage that did not complete, from its own transcript diagnostics: the
 * provider error that ended it, the models actually attempted, and the fallback chain OMP had
 * installed for it. A caller must never have to guess whether fallback was walked, or invent a
 * wait time the transcript does not contain. On a journal replay the same lines are rebuilt
 * from the stored stage summaries, which carry the same fields.
 *
 * @param {object} result
 * @returns {string[]}
 */
function stageFailureLines(result) {
  const lines = [];
  const failures = Array.isArray(result?.stageFailures) && result.stageFailures.length > 0
    ? result.stageFailures
    : (Array.isArray(result?.stages)
      ? result.stages.filter(stage => stage?.providerError)
        .map(stage => ({ agent: stage.agent, providerError: stage.providerError, attemptedModels: stage.attemptedModels, fallbackChainLength: stage.fallbackChainLength }))
      : []);
  for (const failure of failures) {
    const attempted = Array.isArray(failure?.attemptedModels) ? failure.attemptedModels : [];
    const parts = [`review: stage ${singleLine(failure?.agent ?? 'unknown')} failed: ${singleLine(failure?.providerError ?? 'no provider error recorded')}`];
    if (attempted.length > 0) parts.push(`attempted ${attempted.map(singleLine).join(', ')}`);
    if (typeof failure?.fallbackChainLength === 'number') parts.push(`fallback chain ${failure.fallbackChainLength}, attempted ${attempted.length} model(s)`);
    lines.push(parts.join('; '));
  }
  const fallback = result?.fallback;
  if (fallback?.error) {
    const label = fallback.applied && result.verdict?.markerVerdict ? 'requested model error (recovered)' : 'reviewer failed';
    const parts = [`review: ${label}: ${singleLine(fallback.error)}`];
    if (fallback.requested) parts.push(`requested ${singleLine(fallback.requested)}`);
    if (typeof fallback.chainLength === 'number') parts.push(`fallback chain ${fallback.chainLength}, applied=${fallback.applied === true}`);
    lines.push(parts.join('; '));
  }
  return lines;
}

function evidenceCheckLines(evidence) {
  if (!evidence || typeof evidence !== 'object') return [];
  const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const alarming = (Array.isArray(evidence.checks) ? evidence.checks : [])
    .filter(check => check?.verdict === 'conflict' || check?.verdict === 'not_proven');
  const lines = [];
  if (alarming.length === 0 && evidence.reason && evidence.status !== 'ok') {
    lines.push(`review: evidence ${oneLine(evidence.status ?? 'unknown')}: ${oneLine(evidence.reason)}`);
  }
  // One cause often explains many checks. A shared reason becomes one line with
  // its ids and tests; a lone check keeps the exact single-check wording, which
  // is the line an author quotes when asking for help.
  const groups = new Map();
  const missingOf = check => (Array.isArray(check.missing_fields) ? check.missing_fields : []).map(oneLine).join(',');
  for (const check of alarming) {
    const key = [check.verdict, oneLine(check.reason), missingOf(check)].join('\u0000');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(check);
  }
  for (const members of groups.values()) {
    if (members.length === 1) {
      const [check] = members;
      const test = check.test_path
        ? `; test ${oneLine(check.test_path)}${Number.isSafeInteger(check.test_line) ? `:${check.test_line}` : ''}`
        : '';
      const reason = check.reason ? ` - ${oneLine(check.reason)}` : '';
      const missing = Array.isArray(check.missing_fields) && check.missing_fields.length > 0
        ? `; missing: ${check.missing_fields.map(oneLine).join(', ')}`
        : '';
      const assertion = typeof check.assertion === 'string' && check.assertion.trim()
        ? `; assertion: ${oneLine(check.assertion)}`
        : '';
      lines.push(`review: evidence ${oneLine(check.id ?? 'E?')} ${check.verdict === 'conflict' ? 'contradicted' : 'not proven'}${test}${reason}${missing}${assertion}`);
      continue;
    }
    const first = members[0];
    const ids = members.map(check => oneLine(check.id ?? 'E?')).join(', ');
    const tests = new Set(members.map(check => oneLine(check.test_path)).filter(Boolean));
    const reason = first.reason ? ` - ${oneLine(first.reason)}` : '';
    const missing = Array.isArray(first.missing_fields) && first.missing_fields.length > 0
      ? `; missing: ${first.missing_fields.map(oneLine).join(', ')}`
      : '';
    lines.push(`review: evidence ${members.length} check(s) ${first.verdict === 'conflict' ? 'contradicted' : 'not proven'}${reason}${missing}; ids: ${ids}${tests.size ? `; tests: ${tests.size}` : ''}`);
    lines.push('review: evidence sites ' + JSON.stringify(members.map(({ id, test_path, test_line, assertion }) => ({ id, test_path, test_line, assertion }))));
  }
  return lines;
}

let cachedKitVersion;

/** The kit's own version, as the record's provenance. A missing or unreadable package is `null`. */
async function kitVersion() {
  if (cachedKitVersion !== undefined) return cachedKitVersion;
  try {
    const raw = await readFile(path.join(KIT_ROOT, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    cachedKitVersion = typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    cachedKitVersion = null;
  }
  return cachedKitVersion;
}

/**
 * The audit trail lives outside the repository, next to the reports of earlier releases.
 *
 * @param {string} repo
 * @param {Awaited<ReturnType<typeof runNativeReview>>} result
 * @param {NodeJS.ProcessEnv} env
 */
function prepareReport(repo, result, env) {
  const dir = repoReportsDir(repo, { env });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${stamp}-${result.diffHash.slice(0, 12)}.md`;
  const claims = readEnvironmentClaims(result.text);
  const lines = [
    `# reviewer-kit review: ${result.verdict.verdict}`,
    '',
    `- Diff SHA-256: ${result.diffHash}`,
    `- Profile: ${result.profile}; lanes: ${result.lanes.join(', ')}`,
    ...(result.verdict.blockKind ? [`- Block kind: ${result.verdict.blockKind}`] : []),
    ...(result.verdict.verdictClass ? [`- Verdict class: ${result.verdict.verdictClass}`] : []),
    ...(result.verdict.blockKind === 'evidence' && result.verdict.markerVerdict === 'PASS'
      ? ['- Reviewer result: PASS; host decision: BLOCK (evidence gate)']
      : []),
    `- Reviewer role/model (OMP resolved): ${result.provenance.role ?? 'none'} / ${result.provenance.model ?? 'none'}`,
    ...fallbackLines(result.fallback, { verdictProduced: result.verdict.markerVerdict != null }),
    `- Staged paths: ${result.changedPaths.length}`,
    ...(Array.isArray(result.pathBytes) && result.pathBytes.length > 0
      ? [`- Largest staged paths: ${[...result.pathBytes].sort((a, b) => b.bytes - a.bytes).slice(0, 5).map(entry => `${entry.path} (${formatDiffSize(entry.bytes)})`).join(', ')}`]
      : []),
    ...(Array.isArray(result.mirrors) && result.mirrors.length > 0
      ? [`- Synchronized mirrors: ${result.mirrors.length} group(s), ${result.mirrors.reduce((sum, group) => sum + (group.copies?.length ?? 0), 0)} cop(ies) of ${result.mirrors.map(group => group.canonical).join(', ')}`]
      : []),
    ...(Array.isArray(result.unreviewedPaths) && result.unreviewedPaths.length > 0
      ? [`- Paths the scout did not review: ${result.unreviewedPaths.join(', ')}`]
      : []),
    `- Journal: ${result.journal?.hit ? 'hit' : 'miss'} ${result.journal?.key ?? 'unavailable'}`,
    ...(result.evidenceCache?.key ? [`- Evidence cache: ${result.evidenceCache.hit ? 'hit' : 'miss'} ${String(result.evidenceCache.key).slice(0, 12)}`] : []),
    ...(Array.isArray(result.ignoredStagedPaths) && result.ignoredStagedPaths.length > 0
      ? [`- Staged paths ignored by .gitignore: ${result.ignoredStagedPaths.join(', ')}`]
      : []),
    '',
    '## Run',
    '',
    ...runLines(result),
    '',
    '## Stage evidence',
    '',
    ...result.stages.map(stage => `- ${stage.agent}: role ${stage.role ?? 'none'}, model ${stage.model ?? 'none'}, exit ${stage.exitCode}, structured ${stage.structuredStatus ?? 'none'}${stage.aborted ? ', aborted' : ''}`),
    '',
    '## Verdict reasons',
    '',
    ...(result.verdict.reasons.length > 0 ? result.verdict.reasons.map(reason => `- ${reason}`) : ['- none']),
    ...(Array.isArray(result.verdict.notes) && result.verdict.notes.length > 0
      ? ['', '### Notes on the verdict', '', ...result.verdict.notes.map(note => `- ${note}`)]
      : []),
    '',
    '## Reviewer report',
    '',
    result.text,
    '',
    ...(claims.claims.length > 0 || claims.diagnostics.length > 0
      ? [
        '## Environment claims',
        '',
        ...claims.claims.map(claim => `- ${claim.claim} (target: ${claim.target}; scope: ${claim.scope}; probe: ${claim.probe})`),
        ...claims.diagnostics.map(diagnostic => `- unknown - ${diagnostic}`),
        '',
      ]
      : []),
  ];
  return prepareAtomicFile(dir, name, lines.join('\n'));
}

/**
 * The `## Run` section: wall clock, phases and one row per stage. Additive — older reports keep
 * their shape, and no line here is a verdict input.
 *
 * @param {Awaited<ReturnType<typeof runNativeReview>>} result
 * @returns {string[]}
 */
function runLines(result) {
  const summary = result.runSummary ?? {};
  const timings = summary.timings ?? {};
  const reviewer = summary.reviewer ?? {};
  const phases = [
    ['snapshot', timings.snapshotMs],
    ['native task', timings.nativeTaskMs],
    ['verdict', timings.verdictMs],
  ]
    .filter(([, ms]) => typeof ms === 'number' && Number.isFinite(ms))
    .map(([name, ms]) => `${name} ${formatDuration(ms)}`);
  const lines = [
    `- Duration: ${formatDuration(summary.durationMs)}${phases.length > 0 ? ` (${phases.join(', ')})` : ''}`,
    `- Reviewer: ${result.provenance.role ?? 'none'} / ${result.provenance.model ?? 'none'}, ${reviewer.tokens ?? 'unknown'} tokens, ${reviewer.requests ?? 'unknown'} requests`,
  ];
  const stages = Array.isArray(result.stages) ? result.stages : [];
  if (stages.length > 0) {
    lines.push('', '| Stage | Duration | Tokens | Requests | Result |', '|---|---|---|---|---|');
    for (const stage of stages) {
      const counts = Object.entries(stage.counts ?? {})
        .map(([key, value]) => `${key} ${value}`)
        .join(', ');
      lines.push(
        `| ${stage.agent ?? 'stage'} | ${formatDuration(stage.durationMs)} | ${stage.tokens ?? 'unknown'} | ${stage.requests ?? 'unknown'} | ${counts || (stage.structuredStatus ?? 'none')} |`,
      );
    }
  }
  return lines;
}

/**
 * Fallback evidence for the report header: whether OMP moved the reviewer off its requested model,
 * how long the chain OMP installed was, and the provider error that ended a turn. Read from the
 * reviewer transcript; no owner configuration is read.
 *
 * @param {{ applied: boolean, requested: string|null, chainLength?: number|null, error?: string|null }|undefined} fallback
 * @param {{ verdictProduced?: boolean }} [context]
 * @returns {string[]}
 */
function fallbackLines(fallback, { verdictProduced = false } = {}) {
  const applied = fallback?.applied === true;
  const requested = fallback?.requested;
  const state = fallback
    ? applied
      ? `applied (requested ${requested ?? 'unknown'})`
      : requested
        ? `not applied (requested ${requested})`
        : 'unknown'
    : 'unknown';
  const lines = [`- Reviewer fallback: ${state}`];
  if (fallback && fallback.chainLength !== null && fallback.chainLength !== undefined) {
    lines.push(`- Reviewer fallback candidates: ${fallback.chainLength}`);
  }
  if (fallback?.error) {
    // An error OMP retried past is evidence about the requested model, not the review's outcome.
    // The recovered case never uses the `Reviewer provider error` label, so one line cannot be
    // quoted as proof that the review, or the whole provider family, failed.
    if (!verdictProduced) {
      lines.push(`- Reviewer provider error (review fatal; no verdict produced): ${fallback.error}`);
    } else {
      const how = applied ? 'fallback produced the verdict' : 'the review produced a verdict';
      lines.push(`- Requested model error (recovered; ${how}): ${fallback.error}`);
    }
  }
  return lines;
}

/**
 * Stops a review that receives a termination signal, and leaves a terminal record behind. A runner
 * killed by its caller, its shell or the operating system used to leave `state: running` forever,
 * which read as a live review; the record now says it was interrupted and the next attempt resumes.
 * The handler is deliberately tiny: write the record, then exit, so the process cannot linger.
 *
 * @param {{ interrupt?: (reason: string) => Promise<unknown> }} run
 * @param {{ proc?: { on: Function, off: Function, exit: Function }, platform?: string, exit?: (code: number) => void }} [options]
 * @returns {() => void} removes the handlers
 */
export function interruptOnSignals(run, options = {}) {
  const proc = options.proc ?? process;
  const platform = options.platform ?? process.platform;
  const exit = options.exit ?? (code => proc.exit(code));
  const signals = platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = new Map();
  for (const signal of signals) {
    const handler = () => {
      Promise.resolve()
        .then(() => run.interrupt?.(`the review was interrupted by ${signal}`))
        .catch(() => {})
        .finally(() => exit(1));
    };
    handlers.set(signal, handler);
    proc.on(signal, handler);
  }
  return () => {
    for (const [signal, handler] of handlers) proc.off(signal, handler);
  };
}

if (isMainModule(import.meta.url)) {
  const code = await main(process.argv.slice(2), { interrupts: true, requirePreparedContext: true });
  process.exitCode = code;
  // The verdict, the published report and the run record are complete when main settles. OMP
  // session timers/sockets can keep Bun's event loop alive long past that point (a linger
  // observed after provider-fallback sessions), which leaves the launcher — and the calling
  // commit — hanging on a verdict that already exists. Exit explicitly after a short flush
  // grace instead of lingering until killed; an unref'd timer still fires while the loop is held.
  setTimeout(() => process.exit(code), 250).unref();
}
