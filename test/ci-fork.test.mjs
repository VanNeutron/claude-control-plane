// A CI run that a fork started (docs/specs/ci-fork-runs.md): the store marks it, and no finding, page or status shows
// its workflow name or its job name.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { machine, repo, sh, fakeGhRest, restRun } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { scanCi } from '../src/ci.mjs';
import { buildState } from '../src/view.mjs';
import { thresholds, dbPath, REPO } from '../src/paths.mjs';

const plain = (rows) => JSON.parse(JSON.stringify(rows));
// A project on GitHub with a workflow, so that the scan reads its runs.
function githubProject(dirs) {
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', '.github/workflows/gates.yml': 'name: gates\n' });
  sh(p, 'git', 'remote', 'add', 'origin', 'https://github.com/Owner/Shop.git');
  return p;
}
// The open CI findings of one project with these runs in the store. A run is [workflow, event, status, seconds, fork].
function titles(runs) {
  const dirs = machine(); const p = repo(dirs, 'Shop');
  assert.deepEqual(scan({ ci: false }).errors, []);
  let db = openDb(); const at = (i) => new Date(Date.now() - (runs.length - i) * 60000).toISOString();
  runs.forEach(([workflow, event, status, seconds, fork], i) => db.prepare('insert into ci_runs (project, run_id, branch, workflow, status, conclusion, event, sha, created_at, updated_at, duration_s, fork) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(p, i + 1, 'feature/x', workflow, status, status === 'completed' ? 'success' : null, event, 'abc', at(i), at(i), seconds, fork));
  db.close(); assert.deepEqual(scan({ ci: false }).errors, []);
  db = openDb(); const t = db.prepare("select title from findings where category = 'ci' and closed_at is null order by title").all().map((f) => f.title); db.close();
  return t;
}
const green = (workflow, event, seconds, fork, n = 3) => Array.from({ length: n }, () => [workflow, event, 'completed', seconds, fork]);

test('FORK-1 the scan marks a run whose head repository is another one, or is gone, as a fork run', () => {
  const dirs = machine(); githubProject(dirs);
  fakeGhRest(dirs, { runs: [restRun(101, { head_repository: { id: 2, full_name: 'Someone/Shop', owner: { login: 'Someone' } } }), restRun(102), restRun(103, { head_repository: null })] });
  assert.deepEqual(scan().errors, []);
  const db = openDb();
  assert.deepEqual(plain(db.prepare('select run_id, fork from ci_runs order by run_id').all()), [{ run_id: 101, fork: 1 }, { run_id: 102, fork: 0 }, { run_id: 103, fork: 1 }]);
  db.close();
});

test('FORK-2 an active fork run past the hang limit makes no ci-slow finding, and does not hide a hung run of the repository', () => {
  const base = [...green('fast', 'push', 20, 0), ['fast', 'push', 'in_progress', 310, 0]];
  const expected = ['fast runs for 5 min; the usual time is 0.3 min'];
  assert.deepEqual(titles(base), expected, 'the runs of the repository make the finding');
  assert.deepEqual(titles([...base, ['fast', 'pull_request', 'in_progress', 3000, 1]]), expected, 'a newer fork run of the same workflow and branch changes nothing');
  assert.deepEqual(titles([...green('fast', 'push', 20, 0), ['fast', 'pull_request', 'in_progress', 3000, 0]]), ['fast runs for 50 min; the usual time is 0.3 min']);
  assert.deepEqual(titles([...green('fast', 'push', 20, 0), ['fast', 'pull_request', 'in_progress', 3000, 1]]), [], 'the same run from a fork');
});

test('FORK-3 slow green fork runs on pull requests make no ci-pr-slow finding and do not change the usual time', () => {
  const base = [...green('Gates', 'pull_request', 100, 0), ['Gates', 'push', 'in_progress', 310, 0]];
  const expected = ['Gates runs for 5 min; the usual time is 1.7 min'];
  assert.deepEqual(titles(base), expected, 'the runs of the repository make the finding');
  assert.deepEqual(titles([...base, ...green('Gates', 'pull_request', 576, 1)]), expected, 'three slow fork runs of a workflow of the same name');
  assert.deepEqual(titles(green('Evil', 'pull_request', 576, 0)), ['Evil takes about 9.6 min on a pull request; the target is 5 min']);
  assert.deepEqual(titles(green('Evil', 'pull_request', 576, 1)), [], 'the same runs from a fork');
});

test('FORK-4 a row with no fork mark (a row of an older store) makes no finding', () => {
  const base = [...green('fast', 'push', 20, 0), ['fast', 'push', 'in_progress', 310, 0]];
  const expected = ['fast runs for 5 min; the usual time is 0.3 min'];
  assert.deepEqual(titles(base), expected);
  assert.deepEqual(titles([...base, ['fast', 'push', 'in_progress', 3000, null], ...green('fast', 'pull_request', 900, null)]), expected);
  assert.deepEqual(titles([...green('fast', 'push', 20, null), ['fast', 'push', 'in_progress', 3000, null]]), []);
  assert.deepEqual(titles(green('Evil', 'pull_request', 576, null)), []);
});

test('FORK-5 the page state and bin/control status show no workflow name and no job name of an active fork run', () => {
  const shown = (fork) => {
    const dirs = machine(); const p = repo(dirs, 'Shop');
    assert.deepEqual(scan({ ci: false }).errors, []);
    const db = openDb(); const now = new Date().toISOString(); const sha = 'f'.repeat(40);
    db.prepare("insert into prs (project, number, branch, state, draft, comments, title, sha, created_at, updated_at) values (?, 7, 'patch-1', 'OPEN', 0, 0, 'x', ?, ?, ?)").run(p, sha, now, now);
    db.prepare("insert into workstreams (project, name, item, branch, stage, started_at) values (?, 'w1', '42-x', 'patch-1', 'build', ?)").run(p, now);
    db.prepare("insert into ci_runs (project, run_id, branch, workflow, status, event, sha, created_at, updated_at, duration_s, current_job, fork) values (?, 1, 'patch-1', 'WfMark', 'in_progress', 'pull_request', ?, ?, ?, 60, 'JobMark', ?)")
      .run(p, sha, now, now, fork);
    const state = JSON.stringify(buildState(db, thresholds())); db.close();
    const status = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.mjs'), 'status'], { encoding: 'utf8', env: { ...process.env } });
    return ['WfMark', 'JobMark'].map((m) => [state.includes(m), status.includes(m)]);
  };
  assert.deepEqual(shown(0), [[true, true], [true, true]], 'a run of the repository is shown');
  assert.deepEqual(shown(1), [[false, false], [false, false]]);
  assert.deepEqual(shown(null), [[false, false], [false, false]]);
});

test('FORK-7 openDb on a store with the old ci_runs adds the column fork and keeps the rows', () => {
  machine(); fs.mkdirSync(path.dirname(dbPath()), { recursive: true });
  const old = new DatabaseSync(dbPath());
  old.exec('create table ci_runs (project text, run_id int, branch text, workflow text, status text, conclusion text, event text, sha text, created_at text, updated_at text, duration_s int, current_job text, failed_job text, primary key (project, run_id))');
  old.exec("insert into ci_runs (project, run_id, workflow) values ('/p', 1, 'gates')"); old.close();
  const db = openDb();
  assert.ok(db.prepare('pragma table_info(ci_runs)').all().some((c) => c.name === 'fork'));
  assert.deepEqual(plain(db.prepare('select run_id, workflow, fork from ci_runs').all()), [{ run_id: 1, workflow: 'gates', fork: null }]);
  db.close();
});

test('FORK-8 the scan calls gh only with a GET of the runs, run view, pr list and issue list', () => {
  const dirs = machine(); githubProject(dirs);
  const log = fakeGhRest(dirs, { runs: [restRun(1, { status: 'in_progress', conclusion: null }), restRun(2, { conclusion: 'failure', event: 'push', head_branch: 'main' })], jobs: [{ name: 'tests', status: 'in_progress' }] });
  assert.deepEqual(scan().errors, []);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.replace(/\t$/, '').split('\t'));
  const kinds = [...new Set(calls.map((c) => (c[0] === 'api' ? 'api' : `${c[0]} ${c[1]}`)))].sort();
  assert.deepEqual(kinds, ['api', 'issue list', 'pr list', 'run view'], 'the jobs of an active run and of a red run are read too');
  const writes = ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input'];
  for (const c of calls.filter((x) => x[0] === 'api')) {
    assert.match(c[1], /^repos\/\{owner\}\/\{repo\}\/actions\/runs\?/);
    assert.ok(!c.some((a) => writes.includes(a) || writes.some((w) => w.startsWith('--') && a.startsWith(`${w}=`))), c.join(' '));
  }
});

test('FORK-9 an active fork run, or an active row with no fork mark, does not make its project busy; an active run of the repository does', () => {
  const due = (fork) => {
    const dirs = machine(); const p = githubProject(dirs); fakeGhRest(dirs);
    assert.deepEqual(scan().errors, []); // the first read: the project is now read for the next 10 minutes
    const db = openDb(); const now = new Date().toISOString();
    assert.equal(db.prepare('select count(*) n from prs').get().n + db.prepare('select count(*) n from workstreams').get().n, 0);
    db.prepare("insert into ci_runs (project, run_id, branch, workflow, status, event, sha, created_at, updated_at, duration_s, fork) values (?, 1, 'patch-1', 'gates', 'in_progress', 'pull_request', 'abc', ?, ?, 60, ?)").run(p, now, now, fork);
    const result = scanCi(db, p, now, thresholds().ciIdleMinutes); db.close();
    return result;
  };
  assert.equal(due(0), 'read', 'an active run of the repository makes the project busy');
  assert.equal(due(1), 'not due');
  assert.equal(due(null), 'not due');
});
