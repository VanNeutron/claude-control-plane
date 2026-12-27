// Hermes as a second source (docs/specs/hermes-source.md). Each database here is made for the test with invented data.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { machine, repo, write, sh, snapshot, dump, SECRET } from './helpers.mjs';
import { openDb, insert } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { scanHermes } from '../src/hermes.mjs';
import { buildState } from '../src/view.mjs';
import { thresholds, REPO } from '../src/paths.mjs';

const MIN = 60; const nowS = () => Date.now() / 1000;
const iso = (s) => new Date(s * 1000).toISOString();
const plain = (v) => JSON.parse(JSON.stringify(v));
const SESSIONS = { id: 'text primary key', source: 'text', parent_session_id: 'text', model: 'text', model_config: 'text', started_at: 'real', ended_at: 'real', end_reason: 'text', last_activity_at: 'real',
  tool_call_count: 'int default 0', input_tokens: 'int default 0', output_tokens: 'int default 0', cache_read_tokens: 'int default 0', cache_write_tokens: 'int default 0', cwd: 'text', title: 'text' };
const MESSAGES = { id: 'integer primary key autoincrement', session_id: 'text', role: 'text', content: 'text', tool_call_id: 'text', tool_calls: 'text', tool_name: 'text', timestamp: 'real', active: 'int not null default 1' };

// A Hermes folder in the test machine. `without` leaves out columns, as another version of Hermes would.
function hermes(dirs) {
  const root = path.join(dirs.root, 'hermes'); fs.mkdirSync(root, { recursive: true }); process.env.CONTROL_HERMES_DIR = root;
  const file = (profile) => (profile ? path.join(root, 'profiles', profile, 'state.db') : path.join(root, 'state.db'));
  const open = (profile, { wal = true, without = [] } = {}) => {
    fs.mkdirSync(path.dirname(file(profile)), { recursive: true }); const h = new DatabaseSync(file(profile)); if (wal) h.exec('pragma journal_mode = wal');
    const table = (name, cols) => h.exec(`create table ${name} (${Object.entries(cols).filter(([c]) => !without.includes(`${name}.${c}`)).map(([c, t]) => `${c} ${t}`).join(', ')});`);
    table('sessions', SESSIONS); table('messages', MESSAGES); if (!without.includes('messages.session_id') && !without.includes('messages.timestamp')) h.exec('create index m1 on messages (session_id, timestamp)');
    h.exec('create index m2 on messages (session_id, id)');
    const add = (name, row) => { const keys = Object.keys(row).filter((c) => !without.includes(`${name}.${c}`)); h.prepare(`insert into ${name} (${keys}) values (${keys.map(() => '?')})`).run(...keys.map((c) => row[c])); };
    return { h, close: () => h.close(), session: (row) => add('sessions', row), message: (row) => add('messages', row),
      call: (session_id, timestamp, ...calls) => add('messages', { session_id, role: 'assistant', timestamp, tool_calls: JSON.stringify(calls.map(([id, name]) => ({ id, call_id: id, type: 'function', function: { name, arguments: '{}' } }))) }),
      result: (session_id, timestamp, tool_call_id, tool_name) => add('messages', { session_id, role: 'tool', timestamp, tool_call_id, tool_name }) };
  };
  return { root, file, open };
}
const config = (tokens, window) => JSON.stringify({ provider: 'x', _usage_anchor: { prompt_tokens: tokens }, _context_route: { context_length: window } });
const run = () => { const r = scan({ ci: false, limits: { hermes: true } }); return { errors: r.errors, db: openDb() }; };
const rows = (db, table, cols) => plain(db.prepare(`select ${cols} from ${table} where source = 'hermes' order by id`).all());
const chat = (id, over = {}) => ({ id, source: 'local', model: 'm-1', started_at: nowS() - 60, ...over });

