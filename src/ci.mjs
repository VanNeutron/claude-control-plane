// The CI runs of a project, read from GitHub with `gh` (read only: `api` with a GET of the runs, and `run view`).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BACKLOG_FILES } from './backlog.mjs';
import { ghBin } from './paths.mjs';
import { insert, getMeta, setMeta } from './db.mjs';

const gh = (cwd, args) => JSON.parse(execFileSync(ghBin(), args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, maxBuffer: 16 << 20 }));
// A run counts as a run of the default branch only when its event is one of these. Each other event (pull_request,
// pull_request_target, workflow_run, pull_request_review and more) can report the branch name of a fork, and the
// author of that fork controls its workflow and job names. findings.mjs, view.mjs and cli.mjs use these two.
export const DEFAULT_BRANCH_EVENTS = ['push', 'schedule', 'workflow_dispatch'];
export const isDefaultBranchRun = (r, defaultBranch) => r.branch === defaultBranch && DEFAULT_BRANCH_EVENTS.includes(r.event);
// The same rule as SQL, for a query on ci_runs with the default branch as its parameter.
export const DEFAULT_BRANCH_SQL = `branch = ? and event in (${DEFAULT_BRANCH_EVENTS.map((e) => `'${e}'`).join(', ')})`;
// A run that a fork started: its head repository is not the repository, or it is gone (a deleted fork). The author of
// the fork controls the workflow and job names of such a run, so no finding and no view shows them
// (docs/specs/ci-fork-runs.md). The ids are not stored.
export const isForkRun = (r) => r.headRepoId == null || r.headRepoId !== r.repoId;
// The REST read of the runs: the same endpoint as `gh run list`. The filter keeps the fields of today and the two ids;
// the other fields (the commit message, the actor, the names of the head repository) never reach the scan.
export const RUNS_API = 'repos/{owner}/{repo}/actions/runs?exclude_pull_requests=true&per_page=40';
export const RUNS_JQ = '[.workflow_runs[] | {databaseId: .id, headBranch: .head_branch, workflowName: .name, status, conclusion, event, headSha: .head_sha, createdAt: .created_at, updatedAt: .updated_at, headRepoId: .head_repository.id, repoId: .repository.id}]';
const secs = (a, b) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));

// Each scan while a run or a workstream is active; each `idleMinutes` if not (the rate limit of GitHub).
// `idle.left` is the number of projects with no work that this scan can still read.
export function scanCi(db, project, now, idleMinutes, idle = { left: Infinity }) {
  const p = db.prepare('select remote, has_ci from projects where path = ?').get(project);
  if (!p || !/github\.com/.test(p.remote || '')) return 'no github';
  // A fork run, or a row with no fork mark, does not make the project busy (docs/specs/ci-fork-runs.md, FORK-9).
  const busy = db.prepare("select count(*) n from ci_runs where project = ? and status != 'completed' and fork = 0").get(project).n + db.prepare("select count(*) n from prs where project = ? and state = 'OPEN' and updated_at > ?").get(project, new Date(Date.parse(now) - 30 * 60000).toISOString()).n // a pull request in work, not one of a bot that waits for days
    + db.prepare("select count(*) n from workstreams where project = ? and ended_at is null and stage != 'lost'").get(project).n;
  const last = Date.parse(getMeta(db, `ci:${project}`) || 0);
  if (!busy && Date.parse(now) - last < idleMinutes * 60000) return 'not due';
  // The projects with no work are all due at the same moment. One scan reads only `idle.left` of them; the others wait for the next scan.
  if (!busy && idle.left-- <= 0) return 'later';
  scanPrs(db, project, now);
  scanIssues(db, project);
  if (!p.has_ci) { setMeta(db, `ci:${project}`, now); return 'no ci'; }
  let runs;
  try { runs = gh(project, ['api', RUNS_API, '--jq', RUNS_JQ]); } catch { setMeta(db, `ci:${project}`, now); return 'read failed'; } // a project that GitHub refuses must not use an idle read in each scan
  setMeta(db, `ci:${project}`, now);
  for (const r of runs) {
    const old = db.prepare('select status, failed_job from ci_runs where project = ? and run_id = ?').get(project, r.databaseId);
    let current = null; let failed = old?.failed_job || null;
    const red = ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion);
    if (r.status !== 'completed' || (red && !failed && Date.parse(now) - Date.parse(r.createdAt) < 7 * 86400000)) {
      try {
        const jobs = gh(project, ['run', 'view', String(r.databaseId), '--json', 'jobs']).jobs || [];
        current = jobs.find((j) => j.status === 'in_progress')?.name || null;
        failed = jobs.find((j) => j.conclusion === 'failure')?.name || failed;
      } catch { /* the next scan reads it */ }
    }
    insert(db, 'ci_runs', { project, run_id: r.databaseId, branch: r.headBranch, workflow: r.workflowName, status: r.status, conclusion: r.conclusion || null,
      event: r.event, sha: r.headSha, created_at: r.createdAt, updated_at: r.updatedAt,
      duration_s: secs(r.createdAt, r.status === 'completed' ? r.updatedAt : now), current_job: current, failed_job: failed, fork: isForkRun(r) ? 1 : 0 });
  }
  db.prepare('delete from ci_runs where project = ? and created_at < ?').run(project, new Date(Date.parse(now) - 60 * 86400000).toISOString());
  return 'read';
}

