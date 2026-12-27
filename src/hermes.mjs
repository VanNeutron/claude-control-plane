// Hermes as a second source: its sessions, its headless runs, its subagents and the cards of its Kanban boards
// (docs/specs/hermes-source.md). The scan calls this file only while the switch "hermes" is on. It reads the state.db of
// the default profile and of each other profile, and the kanban.db of each board, and never writes to Hermes. Each column
// that it reads is named in COLUMNS: no message, no prompt, no answer, no reasoning, no title of a session, no input of a
// tool, and no body, comment, question, summary or error of a card leaves a database of Hermes.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { dataDir, hermesDir } from './paths.mjs';
import { insert } from './db.mjs';
import { placeOf } from './git.mjs';

const DAY = 86400000;
const LOCK_WAIT_MS = 100; // a database that is locked keeps its old rows: the next scan is 30 seconds away
const HEADLESS = ['oneshot', 'cron', 'kanban', 'tool', 'webhook', 'push']; // a run with no person in it; each other source is a chat
const NAME = /^[A-Za-z0-9_.:\-]{1,80}$/; // one word, so not a sentence and not a path (as in src/sessions.mjs)
const MODEL = /^[A-Za-z0-9_.:\-]{1,60}(\/[A-Za-z0-9_.:\-]{1,60})?$/; // some providers put their name first: "provider/model"
const COLUMNS = {
  sessions: ['id', 'source', 'parent_session_id', 'model', 'started_at', 'ended_at', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'tool_call_count', 'cwd', 'model_config'],
  messages: ['id', 'session_id', 'role', 'timestamp', 'active', 'tool_calls', 'tool_call_id'],
  tasks: ['id', 'title', 'status', 'block_kind', 'current_run_id', 'workspace_path', 'branch_name', 'created_at', 'started_at', 'completed_at'],
  task_runs: ['id', 'task_id', 'outcome', 'started_at', 'ended_at', 'worker_pid', 'claim_expires', 'metadata'], // four fields of metadata: see readCards
  task_events: ['id', 'task_id', 'run_id', 'kind', 'payload'], // two fields of payload: the session id of one kind of event, and the mark of a late label
};
const word = (v, form = NAME) => (typeof v === 'string' && form.test(v) ? v : null);
const count = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
const time = (v) => (Number.isFinite(v) && v > 1577836800 && v < 4102444800 ? new Date(v * 1000).toISOString() : null); // seconds, 2020 to 2100

// The state.db of the default profile and of each other profile: [name of the profile, file].
function databases() {
  const root = hermesDir(); let names = [];
  try { names = fs.readdirSync(path.join(root, 'profiles'), { withFileTypes: true }).filter((d) => d.isDirectory() && NAME.test(d.name)).map((d) => d.name); } catch { /* no other profile */ }
  return [['default', path.join(root, 'state.db')], ...names.map((n) => [`profile ${n}`, path.join(root, 'profiles', n, 'state.db')])].filter(([, f]) => fs.existsSync(f));
}

// Open a database of Hermes and make no file beside it. SQLite makes the files -wal and -shm of a database in WAL mode
// when they are not there, also for a reader that is read only. No -wal file: no process has the database open and the
// main file is complete, so "immutable" reads it alone. A -wal file with no -shm file (a copy, a crash): not opened.
function openHermes(file) {
  const head = Buffer.alloc(20); const fd = fs.openSync(file, 'r'); try { fs.readSync(fd, head, 0, 20, 0); } finally { fs.closeSync(fd); }
  const options = { readOnly: true, timeout: LOCK_WAIT_MS };
  if (head[19] !== 2) return new DatabaseSync(file, options); // not in WAL mode
  if (!fs.existsSync(`${file}-wal`)) return new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, options);
  if (!fs.existsSync(`${file}-shm`)) throw Object.assign(new Error('its -wal file has no -shm file'), { own: true });
  return new DatabaseSync(file, options);
}

// Why a database could not be read, in words of this file: a message of SQLite can quote what it read.
const locked = (e) => e.errcode === 5 || e.errcode === 6;
const reason = (e) => (e.own ? e.message : locked(e) ? 'the database is locked' : 'the database cannot be read');

