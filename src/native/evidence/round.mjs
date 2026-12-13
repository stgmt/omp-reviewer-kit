// Carry questions, never observations. A surviving literal site requires a new
// answer; its text alone can neither establish identity nor prove the answer.
import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { assertionLedger, assertionSite } from '../../domain/review-assertions.mjs';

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
    for (const key of ['test_name', 'behavior_kind', 'scenario', 'subject', 'provider', 'operator', 'field', 'value_type', 'unit', 'expected']) {
      if (check[key] !== undefined && check[key] !== '') known[key] = check[key];
    }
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
    const bySite = new Map();
    for (const [i, assertion] of lines.entries()) {
      const site = assertionSite(assertion);
      if (site) bySite.set(site, { test_line: i + 1, assertion: assertion.trim() });
    }
    return bySite;
  } catch (error) {
    return error.code === 'ENOENT' ? undefined : null;
  }
}

export async function requireAssertions(evidence, required, scope, dir) {
  if (!required.length || evidence.incomplete) return evidence;
  const { entries } = assertionLedger(evidence, scope);
  const current = new Map(entries.map((entry, i) => [entry.id, i]));
  const checks = [...evidence.checks];
  const files = new Map();
  const reserved = new Set(required.map(item => item.id));
  const available = new Set(entries.filter(entry => entry.verified && !reserved.has(entry.id)));
  for (const { id, identity: fact, line, anchor } of required) {
    const i = current.get(id);
    if (i !== undefined && (entries[i].verified || entries[i].verdict !== 'ok')) continue;
    const target = anchor ?? fact;
    if (!files.has(target.path)) files.set(target.path, await sites(dir, target.path));
    const index = files.get(target.path);
    const site = index?.get(target.site);
    if (index === undefined || (index && target.site && !site)) continue;
    if (anchor) {
      const matches = [...available].filter(entry => entry.identity.path === anchor.path && entry.identity.site === anchor.site
        && (fact ? JSON.stringify(entry.identity) === JSON.stringify(fact)
          : Object.entries(anchor.known).every(([key, value]) => checks[current.get(entry.id)][key] === value)));
      if (matches.length === 1) available.delete(matches[0]);
      else checks.push({ id, test_path: target.path, test_line: site?.test_line ?? line,
        verdict: 'not_proven', reason: `no unambiguous measured recheck at the site of ${id}` });
      continue;
    }
    const gap = {
      id, test_path: fact.path, test_line: line, ...site, test_name: fact.test, scenario: fact.scenario,
      behavior_kind: fact.behavior, subject: fact.subject, provider: fact.provider, field: fact.field,
      operator: fact.operator, value_type: fact.type, expected: String(fact.expected), missing_fields: [fact.field],
      unit: fact.unit, verdict: 'not_proven', reason: `no exact recheck of ${id}: ${fact.field} (${fact.unit})`,
    };
    if (i === undefined) checks.push(gap);
    else checks[i] = gap;
  }
  return { ...evidence, checks, status: checks.some(row => row.verdict === 'not_proven') && evidence.status === 'ok' ? 'not_proven' : evidence.status };
}
