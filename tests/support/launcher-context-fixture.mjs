import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const actualLauncher = path.join(kitRoot, 'scripts', 'run-review.mjs');

export async function copyReviewLauncher(root) {
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  for (const script of ['run-review.mjs', 'review-application.mjs', 'evidence-preview.mjs', 'review-runs.mjs']) {
    await copyFile(path.join(kitRoot, 'scripts', script), path.join(root, 'scripts', script));
  }
  await copyFile(path.join(kitRoot, 'package.json'), path.join(root, 'package.json'));
  await cp(path.join(kitRoot, 'src'), path.join(root, 'src'), { recursive: true });
}

export const unknownTaskIntent = {
  delivery: 'unknown',
  intent: { status: 'unknown', reason: 'No task conversation in the launcher fixture' },
};

// Keep synchronous callers isolated from process.env, including their alternate Git index.
export function attachContext(repo, env, { id, context = unknownTaskIntent } = {}) {
  const script = `
    import { captureStagedScope } from ${JSON.stringify(new URL('../../src/native/snapshot.mjs', import.meta.url).href)};
    import { requestCommitContext, submitCommitContext } from ${JSON.stringify(new URL('../../src/application/commit-context.mjs', import.meta.url).href)};
    import { readFileSync } from 'node:fs';
    const { id, context } = JSON.parse(readFileSync(0, 'utf8'));
    const repo = process.cwd();
    const requestId = id ?? (await requestCommitContext({ scope: await captureStagedScope({ repo }) })).id;
    const result = await submitCommitContext({ repo, id: requestId, context });
    process.stdout.write(JSON.stringify({ state: result.state, id: result.id }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repo, env, input: JSON.stringify({ id, context }), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.state, 'ready');
  assert.match(result.id, /^[0-9a-f]{64}$/);
  if (id) assert.equal(result.id, id);
  return result.id;
}

export async function stageLauncherFixture(repo) {
  await mkdir(repo, { recursive: true });
  const run = args => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  run(['init', '-q']);
  await writeFile(path.join(repo, 'feature.md'), '# A staged change\n');
  run(['add', '--', 'feature.md']);
}
