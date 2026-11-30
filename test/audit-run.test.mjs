// The audit run with a model (docs/specs/phase-4-audit.md, section 6, criteria 8 to 13). A fake `claude` command
// (CONTROL_CLAUDE_BIN) logs what it got and gives a set answer: no test starts a real model run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { machine, repo, write, dump, SECRET } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { encoded } from '../src/context.mjs';
import { plan, stage, dueTarget, commandLine, runAudit } from '../src/audit-run.mjs';

const MIN = 60000; const DAY = 86400000;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const age = (file, ms) => { const t = new Date(Date.now() - ms); fs.utimesSync(file, t, t); };
const files = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f))).filter((f) => fs.statSync(f).isFile());

// Two projects and the global files. ~/.claude/CLAUDE.md is a link into a config folder, as on the Mac.
function setup() {
  const dirs = machine();
  const alpha = repo(dirs, 'Alpha', { 'CLAUDE.md': 'one\ntwo\nthree\n', '.claude/rules/style.md': 'a\nb\n' });
  const beta = repo(dirs, 'Beta', { 'CLAUDE.md': 'x\ny\n' });
  write(path.join(dirs.root, 'config', 'home', 'CLAUDE.md'), Array.from({ length: 20 }, (_, i) => `rule ${i + 1}`).join('\n') + '\n');
  fs.symlinkSync(path.join(dirs.root, 'config', 'home', 'CLAUDE.md'), path.join(dirs.claude, 'CLAUDE.md'));
  write(path.join(dirs.claude, 'rules', 'machine.md'), 'm\n');
  write(path.join(dirs.claude, 'projects', encoded(alpha), 'memory', 'MEMORY.md'), `- ${SECRET}\n`);
  for (const f of [...files(alpha), ...files(beta), ...files(path.join(dirs.root, 'config')), ...files(dirs.claude)]) age(f, 11 * MIN);
  // The fake command: it logs its arguments, folder, the process group of the command that started it, environment and prompt, then gives the answer of the test.
  const fake = path.join(dirs.root, 'fake'); fs.mkdirSync(fake);
  write(path.join(fake, 'claude'), `#!/bin/sh\nd="${fake}"\nprintf '%s\\n' "$@" > "$d/args"\npwd > "$d/cwd"\nps -o pgid= -p $PPID | tr -d ' ' > "$d/pgid"\nenv > "$d/env"\ncat > "$d/prompt"\n`
    + `[ -f "$d/sleep" ] && sleep "$(cat "$d/sleep")"\ncat "$d/out" 2>/dev/null\nexit "$(cat "$d/code" 2>/dev/null || echo 0)"\n`);
  fs.chmodSync(path.join(fake, 'claude'), 0o755); process.env.CONTROL_CLAUDE_BIN = path.join(fake, 'claude');
  const answer = (result, extra = {}) => write(path.join(fake, 'out'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, session_id: SECRET,
    usage: { input_tokens: 42110, cache_read_input_tokens: 49632, cache_creation_input_tokens: 20, output_tokens: 3324 }, ...extra }));
  return { dirs, alpha, beta, fake, answer, real: (f) => fs.realpathSync(f) };
}
const ok = (db, t, ms, sig) => db.prepare("insert into audit_runs (project, at, result, signature) values (?, ?, 'ok', ?)").run(t, new Date(Date.now() - ms).toISOString(), sig);

