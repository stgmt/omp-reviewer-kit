#!/usr/bin/env node
// Optional package bin. The fixed, already-vendored launcher needs no upgrade.
import { main } from './run-review.mjs';

const [command, ...args] = process.argv.slice(2);
const commands = new Map([
  ['commit', '--commit'], ['resume', '--resume'], ['status', '--delivery-status'], ['dispute', '--dispute'],
  ['prepare', '--prepare'], ['preflight', '--preflight'], ['requirements', '--requirements'],
  ['result', '--result'], ['analytics', '--analytics'], ['follow', '--follow'],
]);
if (!commands.has(command)) {
  process.stderr.write(`usage: review-kit ${[...commands.keys()].join('|')} [arguments]\n`);
  process.exitCode = 1;
} else {
  await main([commands.get(command), ...args]);
}
