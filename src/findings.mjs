// The findings that need no model. Each one has a key; a finding whose condition is false in a scan closes by
// itself, because the fix is made at the source and not here (spec principle 1).
import path from 'node:path';
import { usualSeconds, isDefaultBranchRun } from './ci.mjs';
import { heldPr, mergedPr } from './runner.mjs';
import { cardNow } from './hermes.mjs';
import { sizeBefore } from './context.mjs';
import { NOTE } from './requests.mjs';
import { REPO } from './paths.mjs';
import os from 'node:os';

// The folder of the control plane, with "~" for the home folder (the fix of a finding names its command).
const CONTROL = REPO.startsWith(os.homedir() + path.sep) ? `~${REPO.slice(os.homedir().length)}` : REPO;

// The waits of a Hermes card that are not a merge (waitOf in src/hermes.mjs).
const CARD_WAITS = { question: 'waits for your answer', capability: 'is blocked: it needs something that only you can do', transient: 'is blocked by a fault that can pass', gave_up: 'is blocked: its runs failed and Hermes stopped trying' };
const RED = ['failure', 'timed_out', 'startup_failure'];
const minutes = (s) => (s < 600 ? Math.round(s / 6) / 10 : Math.round(s / 60)); // one decimal below 10 minutes

export function makeFindings(db, now, limits, backlogs, scanInfo = { errors: [], ms: 0 }) {
  const out = []; const add = (project, category, severity, key, title, evidence, fix) => out.push({ key: `${project}|${key}`, project, category, severity, title, evidence, fix });
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  for (const p of all('select * from projects')) {
    const name = p.name; const P = p.path;
    const activeHere = all("select id from sessions where project = ? and ended_at is null and last_at > ?", P, new Date(Date.parse(now) - limits.sessionActiveMinutes * 60000).toISOString()).length
      + all("select name from workstreams where project = ? and ended_at is null and stage != 'lost'", P).length;
    // Repository
    for (const w of all('select * from workstreams where project = ? and worktree_left = 1', P))
      add(P, 'repo', 'cleanup', `worktree-left:${w.worktree}`, `Worktree left behind after ${w.item}`, `${w.worktree} (result: ${w.result})`, `In ${name}: look at the worktree, commit or discard its changes, then run "git worktree remove".`);
    const liveWt = new Set(all("select worktree from workstreams where project = ? and ended_at is null and stage != 'lost'", P).map((w) => w.worktree));
    const stray = all('select * from worktrees where project = ? and is_main = 0', P).filter((w) => !liveWt.has(w.path) && !all('select 1 from workstreams where project = ? and worktree = ?', P, w.path).length);
    // A worktree is in use when a session works in it now, or when its branch got a commit in the last day. A worktree
    // with no branch (a session made it to compare two states) has no commit time: it is in use while the project has active work.
    const dayAgo = Date.parse(now) - 86400000; const activeSince = new Date(Date.parse(now) - limits.sessionActiveMinutes * 60000).toISOString();
    const idle = stray.filter((w) => !all('select 1 from sessions where lower(cwd) = lower(?) and ended_at is null and last_at > ?', w.path, activeSince).length
      && (w.branch ? !(Date.parse(all('select last_commit_at at from branches where project = ? and name = ?', P, w.branch)[0]?.at) > dayAgo) : !activeHere));
    if (idle.length) add(P, 'repo', 'cleanup', 'worktrees-stray', `${idle.length} worktree(s) with no active work`, idle.slice(0, 8).map((w) => `${w.path} (${w.branch || 'no branch'}${w.dirty_count ? `, ${w.dirty_count} changed file(s)` : ''})`).join('\n'), `In ${name}: for each worktree, merge or discard its work, then remove it.`);
    // A branch that is checked out, in the main folder or in a worktree, is in use: a session or a runner works on it. It is not a branch to delete.
    const merged = all('select name from branches where project = ? and merged = 1 and worktree is null', P);
    if (merged.length) add(P, 'repo', 'cleanup', 'branches-merged', `${merged.length} merged branch(es) not deleted`, merged.slice(0, 12).map((b) => b.name).join(', '), `In ${name}: delete the merged branches.`);
    const gone = all('select name from branches where project = ? and upstream_gone = 1 and merged = 0 and worktree is null', P);
    if (gone.length) add(P, 'repo', 'cleanup', 'branches-gone', `${gone.length} branch(es) whose remote branch is gone`, gone.slice(0, 12).map((b) => b.name).join(', '), `In ${name}: check that each one was merged (a squash merge hides it), then delete it.`);
    if (p.unpushed_count > 0 && p.remote && !activeHere) add(P, 'repo', 'cleanup', 'unpushed', `${p.unpushed_count} commit(s) on no remote`, `Local branches of ${name} hold commits that GitHub does not have.`, `In ${name}: push the branches that must stay, and delete the rest.`);
    if (!p.remote) add(P, 'repo', 'cleanup', 'no-remote', 'No remote: this repository has no backup', P, `Decide if ${name} gets a private GitHub repository.`);
    if (p.dirty_count > 0 && !activeHere) add(P, 'repo', 'cleanup', 'dirty', `${p.dirty_count} changed file(s) in the main folder with no active session`, `Branch ${p.head_branch}`, `In ${name}: commit the changes on a branch, or discard them.`);
    // CI
    const newest = {};
    for (const r of all('select * from ci_runs where project = ? order by created_at desc', P)) {
      // A fork run (or a row of an older store, with null) makes no finding, and cannot hide a run of the repository.
      if (r.fork !== 0) continue;
      // A run with the name of the default branch that is not a run of it (a fork can name its branch "main"): skip it.
      if (r.branch === p.default_branch && !isDefaultBranchRun(r, p.default_branch)) continue;
      const k = `${r.workflow}|${r.branch}`; if (newest[k]) continue; newest[k] = r;
      if (r.status === 'completed' && RED.includes(r.conclusion) && r.branch === p.default_branch) {
        // A scheduled run can be days old. The finding says how old its evidence is, and if the branch moved since.
        const commits = all('select sha from commits where project = ? order by at desc', P).map((c) => c.sha);
        const behind = commits.indexOf(r.sha); const days = Math.floor((Date.parse(now) - Date.parse(r.created_at)) / 86400000);
        // The scan does not fetch. A commit that the local copy does not have is a new one on GitHub when the run is
        // young, and an old one (more than 50 commits back) when the run is old.
        const stale = commits.length > 0 && (behind > 0 || (behind < 0 && days >= 2));
        const age = `${days ? `${days} day(s) old` : 'from today'}${stale ? `; ${r.branch} has ${behind > 0 ? behind : 'more than 50'} newer commit(s), so no run tested the current commit` : ''}`;
        add(P, 'ci', 'blocking', `ci-red:${r.workflow}`, stale ? `${r.workflow} was red on ${r.branch} at its last run (${age.split(';')[0]})` : `${r.workflow} is red on ${r.branch}`,
          `Run ${r.run_id} (${r.event}), commit ${String(r.sha).slice(0, 7)}${r.failed_job ? `, failed job: ${r.failed_job}` : ''}\nThe evidence is ${age}.`,
          stale ? `In ${name}: start ${r.workflow} by hand on ${r.branch} to get a result for the current commit, then fix or revert what is red.` : `In ${name}: read the failed job of run ${r.run_id} and fix or revert.`);
      }
      // A run that can hang: it is active for more than the factor times its usual time, and for more than the floor.
      // A workflow with no usual time yet (fewer than 3 green runs) has one fixed limit.
      if (r.status !== 'completed') {
        const usual = usualSeconds(db, P, r.workflow);
        const limit = usual ? Math.max(usual * limits.ciHungFactor, limits.ciHungFloorMinutes * 60) : limits.ciHungNoHistoryMinutes * 60;
        if (r.duration_s > limit)
          add(P, 'ci', 'cleanup', `ci-slow:${r.run_id}`, `${r.workflow} runs for ${Math.round(r.duration_s / 60)} min; ${usual ? `the usual time is ${minutes(usual)} min` : 'it has no usual time yet'}`, `Run ${r.run_id} on ${r.branch}${r.current_job ? `, job: ${r.current_job}` : ''}`, `In ${name}: look at run ${r.run_id}; cancel it if it hangs.`);
      }
    }
    // A workflow that is slow each time: the usual time of its green runs on pull requests is above the target.
    for (const { workflow } of all("select distinct workflow from ci_runs where project = ? and event = 'pull_request' and fork = 0", P)) {
      const usual = usualSeconds(db, P, workflow, 'pull_request');
      if (usual > limits.ciPrSlowMinutes * 60)
        add(P, 'ci', 'cleanup', `ci-pr-slow:${workflow}`, `${workflow} takes about ${minutes(usual)} min on a pull request; the target is ${limits.ciPrSlowMinutes} min`, `The median of its last green runs on pull requests is ${minutes(usual)} min.`,
          `In ${name}: make the check of a pull request shorter. Run only what the changed paths need, and move a slow suite to a schedule.`);
    }
    // Harness: the runner
    for (const w of all('select * from workstreams where project = ? and blocked = 1', P).filter((w) => all("select 1 from queue_items where project = ? and id = ? and status = 'blocked'", P, w.item).length))
      add(P, 'harness', 'blocking', `blocked:${w.item}`, `Runner item ${w.item} waits for a decision`, `${w.title || ''}\nThe question is in ${w.blocker_file}`, `Open ${name} in Claude Code and type /runner: the session asks you the question.`);
    for (const q of all("select * from queue_items where project = ? and status = 'blocked'", P).filter((q) => !out.some((f) => f.key === `${P}|blocked:${q.id}`)))
      add(P, 'harness', 'blocking', `blocked:${q.id}`, `Runner item ${q.id} is blocked`, `${q.title}\nThe entry is in ${path.join(P, '.runner', 'BLOCKED.md')}`, `Open ${name} in Claude Code and type /runner.`);
    // A change that waits for the user's merge needs the user, as a blocked item does. A held change does not, and a merged one does not.
    // Only the mark [waiting] counts: an item at [ci] waits for the runner, and a [held] item waits for nothing.
    for (const q of all("select * from queue_items where project = ? and status = 'waiting'", P).filter((q) => !heldPr(db, P, q.id) && !mergedPr(db, P, q.id))) {
      const w = all('select * from workstreams where project = ? and item = ? order by started_at desc limit 1', P, q.id)[0];
      add(P, 'harness', 'blocking', `waiting-merge:${q.id}`, `Runner item ${q.id} waits for your merge`, `${q.title}${w?.branch ? `\nBranch ${w.branch}, ${w.commits || 0} commit(s), ${w.pushed ? 'pushed' : 'not pushed'}` : ''}`, `In ${name}: look at the change and merge it, or open the project in Claude Code and say what must change.`);
    }
    for (const w of all("select * from workstreams where project = ? and stage = 'lost'", P))
      add(P, 'harness', 'cleanup', `lost:${w.name}`, `Runner session of ${w.item} ended with no result`, `Its process is gone and its record has no end. Log: ${w.name}`, `In ${name}: read the log of the session in .runner/logs/.`);
    // A session that ended with no end event (a crash, a restart) must not wait for ever: 12 hours is the limit.
    for (const s of all("select * from sessions where project = ? and source = 'claude' and waiting is not null and ended_at is null and last_at > ?", P, new Date(Date.parse(now) - 12 * 3600000).toISOString()))
      add(P, 'harness', 'blocking', `waiting:${s.id}`, s.waiting === 'permission_prompt' ? 'A session waits for a permission' : 'A session waits for you', `Session ${s.id.slice(0, 8)} (${s.kind}), since its last event at ${s.last_at}`, `Open the session of ${name} in Claude Code.`);
    // Backlog
    const b = backlogs.get(P);
    if (b?.unreadable) add(P, 'backlog', 'cleanup', 'backlog-format', `The backlog has a format that the control plane cannot read`, b.unreadable, `In ${name}: give each item an id, as in "- **B1. Title.** text".`);
    // Backlog requests from the page that no session wrote into the file (docs/specs/backlog-requests.md, section 4). No text of a request.
    const waiting = all("select created_at from backlog_requests where project = ? and state = 'open' and created_at < ? order by created_at", P, new Date(Date.parse(now) - limits.backlogRequestHours * 3600000).toISOString());
    if (waiting.length) add(P, 'backlog', 'cleanup', 'backlog-requests', `${waiting.length} backlog request${waiting.length === 1 ? ' waits' : 's wait'} for a session`, `The oldest is from ${waiting[0].created_at}. The page keeps each request in the store; only a session changes the backlog file.`,
      `In the folder of ${name}: run "${CONTROL}/bin/control requests". Write each request into the backlog file in the format of the file, and open the pull request of the project. Then run "${CONTROL}/bin/control requests done <id>" for each request that you wrote, or "reject <id>" for one that does not fit (the item is gone, or the text does not fit). ${NOTE}`);
  }
  // Hermes, the second source (docs/specs/hermes-source.md, sections 9 and 10). A card or a chat in no project is "global".
  // The tables are empty while the switch is off. No text of a question: the store does not have it.
  for (const c of all('select * from hermes_cards order by board, id')) {
    const { wait, lost } = cardNow(db, c); const key = `hermes-${c.board}-${c.id}`; const where = c.project || 'global';
    const evidence = `${c.title}\nBoard ${c.board}`; const open = `In Hermes: open card ${c.id} on the board "${c.board}"`;
    if (wait === 'merge') add(where, 'harness', 'blocking', `waiting-merge:${key}`, `Hermes card ${c.id} waits for your merge`, `${evidence}\n${c.pr ? `Pull request #${c.pr}` : 'Approved, with no pull request: the work is on a local branch'}`, `${open}, look at the change, then merge it or say what must change.`);
    else if (wait) add(where, 'harness', 'blocking', `blocked:${key}`, `Hermes card ${c.id} ${CARD_WAITS[wait]}`, evidence, wait === 'question' ? `${open} and answer its question.` : `${open}, read why it stopped, and unblock it when the cause is gone.`);
    if (lost) add(where, 'harness', 'cleanup', `lost:${key}`, `Hermes card ${c.id} stopped without a word`, `${evidence}\nThe board says that it runs, but its process is gone.`, `${open} and read the log of its last run.`);
  }
  for (const s of all("select * from sessions where source = 'hermes' and waiting is not null and ended_at is null"))
    add(s.project || 'global', 'harness', 'blocking', `waiting:${s.id}`, `A Hermes session waits for ${s.waiting === 'approval' ? 'an approval' : s.waiting === 'sudo' ? 'a password' : 'your answer'}`, `Session ${s.id.slice(0, 40)} (${s.entrypoint || s.kind})`, 'Open that session in Hermes and answer it there.');
  // The control plane itself: a scan with an error, or a scan that is near its limit of 30 seconds.
  if (scanInfo.errors.length) add('global', 'harness', 'cleanup', 'scan-errors', `The scan of the control plane had ${scanInfo.errors.length} error(s)`, scanInfo.errors.slice(0, 6).join('\n'), 'In the folder of the control plane: run "bin/control scan" and read the errors. A source with an error keeps its old data.');
  if (scanInfo.ms > limits.scanSlowSeconds * 1000) add('global', 'harness', 'cleanup', 'scan-slow', `The scan of the control plane took ${Math.round(scanInfo.ms / 1000)} seconds; its limit is 30`, 'The dashboard shows the longest steps on the scan time in the header.', 'In the folder of the control plane: find the slow step with "bin/control status".');
  // The plan limits come from the dashboard server each 10 minutes. Old numbers mean that the read does not work.
  // With the switch "planLimits" off, the server does not read them: old or no numbers are then no finding.
  const limitAge = limits.planLimits === true ? all('select max(seen_at) at from limits')[0]?.at : null;
  if (limitAge && Date.parse(now) - Date.parse(limitAge) > limits.limitsStaleMinutes * 60000) add('global', 'harness', 'cleanup', 'limits-stale', `The plan limits are ${Math.round((Date.parse(now) - Date.parse(limitAge)) / 3600000)} hour(s) old`, 'The dashboard server reads them from Anthropic with the sign-in token of Claude Code. Its log (~/Library/Application Support/claude-control/ca.grunertlabs.claude-control.serve.log) says "plan limits: no token", "token too old", "refused" or "failed".', 'Open Claude Code one time, so that it renews its sign-in. If the log says "token too old", the token has no end time and is older than its limit (planLimitsTokenHours, 24 hours by default): sign in to Claude Code again, or set planLimits to false. If the log says "failed" for a long time, Anthropic changed the address: see src/usage.mjs.');
  // A store that never got the plan limits: the oldest sample tells how long the scan runs.
  const scanSince = all('select min(at) at from samples')[0]?.at;
  if (limits.planLimits === true && !limitAge && scanSince && Date.parse(now) - Date.parse(scanSince) > limits.limitsStaleMinutes * 60000) add('global', 'harness', 'cleanup', 'limits-none', 'The plan limits never came', `The scan runs since ${scanSince}, and the store has no plan limits. The dashboard server reads them from Anthropic with the sign-in token of Claude Code. Its log (~/Library/Application Support/claude-control/ca.grunertlabs.claude-control.serve.log) says "plan limits: no token", "refused" or "failed".`, 'Make sure that the dashboard server runs, then open Claude Code one time, so that it renews its sign-in. If the log says "failed" for a long time, Anthropic changed the address: see src/usage.mjs.');
  // Instructions: sizes
  for (const f of db.prepare('select * from context_files').all()) {
    const where = f.project === 'global' ? 'Global' : path.basename(f.project);
    if (f.kind === 'claude_md' && f.lines > limits.claudeMdLines) add(f.project, 'instructions', 'cleanup', `size:${f.path}`, `${where} ${f.path} has ${f.lines} lines; the guide is ${limits.claudeMdLines}`, `${f.lines} lines and ${f.bytes} bytes, with its imports`, 'Move detail to a skill or a rule file that loads on demand.');
    if (f.kind === 'memory' && (f.lines > limits.memoryMdLines || f.bytes > limits.memoryMdBytes)) add(f.project, 'instructions', 'cleanup', `size:${f.path}`, `${where} MEMORY.md has ${f.lines} lines; lines after ${limits.memoryMdLines} do not load`, `${f.lines} lines and ${f.bytes} bytes`, 'Ask Claude to consolidate the memory of this project.');
    // The memory and the user profile of Hermes have a limit in characters: above it, Hermes saves nothing new (docs/specs/hermes-source.md, section 11).
    if (f.char_limit) {
      const what = f.kind === 'hermes_user' ? 'user profile' : 'memory'; const profile = /\/profiles\/([^/]+)\//.exec(f.path)?.[1];
      if (100 * f.chars >= limits.hermesMemoryPct * f.char_limit) add(f.project, 'instructions', 'cleanup', `hermes-memory:${f.path}`, `Hermes ${what}${profile ? ` of the profile ${profile}` : ''} is ${Math.floor(100 * f.chars / f.char_limit)}% full: ${f.chars} of ${f.char_limit} characters`,
        `${f.path} has ${f.chars} characters; the limit of Hermes is ${f.char_limit}.`, `In Hermes: ask it to shorten its ${what}, and to remove what is old or written in another place.`);
      continue;
    }
    // Growth: an instruction file or a decision log that became much longer in some days, whatever its size is.
    const old = sizeBefore(db, f, now, limits.growthDays); const more = old ? f.lines - old.lines : 0;
    if (more > limits.growthLines && 100 * more > limits.growthPct * old.lines) add(f.project, 'instructions', 'cleanup', `growth:${f.path}`, `${where} ${f.path} grew by ${more} lines since ${old.day}`,
      `${old.lines} lines on ${old.day}, ${f.lines} lines now (${Math.round(100 * more / old.lines)}% more). The limit is ${limits.growthLines} lines and ${limits.growthPct}% in ${limits.growthDays} days.`, 'Read what is new in it. Remove what is said two times, and move detail or old entries to a file that loads on demand.');
  }
  return out;
}

// The open findings that the audit step of the scan owns (src/audit.mjs). When that step fails, the scan gives them
// again as they are: a blocking finding that closed and opened again would give a second notification, and its claim would go.
const AUDIT_KINDS = ['dead-paths:', 'env-not-ignored:', 'audit-session:'];
export function openAuditFindings(db) {
  return db.prepare('select key, project, category, severity, title, evidence, fix from findings where closed_at is null').all()
    .filter((f) => AUDIT_KINDS.some((k) => f.key.slice(f.key.indexOf('|') + 1).startsWith(k))).map((f) => ({ ...f }));
}

// Write the findings of this scan: a new one opens, a known one stays with its first time, the others close.
// It gives the findings to notify: new ones and closed ones that open again, except a shelved one, and each open
// one whose shelve ended in this scan.
export function saveFindings(db, now, found) {
  const keys = new Set(); const opened = [];
  for (const f of found) {
    keys.add(f.key);
    const old = db.prepare('select closed_at from findings where key = ?').get(f.key);
    if (!old || old.closed_at) opened.push(f);
    db.prepare(`insert into findings (key, project, category, severity, title, evidence, fix, first_seen, last_seen) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(key) do update set severity = excluded.severity, title = excluded.title, evidence = excluded.evidence, fix = excluded.fix, last_seen = excluded.last_seen,
      first_seen = case when findings.closed_at is null then findings.first_seen else excluded.first_seen end, closed_at = null`)
      .run(f.key, f.project, f.category, f.severity, f.title, f.evidence, f.fix, now, now);
  }
  for (const row of db.prepare('select id, key from findings where closed_at is null').all()) if (!keys.has(row.key)) {
    db.prepare('update findings set closed_at = ? where key = ?').run(now, row.key);
    db.prepare('delete from claims where finding_id = ?').run(row.id); // a finding that opens again later is not in work
    // A finding that opens again later is new to the user: its "seen" goes. Its shelve stays (docs/specs/finding-ack-shelve.md, section 3).
    db.prepare('update finding_marks set seen_at = null where finding_id = ?').run(row.id);
  }
  db.prepare('delete from finding_marks where seen_at is null and shelved_until is null').run();
  // A finding that is shelved gives no notification. At the end of the 7 days, a finding that is still open gives one
  // (notifyNew keeps only the blocking ones), and its mark goes.
  const shelved = new Set(db.prepare('select f.key from finding_marks m join findings f on f.id = m.finding_id where m.shelved_until > ?').all(now).map((r) => r.key));
  const ended = db.prepare('select m.finding_id, f.key, f.project, f.category, f.severity, f.title, f.closed_at from finding_marks m join findings f on f.id = m.finding_id where m.shelved_until <= ?').all(now);
  const out = opened.filter((f) => !shelved.has(f.key));
  for (const f of ended) {
    if (!f.closed_at && !out.some((o) => o.key === f.key)) out.push({ key: f.key, project: f.project, category: f.category, severity: f.severity, title: f.title });
    db.prepare('delete from finding_marks where finding_id = ?').run(f.finding_id);
  }
  return out;
}