test('AUDIT-RUN-8 (criterion 8) a change 11 minutes ago is due, 5 minutes ago is not; an audit of 8 days ago is due, of 2 days ago with no change is not', () => {
  const { alpha } = setup(); const db = openDb();
  ok(db, 'global', DAY, plan('global').sig); // the global files are not due in this test
  assert.equal(dueTarget(db, [alpha]), alpha, 'never audited, the last change is 11 minutes old');
  age(path.join(alpha, 'CLAUDE.md'), 5 * MIN);
  assert.equal(dueTarget(db, [alpha]), null, 'the last change is 5 minutes old');
  age(path.join(alpha, 'CLAUDE.md'), 11 * MIN);
  ok(db, alpha, 8 * DAY, plan(alpha).sig);
  assert.equal(dueTarget(db, [alpha]), alpha, 'the audit is 8 days old');
  ok(db, alpha, 2 * DAY, plan(alpha).sig);
  assert.equal(dueTarget(db, [alpha]), null, 'the audit is 2 days old and no file changed');
  // A change of a global file makes the project due too.
  fs.appendFileSync(path.join(path.dirname(fs.realpathSync(path.join(process.env.CONTROL_CLAUDE_DIR, 'CLAUDE.md'))), 'CLAUDE.md'), 'rule 21\n');
  age(fs.realpathSync(path.join(process.env.CONTROL_CLAUDE_DIR, 'CLAUDE.md')), 11 * MIN);
  assert.equal(dueTarget(db, [alpha]), alpha, 'the project has the oldest audit');
  assert.equal(dueTarget(db, []), 'global');
  ok(db, alpha, 0, plan(alpha).sig);
  assert.equal(dueTarget(db, [alpha]), 'global');
});

test('AUDIT-RUN-9 (criterion 9) with an active runner, a lock of a live process, or the switch audit false, the scan starts no run', async () => {
  const { dirs, alpha, fake } = setup();
  write(path.join(alpha, '.runner', 'status.json'), JSON.stringify({ state: 'running', pid: process.pid }));
  assert.deepEqual(scan({ ci: false, limits: { audit: true } }).errors, []);
  const lock = path.join(dirs.data, 'audit.lock'); // a start writes the lock at once, with the process number of the run
  assert.ok(!fs.existsSync(lock), 'no start while a runner is active');
  fs.rmSync(path.join(alpha, '.runner'), { recursive: true });
  write(path.join(dirs.data, 'audit.lock'), String(process.pid));
  assert.deepEqual(scan({ ci: false, limits: { audit: true } }).errors, []);
  fs.rmSync(path.join(dirs.data, 'audit.lock'));
  assert.deepEqual(scan({ ci: false, limits: { audit: false } }).errors, []);
  assert.ok(!fs.existsSync(lock), 'no start with the switch audit false');
  await sleep(2000); // a run that a scan started has the time to reach the fake command
  assert.ok(!fs.existsSync(path.join(fake, 'args')), 'the fake command was not started');
  assert.equal(openDb().prepare('select count(*) n from audit_runs').get().n, 0);
});

test('AUDIT-RUN-9b a run of another target 5 minutes ago holds the next start; after the gap of 10 minutes the start comes', async () => {
  const { dirs, fake, answer } = setup(); answer(JSON.stringify({ findings: [] }));
  const lock = path.join(dirs.data, 'audit.lock');
  let db = openDb(); ok(db, 'global', 5 * MIN, 'x'); db.close(); // the projects are due; one run ended 5 minutes ago
  assert.deepEqual(scan({ ci: false, limits: { audit: true } }).errors, []);
  await sleep(1500);
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(path.join(fake, 'args')), 'no start inside the gap');
  db = openDb(); db.prepare('update audit_runs set at = ?').run(new Date(Date.now() - 11 * MIN).toISOString()); db.close();
  assert.deepEqual(scan({ ci: false, limits: { audit: true } }).errors, []);
  for (let i = 0; i < 40 && !fs.existsSync(path.join(fake, 'args')); i++) await sleep(250);
  assert.ok(fs.existsSync(path.join(fake, 'args')), 'the start comes after the gap');
  for (let i = 0; i < 40 && fs.existsSync(lock); i++) await sleep(250); // let the run end before the folder of the test goes
});

