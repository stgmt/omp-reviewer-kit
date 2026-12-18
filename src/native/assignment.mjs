// The native task assignment for `reviewer-kit`. It carries the staged inputs the orchestrator
// and its specialists read; it names no model, role, effort, provider or fallback.

import { requirements, POLICY_DIGEST } from '../domain/review-policy.mjs';
import { sanitizePromptToken } from '../domain/prompt-token.mjs';

/**
 * @param {{
 *   context: {
 *     snapshot: { dir: string, changedPaths: string[], diffHash: string },
 *     repo: string,
 *     profile: 'full'|'spec-docs',
 *     lanes: string[],
 *   },
 *   maintainability?: {
 *     path: string|null, policy: string, status: string, coverage: string|null,
 *     candidates: number, reason?: string|null, truncated?: boolean,
 *   }|null,
 *   reuse?: {
 *     policy: string, reason?: string|null, files: number, units: number,
 *     coverage: string|null, lines: string[],
 *   }|null,
 * }} input
 * @returns {string}
 */
export function buildAssignment({ context, maintainability = null, reuse = null, contract = null, compat = null, evidence = null, mirrors = null, prior = [] }) {
  const { snapshot, repo: repoRoot, profile, lanes } = context;
  const { dir: snapshotDir, diffHash, changedPaths } = snapshot;
  const review = `${snapshotDir}/.review`;
  return [
    'Review the staged Git change of the repository below as the reviewer-kit orchestrator.',
    '',
    `The staged snapshot directory is ${snapshotDir}`,
    'Read and search inside the staged snapshot: it is the reviewed copy of the index and the working directory of every command you run. Never scan the repository root — it is not part of the review and may hold unrelated working trees.',
    `Diff file (complete staged diff, byte-exact): ${review}/diff.patch`,
    `Changed-file manifest: ${review}/changed-files.txt`,
    `File-class manifest (deterministic, do not re-classify): ${review}/file-classes.json`,
    `Repository root (Git metadata only, address it as \`git -C <root> …\`; never grep, find or du it): ${repoRoot}`,
    `Diff hash (SHA-256 of the binary staged diff): ${diffHash}`,
    `Review profile for this diff: ${profile}`,
    `Risk lanes for this diff: ${JSON.stringify(lanes)}`,
    `Review policy: ${POLICY_DIGEST}`,
    ...requirements({ profile, evidenceOnly: changedPaths.every(file => file.startsWith('evidence/')) })
      .map(rule => `- ${rule.id} (${rule.stage}): ${rule.requires}${rule.exception ? ` Exception: ${rule.exception}` : ''}`),
    maintainabilityLine(maintainability),
    reuseLine(reuse),
    contractLine(contract),
    compatLine(compat),
    mirrorsLine(mirrors),
    evidenceLine(evidence),
    prior?.length ? 'The verifier rechecks linked blockers independently. Prior decisions do not establish facts about the current snapshot.'
      : 'No suspicion map, previous-round block, execution evidence block or hunter shards are supplied for this assignment.',
    '',
    'Changed paths:',
    ...changedPaths.map(file => `- ${sanitizePromptToken(file)}`),
  ].join('\n');
}

/**
 * The evidence stage: base-revision external observations and, under tiered admission, staged
 * internal-test/deployment observations, with the stable conflict ids the verdict used. It is
 * evidence for the hunter, never a finding by itself; a missing or unproven set is stated as such.
 */
