// Verdict over OMP's native task results. Pure: it reads the reviewer's final yield and the
// nested stage results OMP attaches to that yield. It never reads, sets or compares a model,
// role, effort or fallback: those belong to OMP and the owner's configuration.

import { formatDuration } from '../domain/review-run-summary.mjs';
import { readEnvironmentClaims } from '../domain/claim-ledger.mjs';
import { reconcileEvidenceCheck } from './evidence/manifest.mjs';
import { harnessKnown } from './stage-facts.mjs';
import { verifierAudit } from './verifier-questions.mjs';

export const PASS_MARKER = 'REVIEW_RESULT=PASS';
export const BLOCK_MARKER = 'REVIEW_RESULT=BLOCK';
export const SCOUT_AGENT = 'review-context-scout';
export const HUNTER_AGENT = 'review-risk-hunter';
export const VERIFIER_AGENT = 'review-finding-verifier';
export const MAINTAINABILITY_AGENT = 'review-maintainability';

/** The kinds of block, in the order a report names the dominant one. */
export const BLOCK_KINDS = Object.freeze([
  'infrastructure',
  'stage-missing',
  'stage-invalid',
  'evidence',
  'finding',
  'coverage',
  'maintainability',
]);

/**
 * The classes a result header carries, so a procedural failure never reads as a product defect:
 * `PASS` (no block), `FINDINGS` (a stage confirmed a defect in the change), `EVIDENCE_GAP` (the
 * measured evidence does not settle the behavior), `PROCEDURAL` (the host itself failed — a stage
 * died on its provider, no verdict marker, a stall — and the change was not judged).
 */
export const VERDICT_CLASSES = Object.freeze(['PASS', 'FINDINGS', 'EVIDENCE_GAP', 'PROCEDURAL']);

/**
 * The class of one evaluated review from the block kinds it accumulated.
 *
 * @param {{ pass: boolean, kinds: string[] }} input
 * @returns {'PASS'|'FINDINGS'|'EVIDENCE_GAP'|'PROCEDURAL'}
 */
export function classifyVerdict({ pass, kinds = [] }) {
  if (pass) return 'PASS';
  const present = new Set(kinds);
  if (present.has('infrastructure') || present.has('stage-missing')) return 'PROCEDURAL';
  if (present.has('finding') || present.has('coverage') || present.has('maintainability')) return 'FINDINGS';
  if (present.has('evidence')) return 'EVIDENCE_GAP';
  return 'PROCEDURAL';
}

/**
 * The first kind present wins. Infrastructure and missing stages outrank a finding because the
 * evidence behind that finding is then incomplete; a confirmed finding outranks coverage and
 * maintainability, which are narrower product risks.
 */
function dominantBlockKind(kinds) {
  return BLOCK_KINDS.find(kind => kinds.includes(kind)) ?? null;
}

/**
 * Reads the single verdict marker of a reviewer's Markdown. The marker must be the only line
 * that starts with `REVIEW_RESULT=`, it must be exactly `PASS` or `BLOCK`, and it must be the
 * last non-empty line, so a marker quoted inside the report never counts.
 *
 * @param {string} text
 * @returns {{ verdict: 'PASS'|'BLOCK'|null, reason: string|null }}
 */
export function readVerdictMarker(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(line => line.trim());
  const nonEmpty = lines.filter(line => line.length > 0);
  const markers = nonEmpty.filter(line => line.startsWith('REVIEW_RESULT='));
  if (markers.length !== 1) return { verdict: null, reason: `reviewer verdict markers: ${markers.length} (expected 1)` };
  const [marker] = markers;
  if (marker !== PASS_MARKER && marker !== BLOCK_MARKER) return { verdict: null, reason: 'reviewer verdict marker is not PASS or BLOCK' };
  if (nonEmpty[nonEmpty.length - 1] !== marker) return { verdict: null, reason: 'reviewer verdict marker is not the last line' };
  return { verdict: marker === PASS_MARKER ? 'PASS' : 'BLOCK', reason: null };
}

