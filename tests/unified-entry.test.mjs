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

test('Given a retired flag, when launching, then the refusal names the verb command that replaces it without running it', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'entry-legacy-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 }));
  const cases = [
    [['--prepare', '--json'], 'use: prepare'],
    [['--requirements', '--json'], 'use: requirements'],
    [['--commit', '--context', 'ctx.json', '-m', 'one line'], 'use: commit --context ctx.json -m "one line"'],
    [['--commit', '--context=ctx.json', '--message', 'body'], 'use: commit --context ctx.json -m "body"'],
    [['--commit', '--context', 'ctx.json', '--message=body'], 'use: commit --context ctx.json -m "body"'],
    [['--commit', '--continue', 'D-' + 'a'.repeat(32)], 'use: continue D-' + 'a'.repeat(32)],
    [['--context', 'submit', 'abc', 'ctx.json'], 'use: commit --context ctx.json -m <message>'],
    [['--context', 'show', 'abc'], 'use: prepare'],
    [['--delivery-status'], 'use: status'],
    [['--result', 'run-1'], 'use: result run-1'],
  ];
  for (const [args, expected] of cases) {
    const result = spawnSync(process.execPath, [launcher, ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 1, args.join(' '));
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.reason, 'INVALID_COMMAND', args.join(' '));
    assert.equal(parsed.next, expected, args.join(' '));
    assert.equal(parsed.migratedFrom, args.join(' '));
  }
  const unknown = JSON.parse(spawnSync(process.execPath, [launcher, '--frobnicate'], { cwd, encoding: 'utf8' }).stdout);
  assert.equal(unknown.reason, 'INVALID_COMMAND');
  assert.doesNotMatch(unknown.next, /^use:/u);
});
