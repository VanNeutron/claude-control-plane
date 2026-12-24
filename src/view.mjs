// The state for the dashboard, made from the store. Read only: this file runs no command and reads no project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { usualSeconds, DEFAULT_BRANCH_SQL } from './ci.mjs';
import { REPO, projectsSetting } from './paths.mjs';
import { heldPr, mergedPr, openPr } from './runner.mjs';
import { cardNow } from './hermes.mjs';
import { backlogFileOf } from './requests.mjs';

const STAGES = ['queued', 'building', 'committed', 'ci', 'merged'];
const CATEGORIES = ['instructions', 'friction', 'backlog', 'harness', 'repo', 'cost', 'ci'];
// The stages of a change that a main session builds itself, by a pull request.
const CHANGE_STAGES = ['branch', 'pull request', 'ci', 'review', 'merged'];
// The window of a session is not in the store. A session above 200,000 tokens can only be one with the large window.
const fill = (tokens, limit) => (tokens ? Math.round(100 * tokens / (tokens > limit ? 1000000 : limit)) : 0);
// The one ladder of priorities (docs/hmi-style-guide.md): 1 = needs you now, 2 = needs you today (a change that waits
// for the merge), 3 = clean-up. It comes from the severity and the key; the store does not change.
export const priorityOf = (f) => (f.severity !== 'blocking' ? 3 : /\|waiting-merge:/.test(f.key) ? 2 : 1);
const tilde = (p) => (p.startsWith(`${os.homedir()}/`) ? `~/${path.relative(os.homedir(), p)}` : p);
// A finding that the user marked as seen stays in its list, but it is not in a count (docs/specs/finding-ack-shelve.md, section 1).
const counts = (list) => [1, 2, 3].map((n) => list.filter((f) => !f.seen_at && priorityOf(f) === n).length);
const WINDOW_HOURS = (name) => (name === 'five_hour' ? 5 : name.startsWith('seven_day') ? 168 : null);
// The look ahead for one window of the plan: at the average rate since the start of the window, does it reach 100
// percent before its reset? null: no projection (a window of unknown length, no reset time, old data, or the first
// 5 percent of the time of the window).
export function projectLimit(l, now, staleMinutes) {
  const hours = WINDOW_HOURS(l.name); const t = Date.parse(now);
  if (!hours || !l.resetsAt || !l.seenAt || t - Date.parse(l.seenAt) > staleMinutes * 60000) return null;
  // The rate comes from the moment when the percent was read, not from now: the answer then stays the same until
  // the next read, and the page does not draw itself again at each load.
  const reset = Date.parse(l.resetsAt); const length = hours * 3600000; const start = reset - length; const elapsed = Date.parse(l.seenAt) - start;
  if (elapsed < 0.05 * length || reset <= t) return null;
  const rate = l.pct / elapsed; // percent for each millisecond
  const full = rate > 0 ? start + 100 / rate : Infinity;
  return full < reset ? { full: new Date(Math.round(full / 60000) * 60000).toISOString() } : { atReset: Math.round(l.pct + rate * (reset - Date.parse(l.seenAt))) };
}

