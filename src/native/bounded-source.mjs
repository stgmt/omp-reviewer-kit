// One bounded file read for every analysis extractor. The size cap, the read and the reason a file
// was not read live here once; the truncation policy (a fixed path count for the version census, a
// wall-clock budget for the maintainability scan) stays with the extractor that owns it, because
// those are two different budgets, not two copies of one.

import { readFile, stat } from 'node:fs/promises';

/**
 * @param {string} absolute
 * @param {{ maxFileBytes?: number, tooLargeReason?: string, rejectNul?: boolean }} [options]
 * @returns {Promise<{ source: string, reason?: undefined, stage?: undefined } | { reason: string, stage: 'stat'|'size'|'read'|'content', source?: undefined }>}
 */
export async function readBoundedSource(absolute, { maxFileBytes = Infinity, tooLargeReason = 'oversized', rejectNul = false } = {}) {
  let size;
  try {
    size = (await stat(absolute)).size;
  } catch {
    return { reason: 'unreadable', stage: 'stat' };
  }
  if (size > maxFileBytes) return { reason: tooLargeReason, stage: 'size' };
  let source;
  try {
    source = await readFile(absolute, 'utf8');
  } catch {
    return { reason: 'unreadable', stage: 'read' };
  }
  if (rejectNul && source.includes('\u0000')) return { reason: 'unreadable', stage: 'content' };
  return { source };
}
