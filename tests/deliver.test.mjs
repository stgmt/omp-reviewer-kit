// Given/When/Then over the delivery command: which host is updated, which is skipped because it is not
// installed, and which is a failure because it is installed and did not answer. No real host is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { deliver, ensureCodexAutoUpdate, probe } from '../scripts/deliver.mjs';

const TEMPLATE = await readFile('templates/githooks/pre-commit', 'utf8');
const FORMAT_MARKER = TEMPLATE.split('\n')[1];
const LEGACY_TEMPLATE = `#!/bin/sh\n# omp-reviewer-kit hook v0.26.3 body-sha256:${'a'.repeat(64)}\nset -eu\n`;

/** A CLI table: command+args key to either stdout or a failure. */
const execFrom = (table) => (command, args) => {
  const key = [command, ...args].join(' ');
  const entry = table[key];
  if (entry === undefined) {
    const error = new Error(`ENOENT: ${key}`);
    error.code = 'ENOENT';
    throw error;
  }
  if (entry instanceof Error) throw entry;
  return entry;
};

const byHost = results => Object.fromEntries(results.map(result => [result.host, result]));

test('Given every host installed and current, When delivery runs, Then all three checks pass', () => {
  const exec = execFrom({
    'omp --version': 'omp/18.14.1',
    'omp plugin install github:stgmt/omp-reviewer-kit --force': '✓ Installed omp-reviewer-kit@0.28.0',
    'omp plugin list': '  omp-reviewer-kit@0.28.0',
    'claude --version': '2.0.0',
    'claude plugin update omp-reviewer-kit@omp-reviewer-kit': 'Plugin omp-reviewer-kit updated from 0.26.4 to 0.28.0',
    'claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user': 'Successfully enabled plugin: omp-reviewer-kit (scope: user)',
  });
  const results = deliver({ version: '0.28.0', template: TEMPLATE, execFile: exec });
  const hosts = byHost(results);
  assert.equal(hosts.OMP.ok, true);
  assert.match(hosts.OMP.detail, /0\.28\.0/);
  assert.equal(hosts['Claude Code'].ok, true);
  assert.equal(hosts['repository hooks'].ok, true);
  assert.match(hosts['repository hooks'].detail, /format only/);
});

test('Given OMP is not installed at all, When delivery runs, Then it is skipped instead of failing', () => {
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: execFrom({}) }));
  assert.equal(results.OMP.ok, true);
  assert.match(results.OMP.detail, /not installed/);
});

test('Given OMP is installed but does not answer, When delivery runs, Then delivery fails instead of skipping', () => {
  const broken = new Error('exit 1');
  broken.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: execFrom({ 'omp --version': broken }) }));
  assert.equal(results.OMP.ok, false);
  assert.match(results.OMP.detail, /installed but not answering/);
});

test('Given Claude Code is installed but does not answer, When delivery runs, Then delivery fails instead of skipping', () => {
  const broken = new Error('boom');
  broken.code = 'EACCES';
  const results = byHost(deliver({
    version: '0.28.0',
    template: TEMPLATE,
    execFile: execFrom({ 'claude --version': broken }),
  }));
  assert.equal(results['Claude Code'].ok, false);
});

test('Given Claude Code updates but the plugin stays disabled, When delivery runs, Then delivery fails instead of reporting success', () => {
  const broken = new Error('cannot enable');
  broken.code = 'EACCES';
  const results = byHost(deliver({
    version: '0.28.0',
    template: TEMPLATE,
    execFile: execFrom({
      'claude --version': '2.0.0',
      'claude plugin update omp-reviewer-kit@omp-reviewer-kit': 'Plugin omp-reviewer-kit updated from 0.26.4 to 0.28.0',
      'claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user': broken,
    }),
  }));
  assert.equal(results['Claude Code'].ok, false);
  assert.match(results['Claude Code'].detail, /enabling failed/);
});

test('Given the CLI refuses an already-enabled plugin on stderr, When delivery runs, Then the host stays ok', () => {
  const refusal = new Error('Command failed: claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user');
  refusal.stdout = '';
  refusal.stderr = '× Failed to enable plugin "omp-reviewer-kit@omp-reviewer-kit": Plugin "omp-reviewer-kit@omp-reviewer-kit" is already enabled at user scope';
  refusal.status = 1;
  const results = byHost(deliver({
    version: '0.28.0',
    template: TEMPLATE,
    execFile: execFrom({
      'claude --version': '2.0.0',
      'claude plugin update omp-reviewer-kit@omp-reviewer-kit': 'Plugin omp-reviewer-kit updated from 0.26.4 to 0.28.0',
      'claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user': refusal,
    }),
  }));
  assert.equal(results['Claude Code'].ok, true);
  assert.match(results['Claude Code'].detail, /already enabled/);
});

