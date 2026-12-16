// Only row locations are reusable. Every sample value comes from this tree's validated
// base observations. The reconciler still checks behavior, type, field and the current oracle.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../../infra/atomic-json-file.mjs';
import { measuredRows, sha256 } from './manifest.mjs';
import { canonicalMeasurementUnit } from '../../domain/review-assertions.mjs';

const SCHEMA = 'measurement-offsets@1';

// Locating two keys in narrow rows is cheaper than reading and validating disk offsets.
// On 2,000 JSONL rows, disk lost at 70 fields/row and won at 262. Reserve I/O for large
// tables; selective decoding and grouping repeated questions work at every size.
const DISK_MIN_OBSERVATIONS = 256_000;

// A parser key, not an assertion key. It never replaces the exact tree/stage key. Tests,
// citations, paths, dependencies and the agent's checks are not inputs to parsing JSONL.
function parserKey({ repoIdentity, kitVersion, agentsDigest, policy, context, objections, records, manifest }) {
  const scope = [SCHEMA, repoIdentity, kitVersion, agentsDigest, policy];
  if (!scope.every(value => typeof value === 'string' && value.trim()) || typeof records !== 'string'
    || !manifest || context === undefined || !Array.isArray(objections)) return null;
  return sha256(JSON.stringify([...scope, context, objections, manifest, sha256(records)]));
}

// A JSONL object is one sample and its keys are unique (parseRecordSections uses Object.entries).
// Mixed sections and KEY=value blocks go through the ordinary grouping logic exactly once.
function locate({ observations = [] }) {
  const offsets = [];
  for (let start = 0; start < observations.length;) {
    let scenario = -1;
    let unit = -1;
    let end = start;
    while (end < observations.length && observations[end].line === observations[start].line) {
      const { key, jsonType } = observations[end];
      if (jsonType === 'string' && key === 'scenario') scenario = end;
      if (jsonType === 'string' && key === 'unit') unit = end;
      end++;
    }
    if (scenario < 0 || unit < 0) return null;
    offsets.push(start, scenario, unit);
    start = end;
  }
  return offsets.length ? offsets : null;
}

const bucket = (scenario, unit) => JSON.stringify([scenario, unit]);

// Don't trust even a well-formed cache to omit a conflicting sample. Observations from
// buildRecordIndex are in line order: contiguous, non-overlapping, full-line ranges starting
// at zero and ending at length prove completeness. Both key positions must be on that line.
function group(observations, offsets) {
  if (!Array.isArray(offsets) || offsets[0] !== 0 || offsets.length % 3 || !offsets.every(Number.isSafeInteger)) return null;
  const groups = new Map();
  for (let i = 0; i < offsets.length; i += 3) {
    const start = offsets[i];
    const end = offsets[i + 3] ?? observations.length;
    const scenario = observations[offsets[i + 1]];
    const unit = observations[offsets[i + 2]];
    const line = observations[start]?.line;
    if (start >= end || !line || line !== observations[end - 1]?.line || line === observations[end]?.line
      || scenario?.key !== 'scenario' || scenario.jsonType !== 'string' || scenario.line !== line
      || unit?.key !== 'unit' || unit.jsonType !== 'string' || unit.line !== line) return null;
    const key = bucket(scenario.value, unit.value);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([start, end]);
  }
  return groups;
}

function bind(sections, offsets) {
  if (!Array.isArray(offsets) || offsets.length !== sections.length) return null;
  const groups = new Map();
  for (const [i, section] of sections.entries()) {
    if (offsets[i] === null) continue; // An omitted section is always decoded in full.
    const lookup = group(section.observations, offsets[i]);
    if (!lookup) return null;
    groups.set(section, lookup);
  }
  return groups;
}

/** Bind a fresh lookup to the current buildRecordIndex sections. Never reuse this closure across snapshots. */
export async function createMeasurementIndex(input) {
  const { dir, sections, minObservations = DISK_MIN_OBSERVATIONS } = input;
  const count = sections.reduce((sum, section) => sum + (section.observations?.length ?? 0), 0);
  const key = dir && count >= minObservations ? parserKey(input) : null;
  const name = key && `measurements-${key}.json`;
  let groups;
  if (dir && name) {
    try {
      const entry = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
      if (entry?.schema === SCHEMA && entry.key === key && entry.digest === sha256(JSON.stringify(entry.offsets))) {
        groups = bind(sections, entry.offsets);
      }
    } catch { /* absent or unreadable: rebuild from this base */ }
  }
  const hit = Boolean(groups?.size);
  if (!hit) {
    const offsets = sections.map(locate);
    groups = bind(sections, offsets) ?? new Map();
    if (dir && name && groups.size) {
      try {
        await writeJsonAtomic(dir, name, { schema: SCHEMA, key, offsets, digest: sha256(JSON.stringify(offsets)) });
      } catch { /* unavailable storage cannot change the comparison */ }
    }
  }
  const stats = { decodedRows: 0 };
  const decoded = new Map();
  function rowsFor(section, check) {
    // A test locator (`tests/a.test.mjs:42`) is not a measurement dimension; like the
    // dimensionless sentinel "1" it must reach the matcher instead of disappearing into a
    // bucket keyed by line number. Two real dimensions stay in distinct buckets.
    const local = groups.get(section);
    const canonicalCheck = canonicalMeasurementUnit(check.unit, check.test_path);
    let ranges;
    if (local) {
      ranges = [];
      for (const [key, bucketRanges] of local) {
        let scenario;
        let rawUnit;
        try { [scenario, rawUnit] = JSON.parse(key); } catch { continue; }
        if (scenario !== check.scenario) continue;
        const canonicalRow = canonicalMeasurementUnit(rawUnit, check.test_path);
        if (canonicalRow === canonicalCheck || canonicalRow === '1' || canonicalCheck === '1') {
          ranges.push(...bucketRanges);
        }
      }
    }
    if (local && !ranges.length) return [];
    const key = ranges ? JSON.stringify([section.id, check.scenario, check.test_path ?? null, check.unit ?? null]) : section;
    if (!decoded.has(key)) {
      const rows = ranges
        ? ranges.flatMap(([start, end]) => measuredRows({ observations: section.observations.slice(start, end) }))
        : measuredRows(section);
      decoded.set(key, rows);
      stats.decodedRows += rows.length;
    }
    return decoded.get(key);
  }
  return { rowsFor, stats, key, hit };
}
