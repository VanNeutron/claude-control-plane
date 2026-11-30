import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb, getMeta } from './db.mjs';
import { scan } from './scan.mjs';
import { GIT_SAFE } from './git.mjs';
import { isDefaultBranchRun } from './ci.mjs';

const [cmd, flag] = process.argv.slice(2);
// The project of the folder of the moment: only a project that the scan knows. The main folder of the repository comes
// from git, so each worktree of a project works, whatever the name of its folder.
function projectHere(db) {
  const git = (...a) => { try { return execFileSync('git', [...GIT_SAFE, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir'); const top = git('rev-parse', '--show-toplevel');
  const known = (dir) => dir && db.prepare('select path from projects where path = ?').get(dir)?.path;
  return known(common && path.dirname(common)) || known(top) || (top && db.prepare('select project from worktrees where path = ?').get(top)?.project);
}
if (cmd === 'scan') {
  const r = scan();
  // --quiet (the background job): a line only for an error, so the log stays small.
  if (flag !== '--quiet' || (r.errors && r.errors.length)) console.log(`${new Date().toISOString()} ${r.skipped ? `skipped: ${r.skipped}` : `scan of ${r.projects} project(s) in ${r.ms} ms${r.errors.length ? `; errors: ${r.errors.join(' | ')}` : ''}`}`);
} else if (cmd === 'status') {
  const db = openDb(); const all = (sql, ...a) => db.prepare(sql).all(...a);
  const last = JSON.parse(getMeta(db, 'last_scan') || 'null');
  console.log(last ? `Last scan: ${last.at} (${last.ms} ms, ${last.projects} projects${last.errors.length ? `, ${last.errors.length} error(s): ${last.errors.join(' | ')}` : ''})` : 'No scan yet.');
  if (last?.steps?.length) console.log(`Longest steps: ${last.steps.map(([n, ms]) => `${n} ${ms} ms`).join(', ')}`);
  const s = all('select * from samples order by at desc limit 1')[0];
  if (s) console.log(`Machine: CPU ${s.cpu_pct} %, memory ${s.mem_used_gb} of ${s.mem_total_gb} GB, runners ${s.runner_rss_gb} GB`);
  const open = all('select * from findings where closed_at is null');
  console.log(`\nNeeds you: ${open.filter((f) => f.severity === 'blocking').length} blocking, ${open.filter((f) => f.severity === 'cleanup').length} worth a look\n`);
  for (const p of all('select * from projects order by name')) {
    const act = all('select * from sessions where project = ? and ended_at is null and last_at > ?', p.path, new Date(Date.now() - 30 * 60000).toISOString());
    const ws = all('select * from workstreams where project = ? and ended_at is null', p.path);
    const f = open.filter((x) => x.project === p.path);
    const q = all("select status, count(*) n from queue_items where project = ? group by status", p.path).map((r) => `${r.n} ${r.status}`).join(', ');
    console.log(`${p.name.padEnd(28)} ${p.head_branch || '-'}${p.dirty_count ? ` (${p.dirty_count} changed)` : ''} | sessions ${act.length} | runners ${ws.length}${q ? ` | queue ${q}` : ''} | findings ${f.filter((x) => x.severity === 'blocking').length}/${f.length}`);
    for (const w of ws) console.log(`    runner ${w.item}: ${w.stage}, ${w.model}, ${w.commits ?? 0} commit(s), peak ${w.peak_rss_gb ?? '?'} GB, ${w.branch || 'no branch'}`);
    for (const x of act) console.log(`    session ${x.id.slice(0, 8)} (${x.kind}): ${x.model || '?'}, context ${x.context_tokens} tokens, ${x.compactions} compaction(s), last ${x.last_at}${x.waiting ? `, WAITS: ${x.waiting}` : ''}`);
    // A run with the name of the default branch that is not a run of it (a fork) is not listed.
    for (const r of all("select * from ci_runs where project = ? and status != 'completed' and fork = 0", p.path).filter((x) => x.branch !== p.default_branch || isDefaultBranchRun(x, p.default_branch))) console.log(`    CI ${r.workflow} on ${r.branch}: ${r.status}${r.current_job ? ` (${r.current_job})` : ''}, ${Math.round(r.duration_s / 60)} min`);
  }
  console.log('');
  for (const f of open.sort((a, b) => (a.severity < b.severity ? -1 : 1))) console.log(`[${f.severity}] ${f.project === 'global' ? 'global' : path.basename(f.project)} · ${f.category}: ${f.title}`);
  db.close();
} else if (cmd === 'claim') {
  // A session says that it works on findings: bin/control claim F-12 [F-13 ...] [--pr 582]. The dashboard then shows each finding as "in work".
  const args = process.argv.slice(3); const prAt = args.indexOf('--pr'); const pr = prAt >= 0 ? Number(args[prAt + 1]) : null;
  const ids = (prAt >= 0 ? [...args.slice(0, prAt), ...args.slice(prAt + 2)] : args);
  const db = openDb();
  // The store keeps the project of the claim, and only a project that the scan knows: not the folder of the moment.
  const project = projectHere(db);
  const fail = (text) => { console.log(text); process.exitCode = 1; };
  if (!ids.length || (prAt >= 0 && !(Number.isInteger(pr) && pr > 0))) fail('Use: bin/control claim F-12 [F-13 ...] [--pr 582]');
  else if (!project) fail('Run this command in the folder of a project that the control plane monitors, or in a worktree of it.');
  else for (const text of ids) {
    const id = Number(String(text).replace(/^F-/i, '')); const f = Number.isInteger(id) && id > 0 && db.prepare('select id, title, closed_at from findings where id = ?').get(id);
    if (!f) fail(`No finding ${text}. Use the id from the text that the dashboard copied, for example F-12. Nothing is claimed for it.`);
    else if (f.closed_at) fail(`Finding F-${id} is closed: its condition is not true any more. Nothing to claim.`);
    else {
      db.prepare('insert into claims (finding_id, root, pr, at) values (?, ?, ?, ?) on conflict(finding_id) do update set root = excluded.root, pr = coalesce(excluded.pr, claims.pr), at = excluded.at, session_id = null')
        .run(id, project, pr, new Date().toISOString());
      console.log(`Claimed F-${id}: ${f.title}${pr ? ` (pull request ${pr})` : ''}. The dashboard shows it as in work. ${pr ? '' : `When you open a pull request, run: bin/control claim F-${id} --pr <number>.`}`);
    }
  }
  db.close();
} else if (cmd === 'requests') {
  // The backlog requests from the page (docs/specs/backlog-requests.md, section 4): bin/control requests [project],
  // bin/control requests done <id>..., bin/control requests reject <id>... A session writes them into the backlog file.
  const { NOTE, openRequests, closeRequests } = await import('./requests.mjs');
  const db = openDb(); const close = flag === 'done' ? 'done' : flag === 'reject' ? 'rejected' : null;
  const project = !close && flag ? db.prepare('select path from projects where name = ?').get(flag)?.path : projectHere(db);
  if (!project) { console.log(!close && flag ? `No project ${flag}. Use the name that the dashboard shows.` : 'Run this command in the folder of a project that the control plane monitors, or in a worktree of it, or name the project.'); process.exitCode = 1; }
  else if (close) {
    const ids = process.argv.slice(4);
    if (!ids.length) { console.log(`Use: bin/control requests ${flag} <id> [<id> ...]`); process.exitCode = 1; }
    for (const [ok, text] of closeRequests(db, project, ids, close, new Date().toISOString())) { console.log(text); if (!ok) process.exitCode = 1; }
  } else console.log(`${NOTE}\n\n${JSON.stringify(openRequests(db, project), null, 2)}`);
  db.close();
} else if (cmd === 'brief') {
  // bin/control brief [hours]: what happened and what waits for the user. Text on stdout; nothing is sent.
  const db = openDb(); console.log((await import('./brief.mjs')).buildBrief(db, { hours: Number(flag) > 0 ? Number(flag) : 12 })); db.close();
} else if (cmd === 'limits') {
  // A session writes the plan limits that it read with the tool of the desktop app. The next scan puts them into the store.
  const error = (await import('./limits.mjs')).writeLimits(process.argv.slice(3));
  if (error) { console.log(error); process.exitCode = 1; } else console.log('Written. The dashboard shows the limits after the next scan.');
} else if (cmd === 'audit') {
  // bin/control audit [project]: one audit run with a model for the project (or global), or for the one that is due.
  process.exitCode = await (await import('./audit-run.mjs')).auditCommand(flag);
} else if (cmd === 'demo') {
  // bin/control demo [port]: the dashboard with made-up data from a temporary store (src/demo.mjs).
  process.exitCode = await (await import('./demo.mjs')).demoCommand(flag);
} else if (cmd === 'serve') {
  (await import('./server.mjs')).serve();
} else console.log('Use: bin/control scan | status | brief [hours] | limits name=percent ... [--resets <time>] | serve | demo [port] | claim F-<id> [F-<id> ...] [--pr <number>] | requests [project] | requests done|reject <id> ... | audit [project]');