// Read one database and close it. Hermes opens and closes a board for each command, so its files can change between two
// looks: a read that fails for another reason than a lock gets one more try.
function readFrom(file, read) {
  for (let again = false; ; again = true) {
    let h;
    try { h = openHermes(file); return read(h); }
    catch (e) { if (again || locked(e)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
    finally { h?.close(); }
  }
}

// Which columns of COLUMNS a database has: has.<table>(column, ...). Each one that is not there goes into `missing`.
function columnsOf(h, tables, missing) {
  const has = {};
  for (const table of tables) {
    const there = new Set(h.prepare(`pragma table_info(${table})`).all().map((c) => c.name));
    has[table] = (...columns) => columns.every((c) => there.has(c));
    for (const c of COLUMNS[table]) if (!there.has(c)) missing.add(`${table}.${c}`);
  }
  return has;
}
// One field of a column with JSON. SQLite takes it out: the rest of the text stays in the database.
const field = (has, column, at, name) => (has(column) ? `case when json_valid(${column}) then json_extract(${column}, '${at}') end as ${name}` : `null as ${name}`);
const plainColumns = (has, table, not = []) => COLUMNS[table].filter((c) => !not.includes(c)).map((c) => (has(c) ? c : `null as ${c}`)).join(', ');

// The tool that runs now: the first call of the newest assistant message with calls that has no result yet. A message
// of the assistant or of a person after the calls means that all of them ended.
function runningTool(calls, later) {
  if (later.some((m) => m.role !== 'tool')) return null;
  const done = new Set(later.map((m) => m.tool_call_id).filter(Boolean));
  // A call with no id cannot be matched: it runs while there is no result at all.
  return word(calls.find((c) => (c.id || c.call_id ? !done.has(c.id) && !done.has(c.call_id) : !later.length))?.name);
}

// The sessions of one database, as names and numbers. Each column that is not there goes into `missing`.
function readSessions(h, missing) {
  const has = columnsOf(h, ['sessions', 'messages'], missing);
  if (!has.sessions('id')) throw Object.assign(new Error('it has no table of sessions that this version knows'), { own: true });
  const rows = h.prepare(`select ${plainColumns(has.sessions, 'sessions', ['model_config'])},
    ${field(has.sessions, 'model_config', '$._usage_anchor.prompt_tokens', 'context_tokens')}, ${field(has.sessions, 'model_config', '$._context_route.context_length', 'context_window')} from sessions`).all();
  const last = has.messages('session_id', 'timestamp') ? h.prepare('select max(timestamp) at from messages where session_id = ?') : null;
  const canCall = has.messages('id', 'session_id', 'role', 'tool_calls'); const active = has.messages('active') ? 'and active = 1' : '';
  const newest = canCall && h.prepare(`select max(id) id from messages where session_id = ? and role = 'assistant' and tool_calls is not null ${active}`);
  // SQLite takes the name and the ids out of a call: the arguments stay in the database.
  const part = (p) => `case when e.type = 'object' then json_extract(e.value, '${p}') end`;
  const calls = canCall && h.prepare(`select ${part('$.function.name')} name, ${part('$.id')} id, ${part('$.call_id')} call_id
    from messages m, json_each(case when json_valid(m.tool_calls) then m.tool_calls else '[]' end) e where m.id = ? order by e.key`);
  const after = canCall && has.messages('tool_call_id') && h.prepare(`select role, tool_call_id from messages where session_id = ? and id > ? ${active}`);
  return { rows, lastAt: (id) => time(last?.get(id)?.at),
    tools: (id, ended) => {
      const m = canCall ? newest.get(id)?.id : null; if (!m) return { last: null, running: null };
      const list = calls.all(m);
      return { last: word(list.at(-1)?.name), running: ended || !after ? null : runningTool(list, after.all(id, m)) };
    } };
}

// --- The Kanban boards (docs/specs/hermes-source.md, section 9) ---

// The board of the default folder and each named board: [name of the board, file]. "_archived" holds the old ones.
function boards() {
  const root = hermesDir(); const dir = path.join(root, 'kanban', 'boards'); let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && NAME.test(d.name) && !/^[_.]/.test(d.name) && d.name !== 'default').map((d) => d.name); } catch { /* no named board */ }
  return [['default', path.join(root, 'kanban.db')], ...names.map((n) => [n, path.join(dir, n, 'kanban.db')])].filter(([, f]) => fs.existsSync(f));
}

// The processes of these numbers that run now: number -> its start in seconds. null: `ps` gave no answer.
function processes(pids) {
  if (!pids.length) return new Map();
  let out; try { out = execFileSync('/bin/ps', ['-o', 'pid=,stat=,etime=', '-p', pids.join(',')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }); }
  catch (e) { if (e.status !== 1) return null; out = e.stdout || ''; } // 1: none of them runs
  const found = new Map();
  for (const l of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(l); if (!m || m[2].startsWith('Z')) continue; // Z: it ended, and its parent did not look yet
    found.set(Number(m[1]), Date.now() / 1000 - (Number(m[3] || 0) * 86400 + Number(m[4] || 0) * 3600 + Number(m[5]) * 60 + Number(m[6])));
  }
  return found;
}