test('Given the plugin is already enabled, When delivery runs, Then the host stays ok', () => {
  const already = new Error('{"outcome":"failed","failureCode":"already_in_goal_state","alreadyInGoalState":true}');
  already.code = 'EACCES';
  const results = byHost(deliver({
    version: '0.28.0',
    template: TEMPLATE,
    execFile: execFrom({
      'claude --version': '2.0.0',
      'claude plugin update omp-reviewer-kit@omp-reviewer-kit': 'Plugin omp-reviewer-kit updated from 0.26.4 to 0.28.0',
      'claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user': already,
    }),
  }));
  assert.equal(results['Claude Code'].ok, true);
  assert.match(results['Claude Code'].detail, /already enabled/);
});

test('Given Claude Code cannot update the plugin, When delivery runs, Then the failed update is reported and enable is never attempted', () => {
  const calls = [];
  const updateError = new Error('could not reach marketplace');
  updateError.code = 'EACCES';
  const results = byHost(deliver({
    version: '0.28.0',
    template: TEMPLATE,
    execFile: (command, args) => {
      calls.push([command, ...args].join(' '));
      return execFrom({
        'claude --version': '2.0.0',
        'claude plugin update omp-reviewer-kit@omp-reviewer-kit': updateError,
        'claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user': 'Successfully enabled plugin: omp-reviewer-kit (scope: user)',
      })(command, args);
    },
  }));
  assert.equal(results['Claude Code'].ok, false);
  assert.match(results['Claude Code'].detail, /could not reach marketplace/);
  assert.equal(calls.includes('claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user'), false, 'a failed update must not be masked by a later enable');
});

test('Given a failed update with a succeeding enable, When delivery runs, Then the host still fails', () => {
  const results = byHost(deliver({
    version: '0.28.0',
    template: TEMPLATE,
    execFile: execFrom({
      'claude --version': '2.0.0',
      'claude plugin update omp-reviewer-kit@omp-reviewer-kit': new Error('could not reach marketplace'),
      'claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user': 'Successfully enabled plugin: omp-reviewer-kit (scope: user)',
    }),
  }));
  assert.equal(results['Claude Code'].ok, false, 'the failing update must decide the host result, not a later successful enable');
});

test('Given the shipped hook still names a release, When delivery runs, Then the invariant check fails', () => {
  const results = byHost(deliver({ version: '0.28.0', template: LEGACY_TEMPLATE, execFile: execFrom({}) }));
  assert.equal(results['repository hooks'].ok, false, 'any release marker fails, not just the current one');
});

test('Given the installed kit is not the delivered version, When delivery runs, Then OMP is reported as not current', () => {
  const exec = execFrom({
    'omp --version': 'omp/18.14.1',
    'omp plugin install github:stgmt/omp-reviewer-kit --force': '✓ Installed omp-reviewer-kit@0.26.4',
    'omp plugin list': '  omp-reviewer-kit@0.26.4',
  });
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: exec }));
  assert.equal(results.OMP.ok, false);
});

test('Given a marketplace entry that lags the release, When delivery runs, Then OMP is installed from GitHub and never upgraded through the entry', () => {
  const calls = [];
  const exec = (command, args) => {
    calls.push([command, ...args].join(' '));
    return execFrom({
      'omp --version': 'omp/18.14.1',
      'omp plugin install github:stgmt/omp-reviewer-kit --force': '✓ Installed omp-reviewer-kit@0.28.0',
      'omp plugin list': '● omp-reviewer-kit@0.28.0\n  omp-reviewer-kit@omp-reviewer-kit (0.27.0) (user)',
    })(command, args);
  };
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: exec }));
  assert.equal(results.OMP.ok, true, results.OMP.detail);
  assert.equal(calls.includes('omp plugin install github:stgmt/omp-reviewer-kit --force'), true);
  assert.equal(calls.some(call => call.startsWith('omp plugin upgrade')), false, 'a lagging marketplace entry must never move the plugin');
});

