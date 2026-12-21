// One staged review from start to verdict: snapshot, native task, evidence, verdict.
// Every step is deterministic except the single native task, which OMP runs.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

import { coveragePlan } from '../domain/coverage-plan.mjs';
import { previousResponse } from '../infra/review-session.mjs';
import { CommitSnapshot } from '../domain/commit-snapshot.mjs';
import { planFixRound, attributeFindings } from './fix-round.mjs';
import { reviewResponse, appendDecisionReport } from '../domain/review-response.mjs';
import { readObjections, evaluateObjections } from '../application/review-objections.mjs';
import { stageCounts } from '../domain/review-run-summary.mjs';
import { removeSnapshot, materializeStagedSnapshot, snapshotLineCounts } from './snapshot.mjs';
import { createStageRunner, evidenceFromResult, fallbackOf, provenanceOf, resolveStageTimeout, reviewerTranscript, reviewerYield } from './task-engine.mjs';
import { appendContextReport, appendEvidenceReport, evidenceTask, hunterTask, maintainabilityTask, recheckTask, scoutTask, synthesisTask, verifierPlanned, verifierTask } from './stage-tasks.mjs';
import {
  composeTieredEvidence, filterEvidenceChecks, loadBaseEvidence, loadStagedEvidence as readStagedEvidence,
  materializeEvidence, normalizeBehaviorKind, validateEvidenceCitations,
} from './evidence/manifest.mjs';
import { openAssertions, rememberAssertions, requireAssertions } from './evidence/round.mjs';
import { validateAssertionAnchor } from './evidence/assertion-anchor.mjs';
import { inspectBootstrap } from './evidence/bootstrap.mjs';
import { checkDisclosureArrival } from './evidence/disclosure-arrival.mjs';
import { createMeasurementIndex } from './evidence/measurement-index.mjs';
import { evidenceCacheDir, evidenceCacheKey, isReconciliation, readEvidenceCache, writeEvidenceCache } from './evidence/cache.mjs';
import { hunterBudget, hunterConsumers, runStagePipeline } from './stage-pipeline.mjs';
import { verifierQuestions } from './verifier-questions.mjs';
import { coverageHandoff, harnessKnown } from './stage-facts.mjs';
import { settleFindings, settlementAnswers } from '../domain/finding-settlement.mjs';
import { readFallbackEvidence, readStageTranscript } from './fallback-evidence.mjs';
import { evidenceAdmission, POLICY_DIGEST, reviewBudget } from '../domain/review-policy.mjs';
import { assessUnit, readUnitBudget, suggestSplitByLoad } from '../domain/diff-budget.mjs';
import { classifyFilePath, reviewProfileFor, riskLanesFor } from '../domain/file-class.mjs';
import { fixRoundEligibility, fixRoundScope, fixRoundVerdict } from '../domain/fix-round-scope.mjs';
import { sanitizePromptToken } from '../domain/prompt-token.mjs';
import { centralizationGroupIds } from '../domain/maintainability-centralization.mjs';
import { isTestPath } from '../domain/suspicion-map.mjs';
import { reportArtifactError } from './analysis/artifact.mjs';
import { runMaintainabilityAnalysis } from './maintainability/analyze.mjs';
import { runReuseAnalysis } from './reuse/analyze.mjs';
import { runCompatAnalysis } from './compat/analyze.mjs';
import { runContractAnalysis } from './contract/analyze.mjs';
import { renderReuseLines } from './reuse/report.mjs';
import { renderCompatLines } from './compat/report.mjs';
import { BLOCK_KINDS, HUNTER_AGENT, MAINTAINABILITY_AGENT, SCOUT_AGENT, VERIFIER_AGENT, evaluateReview, readVerdictMarker, reportFindings, stageCompleted } from './verdict.mjs';
import {
  EVIDENCE_STAGE,
  HUNTER_STAGE,
  JOURNAL_SCHEMA,
  MAINTAINABILITY_STAGE,
  SCOUT_STAGE,
  STAGE_SCHEMA,
  SYNTHESIS_STAGE,
  VERIFIER_STAGE,
  configFingerprint,
  planStages,
  resolveJournalPolicy,
  reviewKey,
  stageEntryValid,
  stageId,
  verdictReusable,
} from '../domain/review-journal.mjs';
import { journalRootDir, pruneJournals, readJournal, readStageEntry, writeJournal, writeStageEntry } from '../infra/review-journal-store.mjs';
import { runStagedGit, stagedIgnoredPaths } from '../infra/git-index-identity.mjs';
import { assertionLedger, assertionSite, canonicalMeasurementUnit, countAssertionLines } from '../domain/review-assertions.mjs';
import { kitFingerprint, readKitIdentity } from '../infra/kit-fingerprint.mjs';
import { repoIdentity } from '../infra/repo-identity.mjs';
import { resolveConfig as resolveMaintainabilityConfig, resolvePolicy as resolveMaintainabilityPolicy } from './maintainability/config.mjs';
import { resolveReusePolicy } from './reuse/config.mjs';
import { resolveCompatPolicy } from './compat/config.mjs';
import { contractPolicy } from './contract/analyze.mjs';

const clock = () => Date.now();

/**
 * @param {{
 *   repo: string,
 *   kitRoot: string,
 *   parentDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   preparedContext?: { id: string, contextDigest: string, scope: object, context: object }|null,
 *   onProgress?: (line: string) => void,
 *   onEvent?: (event: object) => void,
 *   stageRunner?: { run: (agent: string, name: string, task: string) => Promise<{ result: object|undefined, evidence: object }> } | null,
 *   runTask?: ((input: { assignment: string }) => Promise<{ reviewer?: object, stages?: object[] }>) | null,
 *   now?: () => number,
 * }} input
 * @returns {Promise<
 *   { staged: false, runSummary: { startedAt: string, finishedAt: string, durationMs: number, timings: object } } |
 *   {
 *     staged: true,
 *     diffHash: string,
 *     profile: 'full'|'spec-docs',
 *     lanes: string[],
 *     changedPaths: string[],
 *     fileClasses: Array<{ path: string, fileClass: string }>,
 *     provenance: { role: string|null, model: string|null },
 *     fallback: { applied: boolean, requested: string|null, chainLength: number|null, error: string|null },
 *     stages: Array<object>,
 *     text: string,
 *     verdict: { pass: boolean, verdict: 'PASS'|'BLOCK', reasons: string[] },
 *     runSummary: { startedAt: string, finishedAt: string, durationMs: number, reviewer: object, timings: object },
 *   }
 * >}
 */