test('HERMES-1 a chat, a headless run with two parallel subagents, a run that ended and a run that went silent: kind, parent, tool, sign of life, context, tokens', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop'); const x = hermes(dirs); const t = nowS();
  const d = x.open();
  // A chat in no project. The start of the turn stands in last_activity_at; the last message is newer.
  d.session({ id: 'chat', source: 'telegram', model: 'm-1', model_config: config(50000, 200000), started_at: t - 90 * MIN, last_activity_at: t - 90 * MIN, input_tokens: 7, output_tokens: 11, cache_read_tokens: 900, cache_write_tokens: 5, cwd: dirs.root });
  d.message({ session_id: 'chat', role: 'user', timestamp: t - 300 }); d.call('chat', t - 200, ['c1', 'read_file']); d.result('chat', t - 190, 'c1', 'read_file'); d.message({ session_id: 'chat', role: 'assistant', timestamp: t - 180 });
  // A headless run in a folder below the project. Two subagents work for it.
  const deep = path.join(p, 'src', 'deep');
  d.session({ id: 'run', source: 'oneshot', model: 'm-1', model_config: config(250000, 1000000), started_at: t - 100, input_tokens: 1, output_tokens: 2, cwd: deep });
  d.call('run', t - 90, ['r1', 'read_file']); d.result('run', t - 85, 'r1', 'read_file'); d.call('run', t - 80, ['r2', 'delegate_task']);
  for (const [id, tool] of [['sub1', 'terminal'], ['sub2', 'web_search']]) {
    d.session({ id, source: 'subagent', parent_session_id: 'run', model: 'm-2', model_config: '{}', started_at: t - 79, tool_call_count: 3, input_tokens: 10, output_tokens: 20, cache_write_tokens: 3, cache_read_tokens: 500, cwd: deep });
    d.call(id, t - 40, [`${id}a`, 'read_file'], [`${id}b`, tool]); d.result(id, t - 30, `${id}a`, 'read_file');
  }
  d.session({ id: 'subsub', source: 'subagent', parent_session_id: 'sub1', model: 'm-2', started_at: t - 20 });
  d.close();
  const b = x.open('builder'); // another profile
  b.session({ id: 'ended', source: 'oneshot', model: 'provider/m-3', started_at: t - 500, ended_at: t - 120, end_reason: 'cli_close', cwd: p }); b.call('ended', t - 130, ['e1', 'terminal']);
  b.session({ id: 'silent', source: 'kanban', model: 'm-1', started_at: t - 180 * MIN, cwd: p }); b.call('silent', t - 90 * MIN, ['s1', 'terminal']);
  b.close();
  const { db, errors } = run(); assert.deepEqual(errors, []);
  assert.deepEqual(rows(db, 'sessions', 'id, kind, entrypoint, project, cwd, last_at, ended_at, last_tool, running_tool, context_tokens, context_window'), [
    { id: 'chat', kind: 'main', entrypoint: 'telegram', project: null, cwd: null, last_at: iso(t - 180), ended_at: null, last_tool: 'read_file', running_tool: null, context_tokens: 50000, context_window: 200000 },
    { id: 'ended', kind: 'headless', entrypoint: 'oneshot', project: p, cwd: p, last_at: iso(t - 130), ended_at: iso(t - 120), last_tool: 'terminal', running_tool: null, context_tokens: 0, context_window: null },
    { id: 'run', kind: 'headless', entrypoint: 'oneshot', project: p, cwd: p, last_at: iso(t - 80), ended_at: null, last_tool: 'delegate_task', running_tool: 'delegate_task', context_tokens: 250000, context_window: 1000000 },
    { id: 'silent', kind: 'headless', entrypoint: 'kanban', project: p, cwd: p, last_at: iso(t - 90 * MIN), ended_at: null, last_tool: 'terminal', running_tool: 'terminal', context_tokens: 0, context_window: null }]);
  assert.deepEqual(plain(db.prepare("select model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, first_at from sessions where id = 'chat'").get()),
    { model: 'm-1', input_tokens: 7, output_tokens: 11, cache_read_tokens: 900, cache_creation_tokens: 5, first_at: iso(t - 90 * MIN) });
  assert.equal(db.prepare("select model from sessions where id = 'ended'").get().model, 'provider/m-3');
  const sub = { session_id: 'run', type: null, model: 'm-2', finished: 0, tool_calls: 3, tokens: 33, last_at: iso(t - 30) };
  assert.deepEqual(rows(db, 'subagents', 'id, session_id, parent_id, type, model, finished, tool_calls, tokens, last_at, running_tool'), [
    { id: 'sub1', parent_id: null, ...sub, running_tool: 'terminal' }, { id: 'sub2', parent_id: null, ...sub, running_tool: 'web_search' },
    { id: 'subsub', parent_id: 'sub1', ...sub, tool_calls: 0, tokens: 0, last_at: iso(t - 20), running_tool: null }].map((r) => plain(r)));

  // The JSON of the dashboard names the source of each one.
  const st = buildState(db, thresholds()); const shop = st.projects[0];
  assert.deepEqual(st.noProject.sessions.map((s) => [s.id, s.source, s.where, s.contextPct, s.tokens]), [['chat', 'hermes', 'telegram', 25, 23]]);
  assert.deepEqual(st.noProject.headless, []);
  assert.deepEqual(shop.sessions, [], 'a headless run is not a main session'); assert.equal(shop.active, true);
  assert.deepEqual(shop.headless.map((s) => [s.id, s.source, s.live, s.silent, s.runningTool, s.contextPct, s.subagents]), [
    ['run', 'hermes', true, false, 'delegate_task', 25, 3], ['ended', 'hermes', false, false, null, 0, 0], ['silent', 'hermes', false, true, 'terminal', 0, 0]]);
  assert.deepEqual(shop.headless[0].agents.map((a) => [a.id, a.source, a.live, a.runningTool, a.children.map((c) => c.id)]).sort(), [['sub1', 'hermes', true, 'terminal', ['subsub']], ['sub2', 'hermes', true, 'web_search', []]]);
  db.close();
});

test('HERMES-2 the tool that runs now: a later message, a rewound call, the first open call of several', () => {
  const dirs = machine(); const x = hermes(dirs); const t = nowS(); const d = x.open();
  d.session(chat('answered')); d.call('answered', t - 9, ['a1', 'terminal']); d.message({ session_id: 'answered', role: 'user', timestamp: t - 8 });
  d.session(chat('rewound')); d.message({ session_id: 'rewound', role: 'assistant', timestamp: t - 7, active: 0, tool_calls: JSON.stringify([{ id: 'w1', function: { name: 'terminal' } }]) });
  d.session(chat('second')); d.call('second', t - 9, ['b1', 'one'], ['b2', 'two'], ['b3', 'three']); d.result('second', t - 8, 'b1', 'one'); d.result('second', t - 7, 'b3', 'three');
  d.session(chat('noid')); d.message({ session_id: 'noid', role: 'assistant', timestamp: t - 7, tool_calls: '[{"function":{"name":"terminal"}}]' });
  // Broken data gives no tool and no error: text that is not JSON, a list of texts, an object with no function.
  for (const [id, text] of [['bad1', '{half'], ['bad2', '["a text", 5]'], ['bad3', '[{"function":"x"}]'], ['bad4', '[{"id":"q","function":{"name":"two words"}}]']]) { d.session(chat(id, { model_config: '{half' })); d.message({ session_id: id, role: 'assistant', timestamp: t - 5, tool_calls: text }); }
  d.close(); const { db, errors } = run(); assert.deepEqual(errors, []);
  assert.deepEqual(rows(db, 'sessions', 'id, running_tool').map((r) => [r.id, r.running_tool]), [['answered', null], ['bad1', null], ['bad2', null], ['bad3', null], ['bad4', null], ['noid', 'terminal'], ['rewound', null], ['second', 'two']]);
  db.close();
});

test('HERMES-3 the switch is off by default; with it off no file of Hermes is opened, and the rows of an earlier scan go', () => {
  assert.equal(JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'thresholds.json'), 'utf8')).hermes.value, false);
  const dirs = machine(); repo(dirs, 'Shop'); const x = hermes(dirs); const d = x.open(); d.session(chat('one')); d.session(chat('two', { source: 'subagent', parent_session_id: 'one' })); d.close(); x.open('builder').close();
  const touched = []; const names = ['openSync', 'readFileSync', 'readdirSync', 'existsSync', 'statSync', 'lstatSync', 'realpathSync'];
  const spies = names.map((n) => { const real = fs[n]; return mock.method(fs, n, function spy(f, ...a) { if (String(f).startsWith(x.root)) touched.push(n); return real.call(this, f, ...a); }); });
  const count = (db) => { const n = ['sessions', 'subagents'].map((t) => rows(db, t, 'id').length); db.close(); return n; };
  try {
    assert.deepEqual(count(run().db), [1, 1]); assert.ok(touched.includes('openSync'), 'the spy sees the files while the switch is on');
    touched.length = 0;
    // SQLite opens its file itself, not with fs. A database that is damaged now would give an error, so no error means that nothing read it.
    for (const f of [x.file(), x.file('builder')]) fs.writeFileSync(f, 'not a database, but long enough for a header');
    for (const limits of [{}, { hermes: false }, { hermes: 'true' }, { hermes: 1 }]) assert.deepEqual(scan({ ci: false, limits }).errors, []);
    assert.deepEqual(touched, []); assert.deepEqual(count(openDb()), [0, 0]);
    const { errors, db } = run(); db.close(); assert.deepEqual(errors, ['hermes default: the database cannot be read', 'hermes profile builder: the database cannot be read'], 'with the switch on the damage shows');
  } finally { for (const s of spies) s.mock.restore(); }
});

