// A private, explanatory ledger, not another source of truth for the verdict.
// v1 mirrors the exact scalar equality contract of the evidence reconciler.
import { createHash } from 'node:crypto';

const schema = 'review-assertions@1';
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const key = parts => 'F-' + createHash('sha256').update(JSON.stringify([schema, 'evidence', ...parts])).digest('hex').slice(0, 24);

export const assertionSite = line => nonempty(line) ? key(['site', line.trim()]) : undefined;

// A test locator is not a physical measurement dimension. The reconciler and older records
// frequently put `test.mjs` or `test.mjs:42` in `unit`; treating that locator as a dimension made
// the same assertion acquire a new identity on every line move. Keep real units (calls, rows,
// tokens, ...) exact and fold only a locator for the named test path to the dimensionless sentinel.
export function canonicalMeasurementUnit(unit, testPath) {
  if (typeof unit !== 'string') return unit;
  const value = unit.trim();
  if (!value) return unit;
  const test = typeof testPath === 'string' ? testPath.replaceAll('\\', '/') : '';
  return value === '1' || (test && (value === test || value.startsWith(`${test}:`))) ? '1' : value;
}

const IDENTITY_MISSING_FIELDS = new Set([
  'test_name', 'scenario', 'unit', 'behavior_kind', 'behavior', 'provider', 'test_path',
  'test_line', 'expected', 'observed', 'verdict', 'reason', 'operator', 'subject',
  'record_id', 'id',
]);

export function canonicalFieldPath(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.startsWith('assertions.') ? trimmed.slice('assertions.'.length) : trimmed;
}

// `missing_fields` comes from the model and is also read back from older responses. The model
// naturally names the record path (`assertions.error.code`) while the check's field is the logical
// path (`error.code`); those are aliases, not two requirements. Identity/meta names are validated
// separately by the matcher (test_name, scenario, unit, ...) and must not become measured fields.
// Genuinely different measured fields survive and keep the check from being settled by one value.
export function normalizeMissingFields(field, values = []) {
  const base = canonicalFieldPath(field);
  const extras = [];
  for (const raw of Array.isArray(values) ? values : []) {
    const name = canonicalFieldPath(raw);
    if (!name || name === base || IDENTITY_MISSING_FIELDS.has(name)) continue;
    // The reconciler sometimes lists both a dotted field and its terminal segment as
    // alternative names (`preview.outcome` + `outcome`). They name the same measured
    // value, not two obligations; retain only genuinely distinct extra fields.
    if (base.endsWith(`.${name}`)) continue;
    if (!extras.includes(name)) extras.push(name);
  }
  return extras;
}

export function canonicalMissingFields(field, values = []) {
  const base = canonicalFieldPath(field);
  return [...new Set([base, ...normalizeMissingFields(field, values)].filter(Boolean))];
}

export function sameValue(left, right) {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, index) => sameValue(value, right[index]));
  }
  if (typeof left === 'object') {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return sameValue(leftKeys, rightKeys) && leftKeys.every(key => sameValue(left[key], right[key]));
  }
  return false;
}

// Whether a source line calls an assertion. A blank line, an import, a comment
// or helper code is not an obligation; counting every non-blank line would turn
// the review-unit metric into a measure of file length.
const ASSERTION_CALL = /(?:^|[^\w.$])(?:assert(?:\.[A-Za-z_$][\w$]*)?|expect|should|verify)\s*[(.]|\bt\.(?:is|deepEqual|equal|true|false|throws|rejects|not)\s*\(/u;

/**
 * @param {string} line
 * @returns {boolean}
 */
export function isAssertionLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('#')) return false;
  return ASSERTION_CALL.test(trimmed);
}

/**
 * Assertion call sites in one source text, the third review-unit metric.
 *
 * @param {string} text
 * @returns {number}
 */
export function countAssertionLines(text) {
  return String(text ?? '').split(/\r?\n/).filter(isAssertionLine).length;
}

function scalar(type, value) {
  if (type === 'string') return typeof value === 'string' ? value : undefined;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return; }
  }
  if (type === 'boolean' && typeof value === 'boolean') return value;
  if (type === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
  if (type === 'array' && Array.isArray(value)) return value;
  if (type === 'json' && value !== undefined) return value;
}