export async function runNativeReview({
  repo,
  kitRoot,
  parentDir,
  env = process.env,
  preparedContext = null,
  previewCoverage = false,
  onProgress = () => {},
  onEvent = () => {},
  beforeStage,
  authorizedKit,
  allowedMode = 'either',
  stageRunner = null,
  runTask = null,
  runContract = runContractAnalysis,
  loadEvidence = loadBaseEvidence,
  loadStaged = readStagedEvidence,
  now = clock,
  analysisConfig = undefined,
  reuseConfig = undefined,
  reuseMaxLines = 12,
  stageTimeoutMs = undefined,
  loadEngine = undefined,
  compatConfig = undefined,
  compatMaxLines = 12,
}) {
  const startedMs = now();
  const snapshotStarted = now();
  const snapshot = await materializeStagedSnapshot({ repo, parentDir, env, scope: preparedContext?.scope });
  const snapshotMs = now() - snapshotStarted;
  if (!snapshot) {
    return {
      staged: false,
      runSummary: { startedAt: new Date(startedMs).toISOString(), finishedAt: new Date().toISOString(), durationMs: now() - startedMs, timings: { snapshotMs } },
    };
  }
  try {
    const { dir } = snapshot;
    let { diffHash, profile, lanes, changedPaths, patchBytes, fileClasses, pathBytes = [], mirrors = [] } = snapshot;
    // A linked correction may run as a fix round over the difference from the last reviewed tree.
    // It is a filter, not an approval: a clean fix round still blocks and requires the full round,
    // and any open evidence obligation or unresolved procedure keeps the normal full round.
    const scope = preparedContext?.scope ?? { repo, headOid: snapshot.headOid, treeOid: snapshot.treeOid,
      ...(snapshot.mergeHead ? { mergeHead: snapshot.mergeHead } : {}) };
    const previous = await previousResponse({ scope, env, context: preparedContext?.context });
    const baseEvidence = await loadEvidence({ repo, changedPaths, headOid: snapshot.headOid, env });
    let stagedEvidence = { status: 'absent', provenance: 'staged' };
    try {
      stagedEvidence = await loadStaged({ repo, treeOid: snapshot.treeOid, changedPaths: snapshot.changedPaths, env });
    } catch (error) {
      stagedEvidence = { status: 'failed', reason: `staged evidence unreadable: ${error instanceof Error ? error.message : String(error)}`, provenance: 'staged' };
    }
    let fixScope = null;
    // The eligibility question and the measured delta, carried to the run record as codes and
    // counts only (round-economics T0-lite): a refusal reason that is computed and discarded
    // cannot be tuned, widened or even counted.
    let fixEligibility = null;
    if (previous?.verdict === 'BLOCK' && previous.treeOid && previous.treeOid !== snapshot.treeOid) {
      const delta = await fixDelta({ repo, env, fromTree: previous.treeOid, toTree: snapshot.treeOid }).catch(() => null);
      const check = fixRoundEligibility({
        previous, deltaPaths: delta?.paths ?? [], deltaBytes: delta?.diff.length ?? 0,
        stagedPaths: snapshot.changedPaths, baseEvidenceStatus: baseEvidence?.status ?? null, env, previewCoverage,
      });
      fixEligibility = {
        eligible: check.eligible,
        reason: check.reason,
        deltaPaths: delta ? delta.paths.length : null,
        deltaBytes: delta ? delta.diff.length : null,
      };
      if (check.eligible) {
        const entries = snapshot.fileClasses.filter(entry => delta.paths.includes(entry.path));
        fixScope = fixRoundScope({ paths: delta.paths, bytes: delta.diff.length });
        changedPaths = delta.paths;
        patchBytes = delta.diff.length;
        diffHash = createHash('sha256').update(delta.diff).digest('hex');
        fileClasses = entries;
        profile = reviewProfileFor(entries);
        lanes = riskLanesFor(profile, env);
        pathBytes = snapshot.pathBytes.filter(row => delta.paths.includes(row.path));
        mirrors = [];
        const review = path.join(dir, '.review');
        await writeFile(path.join(review, 'diff.patch'), delta.diff);
        await writeFile(path.join(review, 'changed-files.txt'), `${delta.paths.map(file => sanitizePromptToken(file)).join('\n')}\n`, 'utf8');
        await writeFile(path.join(review, 'file-classes.json'), `${JSON.stringify({ profile, files: entries }, null, 2)}\n`, 'utf8');
        onProgress(`review: fix round over ${delta.paths.length} changed file(s) since the last reviewed tree; PASS requires a full round`);
      }
    }
    if (allowedMode !== 'either' && allowedMode !== (fixScope ? 'fix' : 'full')) throw new Error('REVIEW_SCOPE_CHANGED');
    // The budget is decided before any model runs: a stage that cannot finish is a cost, not a verdict.
    const budget = reviewBudget(changedPaths, patchBytes, env);
    if (budget.refused) return { staged: true, refused: budget };
    // The review unit is the measured size of a review that finishes well. It recommends a split
    // and, only when the owner enforces it, refuses — a new ceiling never arrives switched on.
    const unitConfig = readUnitBudget({ env });
    const assertionSites = await countChangedAssertions({ dir, paths: changedPaths });
    let unit = assessUnit({ paths: changedPaths.length, bytes: patchBytes, assertions: assertionSites }, unitConfig);
    // A malformed unit value is surfaced, never mistaken for "off": the owner
    // configured something and must see that it was not understood.
    if (!unitConfig.ok) unit = { ...unit, invalid: unitConfig.error };
    if (unit.over) {
      unit = { ...unit, suggestion: suggestSplitByLoad(changedPaths, new Map(pathBytes.map(row => [row.path, row.bytes])), {
        maxPaths: unit.limits?.paths ?? null,
        maxBytes: unit.limits?.kilobytes ? unit.limits.kilobytes * 1_000 : null,
      }) };
    }
    if (unit.over && /^(?:1|true|on)$/i.test(String(env.OMP_REVIEW_KIT_ENFORCE_UNIT ?? '').trim())) {
      return { staged: true, refused: { refused: true, reason: 'review-unit-too-large',
        paths: changedPaths.length, bytes: patchBytes,
        maxPaths: unit.limits?.paths ?? null, maxBytes: unit.limits?.kilobytes ? unit.limits.kilobytes * 1_000 : null,
        unit } };
    }
    // The identity of this exact staged state: the index tree, the diff, and the kit that asks the
    // question. A stored verdict for this key answers the review without running it; a different
    // tree (including staged junk that an ignore rule would have kept out) never reuses one.
    // A prepared commit is not a diagnostic invocation. A flag cannot buy another
    // verdict for identical inputs; callers bring an objection or change the facts.
    const journalPolicy = preparedContext ? 'read-write' : resolveJournalPolicy(env);
    const journalRoot = journalRootDir({ env });
    const ignoredStagedPaths = await stagedIgnoredPaths(repo, changedPaths);
    if (ignoredStagedPaths.length > 0) {
      onProgress(`review: staged paths ignored by .gitignore: ${ignoredStagedPaths.join(', ')}`);
    }
    // The same deadline decides the review's identity and the runner: a verdict refused because a
    // stage was stopped must not answer a review re-run under another deadline.
    const stageDeadlineMs = stageTimeoutMs ?? resolveStageTimeout(env);
    // Evidence is part of the review identity: a verdict produced against one base-revision
    // evidence set must never answer a review whose evidence changed. The records are re-read
    // below from the same base revision; the hash here only decides the journal key.
    const admission = evidenceAdmission(changedPaths, baseEvidence, preparedContext?.context?.evidence_ids, stagedEvidence);
    const { evidenceOnly, stagedRefused } = admission;
    const disclosureInput = { repo, env, headOid: snapshot.headOid, dir, changedPaths: snapshot.changedPaths, baseEvidence, stagedEvidence };
    const disclosure = snapshot.changedPaths.every(file => file.startsWith('evidence/')) ? await inspectBootstrap(disclosureInput)
      : { reasons: await checkDisclosureArrival(disclosureInput), references: [] };
    if (admission.problems.length) throw new Error(admission.problems.map(p => p.reason).join('; '));
    const effectiveEvidence = composeTieredEvidence({ base: baseEvidence, staged: stagedEvidence, headOid: snapshot.headOid });
    const evidenceIdentity = effectiveEvidence
      ? `${effectiveEvidence.provenance ?? 'base'}:${effectiveEvidence.status}:${effectiveEvidence.sha256 ?? ''}:${JSON.stringify(effectiveEvidence.manifest ?? null)}:${stagedEvidence.status}:${stagedEvidence.sha256 ?? ''}`
      : 'none';
    const objections = await readObjections({ scope, env });
    const checkAnswers = decisions => evaluateObjections({ scope, env, objections, decisions });
    const receipts = objections.map(item => item.hash);
    const required = openAssertions(previous);
    const config = {
      profile, lanes,
      maintainabilityPolicy: resolveMaintainabilityPolicy(env),
      reusePolicy: resolveReusePolicy(env),
      compatPolicy: resolveCompatPolicy(env),
      contractPolicy: contractPolicy(env),
      reuseMaxLines, compatMaxLines,
      maintainabilityConfig: analysisConfig ?? resolveMaintainabilityConfig(),
      stageTimeoutMs: stageDeadlineMs,
    };
    // A linked request depends on its predecessor proof, not just its list of
    // blockers. This belongs to the whole-tree journal, not the narrower policy
    // fingerprint used for rechecking literal references on another tree.
    const requestFingerprint = preparedContext ? `${preparedContext.id}:${preparedContext.contextDigest}` : null;
    const strictScout = (stageRunner?.scoutProtocol ?? (stageRunner || runTask ? 'legacy' : 'completion@1')) !== 'legacy';
    const identity = {
      repoIdentity: repoIdentity(repo),
      treeOid: snapshot.treeOid,
      diffHash,
      ...await readKitIdentity(kitRoot),
      evidence: JSON.stringify(['review-admission@4', strictScout, POLICY_DIGEST, snapshot.headOid, snapshot.baseTreeOid, scope.mergeHead,
        disclosure, fixScope, evidenceIdentity, receipts, previous?.blockers, required]),
      configFingerprint: configFingerprint({
        ...config,
        contextFingerprint: previous ? JSON.stringify([requestFingerprint, previous.headOid, previous.treeOid,
          previous.verdictClass, previous.notChecked, previous.unresolved, previous.fixRound?.receipt,
          previous.fixRound?.inputs, previous.fixRound?.paths, previous.fixRound?.facts]) : requestFingerprint,
      }),
    };
    if ((authorizedKit !== undefined || env.OMP_REVIEW_KIT_PROTECTED === '1')
      && (!authorizedKit || authorizedKit !== kitFingerprint(identity))) throw new Error('STALE_OPERATION');
    onProgress(`review: ${changedPaths.length} staged path(s), profile ${profile}, lanes ${lanes.join(', ')}`);
    const context = { snapshot: { dir, changedPaths, diffHash, baseTreeOid: snapshot.baseTreeOid, mirrors }, repo, profile, lanes };
    const analysisStarted = now();
    const analysis = await runMaintainabilityAnalysis({
      context,
      env,
      now,
      config: analysisConfig ?? undefined,
    });
    const maintainabilityMs = now() - analysisStarted;
    const maintainability = summarizeMaintainability(analysis);
    const reuseStarted = now();
    const reuse = await runReuseAnalysis({
      context,
      env,
      now,
      config: reuseConfig ?? undefined,
    });
    const reuseMs = now() - reuseStarted;
    const reuseLines = reuse.skipped ? [] : renderReuseLines(reuse.analysis, { maxLines: reuseMaxLines });
    if (!reuse.skipped) onProgress(`review: reuse hints ${reuseLines.length > 0 ? `${reuse.analysis.candidates.length} candidate(s)` : 'none'} (${reuse.analysis.scan.units} unit(s), coverage ${reuse.analysis.coverage}, ${reuseMs} ms)`);
    // The census answers a question the diff alone hides: which versions this snapshot writes, reads
    // and merely accepts. It is evidence for the hunter and never a verdict of its own.
    const compatStarted = now();
    const compat = await runCompatAnalysis({
      context,
      env,
      now,
      config: compatConfig ?? undefined,
    });
    const compatMs = now() - compatStarted;
    const compatLines = compat.skipped ? [] : renderCompatLines(compat.analysis, { maxLines: compatMaxLines });
    if (!compat.skipped) onProgress(`review: version census ${compat.analysis.families.length} family(ies), ${compat.analysis.deadVersions.length} dead version(s) (${compat.analysis.scan.files} file(s), coverage ${compat.analysis.coverage}, ${compatMs} ms)`);
    if (!analysis.skipped) onProgress(`review: maintainability ${maintainability.status} (${maintainability.groups} group(s), coverage ${maintainability.coverage}, policy ${maintainability.policy})`);
    for (const [label, result] of [['reuse', reuse], ['maintainability', analysis], ['version census', compat]]) {
      const line = reportArtifactError(label, result);
      if (line) onProgress(`review: ${line}`);
    }
    // Deterministic and cheap: a producer/consumer pair is settled by calling it, not by asking a model.
    const contractStarted = now();
    const contractAnalysis = await runContract(dir, env, { changedPaths }).catch(error => ({
      schema: 'contract@1',
      status: 'failed',
      files: 0,
      pairs: [],
      unparsedFiles: [],
      unproven: [],
      policy: 'block',
      note: `the contract stage crashed: ${error instanceof Error ? error.message : String(error)}`,
    }));
    const contractMs = now() - contractStarted;
    const contract = {
      policy: contractAnalysis.policy,
      status: contractAnalysis.status,
      rejected: (contractAnalysis.pairs ?? [])
        .filter(pair => pair.outcome === 'reader-rejects-written-record')
        .map(pair => ({ file: pair.file, writer: pair.writer, reader: pair.reader, error: pair.error, record: pair.record })),
      probed: (contractAnalysis.pairs ?? []).length,
      note: contractAnalysis.note,
      unproven: contractAnalysis.unproven ?? [],
      unparsedFiles: contractAnalysis.unparsedFiles ?? [],
    };
    onProgress(`review: contract ${contract.status} (${contract.probed} pair(s), policy ${contract.policy})`);
    // A cold, truncated scan and a warm complete scan can see different obligations
    // on identical bytes. Bind the actual ordered input (including reuse-N), not
    // cache counters, elapsed time or temporary artifact locations.
    identity.evidence = JSON.stringify([identity.evidence, previous?.assertions, previous?.evidenceBaseline,
      analysis.analysis?.groups, analysis.analysis?.coverage, analysis.analysis?.truncated, maintainability.status,
      reuse.analysis?.coverage, reuse.analysis?.candidates, reuseLines, compat.analysis?.coverage, compatLines,
      contract.status, contract.rejected, contract.unproven, contract.unparsedFiles]);
    const key = reviewKey(identity);
    const journal = { key, treeOid: identity.treeOid, hit: false, policy: journalPolicy };
    let journalStatus = journalPolicy === 'off' ? 'off' : 'unavailable';
    if (journalPolicy === 'off') {
      onProgress('review: journal off (OMP_REVIEW_KIT_JOURNAL=off)');
    } else if (key === null) {
      onProgress('review: journal unavailable (no index tree; reuse disabled)');
    } else {
      const stored = await readJournal(journalRoot, key);
      if (!previewCoverage && admission.ok && verdictReusable(stored, { key }) && await replayMatches(stored, new CommitSnapshot(scope), objections, checkAnswers, fixScope, strictScout, previous)) {
        onProgress(`review: journal hit ${key.slice(0, 12)} (${stored.verdict.verdict}, ${stored.finishedAt ?? 'unknown'})`);
        return reusedResult({ record: stored, lanes, journal: { ...journal, hit: true, durationMs: stored.durationMs, finishedAt: stored.finishedAt ?? null }, ignoredStagedPaths, startedMs, now });
      }
      journalStatus = previewCoverage || !admission.ok ? 'bypassed' : stored ? 'rejected' : 'miss';
      onProgress(`review: journal miss ${key.slice(0, 12)}`);
    }
    const diff = await readFile(path.join(dir, '.review', 'diff.patch'));
    const checklist = coveragePlan({ diff, entries: fileClasses, profile });
    const fixRound = await planFixRound({ ...scope, env, previous, context: preparedContext?.context,
      baseTreeOid: snapshot.baseTreeOid, identity, config: configFingerprint(config), evidenceIdentity, receipts, changedPaths, diff });
    const assignmentInput = {
      coveragePlan: checklist, objections, prior: previous?.blockers, fixRound, fixRoundScope: fixScope,
      context,
      mirrors,
      contract,
      reuse: reuse.skipped
        ? { policy: reuse.policy, reason: reuse.reason, files: 0, units: 0, coverage: null, lines: [] }
        : {
          policy: reuse.policy,
          reason: null,
          files: reuse.analysis.scan.filesScanned,
          units: reuse.analysis.scan.units,
          coverage: reuse.analysis.coverage,
          status: reuse.analysis.status,
          unparsed: reuse.analysis.scan.unparsedTotal ?? reuse.analysis.scan.unparsed.length,
          lines: reuseLines,
        },
      maintainability: analysis.skipped
        ? { path: null, policy: analysis.policy, status: 'not-run', coverage: null, candidates: 0, reason: analysis.reason }
        : {
          path: analysis.analysisPath,
          policy: maintainability.policy,
          status: maintainability.status,
          coverage: maintainability.coverage,
          candidates: maintainability.groups,
          belowSignal: maintainability.belowSignal ?? 0,
          preVerdicts: maintainability.preVerdicts ?? null,
          truncated: maintainability.truncated,
        },
      compat: compat.skipped
        ? { policy: compat.policy, reason: compat.reason, files: 0, coverage: null, lines: [] }
        : {
          policy: compat.policy,
          reason: null,
          files: compat.analysis.scan.files,
          coverage: compat.analysis.coverage,
          lines: compatLines,
        },
    };
    const taskStarted = now();
    // The host runs the stages, so the host decides what is reused: a stage with a valid journal
    // entry for this exact key is not run again, and the run continues from the first missing one.
    const stageJournal = journal.key !== null && journalPolicy !== 'off'
      ? {
        key: journal.key,
        read: id => readStageEntry(journalRoot, journal.key, id),
        write: (id, evidence, inputs) => {
          // The verifier's decisions name the reuse leads it was given. Store that id space with the
          // stage, so a journal replay binds them to the list the verifier actually saw.
          if (id === VERIFIER_STAGE) {
            evidence.candidateIds = reuseCandidateIds;
            evidence.questions = verifierStep.sent;
            if (objections.length || evidence.data?.objection_answers?.length) return; // A missing/unsettled response must be re-answerable.
          }
          return writeStageEntry(journalRoot, journal.key, id, {
          schema: STAGE_SCHEMA,
          key: journal.key,
          stageId: id, inputs,
          agent: evidence.agent ?? null,
          lane: evidence.lane ?? null,
          exitCode: evidence.exitCode ?? null,
          aborted: evidence.aborted === true,
          structuredStatus: evidence.structuredStatus ?? null,
          createdAt: new Date().toISOString(),
          evidence,
        });
        },
      }
      : null;
    // The stages run with the staged snapshot as their working directory, so a child's relative
    // path, a default search root or a bare `cd` stays inside the bytes under review. The live
    // working tree is never the tool surface: one scout command rooted there scanned a repository
    // whose ignored worktree folder held 46 GB, and the review stopped answering for 25 minutes.
    const perStageRunner = stageRunner ?? (runTask ? null : await createStageRunner({ cwd: dir, kitRoot, onProgress, onEvent, stageTimeoutMs: stageDeadlineMs, loadEngine, beforeStage }));
    const runner = perStageRunner ?? wholeRunAdapter(runTask);
    // 1A: the evidence was read from the base revision before the journal key; the stage runs
    // before the planned stages so the assignment and the synthesis see its structured result.
    let evidenceResult = null;
    let citedChecks;
    let evidenceManifest = null;
    let evidenceStage = null;
    let evidenceCache = null;
    // A fix round never re-evaluates the evidence stage: it can only block, and a clean fix round
    // sends the caller to the full round, which evaluates evidence for the whole staged tree.
    const evidenceApplicable = !fixScope && effectiveEvidence?.status === 'valid' && !evidenceOnly && perStageRunner !== null;
    if (evidenceApplicable) {
      evidenceManifest = effectiveEvidence.manifest ?? null;
      const evidenceDir = await materializeEvidence(dir, effectiveEvidence);
      const stored = stageJournal ? await stageJournal.read(EVIDENCE_STAGE) : null;
      // The reconciliation cache answers the same question across commits: same base revision,
      // same records bytes, same staged bytes. A hit reuses the settled result (the host
      // filter below still applies per commit); a miss runs the stage once and stores it.
      const cacheFiles = await changedFiles(dir, changedPaths);
      const cacheKey = evidenceCacheKey({
        repoIdentity: repoIdentity(repo),
        baseSha: effectiveEvidence.baseSha ?? null,
        recordsSha256: effectiveEvidence.sha256,
        inputs: [POLICY_DIGEST, identity.agentsDigest, identity.kitVersion, snapshot.treeOid, effectiveEvidence.manifest, preparedContext?.context?.evidence_ids, receipts, required],
        files: cacheFiles,
      });
      const cacheDir = evidenceCacheDir({ env });
      evidenceCache = { key: cacheKey, hit: false, journalHit: false, source: 'run' };
      if (isReconciliation(stored?.evidence?.data) && stageEntryValid(stored, { key: journal.key, stageId: EVIDENCE_STAGE })) {
        evidenceStage = stored.evidence;
        evidenceCache = { ...evidenceCache, hit: true, journalHit: true, source: 'stage' };
        onProgress('review: evidence stage reused (journal)');
      } else {
        const cached = await readEvidenceCache(cacheDir, cacheKey);
        if (cached) {
          evidenceStage = {
            agent: 'review-evidence-reconciler',
            lane: null,
            exitCode: 0,
            aborted: false,
            structuredStatus: 'valid',
            data: cached,
          };
          evidenceCache = { ...evidenceCache, hit: true, source: 'cache' };
          onProgress(`review: evidence cache hit ${cacheKey.slice(0, 12)}`);
        } else {
          onProgress(`review: evidence cache miss ${cacheKey.slice(0, 12)}`);
          onProgress(`review: evidence ${effectiveEvidence.manifest.provider ?? effectiveEvidence.provenance ?? 'base'} ${String(effectiveEvidence.sha256 ?? '').slice(0, 12)} ...`);
          const outcome = await runner.run('review-evidence-reconciler', 'Evidence', evidenceTask({
            snapshotDir: dir,
            evidenceDir,
            manifest: effectiveEvidence.manifest,
            provenance: effectiveEvidence.provenance ?? 'base',
            evidenceIds: preparedContext?.context?.evidence_ids,
            required,
            changedPaths,
          }));
          evidenceStage = outcome.evidence ?? null;
          if (evidenceStage && stageCompleted(evidenceStage) && isReconciliation(evidenceStage.data)) {
            if (stageJournal) await stageJournal.write(EVIDENCE_STAGE, evidenceStage);
            await writeEvidenceCache(cacheDir, cacheKey, evidenceStage.data);
          }
        }
      }
      const data = evidenceStage && stageCompleted(evidenceStage) ? evidenceStage.data : null;
      if (!isReconciliation(data)) {
        evidenceStage = { agent: EVIDENCE_STAGE, ...evidenceStage, structuredStatus: 'unavailable' };
      }
      const rawEvidence = isReconciliation(data)
        ? data
        : {
          status: 'not_proven',
          checks: [],
          reason: evidenceStage?.timedOut === true ? 'evidence stage stopped at its deadline' : 'no structured evidence result',
        };
      // Only irrelevant checks are suppressed; absence of a required observation remains a gap.
      const measurementIndex = await createMeasurementIndex({
        dir: cacheDir, repoIdentity: identity.repoIdentity, kitVersion: identity.kitVersion, agentsDigest: identity.agentsDigest,
        policy: POLICY_DIGEST, context: preparedContext?.context ?? null, objections: receipts,
        records: effectiveEvidence.records, manifest: effectiveEvidence.manifest, sections: effectiveEvidence.sections ?? [],
      });
      evidenceCache.indexHit = measurementIndex.hit;
      const filtered = filterEvidenceChecks(rawEvidence, {
        rowsFor: measurementIndex.rowsFor,
        records: effectiveEvidence.records,
        changedPaths,
        sections: Array.isArray(effectiveEvidence.sections) ? effectiveEvidence.sections : [],
      });
      evidenceResult = {
        ...filtered.evidence,
        sections: Array.isArray(effectiveEvidence.sections) ? effectiveEvidence.sections : [],
        ...(!isReconciliation(data) ? { incomplete: true } : {}),
        provenance: effectiveEvidence.provenance ?? 'base', baseSha: effectiveEvidence.baseSha,
      };
      // The assertion line itself travels with each kept check, so the host line and the report
      // can name what was actually asserted — deterministically, from the snapshot bytes.
      citedChecks = await attachAssertionLines(dir, evidenceResult.checks);
      evidenceResult = await requireAssertions({ ...evidenceResult, checks: citedChecks }, required, scope, dir,
        { sections: effectiveEvidence.sections ?? [], records: effectiveEvidence.records, rowsFor: measurementIndex.rowsFor });
      evidenceResult = await markLateObligations({ env, evidenceResult, previous, scope, snapshot, onProgress });
      if (filtered.suppressed.length > 0) {
        onProgress(`review: evidence ${filtered.suppressed.length} check(s) suppressed (unrelated to this diff or internal measurement; see report notes)`);
      }
      onProgress(`review: evidence ${evidenceResult.status} (${Array.isArray(evidenceResult.checks) ? evidenceResult.checks.length : 0} check(s))`);
      assignmentInput.evidence = { ...evidenceResult, manifest: evidenceManifest };
    } else if (evidenceOnly) {
      evidenceResult = { status: 'not-applicable', checks: [], reason: 'this change adds the evidence; the base revision cannot carry it' };
      onProgress('review: evidence bootstrap (the change adds only the evidence)');
      assignmentInput.evidence = { ...evidenceResult, followingSource: disclosure.references };
    } else if (effectiveEvidence?.status === 'waived') {
      evidenceManifest = effectiveEvidence.manifest ?? null;
      evidenceResult = { status: 'waived', checks: [], waiver: effectiveEvidence.waiver };
      onProgress(`review: evidence waived by ${effectiveEvidence.waiver.owner}: ${effectiveEvidence.waiver.reason}`);
      assignmentInput.evidence = { ...evidenceResult, manifest: evidenceManifest };
    } else if (effectiveEvidence?.status === 'missing' || effectiveEvidence?.status === 'failed') {
      evidenceManifest = effectiveEvidence.manifest ?? null;
      evidenceResult = { status: effectiveEvidence.status, checks: [], reason: effectiveEvidence.reason };
      onProgress(`review: evidence ${effectiveEvidence.status}: ${effectiveEvidence.reason}`);
      assignmentInput.evidence = { ...evidenceResult, manifest: evidenceManifest };
    } else if (effectiveEvidence?.status === 'not-applicable') {
      evidenceResult = { status: 'not-applicable', checks: [], reason: effectiveEvidence.reason };
      onProgress('review: evidence not applicable (unborn HEAD)');
      assignmentInput.evidence = evidenceResult;
    } else if (baseEvidence) {
      onProgress('review: evidence stage skipped (whole-run seam cannot execute a single stage)');
    }
    const duplicates = reuse.skipped ? [] : (reuse.analysis?.candidates ?? []);
    const reuseCandidateIds = duplicates.map((_, index) => `reuse-${index + 1}`);
    const steps = planSteps({ assignmentInput, dir, profile, lanes, maintainability, analysis, duplicates, fileClasses, authorContext: preparedContext?.context });
    const verifierStep = steps.find(step => step.id === VERIFIER_STAGE);
    const { stages, evidence: stageEvidenceById, reused, diagnostics } = await runStagePipeline({
      runner, steps: previewCoverage ? steps.slice(0, 1) : steps, journal: stageJournal, onProgress,
      scoutProtocol: runner.scoutProtocol ?? (stageRunner || runTask ? 'legacy' : 'completion@1'),
    });
    for (const id of reused) stageEvidenceById.get(id).reused = true;
    if (evidenceStage) stages.unshift({ ...evidenceStage, evidenceStage: true, reused: evidenceCache?.hit === true });
    if (previewCoverage) {
      const scout = stageEvidenceById.get(SCOUT_STAGE);
      const ok = stageCompleted(scout) && (!evidenceApplicable || stageCompleted(evidenceStage));
      return { staged: true, preview: true, ok, stages: summarizeStages(stages), coveragePlan: checklist, scout: ok ? scout.data : null, reused, receipts, notChecked: ['hunters', 'verification', 'synthesis'] };
    }
    const verifier = stageEvidenceById.get(VERIFIER_STAGE);
    const questions = verifierStep.sent ?? verifierStep.questionsFor(stageEvidenceById);
    const verified = verifier && stageCompleted(verifier) ? verifier.data : null;
    const reviewed = await checkAnswers(verified?.objection_answers ?? []);
    const settlement = settleFindings({ previous, checks: await checkedHistory({ input: verified?.prior_checks, previous, scope, env }),
      validated: reviewed.validated, verifier: verified, questions });
    reviewed.reasons.push(...settlement.reasons);
    // Paths the scout never read are named, not left as a vague coverage count in the report.
    const scoutReviewed = stageEvidenceById.get(SCOUT_STAGE)?.data?.reviewed_paths;
    const reviewedPaths = new Set(Array.isArray(scoutReviewed) ? scoutReviewed : []);
    const unreviewedPaths = changedPaths.filter(file => !reviewedPaths.has(file));
    const hunters = questions?.hunters ?? laneResults(lanes, stageEvidenceById);
    const synthesis = await runner.run('reviewer-kit', 'Synthesis', synthesisTask({
      input: assignmentInput,
      scout: stageEvidenceById.get(SCOUT_STAGE)?.data ?? null,
      hunters,
      maintainability: stageEvidenceById.get(MAINTAINABILITY_STAGE)?.data ?? null,
      verifier: stageEvidenceById.get(VERIFIER_STAGE)?.data ?? null,
      evidence: evidenceResult,
      profile,
      lanes,
    }));
    const reviewer = synthesis.result;
    // The synthesis carries the same deadline as every pipeline stage, and a stopped synthesis is a
    // stalled stage like any other: its evidence joins the stage list, so the verdict names the
    // deadline and the verdict is kept out of the journal instead of replaying a refusal on the
    // same bytes forever. It adds no mandatory stage of its own.
    if (synthesis.evidence?.timedOut === true) stages.push({ ...synthesis.evidence });
    const nativeTaskMs = now() - taskStarted;
    const evidence = await readFallbackEvidence(reviewerTranscript(reviewer));
    const fallback = { ...fallbackOf(reviewer), chainLength: evidence?.chainLength ?? null, error: evidence?.errors[0] ?? null };
    const yielded = reviewerYield(reviewer);
    const reviewerView = reviewer && {
      exitCode: reviewer.exitCode ?? null,
      aborted: reviewer.aborted === true,
      yieldStatus: yielded?.status ?? null,
      text: yielded?.text ?? null,
      yieldReason: yielded?.reason ?? null,
      yieldPayload: yielded?.observed ?? null,
    };
    const maintainabilityCentralization = await centralizationGroups({ analysis: analysis.analysis ?? analysis, snapshotDir: dir });
    const evidenceCitationReasons = effectiveEvidence?.records && evidenceResult
      ? validateEvidenceCitations({
        checks: evidenceResult.checks,
        snapshotDir: dir,
        records: effectiveEvidence.records,
        recordsName: effectiveEvidence.manifest?.records,
      })
      : [];
    const decide = (stagesSoFar, recheck) => evaluateReview({
      reviewer: reviewerView,
      planned: profile !== 'full' && steps.find(step => step.id === VERIFIER_STAGE).when(stageEvidenceById) ? [VERIFIER_AGENT] : [],
      objectionReasons: reviewed.reasons,
      questions,
      stages: stagesSoFar,
      profile,
      lanes,
      fileClasses,
      maintainabilityCentralization,
      reuseCandidateIds,
      maintainability: {
        policy: maintainability.policy,
        status: maintainability.status,
        coverage: maintainability.coverage,
        planned: maintainability.planned,
      },
      evidenceReconciliation: evidenceResult,
      evidenceRequired: evidenceOnly ? false : effectiveEvidence?.status === 'missing' || effectiveEvidence?.status === 'failed' || evidenceApplicable,
      stagedEvidencePaths: stagedRefused ? admission.stagedPaths : [],
      evidenceCitationReasons: [...evidenceCitationReasons, ...disclosure.reasons],
      contract,
      recheck,
    });
    const verdictStarted = now();
    let verdict = decide(stages, null);
    let verdictMs = now() - verdictStarted;
    // The synthesis may only propose a finding. When it blocks with claims no stage confirmed, the
    // claims are settled by calling them against the snapshot, never by trusting or ignoring them.
    const recheckRequested = verdict.recheckNeeded;
    let recheckStage = null;
    if (verdict.recheckNeeded) {
      const claims = reportFindings(reviewerView?.text).items;
      onProgress(`review: re-verifying ${claims.length} finding(s) the report raised; no stage confirmed them`);
      const outcome = await runner.run(VERIFIER_AGENT, 'FindingRecheck', recheckTask({ snapshotDir: dir, findings: claims, fixRoundScope: fixScope }));
      recheckStage = outcome?.evidence ?? null;
      if (recheckStage) stages.push({ ...recheckStage, recheck: true });
      const completed = recheckStage ? stageCompleted(recheckStage) : false;
      const list = value => (Array.isArray(value) ? value.length : 0);
      // Only a confirmed finding makes the recheck "confirmed". A coverage gap blocks through the
      // stage evidence under the PASS gate's own rules (severity, impact, file class, harness), and
      // an advisory gap never blocks; counting gaps here would turn a rejected finding into a block.
      const decisions = Array.isArray(recheckStage?.data?.decisions) ? recheckStage.data.decisions : [];
      const confirming = new Set(['confirmed', 'still_present']);
      const rejecting = new Set(['rejected', 'fixed']);
      // A decision answers a claim by its number: the recheck task labels the claims `report-1` …
      // `report-N`, so a duplicate or an out-of-range id cannot stand in for an unexamined claim.
      const answered = new Map();
      for (const decision of decisions) {
        const match = /^report-([1-9]\d*)$/u.exec(String(decision?.candidate_id ?? ''));
        if (!match) continue;
        const index = Number(match[1]);
        if (!Number.isInteger(index) || index < 1 || index > claims.length || answered.has(index)) continue;
        answered.set(index, String(decision?.disposition ?? ''));
      }
      const dispositions = [...answered.values()];
      const confirmedByClaim = dispositions.filter(disposition => confirming.has(disposition)).length;
      const rejectedByClaim = dispositions.filter(disposition => rejecting.has(disposition)).length;
      // One claim has one record: a confirmed claim may arrive as a confirmed finding or as a
      // confirming disposition, so the answer is the larger count, never their sum.
      const confirmed = Math.max(list(recheckStage?.data?.confirmed_findings), confirmedByClaim);
      // Silence is not a rejection: the pass needs a decisive disposition for every numbered claim.
      // A claim the verifier could not reach (not_proven, a missing entry, a duplicate id, a
      // truncated answer) leaves the block standing exactly as it did before the recheck.
      const settled = decisions.length === claims.length && confirmedByClaim + rejectedByClaim === claims.length;
      const secondStarted = now();
      verdict = decide(stages, {
        verdict: !completed ? 'failed' : confirmed > 0 ? 'confirmed' : settled ? 'rejected' : 'unsettled',
        findings: claims.length,
        confirmed,
      });
      verdictMs += now() - secondStarted;
    }
    let fixCleanPass = false;
    if (fixScope) {
      const before = verdict;
      verdict = fixRoundVerdict(verdict);
      fixCleanPass = before.pass === true;
      if (verdict.blockKind === 'full-review-required') onProgress('review: fix round clean; a full review of the staged tree is required for PASS');
    }
    const verifierStage = stageEvidenceById.get(VERIFIER_STAGE);
    let text = await appendContextReport(
      reviewerView?.text ?? '',
      preparedContext,
      verifierStage && stageCompleted(verifierStage) ? verifierStage.data?.intent_checks : null,
      env,
    );
    text = appendEvidenceReport(text, evidenceResult, evidenceManifest);
    const decisions = stages.filter(stageCompleted).flatMap(({ agent, data }) => {
      const entries = (rows, disposition) => Array.isArray(rows) ? rows.filter(Boolean).map(row => ({ disposition, ...row })) : [];
      if (agent === VERIFIER_AGENT) return [
        ...entries(data?.decisions), ...entries(data?.rejected_coverage_gaps, 'rejected'), ...entries(data?.confirmed_coverage_gaps, 'confirmed'),
      ];
      return agent === MAINTAINABILITY_AGENT ? entries(data?.candidates) : [];
    });
    const attribution = await attributeFindings({ ...scope, env, confirmed: verdict.confirmed, fixRound });
    const response = reviewResponse({
      fixRound, attribution,
      verdict, confirmed: verdict.confirmed, evidence: evidenceResult, taskId: preparedContext?.context?.task_id,
      ...new CommitSnapshot(scope), previous, rechecks: settlement.rechecks, links: settlement.links, decisions,
      objections, answers: reviewed.answers, notChecked: unreviewedPaths.map(file => 'Scout: ' + file),
    });
    response.fixRoundScope = fixScope
      ? { mode: 'fix', paths: fixScope.paths, bytes: fixScope.bytes, requiresFullReview: verdict.blockKind === 'full-review-required' }
      : null;
    response.scoutInspection = diagnostics.get(SCOUT_STAGE)?.scout ?? null;
    response.coverageHandoff = coverageHandoff({ scout: stageEvidenceById.get(SCOUT_STAGE)?.data, hunters, profile });
    if (questions) response.questionSet = { schema: questions.schema, items: questions.items };
    // A failed stage or an ambiguous duplicate must not erase the next round's question.
    rememberAssertions(response, required, citedChecks);
    if (fixScope && previous) {
      // Skipping Evidence cannot create a new baseline. Retain the last full
      // tree and question identities, never a successful proof or outcome.
      response.evidenceBaseline = previous.evidenceBaseline ?? {
        treeOid: previous.treeOid,
        entries: (previous.assertions?.entries ?? []).map(({ id, identity, anchor }) => ({ id, identity, anchor })),
      };
    }
    text = appendDecisionReport(text, response);
    if (fixCleanPass) text = text.replace(/REVIEW_RESULT=PASS\s*$/u, 'REVIEW_RESULT=BLOCK');
    const finishedMs = now();
    // Provider-failure diagnostics for the stages that did not complete, read from their own
    // session transcripts (the synthesis transcript alone cannot say whether a stage's model
    // chain was walked, or what ended it). Observation only: a missing or unreadable transcript
    // adds nothing and never changes a verdict or an exit code.
    const stageDiagnostics = new Map();
    await Promise.all(stages
      .filter(stage => stage.recheck !== true && !stageCompleted(stage))
      .map(async stage => {
        const parsed = await readStageTranscript(stage.sessionFile ?? null);
        if (parsed) stageDiagnostics.set(stage, parsed);
      }));
    const stageSummaries = summarizeStages(stages, stageDiagnostics);
    // The journal is written after the verdict and before the caller sees it: a killed run keeps the
    // stages it finished, and a finished review answers the next identical tree in milliseconds.
    // Every write here is fail-open — a journal that cannot be stored costs reuse, never a verdict.
    // A verdict decided while a stage was stopped at its deadline is not stored: the stall is about
    // the review's own infrastructure, so the next attempt on the same bytes must re-run the stage
    // that never answered — the finished stages are already journaled one by one and are reused.
    const stalledStage = stages.find(stage => stage.timedOut === true);
    if (stalledStage && journalPolicy !== 'off') {
      onProgress(`review: verdict not stored for reuse (${stalledStage.agent ?? 'a stage'} was stopped at its deadline); only matching valid stages may be reused`);
    }
    // An infrastructure verdict is not stored either: replaying it would answer the next attempt
    // with the same provider failure in milliseconds and masquerade as a fresh review. Completed
    // stages are journaled one by one, so the next attempt resumes from the first failed stage.
    const incompleteStage = stages.find(stage => stage.timedOut === true
      || stage.aborted === true
      || (typeof stage.exitCode === 'number' && stage.exitCode !== 0)
      || stage.structuredStatus === 'unavailable');
    const reviewerFailed = !reviewerView || reviewer?.aborted === true || reviewer?.exitCode !== 0 || reviewerView.yieldStatus !== 'success' || reviewerView.text == null;
    // The whole-run seam replays whatever stages its runner reported, failed fixtures included;
    // the exclusion below is about real stage executions, so it applies only to the host pipeline.
    const infraStage = perStageRunner !== null ? incompleteStage : null;
    const infraReviewer = perStageRunner !== null && reviewerFailed;
    // A stage-invalid verdict (no valid marker, or a BLOCK no stage confirmed) is an unstable
    // synthesis outcome, not a property of the bytes: storing it would replay the identical
    // BLOCK on every recommit of the same tree and the retry could never pass. The stages are
    // journaled one by one, so the next attempt reuses them and re-runs only the synthesis.
    const unstableVerdict = reviewed.reasons.some(reason => !reason.startsWith('OBJECTION_UPHELD:'))
      || (perStageRunner !== null && verdict.causes.some(cause => ['stage-missing', 'stage-invalid', 'infrastructure'].includes(cause.kind)));
    response.execution = describeExecution({
      lanes, verdict, journalStatus, diagnostics, stageEvidenceById, reused, evidenceStage, evidenceCache,
      reusedFacts: fixRound?.reusedFacts?.length ?? 0, whole: !perStageRunner, fix: !!fixScope, evidenceOnly,
      evidenceStatus: effectiveEvidence?.status, reviewer, reviewerView, synthesis, recheckRequested, recheck: recheckStage,
      objections: objections.length, objectionIssues: reviewed.reasons.length,
    });
    if (!stalledStage && infraStage && journalPolicy !== 'off') {
      onProgress(`review: verdict not stored for reuse (${infraStage.agent ?? 'a stage'} did not complete); only matching valid stages may be reused`);
    } else if (!stalledStage && !infraStage && infraReviewer && journalPolicy !== 'off') {
      onProgress('review: verdict not stored for reuse (the reviewer task failed); only matching valid stages may be reused');
    } else if (!stalledStage && !infraStage && !infraReviewer && unstableVerdict && journalPolicy !== 'off') {
      onProgress(`review: verdict not stored for reuse (${response.execution.causeKinds.join(', ')}); only matching valid stages may be reused`);
    }
    if (journal.key !== null && journalPolicy !== 'off' && !stalledStage && !infraStage && !infraReviewer && !unstableVerdict) {
      await writeJournal(journalRoot, journal.key, {
        schema: JOURNAL_SCHEMA,
        key: journal.key,
        identity,
        state: 'done',
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: finishedMs - startedMs,
        profile,
        lanes,
        diffHash,
        patchBytes,
        changedPaths,
        budget: { paths: budget.paths, bytes: budget.bytes, maxPaths: budget.maxPaths, maxBytes: budget.maxBytes },
        ignoredStagedPaths,
        verdict,
        response,
        text,
        scoutHarness: strictScout && !harnessKnown(stageEvidenceById.get(SCOUT_STAGE)?.data) ? null : stageEvidenceById.get(SCOUT_STAGE)?.data?.test_harness,
        provenance: reviewer ? provenanceOf(reviewer) : { role: null, model: null },
        fallback,
        reviewer: {
          durationMs: reviewer?.durationMs ?? null,
          tokens: reviewer?.tokens ?? null,
          requests: reviewer?.requests ?? null,
          contextTokens: reviewer?.contextTokens ?? null,
          sessionFile: reviewerTranscript(reviewer),
          fallbackApplied: fallback.applied,
        },
        stages: stageSummaries,
        maintainability,
        contract,
        // Persisted with the verdict so a journal replay can still name the unproven checks:
        // the stored record is the only evidence a reused result has.
        evidenceReconciliation: evidenceResult,
        evidenceCache,
        pathBytes,
        mirrors,
        unreviewedPaths,
      });
      pruneJournals(journalRoot).catch(() => {});
    }
    return {
      staged: true,
      response, receipts,
      diffHash,
      profile,
      lanes,
      changedPaths,
      patchBytes,
      budget,
      unit,
      fixRoundScope: fixScope
        ? { mode: 'fix', paths: fixScope.paths, bytes: fixScope.bytes, requiresFullReview: verdict.blockKind === 'full-review-required' }
        : null,
      fixRoundEligibility: fixEligibility,
      fileClasses,
      provenance: reviewer ? provenanceOf(reviewer) : { role: null, model: null },
      fallback,
      stages: stageSummaries,
      journal,
      ignoredStagedPaths,
      text,
      verdict,
      maintainability,
      contract,
      // The structured evidence result rides along so the host can name the unproven checks on
      // stderr; the verdict alone carries only their opaque ids.
      evidenceReconciliation: evidenceResult,
      evidenceCache,
      pathBytes,
      mirrors,
      unreviewedPaths,
      stageFailures: stages.flatMap(stage => {
        const diagnostic = stageDiagnostics.get(stage);
        if (!diagnostic) return [];
        return [{
          agent: stage.agent ?? null,
          providerError: diagnostic.error,
          attemptedModels: attemptedModelsOf(diagnostic),
          fallbackChainLength: diagnostic.chainLength,
        }];
      }),
      runSummary: {
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: finishedMs - startedMs,
        reviewer: {
          durationMs: reviewer?.durationMs ?? null,
          tokens: reviewer?.tokens ?? null,
          requests: reviewer?.requests ?? null,
          contextTokens: reviewer?.contextTokens ?? null,
          sessionFile: reviewerTranscript(reviewer),
          fallbackApplied: fallback.applied,
        },
        timings: { snapshotMs, maintainabilityMs, contractMs, nativeTaskMs, verdictMs },
      },
    };
  } finally {
    await removeSnapshot(snapshot.dir);
  }
}

