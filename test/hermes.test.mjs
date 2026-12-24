// Hermes as a second source (docs/specs/hermes-source.md). Each database here is made for the test with invented data.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { machine, repo, write, snapshot, dump } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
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
