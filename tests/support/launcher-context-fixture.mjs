import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const actualLauncher = path.join(kitRoot, 'scripts', 'run-review.mjs');

export async function copyReviewLauncher(root) {
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await copyFile(actualLauncher, path.join(root, 'scripts', 'run-review.mjs'));
  await copyFile(path.join(kitRoot, 'scripts', 'evidence-preview.mjs'), path.join(root, 'scripts', 'evidence-preview.mjs'));
  await copyFile(path.join(kitRoot, 'package.json'), path.join(root, 'package.json'));
  await cp(path.join(kitRoot, 'src'), path.join(root, 'src'), { recursive: true });
}

export function contextCli(repo, env, args, { launcher = actualLauncher, input } = {}) {
  return spawnSync(process.execPath, [launcher, repo, '--context', ...args], {
    cwd: repo, env, input, encoding: 'utf8', windowsHide: true,
  });
}

export const unknownTaskIntent = {
  delivery: 'unknown',
  intent: { status: 'unknown', reason: 'No task conversation in the launcher fixture' },
};

export function attachContext(repo, env, { id, launcher, context = unknownTaskIntent } = {}) {
  if (!id) {
    const request = contextCli(repo, env, ['request'], { launcher });
    assert.equal(request.status, 0, request.stderr);
    id = JSON.parse(request.stdout).id;
    assert.match(id, /^[0-9a-f]{64}$/);
  }
  const submission = contextCli(repo, env, ['submit', id, '-'], { launcher, input: JSON.stringify(context) });
  assert.equal(submission.status, 0, submission.stderr);
  assert.match(submission.stdout, /^review: CONTEXT_READY /m);
  return id;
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
