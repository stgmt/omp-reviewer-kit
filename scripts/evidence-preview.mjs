#!/usr/bin/env node
// Dry-run preview of the evidence gate, before a commit: for a list of paths it prints the scope
// coverage from the base revision (and which pattern covered each path), which scope patterns are
// unsupported, whether the records sha256 matches the manifest, and the record sections with
// stable ids the verifier will see. Exit 1 when something would block the commit (uncovered path,
// unsupported pattern, hash mismatch, missing/failed evidence); 0 when the gate is satisfied,
// waived, or not applicable. No model runs and nothing is written.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { previewBaseEvidence } from '../src/native/evidence/manifest.mjs';
import { isMainModule } from '../src/infra/main-module.mjs';

function stagedPaths(repo) {
  try {
    const out = execFileSync('git', ['-C', repo, 'diff', '--cached', '--name-only', '-z'], { encoding: 'utf8' });
    return out.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * @param {string[]} argv
 * @returns {{ repo: string, paths: string[]|null }}
 */
export function parsePreviewArgs(argv) {
  const positional = [];
  let paths = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--paths') {
      const joined = argv[index + 1] ?? '';
      index += 1;
      paths = joined.split(',').map(value => value.trim()).filter(Boolean);
    } else if (arg.startsWith('--paths=')) {
      paths = arg.slice('--paths='.length).split(',').map(value => value.trim()).filter(Boolean);
    } else if (arg === '--') {
      positional.push(...argv.slice(index + 1));
      break;
    } else {
      positional.push(arg);
    }
  }
  return { repo: positional[0] ?? process.cwd(), paths };
}

/**
 * @param {{ repo: string, changedPaths: string[], env?: NodeJS.ProcessEnv }} input
 * @returns {{ lines: string[], ok: boolean }}
 */
export function formatEvidencePreview({ repo, changedPaths, env = process.env, preview = previewBaseEvidence({ repo, changedPaths, env }) }) {
  const lines = [];
  lines.push(`evidence preview: ${preview.status}${preview.baseSha ? ` at ${preview.baseSha.slice(0, 12)}` : ''}`);
  if (preview.reason && preview.status !== 'valid') lines.push(`reason: ${preview.reason.replace(/\s+/g, ' ').trim()}`);
  const records = preview.records;
  if (records.name) {
    const state = records.match === true ? 'match' : records.match === false ? 'MISMATCH' : 'unchecked';
    lines.push(`records: ${records.name} sha256 ${(records.sha256 ?? 'unknown').slice(0, 12)} vs manifest ${(records.manifestSha256 ?? 'missing').slice(0, 12)} (${state})`);
  } else {
    lines.push('records: none in the base revision manifest');
  }
  if (preview.unsupportedPatterns.length > 0) {
    lines.push(`unsupported scope pattern(s): ${preview.unsupportedPatterns.join(', ')}`);
    lines.push('supported forms: exact path, `*` inside one path segment (e.g. dir/billing_*.go), a whole `**` segment, `**` alone');
  }
  for (const entry of preview.coverage) {
    lines.push(entry.covered ? `path ${entry.path}: covered by ${entry.pattern}` : `path ${entry.path}: NOT COVERED`);
  }
  if (preview.coverage.length === 0) lines.push('path coverage: no subject paths');
  if (preview.sections.length > 0) {
    lines.push(`record sections visible to the verifier from HEAD (${preview.sections.length}):`);
    for (const section of preview.sections) {
      const behavior = section.behavior ? ` [${section.behavior}]` : '';
      const where = section.startLine ? ` (lines ${section.startLine}-${section.endLine})` : '';
      lines.push(`  ${section.id} — ${String(section.heading ?? section.id).replace(/\s+/g, ' ').trim()}${behavior}${where}`);
    }
  } else if (preview.status === 'valid') {
    lines.push('record sections visible to the verifier from HEAD: none (records carry no headings)');
  }
  for (const issue of Array.isArray(preview.lint) ? preview.lint : []) {
    lines.push(`records lint ${issue.severity} line ${issue.line} [${issue.code}]: ${issue.message}`);
  }
  const ok = preview.status === 'valid' || preview.status === 'waived' || preview.status === 'not-applicable';
  const blocked = !ok || preview.uncovered.length > 0 || preview.unsupportedPatterns.length > 0 || records.match === false;
  if (blocked && preview.status === 'valid') {
    lines.push('next: fix the NOT COVERED paths or unsupported patterns above, or commit the evidence (manifest + records) first — the review reads evidence only from HEAD');
  }
  return { lines, ok: !blocked };
}

export async function main(argv = process.argv.slice(2), { env = process.env, stdout = process.stdout } = {}) {
  const { repo: repoArg, paths } = parsePreviewArgs(argv);
  const repo = path.resolve(repoArg);
  const changedPaths = paths ?? stagedPaths(repo);
  const { lines, ok } = formatEvidencePreview({ repo, changedPaths, env });
  for (const line of lines) stdout.write(`${line}\n`);
  return ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  const code = await main();
  process.exitCode = code;
}