// Keep case, punctuation, whitespace and string literals. Never infer a field, test
// or provider from free text or from where the model found a measurement.
function requirement(row) {
  const { test_path: path, test_name: test, scenario, behavior_kind: behavior, field, value_type: type,
    operator = 'eq', unit, subject, provider } = row;
  const expected = scalar(type, row.expected);
  if (![path, scenario, field, unit, operator].every(nonempty) || expected === undefined
    || !['internal-test', 'external-provider', 'deployment-execution'].includes(behavior)
    || (behavior === 'internal-test' && !nonempty(test)) || (behavior === 'external-provider' && !nonempty(provider))
    || [subject, provider, test].some(value => value !== undefined && !nonempty(value))) return null;
  // The v1 agent did not emit subject/operator. When the host has the
  // assertion itself, distinguish otherwise identical checks on different
  // receivers/operators without trying to infer the language from prose.
  const site = (!subject || !row.operator) ? assertionSite(row.assertion) : undefined;
  return { path, test, scenario, behavior, subject, provider, field: canonicalFieldPath(field), operator, type, expected,
    unit: canonicalMeasurementUnit(unit, path), site };
}

export function assertionLedger(evidence, { treeOid, headOid, round }) {
  const checks = evidence?.checks ?? [];
  const identities = checks.map(requirement);
  const keys = identities.map(value => value && key([value]));
  const counts = new Map();
  for (const id of keys) counts.set(id, (counts.get(id) ?? 0) + 1);
  const entries = checks.map((row, i) => {
    const identity = identities[i];
    // Two sites with an identical tuple could be distinct assertions. Use a
    // round-local handle for each occurrence; never match them by array position.
    // Host source previews are capped at 200 characters. A matching prefix
    // is not sufficient to establish identity across revisions.
    const stable = !!identity && counts.get(keys[i]) === 1 && !(identity.site && row.assertion.length >= 200);
    const id = stable ? keys[i] : key(['local', headOid, treeOid, round, i, identity, row.test_path, row.test_name,
      row.behavior_kind, row.scenario, row.field, row.value_type, row.expected, row.unit, row.provider, row.operator, row.subject]);
    const proof = { baseSha: evidence.baseSha ?? null, recordId: row.record_id ?? null, line: row.test_line ?? null };
    const verified = stable && row.verdict === 'ok' && row.assertion_trusted !== false && identity.operator === 'eq' && !evidence.incomplete
      && ['base', 'staged', 'mixed'].includes(evidence.provenance ?? 'base')
      && nonempty(proof.recordId) && nonempty(proof.baseSha) && proof.baseSha === headOid
      && Number.isSafeInteger(proof.line) && proof.line > 0
      && row.deterministic === `exact observation ${identity.field}` && !row.missing_fields?.length
      && sameValue(scalar(identity.type, row.observed), identity.expected);
    return { id, stable, identity, proof, verdict: row.verdict, verified };
  });
  return { schema, entries };
}

// The display key never participates in history or objection handling. Old
// responses do not contain typed facts; their literal trigger is a label only.
export function compactBlockers(response) {
  const assertions = response.assertions;
  const entries = new Map((assertions?.schema === schema ? assertions.entries : []).map(entry => [entry.id, entry]));
  const groups = new Map();
  for (const row of response.blockers) {
    const { id, rule, line, status } = row;
    const path = row.paths?.[0];
    const entry = entries.get(id);
    const fact = entry?.identity;
    let label = id;
    if (rule === 'evidence' && status !== 'disputed' && row.paths?.length === 1 && nonempty(path)) {
      if (entry?.stable) label = JSON.stringify([rule, path, status, row.disposition, fact.test, fact.scenario, fact.behavior, fact.subject, fact.provider]);
      else if (!assertions && nonempty(row.trigger)) label = JSON.stringify([rule, path, status, row.disposition, row.trigger]);
    }
    // Keep the first-row labels for older clients; only items describes every location and check.
    if (!groups.has(label)) groups.set(label, { id, rule, path, line, status, count: 0, ids: [], items: [],
      problem: String(row.observed ?? ''), doneWhen: String(row.closingCheck ?? ''),
      ...(rule === 'evidence' ? { scenario: fact?.scenario ?? row.trigger, test: fact?.test, fields: [] } : {}) });
    const group = groups.get(label);
    group.ids.push(id);
    group.items.push(row);
    group.count++;
    if (group.fields) group.fields.push(fact?.field ?? row.symbol ?? null);
  }
  return [...groups.values()];
}