/**
 * A whole-run runner adapted to the stage pipeline: the single-call seam that tests and embedders
 * inject. It runs once, then replays the stages it reported for each agent the pipeline asks for; a
 * stage the runner never reported is a failed stage, which is exactly what the verdict must see.
 * Production injects no runner and gets the real per-stage session.
 *
 * @param {(input: { assignment: string }) => Promise<{ reviewer?: object, stages?: object[] }>} runWhole
 * @returns {{ run: (agent: string, name: string, task: string) => Promise<{ result?: object, evidence: object }> }}
 */
function wholeRunAdapter(runWhole) {
  let pending = null;
  const call = task => {
    if (!pending) pending = Promise.resolve(runWhole({ assignment: task }));
    return pending;
  };
  return {
    async run(agent, name, task) {
      const outcome = await call(task);
      if (agent === 'reviewer-kit') {
        const reviewer = outcome?.reviewer;
        return { result: reviewer, evidence: evidenceFromResult(reviewer) };
      }
      // A whole-run seam runs once; it cannot perform a second pass over the report's claims. Say so
      // instead of replaying the original verifier result as if it had seen those claims.
      if (name === 'FindingRecheck') return { evidence: null };
      const evidence = (outcome?.stages ?? []).find(stage => stage.agent === agent)
        ?? { agent, lane: null, exitCode: 1, aborted: false, structuredStatus: null, data: null };
      return { evidence };
    },
  };
}