// The pull requests of a project: the open ones and the newest closed ones. The comments are read to count them;
// their text is not kept.
export function scanPrs(db, project, now) {
  let list;
  try { list = gh(project, ['pr', 'list', '--state', 'all', '--limit', '30', '--json', 'number,headRefName,state,isDraft,comments,title,headRefOid,createdAt,updatedAt,mergedAt']); } catch { return 'read failed'; }
  // A comment of a bot (a preview link, a dependency note) is not a review. The title of a pull request is kept and
  // shown. It is the one text in the store that a session wrote for GitHub.
  const person = (c) => { const who = String(c?.author?.login || ''); return who && !/\[bot\]$|^app\/|^(github-actions|dependabot)$/i.test(who); };
  for (const p of list) insert(db, 'prs', { project, number: p.number, branch: p.headRefName, state: p.state, draft: Boolean(p.isDraft), comments: Array.isArray(p.comments) ? p.comments.filter(person).length : 0,
    title: String(p.title || '').replace(/\s+/g, ' ').trim().slice(0, 200), sha: p.headRefOid, created_at: p.createdAt, updated_at: p.updatedAt, merged_at: p.mergedAt || null });
  db.prepare("delete from prs where project = ? and state != 'OPEN' and updated_at < ?").run(project, new Date(Date.parse(now) - 14 * 86400000).toISOString());
  return 'read';
}

// A project with no backlog file can keep its backlog as GitHub Issues: the open issues are its items. The number
// and the title are kept; the text of an issue is not read.
export const ISSUES = 'GitHub Issues';
export function scanIssues(db, project) {
  const hasFile = BACKLOG_FILES.some((rel) => fs.existsSync(path.join(project, rel)));
  const drop = () => db.prepare('delete from backlog_items where project = ? and source = ?').run(project, ISSUES);
  if (hasFile) { drop(); return 'has a file'; }
  let list;
  try { list = gh(project, ['issue', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title']); } catch { return 'read failed'; }
  drop();
  list.filter((i) => Number.isInteger(i.number)).forEach((i, n) => insert(db, 'backlog_items', { project, source: ISSUES, id: `#${i.number}`, title: String(i.title || '').replace(/\s+/g, ' ').trim().slice(0, 160), detail: '', status: 'open', position: n }));
  return 'read';
}

// The usual time of a workflow of a project: the median of its last green runs, in seconds, or null. With an event
// (for example "pull_request"), only the runs that this event started count. A fork run does not count.
export function usualSeconds(db, project, workflow, event = null) {
  const d = db.prepare("select duration_s from ci_runs where project = ? and workflow = ? and status = 'completed' and conclusion = 'success' and fork = 0 and (? is null or event = ?) order by created_at desc limit 15").all(project, workflow, event, event).map((r) => r.duration_s).sort((a, b) => a - b);
  return d.length >= 3 ? d[Math.floor(d.length / 2)] : null;
}
