// One maintainability analysis over a staged snapshot: collect, extract, group, and write the
// candidate file the subagent reads. The frozen base tree can prove a repetition is old.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeAnalysisArtifact } from '../analysis/artifact.mjs';
import { classifyFilePath } from '../../domain/file-class.mjs';
import { isTestPath } from '../../domain/suspicion-map.mjs';
import { analysisHeader } from '../../domain/analysis-header.mjs';
import { SCHEMA, resolveConfig, resolvePolicy } from './config.mjs';
import { collectExecutableFiles, extractSignatures } from './extract.mjs';
import { groupClumps } from './group.mjs';
import { incomplete, readBaseline, synchronizedMirrors } from './baseline.mjs';

/** Where the candidate file lives inside the staged snapshot. */
export const ANALYSIS_RELATIVE_PATH = '.review/maintainability.json';

/**
 * @param {{
 *   rootDir: string,
 *   repo?: string,
 *   baseTreeOid?: string,
 *   mirrors?: Array<object>,
 *   env?: object,
 *   changedPaths: string[],
 *   diffHash: string,
 *   config: object,
 *   policy: string,
 *   now?: () => number,
 *   pythonBin?: string,
 *   loadParser?: () => Promise<{ parse: Function }>,
 *   spawnSync?: Function,
 * }} input
 * @returns {Promise<{ analysis: object, analysisPath: string, skipped: false } | { skipped: true, reason: string }>}
 */
export async function analyzeTree({
  rootDir,
  repo,
  baseTreeOid,
  mirrors,
  env,
  changedPaths,
  diffHash,
  config,
  policy,
  now = Date.now,
  pythonBin = 'python',
  loadParser,
  spawnSync,
}) {
  // The file classifier treats every JS file as executable; test files are a
  // class of their own, and the stage's rule excludes them from candidates.
  const classOf = file => (isTestPath(file) ? 'test' : classifyFilePath(file));
  const changedExecutable = changedPaths.filter(file => classOf(file) === 'executable');
  if (changedExecutable.length === 0) return { skipped: true, reason: 'no-executable-change' };

  const started = now();
  // Test files are scanned as contract-test evidence for the centralization check; groups made
  // only of them are filtered out in grouping, so they never become candidates on their own.
  const collected = await collectExecutableFiles({ rootDir, config, classify: classifyFilePath });
  const comparePaths = new Set(repo && baseTreeOid ? changedExecutable : []);
  const options = { rootDir, config, now, pythonBin, loadParser, spawnSync, comparePaths };
  const extracted = await extractSignatures({ ...options, paths: collected.paths });
  if (collected.skipped.length || collected.truncated) extracted.truncated = true;
  const supportComplete = !extracted.truncated;
  const baseline = incomplete(extracted)
    ? { reason: 'incomplete-staged-scan' }
    : await readBaseline({ repo, baseTreeOid, env, options });
  const copies = repo || baseTreeOid
    ? synchronizedMirrors(mirrors ?? [], baseline)
    : await snapshotMirrors(rootDir);
  const mirrorPaths = copies.flat();
  const grouped = groupClumps({
    signatures: extracted.status === 'failed' ? [] : extracted.signatures,
    classOf,
    changedPaths,
    config,
    supportComplete,
    mirrorPaths,
    baseline,
  });

  const unsupported = extracted.languages.length === 0 && extracted.unparsedFiles.length > 0;
  const status = extracted.status === 'failed'
    ? 'failed'
    : grouped.groups.length > 0
      ? 'analyzed'
      : unsupported
        ? 'unsupported'
        : 'no-candidates';

  // A file in a language the kit does not analyse is reported, but it does not make the analysis
  // partial: nothing was expected from it. A supported file that failed does.
  const unanalysed = extracted.unparsedFiles.filter(entry => entry.reason !== 'unsupported-syntax');

  const analysis = {
    ...analysisHeader({ schema: SCHEMA, diffHash, policy }),
    status,
    coverage: unanalysed.length > 0 || extracted.truncated || grouped.dropped > 0 ? 'partial' : 'full',
    scan: {
      filesRead: extracted.filesRead,
      filesSkipped: extracted.filesSkipped + collected.skipped.length,
      elapsedMs: now() - started,
      truncated: extracted.truncated === true,
    },
    config: {
      minSupport: config.minSupport,
      minSize: config.minSize,
      maxGroups: config.maxGroups,
      maxFileBytes: config.maxFileBytes,
      maxScanFiles: config.maxScanFiles,
      maxScanMs: config.maxScanMs,
      policy,
    },
    languages: extracted.languages,
    mirrors: { groups: copies.length, copies: mirrorPaths.length },
    delta: grouped.delta,
    unparsedFiles: extracted.unparsedFiles,
    failures: extracted.failures,
    excluded: dedupeExcluded(grouped.excluded),
    droppedGroups: grouped.dropped,
    // Candidates the deterministic cost signal removed before the stage: counted per ground with a
    // bounded sample, so the file states what was not delivered instead of reading as "nothing there".
    // The split the stage's task text quotes: how many delivered groups the change itself
    // duplicates, how many repeat inside or across files, and how many are settled pass-throughs.
    preVerdicts: grouped.preVerdicts,
    belowSignal: {
      count: grouped.belowSignal.length,
      byReason: grouped.belowSignalByReason,
      examples: grouped.belowSignal.slice(0, 10),
    },
    groups: grouped.groups,
  };

  return { skipped: false, analysis, analysisPath: path.join(rootDir, ANALYSIS_RELATIVE_PATH) };
}

