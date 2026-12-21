// A fix round reviews only the difference between the tree the last round saw and the
// staged tree now. It is a filter, never an approval: a clean fix round still requires a
// full review of the whole staged tree before PASS, and a fix round that finds something
// blocks like any other round.

import { isTestPath } from './suspicion-map.mjs';

export const FIX_ROUND_MAX_PATHS = 8;
export const FIX_ROUND_MAX_BYTES = 300_000;

export function fixRoundScope({ paths, bytes }) {
  return { mode: 'fix', paths, bytes };
}

/**
 * Whether this staged state may run as a fix round instead of a full round.
 *
 * @param {{
 *   previous: object|null,
 *   deltaPaths: string[],
 *   deltaBytes: number,
 *   stagedPaths: string[],
 *   baseEvidenceStatus: string|null|undefined,
 *   env?: object,
 *   previewCoverage?: boolean,
 * }} input
 * @returns {{ eligible: boolean, reason: string|null }}
 */
export function fixRoundEligibility({
  previous, deltaPaths = [], deltaBytes = 0, stagedPaths = [], baseEvidenceStatus = null,
  env = {}, previewCoverage = false,
}) {
  if (previewCoverage) return { eligible: false, reason: 'preview' };
  if (/^(?:off|0|false)$/iu.test(String(env.OMP_REVIEW_KIT_FIX_ROUND ?? '').trim())) return { eligible: false, reason: 'disabled' };
  // Only a blocked tree with no open evidence obligations and no unresolved procedure can use a
  // fix round: those obligations would not be re-evaluated by a delta.
  if (!previous || previous.verdict !== 'BLOCK') return { eligible: false, reason: 'no-block' };
  if (typeof previous.treeOid !== 'string' || previous.treeOid === '') return { eligible: false, reason: 'no-tree' };
  if ((Array.isArray(previous.blockers) ? previous.blockers : []).some(item => item?.rule === 'evidence')) {
    return { eligible: false, reason: 'evidence-open' };
  }
  if ((Array.isArray(previous.unresolved) ? previous.unresolved : []).length > 0) return { eligible: false, reason: 'unresolved' };
  if (baseEvidenceStatus === 'missing' || baseEvidenceStatus === 'failed') return { eligible: false, reason: 'evidence-gate' };
  const paths = Array.isArray(deltaPaths) ? deltaPaths : [];
  if (!paths.length) return { eligible: false, reason: 'empty-delta' };
  // A delta that touches tests or evidence needs the full gate to judge those files.
  if (paths.some(file => String(file).startsWith('evidence/'))) return { eligible: false, reason: 'evidence-path' };
  if (baseEvidenceStatus === 'valid' && paths.some(file => isTestPath(String(file)))) return { eligible: false, reason: 'tests-changed' };
  const staged = new Set(Array.isArray(stagedPaths) ? stagedPaths : []);
  if (paths.some(file => !staged.has(file))) return { eligible: false, reason: 'outside-staged' };
  if (paths.length > FIX_ROUND_MAX_PATHS) return { eligible: false, reason: 'too-many-paths' };
  if (!(typeof deltaBytes === 'number') || deltaBytes < 0 || deltaBytes > FIX_ROUND_MAX_BYTES) {
    return { eligible: false, reason: 'too-large' };
  }
  return { eligible: true, reason: null };
}

/**
 * The verdict a clean fix round reports: it can only block and direct the caller to the
 * full round; it can never become PASS. A synthesis that obeyed the fix-round rule and
 * ended BLOCK without any stage-confirmed finding is clean as well, not a defect.
 *
 * @param {{ pass: boolean, verdict: string, verdictClass?: string, blockKind?: string|null, reasons?: string[], markerVerdict?: string|null, notes?: string[] }} verdict
 * @returns {object} the same verdict when it found something, or the full-review block
 */
export function fixRoundVerdict(verdict) {
  const unexplainedBlock = verdict.unsupportedCleanBlock === true && verdict.markerVerdict === 'BLOCK'
    && verdict.causes?.length === 1 && verdict.causes[0].kind === 'stage-invalid' && !verdict.confirmed?.length;
  if (!verdict.pass && !unexplainedBlock) return verdict;
  return {
    ...verdict,
    pass: false,
    verdict: 'BLOCK',
    verdictClass: 'PROCEDURAL',
    blockKind: 'full-review-required',
    transition: 'FULL_REVIEW',
    reasons: ['fix round is clean; a full review of the staged tree is required before PASS'],
    causes: [],
    markerVerdict: verdict.markerVerdict ?? null,
    notes: verdict.notes ?? [],
  };
}