const attemptedModelsOf = diagnostic => [...new Set(
  (diagnostic?.attempts ?? [])
    .map(attempt => (attempt.provider && attempt.model ? `${attempt.provider}/${attempt.model}` : null))
    .filter(Boolean),
)].slice(0, 8);

function summarizeStages(stages, stageDiagnostics = new Map()) {
  return stages.map(stage => ({
    ...(stage.reused === true ? { reused: true } : {}),
    agent: stage.agent,
    lane: stage.lane ?? null,
    exitCode: stage.exitCode,
    aborted: stage.aborted,
    // A stage the host stopped at its deadline is not an ordinary abort: the record keeps the
    // flag and the deadline it hit, which is what the run record and `review-runs` report.
    timedOut: stage.timedOut === true,
    timeoutMs: typeof stage.timeoutMs === 'number' ? stage.timeoutMs : null,
    structuredStatus: stage.structuredStatus,
    role: stage.role,
    model: stage.model,
    durationMs: stage.durationMs ?? null,
    tokens: stage.tokens ?? null,
    requests: stage.requests ?? null,
    contextTokens: stage.contextTokens ?? null,
    counts: stageCounts(stage.data),
    providerError: stageDiagnostics.get(stage)?.error ?? null,
    attemptedModels: attemptedModelsOf(stageDiagnostics.get(stage)),
    fallbackChainLength: stageDiagnostics.get(stage)?.chainLength ?? null,
  }));
}

