import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { deliverDsh, recognizedLegacySkill } from '../scripts/deliver-dsh.mjs';

const skillNames = ['using-reviewer-kit', 'multi-stage-review', 'reality-first-review', 'range-audit', 'slop'];
const cli = path.resolve('scripts/deliver.mjs');

test('DSH accepts the original v0.3.0 LF fingerprints only for their own skill names', () => {
  // Tag v0.3.0, commit 5555d734bae6c67b7aa81bd7530811d13528595c; no Git history needed in CI.
  const multi = '418fee4d740bd1ef23db91fe5e8e1515887d3ffb9946a0064ccd457dac1e9774';
  const reality = 'f32bf58ea3e9445a8fdfcc8de8b681b408a3276119adbd3064180bc45e275d99';
  for (const name of skillNames) {
    assert.equal(recognizedLegacySkill(name, multi), name === 'multi-stage-review');
    assert.equal(recognizedLegacySkill(name, reality), name === 'reality-first-review');
  }
});

test('DSH accepts receiptless copies of both changing instructions from v0.41.0 only under their original names', () => {
  const prior = {
    'using-reviewer-kit': '446924a07b20650d0280719d7bff40160298f9ec21de39dea553acb3e59b5f53',
    'multi-stage-review': 'afa0e58ebc2eb110b1147e7ac2141be552d4705790bb170efe25a1ccb8edbb94',
  };
  for (const [skill, hash] of Object.entries(prior)) {
    for (const name of skillNames) assert.equal(recognizedLegacySkill(name, hash), name === skill);
  }
});

test('DSH accepts the receiptless 0.42.0 author skill only by its original name and digest', () => {
  const hash = '69912ad48b1f83f253044bfe816825b9430895aecb183861e773010b1b2a01e4';
  for (const name of skillNames) assert.equal(recognizedLegacySkill(name, hash), name === 'using-reviewer-kit');
  assert.equal(recognizedLegacySkill('using-reviewer-kit', hash.slice(0, -1) + '5'), false);
});

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'deliver dsh '));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(root, 'profile');
  mkdirSync(home);
  const releaseRoot = path.join(root, 'unpacked release');
  const skills = path.join(home, '.agents', 'skills');
  const installed = name => path.join(skills, name, 'SKILL.md');
  const source = name => path.join(releaseRoot, 'skills', name, 'SKILL.md');
  function release(version) {
    mkdirSync(releaseRoot, { recursive: true });
    writeFileSync(path.join(releaseRoot, 'package.json'), JSON.stringify({ name: 'omp-reviewer-kit', version, omp: { version } }));
    for (const name of skillNames) {
      mkdirSync(path.dirname(source(name)), { recursive: true });
      writeFileSync(source(name), `---\nname: ${name}\ndescription: Review\n---\n# ${name} ${version}\n`);
    }
  }
  release('0.41.0');
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: 'utf8',
      env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: path.join(root, 'empty-bin') },
    });
    if (result.error) throw result.error;
    return result;
  }
  const deliver = mode => run('--target', 'dsh', '--release-root', releaseRoot, `--${mode}`, '--home', home);
  return { home, releaseRoot, release, skills, installed, source, run, deliver };
}

test('DSH refuses foreign, invalid or inconsistent release identities before writing the profile', t => {
  const { home, releaseRoot, deliver } = fixture(t);
  const manifest = path.join(releaseRoot, 'package.json');
  const pkg = JSON.parse(readFileSync(manifest));
  for (const patch of [{ name: 'foreign' }, { version: 'latest', omp: { version: 'latest' } }, { omp: { version: '0.40.1' } }]) {
    writeFileSync(manifest, JSON.stringify({ ...pkg, ...patch }));
    const result = deliver('apply');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid omp-reviewer-kit release/);
    assert.deepEqual(readdirSync(home), []);
  }
});

