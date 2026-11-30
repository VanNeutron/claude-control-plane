// The brief: what the runners and the sessions did in the last hours, and what waits for the user, ranked.
// A view of the store: it reads, it writes nothing, it makes no model call. Lines of plain text.
import path from 'node:path';
import { heldPr, mergedPr, openPr } from './runner.mjs';

const hoursAgo = (iso, now) => Math.max(0, Math.round((Date.parse(now) - Date.parse(iso)) / 3600000));
const age = (iso, now) => { const h = hoursAgo(iso, now); return h < 1 ? 'less than 1 h' : h < 48 ? `${h} h` : `${Math.round(h / 24)} d`; };

export function buildBrief(db, { hours = 12, now = new Date().toISOString() } = {}) {
  const all = (sql, ...a) => db.prepare(sql).all(...a); const since = new Date(Date.parse(now) - hours * 3600000).toISOString();
  const name = (p) => (p === 'global' ? 'all projects' : path.basename(p)); const out = [];
  const section = (title, rows) => { if (rows.length) out.push('', `${title} (${rows.length})`, ...rows.slice(0, 12).map((r) => `- ${r}`), ...(rows.length > 12 ? [`- and ${rows.length - 12} more`] : [])); };
  // A shelved finding is not in "Needs you" (docs/specs/finding-ack-shelve.md, section 1): one line gives the count and the first end.
  const withMarks = all('select f.*, m.seen_at, m.shelved_until from findings f left join finding_marks m on m.finding_id = f.id where f.closed_at is null order by f.first_seen');
  const open = withMarks.filter((f) => !(f.shelved_until > now)); const shelved = withMarks.filter((f) => f.shelved_until > now).map((f) => f.shelved_until).sort();
  const blocking = open.filter((f) => f.severity === 'blocking');
  out.push(`Claude Code, the last ${hours} hours`, blocking.length ? `${blocking.length} item(s) need you.` : 'Nothing needs you.');
  section('Needs you', blocking.map((f) => `${name(f.project)}: ${f.title}${f.seen_at ? ' (seen)' : ''} (open for ${age(f.first_seen, now)})`));
  if (shelved.length) out.push('', `Shelved: ${shelved.length}, the first ends ${shelved[0].slice(0, 10)}`);
  const ended = all('select * from workstreams where ended_at > ? order by ended_at', since);
  const good = ended.filter((w) => ['done', 'merged'].includes(w.result));
  const line = (w) => `${name(w.project)}: ${w.item}${w.title ? ` — ${w.title}` : ''}`;
  section('Finished by the runners', good.map(line));
  // A session that ends at the mark [ci], [waiting] or [held] is not a failure (docs/specs/phase-1-runner.md, section 1).
  // A session whose pull request is merged waits for nothing: it shows once, below "Pull requests merged".
  // A waiting session is held by the rule of the dashboard (heldPr): its open pull request is a draft or "not for merge".
  // A waiting session with no open pull request in the store (closed and not merged, or a record with no branch) waits
  // for nothing: it shows in no list.
  const waits = (result) => ended.filter((w) => w.result === result && !mergedPr(db, w.project, w.item));
  const atCi = waits('ci'); const waiting = waits('waiting').filter((w) => openPr(db, w.project, w.item));
  const atMerge = waiting.filter((w) => !heldPr(db, w.project, w.item));
  const marked = waits('held'); const held = ended.filter((w) => marked.includes(w) || (waiting.includes(w) && !atMerge.includes(w)));
  const merged = ended.filter((w) => ['ci', 'waiting', 'held'].includes(w.result) && ![atCi, atMerge, held].some((list) => list.includes(w)));
  section('Waiting for CI', atCi.map(line));
  section('Waiting for a merge', atMerge.map(line));
  section('Held, not for merge', held.map(line));
  const failed = ended.filter((w) => ![good, atCi, atMerge, held, merged].some((list) => list.includes(w)));
  section('Ended with no good result', failed.map((w) => `${name(w.project)}: ${w.item} (${w.result || w.stage})`));
  section('Pull requests merged', all("select * from prs where state = 'MERGED' and merged_at > ? order by merged_at", since).map((p) => `${name(p.project)} #${p.number}: ${p.title}`));
  section('Pull requests open', all("select * from prs where state = 'OPEN' and draft = 0 order by created_at").map((p) => `${name(p.project)} #${p.number}: ${p.title} (open for ${age(p.created_at, now)})`));
  section('In work now', all("select * from workstreams where ended_at is null and stage != 'lost' order by started_at").map((w) => `${name(w.project)}: ${w.item}, ${w.stage}, for ${age(w.started_at, now)}`));
  const queued = all("select project, count(*) n from queue_items where status = 'open' group by project");
  if (queued.length) out.push('', `Queued: ${queued.map((q) => `${name(q.project)} ${q.n}`).join(', ')}`);
  // The backlog requests from the page that wait for a session (docs/specs/backlog-requests.md, section 5).
  const requests = all("select created_at from backlog_requests where state = 'open' order by created_at");
  if (requests.length) out.push('', `Backlog requests: ${requests.length} open, the oldest for ${age(requests[0].created_at, now)}`);
  const cleanup = open.length - blocking.length;
  if (cleanup) out.push('', `Worth a look: ${cleanup} item(s). The dashboard has the list.`);
  const limits = all('select * from limits order by name').filter((l) => !l.resets_at || l.resets_at > now);
  if (limits.length) out.push('', `Plan limits: ${limits.map((l) => `${l.name.replace(/_/g, ' ')} ${Math.round(l.used_pct)}%`).join(', ')}`);
  return out.join('\n');
}