// A run of a card that has no end: is its process gone? The number can belong to another process after a restart of the
// Mac: the process of a run starts at most 10 minutes after the claim (Hermes can make a worktree first). With no number,
// the end of the claim decides.
function isGone(run, procs, now) {
  if (!run) return false;
  if (!(Number.isInteger(run.worker_pid) && run.worker_pid > 0)) return Number.isFinite(run.claim_expires) && run.claim_expires * 1000 < now;
  if (!procs) return false;
  const start = procs.get(run.worker_pid);
  return start === undefined || (Number.isFinite(run.started_at) && (start < run.started_at - 120 || start > run.started_at + 600));
}

// The cards of one board with their runs. From the hand-over (metadata) SQLite takes four fields: the address of the pull
// request, the commit, the word of the review and the session id. From the events: the session that took each run.
function readCards(h, missing) {
  h.exec('begin'); // one moment of the board for all its tables; the close ends it
  const has = columnsOf(h, ['tasks', 'task_runs', 'task_events'], missing);
  if (!has.tasks('id', 'status')) throw Object.assign(new Error('it has no table of cards that this version knows'), { own: true });
  const cards = h.prepare(`select ${plainColumns(has.tasks, 'tasks')} from tasks where status != 'archived'`).all();
  const meta = (name) => field(has.task_runs, 'metadata', `$.${name}`, name);
  const runs = !has.task_runs('id', 'task_id') ? [] : h.prepare(`select ${plainColumns(has.task_runs, 'task_runs', ['metadata'])}, ${['published_pr', 'head', 'review_outcome', 'worker_session_id'].map(meta).join(', ')} from task_runs order by id`).all();
  const sessions = new Map(!has.task_events('run_id', 'kind', 'payload') ? [] : h.prepare(`select run_id, ${field(has.task_events, 'payload', '$.session_id', 'session')} from task_events where kind = 'owner_admitted'`).all().map((e) => [e.run_id, word(e.session)]));
  for (const r of runs) r.session = sessions.get(r.id) || word(r.worker_session_id);
  // The newest event that stopped a card or set it free. A label that a person puts on a card that Hermes stopped is also
  // a "blocked" event, but it stops nothing. A board without these columns gives undefined: see waitOf.
  const newest = has.task_events('id', 'task_id', 'run_id', 'kind') && h.prepare(`select kind, run_id from (select id, kind, run_id, ${field(has.task_events, 'payload', '$.classified_in_place', 'label')} from task_events
    where task_id = ? and kind in (${[...STOPS, ...FREES].map((k) => `'${k}'`).join(', ')})) where not (kind = 'blocked' and label is not null) order by id desc limit 1`);
  for (const c of cards) if (newest && ['blocked', 'triage'].includes(c.status)) c.stop = newest.get(c.id) || null;
  return { cards, runs };
}

const STOPS = ['blocked', 'block_loop_detected', 'gave_up']; const FREES = ['unblocked', 'promoted', 'promoted_manual', 'specified', 'status', 'claimed'];
const FAILED = ['crashed', 'timed_out', 'gave_up', 'spawn_failed', 'stale', 'reclaimed'];
// A person can park a card that does not run. With a reason, Hermes writes a run that never happened: it ends in the second
// in which it starts. (An empty process number says nothing: Hermes also takes it out of each run that ended.)
const happened = (r) => Boolean(r) && !(Number.isFinite(r.started_at) && r.started_at === r.ended_at);
// Why a card stands still until a person acts, as one word, or null. It is a wait only when a run of a worker stopped the
// card, or Hermes did after failed runs. A card that was made as blocked, or that a person parked, waits for its turn,
// also when an older run asked something: that is no question.
function waitOf(card, runs) {
  const triage = card.status === 'triage'; if (card.status !== 'blocked' && !triage) return null;
  const last = runs.at(-1); const { stop } = card; let asked; let failed;
  if (stop === undefined) { asked = last?.outcome === 'blocked' && happened(last); failed = FAILED.includes(last?.outcome); } // no events to read: the last run decides
  else { asked = stop?.kind === (triage ? 'block_loop_detected' : 'blocked') && happened(runs.find((r) => r.id === stop.run_id)); failed = stop?.kind === 'gave_up'; }
  if (asked) return ['capability', 'transient'].includes(card.block_kind) ? card.block_kind : 'question'; // also "triage": Hermes moves a card there that asks again and again
  return failed && !triage ? 'gave_up' : null;
}

