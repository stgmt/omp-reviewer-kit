// Given/When/Then over the provider probe. The child process is the injected seam: no model is
// called and no timestamp is asserted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeModel, runProbeCli } from '../scripts/probe-model.mjs';

function sink() {
  const chunks = [];
  return { write: text => chunks.push(text), text: () => chunks.join('') };
}

test('Given a selector whose request answers, When the probe runs, Then the JSON says ok with the exit code and output', () => {
  const calls = [];
  const spawn = (bin, args) => {
    calls.push({ bin, args });
    return { status: 0, stdout: 'PROVIDER_OK\n', stderr: '' };
  };
  const result = probeModel('opencode-go/deepseek-v4.1-flash:low', { spawn, ompBin: 'omp' });
  assert.equal(result.model, 'opencode-go/deepseek-v4.1-flash:low');
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'PROVIDER_OK\n');
  assert.equal(result.stderr, '');
  assert.equal(typeof result.durationMs, 'number');
  assert.deepEqual(calls[0].args.slice(0, 3), ['-p', '--model', 'opencode-go/deepseek-v4.1-flash:low']);
});

test('Given a selector whose request fails, When the probe runs, Then ok is false and the exact exit code is kept', () => {
  const spawn = () => ({ status: 1, stdout: '', stderr: '403 forbidden\n' });
  const result = probeModel('ripple-deepseek/deepseek-v4.1-flash:low', { spawn });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, '403 forbidden\n');
});

test('Given a probe that returns success with no output, When the probe runs, Then it is not proof that the model answered', () => {
  const spawn = () => ({ status: 0, stdout: '   \n', stderr: '' });
  assert.equal(probeModel('m', { spawn }).ok, false);
});

test('Given a timed-out request, When the probe runs, Then the exit code is unknown and ok is false', () => {
  const spawn = () => ({ status: null, stdout: '', stderr: '', error: new Error('timed out') });
  const result = probeModel('m', { spawn });
  assert.equal(result.exitCode, null);
  assert.equal(result.ok, false);
});

test('Given a selector, When the CLI runs, Then it prints one JSON line and exits 0 only for ok', () => {
  const ok = sink();
  assert.equal(runProbeCli(['m'], { probe: () => ({ model: 'm', ok: true, exitCode: 0, stdout: 'PROVIDER_OK', stderr: '', durationMs: 1 }), stdout: ok, stderr: sink() }), 0);
  assert.equal(JSON.parse(ok.text()).ok, true);
  const failed = sink();
  assert.equal(runProbeCli(['m'], { probe: () => ({ model: 'm', ok: false, exitCode: 1, stdout: '', stderr: '403', durationMs: 1 }), stdout: failed, stderr: sink() }), 1);
  assert.equal(JSON.parse(failed.text()).ok, false);
  const usage = sink();
  assert.equal(runProbeCli([], { stdout: sink(), stderr: usage }), 2);
  assert.match(usage.text(), /usage:/);
});
