// Carry questions, never observations. A surviving literal site requires a new
// answer; its text alone can neither establish identity nor prove the answer.
import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { assertionLedger, assertionSite, canonicalMeasurementUnit, canonicalMissingFields } from '../../domain/review-assertions.mjs';
import { reconcileAcrossSections } from './manifest.mjs';
import { lookupAssertionCandidate, scanAssertionSites } from './assertion-anchor.mjs';

export { openAssertions } from '../../domain/review-response.mjs';

// A round-local ID never proves equivalence. Preserve just enough to require
// fresh coverage at that source site, without labelling the old finding fixed.
export function rememberAssertions(response, required, checks) {
  const pending = new Set(response.pendingRechecks.map(item => item.id));
  if (pending.size) response.assertions.pending ??= required.filter(item => pending.has(item.id));
  // Repeated incomplete replies must not multiply a single obligation. Keep
  // the largest observed multiplicity, not the sum across attempts.
  const carried = (response.assertions.pending ?? []).filter(item => item.anchor).map(item => JSON.stringify(item.anchor));
  for (const [i, entry] of response.assertions.entries.entries()) {
    if (entry.stable || entry.verdict === 'ok') continue;
    const check = checks?.[i];
    const site = assertionSite(check?.assertion);
    if (!site || check.assertion.length >= 200) continue;
    const known = {};
    for (const key of ['test_name', 'behavior_kind', 'scenario', 'subject', 'provider', 'operator', 'field', 'value_type', 'unit', 'expected', 'missing_fields']) {
      if (check[key] !== undefined && check[key] !== '') known[key] = check[key];
    }
    if (known.missing_fields) known.missing_fields = canonicalMissingFields(known.field, known.missing_fields);
    if (known.unit) known.unit = canonicalMeasurementUnit(known.unit, check.test_path);
    const anchor = { path: check.test_path, site, known };
    const prior = carried.indexOf(JSON.stringify(anchor));
    if (prior === -1) entry.anchor = anchor;
    else carried.splice(prior, 1);
  }
}

// Search each cited file once. Do not equate disappearance from the agent's
// output with deletion from the frozen source, or rely on old line numbers.
async function sites(dir, file) {
  const resolved = path.resolve(dir, file.replaceAll('\\', '/'));
  if (!resolved.startsWith(path.resolve(dir) + path.sep)) return null;
  try {
    const root = await realpath(dir);
    const source = await realpath(resolved);
    if (!source.startsWith(root + path.sep)) return null;
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(source)).split(/\r?\n/);
    return { candidates: scanAssertionSites(lines.join('\n'), file) };
  } catch (error) {
    return error.code === 'ENOENT' ? undefined : null;
  }
}

