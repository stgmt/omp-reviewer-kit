// An explanation of the host decision, never another decision engine. Persist separately from telemetry.
import { createHash } from 'node:crypto';
import { POLICY_DIGEST, POLICY_VERSION, RULES } from './review-policy.mjs';
import { assertionLedger, canonicalFieldPath, canonicalMissingFields } from './review-assertions.mjs';
export { compactBlockers } from './review-assertions.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const canonical = value => text(value).replace(/(\.[a-z0-9]+):\d+(?:-\d+)?\b/giu, '$1');

// Two blockers are one defect when they name the same path and line and their
// normalized problem text agrees. A clone confirmed in a later round carries a
// fresh candidate id (and fresh wording), so identity by id alone misses it:
// an overturned objection against the original must settle the clone too, or
// the host keeps the delivery blocked on a finding the verifier already
// withdrew. The match stays narrow — same rule, shared path, same line, and
// either a majority of shared problem tokens or the same symbol anchor with a
// substantial shared vocabulary.
const essenceTokens = value => new Set(String(value ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);

export function sameFindingEssence(a, b) {
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') return false;
  if (a.rule && b.rule && a.rule !== b.rule) return false;
  const pathsOf = item => new Set((Array.isArray(item.paths) ? item.paths : [])
    .map(file => String(file).replaceAll('\\', '/')));
  const pathsA = pathsOf(a);
  const pathsB = pathsOf(b);
  if (![...pathsA].some(file => pathsB.has(file))) return false;
  const lineA = Number.isInteger(a.line) ? a.line : null;
  const lineB = Number.isInteger(b.line) ? b.line : null;
  if (lineA !== null && lineB !== null && lineA !== lineB) return false;
  const textOf = item => [item.symbol, item.observed, item.expected, item.trigger, item.impact]
    .filter(value => typeof value === 'string').join(' ');
  const tokensA = essenceTokens(textOf(a));
  const tokensB = essenceTokens(textOf(b));
  if (!tokensA.size || !tokensB.size) return false;
  let shared = 0;
  for (const token of tokensA) if (tokensB.has(token)) shared += 1;
  const jaccard = shared / (tokensA.size + tokensB.size - shared);
  if (jaccard >= 0.5) return true;
  const symbol = typeof a.symbol === 'string' ? a.symbol.trim() : '';
  return symbol.length >= 3 && symbol === (typeof b.symbol === 'string' ? b.symbol.trim() : '')
    && shared >= 2 && jaccard >= 0.3;
}

// The findings an objection answer settled. `overturned` (the verifier withdrew
// the defect) and `fixed` (the verifier agrees the defect is gone) both close
// the argument; `upheld` and `unsettled` keep it open.
export function overturnedFindings(objections = [], answers = []) {
  const settled = new Set((Array.isArray(answers) ? answers : [])
    .filter(answer => ['overturned', 'fixed'].includes(answer?.status))
    .map(answer => answer?.objection_id));
  return (Array.isArray(objections) ? objections : [])
    .filter(row => row?.finding && settled.has(row.id))
    .map(row => ({ objectionId: row.id, finding: row.finding }));
}

function describe({ rule, item, paths = [], source }) {
  const policy = RULES[rule];
  const locations = [...new Set([item.file_path, item.test_path, ...paths].filter(Boolean))].sort();
  const expected = item.expected_behavior ?? item.expected ?? item.behavior ?? policy.requires;
  const observed = [item.observed_behavior, item.observed, item.stated_cost, item.reason, item.impact].find(value => text(value)) ?? 'not proven';
  const trigger = item.trigger_scenario || item.scenario || item.behavior || item.coordinated_change || item.test_name || null;
  const field = item.field ? canonicalFieldPath(item.field) : undefined;
  const symbol = item.symbol || field || item.test_name || item.params?.slice().sort().join(',') || null;
  const cause = item.cause || item.behavior || (rule === 'evidence' ? [item.behavior_kind, item.provider, item.record_id, field, expected, field ? null : item.reason] : item.meaning || item.title || observed);
  const id = 'F-' + digest([rule, locations, symbol, canonical(cause), canonical(trigger)]).slice(0, 24);
  const missing = (Array.isArray(item.missing_fields) ? item.missing_fields : []).map(text).join(', ');
  const required = (Array.isArray(item.required_tests) ? item.required_tests : []).filter(Boolean).map(t => [t.kind, t.scenario, t.mutant].filter(Boolean).join(': ')).join('; ');
  // A consumer cannot reconstruct how to measure an obligation from prose alone:
  // carry the measurement identity so a local dry run and a row template are exact.
  const measurement = rule === 'evidence' ? {
    recordId: item.record_id ?? null,
    scenario: item.scenario ?? null,
    // Only the measured field is an identity. `symbol` is a display label and may
    // fall back to the test name, which would let a fieldless check print a row
    // keyed by a test name as if it were a measurement.
    field: field ?? null,
    unit: item.unit ?? null,
    valueType: item.value_type ?? null,
    testName: item.test_name ?? null,
    behavior: item.behavior_kind ?? item.behavior ?? null,
    // The gate's own guard reads missing_fields; a dry run without them would
    // call a partial measurement proven and disagree with the commit decision.
    missingFields: canonicalMissingFields(item.field, Array.isArray(item.missing_fields) ? item.missing_fields : []),
  } : null;
  return {
    ...(item.introduced_by_fix_of ? { relatedId: item.introduced_by_fix_of } : {}),
    id, rule, source: source ?? policy.stage, paths: locations, line: item.line_start ?? item.test_line ?? null,
    priority: item.priority ?? null, symbol, expected, observed, trigger, impact: item.impact || item.stated_cost || item.reason || null,
    closingCheck: [policy.closes, missing, required].filter(Boolean).join(' '),
    disposition: item.disposition ?? item.verdict ?? 'confirmed', evidence: item.evidence ?? item.record ?? null,
    ...(measurement ? { measurement } : {}),
  };
}

// Carry questions, not proofs. An interrupted round may have no fresh blockers
// at all, so include outstanding rechecks even before session normalization.
export function openAssertions(previous) {
  const ledger = previous?.assertions;
  if (!ledger) return [];
  const open = new Set([...(previous.pendingRechecks ?? []), ...(previous.blockers ?? [])]
    .filter(row => row.rule === 'evidence').map(row => row.id));
  // The identity alone forgets the original check's extra missing_fields; carrying them keeps
  // a multi-field question from being settled by one measured field in a later round.
  const missingById = new Map((previous.blockers ?? []).filter(row => row.rule === 'evidence')
    .map(row => [row.id, row.measurement?.missingFields]));
  const carry = item => {
    const missingFields = missingById.get(item.id);
    const canonical = canonicalMissingFields(item.identity?.field ?? item.measurement?.field, missingFields);
    return Array.isArray(missingFields) && missingFields.length ? { ...item, missingFields: canonical } : item;
  };
  const current = ledger.entries.filter(entry => open.has(entry.id) && (entry.stable || entry.anchor))
    .map(({ id, identity, proof, anchor }) => carry({ id, identity, line: proof.line, anchor }));
  return [...current, ...(ledger.pending ?? []).filter(entry => open.has(entry.id)).map(carry)];
}

// A linked round is explicit. Absence, including a clean but narrower diff, does not establish a fix.
function compareRound({ previous, rechecks, findings, objections, assertions, settled = [] }) {
  const history = [];
  const prior = new Map([...(previous?.pendingRechecks ?? []), ...(previous?.blockers ?? [])].map(item => [item.id, item]));
  const now = new Map(findings.map(item => [item.id, item]));
  const decisions = new Map();
  for (const item of rechecks) {
    if (!item?.finding_id) continue;
    const valid = !decisions.has(item.finding_id) && typeof item.evidence === 'string' && text(item.evidence);
    decisions.set(item.finding_id, valid ? item : null);
  }
  for (const { id, verified, proof } of assertions.entries) {
    if (verified && prior.get(id)?.rule === 'evidence' && !decisions.has(id) && !objections.some(o => o.findingId === id)) {
      decisions.set(id, { status: 'fixed', evidence: `${proof.baseSha}:${proof.recordId}` });
    }
  }
  const settledHit = item => settled.find(row => sameFindingEssence(row.finding, item)) ?? null;
  for (const item of now.values()) {
    item.status = prior.has(item.id) ? 'still_present' : item.status ?? 'new';
    if (!prior.has(item.id) && prior.has(item.relatedId)) item.status = 'introduced_by_fix';
    if (objections.some(o => o.findingId === item.id)) item.status = 'disputed';
    // A clone of an overturned finding is settled by the same answer, even
    // though its id was never disputed directly.
    else if (settledHit(item)) item.status = 'disputed';
  }
  for (const id of prior.keys()) {
    const checked = decisions.get(id);
    let status = now.get(id)?.status ?? (['fixed', 'pre_existing'].includes(checked?.status) ? checked.status : 'not_rechecked');
    let evidence = checked?.evidence ?? null;
    if (status === 'not_rechecked') {
      const hit = settledHit(prior.get(id));
      if (hit) {
        status = 'fixed';
        evidence = evidence ?? `objection ${hit.objectionId} settled this finding`;
      }
    }
    history.push({ id, status, evidence });
  }
  const progress = history.some(item => item.status === 'fixed' || item.status === 'pre_existing');
  const noProgress = prior.size && !progress ? (previous.noProgress ?? 0) + (now.size ? 1 : 0) : 0;
  const pendingRechecks = history.filter(item => item.status === 'not_rechecked').map(item => prior.get(item.id));
  return { blockers: [...now.values()], history, pendingRechecks, noProgress };
}

export function reviewResponse({ verdict, confirmed = [], evidence, taskId = null, treeOid, headOid, previous = null,
  rechecks = [], decisions = [], objections = [], answers = [], notChecked = [], fixRound, attribution = new Map() }) {
  const findings = confirmed.map(entry => ({ ...describe(entry), ...attribution.get(entry) }));
  const settled = overturnedFindings(objections, answers);
  for (const prior of previous?.blockers ?? []) {
    // A prior finding settled by an overturned objection (itself or a clone of
    // it) is history, not a carried blocker: a still_present recheck against
    // its clone must not resurrect it.
    if (settled.some(row => sameFindingEssence(row.finding, prior))) continue;
    if (prior.rule === 'finding' && !findings.some(item => item.id === prior.id) && rechecks.some(item => item?.finding_id === prior.id && item.status === 'still_present')) findings.push({ ...prior });
  }
  for (const objection of objections) {
    if (verdict.causes?.some(cause => cause.reason.startsWith('OBJECTION_UPHELD: ' + objection.id + ' '))) findings.push({ ...objection.finding });
  }
  const unresolved = [];
  const actions = new Set();
  const checks = evidence?.checks ?? [];
  const assertions = assertionLedger(evidence, { treeOid, headOid, round: (previous?.round ?? 0) + 1 });
  for (const [index, item] of checks.entries()) {
    if (item.verdict === 'ok') continue;
    const { id, stable } = assertions.entries[index];
    const unchanged = stable && fixRound?.mode === 'differential' && fixRound.previousTreeOid === previous?.treeOid
      && previous?.fixRound?.paths?.includes(item.test_path) && Array.isArray(fixRound.changedPaths) && !fixRound.changedPaths.includes(item.test_path);
    findings.push({ ...describe({ rule: 'evidence', item }),
      ...(unchanged ? { origin: { kind: 'unchanged_test', treeOid: previous.treeOid, path: item.test_path,
        priorCheck: previous.assertions?.entries?.find(entry => entry.id === id)?.verdict ?? 'not_identified' } } : {}),
      ...attribution.get(item), id });
  }
  // Obligations the host proved late — raised after these test bytes were already
  // reviewed — travel as their own list: visible, never counted as blockers.
  const late = (Array.isArray(evidence?.late) ? evidence.late : []).map(item => ({
    ...describe({ rule: 'evidence', item }), ...(item.id ? { id: item.id } : {}), late: true,
  }));
  for (const { kind, reason } of verdict.causes ?? []) {
    if (kind === 'evidence') {
      if (!checks.some(c => c.verdict !== 'ok') || !/^evidence (?:contradicted|not proven):/.test(reason)) findings.push(describe({ rule: 'evidence', item: { reason } }));
    } else if (['stage-invalid', 'stage-missing', 'infrastructure', 'objection'].includes(kind)) {
      unresolved.push(describe({ rule: 'procedural', item: { reason }, source: kind }));
    } else if ((!confirmed.length && !(reason.startsWith('OBJECTION_UPHELD:') && findings.length)) || reason.startsWith('contract violated:')) {
      findings.push(describe({ rule: kind === 'maintainability' ? kind : 'finding', item: { reason } }));
    }
  }
  if (!verdict.pass && !findings.length && !unresolved.length) {
    unresolved.push(describe({ rule: 'procedural', item: { reason: verdict.reasons.join('; ') } }));
  }
  const round = compareRound({ previous, rechecks, findings, objections, assertions, settled });
  if (round.pendingRechecks.length) {
    const pending = new Set(round.pendingRechecks.map(item => item.id));
    assertions.pending = openAssertions(previous).filter(item => pending.has(item.id));
  }
  for (const entry of round.blockers) actions.add(RULES[entry.rule].action);
  if (round.blockers.length) actions.add('DISPUTE');
  if (unresolved.length) actions.add('RESUME');
  const stopAutomatic = !verdict.pass && round.noProgress >= 2;
  return {
    version: POLICY_VERSION, policyDigest: POLICY_DIGEST, headOid, treeOid, taskId, previousRunId: previous?.runId ?? null,
    round: (previous?.round ?? 0) + 1, verdict: verdict.verdict, verdictClass: verdict.verdictClass ?? null,
    ...(fixRound ? { fixRound } : {}),
    ...round, assertions, late, stopAutomatic, actions: stopAutomatic ? ['ESCALATE', ...actions] : [...actions], unresolved, notChecked: [...new Set([...notChecked, ...unresolved.map(entry => entry.observed)])],
    unexpectedAnswers: answers.filter(answer => !objections.some(row => row.id === answer?.objection_id)),
    decisions, objections: objections.map(({ id, hash, findingId }) => ({ id, hash, findingId, answers: answers.filter(answer => answer?.objection_id === id) })),
  };
}

const cell = value => text(value).replaceAll('|', '\\|').replaceAll('<', '&lt;');
export function appendDecisionReport(markdown, response) {
  const rows = [];
  const plan = response.fixRound;
  if (plan?.previousTreeOid) rows.push(`- Fix round: ${plan.mode}; ${plan.reusedFacts.length} literal searches reused; invalidations: ${plan.invalidations.map(row => row.reason).join(', ') || 'none'}. No prior verdict transferred.`);
  for (const entry of [...response.blockers, ...response.unresolved]) {
    rows.push(`- ${entry.id} [${entry.rule}; ${entry.status ?? 'unresolved'}]: ${cell(entry.observed)} → ${cell(entry.closingCheck)}`);
    if (entry.witness) rows.push(`  - Previous witness: ${cell(entry.witness.path)}:${entry.witness.line} — ${cell(entry.witness.reason)}`);
  }
  for (const item of response.history) rows.push(`- Prior ${item.id}: ${item.status} ${cell(item.evidence)}`);
  for (const receipt of response.objections) {
    rows.push(`- Objection ${receipt.id} (${receipt.hash}) → ${receipt.findingId}`);
    for (const answer of receipt.answers) rows.push(`  - ${cell(answer.status)}: ${cell(answer.checked_fact)} — ${cell(answer.reason)} ${cell(JSON.stringify(answer.evidence))}`);
  }
  for (const answer of response.unexpectedAnswers) rows.push('- Unexpected answer: ' + cell(JSON.stringify(answer)));
  if (response.decisions.length) {
    rows.push('', '| Candidate | Decision | Grounds | Evidence |', '|---|---|---|---|');
    for (const item of response.decisions.filter(Boolean)) {
      const grounds = [item.reason, item.ground, item.triage_ground, item.meaning, item.behavior, item.stated_cost, item.impact].filter(Boolean).join('; ');
      const location = item.file_path ? item.file_path + ':' + (item.line_start ?? '?') : null;
      const refs = [location, item.evidence, item.counterargument_evidence].flat().filter(Boolean).join('; ');
      rows.push('| ' + [item.candidate_id ?? item.coverage_id, item.disposition ?? item.decision, grounds, refs].map(cell).join(' | ') + ' |');
    }
  }
  if (!rows.length) return markdown;
  const body = String(markdown ?? '').trimEnd();
  const marker = body.match(/(?:^|\n)(REVIEW_RESULT=(?:PASS|BLOCK))$/u);
  return [marker ? body.slice(0, marker.index).trimEnd() : body, '', '### Host decisions', '', ...rows, '', marker?.[1] ?? ''].join('\n').trim();
}
