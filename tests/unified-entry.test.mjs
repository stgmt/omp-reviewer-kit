import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const launcher = fileURLToPath(new URL('../scripts/run-review.mjs', import.meta.url));

test('Given old flags or a misspelled command, when launching, then stop before looking for a repository or starting a review', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'entry-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 }));
  for (const args of [['--context','submit','abc','-'], ['--commit','--continue','D-1'], ['--prepare','--json'], ['preflight','--json'], ['commmit'], ['--repo',cwd]]) {
    const result = spawnSync(process.execPath, [launcher,...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /INVALID_COMMAND/u, args.join(' '));
    assert.equal(JSON.parse(result.stdout).state, 'REFUSED');
    assert.doesNotMatch(result.stderr, /not a git repository|native review/iu);
  }
});
