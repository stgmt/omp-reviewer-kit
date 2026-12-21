import { isTestPath } from '../domain/suspicion-map.mjs';
import { StageInputs } from './stage-inputs.mjs';

const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim().length > 0;
const confirms = disposition => disposition === 'confirmed' || disposition === 'still_present';
const dispositions = new Set(['confirmed', 'still_present', 'rejected', 'fixed', 'not_proven']);

function coverageException(gap, classes, testHarness) {
  if (gap.severity === 'advisory') return 'advisory';
  const file = String(gap.file_path ?? '').replaceAll('\\', '/');
  const fileClass = classes.get(file) ?? gap.file_class;
  if (fileClass === 'test' || (!fileClass && isTestPath(file))) return 'test';
  if (testHarness === 'absent' || gap.test_harness === 'absent') return 'absent harness';
  return null;
}

// The verifier echoes a bare ID, not a lane-qualified tuple. Reserve all real
// names first so a hunter cannot accidentally shadow a generated ID or reuse-N.
export function verifierQuestions(options) {
  const { profile, hunters, duplicates, prior, objections, fileClasses, testHarness, authorContext } = StageInputs.from(options);
  const items = [], diagnostics = [];
  const classes = new Map(list(fileClasses).map(row => [row.path, row.fileClass]));
  const counts = new Map();
  const reserve = id => counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const { data } of list(hunters)) {
    for (const row of list(data?.candidates)) reserve(row?.candidate_id);
    for (const row of list(data?.coverage_gaps)) reserve(row?.coverage_id);
  }
  const reuseIds = list(duplicates).map((_, i) => `reuse-${i + 1}`);
  reuseIds.forEach(reserve);
  const priorIds = new Set(list(prior).flatMap(row => [row?.id, row?.finding?.id]).filter(text));
  priorIds.forEach(reserve);
  const candidateIds = [];
  function address(row, lane, kind, index) {
    const field = kind === 'coverage' ? 'coverage_id' : 'candidate_id';
    const nativeId = row?.[field];
    let id = nativeId;
    if (!text(nativeId) || counts.get(nativeId) > 1) {
      id = `host-${kind}-${lane}-${index + 1}`;
      while (counts.has(id)) id += '-';
      reserve(id);
      if (!text(nativeId)) diagnostics.push(`missing source ID: ${id}`);
    }
    if (kind === 'coverage' && (profile !== 'full' || lane !== 'correctness')) {
      diagnostics.push(`excluded coverage ${id}: incompatible profile or lane (${profile}/${lane})`);
      return null;
    }
    const exception = kind === 'coverage' ? coverageException(row ?? {}, classes, testHarness) : null;
    if (exception) diagnostics.push(`optional coverage ${id}: ${exception}`);
    items.push({ id, nativeId, lane, kind, required: !exception, exception });
    if (kind === 'candidate') candidateIds.push(id);
    return { ...row, [field]: id };
  }
  const addressed = list(hunters).map(({ lane, data }) => ({ lane, data: data && { ...data,
    candidates: list(data.candidates).map((row, i) => address(row, lane, 'candidate', i)),
    coverage_gaps: list(data.coverage_gaps).map((row, i) => address(row, lane, 'coverage', i)).filter(Boolean),
  } }));
  for (const id of reuseIds) items.push({ id, kind: 'reuse', lane: 'reuse', required: false });
  for (const id of priorIds) items.push({ id, kind: 'prior', required: false });
  for (const row of list(objections)) items.push({ id: row.id, hash: row.hash, kind: 'objection', required: false });
  if (authorContext?.intent?.status === 'known') {
    list(authorContext.intent.checks).forEach((_, i) => items.push({ id: `C${i + 1}`, kind: 'intent', required: false }));
  }
  return { schema: 'verifier-questions@1', profile, hunters: addressed, duplicates: list(duplicates), prior: list(prior),
    objections: list(objections), items, diagnostics, candidateIds: [...candidateIds, ...reuseIds],
    coverageGaps: addressed.flatMap(row => list(row.data?.coverage_gaps)) };
}

// Detailed confirmation and a confirming disposition are two views of one
// outcome. Multiple answers in the same representation are still duplicates.
function answerStatus(question, answers) {
  if (!answers.length) return 'missing';
  if (answers.some(row => !dispositions.has(row.status))) return 'invalid';
  if (new Set(answers.map(row => confirms(row.status) ? 'confirmed' : row.status)).size > 1) return 'conflict';
  if (new Set(answers.map(row => row.source)).size < answers.length) return 'duplicate';
  if (question.kind === 'coverage' && answers.every(row => row.source === 'decision')) return 'missing';
  return answers[0].status;
}

