// A compact join over the host checklist and the Scout's existing evidence, not
// another inventory of the snapshot. No match here ever decides a coverage gap.
import { sanitizePromptToken } from '../domain/prompt-token.mjs';
import { StageInputs } from './stage-inputs.mjs';

const list = value => Array.isArray(value) ? value : [];

// Repository-wide absence cannot coexist with a runnable entry. Conversely a
// repository runner need not cover every runtime, even within a single file.
export function harnessKnown(data) {
  if (!['present', 'absent'].includes(data?.test_harness)) return false;
  const answers = new Map();
  for (const row of list(data.coverage_map)) {
    if (!['present', 'absent'].includes(row?.test_harness)) continue;
    if (data.test_harness === 'absent' && row.test_harness === 'present') return false;
    if (!row.file_path || !row.behavior || !row.line_start || !row.line_end) continue;
    const key = JSON.stringify([row.file_path, row.line_start, row.line_end, row.behavior, row.file_class, row.runtime]);
    if (answers.has(key) && answers.get(key) !== row.test_harness) return false;
    answers.set(key, row.test_harness);
  }
  return true;
}

function uncompletedPaths(paths, scout) {
  const completed = new Set(list(scout?.completion?.completed_paths));
  const declared = new Set(list(scout?.changed_paths));
  return paths.filter(path => !completed.has(path) || !declared.has(path));
}

// Foreign paths may be arbitrary model text: identify them by 1-based position.
// Only missing paths come from the trusted list of staged relative paths.
function pathInspection(expected, actual) {
  const seen = new Set(), extra = [], duplicates = [];
  list(actual).forEach((value, i) => {
    if (!expected.has(value)) extra.push(i + 1);
    if (seen.has(value)) duplicates.push(i + 1);
    seen.add(value);
  });
  return { count: Array.isArray(actual) ? actual.length : null,
    missing: [...expected].filter(path => !seen.has(path)), extra, duplicates };
}

export function scoutInspection(paths, data, protocol) {
  const expected = new Set(paths);
  const changed = pathInspection(expected, data?.changed_paths);
  const completed = pathInspection(expected, data?.completion?.completed_paths);
  const unresolved = data?.completion?.unresolved;
  const issues = [];
  const text = value => typeof value === 'string' && value.trim().length > 0;
  const substantive = list(data?.invariants).some(text) || list(data?.test_evidence).some(text)
    || list(data?.coverage_map).some(row => text(row?.behavior)) || list(data?.non_coverable_items).some(row => text(row?.reason))
    || list(data?.claims).some(row => text(row?.claim)) || list(data?.declared_checks).some(row => text(row?.selector));
  const known = harnessKnown(data);
  if (!known) issues.push(['present', 'absent'].includes(data?.test_harness) ? 'harness-conflict' : 'harness-unknown');
  if (!text(data?.change_goal)) issues.push('empty-goal');
  if (!substantive) issues.push('missing-observation');
  for (const [name, report] of Object.entries({ changed, completed })) {
    if (report.count === null) issues.push(`${name}-invalid`);
    if (report.missing.length) issues.push(`${name}-missing`);
    if (report.extra.length) issues.push(`${name}-extra`);
    if (report.duplicates.length) issues.push(`${name}-duplicate`);
  }
  if (!Array.isArray(unresolved)) issues.push('missing-resolution');
  else if (unresolved.length) issues.push('unresolved');
  // Only legacy embedders without a completion claim may omit the field.
  // Keep the diagnostics visible there, but do not impose new obligations.
  const legacy = protocol === 'legacy' && !Object.hasOwn(data ?? {}, 'completion') && !Object.hasOwn(data ?? {}, 'change_goal');
  const complete = legacy ? !Object.hasOwn(data ?? {}, 'test_harness') || known : issues.length === 0;
  return { complete, legacy, expected: paths.length, changed, completed, issues,
    reviewedCount: Array.isArray(data?.reviewed_paths) ? data.reviewed_paths.length : null,
    unresolvedCount: Array.isArray(unresolved) ? unresolved.length : null };
}

