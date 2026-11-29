// Cases where an outsider or an unusual layout can change what the control plane shows or runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { machine, repo, write, sh } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { thresholds, projectsDir, ghBin, neverOpen, REPO } from '../src/paths.mjs';
import { makeFindings } from '../src/findings.mjs';
import { buildState, shq } from '../src/view.mjs';
import { plan, runAudit } from '../src/audit-run.mjs';

test('HARD-1 only a push, schedule or workflow_dispatch run counts for the default branch: a fork run named "main" neither opens a false red nor hides a real red', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop');
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb(); db.prepare('update projects set has_ci = 1').run();
  const now = new Date().toISOString(); const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const sha = db.prepare('select sha from commits where project = ? order by at desc limit 1').get(p).sha;
  const add = db.prepare("insert into ci_runs (project, run_id, branch, workflow, status, conclusion, event, sha, created_at, updated_at, duration_s) values (?, ?, 'main', ?, ?, ?, ?, ?, ?, ?, 60)");
  const red = () => makeFindings(db, now, thresholds(), new Map()).filter((f) => f.key.includes('|ci-red:')).map((f) => f.title);
  const mainState = () => buildState(db, thresholds(), now).projects[0].overview.ci;
  let id = 0;
  for (const fork of ['pull_request', 'pull_request_target', 'workflow_run', 'pull_request_review', 'pull_request_review_comment']) {
    for (const good of ['push', 'schedule', 'workflow_dispatch']) {
      // False red: main is green; a newer red run of the fork has the branch name "main".
      db.prepare('delete from ci_runs').run();
      add.run(p, ++id, 'gates', 'completed', 'success', good, sha, ago(30), ago(29));
      add.run(p, ++id, 'gates', 'completed', 'failure', fork, 'f00d', ago(5), ago(4));
      add.run(p, ++id, 'evil workflow name', 'completed', 'failure', fork, 'f00d', ago(4), ago(3));
      assert.deepEqual(red(), [], `${fork} after ${good}: no false red`);
      assert.equal(mainState(), 'green', `${fork} after ${good}: the overview shows the ${good} run`);
      // Hidden red: main is red; a newer green run of the fork has the branch name "main".
      db.prepare('delete from ci_runs').run();
      add.run(p, ++id, 'gates', 'completed', 'failure', good, sha, ago(30), ago(29));
      add.run(p, ++id, 'gates', 'completed', 'success', fork, 'f00d', ago(5), ago(4));
      assert.deepEqual(red(), ['gates is red on main'], `${fork} after ${good}: the red run stays a finding`);
      assert.equal(mainState(), 'red', `${fork} after ${good}: the overview shows the red run`);
    }
  }
  // bin/control status lists a run in progress of main, and not one of a fork with the same branch name.
  db.prepare('delete from ci_runs').run();
  add.run(p, ++id, 'real gates', 'in_progress', null, 'push', sha, ago(2), ago(1));
  add.run(p, ++id, 'fork gates', 'in_progress', null, 'workflow_run', 'f00d', ago(2), ago(1));
  db.close();
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.mjs'), 'status'], { encoding: 'utf8' });
  assert.ok(out.includes('CI real gates on main') && !out.includes('fork gates'), out);
});

test('HARD-2 bin/install --print gives the agents the folder of the node of the shell, and stops on a node older than 26 or no node', () => {
  const dirs = machine(); const bin = path.join(dirs.root, 'node bin & more');
  const install = (version, withNode = true) => {
    fs.rmSync(bin, { recursive: true, force: true }); fs.mkdirSync(bin);
    if (withNode) { write(path.join(bin, 'node'), `#!/bin/sh\necho ${version}\n`); fs.chmodSync(path.join(bin, 'node'), 0o755); }
    return spawnSync('/bin/sh', [path.join(REPO, 'bin', 'install'), '--print'], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dirs.root } });
  };
  const ok = install(26);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal((ok.stdout.match(/<key>EnvironmentVariables<\/key><dict><key>PATH<\/key><string>([^<]*)<\/string>/g) || []).length, 2, 'both agents get a PATH');
  assert.ok(ok.stdout.includes(`<string>${bin.replace('&', '&amp;')}:/usr/bin:/bin:/usr/sbin:/sbin</string>`), 'the folder of node comes first, XML-escaped');
  assert.ok(!fs.existsSync(path.join(dirs.root, 'Library')), '--print writes no file');
  const old = install(24);
  assert.equal(old.status, 1); assert.match(old.stdout, /needs Node\.js 26 or later\. Nothing was installed\./);
  const none = install(0, false);
  assert.equal(none.status, 1); assert.match(none.stdout, /No node in PATH/);
});