function evidenceLine(evidence) {
  if (!evidence) return 'Evidence reconciliation: not applicable (no matching evidence manifest in the base revision).';
  const manifest = evidence.manifest ?? {};
  const checks = Array.isArray(evidence.checks) ? evidence.checks : [];
  const lines = [
    `Evidence reconciliation (source ${manifest.source ?? 'unknown'}, provenance ${evidence.provenance ?? 'base'}, sha256 ${String(manifest.sha256 ?? '').slice(0, 12)}, status ${evidence.status ?? 'unknown'}):`,
  ];
  if (evidence.reason) lines.push(`- Reason: ${sanitizePromptToken(evidence.reason)}`);
  if (evidence.disclosedSnapshot) {
    lines.push(`- Disclosed following-change test snapshot: these records disclose that their PASS rows measure tests landing in the following code commit, and reproduce that test source. A row naming a test absent from HEAD or from \`Covers\` in this evidence-only change is disclosed, not a false claim about HEAD; do not raise a Covers/HEAD mismatch finding for it. The rows stay available to the next code commit's reconciler equality.`);
    const disclosedPaths = (evidence.disclosedSnapshot.testPaths ?? []).join(', ');
    if (disclosedPaths) lines.push(`- Disclosed test paths: ${sanitizePromptToken(disclosedPaths)}`);
  }
  for (const check of checks) {
    const behavior = check.behavior_kind ? `; behavior ${sanitizePromptToken(check.behavior_kind)}` : '';
    const recordId = check.record_id ? `; record_id ${sanitizePromptToken(check.record_id)}` : '';
    const missing = Array.isArray(check.missing_fields) && check.missing_fields.length > 0
      ? `; missing ${check.missing_fields.map(field => sanitizePromptToken(field)).join(', ')}`
      : '';
    lines.push(`- ${sanitizePromptToken(check.id ?? 'E?')} [${sanitizePromptToken(check.verdict ?? 'unknown')}]: record ${sanitizePromptToken(check.record ?? '')}; test ${sanitizePromptToken(check.test_path ?? '')}:${Number.isSafeInteger(check.test_line) ? check.test_line : '?'}; expected ${sanitizePromptToken(check.expected ?? '')}; observed ${sanitizePromptToken(check.observed ?? '')}${behavior}${recordId}${missing}.`);
  }
  for (const check of Array.isArray(evidence.suppressed) ? evidence.suppressed : []) {
    lines.push(`- ${sanitizePromptToken(check.id ?? 'E?')} [suppressed]: ${sanitizePromptToken(check.suppression ?? 'not blocking')}`);
  }
  return lines.join('\n');
}

/**
 * Synchronized copies: changed files whose staged bytes are identical, counted once under their
 * canonical path so no stage spends its budget re-reading the same bytes. The copies stay in the
 * diff and in the budget — this line only names the sharing.
 */
function mirrorsLine(mirrors) {
  const groups = Array.isArray(mirrors) ? mirrors : [];
  if (groups.length === 0) return '';
  const lines = [`Synchronized mirrors (${groups.length} group(s), byte-identical staged copies — read the canonical copy once):`];
  for (const group of groups.slice(0, 12)) {
    lines.push(`- ${sanitizePromptToken(group.canonical)} = ${sanitizePromptToken((group.copies ?? []).join(', '))}`);
  }
  if (groups.length > 12) lines.push(`- ... and ${groups.length - 12} more mirror group(s) in .review/mirrors.json`);
  return lines.join('\n');
}

/**
 * What the scan did not cover. A partial or failed scan must never read as "nothing found", so the
 * coverage is spelled out next to the counts: how many supported files were left unanalysed and
 * whether the analysis itself failed.
 */
function coverageNote(reuse) {
  const unparsed = Number.isFinite(reuse.unparsed) && reuse.unparsed > 0 ? `; ${reuse.unparsed} supported file(s) or adapter not analysed` : '';
  const failed = reuse.status === 'failed' ? '; the scan failed' : '';
  return `${unparsed}${failed}`;
}

/**
 * The reuse hints: a deterministic scan of the snapshot, offered as reading suggestions. The line
 * never claims that no duplicate exists — the scan is a bounded hint, not a proof.
 */