const repoOf = (remote) => /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote || '')?.[1].toLowerCase();
// The number of the pull request of a card: from its hand-over, if that names the repository of the project, else the
// newest one with its branch or with the commit of its hand-over. The branch and the commit are not kept.
function prOf(db, project, runs, branch) {
  const p = project && db.prepare('select remote, default_branch from projects where path = ?').get(project); if (!p) return null;
  for (const r of runs.toReversed()) {
    const m = typeof r.published_pr === 'string' && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,7})(?![\w.-])/.exec(r.published_pr);
    if (m && m[1].toLowerCase() === repoOf(p.remote)) return Number(m[2]);
  }
  const head = runs.findLast((r) => typeof r.head === 'string' && /^[0-9a-f]{7,40}$/.test(r.head))?.head;
  return db.prepare("select number from prs where project = ? and ((branch = ? and branch != ?) or sha like ?) order by number desc limit 1").get(project, branch, p.default_branch, head ? `${head}%` : '')?.number ?? null;
}

// One card as a row of the store. `stage` is what the board says: queued, building or committed. The pull request can
// move it on: see cardNow.
function cardRow(db, board, card, runs, procs, worktreeMap, now) {
  const last = runs.at(-1); const [root, project] = placeOf(card.workspace_path, worktreeMap);
  // The last word between the builder and the reviewer. After "review_requested" the next run is the one of the reviewer.
  const inReview = runs.findLast((r) => ['review_requested', 'changes_requested'].includes(r.outcome))?.outcome === 'review_requested';
  const running = card.status === 'running'; const done = card.status === 'done'; const wait = waitOf(card, runs);
  const lost = running && isGone(runs.find((r) => r.id === card.current_run_id) || (last && !last.ended_at ? last : null), procs, now);
  const stage = done || card.status === 'review' ? 'committed' : running || wait ? (inReview ? 'committed' : 'building') : 'queued';
  // A small card has no review: its builder closes it with "not_needed", and then it waits for the merge too.
  const approved = done && (['approved', 'not_needed'].includes(last?.review_outcome) || inReview);
  const branch = (typeof card.branch_name === 'string' && card.branch_name) || (root && root !== project && db.prepare('select branch from worktrees where project = ? and path = ?').get(project, root)?.branch) || null;
  const pr = prOf(db, project, runs, branch);
  // Approved with no pull request: it waits while its branch has a commit that the card made and that is not merged.
  const b = approved && !pr && project && branch ? db.prepare('select merged, last_commit_at from branches where project = ? and name = ?').get(project, branch) : null;
  const unmerged = Boolean(b) && !b.merged && Date.parse(b.last_commit_at) > card.created_at * 1000;
  return { board, id: card.id, title: typeof card.title === 'string' ? card.title.replace(/\s+/g, ' ').trim().slice(0, 200) : '', project, stage, running, lost, wait: wait || (unmerged ? 'merge' : null), done, approved, pr,
    session_id: last?.session || null, created_at: time(card.created_at), started_at: time(card.started_at), ended_at: done ? time(card.completed_at) || time(last?.ended_at) || time(card.created_at) : null };
}

// Read each board into the store. It returns the end of each run by its session, because Hermes writes the end of the
// session itself minutes later. A board that could not be read keeps its cards.
function scanBoards(db, worktreeMap, now, since, errors, missing) {
  const ends = new Map(); const present = boards(); const read = [];
  for (const [name, file] of present) try { read.push([name, readFrom(file, (h) => readCards(h, missing))]); } catch (e) { errors.push(`hermes board ${name}: ${reason(e)}`); }
  const pids = read.flatMap(([, b]) => b.runs).filter((r) => !r.ended_at && Number.isInteger(r.worker_pid) && r.worker_pid > 0).map((r) => r.worker_pid);
  const procs = processes([...new Set(pids)]);
  for (const [name, { cards, runs }] of read) {
    db.prepare('delete from hermes_cards where board = ?').run(name);
    const byCard = Map.groupBy(runs, (r) => r.task_id);
    for (const r of runs) if (r.session && time(r.ended_at)) ends.set(r.session, time(r.ended_at));
    for (const card of cards) {
      if (!word(card.id)) continue;
      const row = cardRow(db, name, card, byCard.get(card.id) || [], procs, worktreeMap, now);
      if (!row.done || row.ended_at === null || row.ended_at >= since) insert(db, 'hermes_cards', row);
    }
  }
  for (const { board } of db.prepare('select distinct board from hermes_cards').all()) if (!present.some(([n]) => n === board)) db.prepare('delete from hermes_cards where board = ?').run(board);
  return { ends, complete: read.length === present.length };
}