export function buildState(db, limits, now = new Date().toISOString()) {
  const all = (sql, ...a) => db.prepare(sql).all(...a).map((r) => ({ ...r }));
  // Hermes gives the window of each session. For Claude Code it comes from the config.
  const fillOf = (s) => (s.context_window ? Math.round(100 * s.context_tokens / s.context_window) : fill(s.context_tokens, (limits.contextWindowByModel || {})[s.model] || limits.contextWindowTokens));
  const activeSince = new Date(Date.parse(now) - limits.sessionActiveMinutes * 60000).toISOString();
  // A finding with a shelve that did not end is not in a list or a count: it is in "shelved". The scan deletes an ended shelve.
  const open = all('select f.*, m.seen_at, m.shelved_until from findings f left join finding_marks m on m.finding_id = f.id where f.closed_at is null order by f.first_seen').sort((a, b) => priorityOf(a) - priorityOf(b));
  const findings = open.filter((f) => !(f.shelved_until > now)); const shelvedRows = open.filter((f) => f.shelved_until > now).sort((a, b) => (a.shelved_until < b.shelved_until ? -1 : 1));
  const needs = (list) => list.filter((f) => f.severity === 'blocking' && !f.seen_at).length;
  // One pull request of a project as a change: where it is, its CI run, and the sessions that made it.
  const change = (pr) => {
    // The newest run of EACH workflow on the head commit of the pull request: one red run makes the change red, also
    // when a later run of another workflow is green.
    const newest = {}; for (const r of all('select * from ci_runs where project = ? and branch = ? and sha = ? and fork = 0 order by created_at desc', pr.project, pr.branch, pr.sha)) if (!newest[r.workflow]) newest[r.workflow] = r;
    const runs = Object.values(newest); const hasCi = Boolean(all('select has_ci from projects where path = ?', pr.project)[0]?.has_ci);
    const run = runs.find((r) => r.status === 'completed' && r.conclusion !== 'success' && r.conclusion !== 'skipped') || runs.find((r) => r.status !== 'completed') || runs[0];
    const usual = run && run.status !== 'completed' ? usualSeconds(db, pr.project, run.workflow) : null;
    const ci = !run ? (hasCi ? 'pending' : 'none') : run.status !== 'completed' ? 'running' : ['success', 'skipped'].includes(run.conclusion) ? 'green' : 'red';
    const reviewed = pr.comments > 0;
    // The step that is current: CI until it is green (a project with no CI has no such step), then the review comment, then the merge.
    const stageIndex = pr.state === 'MERGED' ? 4 : ci === 'green' || ci === 'none' ? (reviewed ? 4 : 3) : 2;
    return { number: pr.number, title: pr.title || '', branch: pr.branch, state: pr.state, draft: Boolean(pr.draft), reviewed, ci, ciRed: ci === 'red',
      ciMinutes: run ? Math.round(run.duration_s / 60) : null, ciUsual: usual ? Math.round(usual / 60) : null, ciJob: run?.current_job || run?.failed_job || null,
      stageIndex, done: pr.state === 'MERGED', updatedAt: pr.updated_at,
      sessions: all('select session_id from session_prs where number = ? and lower(repo) = lower(?)', pr.number, repoOf(pr.project)).map((r) => r.session_id) };
  };
  const repoOf = (project) => (all('select remote from projects where path = ?', project)[0]?.remote || '').replace(/\.git$/, '').split(/github\.com[:/]/)[1] || '';
  const finding = (f) => {
    const c = all('select * from claims where finding_id = ?', f.id)[0];
    const pr = c?.pr && f.project !== 'global' ? all('select * from prs where project = ? and number = ?', f.project, c.pr)[0] : null;
    const s = c?.session_id ? all('select kind, ended_at from sessions where id = ?', c.session_id)[0] : null;
    return { id: `F-${f.id}`, project: f.project === 'global' ? 'global' : path.basename(f.project), category: f.category, severity: f.severity, priority: priorityOf(f), title: f.title, evidence: f.evidence, fix: f.fix, since: f.first_seen,
      seen: Boolean(f.seen_at), shelvedUntil: f.shelved_until > now ? f.shelved_until : null,
      claim: c ? { at: c.at, session: c.session_id ? c.session_id.slice(0, 8) : null, sessionKind: s?.kind || null, sessionEnded: Boolean(s?.ended_at), pr: c.pr, change: pr ? change(pr) : null } : null };
  };
  // The changes of a project: each open pull request, and each one that was merged in the last 2 hours.
  const changesOf = (project) => all("select * from prs where project = ? and (state = 'OPEN' or (state = 'MERGED' and merged_at > ?)) order by number desc", project, new Date(Date.parse(now) - 2 * 3600000).toISOString()).map(change);
  // The subagents of a session, from their own records. One is live until Claude Code marks its record as finished; a few end with no mark, so one with no
  // line for one hour is not shown as live. An ended one stays on the page for 10 minutes. A subagent that a subagent started is in the children of
  // its parent; when its parent is not on the page, it is at the top.
  const agentsOf = (id) => {
    const list = all('select * from subagents where session_id = ? order by first_at desc', id).map((a) => {
      const live = !a.finished && Date.parse(a.last_at) > Date.parse(now) - 3600000;
      return { id: a.id, session: id, type: a.type, model: a.model, startedAt: a.first_at, lastAt: a.last_at, live, tokens: a.tokens, toolCalls: a.tool_calls, lastTool: a.last_tool,
        contextPct: fillOf(a), parent: a.parent_id, source: a.source, runningTool: a.running_tool };
    }).filter((a) => a.live || Date.parse(a.lastAt) > Date.parse(now) - 10 * 60000).slice(0, 12);
    const tree = ({ parent, ...a }) => ({ ...a, children: list.filter((c) => c.parent === a.id).map(tree) });
    return list.filter((a) => !list.some((b) => b.id === a.parent)).map(tree);
  };
  const everyAgent = (agents) => agents.flatMap((a) => [a, ...everyAgent(a.children)]);
  // The sessions of Hermes (docs/specs/hermes-source.md, section 8) of one project, or with null the ones of no project. A chat has the rule of a main
  // session: it leaves the page 10 minutes after its last sign of life, but a tool or a subagent that runs keeps it. A headless run stays until 10 minutes
  // after its end. One with no end and no sign of life for sessionActiveMinutes is "silent", not live, and leaves after 12 hours.
  const ago = (minutes) => new Date(Date.parse(now) - minutes * 60000).toISOString();
  const hermesOf = (project) => {
    const rows = all("select * from sessions where source = 'hermes' and project is ? and last_at > ? order by last_at desc", project, ago(12 * 60)).map((s) => {
      const agents = agentsOf(s.id); const subagents = everyAgent(agents).filter((a) => a.live).length;
      return { kind: s.kind, ended: s.ended_at, row: { id: s.id, source: s.source, background: [], agents, changes: [], where: s.entrypoint, model: s.model, firstAt: s.first_at, contextPct: fillOf(s), contextTokens: s.context_tokens,
        compactions: s.compactions, lastAt: s.last_at, lastTool: s.last_tool, runningTool: s.running_tool, waiting: s.waiting, tokens: s.input_tokens + s.output_tokens + s.cache_creation_tokens, subagents } };
    });
    return { chats: rows.filter((r) => r.kind === 'main' && !r.ended && (r.row.lastAt >= ago(10) || r.row.waiting || r.row.subagents || (r.row.runningTool && r.row.lastAt > activeSince))).map((r) => r.row),
      headless: rows.filter((r) => r.kind === 'headless' && (!r.ended || r.ended >= ago(10))).map((r) => {
        const silent = !r.ended && r.row.lastAt <= activeSince && !r.row.subagents && !r.row.waiting;
        return { ...r.row, endedAt: r.ended, live: !r.ended && !silent, silent };
      }) };
  };
  // The Kanban cards of Hermes (docs/specs/hermes-source.md, section 9), on the same five stages as a runner item. A stopped card has the stage "stopped",
  // which is not one of the five: stageIndex says where it stood. A card that is done leaves 2 hours after its end or its merge, but not while it waits.
  const cardsOf = (project) => all('select * from hermes_cards where project is ? order by coalesce(started_at, created_at) desc, board, id', project).map((c) => {
    const { stage, place, lost, merged, checks, pr, wait } = cardNow(db, c);
    if (c.done && !wait && !checks && (merged && pr.merged_at > c.ended_at ? pr.merged_at : c.ended_at) < ago(120)) return null;
    return { id: c.id, board: c.board, source: 'hermes', title: c.title, stage, stageIndex: STAGES.indexOf(place), done: Boolean(c.done), live: Boolean(c.running) && !lost, lost, wait,
      session: c.session_id, agents: c.session_id ? agentsOf(c.session_id) : [], startedAt: c.started_at, endedAt: c.ended_at, pr: c.pr, change: pr ? change(pr) : null };
  }).filter(Boolean);
  const projects = all('select * from projects order by name').map((p) => {
    // A main session is on the page while it is active, and for 12 hours while it waits for the user.
    const sessions = all("select * from sessions where project = ? and kind = 'main' and source = 'claude' and ended_at is null and (last_at > ? or (waiting is not null and last_at > ?)) order by last_at desc", p.path, activeSince, new Date(Date.parse(now) - 12 * 3600000).toISOString())
      // The start event of a session is not work: the desktop app sends it when the user only opens an old session.
      .map((s) => ({ ...s, last_at: all("select max(at) at from events where session_id = ? and event not in ('SessionStart', 'SessionEnd')", s.id)[0].at
        // With no work event in the store, the last time counts only if it is not the time of a start event.
        || (all("select 1 from events where session_id = ? and event = 'SessionStart' and at = ?", s.id, new Date(s.last_at).toISOString()).length ? '' : s.last_at) }))
      .filter((s) => s.last_at > activeSince || s.waiting).sort((a, b) => (a.last_at < b.last_at ? 1 : -1));
    const live = all("select * from workstreams where project = ? and ended_at is null and stage != 'lost' order by started_at", p.path);
    // A card stays until the work is merged and cleaned up: a workstream that ended with a block or a wait that is
    // still in the queue, the newest one of an item that is at CI or held, one whose worktree is on disk, and one whose
    // session was lost, stay. The newest 12.
    const itemSeen = new Set();
    const kept = all("select * from workstreams where project = ? and (ended_at is not null or stage = 'lost') order by started_at desc", p.path)
      .filter((w) => { const first = !itemSeen.has(w.item); itemSeen.add(w.item); return (first && all("select 1 from queue_items where project = ? and id = ? and status in ('ci', 'held')", p.path, w.item).length > 0)
        || w.worktree_left || (w.stage === 'lost' && w.worktree && fs.existsSync(w.worktree)) || (['blocked', 'waiting'].includes(w.result) && all("select 1 from queue_items where project = ? and id = ? and status = ?", p.path, w.item, w.result).length); })
      .slice(0, 12);
    const queue = all('select * from queue_items where project = ?', p.path);
    const mine = findings.filter((f) => f.project === p.path);
    const ciActive = all("select * from ci_runs where project = ? and status != 'completed' and fork = 0 order by created_at desc", p.path);
    const ciOf = (branch) => { const r = ciActive.find((x) => x.branch === branch); const usual = r && usualSeconds(db, p.path, r.workflow); return r ? { workflow: r.workflow, job: r.current_job, minutes: Math.round(r.duration_s / 60), usual: usual ? Math.round(usual / 60) : null } : null; };
    // Only a run of the default branch (DEFAULT_BRANCH_SQL in src/ci.mjs): a fork can name its branch like it.
    const mainRun = all(`select * from ci_runs where project = ? and ${DEFAULT_BRANCH_SQL} order by created_at desc limit 1`, p.path, p.default_branch)[0];
    const last = all('select * from commits where project = ? order by at desc limit 1', p.path)[0];
    const runner = all('select * from runners where project = ?', p.path)[0];
    const card = (w) => {
      const q = queue.find((x) => x.id === w.item);
      const liveNow = !w.ended_at && w.stage !== 'lost';
      const merged = ['waiting', 'ci', 'held'].includes(q?.status) && Boolean(mergedPr(db, p.path, w.item)); // the user merged it; the mark is still in the queue
      const waiting = q?.status === 'waiting' && !merged;
      const atCi = q?.status === 'ci' && !merged; // the session ended; the runner reads the check of its pull request
      // The user keeps its pull request open: no merge is due. The mark [held] wins over the guess of heldPr. A card of
      // a [ci] or [held] item names only an open pull request: the text of an item can name a pull request of other work.
      const held = q?.status === 'held' && !merged ? { ...(openPr(db, p.path, w.item) || { number: null }), mark: true } : waiting ? heldPr(db, p.path, w.item) : null;
      // The place on the strip. Live work has its stage from the runner. Work that ended and is not merged is where
      // git says: pushed, committed, or neither. A change that waits for the user's merge is at the last stage.
      // A held change is at CI: its pull request is open, and "merged" as its place reads as if the merge was done.
      const stage = w.result === 'done' || merged ? 'merged' : held || atCi ? 'ci' : waiting ? 'merged' : liveNow && STAGES.includes(w.stage) ? w.stage : w.pushed ? 'ci' : w.commits ? 'committed' : 'building';
      return { item: w.item, title: w.title, backlog: w.backlog, model: w.model, startedAt: w.started_at, endedAt: w.ended_at, memoryGb: w.peak_rss_gb, lastTool: w.last_tool,
        branch: w.branch, commits: w.commits || 0, pushed: Boolean(w.pushed), stage, stageIndex: STAGES.indexOf(stage), done: w.result === 'done' || merged, live: liveNow, lost: w.stage === 'lost',
        agents: w.worktree ? all("select id from sessions where kind = 'runner' and lower(cwd) = lower(?)", w.worktree).flatMap((s) => agentsOf(s.id)) : [],
        blocked: Boolean(w.blocked) && q?.status === 'blocked', blockerFile: w.blocker_file, waiting: waiting && !held, held: held ? { pr: held.number ?? null, draft: Boolean(held.draft), ...(held.mark && { mark: true }) } : null,
        atCi: atCi ? { pr: openPr(db, p.path, w.item)?.number ?? null } : null, worktreeLeft: Boolean(w.worktree_left), ci: ciOf(w.branch), costUsd: w.cost_usd };
    };
    // The same rule as mainState: only success is green.
    const mainCi = mainRun ? (mainRun.status !== 'completed' ? 'running' : mainRun.conclusion === 'success' ? 'green' : 'red') : (p.has_ci ? 'pending' : 'none');
    const backlogFile = all("select source, count(*) n from backlog_items where project = ? and source != '.runner/queue.md' group by source", p.path)[0];
    const claude = sessions.map((s) => ({ id: s.id, source: s.source, // A command that was stopped by hand writes no end line. One that is older than 12 hours is not shown as active.
        background: JSON.parse(s.bg_open || '[]').map((b) => b[1]).filter((at) => Date.parse(at) > Date.parse(now) - 12 * 3600000), agents: agentsOf(s.id),
        changes: changesOf(p.path).filter((c) => c.sessions.includes(s.id)), where: s.entrypoint, model: s.model, firstAt: s.first_at, contextPct: fillOf(s), contextTokens: s.context_tokens,
        compactions: s.compactions, lastAt: s.last_at, lastTool: s.last_tool, runningTool: s.running_tool, waiting: s.waiting, tokens: s.input_tokens + s.output_tokens + s.cache_creation_tokens }))
        // The desktop app writes no end event when the user leaves a session. A session with no activity for 10 minutes, and with no work in the background, is not on the page.
        .map((x) => ({ ...x, subagents: everyAgent(x.agents).filter((a) => a.live).length }))
        .filter((x) => x.background.length || x.subagents || x.waiting || Date.parse(x.lastAt) >= Date.parse(now) - 10 * 60000);
    const hermes = hermesOf(p.path); const cards = cardsOf(p.path); const shown = [...claude, ...hermes.chats];
    return {
      name: p.name, path: p.path, active: shown.length + live.length + hermes.headless.filter((x) => x.live).length + cards.filter((c) => c.live).length > 0,
      blocking: needs(mine), cleanup: mine.filter((f) => f.severity === 'cleanup').length,
      branch: p.head_branch, defaultBranch: p.default_branch, dirty: p.dirty_count, unpushed: p.unpushed_count, hasRemote: Boolean(p.remote),
      mainState: mainRun ? (mainRun.status !== 'completed' ? 'CI in progress' : mainRun.conclusion === 'success' ? 'CI green' : `CI ${mainRun.conclusion}`) : (p.has_ci ? 'no CI run read yet' : 'no CI'),
      lastCommit: last ? { at: last.at, subject: last.subject } : null, priorities: counts(mine),
      // The row of the project in the overview of all projects (Level 1).
      overview: { runners: live.length, sessions: shown.length, contextPct: shown.length ? Math.max(...shown.map((x) => x.contextPct)) : null, ci: mainCi, open: counts(mine), lastCommitAt: last ? last.at : null },
      stats: { runners: live.length, memoryGb: Number(live.reduce((s, w) => s + (w.peak_rss_gb || 0), 0).toFixed(1)), queued: queue.filter((q) => q.status === 'open' && !live.some((l) => l.item === q.id)).length,
        needsYou: needs(mine), waitingOnCi: ciActive.length,
        worktreesLeft: all('select path from worktrees where project = ? and is_runner = 1', p.path).filter((w) => !live.some((l) => l.worktree === w.path)).length },
      runner: runner ? { active: Boolean(runner.active), state: runner.state, reason: runner.reason, at: runner.at } : null,
      sessions: shown, headless: hermes.headless, cards, // the headless runs and the cards of Hermes; a runner of Claude Code is in workstreams
      workstreams: [...live, ...kept].map(card),
      // The open pull requests that no session on this page made (a bot, an older session).
      otherChanges: changesOf(p.path).filter((c) => c.state === 'OPEN' && !c.sessions.some((id) => shown.some((s) => s.id === id))),
      findings: mine.map(finding), shelved: shelvedRows.filter((f) => f.project === p.path).map(finding),
      upNext: [...queue.filter((q) => q.status === 'open' && !live.some((l) => l.item === q.id)).map((q) => ({ id: q.id, title: q.title, source: 'runner queue', detail: all("select detail from backlog_items where project = ? and source = '.runner/queue.md' and id = ?", p.path, q.id)[0]?.detail || '' })),
        ...all("select id, title, detail, source from backlog_items where project = ? and source != '.runner/queue.md' and status = 'open' order by position limit 40", p.path)],
      // More than the 40 items of "Up next" are open: the page offers no "Down" that would need an item it does not have.
      upNextMore: all("select count(*) n from backlog_items where project = ? and source != '.runner/queue.md' and status = 'open'", p.path)[0].n > 40,
      backlogFile: backlogFile ? backlogFile.source : null,
      requestFile: backlogFileOf(db, p.path), // the file whose items take a request; null for the runner queue and GitHub Issues
      // The backlog requests (docs/specs/backlog-requests.md): the open ones, and the rejected ones of the last 14 days ("not applied").
      requests: all("select id, kind, item_id, before_id, title, detail, created_at, state from backlog_requests where project = ? and (state = 'open' or (state = 'rejected' and closed_at > ?)) order by created_at, id",
        p.path, new Date(Date.parse(now) - 14 * 86400000).toISOString()).map((r) => ({ id: r.id, kind: r.kind, itemId: r.item_id, beforeId: r.before_id, title: r.title, detail: r.detail, createdAt: r.created_at, state: r.state })),
      repo: { worktrees: all('select count(*) n from worktrees where project = ? and is_main = 0', p.path)[0].n, merged: all('select count(*) n from branches where project = ? and merged = 1', p.path)[0].n,
        gone: all('select count(*) n from branches where project = ? and upstream_gone = 1', p.path)[0].n, branches: all('select count(*) n from branches where project = ?', p.path)[0].n },
      contextFiles: contextFiles(db, p.path, limits, now),
      // The cell of a category has the shape of its most urgent open finding (the three priorities of the style guide).
      health: Object.fromEntries(CATEGORIES.map((c) => { const ps = mine.filter((f) => f.category === c).map(priorityOf); return [c, !ps.length ? 'ok' : ['blocking', 'today', 'cleanup'][Math.min(...ps) - 1]]; })),
    };
  });
  const elsewhere = hermesOf(null);
  const sample = all('select * from samples order by at desc limit 1')[0] || null;
  return { now, lastScan: JSON.parse(all("select value from meta where key = 'last_scan'")[0]?.value || 'null'),
    machine: sample && { cpuPct: sample.cpu_pct, memUsedGb: sample.mem_used_gb, memTotalGb: sample.mem_total_gb, runnerGb: sample.runner_rss_gb,
      series: all('select at, cpu_pct, mem_used_gb, mem_total_gb, runner_rss_gb from samples where at > ? order by at', new Date(Date.parse(now) - 30 * 60000).toISOString()).map((s) => [s.at, s.cpu_pct, Math.round(100 * s.mem_used_gb / s.mem_total_gb), s.runner_rss_gb]),
      // The usual memory of one runner session: the mean of the peaks of the last 20 sessions. It says if one more session has room.
      sessionGb: all('select avg(peak_rss_gb) gb from (select peak_rss_gb from workstreams where peak_rss_gb > 0 order by started_at desc limit 20)')[0].gb },
    // The levels of the machine panel and of the rings in the header come from config/thresholds.json.
    // planLimits: false shows the limit rings as "not configured" (the switch in config/thresholds.json). paths: the
    // folders that the prompt of a finding names, so that a session can find them.
    planLimits: limits.planLimits === true, paths: { projects: projectsSetting(), control: tilde(REPO) },
    levels: { mem: limits.memLevels, cpu: limits.cpuLevels, plan: limits.planLevels, runnerTargetGb: limits.runnerTargetGb, runnerCeilingGb: limits.runnerCeilingGb },
    limits: all('select * from limits order by name').map((l) => { const past = l.resets_at && l.resets_at <= now; const x = { name: l.name, pct: past ? 0 : Math.round(l.used_pct), resetsAt: past ? null : l.resets_at, seenAt: l.seen_at };
      return { ...x, ahead: projectLimit({ ...x, pct: past ? 0 : l.used_pct }, now, limits.limitsStaleMinutes) }; }),
    totals: { runners: projects.reduce((n, p) => n + p.stats.runners, 0), blocking: needs(findings), cleanup: findings.filter((f) => f.severity === 'cleanup').length,
      // Priority 1, 2 and 3 apart: the header, the banner and the rail count priority 1 as "need you".
      priorities: counts(findings), sessions: projects.reduce((n, p) => n + p.sessions.length, 0), waitingOnCi: projects.reduce((n, p) => n + p.stats.waitingOnCi, 0), queued: projects.reduce((n, p) => n + p.stats.queued, 0) },
    categories: CATEGORIES, stages: STAGES, changeStages: CHANGE_STAGES, projects,
    // The sessions and the cards of Hermes in no project (a chat about several projects). The totals do not count them.
    noProject: { sessions: elsewhere.chats, headless: elsewhere.headless, cards: cardsOf(null) }, findings: findings.map(finding), shelved: shelvedRows.map(finding), globalFiles: contextFiles(db, 'global', limits, now) };
}

function contextFiles(db, project, limits, now) {
  const weekAgo = new Date(Date.parse(now) - 7 * 86400000).toISOString().slice(0, 10);
  return db.prepare('select * from context_files where project = ? order by path').all(project).map((f) => {
    const old = db.prepare('select lines from context_history where project = ? and path = ? and day <= ? order by day desc limit 1').get(project, f.path, weekAgo);
    const limit = f.kind === 'claude_md' ? limits.claudeMdLines : f.kind === 'memory' ? limits.memoryMdLines : null;
    return { path: f.path, kind: f.kind, lines: f.lines, bytes: f.bytes, limit, over: Boolean(limit && f.lines > limit), weekGrowth: old ? f.lines - old.lines : null };
  });
}