test('AUDIT-RUN-9 (criterion 9) a due audit runs in a process group of its own: the scan returns while the fake command still sleeps', async () => {
  const { dirs, fake, answer } = setup();
  answer('{"findings": []}'); write(path.join(fake, 'sleep'), '3');
  const t0 = Date.now();
  assert.deepEqual(scan({ ci: false, limits: { audit: true } }).errors, []);
  assert.ok(Date.now() - t0 < 2500, 'the scan did not wait for the run');
  assert.ok(fs.existsSync(path.join(dirs.data, 'audit.lock')), 'the scan wrote the lock with the process number of the run');
  for (let i = 0; i < 100 && !fs.existsSync(path.join(fake, 'pgid')); i++) await sleep(100);
  const log = () => { try { return fs.readFileSync(path.join(dirs.data, 'audit.log'), 'utf8'); } catch { return '(no audit.log)'; } };
  assert.ok(fs.existsSync(path.join(fake, 'pgid')), `the run reached the fake command within 10 s; audit.log: ${log()}`);
  const own = execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
  assert.notEqual(fs.readFileSync(path.join(fake, 'pgid'), 'utf8').trim(), own, 'the command that the scan started is not in the process group of the scan');
  // A second scan while the run is active starts no second run.
  fs.rmSync(path.join(fake, 'args')); assert.deepEqual(scan({ ci: false, limits: { audit: true } }).errors, []); assert.ok(!fs.existsSync(path.join(fake, 'args')));
  const db = openDb(); let row;
  for (let i = 0; i < 150 && !row; i++) { await sleep(100); row = db.prepare('select * from audit_runs').get(); }
  assert.equal(row?.result, 'ok');
  for (let i = 0; i < 50 && fs.existsSync(path.join(dirs.data, 'audit.lock')); i++) await sleep(100);
  assert.ok(!fs.existsSync(path.join(dirs.data, 'audit.lock')), 'the run removed its lock');
  assert.match(fs.readFileSync(path.join(dirs.data, 'audit.log'), 'utf8'), /audit of global: ok in [\d.]+ s/);
});

// B16: the scan closes the store right after it starts the audit process, and the checkpoint of that close locks the
// file. The audit process must wait for the lock: a first statement with no wait failed at once and stopped the run.
test('AUDIT-RUN-9c a store that another process holds locked: openDb waits for the lock and does not fail at once', async () => {
  const dirs = machine(); const file = path.join(dirs.root, 'locked.db');
  const holder = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', `const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync(${JSON.stringify(file)}); d.exec('create table t (x); begin exclusive'); console.log('locked');
setTimeout(() => { d.exec('commit'); d.close(); }, 700);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((r) => { holder.on('close', r); });
  await new Promise((r) => { holder.stdout.once('data', r); });
  const t0 = Date.now(); const db = openDb(file);
  assert.ok(Date.now() - t0 >= 300, 'openDb waited for the lock of the other process');
  assert.equal(db.prepare('pragma journal_mode').get().journal_mode, 'wal');
  db.close(); await ended;
});

