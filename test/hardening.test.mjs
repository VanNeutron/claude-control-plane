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
import { plan, commandLine } from '../src/audit-run.mjs';

test('HARD-1 a pull request run of a fork branch named "main" neither opens a false red finding nor hides a real red main', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop');
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb(); db.prepare('update projects set has_ci = 1').run();
  const now = new Date().toISOString(); const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const sha = db.prepare('select sha from commits where project = ? order by at desc limit 1').get(p).sha;
  const add = db.prepare("insert into ci_runs (project, run_id, branch, workflow, status, conclusion, event, sha, created_at, updated_at, duration_s) values (?, ?, 'main', ?, 'completed', ?, ?, ?, ?, ?, 60)");
  const red = () => makeFindings(db, now, thresholds(), new Map()).filter((f) => f.key.includes('|ci-red:')).map((f) => f.title);
  const mainState = () => buildState(db, thresholds(), now).projects[0].overview.ci;
  // False red: main is green on a push; a newer red run comes from a fork pull request with the branch name "main".
  add.run(p, 1, 'gates', 'success', 'push', sha, ago(30), ago(29));
  add.run(p, 2, 'evil workflow name', 'failure', 'pull_request', 'f00d', ago(5), ago(4));
  add.run(p, 3, 'gates', 'failure', 'pull_request_target', 'f00d', ago(4), ago(3));
  assert.deepEqual(red(), [], 'a fork pull request run gives no red finding');
  assert.equal(mainState(), 'green', 'the overview shows the push run of main');
  // Hidden red: main is red on a push; a newer green run of the same workflow comes from a fork pull request.
  db.prepare('delete from ci_runs').run();
  add.run(p, 4, 'gates', 'failure', 'push', sha, ago(30), ago(29));
  add.run(p, 5, 'gates', 'success', 'pull_request', 'f00d', ago(5), ago(4));
  assert.deepEqual(red(), ['gates is red on main'], 'the red run of main stays a finding');
  assert.equal(mainState(), 'red', 'the overview shows the red run of main');
  db.close();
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

test('HARD-5 the audit of a plain ~/.claude (no symlinks) reads the global CLAUDE.md and rules and denies ~/.claude/projects', () => {
  const dirs = machine(); repo(dirs, 'Shop', { 'CLAUDE.md': 'a\n' });
  write(path.join(dirs.claude, 'CLAUDE.md'), 'rule\n'); write(path.join(dirs.claude, 'rules', 'style.md'), 'r\n');
  write(path.join(dirs.claude, 'projects', 'x', 'session.jsonl'), 'transcript\n');
  const p = plan('global');
  assert.deepEqual(p.files.sort(), [path.join(dirs.claude, 'CLAUDE.md'), path.join(dirs.claude, 'rules', 'style.md')].sort());
  assert.ok(!p.files.some((f) => f.includes(`${path.sep}projects${path.sep}`)));
  const args = commandLine(p); const after = (flag) => args.filter((_, i) => args[i - 1] === flag);
  assert.ok(after('--add-dir').includes(dirs.claude));
  assert.ok(JSON.parse(after('--settings')[0]).permissions.deny.includes(`Read(/${path.join(dirs.claude, 'projects')}/**)`), 'a deny rule for ~/.claude/projects');
});

test('HARD-6 config/local.json values go over thresholds.json; with no local file the defaults hold, and neverOpen is empty', () => {
  const dirs = machine(); const local = process.env.CONTROL_LOCAL_CONFIG;
  fs.rmSync(local);
  const conf = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'thresholds.json'), 'utf8'));
  assert.deepEqual([thresholds().planLimits, thresholds().audit, neverOpen(), conf.neverOpen.value], [false, false, [], []]);
  delete process.env.CONTROL_PROJECTS_DIR; delete process.env.CONTROL_GH_BIN;
  try {
    write(local, JSON.stringify({ projectsDir: '~/Code', ghPath: '/usr/local/bin/gh', planLimits: true, audit: { value: true }, neverOpen: ['private', '../x'] }));
    const t = thresholds();
    assert.deepEqual([t.planLimits, t.audit, t.claudeMdLines], [true, true, conf.claudeMdLines.value]);
    assert.equal(projectsDir(), path.join(process.env.HOME, 'Code')); assert.equal(ghBin(), '/usr/local/bin/gh');
    assert.deepEqual(neverOpen(), ['private'], 'a name with a slash is not a folder name');
    write(local, '{ not json');
    assert.throws(() => thresholds(), /is not valid JSON/);
  } finally { process.env.CONTROL_PROJECTS_DIR = dirs.projects; process.env.CONTROL_GH_BIN = '/usr/bin/false'; }
  assert.ok(fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8').split('\n').includes('config/local.json'));
});