test('HARD-3 the copied resume command keeps a hostile folder name as text', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop');
  assert.deepEqual(scan({ ci: false }).errors, []);
  const cwd = path.join(p, "it's $(touch PWNED1) `touch PWNED2` \"x\"");
  const db = openDb(); const now = new Date().toISOString();
  db.prepare("insert into sessions (id, project, cwd, kind, first_at, last_at) values ('abc-1', ?, ?, 'main', ?, ?)").run(p, cwd, now, now);
  const resume = buildState(db, thresholds(), now).projects[0].sessions[0].resume; db.close();
  assert.equal(resume, `cd ${shq(cwd)} && claude --resume 'abc-1'`);
  // The shell prints the folder as it is and runs nothing of it.
  const out = execFileSync('/bin/sh', ['-c', `printf '%s' ${shq(cwd)}`], { cwd: dirs.root, encoding: 'utf8' });
  assert.equal(out, cwd);
  assert.ok(!fs.existsSync(path.join(dirs.root, 'PWNED1')) && !fs.existsSync(path.join(dirs.root, 'PWNED2')));
});

test('HARD-4 a repository whose .git/config names a core.fsmonitor program or sets log.showSignature runs no program in a scan', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop', { 'README.md': 'x\n', 'CLAUDE.md': 'a\n' });
  const mark = path.join(dirs.root, 'ran'); const prog = path.join(dirs.root, 'prog.sh');
  write(prog, `#!/bin/sh\necho "$0 $*" >> "${mark}"\nexit 0\n`); fs.chmodSync(prog, 0o755);
  sh(p, 'git', 'config', 'core.fsmonitor', prog); sh(p, 'git', 'config', 'log.showSignature', 'true'); sh(p, 'git', 'config', 'gpg.program', prog);
  fs.appendFileSync(path.join(p, 'README.md'), 'changed\n'); write(path.join(p, '.env'), 'X=1\n');
  // The control: git itself runs the program in this repository when the option is not off.
  execFileSync('git', ['status', '--porcelain'], { cwd: p, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.ok(fs.existsSync(mark), 'the fixture is armed'); fs.rmSync(mark);
  assert.deepEqual(scan({ ci: false }).errors, []);
  assert.ok(!fs.existsSync(mark), 'the scan ran no program of the repository');
});

test('HARD-5 the audit of a plain ~/.claude gets copies of the global files only: no path at or above ~/.claude, no transcript, no symlink into projects', async () => {
  const dirs = machine(); const shop = repo(dirs, 'Shop', { 'CLAUDE.md': 'a\n' });
  write(path.join(dirs.claude, 'CLAUDE.md'), 'rule one\nrule two\n'); write(path.join(dirs.claude, 'rules', 'style.md'), 'r\n');
  write(path.join(dirs.claude, 'projects', 'x', 'session.jsonl'), 'TRANSCRIPT-SECRET\n');
  write(path.join(dirs.claude, 'projects', 'x', 'notes.md'), 'LINKED-SECRET\n');
  fs.symlinkSync(path.join(dirs.claude, 'projects', 'x', 'notes.md'), path.join(dirs.claude, 'rules', 'evil.md'));
  // The fake claude logs its arguments, the files of each extra folder with their text, and answers with one finding
  // on the copy of CLAUDE.md.
  const fake = path.join(dirs.root, 'fake'); fs.mkdirSync(fake); process.env.CONTROL_CLAUDE_BIN = path.join(fake, 'claude');
  write(process.env.CONTROL_CLAUDE_BIN, `#!/bin/sh
d="${fake}"; printf '%s\\n' "$@" > "$d/args"; : > "$d/files"; prev=""
for a in "$@"; do if [ "$prev" = "--add-dir" ]; then find "$a" -type f -o -type l >> "$d/files"; find "$a" -type f -exec cat {} + >> "$d/text"; fi; prev="$a"; done
cat > "$d/prompt"; f=$(grep '/CLAUDE.md$' "$d/files" | head -1)
printf '{"type":"result","subtype":"success","is_error":false,"result":"{\\\\"findings\\\\":[{\\\\"project\\\\":\\\\"global\\\\",\\\\"kind\\\\":\\\\"dead-reference\\\\",\\\\"a\\\\":{\\\\"file\\\\":\\\\"%s\\\\",\\\\"line\\\\":2}}]}"}' "$f"
`); fs.chmodSync(process.env.CONTROL_CLAUDE_BIN, 0o755);
  const p = plan('global');
  assert.deepEqual(p.files.sort(), [path.join(dirs.claude, 'CLAUDE.md'), path.join(dirs.claude, 'rules', 'style.md')].sort(), 'the symlink into projects is not a file of the plan');
  const db = openDb();
  for (const target of ['global', shop]) {
    for (const f of ['args', 'files', 'text']) fs.rmSync(path.join(fake, f), { force: true });
    const r = await runAudit(db, target);
    assert.equal(r.result, 'ok', target);
    const args = fs.readFileSync(path.join(fake, 'args'), 'utf8').split('\n').slice(0, -1);
    const claude = dirs.claude.toLowerCase();
    assert.ok(!args.some((a) => { const x = a.toLowerCase(); return x === claude || x.startsWith(`${claude}/`) || (path.isAbsolute(a) && claude.startsWith(`${x}/`)); }), `${target}: no argument at or above ~/.claude: ${args.join(' ')}`);
    const copied = fs.readFileSync(path.join(fake, 'files'), 'utf8').trim().split('\n').map((f) => path.basename(f)).sort();
    assert.deepEqual(copied, ['CLAUDE.md', 'style.md'], `${target}: only the two global files are in the folder of the run`);
    const text = fs.readFileSync(path.join(fake, 'text'), 'utf8');
    assert.ok(!text.includes('TRANSCRIPT-SECRET') && !text.includes('LINKED-SECRET'), `${target}: no transcript and no linked file`);
  }
  // The finding on the copy names the real file.
  const doc = JSON.parse(fs.readFileSync(path.join(dirs.data, 'audit.json'), 'utf8'));
  assert.deepEqual(doc.findings, [{ project: 'global', kind: 'dead-reference', a: { file: path.join(dirs.claude, 'CLAUDE.md'), line: 2 } }]);
  db.close();
});

test('HARD-6 config/local.json values go over thresholds.json; with no local file the defaults hold, and neverOpen is empty', () => {
  const dirs = machine(); const local = process.env.CONTROL_LOCAL_CONFIG;
  fs.rmSync(local);
  const conf = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'thresholds.json'), 'utf8'));
  assert.deepEqual([thresholds().planLimits, thresholds().audit, neverOpen(), conf.neverOpen.value], [false, false, [], []]);
  delete process.env.CONTROL_PROJECTS_DIR; delete process.env.CONTROL_GH_BIN;
  try {
    write(local, JSON.stringify({ projectsDir: '~/Code', ghPath: '/usr/local/bin/gh', planLimits: true, audit: { value: true }, neverOpen: ['private'] }));
    const t = thresholds();
    assert.deepEqual([t.planLimits, t.audit, t.claudeMdLines], [true, true, conf.claudeMdLines.value]);
    assert.equal(projectsDir(), path.join(process.env.HOME, 'Code')); assert.equal(ghBin(), '/usr/local/bin/gh');
    assert.deepEqual(neverOpen(), ['private']);
    write(local, JSON.stringify({ neverOpen: ['private', '../x'] }));
    assert.throws(() => neverOpen(), /"neverOpen" must be a list of folder names/, 'a name with a slash is an error, not a silent skip');
    for (const v of ['private', { a: 1 }, 7, [7]]) { write(local, JSON.stringify({ neverOpen: v })); assert.throws(() => neverOpen(), /is not valid: "neverOpen" must be a list/, JSON.stringify(v)); }
    write(local, '{ not json');
    assert.throws(() => thresholds(), (e) => e.config === true && /local\.json is not valid: not JSON/.test(e.message));
  } finally { process.env.CONTROL_PROJECTS_DIR = dirs.projects; process.env.CONTROL_GH_BIN = '/usr/bin/false'; }
  assert.ok(fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8').split('\n').includes('config/local.json'));
});