test('HERMES-4 no Hermes folder, no database and an empty profile are no error; a database that goes takes its rows with it', () => {
  const dirs = machine(); process.env.CONTROL_HERMES_DIR = path.join(dirs.root, 'nothing');
  let r = run(); assert.deepEqual(r.errors, []); r.db.close(); assert.ok(!fs.existsSync(process.env.CONTROL_HERMES_DIR));
  const x = hermes(dirs); fs.mkdirSync(path.join(x.root, 'profiles', 'empty'), { recursive: true });
  const d = x.open('builder'); d.session(chat('one')); d.close();
  r = run(); assert.deepEqual([r.errors, rows(r.db, 'sessions', 'id')], [[], [{ id: 'one' }]]); r.db.close();
  fs.rmSync(x.file('builder'));
  r = run(); assert.deepEqual([r.errors, rows(r.db, 'sessions', 'id')], [[], []]); r.db.close();
});

test('HERMES-5 a locked database keeps its old rows and gives one error; the other databases are read', () => {
  const dirs = machine(); const x = hermes(dirs); const d = x.open(undefined, { wal: false }); d.session(chat('one')); d.session(chat('sub', { source: 'subagent', parent_session_id: 'one' }));
  const b = x.open('builder'); b.session(chat('two'));
  run().db.close();
  d.h.exec("begin exclusive; update sessions set model = 'm-9'"); b.session(chat('three'));
  const r = run(); assert.deepEqual(r.errors, ['hermes default: the database is locked']);
  assert.deepEqual(rows(r.db, 'sessions', 'id, model'), [{ id: 'one', model: 'm-1' }, { id: 'three', model: 'm-1' }, { id: 'two', model: 'm-1' }]);
  assert.deepEqual(rows(r.db, 'subagents', 'id'), [{ id: 'sub' }], 'the step of the Claude Code subagents does not delete it');
  assert.ok(r.db.prepare("select 1 from findings where key = 'global|scan-errors' and closed_at is null").get()); r.db.close();
  d.h.exec('commit'); d.close(); b.close();
  const again = run(); assert.deepEqual(again.errors, []); assert.equal(rows(again.db, 'sessions', 'model')[0].model, 'm-9'); again.db.close();
});

test('HERMES-6 a missing column gives fewer facts and one finding, never a failed scan', () => {
  for (const without of [['sessions.model_config'], ['messages.tool_calls'], ['messages.active'], ['messages.tool_call_id'], ['messages.timestamp'], ['sessions.ended_at'], ['sessions.source'], ['sessions.cwd', 'sessions.input_tokens']]) {
    const dirs = machine(); const x = hermes(dirs); const t = nowS();
    for (const profile of [undefined, 'builder']) { const d = x.open(profile, { without }); const id = `s-${profile || 'default'}`; d.session(chat(id, { model_config: config(10, 100), input_tokens: 5 })); d.call(id, t - 5, ['a', 'terminal']); d.close(); }
    const { db, errors } = run(); assert.deepEqual(errors, [], String(without));
    assert.equal(rows(db, 'sessions', 'id').length, 2, String(without));
    const f = db.prepare("select title, evidence from findings where key like '%hermes%' and closed_at is null").all();
    assert.equal(f.length, 1); assert.match(f[0].title, new RegExp(`${without.length} not found$`)); for (const c of without) assert.ok(f[0].evidence.includes(c));
    if (without[0] === 'sessions.source') assert.equal(rows(db, 'sessions', 'kind')[0].kind, null, 'with no source, a run is not shown as a chat');
    if (without[0] === 'sessions.model_config') assert.equal(rows(db, 'sessions', 'running_tool')[0].running_tool, 'terminal', 'the other facts stay');
    db.close();
  }
  // No table that this version knows: an error, not a failed scan. The finding closes when the columns are there.
  const dirs = machine(); const x = hermes(dirs); const h = new DatabaseSync(x.file()); h.exec('create table other (a)'); h.close();
  let r = run(); assert.deepEqual(r.errors, ['hermes default: it has no table of sessions that this version knows']); r.db.close();
  fs.rmSync(x.file()); x.open().close(); r = run(); assert.deepEqual(r.errors, []);
  assert.equal(r.db.prepare("select count(*) n from findings where key like '%hermes%' and closed_at is null").get().n, 0); r.db.close();
});

test('HERMES-7 the scan writes nothing to Hermes: with no -wal and -shm it makes none; a -wal with no -shm is not opened', () => {
  const dirs = machine(); const x = hermes(dirs); const d = x.open(); d.session(chat('one')); d.h.exec('pragma wal_checkpoint(truncate)'); d.session(chat('two'));
  // While Hermes has the database open, the rows of the -wal file count.
  const live = [snapshot(x.root)[x.file()], snapshot(x.root)[`${x.file()}-wal`]];
  let r = run(); assert.deepEqual([r.errors, rows(r.db, 'sessions', 'id')], [[], [{ id: 'one' }, { id: 'two' }]]); r.db.close();
  assert.deepEqual([snapshot(x.root)[x.file()], snapshot(x.root)[`${x.file()}-wal`]], live);
  // A copy of the two files with no -shm: SQLite would have to make it.
  const part = path.join(x.root, 'profiles', 'copy'); fs.mkdirSync(part, { recursive: true }); for (const e of ['', '-wal']) fs.copyFileSync(x.file() + e, path.join(part, `state.db${e}`));
  d.close(); assert.deepEqual(fs.readdirSync(x.root).sort(), ['profiles', 'state.db'], 'Hermes closed the database: its two files are gone');
  const before = snapshot(x.root); r = run();
  assert.deepEqual(r.errors, ['hermes profile copy: its -wal file has no -shm file']); assert.deepEqual(rows(r.db, 'sessions', 'id'), [{ id: 'one' }, { id: 'two' }]); r.db.close();
  assert.deepEqual(snapshot(x.root), before);
  // A folder name that is special in an address does not break the address of the immutable read.
  const odd = path.join(dirs.root, 'a?b#c%20d e'); fs.mkdirSync(odd); fs.copyFileSync(x.file(), path.join(odd, 'state.db')); process.env.CONTROL_HERMES_DIR = odd;
  r = run(); assert.deepEqual([r.errors, rows(r.db, 'sessions', 'id').length, fs.readdirSync(odd)], [[], 2, ['state.db']]); r.db.close();
});