// A card as it is now: the board says one half, the pull request says the other, and the CI step of the scan reads that
// one after this file ran. src/view.mjs and src/findings.mjs both use this function.
// ci: a check of its open pull request runs. merged: GitHub says so. stopped: it should run, and its process is gone.
// `place` is the stage where a stopped card stood.
export function cardNow(db, c) {
  const pr = c.pr && c.project ? db.prepare('select * from prs where project = ? and number = ?').get(c.project, c.pr) : null;
  const merged = c.stage === 'committed' && pr?.state === 'MERGED'; const open = pr?.state === 'OPEN';
  const checks = open && c.stage !== 'queued' && Boolean(db.prepare("select 1 from ci_runs where project = ? and branch = ? and sha = ? and fork = 0 and status != 'completed'").get(c.project, pr.branch, pr.sha));
  const place = merged ? 'merged' : checks ? 'ci' : c.stage; const lost = Boolean(c.lost) && !merged;
  // A draft, or "not for merge" in its title, is held: the user keeps it open (the rule of heldPr in src/runner.mjs).
  const held = open && Boolean(pr.draft || /\bnot for merge\b/i.test(pr.title || ''));
  return { stage: lost ? 'stopped' : place, place, lost, merged, checks, pr, wait: c.wait || (c.approved && open && !held ? 'merge' : null) };
}

// --- The waits of a chat, from the recorder hooks/hermes-wait.sh (docs/specs/hermes-source.md, section 10) ---
const WAIT_HOURS = 12; // a wait with no answer line (Hermes stopped) must not stay for ever
const waitsPath = () => path.join(dataDir(), 'hermes-waits.jsonl');

// Take the lines of the recorder, as ingestEvents does: the file is moved away first. An answer closes the oldest wait of
// its session and kind.
function ingestWaits(db, now) {
  const taken = `${waitsPath()}.ingest`;
  if (!fs.existsSync(taken)) { try { fs.renameSync(waitsPath(), taken); } catch { return; } }
  for (const l of fs.readFileSync(taken, 'utf8').split('\n')) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    const at = Date.parse(e?.at); const session = word(e?.session_id); const kind = word(e?.kind, /^[a-z_]{1,40}$/);
    if (Number.isNaN(at) || !session || !kind) continue;
    if (e.event === 'request') insert(db, 'hermes_waits', { session_id: session, kind, at: new Date(Math.min(at, now)).toISOString() }, 'insert');
    else if (e.event === 'resolved') db.prepare('delete from hermes_waits where id = (select min(id) from hermes_waits where session_id = ? and kind = ?)').run(session, kind);
  }
}
// The scan calls this after the commit of the step, so an error in the step does not lose the lines.
export const dropWaits = () => fs.rmSync(`${waitsPath()}.ingest`, { force: true });

// Put the open waits on their sessions; the wait of a subagent shows on the session at the top. A wait is over when its
// session ended or went on: a message more than 30 seconds after the request (the message with the call itself can come
// a moment after it).
function markWaits(db, now) {
  db.prepare('delete from hermes_waits where at < ?').run(new Date(now - WAIT_HOURS * 3600000).toISOString());
  db.prepare("update sessions set waiting = null where source = 'hermes'").run();
  for (const w of db.prepare('select * from hermes_waits order by id desc').all()) {
    const sub = db.prepare("select session_id, finished, last_at from subagents where id = ? and source = 'hermes'").get(w.session_id);
    const s = sub || db.prepare("select ended_at finished, last_at from sessions where id = ? and source = 'hermes'").get(w.session_id);
    if (s && (s.finished || Date.parse(s.last_at) > Date.parse(w.at) + 30000)) db.prepare('delete from hermes_waits where id = ?').run(w.id);
    else if (s) db.prepare("update sessions set waiting = ? where id = ? and source = 'hermes'").run(w.kind, sub ? sub.session_id : w.session_id);
  }
}

