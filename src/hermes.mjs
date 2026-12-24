// Hermes as a second source: its sessions, its headless runs and its subagents (docs/specs/hermes-source.md).
// The scan calls this file only while the switch "hermes" is on. It reads the state.db of the default profile and of
// each other profile, and never writes to Hermes. Each column that it reads is named in COLUMNS: no message, no
// prompt, no answer, no reasoning, no title and no input of a tool leaves the database of Hermes.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { hermesDir } from './paths.mjs';
import { insert } from './db.mjs';
import { placeOf } from './git.mjs';

const DAY = 86400000;
const LOCK_WAIT_MS = 100; // a database that is locked keeps its old rows: the next scan is 30 seconds away
const HEADLESS = ['oneshot', 'cron', 'kanban']; // a run with no person in it; each other source is a chat
const NAME = /^[A-Za-z0-9_.:\-]{1,80}$/; // one word, so not a sentence and not a path (as in src/sessions.mjs)
const MODEL = /^[A-Za-z0-9_.:\-]{1,60}(\/[A-Za-z0-9_.:\-]{1,60})?$/; // some providers put their name first: "provider/model"
const COLUMNS = {
  sessions: ['id', 'source', 'parent_session_id', 'model', 'started_at', 'ended_at', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'tool_call_count', 'cwd', 'model_config'],
  messages: ['id', 'session_id', 'role', 'timestamp', 'active', 'tool_calls', 'tool_call_id'],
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
const reason = (e) => (e.own ? e.message : e.errcode === 5 || e.errcode === 6 ? 'the database is locked' : 'the database cannot be read');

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
  const has = {};
  for (const [table, names] of Object.entries(COLUMNS)) {
    const there = new Set(h.prepare(`pragma table_info(${table})`).all().map((c) => c.name));
    has[table] = (...columns) => columns.every((c) => there.has(c));
    for (const c of names) if (!there.has(c)) missing.add(`${table}.${c}`);
  }
  if (!has.sessions('id')) throw Object.assign(new Error('it has no table of sessions that this version knows'), { own: true });
  const col = (c) => (has.sessions(c) ? c : `null as ${c}`);
  const config = (field, name) => (has.sessions('model_config') ? `case when json_valid(model_config) then json_extract(model_config, '${field}') end as ${name}` : `null as ${name}`);
  const rows = h.prepare(`select ${COLUMNS.sessions.filter((c) => c !== 'model_config').map(col).join(', ')},
    ${config('$._usage_anchor.prompt_tokens', 'context_tokens')}, ${config('$._context_route.context_length', 'context_window')} from sessions`).all();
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

// Read each database of Hermes and write its sessions and subagents into the store. It returns the errors (a database
// that could not be read keeps its old rows) and the findings (a new version of Hermes has other columns).
export function scanHermes(db, worktreeMap, now = Date.now(), days = 14) {
  const errors = []; const missing = new Set(); const seen = { sessions: new Set(), subagents: new Set() };
  const since = { sessions: new Date(now - days * DAY).toISOString(), subagents: new Date(now - DAY).toISOString() };
  const isClaude = (table, id) => db.prepare(`select 1 from ${table} where id = ? and source = 'claude'`).get(id);
  for (const [name, file] of databases()) {
    let h; const found = [];
    try {
      h = openHermes(file);
      const { rows, lastAt, tools } = readSessions(h, missing); const byId = new Map(rows.map((r) => [r.id, r]));
      // The session at the top of a subagent: a subagent can start another one. `up` stops a loop in bad data.
      const topOf = (r) => { let id = r.parent_session_id; for (let up = 0; up < 20 && byId.get(id)?.source === 'subagent' && byId.get(id).parent_session_id; up++) id = byId.get(id).parent_session_id; return id; };
      for (const r of rows) {
        const id = word(r.id); const table = r.source === 'subagent' ? 'subagents' : 'sessions'; if (!id) continue;
        const first = time(r.started_at); const at = lastAt(id) || first; const ended = time(r.ended_at);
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
    } catch (e) { errors.push(`hermes ${name}: ${reason(e)}`); continue; } finally { h?.close(); }
    for (const [table, row] of found) if (!isClaude(table, row.id)) { insert(db, table, row); seen[table].add(row.id); }
  }
  for (const table of ['sessions', 'subagents']) for (const r of db.prepare(`select id, last_at from ${table} where source = 'hermes'`).all())
    if (!seen[table].has(r.id) && (!errors.length || r.last_at < since[table])) db.prepare(`delete from ${table} where id = ?`).run(r.id);
  const list = [...missing].sort();
  return { errors, findings: list.length ? [{ key: 'global|hermes-columns', project: 'global', category: 'harness', severity: 'cleanup', title: `The database of Hermes has other columns: ${list.length} not found`,
    evidence: `Not found: ${list.join(', ')}\nThe facts that come from them are not shown. The other facts are.`, fix: 'In the folder of the control plane: compare COLUMNS in src/hermes.mjs with the tables of the installed Hermes version.' }] : [] };
}

// With the switch off, the rows of an earlier scan leave the store. No file of Hermes is opened.
export function clearHermes(db) {
  for (const table of ['sessions', 'subagents']) db.prepare(`delete from ${table} where source = 'hermes'`).run();
}

// scanSubagents (src/sessions.mjs) deletes each subagent that has no file of Claude Code. The rows of Hermes come back
// after it, in the same transaction, so that a database that is locked in this scan keeps its rows.
export function keepHermes(db, fn) {
  const rows = db.prepare("select * from subagents where source = 'hermes'").all();
  const result = fn();
  for (const r of rows) insert(db, 'subagents', r, 'insert or ignore');
  return result;
}
