// The demo: the dashboard with made-up data. It makes a new temporary folder, writes a store with the schema of
// src/db.mjs, and serves the dashboard from it. It never reads the projects folder, the keychain, GitHub or the
// real store, and it deletes only its own temporary folder.
//   bin/control demo [port]   (the default port is 4331; the port of the service, 4319, is refused)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

export const DEMO_PORT = 4331;
const HOME = '/Users/you/Projects';

// Point each path of the control plane into the folder `dir`, before a module reads a path. The local config of
// the demo turns the plan limits on: the numbers come from the store only, because the demo never starts the poller.
export function demoEnv(dir) {
  for (const d of ['data', 'Projects', 'claude']) fs.mkdirSync(path.join(dir, d), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'local.json'), JSON.stringify({ planLimits: true, neverOpen: [] }));
  Object.assign(process.env, { CONTROL_DATA_DIR: path.join(dir, 'data'), CONTROL_PROJECTS_DIR: path.join(dir, 'Projects'), CONTROL_CLAUDE_DIR: path.join(dir, 'claude'),
    CONTROL_GH_BIN: '/usr/bin/false', CONTROL_CLAUDE_BIN: '/usr/bin/false', CONTROL_LOCAL_CONFIG: path.join(dir, 'local.json') });
}

// Fill the store `db` with the made-up state of a Mac with 8 projects. All times are relative to `now` (milliseconds).
export function fillDemo(db, insert, now = Date.now()) {
  const at = (min) => new Date(now - min * 60000).toISOString();
  const P = (name) => `${HOME}/${name}`;
  const projects = [
    ['Shop', 'example/shop'], ['Atlas', 'example/atlas'], ['Harbor', 'example/harbor'], ['Ledger', 'example/ledger'],
    ['Field Notes', 'example/field-notes'], ['Kiosk', null], ['Relay', 'example/relay'], ['Docs Site', 'example/docs-site'],
  ];
  const subjects = { Shop: 'feat: show the delivery date on the order page', Atlas: 'fix: keep the map zoom after a reload', Harbor: 'chore: update the test data',
    Ledger: 'feat: export the month as CSV', 'Field Notes': 'docs: explain the sync', Kiosk: 'feat: large buttons for the touch screen', Relay: 'fix: retry a failed message', 'Docs Site': 'docs: new page for the setup' };
  const lastCommit = { Shop: 25, Atlas: 50, Harbor: 60 * 26, Ledger: 60 * 50, 'Field Notes': 60 * 24 * 4, Kiosk: 60 * 24 * 9, Relay: 60 * 7, 'Docs Site': 60 * 24 * 2 };
  projects.forEach(([name, repo], i) => {
    const p = P(name);
    insert(db, 'projects', { path: p, name, remote: repo ? `https://github.com/${repo}.git` : null, default_branch: 'main', head_branch: 'main',
      dirty_count: name === 'Ledger' ? 3 : 0, unpushed_count: name === 'Harbor' ? 2 : 0, has_ci: repo ? 1 : 0, scanned_at: at(0) });
    insert(db, 'commits', { project: p, sha: `${(i + 10).toString(16)}a1b2c3d4e5f6`, at: at(lastCommit[name]), subject: subjects[name] });
    insert(db, 'worktrees', { project: p, path: p, branch: 'main', dirty_count: 0, is_main: 1, is_runner: 0 });
    insert(db, 'context_files', { project: p, path: 'CLAUDE.md', kind: 'claude_md', lines: name === 'Shop' ? 142 : 40 + i * 9, bytes: 9000 });
    // The usual time of CI: five green runs of about 5 minutes on main.
    if (repo) for (let k = 0; k < 5; k++) insert(db, 'ci_runs', { fork: 0, project: p, run_id: 1000 * (i + 1) + k, branch: 'main', workflow: 'gates', status: 'completed', conclusion: 'success', event: 'push',
      sha: `${(i + 10).toString(16)}a1b2c3d4e5f6`, created_at: at(lastCommit[name] + 30 * k), updated_at: at(lastCommit[name] + 30 * k - 5), duration_s: 280 + 10 * k });
  });
  const shop = P('Shop'); const atlas = P('Atlas');
  insert(db, 'context_files', { project: shop, path: 'web/CLAUDE.md', kind: 'claude_md', lines: 236, bytes: 15800 });
  insert(db, 'context_files', { project: shop, path: 'MEMORY.md', kind: 'memory', lines: 31, bytes: 2900 });
  insert(db, 'context_files', { project: 'global', path: '~/.claude/CLAUDE.md', kind: 'claude_md', lines: 96, bytes: 6100 });
  insert(db, 'context_files', { project: 'global', path: '~/.claude/rules/style.md', kind: 'rule', lines: 24, bytes: 1300 });
  for (const b of ['feature/36-coupons', 'fix/37-tax-rounding']) insert(db, 'branches', { project: shop, name: b, merged: 1, upstream_gone: 0, has_upstream: 1, worktree: null, last_commit_at: at(60 * 30) });
  insert(db, 'branches', { project: shop, name: 'main', merged: 0, upstream_gone: 0, has_upstream: 1, worktree: shop, last_commit_at: at(25) });

  // Shop: the runner with three workstreams, at three stages.
  insert(db, 'runners', { project: shop, state: 'running', reason: null, pid: 1, active: 1, runs: 3, sessions: 3, memory_gb: 3.1, at: at(0) });
  const wt = (item) => `${HOME}/.worktrees/Shop/runner-${item}`;
  const ws = (row) => insert(db, 'workstreams', { project: shop, run: 1, model: 'claude-opus-5-5', pid: 1, cost_usd: null, blocked: 0, blocker_file: null, worktree_left: 0, ...row });
  ws({ name: 'run-41', item: '41-address', title: 'Address lookup on the checkout page', backlog: '41', branch: 'feature/41-address', worktree: wt('41-address'),
    stage: 'building', commits: 2, pushed: 0, peak_rss_gb: 1.6, started_at: at(96), ended_at: null, result: null, last_tool: 'Edit' });
  ws({ name: 'run-42', item: '42-export', title: 'Export the order list as CSV', backlog: '42', branch: 'feature/42-export', worktree: wt('42-export'),
    stage: 'ci', commits: 4, pushed: 1, peak_rss_gb: 1.5, started_at: at(64), ended_at: null, result: null, last_tool: 'Bash' });
  ws({ name: 'run-40', item: '40-pay', title: 'Pay by invoice for business customers', backlog: '40', branch: 'feature/40-pay', worktree: wt('40-pay'),
    stage: 'waiting', commits: 6, pushed: 1, peak_rss_gb: 1.9, started_at: at(150), ended_at: at(22), result: 'waiting', last_tool: 'Bash' });
  // A held item: its session ended, and its draft pull request stays open on purpose.
  ws({ name: 'run-39', item: '39-labels', title: 'Print shipping labels (a draft for a later release)', backlog: '39', branch: 'feature/39-labels', worktree: wt('39-labels'),
    stage: 'held', commits: 3, pushed: 1, peak_rss_gb: 1.4, started_at: at(300), ended_at: at(200), result: 'held', last_tool: 'Bash' });
  insert(db, 'prs', { project: shop, number: 116, branch: 'feature/39-labels', state: 'OPEN', draft: 1, comments: 0, title: 'Print shipping labels', sha: 'a116a116a116', updated_at: at(200) });
  for (const [id, status, title] of [['39-labels', 'held', 'Print shipping labels (a draft for a later release)'], ['40-pay', 'waiting', 'Pay by invoice for business customers'], ['41-address', 'open', 'Address lookup on the checkout page'],
    ['42-export', 'open', 'Export the order list as CSV'], ['43-stock', 'open', 'Show the stock level on the product page'], ['44-search', 'open', 'Search by product number'],
    ['45-email', 'open', 'Plain text version of the order email']]) insert(db, 'queue_items', { project: shop, id, status, title, backlog: id.split('-')[0] });
  ['46 Gift cards at the checkout', '47 Dark mode for the admin pages', '48 Faster image upload'].forEach((t, i) => {
    const [id, ...words] = t.split(' ');
    insert(db, 'backlog_items', { project: shop, source: 'docs/backlog.md', id, title: words.join(' '), detail: `${words.join(' ')}. Done when: a test proves it.`, status: 'open', position: i });
  });
  // Backlog requests from the page (docs/specs/backlog-requests.md): a remove and a move that wait for a session, and a new item.
  insert(db, 'backlog_requests', { project: shop, kind: 'remove', item_id: '47', created_at: at(90), state: 'open' });
  insert(db, 'backlog_requests', { project: shop, kind: 'move', item_id: '48', before_id: '46', created_at: at(40), state: 'open' });
  insert(db, 'backlog_requests', { project: shop, kind: 'add', title: 'Coupons for returning customers', detail: 'A code at the checkout. Done when: a test proves the price.', created_at: at(20), state: 'open' });
  // The CI run of the workstream in CI: 3 minutes, the usual time is about 5.
  insert(db, 'ci_runs', { fork: 0, project: shop, run_id: 9042, branch: 'feature/42-export', workflow: 'gates', status: 'in_progress', conclusion: null, event: 'pull_request',
    sha: 'c42c42c42c42', created_at: at(3), updated_at: at(0), duration_s: 185, current_job: 'tests', failed_job: null });
  // The runner session of that workstream, with one reviewer subagent.
  insert(db, 'sessions', { id: 'r42a9c1e-runner', project: shop, cwd: wt('42-export'), kind: 'runner', entrypoint: 'sdk-cli', model: 'claude-opus-5-5', first_at: at(64), last_at: at(1), context_tokens: 61000 });
  insert(db, 'subagents', { id: 'agent-review-42', session_id: 'r42a9c1e-runner', type: 'reviewer', model: 'claude-opus-5-5', first_at: at(6), last_at: at(1), finished: 0,
    tokens: 48200, context_tokens: 52000, tool_calls: 23, last_tool: 'Read' });

  // Shop: the main session, open about 3 hours, 34 percent of a 1M window, one background command and one subagent.
  const main = '7f3d2b9a-main-0001';
  insert(db, 'sessions', { id: main, project: shop, cwd: shop, kind: 'main', entrypoint: 'claude-desktop', model: 'claude-fable-5-2', first_at: at(182), last_at: at(1),
    input_tokens: 210000, output_tokens: 48000, cache_creation_tokens: 52000, context_tokens: 340000, compactions: 1, last_tool: 'Bash', bg_open: JSON.stringify([['toolu_bg1', at(9)]]) });
  insert(db, 'subagents', { id: 'agent-explore-1', session_id: main, type: 'Explore', model: 'claude-sonnet-5', first_at: at(4), last_at: at(1), finished: 0,
    tokens: 22100, context_tokens: 31000, tool_calls: 14, last_tool: 'Grep' });
  // Two pull requests of the main session: one in CI, one green that waits for a review.
  insert(db, 'prs', { project: shop, number: 118, branch: 'fix/118-cart-total', state: 'OPEN', draft: 0, comments: 0, title: 'Round the cart total once', sha: 'a118a118a118',
    created_at: at(40), updated_at: at(2), merged_at: null });
  insert(db, 'ci_runs', { fork: 0, project: shop, run_id: 9118, branch: 'fix/118-cart-total', workflow: 'gates', status: 'in_progress', conclusion: null, event: 'pull_request',
    sha: 'a118a118a118', created_at: at(2), updated_at: at(0), duration_s: 120, current_job: 'build', failed_job: null });
  insert(db, 'prs', { project: shop, number: 117, branch: 'docs/117-setup', state: 'OPEN', draft: 0, comments: 0, title: 'Explain the local setup', sha: 'a117a117a117',
    created_at: at(95), updated_at: at(60), merged_at: null });
  insert(db, 'ci_runs', { fork: 0, project: shop, run_id: 9117, branch: 'docs/117-setup', workflow: 'gates', status: 'completed', conclusion: 'success', event: 'pull_request',
    sha: 'a117a117a117', created_at: at(70), updated_at: at(65), duration_s: 290, current_job: null, failed_job: null });
  for (const n of [117, 118]) insert(db, 'session_prs', { session_id: main, repo: 'example/shop', number: n, at: at(60) });

  // Atlas: one runner workstream (the third runner of the header), no main session.
  insert(db, 'runners', { project: atlas, state: 'running', reason: null, pid: 2, active: 1, runs: 1, sessions: 1, memory_gb: 1.2, at: at(0) });
  insert(db, 'workstreams', { project: atlas, name: 'run-12', item: '12-layers', title: 'Turn map layers on and off', backlog: '12', run: 1, branch: 'feature/12-layers',
    worktree: `${HOME}/.worktrees/Atlas/runner-12-layers`, model: 'claude-opus-5-5', pid: 2, stage: 'building', commits: 1, pushed: 0, peak_rss_gb: 1.2, started_at: at(15), last_tool: 'Write', blocked: 0, worktree_left: 0 });
  insert(db, 'queue_items', { project: atlas, id: '12-layers', status: 'open', title: 'Turn map layers on and off', backlog: '12' });

  // Findings: the change of Shop that waits for the merge, two clean-up items of Shop, and one clean-up item of three idle projects.
  const f = (project, key, category, severity, title, evidence, fix, min) => insert(db, 'findings', { key: `${project}|${key}`, project, category, severity, title, evidence, fix, first_seen: at(min), last_seen: at(0) });
  f(shop, 'waiting-merge:40-pay', 'harness', 'blocking', 'Runner item 40-pay waits for your merge', 'Pay by invoice for business customers\nBranch feature/40-pay, 6 commit(s), pushed', 'In Shop: look at the change and merge it, or open the project in Claude Code and say what must change.', 22);
  f(shop, 'size:web/CLAUDE.md', 'instructions', 'cleanup', 'Shop web/CLAUDE.md has 236 lines; the guide is 200', '236 lines and 15800 bytes, with its imports', 'Move detail to a skill or a rule file that loads on demand.', 60 * 26);
  f(shop, 'branches-merged', 'repo', 'cleanup', '2 merged branch(es) not deleted', 'feature/36-coupons, fix/37-tax-rounding', 'In Shop: delete the merged branches.', 60 * 30);
  f(P('Harbor'), 'unpushed', 'repo', 'cleanup', '2 commit(s) on no remote', 'Local branches of Harbor hold commits that GitHub does not have.', 'In Harbor: push the branches that must stay, and delete the rest.', 60 * 20);
  f(P('Ledger'), 'dirty', 'repo', 'cleanup', '3 changed file(s) in the main folder with no active session', 'Branch main', 'In Ledger: commit the changes on a branch, or discard them.', 60 * 48);
  f(P('Kiosk'), 'no-remote', 'repo', 'cleanup', 'No remote: this repository has no backup', `${HOME}/Kiosk`, 'Decide if Kiosk gets a private GitHub repository.', 60 * 24 * 8);

  // The marks of the user: one finding is seen, and one is shelved for 7 days.
  const idOf = (project, key) => db.prepare('select id from findings where key = ?').get(`${project}|${key}`).id;
  insert(db, 'finding_marks', { finding_id: idOf(P('Ledger'), 'dirty'), seen_at: at(30), shelved_until: null });
  insert(db, 'finding_marks', { finding_id: idOf(P('Kiosk'), 'no-remote'), seen_at: null, shelved_until: new Date(now + 5 * 86400000).toISOString() });

  // The plan limits (example values) and 30 minutes of machine samples that move.
  const reset = new Date(now + 3.2 * 86400000).toISOString();
  insert(db, 'limits', { name: 'seven_day', used_pct: 41, resets_at: reset, seen_at: at(4) });
  insert(db, 'limits', { name: 'seven_day_fable', used_pct: 58, resets_at: reset, seen_at: at(4) });
  for (let k = 60; k >= 0; k--) addSample(db, insert, now - k * 30000);
  touchScan(db, insert, now);
}

