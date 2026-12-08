// One artifact contract for the three deterministic analyzer stages (maintainability, reuse and
// version census). Each stage owns its analysis; the write, the failure message and the progress
// line are the same everywhere, so a fourth stage cannot invent a fourth failure shape.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Writes one analyzer artifact. A failed write is a reported value, never a thrown error: the
 * analysis is already in memory and the review is never lost to a missing convenience file.
 *
 * @param {{ analysisPath: string, analysis: object, ensureDirectory?: boolean }} input
 * @returns {Promise<{ analysisPath: string|null, artifactWritten: boolean, artifactError: string|null }>}
 */
export async function writeAnalysisArtifact({ analysisPath, analysis, ensureDirectory = false }) {
  try {
    if (ensureDirectory) await mkdir(path.dirname(analysisPath), { recursive: true });
    await writeFile(analysisPath, `${JSON.stringify(analysis, null, 2)}\n`, 'utf8');
    return { analysisPath, artifactWritten: true, artifactError: null };
  } catch (error) {
    return { analysisPath: null, artifactWritten: false, artifactError: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The single progress line for a failed analyzer artifact. Null when the stage was skipped or the
 * write succeeded, so the host has one expression instead of one branch per stage.
 *
 * @param {string} label
 * @param {{ skipped?: boolean, artifactError?: string|null }|null|undefined} result
 * @returns {string|null}
 */
export function reportArtifactError(label, result) {
  if (!result || result.skipped || !result.artifactError) return null;
  return `${label} artifact not written (${result.artifactError}); lines still supplied`;
}
