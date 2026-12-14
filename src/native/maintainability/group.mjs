// Deterministic grouping: maximal parameter groups whose occurrences cross the support threshold.
// No model, no heuristics over meaning: subsets, counts, and the maximality rule of the spec.

const GENERATED_SEGMENTS = new Set(['dist', 'build', 'out', 'coverage', 'vendor', 'generated', 'upstream']);
const GENERATED_SUFFIXES = ['.min.js', '.min.mjs', '.bundle.js', '.generated.js', '.generated.mjs', '.g.js'];

/** A path the analysis never turns into a candidate: a build product or a checked-in bundle. */
export function isGeneratedPath(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some(segment => GENERATED_SEGMENTS.has(segment))) return true;
  const base = segments[segments.length - 1] ?? '';
  return GENERATED_SUFFIXES.some(suffix => base.endsWith(suffix));
}

// Apply identical eligibility, support and maximality rules on both sides, before the delivery cap.
function collectCandidates({ signatures, classOf, changed, config, supportComplete, mirrorPaths = [], includeUntouched = false }) {
  const mirrors = new Set(mirrorPaths);
  const excluded = [];
  const kept = [];
  for (const signature of signatures) {
    if (mirrors.has(signature.path)) {
      excluded.push({ path: signature.path, ground: 'mirror-copy' });
      continue;
    }
    if (isGeneratedPath(signature.path)) {
      excluded.push({ path: signature.path, ground: 'generated' });
      continue;
    }
    if (signature.params.length > config.maxSignatureParams) {
      excluded.push({ path: signature.path, ground: 'oversized-signature' });
      continue;
    }
    // A test signature never counts as support, whether or not any group survives; it still
    // enters grouping so a mixed group can carry its contract-test evidence.
    if (classOf(signature.path) === 'test') excluded.push({ path: signature.path, ground: 'test-class' });
    kept.push(signature);
  }

  const byLanguage = new Map();
  for (const signature of kept) {
    const list = byLanguage.get(signature.language) ?? [];
    list.push(signature);
    byLanguage.set(signature.language, list);
  }

  const candidates = [];
  for (const [language, list] of [...byLanguage.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const index = new Map();
    list.forEach((signature, position) => {
      const names = signature.params;
      const upper = Math.min(config.maxGroupSize, names.length);
      for (let size = config.minSize; size <= upper; size += 1) {
        for (const combination of combinations(names, size)) {
          const key = combination.join('\u0000');
          const entry = index.get(key) ?? { params: combination, occurrences: new Set() };
          entry.occurrences.add(position);
          index.set(key, entry);
        }
      }
    });
    const maximal = maximalEntries(index, list, config, classOf);
    for (const entry of maximal) {
      const occurrences = [...entry.occurrences]
        .map(position => list[position])
        .sort(compareOccurrence);
      // A test file is a property of the suite, never support for a duplication claim. It stays in
      // the occurrence list of a mixed group as the contract-test evidence the centralization
      // exemption reads, but only the non-test sites count toward the threshold and the support.
      const moduleOccurrences = occurrences.filter(occurrence => classOf(occurrence.path) !== 'test');
      if (moduleOccurrences.length < config.minSupport) continue;
      // A test occurrence is evidence for centralization, not a staging site: it carries no site
      // fingerprint and no baseline row, so counting it as touched would make the delta unknown.
      const sites = moduleOccurrences.filter(occurrence => changed.has(occurrence.path));
      const touched = sites.length;
      if (!includeUntouched) {
        if (touched === 0) continue;
      }
      candidates.push({
        language,
        params: entry.params,
        support: moduleOccurrences.length,
        supportComplete,
        stagedTouchCount: touched,
        sites,
        occurrences: occurrences.map(occurrence => ({
          testClass: classOf(occurrence.path) === 'test',
          path: occurrence.path,
          lineStart: occurrence.lineStart,
          lineEnd: occurrence.lineEnd,
          inStagedDiff: changed.has(occurrence.path),
          role: occurrence.role,
        })),
      });
    }
  }

  return { candidates, excluded };
}

const groupKey = group => JSON.stringify([group.language, group.params]);
const siteKey = site => JSON.stringify([site.path, site.role, site.name, site.site]);

// Outside the changed paths both sides share the very same signatures. Inside, consume
// each matching site once: removing one consumer cannot pay for adding a different one.
function compareGroup(current, previous) {
  if (!previous || precisionGround(previous)) return 'introduced';
  if (current.sites.some(site => !site.site) || previous.sites.some(site => !site.site)) return 'unknown';
  const counts = new Map();
  for (const site of previous.sites) {
    const key = siteKey(site);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const site of current.sites) {
    const key = siteKey(site);
    if (!counts.get(key)) return 'worsened';
    counts.set(key, counts.get(key) - 1);
  }
  return current.support === previous.support ? 'unchanged' : 'improved';
}

/**
 * Records every signature the analysis refuses, with the ground, then groups what is left.
 *
 * @param {{
 *   signatures: Array<object>,
 *   classOf: (filePath: string) => string,
 *   changedPaths: string[],
 *   config: object,
 *   supportComplete: boolean,
 *   mirrorPaths?: string[],
 *   baseline?: { signatures?: object[], mirrorPaths?: string[], reason?: string },
 * }} input
 * @returns {{
 *   groups: Array<{
 *     groupId: string, language: string, params: string[], support: number,
 *     supportComplete: boolean, stagedTouchCount: number, occurrences: Array<object>,
 *   }>,
 *   excluded: Array<{ path: string, ground: string }>,
 *   dropped: number,
 *   delta: object,
 *   belowSignal: Array<{ params: string[], support: number, stagedTouchCount: number, ground: string, at: string }>,
 *   belowSignalByReason: { 'foreign-signature': number, 'single-definition': number, 'parameter-pair': number },
 * }}
 */
export function groupClumps({ signatures, classOf, changedPaths, config, supportComplete, mirrorPaths = [], baseline }) {
  const changed = new Set(changedPaths);
  const options = { classOf, config, supportComplete, changed };
  const { candidates, excluded } = collectCandidates({ ...options, signatures, mirrorPaths });
  const before = new Map();
  if (baseline?.signatures && candidates.length) {
    const head = collectCandidates({
      ...options, includeUntouched: true, mirrorPaths: baseline.mirrorPaths,
      signatures: [...signatures.filter(site => !changed.has(site.path)), ...baseline.signatures],
    });
    for (const group of head.candidates) before.set(groupKey(group), group);
  }
  const delta = {
    status: baseline?.signatures ? 'compared' : 'unknown', reason: baseline?.reason ?? null,
    unchanged: 0, improved: 0, introduced: 0, worsened: 0, unknown: 0,
  };

  // Delivered candidates must carry a maintenance cost the model can confirm, and the signal is
  // structural, not a threshold: a repetition lives in this repository only when the same group is
  // declared by two or more of its own functions; one declaration plus its callers is a signature,
  // and a pair of parameters is an ambient convention (`{cwd, env}`, `{dir, force}`). Candidates
  // that fail this stay in the file with their ground, counted, so nothing vanishes silently.
  const belowSignal = [];
  const signalKinds = { 'foreign-signature': 0, 'single-definition': 0, 'parameter-pair': 0 };
  const survivors = [];
  for (const candidate of candidates) {
    const ground = precisionGround(candidate);
    if (ground === null) {
      const change = baseline?.signatures ? compareGroup(candidate, before.get(groupKey(candidate))) : 'unknown';
      delta[change] += 1;
      if (change === 'unchanged' || change === 'improved') continue;
      // Neither source nor the private comparison evidence belongs in the candidate file.
      const { sites, ...entry } = candidate;
      survivors.push(entry);
      continue;
    }
    signalKinds[ground] += 1;
    belowSignal.push({
      params: candidate.params,
      support: candidate.support,
      stagedTouchCount: candidate.stagedTouchCount,
      ground,
      at: `${candidate.occurrences[0]?.path ?? '?'}:${candidate.occurrences[0]?.lineStart ?? 0}`,
    });
  }

  // A pre-verdict the code can defend, so the stage spends its reads where the evidence is thin:
  // `pass-through` is decided by MR-08 (a pure forwarding chain creates no cost) and needs no model
  // turn at all; `staged-declarations` means two declarations sit in files this change touches, which the
  // table already shows; the rest need a look at their declaration sites.
  for (const candidate of survivors) {
    Object.assign(candidate, triageOf(candidate));
  }

  const order = { 'staged-declarations': 0, 'in-file-repetition': 1, 'cross-file-clump': 2, 'pass-through': 3 };
  survivors.sort((a, b) => {
    const byTriage = (order[a.preVerdict] ?? 9) - (order[b.preVerdict] ?? 9);
    if (byTriage !== 0) return byTriage;
    if (b.support !== a.support) return b.support - a.support;
    if (b.params.length !== a.params.length) return b.params.length - a.params.length;
    const left = a.params.join(',');
    const right = b.params.join(',');
    return left < right ? -1 : left > right ? 1 : 0;
  });

  const delivered = survivors.slice(0, config.maxGroups);
  const preVerdicts = { 'staged-declarations': 0, 'in-file-repetition': 0, 'cross-file-clump': 0, 'pass-through': 0 };
  for (const entry of delivered) preVerdicts[entry.preVerdict] += 1;

  return {
    groups: delivered.map((entry, position) => ({ groupId: `g${position + 1}`, ...entry })),
    preVerdicts,
    delta,
    excluded,
    // Groups beyond the ceiling are reported, never dropped silently: the analysis is partial then.
    dropped: survivors.length - delivered.length,
    belowSignal,
    belowSignalByReason: signalKinds,
  };
}

/**
 * What the artifact can already say about a delivered group. `forwardingOnly` is MR-08's fourth
 * blocking condition answered by role alone: a chain where every occurrence is a forwarder passes the
 * set on and decides nothing about it. `preVerdict` orders the stage's work: the change's own
 * duplicated declaration first, then a repetition inside one file, then one across files, then the
 * pass-through chains the code has already settled.
 *
 * @param {{ occurrences: Array<{ role: string, path: string, inStagedDiff: boolean }> }} candidate
 * @returns {{ forwardingOnly: boolean, preVerdict: 'pass-through'|'staged-declarations'|'in-file-repetition'|'cross-file-clump' }}
 */
export function triageOf(candidate) {
  // Test occurrences are contract evidence only: they never make a group
  // forwarding-only or raise its declaration count.
  const occurrences = candidate.occurrences.filter(occurrence => occurrence.testClass !== true);
  const declarations = occurrences.filter(occurrence => occurrence.role === 'definition' || occurrence.role === 'forwarder');
  const forwardingOnly = occurrences.length > 0 && occurrences.every(occurrence => occurrence.role === 'forwarder');
  if (forwardingOnly) return { forwardingOnly: true, preVerdict: 'pass-through' };
  const inDiffDeclarations = declarations.filter(occurrence => occurrence.inStagedDiff).length;
  if (inDiffDeclarations >= 2) return { forwardingOnly: false, preVerdict: 'staged-declarations' };
  const files = new Set(declarations.map(occurrence => occurrence.path));
  return { forwardingOnly: false, preVerdict: files.size >= 2 ? 'cross-file-clump' : 'in-file-repetition' };
}

/**
 * Why a maximal group is not worth a model's judgment, or `null` when it is. The three grounds are
 * the ones every recorded review re-derived by hand for whole runs: a group whose every occurrence is
 * a call names a dependency's option bag, a group declared by exactly one function is that function's
 * signature plus its callers, and a two-parameter group is an ambient pair, not a clump.
 *
 * @param {{ params: string[], occurrences: Array<{ role: string }> }} candidate
 * @returns {'foreign-signature'|'single-definition'|'parameter-pair'|null}
 */
export function precisionGround(candidate) {
  const definitions = candidate.occurrences
    .filter(occurrence => occurrence.testClass !== true)
    .filter(occurrence => occurrence.role === 'definition' || occurrence.role === 'forwarder').length;
  if (definitions === 0) return 'foreign-signature';
  if (definitions === 1) return 'single-definition';
  if (candidate.params.length < 3) return 'parameter-pair';
  return null;
}

/**
 * A group is kept only when no strict superset has at least the same support. Supersets are looked
 * up in the index by key, generated only from the signatures that already carry the group, so the
 * cost follows the occurrences rather than the whole index.
 */
function maximalEntries(index, list, config, classOf) {
  // Support counts module sites only: a test occurrence must not make a smaller
  // parameter set look as strong as, or stronger than, a strict superset.
  const supportOf = entry => [...entry.occurrences].filter(position => classOf(list[position].path) !== 'test').length;
  const kept = [];
  for (const entry of index.values()) {
    const support = supportOf(entry);
    if (entry.occurrences.size < config.minSupport) continue;
    let dominated = false;
    for (const position of entry.occurrences) {
      const names = list[position].params;
      const upper = Math.min(config.maxGroupSize, names.length);
      for (const combination of supersetsOf(entry.params, names, upper)) {
        const other = index.get(combination.join('\u0000'));
        if (other && other !== entry && supportOf(other) >= support) {
          dominated = true;
          break;
        }
      }
      if (dominated) break;
    }
    if (!dominated) kept.push(entry);
  }
  return kept;
}

/** Every combination of `names` that contains all of `params`, for sizes above `params.length`. */
function supersetsOf(params, names, upper) {
  const rest = names.filter(name => !params.includes(name));
  const out = [];
  for (let size = params.length + 1; size <= upper; size += 1) {
    const extra = size - params.length;
    if (extra > rest.length) break;
    for (const addition of combinations(rest, extra)) out.push([...params, ...addition].sort());
  }
  return out;
}

function combinations(names, size) {
  const out = [];
  const pick = (start, current) => {
    if (current.length === size) {
      out.push([...current]);
      return;
    }
    for (let position = start; position < names.length; position += 1) {
      current.push(names[position]);
      pick(position + 1, current);
      current.pop();
    }
  };
  pick(0, []);
  return out;
}

function compareOccurrence(a, b) {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.lineStart !== b.lineStart) return a.lineStart - b.lineStart;
  return a.role < b.role ? -1 : a.role > b.role ? 1 : 0;
}
