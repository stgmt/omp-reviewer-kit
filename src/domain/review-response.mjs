// An explanation of the host decision, never another decision engine. Persist separately from telemetry.
import { createHash } from 'node:crypto';
import { POLICY_DIGEST, POLICY_VERSION, RULES } from './review-policy.mjs';
import { assertionLedger, canonicalFieldPath, canonicalMissingFields } from './review-assertions.mjs';
export { compactBlockers } from './review-assertions.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const canonical = value => text(value).replace(/(\.[a-z0-9]+):\d+(?:-\d+)?\b/giu, '$1');

const ordered = value => Array.isArray(value) ? value.map(ordered)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
const address = value => 'F-' + digest(ordered(value)).slice(0, 24);

// Name each occurrence before constructing the history map. A lone gap must
// already have the address it will have when a sibling appears next round.
function addressed(rows, previous) {
  const distinct = new Map();
  for (const row of rows) {
    const signature = JSON.stringify(ordered(row));
    if (!distinct.has(signature)) distinct.set(signature, row);
  }
  const prior = [...new Map([...(previous?.blockers ?? []), ...(previous?.pendingRechecks ?? [])].map(row => [row.id, row])).values()];
  const result = [...distinct.values()];
  for (const row of result) {
    if (row.linkedId) {
      // Keep the cause key so a later overturned answer can settle this linked
      // occurrence and its identical duplicate through compatibleCause.
      row.legacyId ??= row.id;
      row.address = row.linkedId;
      delete row.linkedId;
      continue;
    }
    const siblings = result.filter(other => other.id === row.id);
    if (row.rule !== 'finding' && siblings.length === 1) continue;
    const { id: legacyId, status, ...proof } = row;
    const occurrence = row.rule === 'coverage' ? address(['coverage-detail', proof]) : address(['occurrence@1', legacyId, proof]);
    const matches = prior.filter(old => (old.legacyId ?? old.id) === legacyId && old.expected === row.expected && old.observed === row.observed
      && old.impact === row.impact && old.trigger === row.trigger && old.symbol === row.symbol);
    // Only a unique linked finding may follow a line move. Never choose
    // between indistinguishable siblings by their model order.
    row.legacyId ??= legacyId;
    row.address = siblings.length === 1 && matches.length === 1 && !row.relatedId ? matches[0].id : occurrence;
  }
  return result.map(({ address: id, ...row }) => id ? { ...row, id } : row);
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
  const legacyId = 'F-' + digest([rule, locations, symbol, canonical(cause), canonical(trigger)]).slice(0, 24);
  const requiredTests = (Array.isArray(item.required_tests) ? item.required_tests.filter(Boolean) : [])
    .map(ordered).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  const id = rule === 'coverage' ? address(['coverage@2', legacyId, item.line_start, item.line_end, trigger, expected, observed,
    item.impact, requiredTests.map(test => digest(ordered(test))).sort()]) : legacyId;
  const missing = (Array.isArray(item.missing_fields) ? item.missing_fields : []).map(text).join(', ');
  const required = requiredTests.map(t => [t.kind, t.scenario, t.mutant].filter(Boolean).join(': ')).join('; ');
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
    ...(item.provider ? { provider: item.provider } : {}),
    behavior: item.behavior_kind ?? item.behavior ?? null,
    // The gate's own guard reads missing_fields; a dry run without them would
    // call a partial measurement proven and disagree with the commit decision.
    missingFields: canonicalMissingFields(item.field, Array.isArray(item.missing_fields) ? item.missing_fields : []),
  } : null;
  return {
    ...(rule === 'coverage' ? { legacyId, requiredTests, lineEnd: item.line_end ?? null } : {}),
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
function compareRound({ previous, rechecks, findings, objections, assertions }) {
  const history = [];
  const prior = new Map([...(previous?.pendingRechecks ?? []), ...(previous?.blockers ?? [])].map(item => [item.id, item]));
  const now = new Map();
  for (const item of findings) {
    if (now.has(item.id)) {
      if (JSON.stringify(ordered(now.get(item.id))) === JSON.stringify(ordered(item))) continue;
      throw new Error('AMBIGUOUS_FINDING_ADDRESS: ' + item.id);
    }
    now.set(item.id, item);
  }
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
  for (const item of now.values()) {
    item.status = prior.has(item.id) ? 'still_present' : item.status ?? 'new';
    if (!prior.has(item.id) && prior.has(item.relatedId)) item.status = 'introduced_by_fix';
    if (objections.some(o => o.findingId === item.id)) item.status = 'disputed';
  }
  for (const id of prior.keys()) {
    const checked = decisions.get(id);
    const status = now.get(id)?.status ?? (['fixed', 'pre_existing', 'overturned', 'conflict'].includes(checked?.status) ? checked.status : 'not_rechecked');
    history.push({ id, status, evidence: checked?.evidence ?? null });
  }
  const progress = history.some(item => ['fixed', 'pre_existing', 'overturned'].includes(item.status));
  const conflict = history.some(item => item.status === 'conflict');
  const noProgress = prior.size && !progress ? (previous.noProgress ?? 0) + (now.size && !conflict ? 1 : 0) : 0;
  const pendingRechecks = history.filter(item => ['not_rechecked', 'conflict'].includes(item.status)).map(item => prior.get(item.id));
  return { blockers: [...now.values()], history, pendingRechecks, noProgress };
}

export function reviewResponse({ verdict, confirmed = [], evidence, taskId = null, treeOid, headOid, mergeHead, previous = null,
  rechecks = [], decisions = [], objections = [], answers = [], notChecked = [], fixRound, attribution = new Map(), links = new Map() }) {
  const findings = addressed(confirmed.map(entry => ({ ...describe(entry), ...attribution.get(entry),
    ...(links.has(entry.item) ? { linkedId: links.get(entry.item), status: 'still_present' } : {}) })), previous);
  for (const prior of [...(previous?.blockers ?? []), ...(previous?.pendingRechecks ?? [])]) {
    if (prior.rule === 'finding' && !findings.some(item => item.id === prior.id) && rechecks.some(item => item?.finding_id === prior.id && item.status === 'still_present')) findings.push({ ...prior });
  }
  for (const objection of objections) {
    if (!findings.some(item => item.id === objection.findingId) && verdict.causes?.some(cause => cause.reason.startsWith('OBJECTION_UPHELD: ' + objection.id + ' '))) findings.push({ ...objection.finding });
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
  const handoff = verdict.transition === 'FULL_REVIEW' && !findings.length && !unresolved.length;
  if (handoff) actions.add('FULL_REVIEW');
  if (!handoff && !verdict.pass && !findings.length && !unresolved.length) {
    unresolved.push(describe({ rule: 'procedural', item: { reason: verdict.reasons.join('; ') } }));
  }
  const round = compareRound({ previous, rechecks, findings, objections, assertions });
  if (round.pendingRechecks.length) {
    const pending = new Set(round.pendingRechecks.map(item => item.id));
    assertions.pending = openAssertions(previous).filter(item => pending.has(item.id));
  }
  for (const entry of round.blockers) actions.add(RULES[entry.rule].action);
  if (round.blockers.length) actions.add('DISPUTE');
  if (unresolved.length) actions.add('RESUME');
  const stopAutomatic = !handoff && !verdict.pass && round.noProgress >= 2;
  return {
    version: POLICY_VERSION, policyDigest: POLICY_DIGEST, headOid, treeOid, ...(mergeHead && { mergeHead }), taskId, previousRunId: previous?.runId ?? null,
    round: (previous?.round ?? 0) + 1, verdict: verdict.verdict, verdictClass: verdict.verdictClass ?? null,
    ...(fixRound ? { fixRound } : {}),
    ...(verdict.verification ? { verification: verdict.verification } : {}),
    conditional: (verdict.conditional ?? []).map(item => ({ ...describe({ rule: 'coverage', item }), condition: 'Verify the applicable test harness first' })),
    advisories: (verdict.advisories ?? []).map(item => describe({ rule: 'coverage', item })),
    ...round, assertions, late, stopAutomatic, actions: stopAutomatic ? ['ESCALATE', ...actions] : [...actions], unresolved, notChecked: [...new Set([...notChecked, ...unresolved.map(entry => entry.observed)])],
    unexpectedAnswers: answers.filter(answer => !objections.some(row => row.id === answer?.objection_id)),
    decisions, objections: objections.map(({ id, hash, findingId }) => ({ id, hash, findingId, answers: answers.filter(answer => answer?.objection_id === id) })),
  };
}

// Rendering is deliberately downstream of admission. Never turn a remaining
// question or a late measurement into a blocker by including it in the plan.
export function reviewChecklist(response) {
  const steps = [];
  function add(rule, action, items, advisory = false) {
    if (!Array.isArray(items)) return;
    items = items.filter(item => item && typeof item === 'object');
    if (!items.length) return;
    steps.push({ rule, action, count: items.length, ...(advisory ? { advisory } : {}), items: items.map(item => ({
      ...item, path: item.paths?.[0] ?? null, line: item.line ?? null,
      field: item.measurement?.field ?? item.symbol ?? null, closingCheck: item.closingCheck ?? null,
    })) });
  }
  const rules = new Set(['finding', 'coverage', 'maintainability', 'evidence', 'context', 'budget', 'procedural',
    ...response.blockers.map(item => item.rule ?? 'unknown')]);
  for (const rule of rules) add(rule, Object.hasOwn(RULES, rule) ? RULES[rule].action : 'INSPECT',
    response.blockers.filter(item => (item.rule ?? 'unknown') === rule));
  add('procedural', 'INSPECT', response.unresolved);
  add('conditional', 'CHECK_TEST_ENVIRONMENT', response.conditional, true);
  add('pending', 'RECHECK', response.pendingRechecks, true);
  add('advisory', 'INSPECT', response.advisories, true);
  add('late', 'REVIEW_LATE', response.late, true);
  return steps;
}

const cell = value => text(value).replaceAll('|', '\\|').replaceAll('<', '&lt;').replaceAll('REVIEW_RESULT=', 'REVIEW_RESULT&#61;').replace(/[\x00-\x1f\x7f]/gu, ' ');
export function appendDecisionReport(markdown, response) {
  const rows = [];
  const plan = response.fixRound;
  if (plan?.previousTreeOid) rows.push(`- Fix round: ${plan.mode}; ${plan.reusedFacts.length} literal searches reused; invalidations: ${plan.invalidations.map(row => row.reason).join(', ') || 'none'}. No prior verdict transferred.`);
  for (const step of reviewChecklist(response)) for (const entry of step.items) {
    rows.push(`- ${cell(entry.id)} [${cell(step.rule)}; ${step.advisory ? 'advisory' : cell(entry.status ?? 'unresolved')}]: ${cell(entry.paths?.join(', '))}:${cell(entry.line)} ${cell(entry.observed)} → ${cell(entry.closingCheck)}`);
    if (entry.witness) rows.push(`  - Previous witness: ${cell(entry.witness.path)}:${entry.witness.line} — ${cell(entry.witness.reason)}`);
  }
  for (const item of response.history) rows.push(`- Prior ${cell(item.id)}: ${cell(item.status)} ${cell(item.evidence)}`);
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