test('Given a failed OMP install, When delivery runs, Then OMP is not reported as delivered and the install error is kept', () => {
  const broken = new Error('network unreachable');
  broken.code = 'EACCES';
  const results = byHost(deliver({
    version: '0.28.0', template: TEMPLATE,
    execFile: execFrom({
      'omp --version': 'omp/18.14.1',
      'omp plugin install github:stgmt/omp-reviewer-kit --force': broken,
      'omp plugin list': '  omp-reviewer-kit@0.28.0',
    }),
  }));
  assert.equal(results.OMP.ok, false, 'a listed version cannot hide a failed install');
  assert.match(results.OMP.detail, /network unreachable/);
});

test('Given a failed OMP install with no output, When delivery runs, Then the detail still says the install failed', () => {
  const silent = new Error('   '); // probe trims the message to an empty output
  silent.code = 'EACCES';
  const results = byHost(deliver({
    version: '0.28.0', template: TEMPLATE,
    execFile: execFrom({
      'omp --version': 'omp/18.14.1',
      'omp plugin install github:stgmt/omp-reviewer-kit --force': silent,
      'omp plugin list': '  omp-reviewer-kit@0.28.0',
    }),
  }));
  assert.equal(results.OMP.ok, false);
  assert.equal(results.OMP.detail, 'the OMP install failed');
});

test('Given an executable that reports a missing binary, When it is probed, Then the state is absent rather than failed', () => {
  const missing = () => { const error = new Error('not found'); error.code = 'ENOENT'; throw error; };
  const failing = () => { const error = new Error('exit 2'); throw error; };
  assert.equal(probe(missing, 'omp', ['--version']).state, 'absent');
  assert.equal(probe(failing, 'omp', ['--version']).state, 'failed');
  assert.equal(probe(() => 'ok\n', 'omp', ['--version']).state, 'ok');
});

