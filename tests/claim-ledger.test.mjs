// Given/When/Then over the environment-claim ledger. A claim is evidence only with a target, a probe
// that carries its output, and a scope; otherwise it is recorded as unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeHasOutput, readEnvironmentClaims } from '../src/domain/claim-ledger.mjs';

test('Given a report saying a provider is down without a probe, When the ledger is read, Then the claim is unknown', () => {
  const ledger = readEnvironmentClaims('### Notes\n\nThe provider opencode-go is down; no probe was run.');
  assert.equal(ledger.claims.length, 0);
  assert.equal(ledger.diagnostics.length, 1);
  assert.match(ledger.diagnostics[0], /without probe/);
});

test('Given a ledger entry with a target, a probed output and a scope, When the ledger is read, Then the claim is evidence', () => {
  const report = [
    '### Environment claims',
    '',
    '- claim: the 403 belongs to the requested model only',
    '  target: ripple-deepseek/deepseek-v4.1-flash:low',
    '  probe: omp -p --model ripple-deepseek/deepseek-v4.1-flash:low "Reply" -> 403 workspace ended',
    '  scope: requested model, before fallback',
    '',
  ].join('\n');
  const ledger = readEnvironmentClaims(report);
  assert.equal(ledger.diagnostics.length, 0);
  assert.equal(ledger.claims.length, 1);
  assert.equal(ledger.claims[0].target, 'ripple-deepseek/deepseek-v4.1-flash:low');
  assert.equal(ledger.claims[0].probed, true);
});

test('Given a ledger entry without a scope, When the ledger is read, Then it is a diagnostic, not evidence', () => {
  const report = [
    '### Environment claims',
    '',
    '- claim: the service is not running',
    '  target: local-mcp',
    '  probe: curl http://127.0.0.1:1 -> connection refused',
    '',
  ].join('\n');
  const ledger = readEnvironmentClaims(report);
  assert.equal(ledger.claims.length, 0);
  assert.match(ledger.diagnostics.join('\n'), /missing scope/);
});

test('Given a claim quoted inside a code fence, When the ledger is read, Then it is prose, not a claim', () => {
  const report = ['```text', 'provider is down', '```'].join('\n');
  assert.deepEqual(readEnvironmentClaims(report), { claims: [], diagnostics: [] });
});

test('Given the "0 accounts" shape of a tool error, When the ledger is read, Then it is an unprobed claim', () => {
  const ledger = readEnvironmentClaims('### Notes\n\ngo_accounts returned 0 accounts, so none exist.');
  assert.match(ledger.diagnostics.join('\n'), /without probe/);
});

test('Given a probe line with a command but no output, When it is checked, Then it is not proof', () => {
  assert.equal(probeHasOutput('omp -p --model m "Reply"'), false);
  assert.equal(probeHasOutput('omp -p --model m "Reply" -> PROVIDER_OK'), true);
  assert.equal(probeHasOutput(''), false);
});
