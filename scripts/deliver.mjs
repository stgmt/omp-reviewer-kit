#!/usr/bin/env node
// With no arguments, update every marketplace host present on this machine: OMP, Claude Code,
// Codex (Git marketplace upgrade, which also force-reinstalls the plugin at the new version) and
// Antigravity (the review skills copied into its global skills directory). DSH is an explicit,
// separate target:
//   node scripts/deliver.mjs --target dsh --release-root <verified extraction> --preview|--apply|--verify [--home <profile>]
// Each marketplace host is updated through
// its own versioned link — OMP's marketplace entry, Claude Code's marketplace — and repositories need
// nothing at all: their hook carries the hook *format*, not the release, so a new release leaves it
// byte-identical. That is why this script has no repository step: the absence of one is the feature.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMainModule } from '../src/infra/main-module.mjs';

// A hook that names any release — not only this one — is the coupling this change removed, so the check
// is a shape, never a comparison with the version being delivered.
const RELEASE_MARKER = /^# omp-reviewer-kit hook v\d+\.\d+\.\d+ body-sha256:/m;

// The skills an Antigravity agent needs to run the review protocol by hand (its global skills
// directory is the documented location the App and CLI both read). The set mirrors the DSH
// delivery so both hosts carry the same protocol.
const ANTIGRAVITY_SKILLS = ['using-reviewer-kit', 'multi-stage-review', 'reality-first-review', 'range-audit', 'slop'];
const CODEX_MARKETPLACE = 'omp-reviewer-kit';
const CODEX_MARKETPLACE_SOURCE = 'stgmt/omp-reviewer-kit';
// The OMP marketplace entry points at a checkout, not at the release tag, so it can lag the
// published version. Delivery installs the released plugin from GitHub instead of upgrading
// through that entry, because `plugin upgrade` would then move the plugin backwards.
const OMP_PLUGIN_SOURCE = 'github:stgmt/omp-reviewer-kit';

/**
 * Ensures `auto_update = true` inside the kit's marketplace section of a Codex config.toml, so
 * Codex itself refreshes the Git marketplace snapshot (and force-reinstalls the plugin at the
 * new version) instead of leaving the user on a stale snapshot. Only the existing section is
 * touched; a missing section is reported, never invented (a bare section without a source
 * would be an invalid marketplace entry).
 *
 * @param {string} toml
 * @returns {{ text: string, status: 'enabled'|'updated'|'no-section' }}
 */
export function ensureCodexAutoUpdate(toml) {
  const lines = String(toml).split('\n');
  const header = lines.findIndex(line => line.trim() === `[marketplaces.${CODEX_MARKETPLACE}]`);
  if (header < 0) return { text: toml, status: 'no-section' };
  let end = lines.findIndex((line, index) => index > header && line.trim().startsWith('['));
  if (end < 0) end = lines.length;
  for (let index = header + 1; index < end; index += 1) {
    const match = /^\s*auto_update\s*=\s*(true|false)\b/.exec(lines[index].replace(/\r$/, ''));
    if (!match) continue;
    if (match[1] === 'true') return { text: toml, status: 'enabled' };
    // Flip only the value, keeping any trailing comment; inserting a second key would
    // leave the section with duplicate auto_update entries.
    lines[index] = lines[index].replace(/(auto_update\s*=\s*)(?:true|false)\b/, '$1true');
    return { text: lines.join('\n'), status: 'updated' };
  }
  lines.splice(header + 1, 0, 'auto_update = true');
  return { text: lines.join('\n'), status: 'updated' };
}

/**
 * Runs one CLI command. `absent` means the executable is not on this machine; `failed` means it is
 * there and did not answer. A broken host must never be reported as a skipped one.
 *
 * @param {(command: string, args: string[]) => string} execFile prints stdout and throws on failure
 * @param {string} command
 * @param {string[]} args
 * @returns {{ state: 'ok'|'absent'|'failed', output: string }}
 */
export function probe(execFile, command, args) {
  try {
    return { state: 'ok', output: String(execFile(command, args) ?? '').trim() };
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    const output = String(error?.stdout || error?.stderr || error?.message || error).trim();
    return { state: code === 'ENOENT' ? 'absent' : 'failed', output };
  }
}

/**
 * @param {{
 *   version: string,
 *   template: string,
 *   execFile?: (command: string, args: string[]) => string,
 * }} options
 * @returns {Array<{ host: string, ok: boolean, detail: string }>}
 */
