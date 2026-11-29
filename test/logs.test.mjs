// The trim of a log: a process that holds the log open keeps its writes at the end, not at the old offset.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { machine } from './helpers.mjs';
import { scan } from '../src/scan.mjs';

// launchd opens the log of the server with read, write and append (lsof on 2026-11-29: "R,W,AP" on fd 1 and 2).
// The child opens the file in the same mode ('a+'), writes 1.5 MB, and writes one more line when the parent says so.
const CHILD = `
const fs = require('node:fs');
const fd = fs.openSync(process.argv[1], 'a+');
fs.writeSync(fd, 'x'.repeat(1.5 * (1 << 20)) + '\\n');
process.stdout.write('ready\\n');
process.stdin.once('data', () => { fs.writeSync(fd, 'one more line\\n'); process.exit(0); });
`;

test('LOGS-1 after the trim, the next line of a process that holds the log open leaves the file below 1 MB', { timeout: 10000 }, async (t) => {
  const dirs = machine();
  const log = path.join(dirs.data, 'ca.grunertlabs.claude-control.serve.log');
  const child = spawn(process.execPath, ['-e', CHILD, log], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill()); // a failed assertion must not leave the child alive
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('the child stopped before it wrote'); })]);
  assert.ok(fs.statSync(log).size > 1 << 20, 'the log is above 1 MB before the scan');
  scan({ ci: false });
  assert.equal(fs.statSync(log).size, 0, 'the scan made the log empty');
  child.stdin.write('go\n');
  assert.equal((await once(child, 'exit'))[0], 0);
  const size = fs.statSync(log).size;
  assert.ok(size < 1 << 20, `the log is ${size} bytes after one more line`);
  assert.equal(fs.readFileSync(log, 'utf8'), 'one more line\n');
});
