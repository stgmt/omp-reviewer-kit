import { runStagedGit } from '../../infra/git-index-identity.mjs';
import { isTestPath } from '../../domain/suspicion-map.mjs';
import { analyzeAssertionFile } from './assertion-anchor.mjs';
import { inspectDisclosure } from './disclosure.mjs';

// Only newly presented, named internal observations with concrete test targets.
// This checks where the named test is defined, not whether it ran or passed.
export async function inspectBootstrap(options) {
  const { repo, env, headOid, baseEvidence, stagedEvidence } = options;
  const reasons = [], references = [];
  if (stagedEvidence?.status !== 'valid') {
    // An evidence-only change that carries no valid staged manifest/records pair
    // (including a self-declared staged owner waiver) must fail closed here:
    // the normal evidence-admission block skips this state for evidence-only diffs.
    reasons.push(`evidence not proven: ${stagedEvidence?.reason ?? `staged evidence ${stagedEvidence?.status ?? 'missing'}`}`);
    return { reasons, references };
  }
  const { snapshots, issues } = inspectDisclosure(stagedEvidence.records);
  const lines = stagedEvidence.records.split(/\r?\n/u);
  const before = (baseEvidence?.records ?? '').split(/\r?\n/u);
  const prior = new Set((baseEvidence?.sections ?? []).map(s => before.slice(s.startLine - 1, s.endLine).join('\n').trimEnd()));
  // Rows already admitted in an internal-test base section stay admitted when the
  // author appends a new row to that same section; only newly presented rows need
  // a fresh definition lookup in HEAD or the disclosed following source.
  const priorRows = new Set((baseEvidence?.sections ?? [])
    .flatMap(s => before.slice(s.startLine - 1, s.endLine).map(line => line.trim().replace(/^[-*]\s+/u, '')))
    .filter(Boolean));
  const names = new Map();
  async function defined(file, name) {
    if (!headOid) return false;
    if (!names.has(file)) {
      try {
        const source = await runStagedGit(repo, env, ['cat-file', 'blob', `${headOid}:${file}`]);
        names.set(file, new Set(analyzeAssertionFile(source.toString('utf8'), file).tests.filter(test => !test.skipped).map(test => test.name)));
      } catch { names.set(file, new Set()); }
    }
    return names.get(file).has(name);
  }
  for (const section of stagedEvidence.sections ?? []) {
    if (!section.startLine || prior.has(lines.slice(section.startLine - 1, section.endLine).join('\n').trimEnd())) continue;
    for (let line = section.startLine; line <= section.endLine; line += 1) {
      const rowText = lines[line - 1]?.trim().replace(/^[-*]\s+/u, '');
      if (!rowText?.startsWith('{') || priorRows.has(rowText)) continue;
      let row;
      try { row = JSON.parse(rowText); } catch { continue; }
      const looksInternal = section.behavior === 'internal-test' || Object.hasOwn(row, 'test_name')
        || (typeof row.outcome === 'string' && Object.hasOwn(row, 'assertions'));
      if (!looksInternal || row.outcome !== 'PASS') continue;
      if (typeof row.test_name !== 'string' || !row.test_name.trim()) {
        reasons.push(`UNDISCLOSED_TEST: records line ${line} internal-test PASS row has no string test_name`);
        continue;
      }
      const file = row.test_path ?? section.test_path;
      const targets = (file ? [file] : section.covers).filter(p => typeof p === 'string' && !p.includes('*') && isTestPath(p));
      const snapshot = snapshots.find(s => s.rows.some(r => r.line === line));
      if (snapshot && targets.includes(snapshot.path)) {
        references.push({ path: snapshot.path, line, matched: snapshot.rows.filter(r => r.line === line).every(r => r.verified) });
        continue;
      }
      // A newly staged PASS row must name a test that can be looked up. A path that is not a
      // concrete test target (glob, non-test file, malformed or missing) cannot be silently
      // accepted: fail closed like an undisclosed test definition.
      if (!targets.length) {
        reasons.push(`UNDISCLOSED_TEST: records line ${line} has no checkable test target for ${row.test_name}`);
        continue;
      }
      let found = false;
      for (const target of targets) if (await defined(target, row.test_name)) { found = true; break; }
      if (!found) reasons.push(`UNDISCLOSED_TEST: records line ${line} has no matching test definition in HEAD or following source`);
    }
  }
  const previous = new Set(inspectDisclosure(baseEvidence?.records).issues);
  for (const issue of issues) if (!previous.has(issue)) reasons.push(`invalid following source: ${issue}`);
  return { reasons, references };
}
