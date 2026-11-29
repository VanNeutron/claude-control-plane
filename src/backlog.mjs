// The backlog of each project. The formats differ between projects, so there is one
// parser for each known format. A file that no parser can read gives zero items and the scan reports that.
import fs from 'node:fs';
import path from 'node:path';
import { insert } from './db.mjs';
import { parseQueue } from './runner.mjs';

const FORMATS = [
  // - [ ] **86 · Title** — text      - [x] **E1 · Catalogs** — DONE
  { name: 'checkbox', re: /^\s*- \[( |x)\] \*\*([A-Za-z]{0,3}\d+[a-z]?) · (.+?)\*\*(.*)$/, map: (m) => ({ id: m[2], title: m[3], detail: m[4], status: m[1] === 'x' ? 'done' : 'open' }) },
  // - **B1. Title.** text            - **A1.3. Title.** text
  { name: 'bold', re: /^\s*- \*\*([A-Z]\d+(?:\.\d+)*)\.? (.+?)\*\*(.*)$/, map: (m) => ({ id: m[1], title: m[2], detail: m[3], status: 'open' }) },
  // - W15. A sentence. More text.
  { name: 'plain', re: /^\s*- ([A-Z]\d+)\. (.+)$/, map: (m) => ({ id: m[1], title: m[2].split(/(?<=\.)\s/)[0], detail: m[2], status: 'open' }) },
];

export const BACKLOG_FILES = ['docs/backlog.md', 'backlog.md', 'BACKLOG.md'];

export function parseBacklog(text) {
  const best = FORMATS.map((f) => ({ f, n: text.split('\n').filter((l) => f.re.test(l)).length })).sort((a, b) => b.n - a.n)[0];
  if (!best.n) return [];
  const items = []; const ids = new Set();
  for (const line of text.split('\n')) {
    const m = line.match(best.f.re);
    if (m) {
      const it = best.f.map(m);
      if (ids.has(it.id)) continue; // the first place of an id is the item; a later line refers to it
      ids.add(it.id);
      items.push({ id: it.id, title: it.title.replace(/[*`]/g, '').trim().replace(/[.:]$/, '').slice(0, 160), detail: it.detail.replace(/^\s*[—-]\s*/, '').trim().slice(0, 4000), status: it.status });
    } else if (items.length && /^\s{2,}\S/.test(line) && items[items.length - 1].detail.length < 4000) items[items.length - 1].detail += `\n${line.trim()}`;
  }
  return items;
}

// It returns { file, items, unreadable }.
export function scanBacklog(db, project) {
  const rows = []; let unreadable = null; let file = null;
  for (const rel of BACKLOG_FILES) {
    const p = path.join(project, rel);
    if (!fs.existsSync(p)) continue;
    file = rel;
    const text = fs.readFileSync(p, 'utf8'); const items = parseBacklog(text);
    if (!items.length && text.split('\n').length > 5) unreadable = rel;
    items.forEach((it, i) => rows.push({ source: rel, position: i, ...it }));
    break;
  }
  try { parseQueue(fs.readFileSync(path.join(project, '.runner', 'queue.md'), 'utf8')).forEach((it, i) => rows.push({ source: '.runner/queue.md', position: i, id: it.id, title: it.title, detail: it.detail.slice(0, 4000), status: it.status })); } catch { /* no queue */ }
  // The items from GitHub Issues stay: the CI step reads them, not each scan (src/ci.mjs).
  db.prepare("delete from backlog_items where project = ? and source != 'GitHub Issues'").run(project);
  for (const row of rows) insert(db, 'backlog_items', { project, ...row });
  return { file, items: rows.length, unreadable };
}
