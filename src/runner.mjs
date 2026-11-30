// The runner of each project: its state, its queue and the status record of each session (.runner/ of the project).
// The text of a blocked question and the text of the last activity are NOT copied (spec section 4, rules 1 and 3).
import fs from 'node:fs';
import path from 'node:path';
import { replaceRows, insert } from './db.mjs';

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
// [ci]: the session ended and the runner reads CI. [held]: the user keeps the pull request open (docs/specs/phase-1-runner.md).
const ITEM = /^## \[(open|done|blocked|waiting|ci|held)\] ([A-Za-z0-9._-]+): (.*)$/;
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null);
const num = (v) => (Number.isFinite(v) ? v : null);

export function parseQueue(text) {
  const items = [];
  for (const l of text.split('\n')) {
    const m = l.match(ITEM);
    if (m) { items.push({ id: m[2], status: m[1], title: m[3].slice(0, 200), backlog: '', detail: '', pr: null }); continue; }
    if (!items.length) continue;
    const it = items[items.length - 1];
    const b = l.match(/^Backlog:\s*(.+)$/); if (b && !it.backlog) it.backlog = b[1].trim().slice(0, 200);
    const n = l.match(/\bpull request #?(\d{1,7})\b/i); if (n && it.pr == null) it.pr = Number(n[1]); // only the number is kept
    if (l.trim() && it.detail.length < 4000) it.detail += `${l}\n`;
  }
  return items;
}

// The open pull request of an item: the newest open one of its branch, or the one that the item names in the queue.
export function openPr(db, project, item) {
  const w = db.prepare('select branch from workstreams where project = ? and item = ? order by started_at desc limit 1').get(project, item);
  const q = db.prepare('select pr from queue_items where project = ? and id = ?').get(project, item);
  return (w?.branch && db.prepare("select * from prs where project = ? and branch = ? and state = 'OPEN' order by number desc limit 1").get(project, w.branch))
    || (q?.pr && db.prepare("select * from prs where project = ? and number = ? and state = 'OPEN'").get(project, q.pr)) || null;
}

// A waiting item is held when its open pull request is a draft or has "not for merge" in its title (the words of
// the runner instructions): the user decided to keep it open, so it does not wait for a merge. It returns that row, or null.
// This guess is for a [waiting] item only, and it stays until the global runner writes the mark [held].
export function heldPr(db, project, item) {
  const pr = openPr(db, project, item);
  return pr && (pr.draft || /\bnot for merge\b/i.test(pr.title || '')) ? pr : null;
}

// A waiting item whose pull request is merged waits for nothing: the mark stays in the queue until a session removes
// it. Only the branch of the item counts here, and its newest pull request. A pull request that the text of the item
// names does not count: an item often names a merged pull request of other work.
export function mergedPr(db, project, item) {
  const w = db.prepare('select branch from workstreams where project = ? and item = ? order by started_at desc limit 1').get(project, item);
  const pr = w?.branch && db.prepare('select * from prs where project = ? and branch = ? order by number desc limit 1').get(project, w.branch);
  return pr && pr.state === 'MERGED' ? pr : null;
}

// It returns the process number of the active runner of the project, or 0.
export function scanRunner(db, project, alive, days = 30) {
  const dir = path.join(project, '.runner');
  db.prepare('delete from runners where project = ?').run(project);
  if (!fs.existsSync(dir)) { replaceRows(db, 'queue_items', project, []); replaceRows(db, 'workstreams', project, []); return 0; }
  const s = readJson(path.join(dir, 'status.json')) || {};
  const active = s.state && s.state !== 'stopped' && Number.isInteger(s.pid) && alive(s.pid);
  insert(db, 'runners', { project, state: str(s.state, 60), reason: str(s.reason), pid: num(s.pid), active, runs: num(s.runs),
    sessions: Array.isArray(s.sessions) ? s.sessions.length : 0, memory_gb: num(s.memory?.gb), at: str(s.at, 40) });
  let queue = []; try { queue = parseQueue(fs.readFileSync(path.join(dir, 'queue.md'), 'utf8')); } catch { /* no queue */ }
  replaceRows(db, 'queue_items', project, queue.map(({ id, status, title, backlog, pr }) => ({ id, status, title, backlog, pr })));
  const since = Date.now() - days * 86400000; const rows = [];
  let names = []; try { names = fs.readdirSync(path.join(dir, 'sessions')).filter((f) => f.endsWith('.json')); } catch { /* an older runner */ }
  for (const f of names) {
    const r = readJson(path.join(dir, 'sessions', f));
    if (!r || typeof r.item !== 'string' || Date.parse(r.start) < since) continue;
    const ended = Boolean(r.end);
    rows.push({ name: f.slice(0, -5), item: str(r.item, 80), title: str(r.title), backlog: str(r.backlog), run: num(r.run), branch: str(r.branch, 120),
      worktree: str(r.worktree, 400), model: str(r.model, 60), pid: num(r.pid),
      stage: ended ? str(r.stage, 20) : (alive(r.pid) ? str(r.stage, 20) : 'lost'), // "lost": the record says that it runs, but the process is gone
      commits: num(r.commits), pushed: Boolean(r.pushed), peak_rss_gb: num(r.peakRssGb), cost_usd: num(r.costUsd), started_at: str(r.start, 40),
      ended_at: str(r.end, 40), result: str(r.result, 40), blocked: r.result === 'blocked' || r.stage === 'blocked',
      blocker_file: r.result === 'blocked' ? path.join(dir, 'BLOCKED.md') : null, last_tool: str(String(r.activity || '').split(':')[0], 40) || null,
      worktree_left: Boolean(r.worktree && fs.existsSync(r.worktree) && ended) });
  }
  replaceRows(db, 'workstreams', project, rows);
  return active ? s.pid : 0;
}
