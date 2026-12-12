import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { coveragePlan } from '../src/domain/coverage-plan.mjs';

function patch(file, hunk) {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${hunk}\n`;
}

function plan(text, files = ['setup.go'], profile = 'full') {
  const entries = files.map(file => typeof file === 'string' ? { path: file, fileClass: 'executable' } : file);
  return coveragePlan({ diff: Buffer.from(text), entries, profile });
}

test('Tokenplan P1: given an unconnected initializer, ask for a startup witness, not a direct helper call', () => {
  const result = plan(patch('setup.go', `@@ -20 +20,4 @@
 func main() { serve() }
+func seedSalesSettings() {
+    seed()
+}`));
  assert.equal(result.status, 'advisory');
  assert.equal(result.evidence, 'unproven');
  assert.equal(result.partial, false);
  const entry = result.checks.find(c => c.kind === 'entry');
  assert.equal(entry.path, 'setup.go');
  assert.equal(entry.line, 21);
  assert.equal(entry.side, 'new');
  assert.match(entry.check, /startup/i);
  assert.match(entry.check, /repeat|twice/i);
  assert.match(entry.check, /consumer/i);
  assert.match(entry.check, /disconnect|unwir|remove/i);
});

test('Tokenplan P2: a changed sales_setting key needs the exact stored spelling at its reader', () => {
  const { checks } = plan(patch('setup.go', `@@ -11,2 +11,2 @@
     group := "sales_setting"
-    cfg.Get(group, "plan_ids")
+    cfg.Get(group, "PLAN_IDS")`));
  const key = checks.find(c => c.kind === 'key');
  assert.equal(key.line, 12);
  assert.match(key.check, /case/i);
  assert.match(key.check, /reader|consumer/i);
  assert.match(key.check, /miss|default/i);
  // Flattening preserves PLAN_IDS; the desired key plan_ids can miss without a single literal in the patch.
  const lookup = plan(patch('setup.go', '@@ -8 +8,2 @@\n stored := flattenJSON(raw)\n+value, ok := stored[key]'));
  assert.deepEqual(lookup.checks.map(c => [c.kind, c.line]), [['key', 9]]);
  for (const add of ['const name = "other_namespace.ITEM_IDS"', 'Key: "PLAN_IDS",',
    'const idsKey = "ACCOUNT_IDS"', 'IDs []int `json:"user_ids,omitempty"`', 'cache["name"] = v']) {
    const result = plan(patch('setup.go', `@@ -0,0 +1 @@\n+${add}`));
    assert.ok(result.checks.some(c => c.kind === 'key'), add);
  }
});

test('Tokenplan: direct system time raises a project-policy question, not a universal ban or string matches', () => {
  const { checks } = plan(patch('setup.go', `@@ -3 +3,7 @@
     yesterday := time.Now()
+    // if time.Now() is after the deadline, throw
+    title := "time.Now() or Date.now()"
+    then := clock.Now()
+    expire := time.Now().Add(ttl)
+    stamp := time.Now().Unix()
+    run(then, expire, stamp)`));
  assert.deepEqual(checks.map(c => [c.kind, c.line]), [['clock', 7]]);
  assert.match(checks[0].check, /project.*policy/i);
  assert.doesNotMatch(checks[0].check, /ban|forbid|must/i);
});

test('Given a changed parser and export, suggest distinguishing inputs and observe retries at the consumer', () => {
  const { checks } = plan(patch('api.ts', `@@ -5,2 +5,9 @@
 // public
-export const decode = old;
+export const decode = (raw) => {
+  const rows = JSON.parse(raw);
+  const limit = rows.limit ?? 1;
+  if (limit <= 0) throw new RangeError();
+  if (rows.paid) store.save(rows);
+  return JSON.stringify(rows);
+};
+export { format };`), ['api.ts']);
  const at = Object.fromEntries(checks.map(c => [c.kind, c.line]));
  assert.deepEqual(at, { entry: 6, format: 7, default: 8, branch: 9, boundary: 9, error: 9, effect: 10 });
  assert.equal(checks.length, 7);
  assert.match(checks.find(c => c.kind === 'effect').check, /repeat|retry/i);
  assert.match(checks.find(c => c.kind === 'format').check, /malformed/i);
});

test('Given mirrors, docs, tests and inert edits, only the distinct executable change gets a lead', () => {
  const hunk = '@@ -0,0 +1 @@\n+func initStore() {}';
  const files = ['dist/setup.go', 'src/setup.go', 'notes.go',
    { path: 'example.md', fileClass: 'docs' }, { path: 'tests/setup.go', fileClass: 'test' }];
  const diff = patch('dist/setup.go', hunk) + patch('src/setup.go', hunk)
    + patch('notes.go', '@@ -0,0 +1 @@\n+// func initStore() {}')
    + patch('example.md', hunk) + patch('tests/setup.go', hunk);
  const result = plan(diff, files);
  assert.deepEqual(result.checks.map(c => c.path), ['src/setup.go']);
  const docs = plan(patch('example.md', hunk), [files[3]], 'spec-docs');
  assert.deepEqual(docs.checks, []);
  assert.equal(docs.partial, false);
});

test('Given incomplete or ambiguous hunks, flag partial instead of inventing source locations', () => {
  for (const diff of ['', 'not a patch', patch('setup.go', '@@ -1 +oops @@\n+time.Now()'),
    patch('setup.go', '@@ -0,0 +0 @@\n+time.Now()'), patch('setup.go', '@@ -0,0 +1,2 @@\n+time.Now()'),
    patch('setup.go', '').trimEnd(), patch('other.go', '@@ -0,0 +1 @@\n+time.Now()')]) {
    const result = plan(diff);
    assert.equal(result.partial, true);
    assert.deepEqual(result.checks, []);
  }
  const diff = patch('setup.go', '@@ -2,2 +2,3 @@\n-old()\n+new()\n+++ counter\n line\n@@ -30 +31 @@\n-old()\n+time.Now()');
  const result = plan(diff);
  assert.equal(result.partial, false);
  assert.deepEqual(result.checks.map(c => [c.path, c.line]), [['setup.go', 31]]);
});

test('Given repetitive changes, keep the late clock hint, bound output and disclose skipped work', () => {
  const files = Array.from({ length: 30 }, (_, i) => `f${i}.go`);
  const diff = files.map((file, i) => patch(file, `@@ -0,0 +1 @@\n+if enabled${i} {`)).join('')
    + patch('setup.go', '@@ -0,0 +1 @@\n+stamp := time.Now()');
  const result = plan(diff, [...files, 'setup.go']);
  assert.equal(result.partial, true);
  assert.ok(result.checks.length <= 12);
  assert.ok(result.checks.filter(c => c.kind === 'branch').length <= 2);
  assert.ok(result.checks.some(c => c.kind === 'clock' && c.path === 'setup.go'));
  const huge = plan(patch('setup.go', `@@ -0,0 +1 @@\n+${'x'.repeat(2_000_000)}`));
  assert.equal(huge.partial, true);
  assert.deepEqual(huge.checks, []);
});

test('Given staged Git rename, deletion, two hunks and binary, cite exact sides despite quoting and unstaged edits', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'coverage-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: dir, env });
  git('init', '-q');
  const before = 'было тут.go', after = 'стало тут.go', binary = 'данные.bin';
  const same = Array.from({ length: 15 }, (_, i) => `// unchanged line ${i}\n`).join('');
  writeFileSync(path.join(dir, before), `startJob()\n${same}`);
  git('add', '-A');
  const base = git('write-tree').toString().trim();
  renameSync(path.join(dir, before), path.join(dir, after));
  writeFileSync(path.join(dir, after), `${same}stamp := time.Now()`);
  writeFileSync(path.join(dir, binary), Buffer.from([0, 0xff, 2]));
  git('add', '-A');
  writeFileSync(path.join(dir, after), 'throw unrelated');
  const entries = [{ path: before, fileClass: 'executable' }, { path: after, fileClass: 'executable' },
    { path: binary, fileClass: 'data' }];
  for (const quote of ['true', 'false']) {
    const diff = git('-c', `core.quotePath=${quote}`, 'diff', '--cached', '--binary', '-M', base);
    assert.match(diff.toString(), /rename from /);
    const result = coveragePlan({ diff, entries, profile: 'full' });
    assert.equal(result.partial, false);
    assert.deepEqual(result.checks.map(c => [c.kind, c.path, c.side, c.line]).sort(), [
      ['binary', binary, 'new', null], ['clock', after, 'new', 16], ['removal', before, 'old', 1],
    ]);
  }
});
