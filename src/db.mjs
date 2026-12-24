// The one local store. Each table is a view of the machine at the last scan, except events, samples,
// context_history, audit_runs, hermes_waits and findings, which keep time.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dbPath, ensureDataDir } from './paths.mjs';

const SCHEMA = `
create table if not exists meta (key text primary key, value text);
create table if not exists projects (path text primary key, name text, remote text, default_branch text, head_branch text,
  dirty_count int, unpushed_count int, has_ci int, scanned_at text);
create table if not exists branches (project text, name text, merged int, upstream_gone int, has_upstream int, worktree text, last_commit_at text,
  primary key (project, name));
create table if not exists worktrees (project text, path text, branch text, dirty_count int, is_main int, is_runner int, primary key (project, path));
create table if not exists commits (project text, sha text, at text, subject text, primary key (project, sha));
create table if not exists sessions (id text primary key, project text, cwd text, kind text, entrypoint text, model text, first_at text, last_at text,
  ended_at text, input_tokens int default 0, output_tokens int default 0, cache_read_tokens int default 0, cache_creation_tokens int default 0,
  context_tokens int default 0, compactions int default 0, tool_counts text default '{}', files_edited int default 0, last_tool text,
  waiting text, transcript text, offset int default 0, size int default 0, last_msg text, bg_open text default '[]',
  source text not null default 'claude', running_tool text, context_window int);
create table if not exists events (id integer primary key, session_id text, event text, at text, cwd text, tool text, detail text);
create index if not exists events_session on events (session_id, at);
create table if not exists runners (project text primary key, state text, reason text, pid int, active int, runs int, sessions int, memory_gb real, at text);
create table if not exists workstreams (project text, name text, item text, title text, backlog text, run int, branch text, worktree text, model text,
  pid int, stage text, commits int, pushed int, peak_rss_gb real, cost_usd real, started_at text, ended_at text, result text, blocked int,
  blocker_file text, last_tool text, worktree_left int, primary key (project, name));
create table if not exists queue_items (project text, id text, status text, title text, backlog text, pr int, primary key (project, id));
create table if not exists backlog_items (project text, source text, id text, title text, detail text, status text, position int, primary key (project, source, id));
create table if not exists ci_runs (project text, run_id int, branch text, workflow text, status text, conclusion text, event text, sha text,
  created_at text, updated_at text, duration_s int, current_job text, failed_job text, fork int, primary key (project, run_id));
create table if not exists context_files (project text, path text, kind text, lines int, bytes int, chars int, char_limit int, primary key (project, path));
create table if not exists context_history (day text, project text, path text, lines int, bytes int, primary key (day, project, path));
create table if not exists samples (at text primary key, cpu_pct real, mem_used_gb real, mem_total_gb real, runner_rss_gb real);
create table if not exists session_prs (session_id text, repo text, number int, at text, primary key (session_id, repo, number));
create table if not exists prs (project text, number int, branch text, state text, draft int, comments int, title text, sha text, created_at text, updated_at text,
  merged_at text, primary key (project, number));
create table if not exists subagents (id text primary key, session_id text, type text, model text, first_at text, last_at text, finished int default 0,
  tokens int default 0, context_tokens int default 0, tool_calls int default 0, last_tool text, last_msg text, offset int default 0, size int default 0, parent_id text,
  source text not null default 'claude', running_tool text, context_window int);
create table if not exists hermes_cards (board text, id text, title text, project text, stage text, running int, lost int, wait text, done int, approved int, pr int,
  session_id text, created_at text, started_at text, ended_at text, primary key (board, id));
create table if not exists hermes_waits (id integer primary key, session_id text, kind text, at text);
create table if not exists limits (name text primary key, used_pct real, resets_at text, seen_at text);
create table if not exists claims (finding_id int primary key, root text, pr int, at text, session_id text);
create table if not exists finding_marks (finding_id int primary key, seen_at text, shelved_until text);
create table if not exists backlog_requests (id integer primary key, project text, kind text, item_id text, before_id text, title text, detail text,
  created_at text, state text, closed_at text);
create unique index if not exists backlog_requests_open on backlog_requests (project, item_id, kind) where state = 'open';
create table if not exists audit_runs (project text, at text, seconds real, input_tokens int, output_tokens int, cache_read_tokens int,
  cache_creation_tokens int, result text, timed_out int, signature text, kept int, dropped int, primary key (project, at));
create table if not exists findings (id integer primary key, key text unique, project text, category text, severity text, title text, evidence text,
  fix text, first_seen text, last_seen text, closed_at text);
`;

export function openDb(file = dbPath()) {
  if (file === dbPath()) ensureDataDir();
  const db = new DatabaseSync(file);
  if (file !== ':memory:') fs.chmodSync(file, 0o600);
  // The wait first: while another process closes the store, its checkpoint locks the file, and a first statement with
  // no wait fails at once with "database is locked" (B16: the audit process stopped before it started the command).
  db.exec('pragma busy_timeout = 5000; pragma journal_mode = wal;');
  db.exec(SCHEMA);
  // A column that a later version added to a table of an older store.
  const column = (table, name, type) => { if (!db.prepare(`pragma table_info(${table})`).all().some((c) => c.name === name)) { try { db.exec(`alter table ${table} add column ${name} ${type}`); } catch { /* the scan and the server added it at the same moment */ } } };
  column('sessions', 'last_msg', 'text'); column('sessions', 'bg_open', "text default '[]'"); column('subagents', 'parent_id', 'text'); column('queue_items', 'pr', 'int');
  for (const t of ['sessions', 'subagents']) { column(t, 'source', "text not null default 'claude'"); column(t, 'running_tool', 'text'); column(t, 'context_window', 'int'); } // docs/specs/hermes-source.md
  for (const c of ['chars', 'char_limit']) column('context_files', c, 'int'); // docs/specs/hermes-source.md, section 11
  column('ci_runs', 'fork', 'int'); // no default: a row of an older store keeps null, and null counts as a fork run
  for (const ext of ['-wal', '-shm']) { try { fs.chmodSync(file + ext, 0o600); } catch { /* not there yet */ } }
  return db;
}

// Replace the rows of one project in a table with a new set: the table shows the state of now.
export function replaceRows(db, table, project, rows) {
  db.prepare(`delete from ${table} where project = ?`).run(project);
  for (const row of rows) insert(db, table, { project, ...row });
}
export function insert(db, table, row, verb = 'insert or replace') {
  const keys = Object.keys(row);
  db.prepare(`${verb} into ${table} (${keys.join(',')}) values (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => norm(row[k])));
}
const norm = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);
export const getMeta = (db, key) => db.prepare('select value from meta where key = ?').get(key)?.value;
export const setMeta = (db, key, value) => insert(db, 'meta', { key, value: String(value) });