test('HERMES-8 the step takes less than 1 second on a store with 10,000 messages', (t) => {
  const dirs = machine(); const x = hermes(dirs); const d = x.open(); const now = nowS(); const text = 'x'.repeat(4000);
  d.h.exec('begin');
  for (let s = 0; s < 50; s++) {
    d.session(chat(`s${s}`, { source: s % 5 ? 'local' : 'subagent', parent_session_id: s % 5 ? null : `s${s + 1}`, model_config: config(s, 1000) }));
    for (let m = 0; m < 100; m++) { d.message({ session_id: `s${s}`, role: 'assistant', timestamp: now - 200 + m, content: text, tool_calls: JSON.stringify([{ id: `c${m}`, function: { name: 'terminal', arguments: text } }]) }); d.message({ session_id: `s${s}`, role: 'tool', timestamp: now - 200 + m, tool_call_id: `c${m}`, content: text }); }
  }
  d.h.exec('commit'); assert.equal(d.h.prepare('select count(*) n from messages').get().n, 10000); d.close();
  const db = openDb(); const a = performance.now(); const r = scanHermes(db, []); const ms = performance.now() - a;
  t.diagnostic(`the Hermes step took ${ms.toFixed(1)} ms`);
  assert.deepEqual(r.errors, []); assert.deepEqual([rows(db, 'sessions', 'id').length, rows(db, 'subagents', 'id').length], [40, 10]); db.close();
  assert.ok(ms < 1000, `${ms} ms`);
});

test('HERMES-9 Claude Code keeps its rows and its fields beside Hermes: the source, the window, an id that both have', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop'); const at = new Date().toISOString();
  write(path.join(dirs.claude, 'projects', 'x', 'same.jsonl'), `${JSON.stringify({ type: 'assistant', sessionId: 'same', cwd: p, entrypoint: 'cli', timestamp: at, uuid: 'u', message: { id: 'm', model: 'claude-opus-5-5', usage: { input_tokens: 100000, output_tokens: 1 }, content: [] } })}\n`);
  const x = hermes(dirs); const d = x.open(); d.session(chat('same', { cwd: p, input_tokens: 9 })); d.session(chat('other', { cwd: p, model_config: config(100000, 200000) })); d.close();
  const { db, errors } = run(); assert.deepEqual(errors, []); const st = buildState(db, thresholds());
  assert.deepEqual(st.projects[0].sessions.map((s) => [s.id, s.source, s.where, s.contextPct, s.tokens]), [['same', 'claude', 'cli', 10, 100001], ['other', 'hermes', 'local', 50, 0]]);
  assert.equal(st.totals.sessions, 2); db.close();
  // Off again: the row of Claude Code is as before.
  scan({ ci: false }); const off = openDb(); assert.deepEqual(buildState(off, thresholds()).projects[0].sessions.map((s) => s.id), ['same']); off.close();
});

test('HERMES-10 a store of an older version gets the new columns, and its rows are of Claude Code', () => {
  const dirs = machine(); const file = path.join(dirs.data, 'old.db'); const old = new DatabaseSync(file);
  old.exec("create table sessions (id text primary key); create table subagents (id text primary key); insert into sessions values ('a'); insert into subagents values ('b')"); old.close();
  const db = openDb(file); for (const t of ['sessions', 'subagents']) assert.deepEqual(plain(db.prepare(`select source, running_tool, context_window from ${t}`).get()), { source: 'claude', running_tool: null, context_window: null });
  assert.ok(dump(db)); db.close();
});

// --- The Kanban boards of Hermes (docs/specs/hermes-source.md, section 9) ---
const TASKS = { id: 'text primary key', title: 'text', body: 'text', status: 'text', block_kind: 'text', current_run_id: 'int', workspace_path: 'text', branch_name: 'text', created_at: 'int', started_at: 'int', completed_at: 'int', result: 'text' };
const RUNS = { id: 'integer primary key', task_id: 'text', outcome: 'text', started_at: 'int', ended_at: 'int', worker_pid: 'int', claim_expires: 'int', summary: 'text', error: 'text', metadata: 'text' };
const EVENTS = { id: 'integer primary key', task_id: 'text', run_id: 'int', kind: 'text', payload: 'text' };
// A board in the Hermes folder of the test. slug null: the default board. A run with a session gets the event that names it.
function board(x, slug = null, { without = [] } = {}) {
  const file = slug ? path.join(x.root, 'kanban', 'boards', slug, 'kanban.db') : path.join(x.root, 'kanban.db');
  fs.mkdirSync(path.dirname(file), { recursive: true }); const h = new DatabaseSync(file); h.exec('pragma journal_mode = wal');
  for (const [name, cols] of [['tasks', TASKS], ['task_runs', RUNS], ['task_events', EVENTS]]) h.exec(`create table ${name} (${Object.entries(cols).filter(([c]) => !without.includes(`${name}.${c}`)).map(([c, t]) => `${c} ${t}`).join(', ')})`);
  const add = (name, row) => { const keys = Object.keys(row).filter((c) => !without.includes(`${name}.${c}`)); return Number(h.prepare(`insert into ${name} (${keys}) values (${keys.map(() => '?')})`).run(...keys.map((c) => row[c])).lastInsertRowid); };
  const t = Math.floor(nowS());
  const run = (task_id, outcome, { session, metadata, ...over } = {}) => {
    const id = add('task_runs', { task_id, outcome, started_at: t - 600, ended_at: outcome ? t - 300 : null, metadata: metadata ? JSON.stringify(metadata) : null, ...over });
    if (session) add('task_events', { task_id, run_id: id, kind: 'owner_admitted', payload: JSON.stringify({ session_id: session }) });
    return id;
  };
  const card = (id, status, over = {}) => add('tasks', { id, title: `Title of ${id}`, status, created_at: t - 3600, ...over });
  const event = (task_id, kind, run_id = null, payload = null) => add('task_events', { task_id, run_id, kind, payload: payload && JSON.stringify(payload) });
  // A block as block_task of Hermes writes it. By a worker: its run ends, and the event names it. By a person, on a card
  // that does not run: with a reason a run of no length that never happened, without one no run at all.
  const asked = (id, kind = 'blocked') => event(id, kind, run(id, 'blocked'), { reason: 'x', kind: null });
  const park = (id, reason, kind = 'blocked') => event(id, kind, reason ? run(id, 'blocked', { started_at: t - 100, ended_at: t - 100 }) : null, { reason, kind: null });
  // Hermes stops a card after failed runs: a crash has its own run and event, and "gave_up" comes with no run.
  const gaveUp = (id) => { event(id, 'crashed', run(id, 'crashed')); event(id, 'gave_up', null, { failures: 2 }); };
  return { h, t, card, run, event, asked, park, gaveUp, current: (id, runId) => h.prepare('update tasks set current_run_id = ? where id = ?').run(runId, id), close: () => h.close() };
}
const cardsOf = (list) => Object.fromEntries(list.map((c) => [c.id, c]));
const facts = (list, ...fields) => Object.fromEntries(list.map((c) => [c.id, fields.map((f) => c[f])]));
const state = (db) => buildState(db, thresholds());
const openKeys = (db) => db.prepare("select key, severity from findings where closed_at is null and key like '%hermes-%' order by key").all().map((f) => `${f.key.split('|')[1]} ${f.severity}`);
const shaOf = (n) => String(n).repeat(40).slice(0, 40);
const pull = (db, project, number, over = {}) => insert(db, 'prs', { project, number, branch: `b${number}`, state: 'OPEN', draft: 0, comments: 0, title: `Change ${number}`, sha: shaOf(number), updated_at: new Date().toISOString(), ...over });
const MERGED = () => ({ state: 'MERGED', merged_at: new Date().toISOString() });
const check = (db, project, number, status, conclusion = null) => insert(db, 'ci_runs', { project, run_id: number, branch: `b${number}`, workflow: 'gates', status, conclusion, event: 'pull_request', sha: shaOf(number), fork: 0, created_at: new Date().toISOString(), duration_s: 5 });
const url = (n, repoName = 'Example/Shop') => ({ published_pr: `https://github.com/${repoName}/pull/${n}` });
// A process that lives until the end of the test, and the number of one that is gone.
const worker = (t) => { const c = spawn('/bin/sleep', ['60'], { stdio: 'ignore' }); t.after(() => c.kill()); return c.pid; };
const gonePid = () => spawnSync('/usr/bin/true').pid;
const shopWithRemote = (dirs) => { const p = repo(dirs, 'Shop'); sh(p, 'git', 'remote', 'add', 'origin', 'https://github.com/example/shop.git'); return p; };

