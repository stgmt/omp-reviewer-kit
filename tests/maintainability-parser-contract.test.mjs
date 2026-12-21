import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeTree } from '../src/native/maintainability/analyze.mjs';
import { resolveConfig } from '../src/native/maintainability/config.mjs';
import { removeSnapshot } from '../src/native/snapshot.mjs';

const source = `export function parseBpmn({ path, specSlug, text }) { return { path, specSlug, text }; }
export function parseDmn({ path, specSlug, text }) { return { path, specSlug, text }; }
parseBpmn({ path, specSlug, text });
parseDmn({ path, specSlug, text });`;

async function compareWith(t, base) {
  const repo = await mkdtemp(path.join(tmpdir(), 'parser-contract-'));
  t.after(() => removeSnapshot(repo));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (args, input) => execFileSync('git', args, { cwd: repo, env, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = git(['hash-object', '-w', '--stdin'], base);
  const baseTreeOid = git(['mktree'], `100644 blob ${blob}\tparsers.ts\n`);
  return async staged => {
    await writeFile(path.join(repo, 'parsers.ts'), staged);
    const result = await analyzeTree({ rootDir: repo, repo, env, baseTreeOid, changedPaths: ['parsers.ts'],
      diffHash: 'a'.repeat(64), config: resolveConfig(), policy: 'block' });
    return result.analysis;
  };
}

test('Given old parser contracts, when only projections change, then no clump is sent for a blocking decision', async t => {
  const compare = await compareWith(t, source);
  const analysis = await compare(source.replace('return {', 'return { defaultFlow: null,')
    .replace('parseDmn({ path, specSlug, text }) { return {', 'parseDmn({ path, specSlug, text }) { const traces = []; return { traces,'));
  assert.equal(analysis.delta.unchanged, 1);
  assert.equal(analysis.status, 'no-candidates');
  assert.deepEqual(analysis.groups, []);
});

test('Given identical group keys, when a declaration or consumer changes, then the group remains reviewable', async t => {
  const compare = await compareWith(t, source);
  for (const [label, staged, support] of [
    ['default', source.replace('text })', 'text = "draft" })'), 4],
    ['alias', source.replace('text })', 'text: input })'), 4],
    ['type', source.replace('text })', 'text }: DocumentInput)'), 4],
    ['owner', source.replace('parseBpmn', 'parseDocument'), 4],
    ['replaced call', source.replace('parseDmn({ path, specSlug, text });', 'other({ path, specSlug, text });'), 4],
    ['nested consumer', source.replace('return {', 'log({ path, specSlug, text }); return {'), 5],
    ['new declaration', source + '\nfunction parseNew({ path, specSlug, text }) { return text; }', 5],
  ]) {
    const analysis = await compare(staged);
    assert.equal(analysis.delta.worsened, 1, label);
    assert.deepEqual(analysis.groups.map(group => [group.params, group.support]), [[['path', 'specSlug', 'text'], support]], label);
  }
});

test('Given a forwarding parser, when its folded call is redirected, then the unchanged header is not a waiver', async t => {
  const base = source.replace('return { path, specSlug, text };', 'return send(path, specSlug, text);');
  const compare = await compareWith(t, base);
  const analysis = await compare(base.replace('send(', 'redirect('));
  assert.equal(analysis.delta.worsened, 1);
  assert.equal(analysis.groups[0].support, 4);
});