test('AUDIT-RUN-10 (criterion 10) the command line has no tool that writes, runs a command or uses the network, and no folder of reference/ or ~/.claude/projects/', async () => {
  const { dirs, alpha, fake, answer, real } = setup();
  write(path.join(alpha, 'CLAUDE.md'), 'one\n@../reference/x.md\n'); repo(dirs, 'reference', { 'x.md': `${SECRET}\n` });
  const p = plan(alpha); const stageDir = fs.mkdtempSync(path.join(dirs.root, 'stage-')); const args = commandLine(stage(p, stageDir));
  const after = (flag) => args.filter((_, i) => args[i - 1] === flag);
  assert.deepEqual([after('--tools'), after('--allowedTools'), after('--permission-mode'), after('--permission-prompts')], [['Read'], ['Read'], ['dontAsk'], ['none']]);
  for (const f of ['-p', '--restricted', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(f), f);
  assert.ok(!/\b(Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|WebSearch|Agent|Task)\b|dangerously|bypass|mcp-config [^-]/i.test(args.join(' ')), args.join(' '));
  assert.deepEqual(JSON.parse(after('--settings')[0]).permissions.deny, ['Read(**/.env)', 'Read(**/.env.*)']);
  const bad = [path.join(dirs.projects, 'reference'), path.join(dirs.claude, 'projects')];
  const near = (d) => bad.some((b) => d === b || d.startsWith(`${b}/`) || b.startsWith(`${d}/`));
  assert.deepEqual(after('--add-dir'), [stageDir], 'the one extra folder is the folder of the copies');
  assert.ok(!after('--add-dir').some(near) && !p.files.some(near), 'no folder or file of reference/ or ~/.claude/projects/');
  assert.deepEqual(p.files.sort(), [path.join(alpha, '.claude', 'rules', 'style.md'), path.join(alpha, 'CLAUDE.md'), real(path.join(dirs.claude, 'CLAUDE.md')), path.join(dirs.claude, 'rules', 'machine.md')].sort());
  // The real call: the same arguments, the project as its folder, no key of a paid account in its environment.
  process.env.ANTHROPIC_API_KEY = 'sk-test-key';
  try { answer('{"findings": []}'); await runAudit(openDb(), alpha); } finally { delete process.env.ANTHROPIC_API_KEY; }
  const ran = fs.readFileSync(path.join(fake, 'args'), 'utf8').split('\n').slice(0, -1);
  assert.deepEqual(ran.filter((_, i) => ran[i - 1] !== '--add-dir'), args.filter((_, i) => args[i - 1] !== '--add-dir'), 'the same arguments, with a new folder of copies');
  assert.equal(fs.readFileSync(path.join(fake, 'cwd'), 'utf8').trim(), alpha);
  assert.ok(!fs.readFileSync(path.join(fake, 'env'), 'utf8').includes('sk-test-key'));
  const prompt = fs.readFileSync(path.join(fake, 'prompt'), 'utf8');
  assert.ok(prompt.includes(path.join(alpha, 'CLAUDE.md')) && prompt.includes('target of this audit is: Alpha') && !prompt.includes('MEMORY.md') && !prompt.includes('{{'));
});

test('AUDIT-RUN-11 (criterion 11) the answer with one finding for project A replaces the findings of A in the result file and keeps those of B', async () => {
  const { dirs, alpha, beta, answer } = setup();
  const old = { at: '2026-11-20T10:00:00Z', findings: [{ project: 'Alpha', kind: 'dead-reference', a: { file: path.join(alpha, 'CLAUDE.md'), line: 1 } },
    { project: 'Beta', kind: 'dead-reference', a: { file: path.join(beta, 'CLAUDE.md'), line: 2 } }] };
  write(path.join(dirs.data, 'audit.json'), JSON.stringify(old));
  const mine = { project: 'Alpha', kind: 'conflict', a: { file: path.join(alpha, 'CLAUDE.md'), line: 3 }, b: { file: path.join(alpha, '.claude', 'rules', 'style.md'), line: 2 } };
  answer(JSON.stringify({ findings: [mine] }));
  const db = openDb(); const r = await runAudit(db, alpha);
  assert.deepEqual([r.result, r.kept, r.dropped], ['ok', 1, 0]);
  const doc = JSON.parse(fs.readFileSync(path.join(dirs.data, 'audit.json'), 'utf8'));
  assert.deepEqual(doc.findings, [old.findings[1], mine]);
  assert.ok(Date.now() - Date.parse(doc.at) < MIN);
  assert.equal((fs.statSync(path.join(dirs.data, 'audit.json')).mode & 0o777).toString(8), '600');
  assert.ok(!fs.existsSync(path.join(dirs.data, 'audit.json.tmp')));
  // The scan reads the new file: the finding of A is in the store.
  assert.deepEqual(scan({ ci: false, db, limits: { audit: false } }).errors, []);
  assert.deepEqual(db.prepare("select title from findings where closed_at is null and key like '%audit-session:conflict%'").all().map((x) => x.title), ['Alpha CLAUDE.md has a rule that conflicts with .claude/rules/style.md']);
});

test('AUDIT-RUN-12 (criterion 12) an answer that is not JSON, an error exit or a time-out leaves the result file, waits one hour, and gives no error of the scan', async () => {
  const cases = [
    ['not JSON', (s) => write(path.join(s.fake, 'out'), 'Not logged in. Please run /login')],
    ['not signed in', (s) => s.answer('Not logged in', { is_error: true, subtype: 'error_during_execution' })],
    ['an answer with no findings object', (s) => s.answer('I found two conflicts.')],
    ['an error exit', (s) => { s.answer('{"findings": []}'); write(path.join(s.fake, 'code'), '1'); }],
    ['a time-out', (s) => { s.answer('{"findings": []}'); write(path.join(s.fake, 'sleep'), '5'); }],
  ];
  for (const [what, make] of cases) {
    const s = setup(); make(s);
    const file = path.join(s.dirs.data, 'audit.json'); write(file, JSON.stringify({ at: '2026-11-28T10:00:00Z', findings: [] })); age(file, DAY);
    const before = [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs];
    const db = openDb(); ok(db, 'global', 0, plan('global').sig);
    const t0 = Date.now(); const r = await runAudit(db, s.alpha, { timeoutMs: 500 });
    assert.equal(r.result, 'failed', what);
    if (what === 'a time-out') assert.ok(r.timed_out && Date.now() - t0 < 3000, 'the time limit stops the run and its children');
    assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs], before, `${what}: the result file is as it was`);
    assert.equal(dueTarget(db, [s.alpha], Date.now() + MIN), null, `${what}: not due at the next scan`);
    assert.equal(dueTarget(db, [s.alpha], Date.now() + 61 * MIN), s.alpha, `${what}: due again after one hour`);
    fs.rmSync(path.join(s.fake, 'args'));
    assert.deepEqual(scan({ ci: false, db, limits: { audit: true } }).errors, [], `${what}: no error of the scan`);
    assert.ok(!fs.existsSync(path.join(s.fake, 'args')), `${what}: the scan started no second run`);
  }
});

