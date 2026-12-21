// A local, deterministic dry run of the evidence gate. The gate answers only after a model round,
// which costs minutes; an author who edits evidence/records.md needs the same answer in
// milliseconds. This module therefore reads the working-tree manifest and records, hashes the
// records exactly as the gate hashes the base blob, runs the gate's own matcher over the record
// index, and hands back the row that would prove each obligation it could not prove.
//
// It never calls git, a provider or a model: the working tree is the whole input, so a staged
// deletion or an unsaved file cannot change the answer. A failure to read is a reason, never an
// exception, and no verdict here is a commit decision — it is a preview of one.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalFieldPath, canonicalMeasurementUnit } from '../domain/review-assertions.mjs';
import { validateAssertionAnchor } from '../native/evidence/assertion-anchor.mjs';

import {
  EVIDENCE_DIR,
  EVIDENCE_SCHEMA,
  buildRecordIndex,
  lintRecords,
  normalizeBehaviorKind,
  reconcileAcrossSections,
  sha256,
} from '../native/evidence/manifest.mjs';

const MANIFEST_NAME = 'manifest.json';

// Only prose bullets beside structured measurements are explanatory. Keep
// declarations, quoted source, fences, headings and observation bytes exact.
function withoutExplanations(evidence) {
  const rows = new Set(evidence.sections.flatMap(section => section.observations.map(item => item.line)));
  let afterRow = false, fence = null;
  return evidence.records.split(/\r?\n/u).filter((line, index) => {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker && fence && marker.startsWith(fence) && line.trim() === marker) fence = null;
    if (afterRow && !fence && !/[`{}=<>]/u.test(line)
      && !/^[-*] тип поведения\s*:/iu.test(line)
      && (/^[-*] \p{L}[\p{L}.-]*\s+\p{L}/u.test(line) || /^(?:[-*] )?(?:note|explanation|пояснение):\s+\p{L}/iu.test(line))) return false;
    afterRow = !fence && rows.has(index + 1);
    return true;
  }).join('\n');
}

export function explanationOnly(before, after) {
  if (before.status !== 'valid' || after.status !== 'valid' || before.sha256 === after.sha256) return false;
  if (JSON.stringify({ ...before.manifest, sha256: after.sha256 }) !== JSON.stringify(after.manifest)) return false;
  if (before.records.replaceAll('\r\n', '\n') === after.records.replaceAll('\r\n', '\n')) return false;
  return withoutExplanations(before) === withoutExplanations(after);
}

// The one reason a blocker can be unprovable from its own text: the review did not say what to
// measure, so no record can settle it and no row template can be written.
const NO_IDENTITY = 'obligation carries no measurement identity';

function failureText(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error?.code === 'string' ? error.code : '';
  return code && !message.includes(code) ? `${code}: ${message}` : message;
}

function inside(root, absolute) {
  const relative = path.relative(root, absolute);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function portable(relative) {
  return relative.split(path.sep).join('/');
}

// A blocker carries `expected` as text (the report's own wording). The row a human writes must
// carry the JSON type the check declares through value_type, so a number stays a number and a
// boolean stays a boolean; a value that cannot be read as the declared type is kept as it is,
// because inventing a number for `unknown` would put a fabricated measurement in the records.
function typedExpected(value, valueType) {
  if (value === undefined) return null;
  if (valueType === 'array' || valueType === 'json') {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
  }
  if (valueType === 'number') {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return value;
  }
  if (valueType === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
    }
    if (value === 1 || value === 0) return value === 1;
    return value;
  }
  if (valueType === 'string') return value === null ? null : String(value);
  return value;
}

/**
 * The behavior kind a row template has to satisfy: what the matcher resolved for this check (it
 * normalizes the declaration and falls back to the section's own `Behavior:` line), else the
 * declaration as written, else the gate's fail-closed default.
 *
 * @param {object|null} result
 * @param {object} measurement
 * @returns {string}
 */
function templateBehavior(result, measurement) {
  return normalizeBehaviorKind(result?.behavior_kind)
    ?? normalizeBehaviorKind(measurement.behavior)
    ?? 'external-provider';
}

/**
 * Hypothetical JSONL for shape simulation only, never a measurement. The shape is the one the
 * matcher reads: internal-test needs the test name, a PASS outcome and typed assertion values;
 * deployment-execution needs the executed flag, the fake's name and the effect; external-provider
 * needs a live observation with a 2xx status and the field at the row's top level.
 *
 * @param {{ behavior: string, measurement: object, blocker: object }} input
 * @returns {string}
 */
function recordTemplate({ behavior, measurement, blocker }) {
  const scenario = measurement.scenario ?? null;
  const unit = measurement.unit ?? null;
  const field = measurement.field;
  const expected = typedExpected(blocker?.expected, measurement.valueType ?? null);
  if (behavior === 'internal-test') {
    return JSON.stringify({
      scenario,
      unit,
      test_name: measurement.testName ?? null,
      outcome: 'PASS',
      assertions: { [field]: expected },
    });
  }
  if (behavior === 'deployment-execution') {
    return JSON.stringify({
      scenario,
      unit,
      executed: true,
      fake: measurement.fake ?? blocker?.fake ?? '<fake>',
      effect: { [field]: expected },
    });
  }
  // Older reviews may lack the provider identity. The measured field is always written from the
  // obligation: `http_status` is a real measured field the matcher reads, so a row that pinned it
  // to 200 would assert a value nobody measured and hide the one the check asks for.
  const wire = {
    scenario,
    provider: measurement.provider ?? blocker?.provider ?? '<provider>',
    live: true,
    http_status: 200,
    unit,
  };
  const row = { ...wire, [field]: expected };
  return JSON.stringify(row);
}

function templateProves({ template, check, recordsText, manifest }) {
  const records = `${recordsText}\n${template}\n`;
  const sections = buildRecordIndex(records, manifest);
  const result = reconcileAcrossSections({ ...check, verdict: 'not_proven' }, { sections, records });
  return result.verdict === 'ok' ? { ok: true } : { ok: false, reason: result?.reason ?? 'the row would not prove this obligation' };
}

/**
 * Reconciles every evidence obligation of one review against the working tree's measured records,
 * without a model. A blocker that is not about evidence is ignored, so the same list a report
 * carries can be passed unchanged.
 *
 * `missing` counts every obligation that is not proven, `uncheckable` those among them the local
 * check cannot judge at all, and `ok` is `missing === 0` — an obligation the review never described
 * is no more proven than a row that is absent, so it can never turn the run green.
 *
 * @param {{ repo: string, env?: NodeJS.ProcessEnv, blockers?: object[], recordsPath?: string|null }} input
 *   `env` is accepted for signature parity with the gate; nothing here spawns a process. `repo` is
 *   the repository root whose working tree is read. `recordsPath` overrides the manifest's
 *   `records` file and is resolved relative to `repo`.
 * @returns {Promise<object>} `{ ok, reason?, records, obligations, proven, uncheckable, missing, templates }`
 */
export async function checkEvidence({ repo, env = process.env, blockers = [], recordsPath = null }) {
  if (typeof repo !== 'string' || repo.trim() === '') {
    return { ok: false, reason: 'evidence check needs a repository path' };
  }
  const root = path.resolve(repo);

  let manifestText;
  try {
    manifestText = await readFile(path.join(root, EVIDENCE_DIR, MANIFEST_NAME), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, reason: `evidence manifest missing at ${EVIDENCE_DIR}/${MANIFEST_NAME}` };
    }
    return { ok: false, reason: `evidence manifest unreadable at ${EVIDENCE_DIR}/${MANIFEST_NAME}: ${failureText(error)}` };
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    return { ok: false, reason: `evidence manifest is not valid JSON: ${failureText(error)}` };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, reason: 'evidence manifest is not a JSON object' };
  }
  // The gate refuses an unsupported schema before it reads any records, so a dry run that
  // reconciled them anyway would report rows the commit will never be judged by.
  if (manifest.schema !== EVIDENCE_SCHEMA) {
    return { ok: false, reason: `unsupported evidence schema: ${String(manifest.schema ?? 'missing')}`, records: null };
  }

  let recordsAbsolute;
  if (typeof recordsPath === 'string' && recordsPath.trim() !== '') {
    recordsAbsolute = path.resolve(root, recordsPath);
    if (!inside(root, recordsAbsolute)) {
      return { ok: false, reason: `evidence records path is outside the repository: ${recordsPath}` };
    }
  } else {
    // The gate reads exactly the records the manifest names, by basename inside its own directory;
    // there is no default name, so a manifest without one is refused here as it is there.
    const declared = typeof manifest.records === 'string' ? manifest.records.trim() : '';
    if (!declared || declared !== path.posix.basename(declared) || declared === '..') {
      return { ok: false, reason: 'evidence manifest records path is unsafe or missing' };
    }
    recordsAbsolute = path.resolve(root, EVIDENCE_DIR, declared);
  }
  const recordsRelative = portable(path.relative(root, recordsAbsolute));

  let recordsText;
  try {
    recordsText = (await readFile(recordsAbsolute)).toString('utf8');
  } catch (error) {
    const records = { path: recordsRelative, sha256: null, matchesManifest: false };
    if (error?.code === 'ENOENT') return { ok: false, reason: `evidence records missing at ${recordsRelative}`, records };
    return { ok: false, reason: `evidence records unreadable at ${recordsRelative}: ${failureText(error)}`, records };
  }
  // The gate hashes the text it reads from the base blob; decoding these bytes the same way keeps
  // one hash definition instead of a second one that could disagree with the gate. A checkout that
  // normalizes line endings stores CRLF where the committed blob has LF, so the same records would
  // hash differently through no fault of the author: accept the LF-normalized bytes when they are
  // the ones the manifest pins, and say so instead of reporting a stale hash.
  const rawSha = sha256(recordsText);
  const normalizedText = recordsText.replaceAll('\r\n', '\n');
  const normalizedSha = normalizedText === recordsText ? rawSha : sha256(normalizedText);
  const manifestSha = typeof manifest.sha256 === 'string' ? manifest.sha256 : null;
  const actualSha = manifestSha !== null && manifestSha === normalizedSha ? normalizedSha : rawSha;
  const matchesManifest = manifestSha !== null && manifestSha === actualSha;
  const records = { path: recordsRelative, sha256: actualSha, matchesManifest,
    ...(actualSha !== rawSha ? { lineEndingsNormalized: true } : {}) };

  const subjects = (Array.isArray(blockers) ? blockers : [])
    .filter(blocker => blocker && typeof blocker === 'object' && blocker.rule === 'evidence');
  const lint = lintRecords(recordsText);

  // Records whose bytes are not the ones the manifest pins cannot prove anything: running the
  // matcher over them could report a row as measured that the gate will never read. The
  // obligations are still listed, each saying why no answer is possible, and the run stays red
  // even when there is no obligation to check at all — a stale hash is a failure of its own.
  if (!matchesManifest) {
    const obligations = subjects.map(blocker => ({
      id: blocker.id ?? null,
      status: 'uncheckable',
      reason: `records do not match the manifest sha256; no obligation was reconciled (${manifestSha ?? 'missing'} expected)`,
      section: null,
    }));
    return {
      ok: false,
      reason: `records sha256 ${actualSha} does not match manifest ${manifestSha ?? 'missing'}`,
      records,
      obligations,
      proven: 0,
      uncheckable: obligations.length,
      missing: obligations.length,
      templates: [],
      lint,
    };
  }

  return { ...checkRows({ subjects, sections: buildRecordIndex(recordsText, manifest), recordsText, records, manifest, lint }),
    manifestDigest: sha256(JSON.stringify(manifest)) };
}

// Reuse the host's composed section identities. Re-parsing concatenated Markdown
// can change the section numbers and drop bindings from the original manifests.
export function checkAdmittedEvidence({ evidence, blockers, sources }) {
  const { records, manifest, sections, provenance } = evidence;
  return checkRows({ subjects: blockers, sections, recordsText: records, manifest, sources,
    records: { sha256: evidence.sha256 }, lint: lintRecords(records), provenance });
}

// Only a named local test identifies a run here. In particular a service name
// alone cannot establish that two observations belong to one provider request.
// Simulate the shape separately from the evidence; return question IDs only.
function compatibleGroups(candidates) {
  const runs = new Map();
  for (const { check, measurement } of candidates) {
    if (check.behavior_kind !== 'internal-test' || !check.test_name || !check.record_id) continue;
    const key = JSON.stringify([check.test_path, check.test_name, check.record_id, check.scenario,
      canonicalMeasurementUnit(check.unit, check.test_path), measurement.provider, measurement.runId]);
    if (!runs.has(key)) runs.set(key, []);
    runs.get(key).push(check);
  }
  const groups = [];
  for (const checks of runs.values()) {
    if (checks.length < 2) continue;
    const { scenario, unit, test_name } = checks[0];
    const fields = checks.map(c => [canonicalFieldPath(c.field), typedExpected(c.expected, c.value_type)]);
    if (new Set(fields.map(([field]) => field)).size !== fields.length) continue;
    const shape = { scenario, unit, test_name, outcome: 'PASS', assertions: Object.fromEntries(fields) };
    const records = `## Shape\nBehavior: internal-test\n${JSON.stringify(shape)}\n`;
    const sections = buildRecordIndex(records, {});
    if (checks.every(c => reconcileAcrossSections({ ...c, record_id: sections[0].id }, { sections, records }).verdict === 'ok')) {
      groups.push(checks.map(c => c.id));
    }
  }
  return groups;
}

function checkRows({ subjects, sections, recordsText, records, manifest, lint, sources, provenance }) {
  const obligations = [];
  const candidates = [];
  const templates = [];
  const templated = new Set();
  let proven = 0;
  let uncheckable = 0;
  let missing = 0;

  for (const blocker of subjects) {
    const id = blocker.id ?? null;
    const measurement = blocker.measurement && typeof blocker.measurement === 'object' && !Array.isArray(blocker.measurement)
      ? blocker.measurement
      : null;
    // The typed matcher refuses a check without scenario, field or unit, so an
    // obligation missing any of them has no identity to reconcile: calling it
    // not_proven would print a row with a null scenario that proves nothing.
    const identified = measurement
      && [measurement.scenario, measurement.field, measurement.unit]
        .every(value => typeof value === 'string' && value.trim() !== '');
    if (!identified) {
      uncheckable += 1;
      missing += 1;
      obligations.push({ id, status: 'uncheckable', reason: NO_IDENTITY, section: null });
      continue;
    }
    const check = {
      id,
      record_id: measurement.recordId ?? null,
      scenario: measurement.scenario ?? null,
      field: measurement.field,
      unit: measurement.unit ?? null,
      value_type: measurement.valueType ?? null,
      test_name: measurement.testName ?? null,
      behavior_kind: measurement.behavior ?? null,
      ...(measurement.provider ? { provider: measurement.provider } : {}),
      expected: blocker.expected,
      observed: blocker.observed,
      // Carry the agent's own reason into the recheck. The matcher preserves a non-empty model
      // reason for a gap it merely confirms, and supplies its own concrete reason when none was
      // given; a conflict or a matched row still replaces it with the measured diagnostic.
      reason: sources ? '' : blocker.impact ?? blocker.reason ?? blocker.observed,
      // The gate re-derives every "not proven" from the records; only a contradiction is worth
      // carrying into the recheck, and any other disposition stays a gap to be measured.
      verdict: !sources && blocker.disposition === 'conflict' ? 'conflict' : 'not_proven',
      test_path: Array.isArray(blocker.paths) ? blocker.paths[0] : undefined,
      test_line: blocker.line,
      // Without these the matcher cannot know a check asks for more than one
      // field and would call a single matching row a proof.
      ...(Array.isArray(measurement.missingFields) ? { missing_fields: measurement.missingFields } : {}),
    };
    if (sources) {
      // The host gate validates an assertion anchor only for an internal-test
      // obligation. External-provider and deployment-execution citations are
      // reconciled against their measured records, not required to be assertions.
      const internal = normalizeBehaviorKind(check.behavior_kind) === 'internal-test';
      const source = sources.get(check.test_path);
      const anchor = internal
        ? source && validateAssertionAnchor({ source, testPath: check.test_path, testLine: check.test_line,
          scenario: check.scenario, valueType: check.value_type,
          testName: check.test_name, field: check.field, expected: check.expected })
        : { ok: true };
      const missingIdentity = (check.behavior_kind === 'external-provider' && !check.provider)
        || (check.behavior_kind === 'internal-test' && !check.test_name);
      if (!anchor?.ok || missingIdentity) {
        missing += 1;
        uncheckable += 1;
        obligations.push({ id, status: 'uncheckable', section: null,
          reason: missingIdentity ? NO_IDENTITY : anchor?.reason ?? 'staged assertion unavailable' });
        continue;
      }
    }
    let result;
    try {
      result = reconcileAcrossSections(check, { sections, records: recordsText });
    } catch (error) {
      // A matcher failure is this tool's failure, not a missing measurement; it is reported apart
      // so the author never reads it as "the records need one more row".
      uncheckable += 1;
      missing += 1;
      obligations.push({ id, status: 'uncheckable', reason: `evidence reconciliation failed: ${failureText(error)}`, section: null });
      continue;
    }
    const status = result?.verdict === 'ok'
      ? 'proven'
      : (result?.verdict === 'conflict' ? 'conflict' : 'not_proven');
    const obligation = {
      id,
      status,
      reason: typeof result?.reason === 'string' ? result.reason : null,
      section: result?.record_id ?? null,
      ...(sources ? { observed: status === 'not_proven' ? null : result.observed,
        source: provenance === 'mixed' ? (result.behavior_kind === 'external-provider' ? 'base' : 'staged') : provenance } : {}),
    };
    if (status === 'proven') {
      proven += 1;
      obligations.push(obligation);
      continue;
    }
    missing += 1;
    if (sources) {
      if (status === 'not_proven') candidates.push({ check, measurement });
      obligations.push(obligation);
      continue;
    }
    const template = recordTemplate({
      behavior: templateBehavior(result, measurement),
      measurement,
      blocker,
    });
    const behavior = templateBehavior(result, measurement);
    const constrainedExternalStatus = behavior === 'external-provider'
      && ['http_status', 'httpStatus', 'status_code', 'statusCode', 'status'].includes(measurement.field);
    const supportedType = ['number', 'boolean', 'string', 'array', 'json'].includes(measurement.valueType);
    // Legacy checks without a declared type, and an external status field the matcher deliberately
    // constrains to 2xx, cannot be simulated by adding one row. Keep their old template rather
    // than calling a missing value type a proof.
    const simulated = supportedType && !constrainedExternalStatus
      ? templateProves({ template, check, recordsText, manifest })
      : { ok: true };
    if (simulated.ok) obligation.template = template;
    else obligation.templateUnavailable = simulated.reason;
    // The same question asked twice gets one row: a template is keyed by the identity that decides
    // whether the matcher can apply it at all.
    const key = JSON.stringify([behavior, check.test_path, check.value_type, check.record_id, template]);
    if (obligation.template && !templated.has(key)) {
      templated.add(key);
      templates.push({
        scenario: measurement.scenario ?? null,
        field: measurement.field,
        unit: measurement.unit ?? null,
        template: obligation.template,
      });
    }
    obligations.push(obligation);
  }

  return {
    ok: missing === 0,
    ...(sources ? { groups: compatibleGroups(candidates) } : {}),
    records,
    obligations,
    proven,
    uncheckable,
    missing,
    templates,
    lint,
  };
}