/**
 * The stage plan of one review: scout, one hunter per lane, the maintainability stage when the
 * deterministic analysis planned it, and the verifier — always for `full`, and for `spec-docs` only
 * when a hunter emitted a candidate.
 *
 * @param {{
 *   assignmentInput: object,
 *   dir: string,
 *   profile: 'full'|'spec-docs',
 *   lanes: string[],
 *   maintainability: { planned: boolean, policy: string, groups: number },
 *   analysis: { analysisPath?: string|null },
 * }} input
 * @returns {Array<object>}
 */
function planSteps({ assignmentInput, dir, profile, lanes, maintainability, analysis, duplicates = [], fileClasses, authorContext }) {
  const snapshotPaths = assignmentInput.context.snapshot.changedPaths;
  const facts = assignmentInput.fixRound ? [assignmentInput.evidence, assignmentInput.fixRound] : assignmentInput.evidence;
  const steps = [
    { id: SCOUT_STAGE, agent: SCOUT_AGENT, name: 'ContextScout', dependsOn: [], requiredPaths: snapshotPaths, facts, task: scoutTask(assignmentInput) },
  ];
  for (const lane of lanes) {
    steps.push({
      id: stageId(HUNTER_STAGE, lane),
      agent: HUNTER_AGENT,
      dependsOn: [SCOUT_STAGE], facts,
      name: `RiskHunter-${lane}`,
      task: evidence => hunterTask({
        input: assignmentInput,
        scout: evidence.get(SCOUT_STAGE)?.data ?? null,
        lane,
        authorContext: lane === 'correctness' || lane === 'content-risk' ? authorContext : null,
        budget: hunterBudget({
          changedPaths: snapshotPaths.length,
          consumers: hunterConsumers(evidence.get(SCOUT_STAGE)),
          reported: evidence.get(SCOUT_STAGE)?.data?.relevant_consumers?.length,
        }),
      }),
    });
  }
  if (maintainability.planned) {
    steps.push({
      id: MAINTAINABILITY_STAGE,
      dependsOn: [],
      agent: MAINTAINABILITY_AGENT,
      name: 'Maintainability',
      task: maintainabilityTask({
        snapshotDir: dir,
        candidatePath: analysis.analysisPath ?? path.join(dir, '.review', 'maintainability.json'),
        policy: maintainability.policy,
        profile,
        budget: Math.max(4, 2 * maintainability.groups),
      }),
    });
  }
  steps.push({
    id: VERIFIER_STAGE,
    agent: VERIFIER_AGENT,
    name: 'FindingVerifier',
    dependsOn: [SCOUT_STAGE, ...lanes.map(lane => stageId(HUNTER_STAGE, lane))], facts,
    when: evidence => verifierPlanned({
      profile,
      hasCandidate: laneResults(lanes, evidence).some(result => (result.data?.candidates ?? []).length > 0),
      objections: assignmentInput.objections.length,
      prior: assignmentInput.prior?.length ?? 0,
    }),
    questionsFor(evidence) {
      return verifierQuestions({ profile, hunters: laneResults(lanes, evidence), duplicates, fileClasses,
        testHarness: evidence.get(SCOUT_STAGE)?.data?.test_harness, prior: assignmentInput.prior, objections: assignmentInput.objections, authorContext });
    },
    matchesInputs(cached, evidence) {
      return JSON.stringify(cached.questions) === JSON.stringify(this.questionsFor(evidence));
    },
    task(evidence) {
      const scout = evidence.get(SCOUT_STAGE)?.data ?? null;
      this.sent = this.questionsFor(evidence);
      return verifierTask({ input: assignmentInput, scout, hunters: this.sent.hunters,
        coverageGaps: this.sent.coverageGaps, duplicates, profile, authorContext });
    },
  });
  return steps;
}

