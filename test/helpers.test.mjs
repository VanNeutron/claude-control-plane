// The test machines leave nothing behind (test/helpers.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { machine, write } from './helpers.mjs';

const HELPERS = new URL('./helpers.mjs', import.meta.url).href;
// Run a made-up test file in a temp folder of its own, which also holds a folder that the file did not make.
async function runFile(body, onOutput = () => {}) {
  const { root } = machine(); const tmp = path.join(root, 'tmp'); write(path.join(tmp, 'control-AbCdEf', 'keep.txt'), 'x\n');
  const file = path.join(root, 'made-up.test.mjs');
  write(file, `import test from 'node:test'; import fs from 'node:fs'; import path from 'node:path'; import { machine, repo } from ${JSON.stringify(HELPERS)};\n`
    + `const made = () => { const d = machine(); repo(d, 'Shop'); console.log('made ' + fs.readdirSync(${JSON.stringify(tmp)}).length); return d; };\n${body}\n`);
  const env = { ...process.env, TMPDIR: tmp }; delete env.NODE_TEST_CONTEXT; // else the file reports to the runner of this test
  const child = spawn(process.execPath, [file], { env, stdio: ['ignore', 'pipe', 'inherit'] }); let out = '';
  child.stdout.on('data', (d) => { out += d; onOutput(out, child); });
  const code = await new Promise((r) => child.on('close', r));
  return { code, out, left: fs.readdirSync(tmp), kept: fs.existsSync(path.join(tmp, 'control-AbCdEf', 'keep.txt')) };
}

test('CLEAN-1 each test machine is gone when its test file ends, also after a failure, an error outside a test and a stop; a folder that the file did not make stays', async () => {
  const cases = [
    ['green', "test('a', () => { made(); made(); });", 'made 3', true],
    ['a failed test', "test('a', () => { made(); made(); throw new Error('made up'); });", 'made 3', false],
    ['an error outside a test', "made(); throw new Error('made up');", 'made 2', false],
    ['a link out of the machine', "test('a', () => { const d = made(); fs.symlinkSync(path.join(path.dirname(d.root), 'control-AbCdEf'), path.join(d.root, 'link')); });", 'made 2', true],
  ];
  for (const [what, body, made, green] of cases) {
    const r = await runFile(body); assert.ok(r.out.includes(made), `${what}: the fixture made its machines\n${r.out}`);
    assert.deepEqual([r.code === 0, r.left, r.kept], [green, ['control-AbCdEf'], true], what);
  }
  const r = await runFile("test('a', async () => { made(); await new Promise((r) => setTimeout(r, 60000)); });", (out, child) => { if (out.includes('made 2')) child.kill('SIGTERM'); });
  assert.ok(r.out.includes('made 2')); assert.deepEqual([r.code === 0, r.left, r.kept], [false, ['control-AbCdEf'], true], 'the runner stops the file');
});
