// Given/When/Then over the CLI entry point when the kit is reached through a link. The installed
// OMP plugin is a junction to its cache directory, so `process.argv[1]` and `import.meta.url` name
// the same file through different paths; the script must still recognize itself and run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('Given the runs CLI is started through a link, When it runs, Then it still prints its usage', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'review-runs-link-'));
  const link = path.join(base, 'kit');
  try {
    await symlink(process.cwd(), link, process.platform === 'win32' ? 'junction' : 'dir');
    const result = spawnSync(process.execPath, [path.join(link, 'scripts', 'review-runs.mjs'), '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: node scripts\/review-runs\.mjs/);
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

test('Given the Claude bridge is started through a link, When it runs, Then it still recognizes itself', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'bridge-link-'));
  const link = path.join(base, 'kit');
  try {
    await symlink(process.cwd(), link, process.platform === 'win32' ? 'junction' : 'dir');
    const result = spawnSync(process.execPath, [path.join(link, 'claude-plugin', 'scripts', 'bridge.mjs'), 'nonsense'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage: bridge\.mjs/);
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});