// Only a unique, snapshot-grounded answer can close an older issue. Other categories
// (coverage, evidence, maintainability) still need their own current blocking predicates.
async function checkedHistory(options) {
  const { input, previous, scope, env } = options;
  if (!previous || !Array.isArray(input)) return [];
  // A verifier's prose citation cannot substitute for a current measurement.
  const known = new Map(previous.blockers.filter(item => item.rule !== 'evidence').map(item => [item.id, item]));
  const checks = input.filter(item => known.has(item?.finding_id));
  const refs = new Map(checks.map(item => [item, /^([^:\r\n]+):([1-9]\d*)\b/u.exec(item.evidence)]));
  const paths = new Set([...refs.values()].filter(Boolean).map(match => match[1]));
  const counts = await snapshotLineCounts(scope, paths, env);
  return checks.flatMap(item => {
    const ref = refs.get(item);
    const old = known.get(item.finding_id);
    const grounded = !!ref && counts.get(ref[1]) >= Number(ref[2]) && (!old.paths?.length || old.paths.includes(ref[1]));
    if (item.status === 'still_present') return [{ ...item, grounded }];
    // Neither a citation nor an arbitrary status is a receipt.
    if (!['fixed', 'pre_existing', 'not_rechecked'].includes(item.status)) return [];
    return grounded && checks.filter(other => other.finding_id === item.finding_id).length === 1 ? [item] : [];
  });
}

/**
 * One entry per planned hunter lane, with whatever that lane reported.
 *
 * @param {string[]} lanes
 * @param {Map<string, object>} evidence
 * @returns {Array<{ lane: string, data: object|null }>}
 */
function laneResults(lanes, evidence) {
  return (Array.isArray(lanes) ? lanes : []).map(lane => ({
    lane,
    data: evidence.get(stageId(HUNTER_STAGE, lane))?.data ?? null,
  }));
}

