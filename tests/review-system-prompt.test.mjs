import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import initExtension from '../src/extension.mjs';
import { stableReviewSystemPrompt } from '../src/domain/review-system-prompt.mjs';
import { beginReviewSnapshot } from '../src/infra/active-review-snapshot.mjs';

const first = path.resolve('staged-first');
const second = path.resolve('staged-second');
const header = cwd => `<file path="${path.join(cwd, 'AGENTS.md')}">`;
const relative = '<file path="./AGENTS.md">';
const context = (cwd, name = 'review-risk-hunter') => ({ cwd, agent: { kind: 'sub', name } });

function assignment(cwd, rule = 'Check every caller.') {
  const project = [
    '<project-context>', '<repo-rules>', 'MUST follow these context files for all tasks:',
    '<file path="global/AGENTS.md">', 'Global rules', '</file>',
    header(cwd), rule, '</file>',
    '<file path="nested/AGENTS.md">', 'Other rules', '</file>',
    '</repo-rules>', '</project-context>', '<critical>Keep this block.</critical>',
  ].join('\n');
  return Object.freeze({
    prompt: `Complete assignment thoroughly:\n\nThe staged snapshot directory is ${cwd}\nUse this directory.`,
    systemPrompt: Object.freeze(['base', project, 'last']),
  });
}

test('only the snapshot label changes for the four verified native subagents', () => {
  const rule = `An example path: ${first}\r\nKeep $& and $1 exactly.`;
  const event = assignment(first, rule);
  for (const role of ['review-context-scout', 'review-risk-hunter', 'review-finding-verifier', 'reviewer-kit']) {
    const ctx = context(first, role);
    const updated = stableReviewSystemPrompt(event, ctx);
    assert.deepEqual(updated, ['base', event.systemPrompt[1].replace(header(first), relative), 'last']);
    assert.equal(stableReviewSystemPrompt({ ...event, systemPrompt: updated }, ctx), undefined);
  }
});

test('unknown layouts, nested headers, duplicate markers and unrelated tasks retain the base prompt', () => {
  const event = assignment(first);
  const source = event.systemPrompt[1];
  const ctx = context(first);
  for (const blocks of [
    null, ['base', {}], [source, source], [source, header(first)],
    [source.replace(header(first), header(second))],
    [source.replace(header(first), header(path.join(first, 'nested')))],
    [source.replace(header(first), header(first) + '\n' + header(first))],
    [source.replace('nested/AGENTS.md', 'nested/../AGENTS.md')],
    [source.replace('nested/AGENTS.md', 'AGENTS.md')],
    ...(process.platform === 'win32' ? [[source.replace('nested/AGENTS.md', 'agents.md')]] : []),
    [source.replace('Global rules', header(first)).replace(header(first) + '\nCheck every caller.', 'irrelevant')],
    [source.replace('Other rules', relative)],
    [source.replace('</repo-rules>', '')],
    [source.replace('<repo-rules>', '<repo-rules>\n<repo-rules>')],
    [source.replace('</project-context>', '')],
    [source.replace('Global rules\n</file>', 'Global rules')],
    [source.replace(header(first), 'Example ' + header(first))],
  ]) {
    assert.equal(stableReviewSystemPrompt({ ...event, systemPrompt: blocks }, ctx), undefined);
  }
  for (const prompt of [null, 'unrelated', event.prompt.repeat(2), '\n'.repeat(8) + event.prompt]) {
    assert.equal(stableReviewSystemPrompt({ ...event, prompt }, ctx), undefined);
  }
  for (const bad of [context(second), context(first, 'other'), { cwd: first, agent: { ...ctx.agent, kind: 'main' } }]) {
    assert.equal(stableReviewSystemPrompt(event, bad), undefined);
  }
  for (const cwd of ['relative', first + '&amp;', first + '\nforeign']) {
    assert.equal(stableReviewSystemPrompt(assignment(cwd), context(cwd)), undefined);
  }
});

test('the extension scopes the override to each live snapshot and preserves changed rules and tasks', t => {
  const events = new Map();
  initExtension({ on: (name, handler) => events.set(name, handler), registerCommand() {} });
  const before = events.get('before_agent_start');
  const env = process.env.OMP_REVIEW_KIT_NATIVE_ENTRY;
  t.after(() => {
    if (env === undefined) delete process.env.OMP_REVIEW_KIT_NATIVE_ENTRY;
    else process.env.OMP_REVIEW_KIT_NATIVE_ENTRY = env;
  });
  process.env.OMP_REVIEW_KIT_NATIVE_ENTRY = process.argv[1];
  const a = assignment(first);
  const b = assignment(second);
  assert.equal(before(a, context(first)), undefined);
  const releaseA = beginReviewSnapshot(first);
  t.after(releaseA);
  assert.equal(before(b, context(second)), undefined);
  t.after(beginReviewSnapshot(second));
  const left = before(a, context(first)).systemPrompt;
  const right = before(b, context(second)).systemPrompt;
  assert.deepEqual(left, right);
  assert.notDeepEqual(before(assignment(second, 'A changed rule.'), context(second)).systemPrompt, left);
  assert.ok(a.prompt.includes(first) && b.prompt.includes(second));
  assert.equal(before(a, context(second)), undefined);
  releaseA();
  assert.equal(before(a, context(first)), undefined);
  assert.deepEqual(before(b, context(second)).systemPrompt, right);
});