test('HARD-7 the switch audit is on only as the value true; a text "false" starts no run', async () => {
  const { auditOn, startDue, dueTarget } = await import('../src/audit-run.mjs');
  assert.deepEqual([true, 'true', 'false', 1, null, undefined].map((v) => auditOn({ audit: v })), [true, false, false, false, false, false]);
  const dirs = machine(); const p = repo(dirs, 'Shop', { 'CLAUDE.md': 'a\n' });
  const old = new Date(Date.now() - 3600000); fs.utimesSync(path.join(p, 'CLAUDE.md'), old, old);
  const db = openDb(); assert.ok(dueTarget(db, [p]), 'a target is due');
  assert.equal(startDue(db, [p], { ...thresholds(), audit: 'false' }), null, 'the text "false" starts nothing');
  assert.ok(!fs.existsSync(path.join(dirs.data, 'audit.lock'))); db.close();
});

test('HARD-8 a broken config/local.json: the server stays up and answers with one plain message; the scan skips its round with one line', async () => {
  const dirs = machine(); repo(dirs, 'Shop'); assert.deepEqual(scan({ ci: false }).errors, []);
  write(process.env.CONTROL_LOCAL_CONFIG, '{ "neverOpen": "reference" }');
  const r = scan({ ci: false });
  assert.deepEqual(r.errors, [r.skipped]); assert.match(r.skipped, /local\.json is not valid: "neverOpen" must be a list/);
  const { handler, planLimitsOn } = await import('../src/server.mjs'); const http = await import('node:http');
  assert.equal(planLimitsOn(), false, 'the start of the server does not throw');
  const srv = http.createServer((q, s) => h(q, s)); await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port; const h = handler(port, path.join(dirs.data, 'control.db'));
  try {
    const got = await new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/api/state', headers: { Host: `127.0.0.1:${port}` } }, (x) => { let b = ''; x.on('data', (d) => { b += d; }); x.on('end', () => res({ status: x.statusCode, body: b })); }).on('error', rej));
    assert.equal(got.status, 503); assert.match(JSON.parse(got.body).error, /^.*local\.json is not valid: "neverOpen" must be a list of folder names/);
    const page = await new Promise((res) => http.get({ host: '127.0.0.1', port, path: '/', headers: { Host: `127.0.0.1:${port}` } }, (x) => { x.resume(); res(x.statusCode); }));
    assert.equal(page, 200, 'the page itself still loads and shows the message');
  } finally { await new Promise((res) => srv.close(res)); }
  const out = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.mjs'), 'scan', '--quiet'], { encoding: 'utf8' });
  assert.equal(out.stdout.trim().split('\n').length, 1); assert.match(out.stdout, /skipped: .*local\.json is not valid/);
  const js = fs.readFileSync(path.join(REPO, 'web', 'app.js'), 'utf8'); assert.ok(js.includes('r.status === 503') && js.includes("h('span', { class: 'stale' }, m.error)"));
});