test('DSH adopts exact copied release bytes on apply only, then recognizes them on the next upgrade', t => {
  const { home, installed, source, release, deliver } = fixture(t);
  const state = path.join(home, '.agents', 'omp-reviewer-kit-dsh');
  for (const name of skillNames) {
    mkdirSync(path.dirname(installed(name)), { recursive: true });
    writeFileSync(installed(name), readFileSync(source(name)));
  }
  success(deliver('preview'));
  success(deliver('verify'));
  assert.equal(existsSync(state), false);
  const pending = path.join(state, 'pending');
  mkdirSync(pending, { recursive: true });
  assert.equal(deliver('apply').status, 1, 'never overwrite interrupted delivery state');
  renameSync(pending, path.join(home, 'saved-pending'));
  assert.match(success(deliver('apply')), /0 changed/);
  const receipt = path.join(state, 'installed.json');
  assert.equal(existsSync(receipt), true);
  const before = statSync(receipt).mtimeMs;
  success(deliver('apply'));
  assert.equal(statSync(receipt).mtimeMs, before);
  release('0.42.0');
  assert.match(success(deliver('apply')), /5 changed/);
  success(deliver('verify'));
});

function success(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test('DSH CLI previews without writes, installs five release skills and verifies the installed SHA-256 bytes', t => {
  const { home, skills, deliver, source, installed, run, releaseRoot } = fixture(t);
  const preview = success(deliver('preview'));
  for (const name of skillNames) assert.match(preview, new RegExp(`install ${name}`));
  assert.equal(deliver('verify').status, 1);
  assert.deepEqual(readdirSync(home), []);

  const apply = success(deliver('apply'));
  assert.match(apply, /0\.41\.0/);
  assert.deepEqual(readdirSync(skills).sort(), [...skillNames].sort());
  // Exercise the default profile resolver as well as --home, with HOME and USERPROFILE isolated.
  const verify = success(run('--target', 'dsh', '--release-root', releaseRoot, '--verify'));
  assert.ok(verify.includes(skills));
  for (const name of skillNames) {
    const bytes = readFileSync(source(name));
    assert.deepEqual(readFileSync(installed(name)), bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.ok(verify.includes(hash), `missing installed SHA-256 for ${name}`);
  }
  const before = skillNames.map(name => statSync(installed(name)).mtimeMs);
  assert.match(success(deliver('apply')), /0 changed/);
  assert.deepEqual(skillNames.map(name => statSync(installed(name)).mtimeMs), before);
});

test('DSH upgrades only recognized bytes across CRLF, keeps exact backups outside discovery, and never rewrites on verify', t => {
  const { home, release, deliver, installed, source, skills } = fixture(t);
  success(deliver('apply'));
  const old = readFileSync(installed('using-reviewer-kit'), 'utf8').replaceAll('\n', '\r\n');
  writeFileSync(installed('using-reviewer-kit'), old);
  assert.equal(deliver('verify').status, 1, 'verification checks raw SHA-256, not normalized ownership');
  release('0.42.0');
  assert.match(success(deliver('preview')), /update using-reviewer-kit/);
  assert.equal(readFileSync(installed('using-reviewer-kit'), 'utf8'), old);
  const output = success(deliver('apply'));
  const backup = output.match(/^backup: (.+)$/m)?.[1];
  assert.ok(backup, output);
  assert.equal(path.dirname(backup), path.join(home, '.agents', 'omp-reviewer-kit-dsh'));
  assert.equal(readFileSync(path.join(backup, 'using-reviewer-kit', 'SKILL.md'), 'utf8'), old);
  assert.deepEqual(readdirSync(skills).sort(), [...skillNames].sort());
  for (const name of skillNames) assert.deepEqual(readFileSync(installed(name)), readFileSync(source(name)));
  const state = readdirSync(path.dirname(backup));
  assert.match(success(deliver('apply')), /0 changed/);
  assert.deepEqual(readdirSync(path.dirname(backup)), state);
});

function refused(result, reason) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
  assert.doesNotMatch(result.stdout, /OMP|Claude Code|repository hooks/);
}

test('DSH refuses conflicting flags, a checkout, or a partial release before writing the user profile', t => {
  const { home, releaseRoot, run, deliver, source } = fixture(t);
  const args = ['--target', 'dsh', '--release-root', releaseRoot, '--home', home];
  refused(run(...args, '--apply', '--preview'), /usage/);
  refused(run(...args, '--verify', '--apply'), /usage/);
  refused(run(...args, '--apply', '--target', 'dsh'), /usage/);
  refused(run('--target', 'dsh', '--apply'), /usage/);
  refused(run('--release-root', releaseRoot, '--apply'), /usage/);
  writeFileSync(path.join(releaseRoot, '.git'), 'gitdir: checkout');
  refused(deliver('apply'), /working tree/);
  rmSync(path.join(releaseRoot, '.git'));
  rmSync(source('slop'));
  refused(deliver('apply'), /slop/);
  assert.deepEqual(readdirSync(home), []);
});

test('A local edit in the last skill blocks the entire update, including on preview, and fails verify', t => {
  const { deliver, release, skills, installed } = fixture(t);
  success(deliver('apply'));
  const untouched = readFileSync(installed('using-reviewer-kit'));
  writeFileSync(installed('slop'), 'personal review rules');
  refused(deliver('verify'), /SHA-256 mismatch: slop/);
  release('0.42.0');
  for (const mode of ['preview', 'apply']) refused(deliver(mode), /conflict.*slop/);
  assert.deepEqual(readFileSync(installed('using-reviewer-kit')), untouched);
  assert.equal(readFileSync(installed('slop'), 'utf8'), 'personal review rules');
  const extra = path.join(skills, 'multi-stage-review', 'notes.md');
  writeFileSync(extra, 'user file');
  refused(deliver('apply'), /inventory.*multi-stage-review/);
  assert.equal(readFileSync(extra, 'utf8'), 'user file');
});

for (const name of ['.agents', 'skills', 'using-reviewer-kit', 'omp-reviewer-kit-dsh']) {
  test(`DSH rejects a junction or directory link at ${name} without touching its target`, t => {
    const { home, skills, deliver } = fixture(t);
    const external = path.join(home, 'elsewhere');
    mkdirSync(external);
    const parent = name === '.agents' ? home : name === 'using-reviewer-kit' ? skills : path.dirname(skills);
    mkdirSync(parent, { recursive: true });
    const link = path.join(parent, name);
    symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
    refused(deliver('apply'), /link/);
    assert.deepEqual(readdirSync(external), []);
    assert.ok(lstatSync(link).isSymbolicLink());
  });
}

test('Even a byte-identical skill with another hard link is not owned', t => {
  const { home, deliver, installed } = fixture(t);
  success(deliver('apply'));
  const link = path.join(home, 'someone-else.md');
  linkSync(installed('range-audit'), link);
  refused(deliver('apply'), /link.*range-audit/);
  refused(deliver('verify'), /link.*range-audit/);
  assert.equal(statSync(link).nlink, 2);
});

test('Failure after moving an old skill restores replaced directories and removes newly installed skills', t => {
  const { home, releaseRoot, deliver, installed, release } = fixture(t);
  success(deliver('apply'));
  const before = skillNames.map(name => readFileSync(installed(name)));
  const missing = path.dirname(installed('multi-stage-review'));
  renameSync(missing, path.join(home, 'saved'));
  release('0.42.0');
  const move = (from, to) => {
    if (to === path.dirname(installed('reality-first-review'))) {
      assert.match(readFileSync(installed('using-reviewer-kit'), 'utf8'), /0\.42\.0/);
      assert.ok(existsSync(installed('multi-stage-review')));
      assert.ok(!existsSync(to));
      throw new Error('injected publish error');
    }
    renameSync(from, to);
  };
  assert.throws(() => deliverDsh({ home, releaseRoot, mode: 'apply', move }), /injected publish error/);
  assert.equal(existsSync(missing), false);
  for (const [i, name] of skillNames.entries()) {
    if (name !== 'multi-stage-review') assert.deepEqual(readFileSync(installed(name)), before[i]);
  }
  success(deliver('apply')); // the old receipt still owns the rolled-back files
  success(deliver('verify'));
});

test('DSH checks the published files before recording success, rolling back a missing publication', t => {
  const { home, releaseRoot, installed, deliver, release } = fixture(t);
  success(deliver('apply'));
  const before = skillNames.map(name => readFileSync(installed(name)));
  release('0.42.0');
  const move = (from, to) => {
    if (to !== path.dirname(installed('slop'))) renameSync(from, to);
  };
  assert.throws(() => deliverDsh({ home, releaseRoot, mode: 'apply', move }), /^Error: installed SHA-256 mismatch: slop$/);
  for (const [i, name] of skillNames.entries()) assert.deepEqual(readFileSync(installed(name)), before[i]);
  success(deliver('apply'));
});