function independentEvidence(row) {
  return ['candidate_id', 'lane', 'title', 'file_path', 'observed_behavior', 'expected_behavior', 'trigger_scenario', 'impact']
    .every(key => text(row?.[key])) && ['P1', 'P2'].includes(row.priority) && list(row.evidence).some(text)
    && Number.isSafeInteger(row.line_start) && row.line_start > 0 && Number.isSafeInteger(row.line_end) && row.line_end >= row.line_start;
}

// Trace answers governed by other protocols, without turning a legacy alias
// into proof that an objection, previous finding or intent check was resolved.
function traceRelated(items, data, answers, diagnostics) {
  for (const item of items) {
    const { id, kind } = item;
    let rows;
    if (kind === 'prior') {
      rows = list(data?.prior_checks).filter(row => row?.finding_id === id);
      if (!rows.length) rows = list(data?.decisions).filter(row => row?.candidate_id === id);
    } else if (kind === 'objection') rows = list(data?.objection_answers).filter(row => row?.objection_id === id);
    else if (kind === 'intent') rows = list(data?.intent_checks).filter(row => row?.id === id);
    else continue;
    let status = rows[0]?.status ?? rows[0]?.disposition ?? 'missing';
    if (rows.length > 1) status = 'duplicate';
    else if (kind === 'objection' && rows.length && rows[0].objection_hash !== item.hash) status = 'stale';
    answers.push({ id, kind, status });
    if (['missing', 'duplicate', 'stale'].includes(status)) diagnostics.push(`${status} ${kind}: ${id}`);
  }
}

// No gate policy here. Callers may record issues in shadow mode or enforce the
// versioned candidate/coverage set. Prior, objection and intent have their own gates.
export function verifierAudit(questions, verifierData) {
  const issues = [], diagnostics = [...questions.diagnostics], answers = [];
  const confirmedFindings = [], independentFindings = [];
  const review = questions.items.filter(item => ['candidate', 'coverage', 'reuse'].includes(item.kind));
  const byId = new Map(review.map(item => [item.id, item]));
  const rows = new Map(review.map(item => [item.id, []]));
  const prior = new Set(questions.items.filter(item => item.kind === 'prior').map(item => item.id));
  for (const row of list(verifierData?.confirmed_findings)) {
    const id = row?.candidate_id;
    let item = byId.get(id);
    confirmedFindings.push(row);
    if (!item && !prior.has(id) && independentEvidence(row)) {
      item = { id, kind: 'independent', lane: row.lane, required: false };
      byId.set(id, item);
      review.push(item);
      rows.set(id, []);
    }
    if (item?.kind === 'independent') independentFindings.push(row);
    if (!item) {
      if (!prior.has(id)) issues.push(`unknown finding: ${id}`);
    } else if (item.kind === 'coverage' || (row.lane && item.lane !== row.lane)) {
      (item.required ? issues : diagnostics).push(`wrong source for finding: ${id}`);
    } else rows.get(id).push({ source: 'finding', status: 'confirmed', row });
  }
  for (const row of list(verifierData?.decisions)) {
    const id = row?.candidate_id;
    if (byId.has(id)) rows.get(id).push({ source: 'decision', status: row.disposition, row });
    else if (!prior.has(id)) issues.push(`unknown decision: ${id}`);
  }
  for (const status of ['confirmed', 'rejected']) {
    for (const row of list(verifierData?.[`${status}_coverage_gaps`])) {
      const id = row?.coverage_id;
      if (byId.get(id)?.kind === 'coverage') rows.get(id).push({ source: 'gap', status, row });
      else issues.push(`unknown coverage: ${id}`);
    }
  }
  for (const item of review) {
    const responses = rows.get(item.id);
    const status = answerStatus(item, responses);
    answers.push({ id: item.id, kind: item.kind, status });
    if (!dispositions.has(status)) (item.required ? issues : diagnostics).push(`${status} ${item.kind}: ${item.id}`);
    if (item.kind !== 'coverage' && !responses.some(row => row.source === 'finding')) {
      const confirmed = responses.find(row => confirms(row.status));
      if (confirmed) confirmedFindings.push(confirmed.row);
    }
  }
  traceRelated(questions.items, verifierData, answers, diagnostics);
  return { issues, diagnostics, answers, confirmedFindings, independentFindings };
}