/**
 * Writes the candidate file next to the other review inputs. A partial scan is still written:
 * the subagent must see what was and was not read.
 *
 * @param {string} analysisPath
 * @param {object} analysis
 */
export async function writeAnalysis(analysisPath, analysis) {
  const artifact = await writeAnalysisArtifact({ analysisPath, analysis, ensureDirectory: true });
  if (artifact.artifactError) throw new Error(artifact.artifactError);
  return artifact.analysisPath;
}

/**
 * Analysis of a staged snapshot, honouring the blocking policy. `off` writes nothing and returns
 * the reason the stage will not exist; every other policy produces the candidate file.
 *
 * @param {{
 *   snapshotDir: string,
 *   changedPaths: string[],
 *   diffHash: string,
 *   env?: object,
 *   config?: object,
 *   now?: () => number,
 *   pythonBin?: string,
 *   loadParser?: () => Promise<{ parse: Function }>,
 *   spawnSync?: Function,
 * }} input
 * @returns {Promise<{
 *   policy: string,
 *   skipped: boolean,
 *   reason: string|null,
 *   analysis: object|null,
 *   analysisPath: string|null,
 * }>}
 */
export async function runMaintainabilityAnalysis(input) {
  const {
    context,
    env = {},
    config = resolveConfig(),
    now = Date.now,
    pythonBin = env?.OMP_REVIEW_KIT_PYTHON ?? 'python',
    loadParser,
    spawnSync,
  } = input;
  const { dir: snapshotDir, changedPaths, diffHash } = context.snapshot;
  const policy = resolvePolicy(env);
  if (policy === 'off') return { policy, skipped: true, reason: 'policy-off', analysis: null, analysisPath: null };
  let result;
  try {
    result = await analyzeTree({
      rootDir: snapshotDir, changedPaths, diffHash, config, policy, now, pythonBin, loadParser, spawnSync,
      repo: context.repo, baseTreeOid: context.snapshot.baseTreeOid, mirrors: context.snapshot.mirrors, env,
    });
  } catch (error) {
    const failure = failureAnalysis({ diffHash, config, policy, error });
    const analysisPath = path.join(snapshotDir, ANALYSIS_RELATIVE_PATH);
    const artifact = await writeAnalysisArtifact({ analysisPath, analysis: failure, ensureDirectory: true });
    return { policy, skipped: false, reason: 'analysis-failed', analysis: failure, analysisPath: artifact.analysisPath, artifactWritten: artifact.artifactWritten, artifactError: artifact.artifactError };
  }
  if (result.skipped) return { policy, skipped: true, reason: result.reason, analysis: null, analysisPath: null };
  const artifact = await writeAnalysisArtifact({ analysisPath: result.analysisPath, analysis: result.analysis, ensureDirectory: true });
  return { policy, skipped: false, reason: null, analysis: result.analysis, analysisPath: artifact.analysisPath, artifactWritten: artifact.artifactWritten, artifactError: artifact.artifactError };
}

function failureAnalysis({ diffHash, config, policy, error }) {
  return {
    schema: SCHEMA,
    diffHash,
    status: 'failed',
    coverage: 'partial',
    scan: { filesRead: 0, filesSkipped: 0, elapsedMs: 0, truncated: false },
    config: {
      minSupport: config.minSupport,
      minSize: config.minSize,
      maxGroups: config.maxGroups,
      maxFileBytes: config.maxFileBytes,
      maxScanFiles: config.maxScanFiles,
      maxScanMs: config.maxScanMs,
      policy,
    },
    languages: [],
    mirrors: { groups: 0, copies: 0 },
    unparsedFiles: [],
    failures: [{ path: null, reason: 'analysis-failed', message: String(error?.message ?? error) }],
    excluded: [],
    droppedGroups: 0,
    belowSignal: { count: 0, byReason: { 'foreign-signature': 0, 'single-definition': 0, 'parameter-pair': 0 }, examples: [] },
    // The failed artifact carries every field a successful one does, so no reader has to special-case
    // the shape; the stage is not planned on this path and the verdict blocks on the failure first.
    preVerdicts: { 'staged-declarations': 0, 'in-file-repetition': 0, 'cross-file-clump': 0, 'pass-through': 0 },
    groups: [],
  };
}

// Standalone analysis of an already exported snapshot has only its mirror manifest.
async function snapshotMirrors(rootDir) {
  try {
    const mirrors = JSON.parse(await readFile(path.join(rootDir, '.review', 'mirrors.json'), 'utf8'));
    return mirrors.groups.map(group => group.copies).filter(Array.isArray);
  } catch {
    return [];
  }
}

function dedupeExcluded(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    const key = `${entry.path}\u0000${entry.ground}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.ground < b.ground ? -1 : 1));
}
