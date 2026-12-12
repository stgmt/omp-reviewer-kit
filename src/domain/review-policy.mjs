// Public rule IDs tie the author checklist, stage assignments and repair advice to the same gates.
// This catalog describes requirements; only the host can settle them.
import { createHash } from 'node:crypto';
import { assessDiff, BUDGET_REASONS, readDiffBudget, suggestSplit } from './diff-budget.mjs';

export const RULES = {
  evidence: { stage: 'Evidence', action: 'ADD_EVIDENCE', requires: 'A matching base record, not staged prose. Internal: test, outcome and assertions; deployment: fake execution and effect; external: live observation of the service.', closes: 'Cite a measurement of the same field and scenario or commit missing measurements first.', exception: 'Evidence-only bootstrap, unborn HEAD or valid base owner waiver.' },
  context: { stage: 'Author', action: 'SUBMIT_CONTEXT', requires: 'Explicit intent and delivery for this exact HEAD and index.', closes: 'Submit the prepared request; evidence_ids must identify base sections.' },
  budget: { stage: 'Author', action: 'SPLIT_CHANGE', requires: 'The prepared diff must fit both configured limits.', closes: 'Stage a coherent slice including its consumers and tests.' },
  finding: { stage: 'Hunter', action: 'FIX_CODE', requires: 'A reachable trigger, expected and actual behavior, location and concrete harm.', closes: 'Fix and test the failing scenario or dispute it with contrary evidence.' },
  coverage: { stage: 'Scout', action: 'ADD_TEST', requires: 'Map changed branches, defaults, errors and boundaries to a runnable test at the caller.', closes: 'Show a test that fails if the behavior is reverted.', exception: 'No blocking gap without runnable harness and concrete impact.' },
  maintainability: { stage: 'Maintainability', action: 'FIX_CODE', requires: 'Confirm the cost of the duplication and compare the affected declarations to the base.', closes: 'Remove the introduced cost or demonstrate that it did not increase.', exception: 'Proven unchanged or improved debt, forwarding only or one shared contract.' },
  procedural: { stage: 'Host', action: 'RESUME', requires: 'All mandatory stages and exactly one final verdict marker.', closes: 'Resume unfinished checks; never bypass the hook.' },
};
export const POLICY_VERSION = 'review-policy@1';
export const POLICY_DIGEST = createHash('sha256').update(JSON.stringify([POLICY_VERSION, RULES])).digest('hex');

export function requirements({ evidenceOnly, profile }) {
  return Object.entries(RULES)
    .filter(([id]) => !(evidenceOnly && id === 'evidence') && !(profile === 'spec-docs' && ['coverage', 'maintainability'].includes(id)))
    .map(([id, rule]) => ({ id, version: POLICY_VERSION, ...rule }));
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
export function evidenceAdmission(paths, base, evidenceIds = []) {
  const stagedPaths = paths.filter(file => file.startsWith('evidence/'));
  const evidenceOnly = paths.length > 0 && stagedPaths.length === paths.length;
  const stagedRefused = !evidenceOnly && stagedPaths.length > 0;
  const problems = [];
  const ids = (base?.sections ?? []).map(section => section.id);
  for (const id of evidenceIds) {
    if (base?.status !== 'valid' || ids.filter(item => item === id).length !== 1) {
      problems.push({ field: 'evidence_ids', reason: `missing or ambiguous base section: ${id}` });
    }
  }
  let reason = null;
  if (stagedRefused) reason = 'evidence files are staged with the change';
  else if (!evidenceOnly && paths.length && !['valid', 'waived', 'not-applicable'].includes(base?.status)) {
    reason = base?.reason ?? 'missing base evidence';
  }
  return { evidenceOnly, stagedRefused, stagedPaths, reason, problems, ok: !reason && !problems.length };
}
