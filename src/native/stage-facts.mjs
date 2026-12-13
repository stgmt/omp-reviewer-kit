// A compact join over the host checklist and the Scout's existing evidence, not
// another inventory of the snapshot. No match here ever decides a coverage gap.
import { sanitizePromptToken } from '../domain/prompt-token.mjs';

const list = value => Array.isArray(value) ? value : [];

function uncompletedPaths(paths, scout) {
  const completed = new Set(list(scout?.completion?.completed_paths));
  const declared = new Set(list(scout?.changed_paths));
  return paths.filter(path => !completed.has(path) || !declared.has(path));
}

// Legacy embedders predate Scout completion. The native runner always requires
// the current protocol, including for entries restored from older journals.
export function scoutComplete(paths, data, protocol) {
  if (!paths) return true;
  if (protocol === 'legacy' && !Object.hasOwn(data ?? {}, 'completion') && !Object.hasOwn(data ?? {}, 'change_goal')) return true;
  const completion = data?.completion;
  const text = value => typeof value === 'string' && value.trim().length > 0;
  const substantive = list(data?.invariants).some(text) || list(data?.test_evidence).some(text)
    || list(data?.coverage_map).some(row => text(row?.behavior)) || list(data?.non_coverable_items).some(row => text(row?.reason))
    || list(data?.claims).some(row => text(row?.claim)) || list(data?.declared_checks).some(row => text(row?.selector));
  return text(data?.change_goal) && substantive && list(data?.changed_paths).length === paths.length
    && list(completion?.completed_paths).length === paths.length
    && Array.isArray(completion?.unresolved) && !completion.unresolved.length
    && uncompletedPaths(paths, data).length === 0;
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
