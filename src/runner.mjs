// The runner of each project: its state, its queue and the status record of each session (.runner/ of the project).
// The text of a blocked question and the text of the last activity are NOT copied (spec section 4, rules 1 and 3).
import fs from 'node:fs';
import path from 'node:path';
import { replaceRows, insert } from './db.mjs';

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const ITEM = /^## \[(open|done|blocked|waiting)\] ([A-Za-z0-9._-]+): (.*)$/;
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null);
const num = (v) => (Number.isFinite(v) ? v : null);

export function parseQueue(text) {
  const items = [];
  for (const l of text.split('\n')) {
    const m = l.match(ITEM);
    if (m) { items.push({ id: m[2], status: m[1], title: m[3].slice(0, 200), backlog: '', detail: '' }); continue; }
    if (!items.length) continue;
    const it = items[items.length - 1];
    const b = l.match(/^Backlog:\s*(.+)$/); if (b && !it.backlog) it.backlog = b[1].trim().slice(0, 200);
    if (l.trim() && it.detail.length < 4000) it.detail += `${l}\n`;
  }
  return items;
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
  replaceRows(db, 'queue_items', project, queue.map(({ id, status, title, backlog }) => ({ id, status, title, backlog })));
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
