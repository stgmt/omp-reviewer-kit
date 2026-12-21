import { CommitSnapshot } from './commit-snapshot.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const rows = value => Array.isArray(value) ? value : [];

// Old responses can address one defect twice. Compare the whole stored claim,
// not the title, a set of words or a shared legacy ID. Keep case, punctuation
// and internal whitespace: they can be significant in a quoted code sample.
function identity(row) {
  if (row?.rule !== 'finding' || row.relatedId || !text(row.id) || !text(row.source)
    || !Number.isSafeInteger(row.line) || row.line < 1 || rows(row.paths).length !== 1 || !text(row.paths[0])
    || (row.symbol != null && !text(row.symbol))) return null;
  const facts = [row.expected, row.observed, row.trigger, row.impact];
  if (!facts.every(text) || row.observed.trim() === 'not proven') return null;
  return JSON.stringify([row.source, row.paths[0], row.line, row.symbol, ...facts.map(value => value.trim())]);
}

// Occurrence addresses can differ by priority alone. Their legacy key also
// encodes the cause/title, which is not stored separately in the response.
function compatibleCause(a, b) {
  if (a.legacyId == null && b.legacyId == null) return true;
  const cause = a.legacyId ?? a.id;
  return text(cause) && cause === (b.legacyId ?? b.id);
}

// Shared by admission and journal replay. The receipt is bound to the frozen
// source even when a retry carries only the unresolved duplicate, not its twin.
export function settlementAnswers({ previous, objections = [], validated = [] }) {
  const prior = rows(previous?.blockers);
  const answers = [...validated];
  for (const answer of validated) {
    if (!['overturned', 'fixed'].includes(answer.status) || !text(answer.receipt)
      || validated.some(other => other !== answer && other.findingId === answer.findingId)) continue;
    const sources = objections.filter(row => row.findingId === answer.findingId);
    const [source] = sources;
    if (sources.length !== 1 || source.hash !== answer.receipt || source.finding?.id !== answer.findingId
      || !text(source.repoIdentity) || source.repoIdentity !== previous?.repoIdentity || !text(source.treeOid)
      || !new CommitSnapshot(source).matches(previous)) continue;
    const key = identity(source.finding);
    if (!key || objections.some(row => row !== source && identity(row.finding) === key)) continue;
    const originals = prior.filter(row => row.id === answer.findingId);
    if (originals.length > 1 || originals.some(row => identity(row) !== key || !compatibleCause(source.finding, row))) continue;
    const copies = prior.filter(row => row.id !== answer.findingId && identity(row) === key);
    if (copies.length !== 1 || !compatibleCause(source.finding, copies[0])) continue;
    const [{ id }] = copies;
    if (prior.some(row => row !== copies[0] && row.id === id) || objections.some(row => row.findingId === id)) continue;
    answers.push({ ...answer, findingId: id });
  }
  return answers;
}

// Only the host supplies validated receipts and checked citations. A model's
// candidate_id alone cannot relabel a new defect or settle a dispute.
export function settleFindings({ previous, checks, validated = [], verifier, questions }) {
  const reasons = [], rechecks = [], links = new Map();
  // previousResponse already folds unanswered rechecks into the verifier's input.
  const prior = previous?.blockers ?? [];
  const settlements = settlementAnswers({ previous, objections: questions?.objections, validated });
  for (const old of prior) {
    const id = old.id;
    const history = checks.filter(check => check.finding_id === id);
    if (old.rule !== 'finding') { rechecks.push(...history); continue; }
    const answers = settlements.filter(a => a.findingId === id);
    const closing = answers.find(a => ['overturned', 'fixed'].includes(a.status));
    const closingStatuses = new Set(answers.filter(a => ['overturned', 'fixed'].includes(a.status)).map(a => a.status));
    const closingConflict = closingStatuses.size > 1 || (closing && answers.some(a => !['overturned', 'fixed'].includes(a.status)));
    const live = history.some(h => h.status === 'still_present');
    const claims = rows(verifier?.confirmed_findings).filter(item => item?.candidate_id === id && !item.introduced_by_fix_of);
    const decisions = rows(verifier?.decisions).filter(d => d?.candidate_id === id);
    const positive = decisions.some(d => ['confirmed', 'still_present'].includes(d.disposition));
    const collision = questions?.items?.some(item => item.kind === 'candidate' && item.nativeId === id);
    const ambiguous = prior.filter(item => item.id === id).length !== 1 || history.length > 1 || claims.length > 1 || decisions.length > 1;
    if (ambiguous || closingConflict || (closing && (live || claims.length || positive))) {
      const evidence = `OBJECTION_CONFLICT: ${id} requires one consistent recheck of the defect, not the presence of the source line`;
      reasons.push(evidence);
      rechecks.push({ finding_id: id, status: 'conflict', evidence });
    } else if (closing) {
      rechecks.push({ finding_id: id, status: closing.status, evidence: closing.receipt });
    } else {
      rechecks.push(...history);
      if (live || positive) reasons.push(`OBJECTION_UPHELD: prior finding still present: ${id}`);
      const item = claims[0];
      if (live && item && !collision && (!decisions.length || positive) && old.paths?.includes(item.file_path)
        && history[0].grounded && history[0].evidence.startsWith(`${item.file_path}:`)) links.set(item, id);
      if (positive && !live && !claims.length) rechecks.push({ finding_id: id, status: 'still_present', evidence: decisions[0].evidence });
    }
  }
  return { reasons, rechecks, links };
}
