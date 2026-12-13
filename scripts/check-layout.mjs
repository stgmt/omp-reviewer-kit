import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { HOOK_FORMAT, isOwnedHook, parseHookFormat } from '../src/domain/hook-template.mjs';
import { assertHostManifestsCurrent, checkHostManifests } from './sync-host-manifests.mjs';
import { compareRunnerVersions, pluginVersion, runnerVersionString } from '../src/domain/runner-version.mjs';
import { CLAUDE_PLUGIN_FILES, CLAUDE_PLUGIN_MAX_BYTES, REQUIRED_FILES, assertRequiredFiles } from '../src/infra/layout-required.mjs';


await assertRequiredFiles(process.cwd(), REQUIRED_FILES);

// The repository's runner is the thin stub the installer writes: byte-identical to its template, never a copy of the algorithm.
const stubRunner = await readFile('templates/review-kit/run-review.mjs', 'utf8');
const localRunner = await readFile('.omp/review-kit/run-review.mjs', 'utf8');
if (localRunner !== stubRunner) {
  throw new Error('.omp/review-kit/run-review.mjs must be identical to templates/review-kit/run-review.mjs (the thin stub).');
}
if (!runnerVersionString(stubRunner) || Buffer.byteLength(stubRunner) > 4096) {
  throw new Error('templates/review-kit/run-review.mjs must be the thin stub: its marker line, at most 4 KB.');
}

// The transport is fixed; release metadata belongs to the package.
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const algorithm = await readFile('scripts/run-review.mjs', 'utf8');
const digest = createHash('sha256').update(algorithm.replaceAll('\r\n', '\n')).digest('hex');
if (pkg.bin?.['review-kit'] !== './scripts/run-review.mjs' || digest !== '1b88955e165ececaf74adebee6d992d76a96b31a6090d9d7d0e12e528f1a7d71') {
  throw new Error('scripts/run-review.mjs must be the fixed package entry point.');
}

// The native review imports OMP's library: it is pinned to one exact version, never a range, so doctor can compare it.
if (!/^\d+\.\d+\.\d+$/.test(pkg.dependencies?.['@oh-my-pi/pi-coding-agent'] ?? '')) {
  throw new Error('package.json must pin @oh-my-pi/pi-coding-agent to one exact version (no range).');
}

// The stub's marker must outrank the package release: an installer that predates the stub then keeps the stub instead of writing the algorithm over it.
if (compareRunnerVersions(runnerVersionString(stubRunner), pluginVersion(pkg)) !== 1) {
  throw new Error(`templates/review-kit/run-review.mjs must carry a runner marker above the package release v${pkg.version}.`);
}

// The hook template carries the hook format and the digest of its own body (see
// src/domain/hook-template.mjs). A release does not touch it: installed repositories recognise an
// unedited hook by that marker, and a release that changed the file would rewrite every repository.
const hookTemplate = await readFile('templates/githooks/pre-commit', 'utf8');
if (!isOwnedHook(hookTemplate) || parseHookFormat(hookTemplate).format !== HOOK_FORMAT) {
  throw new Error(`templates/githooks/pre-commit must carry hook-format v${HOOK_FORMAT} and a matching digest; run node scripts/stamp-hook.mjs.`);
}

// The Claude shell: version-synchronized, exact file set, small payload.
const shellManifest = JSON.parse(await readFile('claude-plugin/.claude-plugin/plugin.json', 'utf8'));
const claudeCatalog = JSON.parse(await readFile('.claude-plugin/marketplace.json', 'utf8'));
if (shellManifest.version !== pkg.version || claudeCatalog.plugins[0].version !== pkg.version) {
  throw new Error('Claude plugin manifest and marketplace versions must equal package.json version.');
}
if (claudeCatalog.plugins[0].source !== './claude-plugin') {
  throw new Error('.claude-plugin/marketplace.json must point its source at ./claude-plugin.');
}
const shellFiles = [];
const walk = async (dir) => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full);
    else shellFiles.push(full);
  }
};
await walk('claude-plugin');
const shellRelative = shellFiles.map((file) => path.relative('claude-plugin', file).split(path.sep).join('/')).sort();
if (JSON.stringify(shellRelative) !== JSON.stringify([...CLAUDE_PLUGIN_FILES].sort())) {
  throw new Error(`claude-plugin/ must contain exactly: ${CLAUDE_PLUGIN_FILES.join(', ')} (found ${shellRelative.join(', ')}).`);
}
let shellBytes = 0;
for (const file of shellFiles) shellBytes += (await stat(file)).size;
if (shellBytes > CLAUDE_PLUGIN_MAX_BYTES) {
  throw new Error(`claude-plugin/ is ${shellBytes} bytes; the limit is ${CLAUDE_PLUGIN_MAX_BYTES}.`);
}

assertHostManifestsCurrent(await checkHostManifests({ root: process.cwd(), version: pkg.version }), pkg.version);

console.log(`layout ok: ${REQUIRED_FILES.length} files verified; vendored runner is the stub and the package entry is fixed`);