test('HERMES-11 a board gives each stage: queued, building, committed, ci, merged', (t) => {
  const dirs = machine(); const p = shopWithRemote(dirs); const b = board(hermes(dirs), 'shop'); const wt = { workspace_path: path.join(p, '.worktrees', 'one') };
  for (const s of ['todo', 'ready', 'triage', 'scheduled']) b.card(`q-${s}`, s, wt);
  b.card('parked', 'blocked', wt); b.card('gone', 'archived', wt);
  b.card('build', 'running', { ...wt, started_at: b.t }); b.current('build', b.run('build', null, { started_at: b.t, worker_pid: worker(t), session: 's-build' }));
  b.card('starting', 'running', wt); b.run('starting', null, { claim_expires: b.t + 600 }); // claimed, its process is not there yet
  b.card('review', 'review', wt); b.run('review', 'review_requested', { metadata: url(1) });
  b.card('reviewer', 'running', wt); b.run('reviewer', 'review_requested'); b.run('reviewer', null, { started_at: b.t, worker_pid: worker(t) });
  b.card('again', 'running', wt); b.run('again', 'review_requested'); b.run('again', 'changes_requested'); b.run('again', null, { started_at: b.t, worker_pid: worker(t) });
  b.card('ci', 'review', wt); b.run('ci', 'review_requested', { metadata: url(2, 'example/SHOP') });
  b.card('cibranch', 'review', { ...wt, branch_name: 'b3' }); b.run('cibranch', 'review_requested');
  b.card('merged', 'done', { ...wt, completed_at: b.t }); b.run('merged', 'review_requested'); b.run('merged', 'completed', { metadata: { review_outcome: 'approved', ...url(4) } });
  b.card('other', 'review', wt); b.run('other', 'review_requested', { metadata: url(4, 'someone/else') }); // the number is of another repository
  b.close();
  const db0 = openDb(); for (const n of [1, 2, 3]) pull(db0, p, n); pull(db0, p, 4, MERGED()); check(db0, p, 1, 'completed', 'success'); check(db0, p, 2, 'in_progress'); check(db0, p, 3, 'queued'); db0.close();
  const { db, errors } = run(); assert.deepEqual(errors, []); const shop = state(db).projects[0]; const c = cardsOf(shop.cards);
  assert.deepEqual(facts(shop.cards, 'stage', 'stageIndex'), Object.fromEntries([['q-todo', 'queued', 0], ['q-ready', 'queued', 0], ['q-triage', 'queued', 0], ['q-scheduled', 'queued', 0], ['parked', 'queued', 0],
    ['build', 'building', 1], ['starting', 'building', 1], ['again', 'building', 1], ['review', 'committed', 2], ['reviewer', 'committed', 2], ['other', 'committed', 2], ['ci', 'ci', 3], ['cibranch', 'ci', 3], ['merged', 'merged', 4]].map(([id, ...v]) => [id, v])));
  assert.deepEqual(shop.cards.filter((v) => v.wait || v.lost), [], 'no wait and nothing stopped'); assert.deepEqual(openKeys(db), []);
  assert.deepEqual([c.build.live, c.build.session, c.build.title, c.build.board, c.build.source, c.review.live, c.reviewer.live, c.merged.done], [true, 's-build', 'Title of build', 'shop', 'hermes', false, true, true]);
  assert.deepEqual([c.ci.pr, c.ci.change.ci, c.other.pr, c.cibranch.pr], [2, 'running', null, 3]); assert.equal(shop.active, true);
  // The checks end, then the pull request is merged: the card follows with no new read of the board.
  const now = () => cardsOf(state(db).projects[0].cards).ci.stage;
  check(db, p, 2, 'completed', 'success'); assert.equal(now(), 'committed'); pull(db, p, 2, MERGED()); assert.equal(now(), 'merged'); db.close();
});