export function deliver({ version, template, execFile = (command, args) => execFileSync(command, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }),
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), home = homedir(), env = process.env }) {
  const results = [];
  const add = (host, ok, detail) => results.push({ host, ok, detail });

  // OMP: install the released plugin from GitHub and verify the installed version. The marketplace
  // entry is not a version source: it can lag the release, and `plugin upgrade` then downgrades.
  const omp = probe(execFile, 'omp', ['--version']);
  if (omp.state === 'absent') {
    add('OMP', true, 'not installed on this machine; skipped');
  } else if (omp.state === 'failed') {
    add('OMP', false, `installed but not answering: ${omp.output.split('\n')[0] || 'no output'}`);
  } else {
    const install = probe(execFile, 'omp', ['plugin', 'install', OMP_PLUGIN_SOURCE, '--force']);
    const listed = probe(execFile, 'omp', ['plugin', 'list']);
    const installed = listed.state === 'ok' && listed.output.includes(`omp-reviewer-kit@${version}`);
    // A listed version is not a delivery when the install failed: the error is what the
    // operator needs, and reporting the version next to ok=false would hide it.
    add('OMP', install.state === 'ok' && installed, install.state !== 'ok'
      ? install.output.split('\n')[0] || 'the OMP install failed'
      : installed ? `omp-reviewer-kit@${version}` : 'not installed at this version');
  }

  // Claude Code: `update` re-reads the marketplace, which points at the repository that tags releases.
  const claude = probe(execFile, 'claude', ['--version']);
  if (claude.state === 'absent') {
    add('Claude Code', true, 'not installed on this machine; skipped');
  } else if (claude.state === 'failed') {
    add('Claude Code', false, `installed but not answering: ${claude.output.split('\n')[0] || 'no output'}`);
  } else {
    const update = probe(execFile, 'claude', ['plugin', 'update', 'omp-reviewer-kit@omp-reviewer-kit']);
    if (update.state !== 'ok') {
      add('Claude Code', false, update.output.split('\n')[0] || 'update failed');
    } else {
      // `update` keeps a previously disabled plugin disabled; an install is enabled by default.
      // Delivery must leave the host enabled whatever the state was before it ran.
      const enabled = probe(execFile, 'claude', ['plugin', 'enable', 'omp-reviewer-kit@omp-reviewer-kit', '--scope', 'user']);
      // `enable` exits 1 with `already_in_goal_state` when the plugin is already on; that is the
      // desired state, not a failure. Any other non-zero exit remains a failure.
      const alreadyEnabled = enabled.state !== 'ok' && /already_in_goal_state|already enabled/i.test(enabled.output);
      add('Claude Code', enabled.state === 'ok' || alreadyEnabled, enabled.state === 'ok'
        ? 'omp-reviewer-kit enabled at user scope'
        : alreadyEnabled
          ? 'omp-reviewer-kit already enabled at user scope'
          : `updated, but enabling failed: ${enabled.output.split('\n')[0] || 'no output'}`);
    }
  }

  // Codex: the kit is a Git marketplace plugin. `marketplace upgrade` refreshes the snapshot and
  // force-reinstalls installed plugins at the version the refreshed snapshot declares; with
  // `auto_update = true` in the marketplace's config section Codex does the same on its own
  // startup/list checks, so delivery both upgrades now and switches that on for next time.
  const codex = probe(execFile, 'codex', ['--version']);
  if (codex.state === 'absent') {
    add('Codex', true, 'not installed on this machine; skipped');
  } else if (codex.state === 'failed') {
    add('Codex', false, `installed but not answering: ${codex.output.split('\n')[0] || 'no output'}`);
  } else {
    const marketplaces = probe(execFile, 'codex', ['plugin', 'marketplace', 'list']);
    let failure = marketplaces.state !== 'ok' ? (marketplaces.output.split('\n')[0] || 'marketplace list failed') : null;
    if (!failure && !marketplaces.output.includes(CODEX_MARKETPLACE)) {
      const added = probe(execFile, 'codex', ['plugin', 'marketplace', 'add', CODEX_MARKETPLACE_SOURCE]);
      if (added.state !== 'ok') failure = added.output.split('\n')[0] || 'marketplace add failed';
    }
    if (!failure) {
      const upgraded = probe(execFile, 'codex', ['plugin', 'marketplace', 'upgrade', CODEX_MARKETPLACE]);
      if (upgraded.state !== 'ok') failure = upgraded.output.split('\n')[0] || 'marketplace upgrade failed';
    }
    let plugins = failure ? null : probe(execFile, 'codex', ['plugin', 'list']);
    const pluginLine = () => (plugins?.output ?? '').split('\n').find(line => line.includes(`${CODEX_MARKETPLACE}@${CODEX_MARKETPLACE}`)) ?? '';
    if (!failure && !pluginLine()) {
      const installedPlugin = probe(execFile, 'codex', ['plugin', 'add', `${CODEX_MARKETPLACE}@${CODEX_MARKETPLACE}`]);
      if (installedPlugin.state !== 'ok') failure = installedPlugin.output.split('\n')[0] || 'plugin add failed';
      else plugins = probe(execFile, 'codex', ['plugin', 'list']);
    }
    if (failure) {
      add('Codex', false, failure);
    } else {
      const line = pluginLine();
      const installed = line.includes('installed') && line.includes(version);
      let autoUpdate = 'auto_update unknown';
      try {
        const configPath = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
        if (existsSync(configPath)) {
          const ensured = ensureCodexAutoUpdate(readFileSync(configPath, 'utf8'));
          if (ensured.status !== 'no-section') {
            if (ensured.text !== readFileSync(configPath, 'utf8')) writeFileSync(configPath, ensured.text, 'utf8');
            autoUpdate = 'auto_update on';
          } else autoUpdate = 'auto_update not set (no marketplace section)';
        }
      } catch { /* the report below still reflects the plugin state honestly */ }
      add('Codex', installed, installed ? `${CODEX_MARKETPLACE}@${version}, ${autoUpdate}` : `plugin not at ${version}: ${line.trim() || 'not listed'}`);
    }
  }

  // Antigravity: no marketplace step in the kit — the agent runs the same CLI protocol and the
  // repository git hook is the hard gate on any host. What it needs natively is the protocol
  // skills in its documented global location (~/.gemini/config/skills, read by App and CLI).
  const antigravity = probe(execFile, 'agy', ['--version']);
  if (antigravity.state === 'absent') {
    add('Antigravity', true, 'not installed on this machine; skipped');
  } else if (antigravity.state === 'failed') {
    add('Antigravity', false, `installed but not answering: ${antigravity.output.split('\n')[0] || 'no output'}`);
  } else {
    try {
      const sourceRoot = path.join(root, 'skills');
      const destRoot = path.join(home, '.gemini', 'config', 'skills');
      let synced = 0;
      for (const name of ANTIGRAVITY_SKILLS) {
        const source = path.join(sourceRoot, name);
        const dest = path.join(destRoot, name);
        rmSync(dest, { recursive: true, force: true });
        cpSync(source, dest, { recursive: true, force: true });
        const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
        if (hash(path.join(source, 'SKILL.md')) !== hash(path.join(dest, 'SKILL.md'))) throw new Error(`${name} skill copy mismatch`);
        synced += 1;
      }
      add('Antigravity', true, `${synced} global skill(s) synced to ~/.gemini/config/skills`);
    } catch (error) {
      add('Antigravity', false, error instanceof Error ? error.message : String(error));
    }
  }

  // Repositories: nothing to do, and that is checked rather than assumed.
  const carriesRelease = RELEASE_MARKER.test(template);
  add('repository hooks', !carriesRelease, carriesRelease
    ? 'the hook template names a release; delivering one would rewrite every repository'
    : 'the hook template names the hook format only, so a release changes nothing in a repository');

  return results;
}

/**
 * The exit code of a delivery run: zero only when every host checked out.
 *
 * @param {Array<{ ok: boolean }>} results
 * @returns {0|1}
 */
export function exitCodeFor(results) {
  return results.every(result => result.ok) ? 0 : 1;
}

const isCli = isMainModule(import.meta.url);
if (isCli && process.argv.length > 2) {
  // Never fall through to marketplace upgrades on a malformed DSH request.
  try {
    const { runDshCli } = await import('./deliver-dsh.mjs');
    runDshCli(process.argv.slice(2));
  } catch (error) {
    console.error(`FAIL DSH - ${error.message}`);
    process.exitCode = 1;
  }
} else if (isCli) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const template = readFileSync(path.join(root, 'templates', 'githooks', 'pre-commit'), 'utf8');
  const results = deliver({ version, template });
  for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.host} - ${result.detail}`);
  const failed = results.filter(result => !result.ok);
  console.log(`\ndelivered ${version}: ${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = exitCodeFor(results);
}