test('Given the shipped hook, When its marker is read, Then it is the format marker the delivery check expects', () => {
  assert.match(FORMAT_MARKER, /^# omp-reviewer-kit hook-format v\d+ body-sha256:/);
  assert.doesNotMatch(FORMAT_MARKER, /\bhook v\d+\.\d+\.\d+/);
});

test('Given the delivery CLI runs where the shipped hook names a release, When it finishes, Then it exits nonzero', async () => {
  const { mkdtemp, mkdir, copyFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const path = (await import('node:path')).default;
  const root = await mkdtemp(path.join(tmpdir(), 'deliver-cli-'));
  try {
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await mkdir(path.join(root, 'templates', 'githooks'), { recursive: true });
    await copyFile('scripts/deliver.mjs', path.join(root, 'scripts', 'deliver.mjs'));
    await mkdir(path.join(root, 'src', 'infra'), { recursive: true });
    await copyFile('src/infra/main-module.mjs', path.join(root, 'src', 'infra', 'main-module.mjs'));
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'omp-reviewer-kit', version: '0.28.0' }));
    await writeFile(path.join(root, 'templates', 'githooks', 'pre-commit'), LEGACY_TEMPLATE);
    const run = spawnSync(process.execPath, [path.join(root, 'scripts', 'deliver.mjs')], {
      cwd: root, encoding: 'utf8',
      env: { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, PATH: path.join(root, 'empty-bin') },
    });
    assert.equal(run.status, 1, 'a release marker in the shipped hook fails delivery');
    assert.match(run.stdout, /FAIL repository hooks/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given the delivery CLI runs with the format marker and no hosts installed, When it finishes, Then it exits zero', async () => {
  const { mkdtemp, mkdir, copyFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const path = (await import('node:path')).default;
  const root = await mkdtemp(path.join(tmpdir(), 'deliver-cli-'));
  try {
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await mkdir(path.join(root, 'templates', 'githooks'), { recursive: true });
    await copyFile('scripts/deliver.mjs', path.join(root, 'scripts', 'deliver.mjs'));
    await mkdir(path.join(root, 'src', 'infra'), { recursive: true });
    await copyFile('src/infra/main-module.mjs', path.join(root, 'src', 'infra', 'main-module.mjs'));
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'omp-reviewer-kit', version: '0.28.0' }));
    await writeFile(path.join(root, 'templates', 'githooks', 'pre-commit'), TEMPLATE);
    const run = spawnSync(process.execPath, [path.join(root, 'scripts', 'deliver.mjs')], {
      cwd: root, encoding: 'utf8',
      env: { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, PATH: path.join(root, 'empty-bin') },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Given a Codex config, When auto-update is ensured, Then only the marketplace section changes', () => {
  const off = '[model]\nname = "x"\n\n[marketplaces.omp-reviewer-kit]\nsource_type = "git"\nauto_update = false\nref = "main"\n\n[other]\nkey = 1\n';
  const flipped = ensureCodexAutoUpdate(off);
  assert.equal(flipped.status, 'updated');
  assert.match(flipped.text, /auto_update = true/u);
  assert.match(flipped.text, /\[other\]\nkey = 1/u);
  const absent = '[marketplaces.omp-reviewer-kit]\nsource_type = "git"\n\n[other]\nkey = 1\n';
  const inserted = ensureCodexAutoUpdate(absent);
  assert.equal(inserted.status, 'updated');
  assert.ok(inserted.text.indexOf('auto_update = true') < inserted.text.indexOf('[other]'), 'the key lands inside the marketplace section');
  const on = ensureCodexAutoUpdate(flipped.text);
  assert.equal(on.status, 'enabled');
  assert.equal(on.text, flipped.text);
  const missing = ensureCodexAutoUpdate('[other]\nkey = 1\n');
  assert.equal(missing.status, 'no-section');
  assert.equal(missing.text, '[other]\nkey = 1\n');
  const commented = ensureCodexAutoUpdate('[marketplaces.omp-reviewer-kit]\nauto_update = false # keep manual\n');
  assert.equal(commented.status, 'updated');
  assert.match(commented.text, /auto_update = true # keep manual/u);
  assert.equal(commented.text.split('auto_update').length - 1, 1, 'no duplicate key is inserted');
});

async function tempHome(t) {
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const home = await mkdtemp(path.join(tmpdir(), 'deliver-home-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  return { home, path, mkdir };
}

test('Given Codex installed with the marketplace configured, When delivery runs, Then it upgrades, verifies the version and switches auto_update on', async t => {
  const { home, path, mkdir } = await tempHome(t);
  const { writeFile, readFile } = await import('node:fs/promises');
  await mkdir(path.join(home, '.codex'), { recursive: true });
  const configPath = path.join(home, '.codex', 'config.toml');
  await writeFile(configPath, '[marketplaces.omp-reviewer-kit]\nsource_type = "git"\nsource = "https://github.com/stgmt/omp-reviewer-kit.git"\nauto_update = false\n');
  const calls = [];
  const exec = (command, args) => {
    calls.push([command, ...args].join(' '));
    return execFrom({
      'codex --version': 'codex-cli 0.166.0',
      'codex plugin marketplace list': 'omp-reviewer-kit C:\\tmp\\marketplace',
      'codex plugin marketplace upgrade omp-reviewer-kit': 'Upgraded marketplace omp-reviewer-kit',
      'codex plugin list': 'omp-reviewer-kit@omp-reviewer-kit  installed, enabled  0.28.0  C:\\tmp\\marketplace',
    })(command, args);
  };
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: exec, home, env: {} }));
  assert.equal(results.Codex.ok, true, results.Codex.detail);
  assert.match(results.Codex.detail, /0\.28\.0.*auto_update on/u);
  assert.equal(calls.includes('codex plugin marketplace upgrade omp-reviewer-kit'), true);
  assert.match(await readFile(configPath, 'utf8'), /auto_update = true/u);
});

test('Given Codex without the marketplace, When delivery runs, Then it adds the marketplace and installs the plugin', async t => {
  const { home } = await tempHome(t);
  const calls = [];
  let listed = false;
  let pluginInstalled = false;
  const exec = (command, args) => {
    const key = [command, ...args].join(' ');
    calls.push(key);
    if (key === 'codex plugin list') return pluginInstalled
      ? 'omp-reviewer-kit@omp-reviewer-kit  installed, enabled  0.28.0  C:\\tmp\\marketplace'
      : 'other@elsewhere  installed, enabled  1.0.0';
    if (key === 'codex plugin marketplace list') return listed ? 'omp-reviewer-kit C:\\tmp\\marketplace' : 'openai-bundled C:\\tmp\\bundled';
    if (key === 'codex plugin marketplace add stgmt/omp-reviewer-kit') { listed = true; return 'Added marketplace'; }
    if (key === 'codex plugin add omp-reviewer-kit@omp-reviewer-kit') { pluginInstalled = true; return 'Added plugin'; }
    return execFrom({
      'codex --version': 'codex-cli 0.166.0',
      'codex plugin marketplace upgrade omp-reviewer-kit': 'Upgraded',
    })(command, args);
  };
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: exec, home, env: {} }));
  assert.equal(results.Codex.ok, true, results.Codex.detail);
  assert.equal(calls.includes('codex plugin marketplace add stgmt/omp-reviewer-kit'), true);
  assert.equal(calls.includes('codex plugin add omp-reviewer-kit@omp-reviewer-kit'), true);
});