test('HERMES-12 a board gives each wait; a card that a person parked is not a question', () => {
  const dirs = machine(); const p = shopWithRemote(dirs); const b = board(hermes(dirs)); const wt = { workspace_path: p };
  const ask = { ...wt, block_kind: 'needs_input' };
  b.card('question', 'blocked', ask); b.asked('question');
  b.card('untyped', 'blocked', wt); b.asked('untyped');
  b.card('loop', 'triage', ask); b.asked('loop'); b.event('loop', 'unblocked'); b.asked('loop', 'block_loop_detected');
  b.card('access', 'blocked', { ...wt, block_kind: 'capability' }); b.asked('access');
  b.card('flaky', 'blocked', { ...wt, block_kind: 'transient' }); b.asked('flaky');
  b.card('gaveup', 'blocked', ask); b.asked('gaveup'); b.event('gaveup', 'unblocked'); b.gaveUp('gaveup'); // the kind is left from an older block
  b.card('nospawn', 'blocked', wt); b.event('nospawn', 'gave_up', b.run('nospawn', 'gave_up', { started_at: b.t - 9, ended_at: b.t - 9 })); // no process came: the run has no length, and Hermes did stop
  b.card('labelled', 'blocked', ask); b.gaveUp('labelled'); b.event('labelled', 'blocked', null, { kind: 'needs_input', classified_in_place: true }); // a kind that came later does not park the card
  b.card('reviewq', 'blocked', ask); b.run('reviewq', 'review_requested'); b.asked('reviewq');
  // Parked by a person: no wait, also after a run that asked or failed.
  b.card('parked', 'blocked', wt); b.event('parked', 'blocked', null, { reason: 'initial_status' }); // made as blocked: it waits for the word to start
  b.card('parked2', 'blocked', wt); b.run('parked2', 'review_requested'); b.run('parked2', 'changes_requested'); b.park('parked2');
  b.card('p-reason', 'blocked', wt); b.park('p-reason', 'not before Monday');
  b.card('p-answered', 'blocked', wt); b.asked('p-answered'); b.event('p-answered', 'unblocked'); b.park('p-answered');
  b.card('p-reclaimed', 'blocked', wt); b.event('p-reclaimed', 'reclaimed', b.run('p-reclaimed', 'reclaimed')); b.park('p-reclaimed');
  b.card('p-gaveup', 'blocked', wt); b.gaveUp('p-gaveup'); b.event('p-gaveup', 'unblocked'); b.park('p-gaveup', 'later');
  b.card('p-twice', 'triage', wt); b.park('p-twice', 'later'); b.event('p-twice', 'unblocked'); b.park('p-twice', 'later', 'block_loop_detected');
  b.card('p-twice2', 'triage', wt); b.asked('p-twice2'); b.event('p-twice2', 'unblocked'); b.park('p-twice2', null, 'block_loop_detected');
  b.card('p-dragged', 'triage', wt); b.asked('p-dragged', 'block_loop_detected'); b.event('p-dragged', 'specified'); b.event('p-dragged', 'status'); // it left triage, and a person moved it back
  b.card('answered', 'ready', ask); b.asked('answered'); b.event('answered', 'unblocked'); // Hermes keeps the kind after the answer
  const done = { ...wt, completed_at: b.t }; const ok = { review_outcome: 'approved' };
  b.card('merge', 'done', done); b.run('merge', 'review_requested', { metadata: url(1) }); b.run('merge', 'completed');
  b.card('mergemeta', 'done', done); b.run('mergemeta', 'completed', { metadata: { ...ok, ...url(2) } });
  b.card('draft', 'done', done); b.run('draft', 'completed', { metadata: { ...ok, ...url(3) } });
  b.card('closed', 'done', done); b.run('closed', 'completed', { metadata: { ...ok, ...url(4) } });
  b.card('notyet', 'done', done); b.run('notyet', 'completed', { metadata: url(5) }); // done by its builder: the review is another card
  b.card('small', 'done', done); b.run('small', 'completed', { metadata: { review_outcome: 'not_needed', ...url(6) } }); // a small card has no review
  b.card('noproject', 'blocked', { block_kind: 'needs_input' }); b.asked('noproject'); b.close();
  const db0 = openDb(); for (const n of [1, 2, 5, 6]) pull(db0, p, n); pull(db0, p, 3, { draft: 1 }); pull(db0, p, 4, { state: 'CLOSED' }); db0.close();
  const { db, errors } = run(); assert.deepEqual(errors, []); const st = state(db);
  assert.deepEqual(facts(st.projects[0].cards, 'stage', 'wait'), { question: ['building', 'question'], untyped: ['building', 'question'], loop: ['building', 'question'], access: ['building', 'capability'], flaky: ['building', 'transient'],
    gaveup: ['building', 'gave_up'], nospawn: ['building', 'gave_up'], labelled: ['building', 'gave_up'], reviewq: ['committed', 'question'],
    ...Object.fromEntries(['parked', 'parked2', 'p-reason', 'p-answered', 'p-reclaimed', 'p-gaveup', 'p-twice', 'p-twice2', 'p-dragged'].map((id) => [id, ['queued', null]])), answered: ['queued', null], merge: ['committed', 'merge'], mergemeta: ['committed', 'merge'], draft: ['committed', null], closed: ['committed', null], notyet: ['committed', null], small: ['committed', 'merge'] });
  assert.deepEqual(st.noProject.cards.map((v) => [v.id, v.wait]), [['noproject', 'question']]);
  assert.deepEqual(openKeys(db).sort(), [...['access', 'flaky', 'gaveup', 'labelled', 'loop', 'noproject', 'nospawn', 'question', 'reviewq', 'untyped'].map((id) => `blocked:hermes-default-${id} blocking`), ...['merge', 'mergemeta', 'small'].map((id) => `waiting-merge:hermes-default-${id} blocking`)]);
  assert.deepEqual(st.findings.filter((f) => /merge$/.test(f.title)).map((f) => f.priority), [2, 2, 2]); assert.equal(st.findings.find((f) => /noproject/.test(f.title)).project, 'global');
  // The merge ends the wait and its finding; with the switch off the cards go.
  for (const n of [1, 2, 6]) pull(db, p, n, MERGED()); db.close();
  const r = run(); assert.ok(!openKeys(r.db).some((k) => k.startsWith('waiting-merge'))); assert.equal(cardsOf(state(r.db).projects[0].cards).merge.stage, 'merged'); r.db.close();
  scan({ ci: false }); const off = openDb(); assert.equal(off.prepare('select count(*) n from hermes_cards').get().n, 0); assert.deepEqual(openKeys(off), []); off.close();
});

test('HERMES-13 an approved card with no pull request waits while its branch has work that is not merged', () => {
  const dirs = machine(); const p = shopWithRemote(dirs); const b = board(hermes(dirs));
  const commit = (name) => { sh(p, 'git', 'switch', '-q', '-c', name, 'main'); write(path.join(p, `${name}.txt`), name); sh(p, 'git', 'add', '-A'); sh(p, 'git', 'commit', '-q', '-m', name); sh(p, 'git', 'switch', '-q', 'main'); };
  for (const n of ['local', 'squashed', 'in']) commit(n); sh(p, 'git', 'merge', '-q', '--no-ff', '-m', 'merge', 'in'); sh(p, 'git', 'branch', 'nothing');
  const head = sh(p, 'git', 'rev-parse', 'squashed').trim(); const ok = { review_outcome: 'approved', published_pr: null };
  for (const n of ['local', 'squashed', 'in', 'deleted']) { b.card(n, 'done', { workspace_path: p, branch_name: n, completed_at: b.t }); b.run(n, 'completed', { metadata: { ...ok, head: n === 'squashed' ? head : null } }); }
  b.card('nothing', 'done', { workspace_path: p, branch_name: 'nothing', created_at: b.t + 60, completed_at: b.t + 90 }); b.run('nothing', 'completed', { metadata: ok }); b.close();
  const db0 = openDb(); pull(db0, p, 9, { branch: 'public-name', sha: head, ...MERGED() }); db0.close();
  const { db, errors } = run(); assert.deepEqual(errors, []);
  assert.deepEqual(facts(state(db).projects[0].cards, 'stage', 'wait', 'pr'), { local: ['committed', 'merge', null], squashed: ['merged', null, 9], in: ['committed', null, null], deleted: ['committed', null, null], nothing: ['committed', null, null] }); db.close();
});

