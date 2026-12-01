// The release-preflight CLI must be the program when spawned. A guard that stops firing makes the
// command exit 0 with empty output, which the release procedure reads as "every check passed".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('Given the preflight CLI is spawned, When it runs, Then it prints its checks instead of exiting silently', async () => {
  const certificates = await mkdtemp(path.join(tmpdir(), 'preflight-cert-'));
  try {
    const result = spawnSync(process.execPath, ['scripts/release-preflight.mjs', '--skip-tests'], {
      encoding: 'utf8',
      env: { ...process.env, OMP_REVIEW_KIT_MUTATION_CERT_DIR: certificates },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^ok\s+versions/m);
    assert.match(result.stdout, /^ok\s+mutant anchors/m);
    assert.match(result.stdout, /release preflight: ready for one review run/);
  } finally {
    await rm(certificates, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});