// One machine sample at time `t`. The curves move with the time.
export function addSample(db, insert, t) {
  const x = t / 30000;
  insert(db, 'samples', { at: new Date(t).toISOString(), cpu_pct: Math.round(10 * (34 + 14 * Math.sin(x / 4) + 7 * Math.sin(x / 1.3))) / 10,
    mem_used_gb: Math.round(100 * (10.4 + 0.6 * Math.sin(x / 9) + 0.15 * Math.sin(x / 2))) / 100, mem_total_gb: 16, runner_rss_gb: Math.round(10 * (4.3 + 0.2 * Math.sin(x / 6))) / 10 });
}
export const touchScan = (db, insert, now = Date.now()) => insert(db, 'meta', { key: 'last_scan', value: JSON.stringify({ at: new Date(now).toISOString(), ms: 3400, projects: 8, errors: [], steps: [['ci Shop', 820], ['transcripts', 610]] }) });

// bin/control demo [port]: make the folder, fill the store, serve it, and delete the folder at the end.
export async function demoCommand(portText) {
  const port = Number(portText) || DEMO_PORT;
  if (port === 4319) { console.log('Port 4319 is the port of the installed dashboard. Use another port, for example 4331.'); return 1; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'control-demo-')));
  const done = () => { fs.rmSync(dir, { recursive: true, force: true }); };
  demoEnv(dir);
  const { openDb, insert } = await import('./db.mjs'); const { handler } = await import('./server.mjs'); const { dbPath } = await import('./paths.mjs');
  const db = openDb(); fillDemo(db, insert);
  // The page wants a recent scan and a chart that moves: a new sample each 30 seconds.
  const timer = setInterval(() => { addSample(db, insert, Date.now()); touchScan(db, insert); }, 30000);
  const server = http.createServer(handler(port, dbPath()));
  const stop = () => { clearInterval(timer); server.close(); db.close(); done(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }).catch((e) => { done(); throw e; });
  console.log(`Demo with made-up data: http://127.0.0.1:${port}/ (Ctrl-C stops it and deletes ${dir})`);
  return 0;
}
