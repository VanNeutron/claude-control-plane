// The findings for CI runs that take too long: one run that can hang, and a workflow that is slow each time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { machine, repo } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';

// One project with runs in the store. A run is [workflow, event, status, seconds].
function titles(runs) {
  const dirs = machine(); const p = repo(dirs, 'Shop');
  assert.deepEqual(scan({ ci: false }).errors, []);
  let db = openDb(); const at = (i) => new Date(Date.now() - (runs.length - i) * 60000).toISOString();
  runs.forEach(([workflow, event, status, seconds], i) => db.prepare('insert into ci_runs (project, run_id, branch, workflow, status, conclusion, event, sha, created_at, updated_at, duration_s, fork) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)')
    .run(p, i + 1, 'feature/x', workflow, status, status === 'completed' ? 'success' : null, event, 'abc', at(i), at(i), seconds));
  db.close(); assert.deepEqual(scan({ ci: false }).errors, []);
  db = openDb(); const t = db.prepare("select title from findings where category = 'ci' and closed_at is null order by title").all().map((f) => f.title); db.close();
  return t;
}
const green = (workflow, event, seconds, n = 3) => Array.from({ length: n }, () => [workflow, event, 'completed', seconds]);

test('CI-1 an active run is a finding after 2 times its usual time, and not before 5 minutes', () => {
  assert.deepEqual(titles([...green('fast', 'push', 20), ['fast', 'push', 'in_progress', 290]]), [], 'a short workflow: 4 min 50 s is below the floor');
  assert.deepEqual(titles([...green('fast', 'push', 20), ['fast', 'push', 'in_progress', 310]]), ['fast runs for 5 min; the usual time is 0.3 min']);
  assert.deepEqual(titles([...green('long', 'push', 240), ['long', 'push', 'in_progress', 470]]), [], 'a long workflow: below 2 times its usual time');
  assert.deepEqual(titles([...green('long', 'push', 240), ['long', 'push', 'in_progress', 490]]), ['long runs for 8 min; the usual time is 4 min']);
  assert.deepEqual(titles([...green('long', 'push', 240), ['long', 'push', 'completed', 4000]]), [], 'a run that ended is not hung');
});

test('CI-2 a run of a workflow with fewer than 3 green runs is a finding after 20 minutes', () => {
  assert.deepEqual(titles([...green('new', 'push', 30, 2), ['new', 'push', 'in_progress', 1190]]), []);
  assert.deepEqual(titles([...green('new', 'push', 30, 2), ['new', 'push', 'in_progress', 1210]]), ['new runs for 20 min; it has no usual time yet']);
});

test('CI-3 a workflow whose usual time on pull requests is above 5 minutes is a finding; runs of other events do not count', () => {
  assert.deepEqual(titles(green('Gates', 'pull_request', 576)), ['Gates takes about 9.6 min on a pull request; the target is 5 min']);
  assert.deepEqual(titles(green('Gates', 'pull_request', 290)), [], 'below the target');
  assert.deepEqual(titles([...green('Browser tests', 'schedule', 950), ...green('Browser tests', 'push', 950)]), [], 'a slow suite on a schedule or a push is not a pull request check');
  assert.deepEqual(titles([...green('Gates', 'pull_request', 100), ...green('Gates', 'schedule', 950, 12)]), [], 'the slow scheduled runs of the same workflow do not count');
  assert.deepEqual(titles(green('Gates', 'pull_request', 576, 2)), [], 'fewer than 3 green runs: no usual time');
});
