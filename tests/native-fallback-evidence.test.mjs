// Given/When/Then over the fallback evidence read from OMP's reviewer session log. Pure: the log is
// text, and the file seam is exercised with a real temporary file and with a missing path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseFallbackEvidence, parseStageTranscript, readFallbackEvidence, readStageTranscript, summarizeProviderError } from '../src/native/fallback-evidence.mjs';

const CHAIN = '{"type":"session_init","retryFallback":{"primary":"anthropic/claude-haiku-5-5:medium","chain":["openai-codex/gpt-6-luna:xhigh","openrouter/openrouter/free"]}}';
const ERROR = '{"type":"message","message":{"role":"assistant","stopReason":"error","errorMessage":"403 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"permission_error\\"}}"}}';

test('Given a log with an installed chain and a provider error, When parsed, Then the chain length and the error are read', () => {
  const evidence = parseFallbackEvidence([CHAIN, ERROR].join('\n'));
  assert.equal(evidence.chainLength, 2);
  assert.equal(evidence.errors.length, 1);
  assert.match(evidence.errors[0], /^403 /);
});

test('Given a truncated line and a successful assistant turn, When parsed, Then both are ignored and only the error counts', () => {
  const ok = '{"type":"message","message":{"role":"assistant","stopReason":"stop","content":[]}}';
  const evidence = parseFallbackEvidence(['not json at all', ok, ERROR].join('\n'));
  assert.equal(evidence.chainLength, null);
  assert.equal(evidence.errors.length, 1);
});

test('Given the same provider error twice, When parsed, Then it is reported once', () => {
  const evidence = parseFallbackEvidence([ERROR, ERROR].join('\n'));
  assert.deepEqual(evidence.errors.length, 1);
});

test('Given a log without a session_init record, When parsed, Then the chain length is unknown and no error is invented', () => {
  assert.deepEqual(parseFallbackEvidence(''), { chainLength: null, errors: [] });
});

test('Given a session log on disk, When the evidence is read, Then the file answers both questions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fallback-evidence-'));
  try {
    const file = path.join(dir, 'Review.jsonl');
    await writeFile(file, `${CHAIN}\n${ERROR}\n`, 'utf8');
    const evidence = await readFallbackEvidence(file);
    assert.equal(evidence.chainLength, 2);
    assert.equal(evidence.errors.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Given no path or a path that does not exist, When the evidence is read, Then it is unknown rather than empty', async () => {
  assert.equal(await readFallbackEvidence(null), null);
  assert.equal(await readFallbackEvidence(undefined), null);
  assert.equal(await readFallbackEvidence(path.join(tmpdir(), 'no-such-review-session.jsonl')), null);
});

test('Given a multi-line provider error, When summarized, Then it becomes one bounded line', () => {
  assert.equal(summarizeProviderError('403 permission_error:\n  OAuth not allowed'), '403 permission_error: OAuth not allowed');
  assert.equal(summarizeProviderError(undefined), null);
  assert.equal(summarizeProviderError('   '), null);
  const long = summarizeProviderError('x'.repeat(500));
  assert.equal(long.length, 200);
  assert.match(long, /\.\.\.$/);
});
const CHAIN5 = '{"type":"session_init","retryFallback":{"primary":"opencode-2/deepseek-v4.1-flash:low","chain":["ripple-deepseek-2/deepseek-v4.1-flash:low","opencode-go/deepseek-v4.1-flash:low","openai-codex/gpt-6-luna:low","opencode-go/subq-savant-1.4-free:low","opencode-go/muse-ember-1.1-free:low"]}}';

test('Given a stage transcript whose chain was walked, When parsed, Then every attempted model and the last provider error are read', () => {
  const lines = [
    CHAIN5,
    '{"type":"message","message":{"role":"user","content":[{"type":"text","text":"verify"}]}}',
    '{"type":"message","message":{"role":"assistant","provider":"opencode-2","model":"deepseek-v4.1-flash","stopReason":"error","errorStatus":429,"errorMessage":"429 OpenCode Go usage limit reached (monthly)"}}',
    '{"type":"message","message":{"role":"assistant","provider":"ripple-deepseek-2","model":"deepseek-v4.1-flash","stopReason":"error","errorStatus":429,"errorMessage":"429 OpenCode Go usage limit reached (weekly)"}}',
    '{"type":"message","message":{"role":"assistant","provider":"openai-codex","model":"gpt-6-luna","stopReason":"toolUse","content":[]}}',
  ];
  const parsed = parseStageTranscript(lines.join('\n'));
  assert.equal(parsed.chainLength, 5);
  assert.deepEqual(parsed.attempts.map(attempt => `${attempt.provider}/${attempt.model}`), ['opencode-2/deepseek-v4.1-flash', 'ripple-deepseek-2/deepseek-v4.1-flash', 'openai-codex/gpt-6-luna']);
  assert.match(parsed.error, /^429 .*weekly/);
});

test('Given a stage that died on its first attempt, When parsed, Then exactly one attempt and its error are reported', () => {
  const parsed = parseStageTranscript([CHAIN5, '{"type":"message","message":{"role":"assistant","provider":"opencode-2","model":"deepseek-v4.1-flash","stopReason":"error","errorStatus":429,"errorMessage":"429 quota"}}'].join('\n'));
  assert.equal(parsed.chainLength, 5);
  assert.equal(parsed.attempts.length, 1);
  assert.equal(parsed.attempts[0].errorStatus, 429);
  assert.match(parsed.error, /^429 quota$/);
});

test('Given an empty or malformed transcript, When parsed, Then nothing is invented', () => {
  assert.deepEqual(parseStageTranscript(''), { chainLength: null, attempts: [], error: null });
  assert.deepEqual(parseStageTranscript('not json\n{"type":"message","message":{"role":"user","content":[]}}'), { chainLength: null, attempts: [], error: null });
});

test('Given a stage transcript path that does not exist, When read, Then it is unknown rather than empty', async () => {
  assert.equal(await readStageTranscript(null), null);
  assert.equal(await readStageTranscript(path.join(tmpdir(), 'no-such-stage-session.jsonl')), null);
});