// B16: setup() sets the time of each file of a test repository, also below .git. A git process in the background
// (the automatic maintenance after a commit) made and removed .git/objects/maintenance.lock between the list and the change.
test('AUDIT-RUN-12b a test repository starts no git work in the background', () => {
  const dirs = machine(); const trace = path.join(dirs.root, 'trace.json'); process.env.GIT_TRACE2_EVENT = trace;
  try { repo(dirs, 'Alpha'); } finally { delete process.env.GIT_TRACE2_EVENT; }
  const ran = fs.readFileSync(trace, 'utf8');
  assert.ok(ran.includes('"commit"'), 'the trace has the git calls of repo()');
  assert.ok(!ran.includes('"maintenance"') && !ran.includes('"gc"'), 'no git maintenance and no git gc');
});

test('AUDIT-RUN-13 (criterion 13) the secret in the answer outside the findings is in neither the result file nor the store; the store has the seconds and the tokens', async () => {
  const { dirs, alpha, answer } = setup();
  const good = { project: 'Alpha', kind: 'dead-reference', a: { file: path.join(alpha, 'CLAUDE.md'), line: 2 } };
  answer(`Here is the result. The rule "${SECRET}" conflicts.\n\`\`\`json\n${JSON.stringify({ note: SECRET, findings: [{ ...good, rule: SECRET, fix: SECRET },
    { ...good, a: { file: `/${SECRET}/CLAUDE.md`, line: 1 } }, { ...good, project: SECRET }, { ...good, kind: SECRET }, { ...good, a: { ...good.a, line: SECRET } }, SECRET] })}\n\`\`\`\n${SECRET}`);
  const db = openDb(); const r = await runAudit(db, alpha);
  assert.deepEqual([r.result, r.kept, r.dropped], ['ok', 1, 5]);
  const text = fs.readFileSync(path.join(dirs.data, 'audit.json'), 'utf8');
  assert.ok(!text.includes(SECRET), 'the result file holds no text of the answer');
  assert.deepEqual(JSON.parse(text).findings, [good]);
  assert.deepEqual(scan({ ci: false, db, limits: { audit: false } }).errors, []);
  assert.ok(!dump(db).includes(SECRET), 'the store holds no text of the answer');
  const row = db.prepare('select * from audit_runs').get();
  assert.deepEqual([row.project, row.result, row.input_tokens, row.cache_read_tokens, row.cache_creation_tokens, row.output_tokens, row.kept, row.dropped],
    [alpha, 'ok', 42110, 49632, 20, 3324, 1, 5]);
  assert.ok(typeof row.seconds === 'number' && row.seconds >= 0 && row.seconds < 30);
});