// A matching journal key cannot repair a lost verdict marker or a corrupt objection answer.
async function replayMatches(stored, identity, objections, checkAnswers, fixScope, strictScout, previous) {
  const { response, verdict } = stored;
  if ((strictScout || stored.scoutHarness !== undefined) && !harnessKnown({ test_harness: stored.scoutHarness })) return false;
  const marker = readVerdictMarker(stored.text).verdict;
  const handoff = verdict.transition === 'FULL_REVIEW';
  if (!!fixScope !== (response?.fixRoundScope?.mode === 'fix') || (fixScope && verdict.pass)) return false;
  if (handoff !== (response?.fixRoundScope?.requiresFullReview === true) || handoff !== (verdict.blockKind === 'full-review-required')) return false;
  if (handoff && (!fixScope || response.blockers?.length || response.unresolved?.length
    || response.actions?.length !== 1 || response.actions[0] !== 'FULL_REVIEW')) return false;
  if (!marker || marker !== (handoff ? 'BLOCK' : verdict.markerVerdict)) return false;
  if (!identity.matches(response) || response.policyDigest !== POLICY_DIGEST
    || response.verdict !== verdict.verdict || verdict.pass !== (verdict.verdict === 'PASS')
    || !Array.isArray(response.actions) || !Array.isArray(response.blockers) || !Array.isArray(response.unresolved)
    || (verdict.pass && (response.blockers.length || response.unresolved.length))
    || !Array.isArray(response.objections) || response.objections.length !== objections.length || response.unexpectedAnswers?.length) return false;
  const decisions = [];
  for (const [i, row] of objections.entries()) {
    const saved = response.objections[i];
    if (saved?.id !== row.id || saved.hash !== row.hash || saved.findingId !== row.findingId
      || !Array.isArray(saved.answers) || saved.answers.length !== 1 || saved.answers[0]?.objection_id !== row.id) return false;
    decisions.push(saved.answers[0]);
  }
  const checked = await checkAnswers(decisions);
  const settlements = settlementAnswers({ previous, objections, validated: checked.validated });
  for (const row of response.history ?? []) {
    if (row.status === 'conflict' || (verdict.pass && row.status === 'still_present')) return false;
    const answers = settlements.filter(answer => answer.findingId === row.id);
    if (row.status === 'overturned' && !answers.some(answer => answer.status === 'overturned' && answer.receipt === row.evidence)) return false;
    if (answers.some(answer => answer.status === 'overturned') && row.status !== 'overturned') return false;
  }
  return checked.reasons.every(reason => !verdict.pass && reason.startsWith('OBJECTION_UPHELD:') && verdict.reasons?.includes(reason));
}

function evidenceSkipReason(run) {
  if (run.fix) return 'fix-round';
  if (run.evidenceOnly) return 'evidence-only';
  if (run.whole && run.evidenceStatus === 'valid') return 'whole-run';
  return ['failed', 'missing', 'waived', 'not-applicable'].includes(run.evidenceStatus) ? run.evidenceStatus : 'condition-false';
}

// Current runner work only. Never copy historical timings, lane names from a model,
// raw errors or task inputs into this projection, even for an older journal record.
function describeExecution(run) {
  const { lanes, verdict, journalStatus, evidenceCache, whole } = run;
  const hit = journalStatus === 'hit';
  const causes = Array.isArray(verdict.causes) ? verdict.causes : [];
  const causeKinds = [...new Set(causes.map(c => c?.kind).filter(kind => BLOCK_KINDS.includes(kind)))];
  const recheckId = 'finding-recheck';
  const ids = [EVIDENCE_STAGE, ...planStages({ lanes, maintainabilityPlanned: true }), VERIFIER_STAGE, SYNTHESIS_STAGE, recheckId];
  const stages = ids.map(id => {
    const row = { id, status: 'not-planned', reason: 'condition-false', durationMs: null, issues: [] };
    if (hit) return { ...row, status: 'not-started', reason: 'verdict-journal' };
    let result;
    if (id === EVIDENCE_STAGE) {
      if (!evidenceCache) return { ...row, reason: evidenceSkipReason(run) };
      result = run.evidenceStage;
      row.status = evidenceCache.hit ? 'reused' : 'fresh';
      row.reason = evidenceCache.journalHit ? 'stage-journal' : evidenceCache.hit ? 'evidence-cache' : 'cache-miss';
      if (!evidenceCache.journalHit) row.inputs = evidenceCache.key;
    } else if (id === SYNTHESIS_STAGE) {
      result = run.reviewer;
      row.status = whole ? 'unknown' : 'fresh';
      row.reason = whole ? 'whole-run' : 'synthesis';
      if (run.synthesis.evidence?.timedOut) row.issues.push('timeout');
      if (run.reviewerView?.yieldStatus !== 'success' || run.reviewerView.text == null) row.issues.push('yield-failed');
      else if (!verdict.markerVerdict) row.issues.push('invalid-marker');
    } else if (id === recheckId) {
      if (!run.recheckRequested) return row;
      if (whole) return { ...row, status: 'not-started', reason: 'whole-run' };
      result = run.recheck;
      row.status = 'fresh';
      row.reason = 'unconfirmed-claims';
    } else {
      const observed = run.diagnostics.get(id);
      if (!observed) return row;
      result = run.stageEvidenceById.get(id);
      row.status = run.reused.includes(id) ? 'reused' : whole ? 'unknown' : 'fresh';
      row.reason = journalStatus === 'off' ? 'journal-off' : observed.reason;
      row.inputs = observed.inputs;
      if (id.startsWith(`${HUNTER_STAGE}:`) && stageId(HUNTER_STAGE, result?.data?.lane) !== id) row.issues.push('lane-mismatch');
      if (id === VERIFIER_STAGE && run.objections) row.objections = run.objections;
    }
    if (row.status === 'fresh' && Number.isFinite(result?.durationMs) && result.durationMs >= 0) row.durationMs = result.durationMs;
    if (!result) row.issues.push('missing-result');
    else {
      if (result.timedOut && !row.issues.includes('timeout')) row.issues.push('timeout');
      if (result.aborted) row.issues.push('aborted');
      if (result.exitCode !== 0) row.issues.push(result.exitCode == null ? 'exit-unknown' : 'exit-failed');
      if (id !== SYNTHESIS_STAGE && result.structuredStatus !== 'valid') {
        row.issues.push(result.structuredStatus === 'incomplete' ? 'incomplete' : 'invalid-result');
      }
    }
    return row;
  });
  return {
    source: hit ? 'journal' : 'pipeline', journal: journalStatus, stages, causeKinds,
    reusedFacts: run.reusedFacts ?? 0, measurementIndexHit: evidenceCache?.indexHit ?? null,
    objectionIssues: run.objectionIssues ?? null,
  };
}

function reusedResult({ record, lanes, journal, ignoredStagedPaths, startedMs, now }) {
  const finishedMs = now();
  const reviewer = record?.reviewer ?? {};
  return {
    staged: true,
    diffHash: record?.diffHash ?? null,
    profile: record?.profile ?? null,
    lanes: Array.isArray(record?.lanes) ? record.lanes : [],
    changedPaths: Array.isArray(record?.changedPaths) ? record.changedPaths : [],
    patchBytes: record?.patchBytes ?? null,
    budget: record?.budget ?? null,
    fileClasses: [],
    provenance: record?.provenance ?? { role: null, model: null },
    fallback: record?.fallback ?? { applied: false, requested: null, chainLength: null, error: null },
    stages: Array.isArray(record?.stages) ? record.stages : [],
    journal,
    ignoredStagedPaths: Array.isArray(ignoredStagedPaths) ? ignoredStagedPaths : [],
    text: typeof record?.text === 'string' ? record.text : '',
    response: { ...record.response, execution: describeExecution({ lanes, verdict: record.verdict, journalStatus: 'hit' }) },
    receipts: record.response?.objections?.map(item => item.hash) ?? [],
    verdict: record?.verdict ?? { pass: false, verdict: 'BLOCK', reasons: ['journal verdict missing'] },
    maintainability: record?.maintainability ?? null,
    contract: record?.contract ?? null,
    evidenceReconciliation: record?.evidenceReconciliation ?? null,
    evidenceCache: record?.evidenceCache ? { ...record.evidenceCache, hit: true, source: 'verdict' } : null,
    pathBytes: Array.isArray(record?.pathBytes) ? record.pathBytes : [],
    mirrors: Array.isArray(record?.mirrors) ? record.mirrors : [],
    unreviewedPaths: Array.isArray(record?.unreviewedPaths) ? record.unreviewedPaths : [],
    runSummary: {
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - startedMs,
      reviewer: {
        durationMs: reviewer.durationMs ?? null,
        tokens: reviewer.tokens ?? null,
        requests: reviewer.requests ?? null,
        contextTokens: reviewer.contextTokens ?? null,
        sessionFile: reviewer.sessionFile ?? null,
        fallbackApplied: reviewer.fallbackApplied === true,
      },
      timings: { snapshotMs: 0, maintainabilityMs: 0, contractMs: 0, nativeTaskMs: 0, verdictMs: 0 },
    },
  };
}

/**
 * The maintainability summary carried into the event stream, the run record and the verdict.
 * Counters only: no report text, no file bodies.
 *
 * @param {{ policy: string, skipped: boolean, reason: string|null, analysis: object|null }} analysis
 */
function summarizeMaintainability({ policy, skipped, reason, analysis }) {
  if (skipped || !analysis) {
    return {
      policy,
      status: 'not-run',
      reason: reason ?? null,
      coverage: null,
      groups: 0,
      unparsed: 0,
      excluded: 0,
      belowSignal: 0,
      preVerdicts: null,
      truncated: false,
      planned: false,
    };
  }
  return {
    policy,
    status: analysis.status,
    reason: null,
    coverage: analysis.coverage,
    groups: Array.isArray(analysis.groups) ? analysis.groups.length : 0,
    unparsed: Array.isArray(analysis.unparsedFiles) ? analysis.unparsedFiles.length : 0,
    excluded: Array.isArray(analysis.excluded) ? analysis.excluded.length : 0,
    belowSignal: typeof analysis.belowSignal?.count === 'number' ? analysis.belowSignal.count : 0,
    delta: analysis.delta ?? null,
    preVerdicts: analysis.preVerdicts ?? null,
    truncated: analysis.scan?.truncated === true,
    planned: analysis.status === 'analyzed',
  };
}

/**
 * Attaches the cited assertion line (from the snapshot, bounded) to each evidence check that
 * names a test path and line inside the snapshot. Anything else leaves the check untouched.
 *
 * @param {string} snapshotDir
 * @param {Array<object>} checks
 * @returns {Promise<Array<object>>}
 */
/**
 * How many assertion sites the change adds or edits in its test files. A cheap, deterministic
 * count read from the snapshot, used only as the third review-unit metric; an unreadable or
 * deleted test contributes nothing rather than failing the review.
 *
 * @param {{ dir: string, paths: string[] }} input
 * @returns {Promise<number>}
 */