// Read each database of Hermes and write its cards, sessions and subagents into the store. It returns the errors (a
// database that could not be read keeps its old rows) and the findings (a new version of Hermes has other columns).
export function scanHermes(db, worktreeMap, now = Date.now(), days = 14) {
  const errors = []; const missing = new Set(); const seen = { sessions: new Set(), subagents: new Set() };
  const since = { sessions: new Date(now - days * DAY).toISOString(), subagents: new Date(now - DAY).toISOString() };
  const isClaude = (table, id) => db.prepare(`select 1 from ${table} where id = ? and source = 'claude'`).get(id);
  ingestWaits(db, now);
  const { ends, complete } = scanBoards(db, worktreeMap, now, since.sessions, errors, missing); const boardErrors = errors.length;
  // The end of a card's run: from its session, else from the board. While a board cannot be read, the end of the last scan stays.
  const endOf = (r, id) => time(r.ended_at) || (r.source !== 'kanban' ? null : ends.get(id) || (complete ? null : db.prepare("select ended_at from sessions where id = ? and source = 'hermes'").get(id)?.ended_at) || null);
  for (const [name, file] of databases()) {
    let found = [];
    try { readFrom(file, (h) => {
      found = [];
      const { rows, lastAt, tools } = readSessions(h, missing); const byId = new Map(rows.map((r) => [r.id, r]));
      // The session at the top of a subagent: a subagent can start another one. `up` stops a loop in bad data.
      const topOf = (r) => { let id = r.parent_session_id; for (let up = 0; up < 20 && byId.get(id)?.source === 'subagent' && byId.get(id).parent_session_id; up++) id = byId.get(id).parent_session_id; return id; };
      for (const r of rows) {
        const id = word(r.id); const table = r.source === 'subagent' ? 'subagents' : 'sessions'; if (!id) continue;
        const first = time(r.started_at); const at = lastAt(id) || first; const ended = endOf(r, id);
        if (!at || at < since[table]) continue;
        const tool = tools(id, Boolean(ended)); const source = word(r.source);
        const both = { id, source: 'hermes', model: word(r.model, MODEL), first_at: first || at, last_at: at, context_tokens: count(r.context_tokens), context_window: count(r.context_window) || null, last_tool: tool.last, running_tool: tool.running };
        if (table === 'subagents') {
          found.push([table, { ...both, session_id: word(topOf(r)), parent_id: byId.get(r.parent_session_id)?.source === 'subagent' ? word(r.parent_session_id) : null, finished: Boolean(ended),
            tokens: count(r.input_tokens) + count(r.output_tokens) + count(r.cache_write_tokens), tool_calls: count(r.tool_call_count) }]);
        } else {
          const [root, project] = placeOf(r.cwd, worktreeMap); // the root of a project or a worktree only, never the folder itself
          found.push([table, { ...both, project, cwd: root, kind: !source ? null : HEADLESS.includes(source) ? 'headless' : 'main', entrypoint: source, ended_at: ended,
            input_tokens: count(r.input_tokens), output_tokens: count(r.output_tokens), cache_read_tokens: count(r.cache_read_tokens), cache_creation_tokens: count(r.cache_write_tokens) }]);
        }
      }
    }); } catch (e) { errors.push(`hermes ${name}: ${reason(e)}`); continue; }
    for (const [table, row] of found) if (!isClaude(table, row.id)) { insert(db, table, row); seen[table].add(row.id); }
  }
  for (const table of ['sessions', 'subagents']) for (const r of db.prepare(`select id, last_at from ${table} where source = 'hermes'`).all())
    if (!seen[table].has(r.id) && (errors.length === boardErrors || r.last_at < since[table])) db.prepare(`delete from ${table} where id = ?`).run(r.id);
  markWaits(db, now);
  const list = [...missing].sort();
  return { errors, findings: list.length ? [{ key: 'global|hermes-columns', project: 'global', category: 'harness', severity: 'cleanup', title: `The database of Hermes has other columns: ${list.length} not found`,
    evidence: `Not found: ${list.join(', ')}\nThe facts that come from them are not shown. The other facts are.`, fix: 'In the folder of the control plane: compare COLUMNS in src/hermes.mjs with the tables of the installed Hermes version.' }] : [] };
}

// With the switch off, the rows of an earlier scan leave the store, and the lines of the recorder go. No file of Hermes is opened.
export function clearHermes(db) {
  for (const table of ['sessions', 'subagents']) db.prepare(`delete from ${table} where source = 'hermes'`).run();
  for (const table of ['hermes_cards', 'hermes_waits']) db.prepare(`delete from ${table}`).run();
  fs.rmSync(waitsPath(), { force: true }); dropWaits();
}