test('HERMES-14 a card whose process is gone is "stopped without a word", not building', (t) => {
  const dirs = machine(); const p = repo(dirs, 'Shop'); const b = board(hermes(dirs)); const wt = { workspace_path: p };
  const start = (id, over) => { b.card(id, 'running', wt); b.current(id, b.run(id, null, over)); };
  start('alive', { started_at: b.t, worker_pid: worker(t) });
  start('dead', { started_at: b.t - 60, worker_pid: gonePid() });
  start('reused', { started_at: b.t - 7200, worker_pid: worker(t) }); // the number belongs to a process that started two hours later
  start('never', { started_at: b.t - 3600, claim_expires: b.t - 60 }); // no process came before the end of the claim
  b.card('reviewer', 'running', wt); b.run('reviewer', 'review_requested'); b.run('reviewer', null, { started_at: b.t - 60, worker_pid: gonePid() }); b.close();
  const { db, errors } = run(); assert.deepEqual(errors, []);
  assert.deepEqual(facts(state(db).projects[0].cards, 'stage', 'stageIndex', 'lost', 'live'), { alive: ['building', 1, false, true], dead: ['stopped', 1, true, false], reused: ['stopped', 1, true, false], never: ['stopped', 1, true, false], reviewer: ['stopped', 2, true, false] });
  assert.deepEqual(openKeys(db), ['dead', 'never', 'reused', 'reviewer'].map((id) => `lost:hermes-default-${id} cleanup`));
  assert.match(db.prepare("select title from findings where key like '%hermes-default-dead'").get().title, /stopped without a word/); db.close();
});

test('HERMES-15 the end of a run comes from the board while its session has no end yet; the sources with no person are headless', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop'); const x = hermes(dirs); const t = nowS(); const d = x.open('builder');
  d.session(chat('k-done', { source: 'kanban', cwd: p })); d.call('k-done', t - 20, ['a', 'terminal']);
  for (const s of ['tool', 'webhook', 'push']) d.session(chat(`a-${s}`, { source: s, cwd: p })); d.close();
  const b = board(x, 'shop'); b.card('c', 'done', { workspace_path: p, completed_at: b.t }); b.run('c', 'completed', { ended_at: b.t - 5, session: 'k-done' });
  b.card('m', 'done', { workspace_path: p, completed_at: b.t }); b.run('m', 'completed', { metadata: { worker_session_id: 'k-other' } });
  let r = run(); assert.deepEqual(r.errors, []); let shop = state(r.db).projects[0]; const ended = shop.headless.find((s) => s.id === 'k-done');
  assert.deepEqual([ended.live, ended.endedAt, ended.runningTool], [false, iso(b.t - 5), null]); assert.deepEqual(facts(shop.cards, 'session'), { c: ['k-done'], m: ['k-other'] });
  assert.deepEqual(shop.sessions, []); assert.deepEqual(shop.headless.map((s) => s.where).sort(), ['kanban', 'push', 'tool', 'webhook']); r.db.close();
  // A board that is locked keeps its cards, and the run keeps its end.
  b.h.exec('pragma journal_mode = delete; begin exclusive'); r = run(); assert.deepEqual(r.errors, ['hermes board shop: the database is locked']); shop = state(r.db).projects[0];
  assert.equal(shop.cards.length, 2); assert.equal(shop.headless.find((s) => s.id === 'k-done').live, false); r.db.close(); b.h.exec('commit'); b.close();
  // A board that goes takes its cards with it.
  fs.rmSync(path.join(x.root, 'kanban'), { recursive: true }); r = run(); assert.deepEqual([r.errors, r.db.prepare('select count(*) n from hermes_cards').get().n], [[], 0]); r.db.close();
});

test('HERMES-16 the boards: an archived one is not read, a missing column is one finding, broken data is no error, and nothing is written', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop'); const x = hermes(dirs);
  for (const slug of ['_archived', '_archived/shop-1']) { const a = board(x, slug); a.card('old', 'ready'); a.close(); }
  const one = board(x); one.card('same', 'ready', { workspace_path: p }); one.close();
  const two = board(x, 'two'); two.card('same', 'review', { workspace_path: p }); two.card('bad id', 'ready'); two.card('odd', 'something-new', { title: null });
  two.card('badjson', 'blocked', { block_kind: 'two words' }); two.run('badjson', 'blocked'); two.h.exec("update task_runs set metadata = '{half'; insert into task_events (task_id, run_id, kind, payload) values ('badjson', 1, 'owner_admitted', '{half'), ('badjson', 1, 'blocked', '{half')"); two.close();
  const before = snapshot(x.root); let r = run(); assert.deepEqual(r.errors, []); assert.deepEqual(snapshot(x.root), before);
  assert.deepEqual(plain(r.db.prepare('select board, id, stage, wait from hermes_cards order by board, id').all()), [{ board: 'default', id: 'same', stage: 'queued', wait: null }, { board: 'two', id: 'badjson', stage: 'building', wait: 'question' }, { board: 'two', id: 'odd', stage: 'queued', wait: null }, { board: 'two', id: 'same', stage: 'committed', wait: null }]); r.db.close();
  for (const without of ['tasks.block_kind', 'tasks.workspace_path', 'tasks.completed_at', 'tasks.title', 'task_runs.outcome', 'task_runs.metadata', 'task_runs.task_id', 'task_runs.worker_pid', 'task_events.payload', 'task_events.id', 'task_events.task_id']) {
    const b = board(hermes(machine()), null, { without: [without] }); b.card('c', 'blocked'); b.event('c', 'blocked', b.run('c', 'blocked', { session: 's' })); b.card('p', 'blocked'); b.park('p', 'later'); b.card('r', 'running'); b.run('r', null); b.card('d', 'done', { completed_at: b.t }); b.close();
    r = run(); assert.deepEqual(r.errors, [], without); assert.equal(r.db.prepare('select count(*) n from hermes_cards').get().n, 4, without);
    if (!/^task_runs|title$/.test(without)) assert.deepEqual(plain(r.db.prepare("select id, wait from hermes_cards where id in ('c', 'p') order by id").all()), [{ id: 'c', wait: 'question' }, { id: 'p', wait: null }], without);
    assert.ok(r.db.prepare("select evidence from findings where key = 'global|hermes-columns' and closed_at is null").get().evidence.includes(without)); assert.ok(state(r.db)); r.db.close();
  }
  const z = hermes(machine()); fs.writeFileSync(path.join(z.root, 'kanban.db'), 'not a database, but long enough for a header'); r = run(); assert.deepEqual(r.errors, ['hermes board default: the database cannot be read']); r.db.close();
});