/** A stage counts as evidence only when OMP completed it with a valid structured result. */
export function stageCompleted(stage) {
  return stage.exitCode === 0 && stage.aborted !== true && stage.structuredStatus === 'valid';
}

/**
 * Whether one verifier-confirmed coverage gap may block the commit. The gate never demands a
 * test for code that its own file class exempts, for a file class no runnable harness can
 * execute, or for a gap whose impact was not proven. A gap that omits the new fields keeps the
 * legacy fail-closed behavior: an omitted severity is treated as blocking.
 *
 * @param {object} gap
 * @param {{ harnessAbsent?: boolean, fileClasses?: Map<string, string> }} [context]
 * @returns {boolean}
 */
export function coverageGapBlocks(gap, { harnessAbsent = false, fileClasses = new Map() } = {}) {
  if (!gap || typeof gap !== 'object') return true;
  if (harnessAbsent) return false;
  if (gap.severity === 'advisory') return false;
  if (gap.test_harness === 'absent') return false;
  const fromManifest = fileClasses.get(normalizePath(gap.file_path));
  const declaredClass = fromManifest ?? (typeof gap.file_class === 'string' ? gap.file_class : undefined);
  if (declaredClass === 'test') return false;
  if (gap.severity === 'blocking') return hasText(gap.impact);
  return true;
}