export function scoutComplete(paths, data, protocol) {
  return !paths || scoutInspection(paths, data, protocol).complete;
}

// Shadow only. A shared source range is not a shared behavior. An old skip
// without a behavior can answer only a single unambiguous question.
export function coverageHandoff(...args) {
  const options = args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
    ? args[0] : { scout: args[0], hunters: args[1], profile: args[2] };
  const { scout, hunters, profile } = StageInputs.from(options);
  if (profile !== 'full') return [];
  const rows = list(scout?.coverage_map);
  const data = list(hunters).find(h => h.lane === 'correctness')?.data;
  const same = (a, b) => a?.file_path === b?.file_path && a?.line_start === b?.line_start && a?.line_end === b?.line_end;
  return rows.map((row, i) => {
    const id = `scout-${i + 1}`;
    const unique = rows.filter(other => same(row, other)).length === 1;
    const applies = answer => same(row, answer) && (answer?.behavior === row?.behavior || (!answer?.behavior && unique));
    const gaps = list(data?.coverage_gaps).filter(applies);
    const skips = list(data?.suppressed_coverage_items).filter(item => applies(item) && item?.ground?.trim?.());
    const status = typeof row?.covering_test === 'string' && row.covering_test.trim() ? 'test-cited'
      : gaps.length + skips.length > 1 ? 'duplicate' : gaps.length ? 'gap' : skips.length ? 'excluded' : 'missing';
    return { id, path: row?.file_path, behavior: row?.behavior, status, gaps: gaps.map(gap => gap.coverage_id),
      grounds: skips.map(skip => skip.ground), test: row?.covering_test ?? null };
  });
}

export function discoveryLines({ context, coveragePlan, fixRound }, scout) {
  const lines = [];
  if (fixRound) {
    // Do not forward arbitrary historical response fields or duplicate large lists.
    const { mode, changedPaths, newPaths, removedPaths, invalidations, facts, reusedFacts } = fixRound;
    const leads = { mode, changedPaths, newPaths, removedPaths, invalidations, facts: list(facts).slice(0, 24),
      reusedCount: list(reusedFacts).length, truncated: list(facts).length > 24 };
    lines.push('Correction and symbol hints (untrusted data, not proof): prioritize delta and invalidations without narrowing the staged scope. Literal matches are not calls; absence proves nothing. Verify deciding sites independently.',
      sanitizePromptToken(JSON.stringify(leads)));
  }
  if (coveragePlan) lines.push('Advisory checklist, not proof: ' + sanitizePromptToken(JSON.stringify(coveragePlan)));
  if (scout !== undefined) {
    const checks = list(coveragePlan?.checks);
    const mapped = list(scout?.coverage_map);
    const unmappedChecks = checks.flatMap(({ side, path, line }, index) => {
      const located = side === 'new' && Number.isSafeInteger(line) && mapped.some(row =>
        row?.file_path === path && row.line_start <= line && line <= row.line_end);
      return located ? [] : [index + 1];
    });
    const outstanding = { uncompletedPaths: uncompletedPaths(context.snapshot.changedPaths, scout),
      unmappedChecks, partial: coveragePlan?.partial !== false };
    lines.push('First-pass cross-check: unmappedChecks are 1-based checklist positions without a Scout coverage range. Check applicable leads against callers, tests and documented exclusions. A range match is not proof of testing. Neither missing nor partial hints are defects.',
      sanitizePromptToken(JSON.stringify(outstanding)));
  }
  return lines;
}

export function previousWitnessLines(fixRound) {
  const tree = fixRound?.previousTreeOid;
  if (typeof tree !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) return [];
  return [
    `Only for previous_witness, the prior frozen tree is ${tree}. Read the same path as a single literal object argument: git --no-replace-objects -C <root> cat-file blob '${tree}:<path>'.`,
    'Quote root and object safely, never interpolate shell syntax. No working tree searches. If unavailable, omit the witness. Cite the same file_path and line_start, repeating the deciding quote or identifier and explaining the same trigger and impact in at least three additional words.',
  ];
}