export async function countChangedAssertions({ dir, paths }) {
  let count = 0;
  for (const file of (Array.isArray(paths) ? paths : []).filter(candidate => isTestPath(candidate))) {
    try {
      count += countAssertionLines(await readFile(path.join(dir, file), 'utf8'));
    } catch {
      // A deleted test adds no assertion site.
    }
  }
  return count;
}

export async function attachAssertionLines(snapshotDir, checks) {
  const root = path.resolve(snapshotDir);
  const sources = new Map();
  const readSource = async relative => {
    if (!sources.has(relative)) {
      try { sources.set(relative, await readFile(path.resolve(root, relative), 'utf8')); }
      catch { sources.set(relative, null); }
    }
    return sources.get(relative);
  };
  return Promise.all((Array.isArray(checks) ? checks : []).map(async check => {
    const testPath = typeof check?.test_path === 'string' ? check.test_path.replaceAll('\\', '/') : '';
    const testLine = Number.isInteger(check?.test_line) ? check.test_line : 0;
    const internal = normalizeBehaviorKind(check?.behavior_kind ?? check?.behavior) === 'internal-test';
    if (!testPath || testLine < 1) {
      if (!internal || check?.verdict === 'not_proven') return check;
      const reason = 'internal-test assertion citation has no test path and line';
      return { ...check, verdict: 'not_proven', observed: reason, reason, assertion_trusted: false, assertion_problem: reason };
    }
    const resolved = path.resolve(root, testPath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return check;
    const text = await readSource(testPath);
    if (text === null) {
      if (!internal || check?.verdict === 'not_proven') return check;
      const reason = `internal-test assertion citation cannot read ${testPath}`;
      return { ...check, verdict: 'not_proven', observed: reason, reason, assertion_trusted: false, assertion_problem: reason };
    }
    const line = text.split(/\r?\n/)[testLine - 1];
    if (line === undefined) {
      if (!internal) return check;
      const reason = `assertion citation line ${testLine} is outside ${testPath}`;
      if (check.verdict !== 'not_proven') {
        return { ...check, verdict: 'not_proven', observed: reason, reason, assertion_trusted: false, assertion_problem: reason };
      }
      return { ...check, assertion_trusted: false, assertion_problem: reason };
    }
    const attached = {
      ...check,
      ...(internal ? { unit: canonicalMeasurementUnit(check.unit ?? '1', testPath) } : {}),
      assertion: line.trim().slice(0, 200),
    };
    if (!internal) return attached;
    const anchor = validateAssertionAnchor({
      scenario: check.scenario, valueType: check.value_type,
      source: text, testPath, testLine, testName: check.test_name, field: check.field, expected: check.expected,
    });
    if (anchor.ok) {
      return {
        ...attached,
        ...(internal && !check.test_name && anchor.test_name ? { test_name: anchor.test_name } : {}),
        assertion_trusted: true, assertion_problem: undefined,
      };
    }
    const problem = `assertion citation not verified: ${anchor.reason}`;
    if (check.verdict !== 'not_proven') {
      return {
        ...attached, verdict: 'not_proven', observed: anchor.reason, reason: problem,
        assertion_trusted: false, assertion_problem: anchor.reason,
      };
    }
    return { ...attached, assertion_trusted: false, assertion_problem: anchor.reason };
  }));
}

/**
 * Answers one question about an obligation the evidence stage raised this round: is it new, and
 * does it concern test bytes this delivery already reviewed? Only then is it advisory. A previous
 * tree that cannot be read, a git failure or an unknown identity keeps the obligation blocking —
 * the advisory path is a proof, never a default.
 *
 * @param {{ repo: string, env: object, evidenceResult: object, previous: object|null, scope: object,
 *   snapshot: object, onProgress: Function }} input
 * @returns {Promise<object>} the evidence, with late obligations moved out of `checks`
 */
/**
 * The difference between the last reviewed tree and the staged tree now, read from Git objects
 * only. Both sides are full trees, so the result contains only what changed since that round.
 *
 * @param {{ repo: string, env: object, fromTree: string, toTree: string }} input
 * @returns {Promise<{ paths: string[], diff: Buffer }>}
 */
async function fixDelta({ repo, env, fromTree, toTree }) {
  // Attributes are pinned to the staged tree, and textconv is off: the review reads Git objects,
  // never a working-tree driver.
  const frozen = { ...env, GIT_ATTR_SOURCE: toTree };
  const names = await runStagedGit(repo, frozen, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', fromTree, toTree]);
  const paths = names.toString('utf8').split('\0').filter(Boolean);
  if (!paths.length) return { paths, diff: Buffer.alloc(0) };
  const diff = await runStagedGit(repo, frozen, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', fromTree, toTree]);
  return { paths, diff };
}

export async function markLateObligations(options) {
  const { env, evidenceResult, previous, scope, snapshot, onProgress } = options;
  const checks = Array.isArray(evidenceResult?.checks) ? evidenceResult.checks : [];
  if (!previous || !checks.length) return evidenceResult;
  const tests = [...new Set(checks.map(check => check?.test_path).filter(file => typeof file === 'string' && file))];
  if (!tests.length) return evidenceResult;
  let changedBytes;
  try {
    const baseline = previous.evidenceBaseline?.treeOid ?? previous.treeOid;
    changedBytes = await runStagedGit(scope.repo, env, ['--literal-pathspecs', 'diff', '--name-only', '-z', '--no-renames', baseline, snapshot.treeOid, '--', ...tests]);
  } catch {
    return evidenceResult;
  }
  const changed = new Set(changedBytes.toString('utf8').split('\0').filter(Boolean));
  // The ledger keeps every identity the previous round assigned, including the
  // checks that passed then; a later contradiction of one of those is not new.
  const priorEntries = [...(previous.assertions?.entries ?? []), ...(previous.evidenceBaseline?.entries ?? [])];
  const priorIds = new Set([
    ...(previous.blockers ?? []), ...(previous.pendingRechecks ?? []), ...priorEntries,
  ].map(item => item?.id).filter(Boolean));
  // A check that was duplicated last round had a round-local id; if it appears
  // once now it gets a stable id that no `priorIds` entry can match, so the
  // identity itself has to be remembered as already known.
  const priorIdentities = new Set(priorEntries.map(entry => entry?.identity && JSON.stringify(entry.identity)).filter(Boolean));
  // A model can rephrase scenario/unit around the same literal assertion. The literal site plus
  // its measured field is the stable recheck key; once the delivery has seen it, a fresh paraphrase
  // is a recheck of that obligation, not a new advisory raised after review.
  const priorSites = new Set();
  for (const item of [...priorEntries, ...(previous.assertions?.pending ?? [])]) {
    const anchor = item?.anchor;
    const known = anchor?.known;
    const path = typeof anchor?.path === 'string' ? anchor.path.replaceAll('\\', '/') : '';
    if (!path || !anchor?.site || !known?.field) continue;
    priorSites.add([path, known.test_name ?? '', anchor.site, known.field].join('\u0000'));
  }
  const ledger = assertionLedger(evidenceResult, scope);
  const late = [];
  const kept = [];
  for (const [index, check] of checks.entries()) {
    const entry = ledger.entries[index];
    const id = entry?.id;
    // Only a stable identity can prove "this is a new obligation". An unstable
    // one (no identity, or one shared by duplicates) is re-labelled every round,
    // so treating it as new would make every ambiguous gap advisory forever.
    const identityKey = entry?.identity ? JSON.stringify(entry.identity) : null;
    const assertionKey = check?.assertion && check?.test_path && check?.field
      ? [String(check.test_path).replaceAll('\\', '/'), check.test_name ?? '', assertionSite(check.assertion) ?? '', check.field].join('\u0000')
      : null;
    const knownSite = assertionKey !== null && priorSites.has(assertionKey);
    const isNew = entry?.stable === true && !knownSite && !priorIds.has(id) && !(identityKey && priorIdentities.has(identityKey));
    // `git diff --name-only` prints forward slashes even on Windows, so the
    // check's path is normalized the way every other comparison normalizes it.
    const testPath = typeof check?.test_path === 'string' ? check.test_path.replaceAll('\\', '/') : '';
    const unchangedTest = testPath !== '' && !changed.has(testPath);
    if (check?.verdict !== 'ok' && isNew && unchangedTest) late.push({ ...check, id, late: true });
    else kept.push(check);
  }
  if (!late.length) return evidenceResult;
  const status = kept.some(check => check?.verdict === 'conflict') ? 'conflict'
    : kept.some(check => check?.verdict === 'not_proven') ? 'not_proven' : 'ok';
  onProgress(`review: evidence ${late.length} late obligation(s) on unchanged test bytes are advisory`);
  return { ...evidenceResult, checks: kept, late, status, ...(status === 'ok' ? { reason: undefined } : { reason: evidenceResult.reason }) };
}

/**
 * Every changed file of the snapshot with its staged bytes (base64, so binary files hash by their
 * real bytes) — the full staged surface the reconciliation cache key is taken over. A path with
 * no file in the snapshot (a staged deletion) still enters the key by name with an absent marker,
 * so two different deletion-only states never share a key.
 *
 * @param {string} snapshotDir
 * @param {string[]} changedPaths
 * @returns {Promise<Array<{ path: string, content: string }>>}
 */
export async function changedFiles(snapshotDir, changedPaths) {
  const paths = [...(Array.isArray(changedPaths) ? changedPaths : [])].sort();
  const files = [];
  for (const file of paths) {
    try {
      files.push({ path: file, content: (await readFile(path.join(snapshotDir, file))).toString('base64') });
    } catch {
      files.push({ path: file, content: '<absent>' });
    }
  }
  return files;
}

/**
 * The maintainability groups that are one shared contract, read from the snapshot. Test files are
 * re-tagged here: the file classifier upgrades an executable-looking test file, so the contract test
 * would never be recognised as one.
 *
 * @param {{ analysis: object, snapshotDir: string }} input
 * @returns {Promise<Set<string>>}
 */
async function centralizationGroups({ analysis, snapshotDir }) {
  const groups = Array.isArray(analysis?.groups) ? analysis.groups : [];
  if (groups.length === 0) return new Set();
  const { readFile } = await import('node:fs/promises');
  const modulePath = await import('node:path');
  const { exempt } = await centralizationGroupIds({
    groups,
    classOf: file => (isTestPath(file) ? 'test' : classifyFilePath(file)),
    readSource: async file => {
      try {
        return await readFile(modulePath.join(snapshotDir, file), 'utf8');
      } catch {
        return null;
      }
    },
  });
  return exempt;
}
