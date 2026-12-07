import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('all review agents select the native task role without pinning a concrete model', async () => {
  for (const file of ['agents/reviewer-kit.md', ...SUBAGENTS]) {
    const text = await readFile(file, 'utf8');
    const frontmatter = text.split('---')[1];
    assert.match(frontmatter, /^model: "@task"$/m, file);
  }
});

const SUBAGENTS = [
  'agents/review-context-scout.md',
  'agents/review-risk-hunter.md',
  'agents/review-finding-verifier.md',
  'agents/review-maintainability.md',
];

const AGENT_FILES = ['agents/reviewer-kit.md', ...SUBAGENTS];

test('all review agents treat a tool, MCP server, provider or command error as unknown, not as zero', async () => {
  for (const file of AGENT_FILES) {
    const text = await readFile(file, 'utf8');
    assert.match(text, /A tool, MCP server, provider, or command that returns an error is `unknown`/, file);
    assert.match(text, /Call a target down only after a probe of that exact target failed; name the target and quote the output\./, file);
  }
});

for (const file of SUBAGENTS) {
  test(`${file}: forbids running project test, build, lint or mutation suites`, async () => {
    const text = await readFile(file, 'utf8');
    assert.match(text, /Never run the project's test, build, lint, or mutation suites/);
    assert.match(text, /`npm test`/);
    assert.doesNotMatch(text, /execution evidence|context pack|HUNTER SHARDS|suspicion map|PREVIOUS ROUND/);
    assert.match(text, /read-only inspection/);
  });
}