function normalizePath(filePath) {
  return typeof filePath === 'string' ? filePath.replace(/\\/g, '/') : '';
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * A lane identifier folded for comparison: trimmed and lower-cased. Anything that is not a string
 * names no lane, which is different from naming an unexpected one.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizeLane(value) {
  if (typeof value !== 'string') return null;
  const lane = value.trim().toLowerCase();
  return lane.length > 0 ? lane : null;
}

function classIndex(fileClasses) {
  const index = new Map();
  for (const entry of Array.isArray(fileClasses) ? fileClasses : []) {
    if (!entry || typeof entry.path !== 'string') continue;
    index.set(normalizePath(entry.path), entry.fileClass);
  }
  return index;
}

/**
 * Whether one maintainability candidate may stop the commit. Blocking needs all four machine
 * fields at once: a confirmed decision, a stated maintenance cost, priority `P2`, and not being a
 * pure forwarder. Text in the report never contributes.
 *
 * @param {object} candidate
 * @returns {boolean}
 */
export function maintainabilityBlocks(candidate, { centralization = new Set() } = {}) {
  if (!candidate || typeof candidate !== 'object') return false;
  const id = candidate.candidate_id ?? candidate.groupId ?? candidate.id;
  // A group that is one shared contract with its consumers and its test is the shape of a single
  // definition, not a duplicated design: it is centralisation, and the policy exempts it.
  if (id && centralization.has(id)) return false;
  if (candidate.decision !== 'confirmed') return false;
  if (candidate.forwarding_only === true) return false;
  if (candidate.priority !== 'P2') return false;
  return hasText(candidate.stated_cost);
}

/**
 * What the completed stages themselves confirmed. A hunter candidate is a lead, not evidence: only
 * the verifier's confirmation, a blocking coverage gap under the same rules the PASS gate applies,
 * and a maintainability item the policy lets block, count. Nothing here decides the verdict; it
 * decides which reason a BLOCK carries, so a block no stage supported cannot read as a finding.
 */
function confirmedFindingCount(stage, candidateIds, details) {
  const before = details.length;
  // The verifier's published vocabulary has two confirming dispositions; the gate must read the
  // same two the host reads, or a confirmed defect is reported as unsupported narration. A
  // disposition settles a *candidate*: the verifier also dispositions coverage gaps, and a
  // confirmed gap is not a finding that a PASS contradicts.
  // A re-verification answers the claims the host sent it (`report-N`), so every confirming
  // disposition there is evidence about a claim. A normal verifier also dispositions coverage gaps,
  // and a confirmed gap is not a finding that a PASS contradicts.
  const confirmedDecisions = Array.isArray(stage.data?.decisions)
    ? stage.data.decisions.filter(decision => (stage.recheck === true || candidateIds.has(String(decision?.candidate_id ?? '')))
      && ['confirmed', 'still_present'].includes(String(decision?.disposition ?? '')))
    : [];
  const ids = new Set();
  for (const item of Array.isArray(stage.data?.confirmed_findings) ? stage.data.confirmed_findings : []) {
    details.push({ rule: 'finding', item: item ?? {}, source: stage.agent });
    ids.add(item?.candidate_id);
  }
  for (const item of confirmedDecisions) {
    if (!ids.has(item.candidate_id)) details.push({ rule: 'finding', item, source: stage.agent });
  }
  return details.length - before;
}

/**
 * The candidate ids the hunters emitted. A verifier decision settles the candidate it names; a
 * decision about a coverage gap is not a finding.
 *
 * @param {Array<object>} stages
 * @returns {Set<string>}
 */
function hunterCandidateIds(stages, reuseCandidateIds) {
  // The reuse leads are candidates too, and the host, not the verifier, owns their ids. A journaled
  // verifier stage carries the ids it actually saw (`candidateIds`), so a resumed review interprets
  // its decisions against that list even when the recomputed scan truncated or changed order.
  const ids = new Set(Array.isArray(reuseCandidateIds) ? reuseCandidateIds : []);
  for (const stage of Array.isArray(stages) ? stages : []) {
    for (const id of Array.isArray(stage?.candidateIds) ? stage.candidateIds : []) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
    if (stage?.agent !== HUNTER_AGENT) continue;
    for (const candidate of Array.isArray(stage.data?.candidates) ? stage.data.candidates : []) {
      if (typeof candidate?.candidate_id === 'string' && candidate.candidate_id.length > 0) ids.add(candidate.candidate_id);
    }
  }
  return ids;
}

function confirmedStageEvidence({ verifiers, scouts, fileClasses, maintainabilitySummary, maintainabilityStages, maintainabilityCentralization, candidateIds }) {
  const details = [];
  const confirmedFindings = verifiers.reduce((count, stage) => count + confirmedFindingCount(stage, candidateIds, details), 0);
  const harnessAbsent = !scouts.length || !scouts.every(stage => harnessKnown(stage.data) && stage.data.test_harness === 'present');
  const classes = classIndex(fileClasses);
  const confirmedGaps = verifiers.flatMap(stage => (Array.isArray(stage.data?.confirmed_coverage_gaps)
    ? stage.data.confirmed_coverage_gaps
    : []));
  const gaps = confirmedGaps.filter(gap => coverageGapBlocks(gap, { harnessAbsent, fileClasses: classes }));
  const blockingGaps = gaps.length;
  for (const item of gaps) details.push({ rule: 'coverage', item, source: VERIFIER_AGENT });
  const maintenance = maintainabilitySummary && maintainabilitySummary.policy === 'block'
    ? maintainabilityStages
      .flatMap(stage => (Array.isArray(stage.data?.candidates) ? stage.data.candidates : []))
      .filter(candidate => maintainabilityBlocks(candidate, { centralization: maintainabilityCentralization }))
    : [];
  for (const item of maintenance) {
    const observations = maintainabilityStages.flatMap(stage => stage.data?.observed ?? []);
    const paths = observations.filter(entry => entry.candidate_id === item.candidate_id).map(entry => entry.path);
    details.push({ rule: 'maintainability', item, paths, source: MAINTAINABILITY_AGENT });
  }
  const unknown = !scouts.length || scouts.some(stage => !harnessKnown(stage.data)) || new Set(scouts.map(stage => stage.data.test_harness)).size > 1;
  const conditional = confirmedGaps.filter(gap => unknown && coverageGapBlocks(gap, { fileClasses: classes }));
  const advisories = confirmedGaps.filter(gap => gap && !gaps.includes(gap) && !conditional.includes(gap));
  return { confirmedFindings, blockingGaps, blockingMaintainability: maintenance.length, details, conditional, advisories };
}

// A sentence that reports the absence of findings is not a finding: it names what the section does
// not contain, and it must not turn a clean PASS into a block or a recheck. A bullet that cites a
// file or a line is a finding whatever it says about absence, so the two tests are read together.
const ABSENT_FINDING = /^(?:no|none|nothing|zero)\b[^:]{0,60}\b(?:findings?|issues?|defects?|problems?)\b/i;
const FINDING_SIGNAL = /\.(?:mjs|js|ts|tsx|jsx|py|go|rb|java|cs|rs|php|md|json|ya?ml|html?|css)\b|:\d+/i;
const absentFinding = key => ABSENT_FINDING.test(key) && !FINDING_SIGNAL.test(key);

const EMPTY_FINDING = new Set(['none', 'none required', 'no findings', 'n/a', '-', '—', '–', 'нет', 'нет находок']);

/**
 * The bullets the report itself states under `### Confirmed findings`. A bullet with a P1/P2
 * priority is a structured finding; any other non-empty bullet still claims a finding, which is
 * what lets the verdict name a report that contradicts the stages instead of repeating it.
 * @param {string|null|undefined} text
 * @returns {{ bullets: number, structured: number, items: string[] }}
 */
export function reportFindings(text) {
  if (typeof text !== 'string') return { bullets: 0, structured: 0, items: [] };
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => /^#{2,3}\s+confirmed findings\s*$/i.test(line.trim()));
  if (start === -1) return { bullets: 0, structured: 0, items: [] };
  const section = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{2,3}\s+\S/.test(line)) break;
    section.push(line);
  }
  // A finding is one entry at the shallowest marker depth of the section: the report writes a
  // finding as a bullet or a numbered item and its eight fields as indented sub-bullets, so a
  // nested field line is never a claim of its own. A section indented as a whole still reads.
  const markers = section
    .map(line => /^(\s*)(?:[-*]|\d+[.)])\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map(match => ({ indent: match[1].length, text: match[2] }));
  if (markers.length === 0) return { bullets: 0, structured: 0, items: [] };
  const depth = Math.min(...markers.map(marker => marker.indent));
  const items = [];
  for (const marker of markers) {
    if (marker.indent !== depth) continue;
    const plain = marker.text.replace(/[*_`]/g, '').trim();
    const key = plain.replace(/[.;:,]+$/, '').trim().toLowerCase();
    if (key.length === 0 || EMPTY_FINDING.has(key) || absentFinding(key)) continue;
    items.push(plain);
  }
  return { bullets: items.length, structured: items.filter(item => /\bP[12]\b/.test(item)).length, items };
}

/**
 * @param {{
 *   reviewer: { exitCode: number|null, aborted: boolean, yieldStatus: string|null, text: string } | undefined,
 *   stages: Array<{ agent: string|null, exitCode: number|null, aborted: boolean, structuredStatus: string|null, data: object|null }>,
 *   profile: 'full'|'spec-docs',
 *   lanes: string[],
 *   fileClasses?: Array<{ path: string, fileClass: string }>,
 *   planned?: string[],
 *   maintainability?: { policy: 'off'|'advisory'|'block', status: string|null, coverage: string|null, planned: boolean }|null,
 *   recheck?: { verdict: 'confirmed'|'rejected'|'unsettled'|'failed', findings: number, confirmed?: number }|null,
 * }} input
 * @returns {{ pass: boolean, verdict: 'PASS'|'BLOCK', reasons: string[], notes: string[], recheckNeeded: boolean, blockKind: string|null, markerVerdict: 'PASS'|'BLOCK'|null }}
 *
 * `recheck` is the host's report of a stage it ran over the report's own claims; the function never
 * invents one. A `rejected` recheck may pass the review only when every claim was decided, and the
 * recheck stage itself is excluded from the mandatory-stage checks by its `recheck` marker.
 */
export function evidenceReasons(evidence, required = false) {
  if (!evidence) return required ? ['evidence required: no evidence manifest and no owner waiver in the base revision'] : [];
  const status = evidence.status;
  // A base-revision waiver permits the review without the evidence stage; the report records it.
  // An unborn HEAD is the only state that cannot carry evidence, so it never blocks.
  if (status === 'waived' || status === 'not-applicable') return [];
  if (status === 'missing') return [`evidence required: ${String(evidence.reason ?? 'evidence manifest missing at HEAD')}`];
  if (status === 'failed') {
    return [`evidence reconciliation not proven: ${String(evidence.reason ?? 'no reason recorded')}`];
  }
  const checks = Array.isArray(evidence.checks) ? evidence.checks : [];
  if (!['ok', 'conflict', 'not_proven'].includes(status)) return [`evidence status ${String(status ?? 'missing')}`];
  if (checks.some(check => !hasText(check?.id))) return ['evidence check without a stable evidence id'];
  // Recheck claims of agreement and contradiction against the base index. Only the host filter
  // may promote a gap before synthesis; a gap still present at the gate is always blocking.
  const sections = Array.isArray(evidence.sections) ? evidence.sections : [];
  const counted = checks.map(check => check.verdict === 'not_proven' ? check : reconcileEvidenceCheck(check, { sections }))
    .filter(check => check.verdict !== 'ok');
  const idsFor = verdict => [...new Set(counted
    .filter(check => check?.verdict === verdict)
    .map(check => String(check?.id ?? '').trim())
    .filter(Boolean))];
  const conflicts = idsFor('conflict');
  const notProven = idsFor('not_proven');
  if (conflicts.length > 0) {
    const reason = `evidence contradicted: ${conflicts.join(', ')}`;
    return [notProven.length > 0 ? `${reason}; not proven: ${notProven.join(', ')}` : reason];
  }
  if (notProven.length > 0) return [`evidence not proven: ${notProven.join(', ')}`];
  if (status === 'conflict') return ['evidence conflict without a stable evidence id'];
  if (status === 'not_proven') return [`evidence reconciliation not proven: ${String(evidence.reason ?? 'no reason recorded')}`];
  if (checks.length > 0 && counted.length === 0) return [];
  if (Array.isArray(evidence.suppressed) && evidence.suppressed.length > 0) return [];
  // Every remaining gap was raised late, on test bytes this delivery already
  // reviewed. Those are advisory notes; refusing to answer would block on nothing.
  if (Array.isArray(evidence.late) && evidence.late.length > 0) return [];
  return ['evidence reconciliation returned no checks'];
}

export function evaluateReview({ reviewer, stages, profile, lanes, fileClasses = [], planned = [], maintainability = null, contract = null, evidenceReconciliation = null, evidenceRequired = false, stagedEvidencePaths = [], evidenceCitationReasons = [], maintainabilityCentralization = new Set(), reuseCandidateIds = [], recheck = null, objectionReasons = [], questions = null, requireAnswers = false }) {
  const reasons = [];
  const notes = [];
  const kinds = [];
  const add = (kind, reason) => {
    reasons.push(reason);
    kinds.push(kind);
  };
  if (stagedEvidencePaths.length > 0) add('evidence', `evidence files are staged: ${stagedEvidencePaths.join(', ')}; evidence must be committed in an owner-approved base commit`);
  for (const reason of objectionReasons) add(reason.startsWith('OBJECTION_UPHELD:') ? 'finding' : 'stage-invalid', reason);
  for (const reason of evidenceCitationReasons) add('evidence', reason);
  if (!reviewer) {
    add('infrastructure', 'reviewer task result missing');
  } else {
    if (reviewer.aborted) add('infrastructure', 'reviewer task aborted');
    if (reviewer.exitCode !== 0) add('infrastructure', `reviewer task exit ${reviewer.exitCode}`);
    if (reviewer.yieldStatus !== 'success') add('infrastructure', `reviewer yield ${reviewer.yieldStatus ?? 'missing'}`);
  }

  const marker = reviewer?.text == null
    ? { verdict: null, reason: null }
    : readVerdictMarker(reviewer.text);
  if (reviewer && reviewer.text == null) {
    const payload = Array.isArray(reviewer.yieldPayload) && reviewer.yieldPayload.length > 0 ? ` (payload: ${reviewer.yieldPayload.join(', ')})` : '';
    add('infrastructure', `reviewer yield carries no Markdown report${payload}`);
  }
  if (marker.reason) add('stage-invalid', marker.reason);

  // A re-verification is evidence about the report, never a substitute for a planned stage: it is
  // excluded from the mandatory-stage checks and still feeds the confirmed-evidence calculation.
  const completed = agent => stages.filter(stage => stage.recheck !== true && stage.agent === agent && stageCompleted(stage));
  const scouts = completed(SCOUT_AGENT);
  if (scouts.length < 1) add('stage-missing', `no completed stage evidence for ${SCOUT_AGENT}`);
  if (scouts.some(({ data }) => (data?.completion || Object.hasOwn(data ?? {}, 'test_harness')) && !harnessKnown(data))
    || new Set(scouts.map(stage => stage.data?.test_harness)).size > 1) add('stage-invalid', 'Scout: missing, invalid or conflicting test_harness');

  const hunters = completed(HUNTER_AGENT);
  // A lane is an identifier, not a sentence: case and surrounding spaces must not decide whether a
  // hunter that ran counts as evidence. A stage that reported no lane at all still cannot satisfy a
  // planned lane, and the reason then names what did arrive so the next occurrence is diagnosable.
  const coveredLanes = new Set(hunters.map(stage => normalizeLane(stage.data?.lane)).filter(lane => lane !== null));
  const observedLanes = [...coveredLanes].sort();
  const missingLanes = lanes.filter(lane => !coveredLanes.has(normalizeLane(lane)));
  if (missingLanes.length > 0) {
    const observed = observedLanes.length > 0 ? ` (observed: ${observedLanes.join(', ')})` : ' (observed: none)';
    add('stage-missing', `no completed ${HUNTER_AGENT} task for planned lane(s): ${missingLanes.join(', ')}${observed}`);
  }

  const verifiers = completed(VERIFIER_AGENT);
  const audit = questions && verifierAudit(questions, verifiers[0]?.data ?? {});
  // Missing answers are diagnostic. An explicit confirmation must not disappear
  // when two producers used a bare ID that the host had to disambiguate.
  if (audit && Array.isArray(verifiers[0]?.data?.decisions)) for (const decision of verifiers[0].data.decisions) {
    if (['confirmed', 'still_present'].includes(decision?.disposition) && questions.items.some(item =>
      item.kind === 'candidate' && item.nativeId === decision.candidate_id && item.id !== item.nativeId)) {
      add('stage-invalid', `ambiguous confirmation: ${decision.candidate_id}`);
    }
  }
  if (requireAnswers && audit) for (const issue of audit.issues) add('stage-invalid', issue);
  const verifierEvidence = stages.filter(stage => stage.agent === VERIFIER_AGENT && stageCompleted(stage));
  if (profile === 'full' && verifiers.length < 1) add('stage-missing', `no completed stage evidence for ${VERIFIER_AGENT}`);

  // A stage the host stopped at its deadline did not answer: the reason says so, because a stall
  // of the review is not a finding about the change and must never read as one.
  for (const stage of stages.filter(entry => entry?.timedOut === true)) {
    add('infrastructure', `${stage.agent ?? 'review'} stage did not finish within ${formatDuration(Number(stage.timeoutMs) || 0)} and was stopped`);
  }

  if (Array.isArray(planned) && planned.length > 0) {
    const missing = planned.filter(name => completed(name).length === 0);
    if (missing.length > 0) add('stage-missing', `no completed stage evidence for planned agent(s): ${missing.join(', ')}`);
  }

  const maintainabilitySummary = maintainability && typeof maintainability === 'object' ? maintainability : null;
  const maintainabilityStages = completed(MAINTAINABILITY_AGENT);
  if (maintainabilitySummary && maintainabilitySummary.policy !== 'off') {
    if (maintainabilitySummary.status === 'failed') add('maintainability', 'maintainability analysis failed');
    if (maintainabilitySummary.planned === true && maintainabilityStages.length === 0) {
      add('stage-missing', `no completed stage evidence for ${MAINTAINABILITY_AGENT}`);
    }
  }

  const evidence = confirmedStageEvidence({
    verifiers: verifierEvidence,
    candidateIds: questions ? new Set(questions.candidateIds) : hunterCandidateIds(stages, reuseCandidateIds),
    scouts,
    fileClasses,
    maintainabilitySummary,
    maintainabilityStages,
    maintainabilityCentralization,
  });
  const findings = reportFindings(reviewer?.text);
  // An environment claim is not evidence. Without a probe with its output it is recorded as unknown
  // and can never become a finding or a blocking reason; the header and the notes then say so.
  for (const diagnostic of readEnvironmentClaims(reviewer?.text).diagnostics) {
    notes.push(`${diagnostic} - recorded as unknown; it cannot block`);
  }
  const recheckState = recheck && typeof recheck === 'object' ? recheck : null;
  // A PASS may not stand against the stages' own confirmed results.
  if (marker.verdict === 'PASS') {
    if (evidence.confirmedFindings > 0) add('finding', `verifier confirmed ${evidence.confirmedFindings} finding(s) but the reviewer passed`);
    if (evidence.blockingGaps > 0) {
      add('coverage', `verifier confirmed ${evidence.blockingGaps} blocking coverage gap(s) with a test harness but the reviewer passed`);
    }
    if (evidence.blockingMaintainability > 0) {
      add('maintainability', `${MAINTAINABILITY_AGENT} confirmed ${evidence.blockingMaintainability} maintainability item(s) with a stated cost but the reviewer passed`);
    }
    if (findings.structured > 0) {
      add('finding', `report lists ${findings.structured} finding(s) with a priority but the reviewer passed`);
    }
  }

  const reasonsBeforeBlock = reasons.length;
  if (marker.verdict === 'BLOCK') {
    const stageConfirmed = evidence.confirmedFindings + evidence.blockingGaps + evidence.blockingMaintainability;
    if (stageConfirmed > 0) {
      add('finding', 'reviewer verdict BLOCK');
      if (recheckState?.verdict === 'confirmed') {
        add('finding', `re-verification confirmed ${recheckState.confirmed ?? 0} finding(s) the report raised`);
      }
    } else if (recheckState?.verdict === 'rejected') {
      // The narrator named findings no stage confirmed, and a verifier was asked to settle exactly
      // those claims against the snapshot and rejected them. The evidence is complete and the
      // contradiction was adjudicated, so the block is the report's, not the change's.
      notes.push(`re-verification rejected ${recheckState.findings ?? 0} finding(s) the report raised; the stages confirmed none`);
    } else if (recheckState?.verdict === 'failed') {
      add('stage-invalid', 'reviewer verdict BLOCK without stage confirmation');
      add('stage-invalid', 're-verification did not settle the finding(s) the report raised');
    } else if (recheckState?.verdict === 'unsettled') {
      add('stage-invalid', 'reviewer verdict BLOCK without stage confirmation');
      add('stage-invalid', 're-verification left the finding(s) the report raised unproven');
    } else {
      // Fail-closed is unchanged: the commit is still blocked. The reason says what actually
      // happened, so a block no stage supported cannot be read as a defect of the change.
      add('stage-invalid', 'reviewer verdict BLOCK without stage confirmation');
      if (findings.bullets > 0) {
        add('stage-invalid', `report lists ${findings.bullets} confirmed finding(s) that no stage confirmed`);
      }
    }
  }
  const reasonsAddedByBlock = reasons.length - reasonsBeforeBlock;
  // A producer/consumer pair is settled by calling it: the reader either accepts the record the
  // writer produces or throws. That answer needs no model and no interpretation.
  const contractSummary = contract && typeof contract === 'object' ? contract : null;
  if (contractSummary && contractSummary.policy !== 'off') {
    if (contractSummary.status === 'failed') add('infrastructure', `contract analysis failed: ${contractSummary.note ?? 'no reason recorded'}`);
    if (contractSummary.status === 'contract-violated' && contractSummary.policy === 'block') {
      for (const rejection of contractSummary.rejected ?? []) {
        add('finding', `contract violated: ${rejection.file} ${rejection.writer} produces a record ${rejection.reader} rejects (${rejection.error})`);
      }
    }
  }
  for (const reason of evidenceReasons(evidenceReconciliation, evidenceRequired)) {
    add(evidenceReconciliation?.incomplete ? 'stage-invalid' : 'evidence', reason);
  }
  // Only an unrelated check is suppressed. A relevant gap names the missing measurement.
  {
    const noted = new Set();
    const noteOnce = text => { if (!noted.has(text)) { noted.add(text); notes.push(text); } };
    for (const check of Array.isArray(evidenceReconciliation?.suppressed) ? evidenceReconciliation.suppressed : []) {
      const id = String(check?.id ?? '').trim() || '?';
      noteOnce(`evidence ${id} suppressed: ${String(check?.suppression ?? 'not blocking').replace(/\s+/g, ' ').trim()}`);
    }
    const sections = Array.isArray(evidenceReconciliation?.sections) ? evidenceReconciliation.sections : [];
    for (const raw of Array.isArray(evidenceReconciliation?.checks) ? evidenceReconciliation.checks : []) {
      const check = raw?.verdict === 'not_proven' ? raw : reconcileEvidenceCheck(raw, { sections });
      if (check.verdict !== 'not_proven') continue;
      const id = String(check.id ?? '').trim() || '?';
      const sentence = String(check.reason ?? '').split(/(?<=[.!?])\s+/)[0].replace(/\s+/g, ' ').trim().slice(0, 200);
      noteOnce(`evidence ${id} not proven: ${sentence || 'no base measurement covers this check'}`);
    }
    // An obligation the model raised after the author already worked on identical
    // test bytes is listed, never silently dropped and never blocking by itself.
    for (const raw of Array.isArray(evidenceReconciliation?.late) ? evidenceReconciliation.late : []) {
      const id = String(raw?.id ?? '').trim() || '?';
      const sentence = String(raw?.reason ?? '').split(/(?<=[.!?])\s+/)[0].replace(/\s+/g, ' ').trim().slice(0, 160);
      noteOnce(`evidence ${id} late (advisory, test bytes unchanged): ${sentence || 'raised after this test was already reviewed'}`);
    }
  }
  const recheckNeeded = recheckState === null
    && marker.verdict === 'BLOCK'
    && evidence.confirmedFindings + evidence.blockingGaps + evidence.blockingMaintainability === 0
    && findings.bullets > 0
    // A second verifier pass cannot remove any other blocker, so it is spent only when the report's
    // contradiction is the one thing keeping the commit refused.
    && reasons.length === reasonsAddedByBlock;
  const adjudicated = marker.verdict === 'BLOCK' && recheckState?.verdict === 'rejected';
  const pass = reasons.length === 0 && (marker.verdict === 'PASS' || adjudicated);
  const blockKind = pass ? null : dominantBlockKind(kinds);
  const verdictClass = classifyVerdict({ pass, kinds: pass ? [] : kinds });
  const causes = reasons.map((reason, i) => ({ kind: kinds[i], reason }));
  const unsupportedCleanBlock = marker.verdict === 'BLOCK' && reasonsBeforeBlock === 0 && reasons.length === 1
    && !recheckState && !findings.bullets && !findings.structured && !evidence.details.length && kinds[0] === 'stage-invalid';
  return { pass, verdict: pass ? 'PASS' : 'BLOCK', reasons, notes, recheckNeeded, blockKind, markerVerdict: marker.verdict, verdictClass, causes, confirmed: evidence.details,
    ...(audit ? { verification: audit } : {}),
    ...(evidence.conditional.length ? { conditional: evidence.conditional } : {}),
    ...(evidence.advisories.length ? { advisories: evidence.advisories } : {}),
    ...(unsupportedCleanBlock ? { unsupportedCleanBlock } : {}) };
}

function listLength(value) {
  return Array.isArray(value) ? value.length : 0;
}
