// Given/When/Then over the launcher's child lifecycle: the exit code stays the host's verdict, a
// termination signal reaches the host instead of leaving it detached, and a host that cannot start
// is a block. No Bun, no review and no model: the child and the process are injected.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { runHost } from '../src/infra/native-process.mjs';

function makeProc(platform = 'linux') {
  const proc = new EventEmitter();
  proc.platform = platform;
  proc.exitCode = undefined;
  return proc;
}

function makeChild() {
  const child = new EventEmitter();
  child.signals = [];
  child.kill = signal => {
    child.signals.push(signal);
    return true;
  };
  return child;
}

function sink() {
  const lines = [];
  return { write: text => lines.push(text), text: () => lines.join('') };
}

test('Given the host exits with a code, When the launcher settles, Then it uses the same code', () => {
  const child = makeChild();
  const proc = makeProc();
  runHost({ bun: 'bun', host: 'host', repo: 'repo', env: {}, spawnImpl: () => child, proc, stderr: sink() });
  child.emit('close', 3, null);
  assert.equal(proc.exitCode, 3);
});

test('Given a termination signal, When it reaches the launcher, Then it is forwarded and a signal-ended host is a block', () => {
  const child = makeChild();
  const proc = makeProc();
  runHost({ bun: 'bun', host: 'host', repo: 'repo', env: {}, spawnImpl: () => child, proc, stderr: sink() });

  proc.emit('SIGTERM');
  assert.deepEqual(child.signals, ['SIGTERM'], 'the host receives the signal that stopped the launcher');

  child.emit('close', null, 'SIGTERM');
  assert.equal(proc.exitCode, 1, 'a host without a status is a failed review, never a pass');
  assert.equal(proc.listenerCount('SIGTERM'), 0, 'the handlers are removed once the verdict is known');
});

test('Given Windows, When a signal arrives, Then SIGBREAK is forwarded as well', () => {
  const child = makeChild();
  const proc = makeProc('win32');
  runHost({ bun: 'bun', host: 'host', repo: 'repo', env: {}, spawnImpl: () => child, proc, stderr: sink() });
  proc.emit('SIGBREAK');
  assert.deepEqual(child.signals, ['SIGBREAK']);
});

test('Given the host cannot start, When the launcher reports it, Then it blocks with the message', () => {
  const child = makeChild();
  const proc = makeProc();
  const stderr = sink();
  runHost({ bun: 'bun', host: 'host', repo: 'repo', env: {}, spawnImpl: () => child, proc, stderr });
  child.emit('error', new Error('no bun'));
  assert.equal(proc.exitCode, 1);
  assert.match(stderr.text(), /^review: BLOCK \[PROCEDURAL\] \(cannot start the native review host: no bun\)$/m);
});