test('Given Codex installed but not answering, When delivery runs, Then delivery fails instead of skipping', () => {
  const broken = new Error('boom');
  broken.code = 'EACCES';
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: execFrom({ 'codex --version': broken }) }));
  assert.equal(results.Codex.ok, false);
  assert.match(results.Codex.detail, /installed but not answering/u);
});

test('Given Antigravity installed, When delivery runs, Then the global skills are synced and verified', async t => {
  const { home, path, mkdir } = await tempHome(t);
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(path.dirname(home), 'deliver-root-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const names = ['using-reviewer-kit', 'multi-stage-review', 'reality-first-review', 'range-audit', 'slop'];
  for (const name of names) {
    await mkdir(path.join(root, 'skills', name), { recursive: true });
    await writeFile(path.join(root, 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }
  const staleDir = path.join(home, '.gemini', 'config', 'skills', 'using-reviewer-kit');
  await mkdir(staleDir, { recursive: true });
  await writeFile(path.join(staleDir, 'stale.txt'), 'old');
  const results = byHost(deliver({
    version: '0.28.0', template: TEMPLATE,
    execFile: execFrom({ 'agy --version': '1.2.1' }),
    root, home, env: {},
  }));
  assert.equal(results.Antigravity.ok, true, results.Antigravity.detail);
  assert.match(results.Antigravity.detail, /5 global skill/u);
  for (const name of names) {
    assert.equal(await readFile(path.join(home, '.gemini', 'config', 'skills', name, 'SKILL.md'), 'utf8'), `# ${name}\n`);
  }
  await assert.rejects(readFile(path.join(staleDir, 'stale.txt'), 'utf8'), 'a stale file from the previous copy does not survive the sync');
});

test('Given Codex still lists the previous plugin version after upgrade, When delivery runs, Then Codex fails instead of reporting success', async t => {
  const { home } = await tempHome(t);
  const results = byHost(deliver({
    version: '0.28.0', template: TEMPLATE, home, env: {},
    execFile: execFrom({
      'codex --version': 'codex-cli 0.166.0',
      'codex plugin marketplace list': 'omp-reviewer-kit C:\\tmp\\marketplace',
      'codex plugin marketplace upgrade omp-reviewer-kit': 'Upgraded',
      'codex plugin list': 'omp-reviewer-kit@omp-reviewer-kit  installed, enabled  0.27.0  C:\\tmp\\marketplace',
    }),
  }));
  assert.equal(results.Codex.ok, false);
  assert.match(results.Codex.detail, /not at 0\.28\.0/u);
});

test('Given Antigravity installed but not answering, When delivery runs, Then delivery fails instead of skipping or syncing', () => {
  const broken = new Error('boom');
  broken.code = 'EACCES';
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: execFrom({ 'agy --version': broken }) }));
  assert.equal(results.Antigravity.ok, false);
  assert.match(results.Antigravity.detail, /installed but not answering/u);
});

test('Given Antigravity answering but the skills source unreadable, When delivery runs, Then the sync failure is reported', async t => {
  const { home, path } = await tempHome(t);
  const { mkdtemp, rm } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(path.dirname(home), 'deliver-empty-root-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const results = byHost(deliver({
    version: '0.28.0', template: TEMPLATE, root, home, env: {},
    execFile: execFrom({ 'agy --version': '1.2.1' }),
  }));
  assert.equal(results.Antigravity.ok, false);
  assert.ok(results.Antigravity.detail.length > 0);
});

test('Given neither Codex nor Antigravity installed, When delivery runs, Then both are skipped instead of failing', () => {
  const results = byHost(deliver({ version: '0.28.0', template: TEMPLATE, execFile: execFrom({}) }));
  assert.equal(results.Codex.ok, true);
  assert.match(results.Codex.detail, /not installed/u);
  assert.equal(results.Antigravity.ok, true);
  assert.match(results.Antigravity.detail, /not installed/u);
});
