// Public rule IDs tie the author checklist, stage assignments and repair advice to the same gates.
// This catalog describes requirements; only the host can settle them.
import { createHash } from 'node:crypto';
import { assessDiff, BUDGET_REASONS, readDiffBudget, suggestSplit } from './diff-budget.mjs';

export const RULES = {
  evidence: { stage: 'Evidence', inputs: ['HEAD:manifest', 'staged:manifest', 'record_id', 'scenario', 'field', 'value_type', 'unit', 'expected', 'test_path'], blocks: 'Missing, invalid, unrelated or contradictory required measurement; staged external service evidence or invalid staged evidence.', dispute: 'Cite the same observation and a reachable assertion, or prove that the check is unrelated.', action: 'ADD_EVIDENCE', requires: 'A matching measured record. Internal/deployment may come from a valid staged manifest/records pair with provenance staged; external service observations must come from base. Internal: test, outcome and assertions; deployment: fake execution and effect; external: live observation of the service.', closes: 'Cite a measurement of the same field and scenario or commit missing measurements first.', exception: 'Evidence-only bootstrap, unborn HEAD or valid base owner waiver.' },
  context: { stage: 'Author', inputs: ['HEAD', 'tree', 'intent', 'delivery'], blocks: 'A nonempty change has no valid, explicitly submitted request for this snapshot.', action: 'SUBMIT_CONTEXT', requires: 'Explicit intent and delivery for this exact HEAD and index.', closes: 'Submit the prepared request; evidence_ids must identify base sections.' },
  budget: { stage: 'Author', inputs: ['changedPaths', 'patchBytes', 'limits'], blocks: 'Invalid budget or either configured limit exceeded.', action: 'SPLIT_CHANGE', requires: 'The prepared diff must fit both configured limits.', closes: 'Stage a coherent slice including its consumers and tests.' },
  finding: { stage: 'Verifier', inputs: ['candidates', 'callers', 'diff'], blocks: 'A verified P1/P2 or a blocking contract failure.', dispute: 'Cite the caller, invariant or counterexample that makes the trigger impossible.', action: 'FIX_CODE', requires: 'A reachable trigger, expected and actual behavior, location and concrete harm.', closes: 'Fix and test the failing scenario or dispute it with contrary evidence.' },
  coverage: { stage: 'Scout', inputs: ['file_class', 'test_harness', 'behavior', 'required_tests', 'impact'], blocks: 'A verifier-confirmed blocking gap on a non-test path with a harness and concrete harm.', dispute: 'Show the existing failing-if-reverted test or an exemption.', action: 'ADD_TEST', requires: 'Map changed branches, defaults, errors and boundaries to a runnable test at the caller.', closes: 'Show a test that fails if the behavior is reverted.', exception: 'No blocking gap without runnable harness and concrete impact.' },
  maintainability: { stage: 'Maintainability', inputs: ['baseTree', 'groups', 'delta', 'policy'], blocks: 'Under block policy: confirmed non-exempt P2 with a stated cost.', dispute: 'Trace unchanged responsibilities and consumers, a shared contract or pure forwarding.', action: 'FIX_CODE', requires: 'Confirm the cost of the duplication and compare the affected declarations to the base.', closes: 'Remove the introduced cost or demonstrate that it did not increase.', exception: 'Proven unchanged or improved debt, forwarding only or one shared contract.' },
  procedural: { stage: 'Host', inputs: ['stage outcomes', 'yield', 'marker', 'objection receipts'], blocks: 'An incomplete stage, stopped task, invalid marker or incomplete objection answer.', action: 'RESUME', requires: 'All mandatory stages and exactly one final verdict marker.', closes: 'Resume unfinished checks; never bypass the hook.' },
};
export const POLICY_VERSION = 'review-policy@1';
export const POLICY_DIGEST = createHash('sha256').update(JSON.stringify([POLICY_VERSION, RULES])).digest('hex');

export function requirements({ evidenceOnly, profile }) {
  return Object.entries(RULES)
    .filter(([id]) => !(evidenceOnly && id === 'evidence') && !(profile === 'spec-docs' && ['coverage', 'maintainability'].includes(id)))
    .map(([id, rule]) => ({ id, version: POLICY_VERSION, profile, exception: null, dispute: null, ...rule }));
}

export function reviewBudget(changedPaths, bytes, env) {
  const config = readDiffBudget({ env });
  const size = { paths: changedPaths.length, bytes };
  if (!config.ok) return { ...size, refused: true, reason: BUDGET_REASONS.invalid, error: config.error, maxPaths: null, maxBytes: null };
  const budget = assessDiff(size, config);
  return budget.reason === BUDGET_REASONS.paths
    ? { ...budget, suggestion: suggestSplit(changedPaths, budget) } : budget;
}

// A manifest and the change it measures must never certify each other, even on an unborn branch.
const TIERED_STAGED = new Set(['internal-test', 'deployment-execution']);

export function evidenceAdmission(paths, base, evidenceIds = [], staged = undefined) {
  const stagedPaths = paths.filter(file => file.startsWith('evidence/'));
  const evidenceOnly = paths.length > 0 && stagedPaths.length === paths.length;
  let stagedRefused = false;
  const problems = [];
  const ids = [
    ...(base?.status === 'valid' ? (base?.sections ?? []).map(section => section.id) : []),
    ...(staged?.status === 'valid'
      ? (staged.sections ?? []).filter(section => TIERED_STAGED.has(section?.behavior)).map(section => section.id)
      : []),
  ];
  for (const id of evidenceIds) {
    if (ids.filter(item => item === id).length !== 1) {
      problems.push({ field: 'evidence_ids', reason: `missing or ambiguous base section: ${id}` });
    }
  }
  let reason = null;
  // Keep the old direct callers (three arguments) on the base-only contract. The host and
  // preflight always pass loadStagedEvidence so tiered admission is explicit.
  if (!evidenceOnly && stagedPaths.length > 0 && staged === undefined) {
    stagedRefused = true;
    reason = 'evidence files are staged with the change';
  } else if (!evidenceOnly && stagedPaths.length > 0) {
    if (staged?.status !== 'valid') {
      stagedRefused = true;
      reason = staged?.reason ?? 'staged evidence files are not a valid manifest/records pair';
    } else {
      const sections = Array.isArray(staged.sections) ? staged.sections : [];
      const allowed = sections.filter(section => TIERED_STAGED.has(section?.behavior));
      // A bare top-level heading (for example "# Records") is a prose section with no
      // observations; it is not an external observation and must not block tiered staging.
      const external = sections.filter(section => !TIERED_STAGED.has(section?.behavior) && (section?.observations?.length ?? 0) > 0);
      if (allowed.length === 0) {
        stagedRefused = true;
        reason = 'staged evidence has no internal-test or deployment-execution sections; commit external-provider evidence to the base revision';
      } else if (external.length > 0 && base?.status !== 'valid') {
        stagedRefused = true;
        reason = 'staged external-provider evidence requires a valid base revision; commit those records to base first';
      } else if (base?.status === 'failed') {
        reason = base.reason ?? 'base evidence failed';
      }
    }
  } else if (!evidenceOnly && paths.length && !['valid', 'waived', 'not-applicable'].includes(base?.status)) {
    reason = base?.reason ?? 'missing base evidence';
  }
  return { evidenceOnly, stagedRefused, stagedPaths, reason, problems, ok: !reason && !problems.length };
}