function reuseLine(reuse) {
  if (!reuse) return 'Reuse hints: not run.';
  if (reuse.reason) return `Reuse hints: not run (${reuse.reason}).`;
  const limits = coverageNote(reuse);
  if (!Array.isArray(reuse.lines) || reuse.lines.length === 0) {
    return `Reuse hints: none above the thresholds (${reuse.files} file(s), ${reuse.units} unit(s) scanned, coverage ${reuse.coverage}, policy ${reuse.policy})${limits}.`;
  }
  // The section is bounded as a whole by the renderer, which already carries its own coverage line.
  return reuse.lines.join('\n');
}

/**
 * The maintainability inputs the orchestrator hands to its stage: where the deterministic
 * candidate file is, which policy governs blocking, and how much of the snapshot was read.
 * A skipped analysis is stated with its reason, never left implicit.
 */
/**
 * The producer/consumer reconciliation the review already performed by calling the code: which pairs
 * were probed, what the reader said, and — when nothing could be probed — that this is an absence of
 * evidence, not a clean bill. The reviewer may add findings on top; it cannot undo them.
 */
function contractLine(contract) {
  if (!contract) return 'Contract reconciliation: not run for this diff.';
  if (contract.status === 'off') return 'Contract reconciliation: switched off by OMP_REVIEW_KIT_CONTRACT; nothing was probed.';
  const rejected = (contract.rejected ?? [])
    .map(pair => `- ${pair.file} ${pair.writer} -> ${pair.reader}: ${pair.reader} rejected the record ${pair.writer} produced (${pair.error}); record: ${pair.record}`);
  const skipped = [
    ...(contract.unparsedFiles ?? []).map(file => `- unparsed: ${file}`),
    ...(contract.unproven ?? []).map(item => `- not probed: ${item}`),
  ];
  const lines = [
    `Contract reconciliation (deterministic, performed before this task): ${contract.probed} pair(s) probed, status ${contract.status}, policy ${contract.policy}.`,
    contract.note ? `Note: ${contract.note}` : null,
    ...rejected,
    ...(skipped.length > 0 ? ['Work the stage did not settle:', ...skipped] : []),
  ].filter(Boolean);
  return lines.join('\n');
}

/**
 * The version census: which versions this snapshot produces, consumes and lists, and which of them
 * no producer in the snapshot writes. The block is evidence for the hunter, never a finding, and a
 * skipped census is stated with its reason instead of disappearing.
 */
function compatLine(compat) {
  if (!compat) return 'Version census: not run for this diff.';
  if (compat.reason) return `Version census: not run (${compat.reason}).`;
  const lines = Array.isArray(compat.lines) ? compat.lines : [];
  if (lines.length === 0) return `Version census: no versioned schema literal in ${compat.files ?? 0} changed code file(s).`;
  return lines.join('\n');
}

function maintainabilityLine(maintainability) {
  if (!maintainability || !maintainability.path) {
    const reason = maintainability?.reason ?? 'not-run';
    return `Maintainability review: not run (${reason}); the maintainability stage is not planned for this diff.`;
  }
  const coverage = maintainability.coverage ?? 'unknown';
  const truncated = maintainability.truncated === true ? ', scan truncated: support is a lower bound' : '';
  const below = typeof maintainability.belowSignal === 'number' && maintainability.belowSignal > 0
    ? `, ${maintainability.belowSignal} candidate(s) kept out by the deterministic cost signal (foreign option bags, a single declaration, parameter pairs)`
    : '';
  const split = maintainability.preVerdicts && typeof maintainability.preVerdicts === 'object'
    ? Object.entries(maintainability.preVerdicts).filter(([, count]) => count > 0).map(([kind, count]) => `${kind} ${count}`).join(', ')
    : '';
  return `Maintainability candidates (deterministic, written before this task): ${maintainability.path} — status ${maintainability.status}, ${maintainability.candidates} group(s), coverage ${coverage}, policy ${maintainability.policy}${truncated}${below}${split ? `; pre-verdicts: ${split}` : ''}.`;
}