// The recorder gets the JSON that Hermes gives to a shell hook: the kind and the prompt are in "extra".
const record = (dirs, event, over = {}, extra = {}) => execFileSync(path.join(REPO, 'hooks', 'hermes-wait.sh'), { encoding: 'utf8', env: { ...process.env, CONTROL_DATA_DIR: dirs.data },
  input: JSON.stringify({ hook_event_name: event, tool_name: null, tool_input: null, session_id: 'chat', cwd: '/x', profile: 'default', extra: { kind: 'approval', request_id: 'r', prompt: SECRET, platform: 'cli', ...extra }, ...over }) });

test('HERMES-17 the recorder writes the event, the kind, the session and the time, and never the prompt', () => {
  const dirs = machine(); const file = path.join(dirs.data, 'hermes-waits.jsonl');
  assert.equal(record(dirs, 'on_human_input_request'), '', 'Hermes reads the output of a hook: there is none');
  record(dirs, 'on_human_input_resolved', {}, { outcome: SECRET });
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); assert.deepEqual(lines.map(({ at, ...l }) => l), [{ event: 'request', kind: 'approval', session_id: 'chat' }, { event: 'resolved', kind: 'approval', session_id: 'chat' }]);
  assert.ok(lines.every((l) => Math.abs(Date.parse(l.at) - Date.now()) < 60000)); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A field that is not one word, no session, another event, and no JSON: no line, and no error for Hermes.
  for (const session_id of [`a ${SECRET}`, `chat\n${SECRET}`, 'chat\n', '', null, 5]) record(dirs, 'on_human_input_request', { session_id });
  for (const kind of [`approval\n${SECRET}`, `about ${SECRET}`, null]) record(dirs, 'on_human_input_request', {}, { kind });
  record(dirs, 'post_tool_call'); record(dirs, 'on_human_input_request', { extra: null });
  execFileSync(path.join(REPO, 'hooks', 'hermes-wait.sh'), { input: SECRET, env: { ...process.env, CONTROL_DATA_DIR: dirs.data } });
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2); assert.ok(!fs.readFileSync(file, 'utf8').includes(SECRET));
});

test('HERMES-18 a chat that waits for a person is seen, until the answer, its end, a later sign of life or 12 hours', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop'); const x = hermes(dirs); const t = nowS(); const d = x.open(); const file = path.join(dirs.data, 'hermes-waits.jsonl');
  const wait = (event, session_id, minutes, kind = 'approval') => fs.appendFileSync(file, `${JSON.stringify({ at: iso(t - minutes * MIN), event, kind, session_id })}\n`);
  d.session(chat('chat', { source: 'telegram', started_at: t - 180 * MIN })); d.message({ session_id: 'chat', role: 'assistant', timestamp: t - 120 * MIN }); wait('request', 'chat', 119, 'clarify');
  d.session(chat('top', { cwd: p })); d.session(chat('sub', { source: 'subagent', parent_session_id: 'top' })); d.call('top', t - 50, ['a', 'delegate_task']); record(dirs, 'on_human_input_request', { session_id: 'sub' });
  d.session(chat('ended', { ended_at: t - 5 })); wait('request', 'ended', 1);
  d.session(chat('moved', { started_at: t - 15 * MIN })); d.message({ session_id: 'moved', role: 'user', timestamp: t - 60 }); wait('request', 'moved', 10);
  d.session(chat('old', { started_at: t - 13 * 60 * MIN })); wait('request', 'old', 13 * 60);
  d.session(chat('twice')); wait('request', 'twice', 0); wait('request', 'twice', 0); wait('resolved', 'twice', 0); wait('request', 'unknown', 1);
  fs.appendFileSync(file, `{half\n${JSON.stringify({ at: 'x', event: 'request', kind: 'approval', session_id: 'moved' })}\n${JSON.stringify({ at: iso(t), event: 'request', kind: `k ${SECRET}`, session_id: 'moved', prompt: SECRET })}\nnull\n`);
  let r = run(); assert.deepEqual(r.errors, []); const waits = (db) => db.prepare('select id, waiting from sessions where waiting is not null order by id').all().map((s) => `${s.id} ${s.waiting}`);
  assert.deepEqual(waits(r.db), ['chat clarify', 'top approval', 'twice approval']); const st = state(r.db);
  assert.deepEqual(st.noProject.sessions.filter((s) => s.waiting).map((s) => s.id).sort(), ['chat', 'twice'], 'a chat that waits stays on the page after 10 minutes'); assert.equal(st.projects[0].sessions[0].waiting, 'approval');
  assert.deepEqual(r.db.prepare("select key, severity, title from findings where key like '%|waiting:%' and closed_at is null order by key").all().map((f) => [f.key.replace(p, 'Shop'), f.severity, f.title]),
    [['Shop|waiting:top', 'blocking', 'A Hermes session waits for an approval'], ['global|waiting:chat', 'blocking', 'A Hermes session waits for your answer'], ['global|waiting:twice', 'blocking', 'A Hermes session waits for an approval']]);
  assert.ok(!fs.existsSync(file) && !fs.existsSync(`${file}.ingest`), 'the lines are in the store'); assert.ok(!dump(r.db).includes(SECRET)); r.db.close();
  r = run(); assert.deepEqual(waits(r.db), ['chat clarify', 'top approval', 'twice approval'], 'the next scan keeps them'); r.db.close();
  record(dirs, 'on_human_input_resolved', { session_id: 'sub' }); wait('resolved', 'twice', 0); wait('resolved', 'chat', 0, 'clarify'); r = run(); assert.deepEqual(waits(r.db), []);
  assert.equal(r.db.prepare("select count(*) n from findings where key like '%|waiting:%' and closed_at is null").get().n, 0); r.db.close(); d.close();
  record(dirs, 'on_human_input_request'); scan({ ci: false }); const off = openDb(); assert.deepEqual([off.prepare('select count(*) n from hermes_waits').get().n, fs.existsSync(file)], [0, false], 'with the switch off, the lines go'); off.close();
});
