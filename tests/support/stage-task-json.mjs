import assert from 'node:assert/strict';

// Match the named section, even when a different section quotes the same candidate or path.
export function stageJson(task, heading) {
  const lines = task.split('\n');
  const start = lines.findIndex((line, i) => line.startsWith(heading) && lines[i + 1] === '```json');
  assert.notEqual(start, -1, `missing JSON section: ${heading}`);
  const end = lines.indexOf('```', start + 2);
  assert.notEqual(end, -1, `unclosed JSON section: ${heading}`);
  return JSON.parse(lines.slice(start + 2, end).join('\n'));
}