export async function requireAssertions(evidence, required, scope, dir, base = {}) {
  if (!required.length || evidence.incomplete) return evidence;
  const { entries } = assertionLedger(evidence, scope);
  const current = new Map(entries.map((entry, i) => [entry.id, i]));
  const checks = [...evidence.checks];
  const files = new Map();
  const reserved = new Set(required.map(item => item.id));
  const available = new Set(entries.filter(entry => entry.verified && !reserved.has(entry.id)));
  // A carried obligation the model did not re-answer is still answerable by the host: the
  // stored identity states the question, and the base rows state the measurement. The check is
  // rebuilt from that identity (unit included, so the ledger identity is unchanged) and settled
  // by the same matcher the gate uses. Null means no deterministic answer was possible here.
  const deterministic = ({ id, path, line, site, known, missingFields, ambiguous = false }) => {
    const sections = Array.isArray(base.sections) ? base.sections.filter(section => section?.observations?.length) : [];
    // Two interchangeable model answers still cannot prove one site: ambiguity in the model's
    // own responses is a question the host must not answer around. Omission is different.
    if (ambiguous || !sections.length || !known?.scenario || !known?.field) return null;
    if (site && site.trusted === false) return null;
    // Extra missing fields from the original check are part of the question: one measured
    // field must not settle a check that admitted more were missing.
    const missing = canonicalMissingFields(known.field, [
      ...(Array.isArray(known.missing_fields) ? known.missing_fields : []),
      ...(Array.isArray(missingFields) ? missingFields : []),
    ]);
    const unit = canonicalMeasurementUnit(known.unit ?? '1', path);
    const check = {
      id, verdict: 'ok', test_path: path, test_line: site?.test_line ?? line,
      assertion: site?.assertion,
      test_name: known.test_name, scenario: known.scenario, behavior_kind: known.behavior_kind,
      subject: known.subject, provider: known.provider, field: known.field,
      operator: known.operator, value_type: known.value_type,
      expected: known.expected === undefined ? undefined : String(known.expected),
      unit, missing_fields: missing, assertion_trusted: site?.trusted !== false,
    };
    if (known.expected === undefined) return null;
    const settled = reconcileAcrossSections(check, base);
    if (settled.verdict === 'ok' || settled.verdict === 'conflict'
      || (settled.verdict === 'not_proven' && /does not settle/u.test(String(settled.reason ?? '')))) {
      return { ...settled, assertion: site?.assertion ?? settled.assertion, test_line: site?.test_line ?? settled.test_line };
    }
    return { ...check, verdict: 'not_proven', reason: `no matching measurement for ${id}: ${known.field} (${unit})` };
  };
  for (const { id, identity: fact, line, anchor, missingFields } of required) {
    const i = current.get(id);
    if (i !== undefined && (entries[i].verified || entries[i].verdict !== 'ok')) continue;
    const target = anchor ?? fact;
    if (!files.has(target.path)) files.set(target.path, await sites(dir, target.path));
    const index = files.get(target.path);
    const measurement = target.known ?? target;
    const lookup = index?.candidates ? lookupAssertionCandidate(index.candidates, target.site, measurement.test_name ?? measurement.test, {
      scenario: measurement.scenario, field: measurement.field, expected: measurement.expected, valueType: measurement.value_type ?? measurement.type,
    }) : { candidate: null, reason: null };
    const siteExists = Boolean(index?.candidates?.some(candidate => candidate.site === target.site));
    const site = lookup.candidate ?? (target.site && siteExists ? { trusted: false, test_line: line, assertion: '' } : null);
    if (index === undefined || (index && target.site && !site && !siteExists)) continue;
    if (anchor) {
      const matches = [...available].filter(entry => entry.identity.path === anchor.path && entry.identity.site === anchor.site
        && (fact ? JSON.stringify(entry.identity) === JSON.stringify(fact)
          : Object.entries(anchor.known).filter(([key]) => key !== 'missing_fields').every(([key, value]) => checks[current.get(entry.id)][key] === value)));
      if (matches.length === 1) available.delete(matches[0]);
      else {
        // Duplicates are unverified precisely because they are not stable, so the available-set
        // match alone would miss them: count every ledger entry answering this anchor.
        const candidates = entries.filter(entry => entry.identity?.path === anchor.path && entry.identity?.site === anchor.site
          && Object.entries(anchor.known).filter(([key]) => key !== 'missing_fields').every(([key, value]) => checks[current.get(entry.id)]?.[key] === value));
        const rebuilt = deterministic({ id, path: target.path, line, site, known: anchor.known, missingFields, ambiguous: candidates.length > 1 });
        checks.push(rebuilt ?? { id, test_path: target.path, test_line: site?.test_line ?? line,
          missing_fields: canonicalMissingFields(anchor.known?.field, [
            ...(Array.isArray(anchor.known?.missing_fields) ? anchor.known.missing_fields : []),
            ...(Array.isArray(missingFields) ? missingFields : []),
          ]),
          verdict: 'not_proven', reason: lookup.reason || `no unambiguous measured recheck at the site of ${id}`,
          ...(anchor.known?.field ? { scenario: anchor.known.scenario, field: anchor.known.field, test_name: anchor.known.test_name, unit: canonicalMeasurementUnit(anchor.known.unit ?? '1', target.path) } : {}) });
      }
      continue;
    }
    const gap = {
      id, test_path: fact.path, test_line: line, ...site, test_name: fact.test, scenario: fact.scenario,
      behavior_kind: fact.behavior, subject: fact.subject, provider: fact.provider, field: fact.field,
      operator: fact.operator, value_type: fact.type, expected: String(fact.expected),
      missing_fields: canonicalMissingFields(fact.field, Array.isArray(missingFields) ? missingFields : []),
      unit: canonicalMeasurementUnit(fact.unit, fact.path), verdict: 'not_proven', reason: `no exact recheck of ${id}: ${fact.field} (${canonicalMeasurementUnit(fact.unit, fact.path)})`,
    };
    const settled = deterministic({
      id, path: fact.path, line, site, missingFields,
      ambiguous: entries.filter(entry => JSON.stringify(entry.identity) === JSON.stringify(fact)).length > 1,
      known: {
        test_name: fact.test, scenario: fact.scenario, behavior_kind: fact.behavior,
        subject: fact.subject, provider: fact.provider, field: fact.field,
        operator: fact.operator, value_type: fact.type, expected: fact.expected, unit: fact.unit,
      },
    });
    const replacement = settled ?? gap;
    if (i === undefined) checks.push(replacement);
    else checks[i] = replacement;
  }
  return { ...evidence, checks, status: checks.some(row => row.verdict === 'not_proven') && evidence.status === 'ok' ? 'not_proven' : evidence.status };
}
