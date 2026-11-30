// Backlog requests from the page (docs/specs/backlog-requests.md, BREQ-1 to BREQ-15): the second write endpoint of the
// server, its guards, the command for a session, the self check of the scan, the finding, the state and the brief.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { machine, repo, write, sh, snapshot } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { dbPath, thresholds, REPO } from '../src/paths.mjs';
import { handler } from '../src/server.mjs';
import { scan } from '../src/scan.mjs';
import { buildState } from '../src/view.mjs';
import { buildBrief } from '../src/brief.mjs';
import { NOTE } from '../src/requests.mjs';

const BACKLOG = '# Backlog\n\n- **B1. First item.** One.\n- **B2. Second item.** Two.\n- **B3. Third item.** Three.\n- **B4. Fourth item.** Four.\n';
const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
let dirs;
// A machine with the project Shop (a backlog file, a runner queue and an item of GitHub Issues) and the project Plain
// (no backlog file). The store of each test of absence has 2 requests: an open one (remove B4) and a done one.
function world() {
  dirs = machine();
  const shop = repo(dirs, 'Shop', { 'docs/backlog.md': BACKLOG, '.runner/queue.md': '# Queue\n\n## [open] Q1: A queue item\nDone when: x.\n' });
  const plain = repo(dirs, 'Plain');
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb();
  db.prepare("insert into backlog_items (project, source, id, title, detail, status, position) values (?, 'GitHub Issues', '#7', 'An issue', '', 'open', 0)").run(shop);
  db.prepare("insert into backlog_requests (project, kind, item_id, created_at, state) values (?, 'remove', 'B4', ?, 'open')").run(shop, ago(1));
  db.prepare("insert into backlog_requests (project, kind, item_id, title, detail, created_at, state, closed_at) values (?, 'edit', 'B2', 'Old', 'x', ?, 'done', ?)").run(shop, ago(3), ago(2));
  return { db, shop, plain };
}
const rows = (db) => db.prepare('select * from backlog_requests order by id').all().map((r) => ({ ...r }));
// The table is unchanged after a request that a guard refused, and it is not empty.
function unchanged(db, before, what) {
  assert.deepEqual(rows(db), before, `${what} wrote to the store`);
  assert.ok(before.length >= 2, 'the table is not empty');
}

// A server on a free port. No request in any test changes a file below the projects folder (BREQ-9).
async function withServer(fn) {
  let h; const srv = http.createServer((q, r) => h(q, r));
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port; h = handler(port, dbPath());
  const before = snapshot(dirs.projects);
  // A request with exactly these headers: a header with the value undefined is not sent. A list body is sent in parts (chunked).
  const send = (pathname, { method = 'POST', headers = {}, body } = {}) => new Promise((res, rej) => {
    const all = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: all, setHost: false }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => res({ status: r.statusCode, body: b })); });
    req.on('error', rej);
    for (const part of Array.isArray(body) ? body : body !== undefined ? [typeof body === 'string' ? body : JSON.stringify(body)] : []) req.write(part);
    req.end();
  });
  try { await fn(send, port); } finally { await new Promise((res) => srv.close(res)); }
  assert.deepEqual(snapshot(dirs.projects), before, 'a request changed a file below the projects folder');
}
const P = '/api/backlog/requests';

test('BREQ-1 a valid POST for each of the four kinds gives 204 and one open row with the right fields', async () => {
  const { db, shop } = world();
  await withServer(async (send) => {
    for (const body of [{ project: shop, kind: 'add', title: 'A new item', detail: 'Its text.\nA second line.' }, { project: shop, kind: 'move', itemId: 'B3', beforeId: 'B1' },
      { project: shop, kind: 'remove', itemId: 'B2' }, { project: shop, kind: 'edit', itemId: 'B1', title: 'First item, new', detail: 'One, new.' }])
      assert.equal((await send(P, { body, headers: { 'Content-Type': 'application/json; charset=utf-8' } })).status, 204, body.kind);
  });
  const got = db.prepare("select project, kind, item_id, before_id, title, detail, state, closed_at from backlog_requests where state = 'open' and item_id is not 'B4' order by id").all().map((r) => ({ ...r }));
  const o = { project: shop, state: 'open', closed_at: null };
  assert.deepEqual(got, [{ ...o, kind: 'add', item_id: null, before_id: null, title: 'A new item', detail: 'Its text.\nA second line.' }, { ...o, kind: 'move', item_id: 'B3', before_id: 'B1', title: null, detail: null },
    { ...o, kind: 'remove', item_id: 'B2', before_id: null, title: null, detail: null }, { ...o, kind: 'edit', item_id: 'B1', before_id: null, title: 'First item, new', detail: 'One, new.' }]);
  assert.ok(db.prepare("select count(*) n from backlog_requests where created_at > ?").get(ago(0.1)).n === 4, 'each row has the time of its request');
});

test('BREQ-2 a wrong Origin, no Origin, Origin null, a wrong Host and Sec-Fetch-Site cross-site each give 403 and write nothing', async () => {
  const { db, shop } = world(); const before = rows(db); const body = { project: shop, kind: 'remove', itemId: 'B1' };
  await withServer(async (send, port) => {
    for (const [what, headers] of [['a wrong Origin', { Origin: 'http://evil.example' }], ['no Origin', { Origin: undefined }], ['Origin null', { Origin: 'null' }],
      ['a wrong Host', { Host: `evil.example:${port}` }], ['Sec-Fetch-Site cross-site', { 'Sec-Fetch-Site': 'cross-site' }]]) {
      assert.equal((await send(P, { body, headers })).status, 403, what);
      assert.equal((await send(`${P}/1/cancel`, { headers })).status, 403, `${what} (cancel)`);
    }
  });
  unchanged(db, before, 'a refused origin');
});

test('BREQ-3 GET, PUT and DELETE on the two paths give 405 and write nothing', async () => {
  const { db } = world(); const before = rows(db);
  await withServer(async (send) => { for (const method of ['GET', 'PUT', 'DELETE']) for (const p of [P, `${P}/1/cancel`]) assert.equal((await send(p, { method })).status, 405, `${method} ${p}`); });
  unchanged(db, before, 'a wrong method');
});

test('BREQ-4 a wrong content type gives 415; a body above 16384 bytes, with a length or chunked, and a cancel with a body give 413', async () => {
  const { db, shop } = world(); const before = rows(db);
  const long = JSON.stringify({ project: shop, kind: 'add', title: 'x', detail: 'y'.repeat(16385) }).slice(0, 16385);
  await withServer(async (send) => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/json; charset=latin1', undefined])
      assert.equal((await send(P, { body: { project: shop, kind: 'remove', itemId: 'B1' }, headers: { 'Content-Type': type } })).status, 415, String(type));
    assert.equal(Buffer.byteLength(long), 16385);
    assert.equal((await send(P, { body: long })).status, 413, 'with a length header');
    assert.equal((await send(P, { body: [long.slice(0, 9000), long.slice(9000)] })).status, 413, 'chunked');
    assert.equal((await send(`${P}/1/cancel`, { body: '{}' })).status, 413, 'a cancel with a body');
    assert.equal((await send(`${P}/1/cancel`, { body: ['{', '}'] })).status, 413, 'a chunked cancel');
  });
  unchanged(db, before, 'a refused body');
});

test('BREQ-5 a body with a wrong shape or text gives 400; an edit of an item with a long stored text gives 409', async () => {
  const { db, shop } = world();
  db.prepare("update backlog_items set detail = ? where project = ? and id = 'B3'").run('d'.repeat(4500), shop);
  const before = rows(db);
  const edit = (over) => JSON.stringify({ project: shop, kind: 'edit', itemId: 'B1', title: 'T', ...over });
  await withServer(async (send) => {
    for (const [what, body] of [['JSON that does not parse', '{"project":'], ['a list', '[]'], ['an unknown key', edit({ owner: 'x' })], ['a value that is not a string', edit({ title: 5 })],
      ['a title of 161 characters', edit({ title: 't'.repeat(161) })], ['an empty title', edit({ title: '' })], ['a title with a line break', edit({ title: 'a\nb' })],
      ['a detail of 4001 characters', edit({ detail: 'd'.repeat(4001) })], ['a title with U+202E', edit({ title: 'a‮b' })], ['a detail with U+2028', edit({ detail: 'a b' })],
      ['a detail with a tab', edit({ detail: 'a\tb' })], ['a text on a move', JSON.stringify({ project: shop, kind: 'move', itemId: 'B2', title: 'x' })],
      ['a text on a remove', JSON.stringify({ project: shop, kind: 'remove', itemId: 'B2', detail: '' })], ['an unknown kind', JSON.stringify({ project: shop, kind: 'rename', itemId: 'B2' })],
      ['a target on a remove', JSON.stringify({ project: shop, kind: 'remove', itemId: 'B2', beforeId: 'B1' })]])
      assert.equal((await send(P, { body })).status, 400, what);
    assert.equal((await send(P, { body: edit({ itemId: 'B3' }) })).status, 409, 'an edit of a cut text');
  });
  unchanged(db, before, 'a refused text');
});

test('BREQ-6 an unknown project, a project with no backlog file, an unknown item, a runner queue item and a GitHub issue each give 404', async () => {
  const { db, shop, plain } = world(); const before = rows(db);
  await withServer(async (send) => {
    for (const [what, body] of [['an unknown project', { project: '/nowhere', kind: 'remove', itemId: 'B1' }], ['a project with no backlog file', { project: plain, kind: 'add', title: 'x' }],
      ['an unknown item', { project: shop, kind: 'remove', itemId: 'B9' }], ['a runner queue item', { project: shop, kind: 'remove', itemId: 'Q1' }],
      ['a GitHub issue', { project: shop, kind: 'remove', itemId: '#7' }], ['an unknown target', { project: shop, kind: 'move', itemId: 'B1', beforeId: 'B9' }],
      ['a move before itself', { project: shop, kind: 'move', itemId: 'B1', beforeId: 'B1' }], ['an add with an item', { project: shop, kind: 'add', itemId: 'B1', title: 'x' }],
      ['a remove with no item', { project: shop, kind: 'remove' }]])
      assert.equal((await send(P, { body })).status, 404, what);
  });
  unchanged(db, before, 'an unknown target');
});

test('BREQ-7 the 51st open request gives 409; a second request for an item replaces the first; a locked store gives 503', async () => {
  const { db, shop } = world();
  await withServer(async (send) => {
    // Two "Up" clicks on B3: the page sends the second target, and one open move request stays.
    assert.equal((await send(P, { body: { project: shop, kind: 'move', itemId: 'B3', beforeId: 'B2' } })).status, 204);
    assert.equal((await send(P, { body: { project: shop, kind: 'move', itemId: 'B3', beforeId: 'B1' } })).status, 204);
    assert.deepEqual(db.prepare("select before_id from backlog_requests where item_id = 'B3' and state = 'open'").all().map((r) => r.before_id), ['B1']);
    for (let i = db.prepare("select count(*) n from backlog_requests where state = 'open'").get().n; i < 50; i++)
      db.prepare("insert into backlog_requests (project, kind, title, detail, created_at, state) values (?, 'add', ?, '', ?, 'open')").run(shop, `n${i}`, ago(0));
    let before = rows(db);
    assert.equal((await send(P, { body: { project: shop, kind: 'add', title: 'The 51st' } })).status, 409);
    assert.equal((await send(P, { body: { project: shop, kind: 'remove', itemId: 'B1' } })).status, 409);
    unchanged(db, before, 'the 51st request');
    // A request that replaces an open one does not count.
    assert.equal((await send(P, { body: { project: shop, kind: 'move', itemId: 'B3', beforeId: 'B2' } })).status, 204);
    assert.equal(db.prepare("select count(*) n from backlog_requests where item_id = 'B3' and kind = 'move' and state = 'open'").get().n, 1);
    const lock = openDb(); lock.exec('begin immediate');
    before = rows(lock);
    try { assert.equal((await send(P, { body: { project: shop, kind: 'move', itemId: 'B4', beforeId: 'B1' } })).status, 503); } finally { lock.exec('rollback'); lock.close(); }
    unchanged(db, before, 'a locked store');
  });
});

test('BREQ-8 cancel sets the state cancelled; a cancel of an unknown or a closed id gives 404', async () => {
  const { db } = world();
  await withServer(async (send) => {
    const before = rows(db);
    for (const id of ['2', '99', 'abc', '1x', '-1']) assert.equal((await send(`${P}/${id}/cancel`)).status, 404, id);
    unchanged(db, before, 'a cancel of a closed or unknown id');
    assert.equal((await send(`${P}/1/cancel`)).status, 204);
  });
  const r = db.prepare('select state, closed_at from backlog_requests where id = 1').get();
  assert.equal(r.state, 'cancelled'); assert.ok(Date.parse(r.closed_at) > Date.now() - 60000);
});

test('BREQ-10 the state gives the open and the recently rejected requests of each project; the brief has its line', () => {
  const { db, shop } = world();
  db.prepare("insert into backlog_requests (project, kind, item_id, created_at, state, closed_at) values (?, 'remove', 'B1', ?, 'rejected', ?)").run(shop, ago(30), ago(26));
  db.prepare("insert into backlog_requests (project, kind, item_id, created_at, state, closed_at) values (?, 'remove', 'B2', ?, 'rejected', ?)").run(shop, ago(400), ago(15 * 24));
  db.prepare("insert into backlog_requests (project, kind, item_id, created_at, state, closed_at) values (?, 'remove', 'B3', ?, 'cancelled', ?)").run(shop, ago(4), ago(3));
  const p = buildState(db, thresholds()).projects.find((x) => x.name === 'Shop');
  assert.deepEqual(p.requests.map((r) => [r.kind, r.itemId, r.state]), [['remove', 'B1', 'rejected'], ['remove', 'B4', 'open']]);
  assert.equal(p.requestFile, 'docs/backlog.md'); assert.equal(p.upNextMore, false);
  assert.match(buildBrief(db), /\nBacklog requests: 1 open, the oldest for 1 h\n?/);
  db.prepare("update backlog_requests set state = 'done' where state = 'open'").run();
  assert.doesNotMatch(buildBrief(db), /Backlog requests/);
});

test('BREQ-12 bin/control requests prints the open requests with the note; done and reject close them; an id of another project is refused', () => {
  const { db, shop, plain } = world();
  db.prepare("insert into backlog_requests (project, kind, title, detail, created_at, state) values (?, 'add', 'New <b>item</b>', 'Text', ?, 'open')").run(shop, ago(0.5));
  db.prepare("insert into backlog_requests (project, kind, item_id, created_at, state) values (?, 'remove', 'X1', ?, 'open')").run(plain, ago(0.5));
  const run = (cwd, ...args) => { try { return { out: execFileSync(path.join(REPO, 'bin', 'control'), ['requests', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 }; } catch (e) { return { out: e.stdout, code: e.status }; } };
  const r = run(shop);
  assert.equal(r.code, 0); assert.ok(r.out.startsWith(`${NOTE}\n\n`), 'the note comes first');
  assert.deepEqual(JSON.parse(r.out.slice(NOTE.length + 2)).map((x) => [x.id, x.kind, x.itemId, x.title]), [[1, 'remove', 'B4', undefined], [3, 'add', undefined, 'New <b>item</b>']]);
  assert.deepEqual(JSON.parse(run(dirs.root, 'Shop').out.slice(NOTE.length + 2)).length, 2, 'a named project');
  assert.equal(run(dirs.root).code, 1, 'a folder of no project');
  assert.equal(run(shop, 'done', '4').code, 1, 'an id of another project');
  assert.equal(db.prepare('select state from backlog_requests where id = 4').get().state, 'open');
  assert.equal(run(shop, 'done', '2').code, 1, 'a closed request');
  assert.equal(run(shop, 'done', '1').code, 0); assert.equal(run(shop, 'reject', '3').code, 0);
  assert.deepEqual(db.prepare('select id, state from backlog_requests where id in (1, 3) order by id').all().map((x) => [x.id, x.state]), [[1, 'done'], [3, 'rejected']]);
  assert.ok(db.prepare('select closed_at from backlog_requests where id = 3').get().closed_at);
});

test('BREQ-13 the scan closes a remove and an edit that the file shows, and nothing else', () => {
  const { db, shop } = world();
  const add = (kind, item, title = null, detail = null) => db.prepare("insert into backlog_requests (project, kind, item_id, title, detail, created_at, state) values (?, ?, ?, ?, ?, ?, 'open')").run(shop, kind, item, title, detail, ago(1)).lastInsertRowid;
  const edit = add('edit', 'B1', 'First item, new.', 'One, new.\nAnd more.'); const textOnly = add('edit', 'B3', 'Third item', 'Three, new.');
  const addReq = add('add', null, 'Fifth item', ''); const move = add('move', 'B3'); db.prepare('update backlog_requests set before_id = ? where id = ?').run('B1', move);
  const state = (id) => db.prepare('select state from backlog_requests where id = ?').get(id).state;
  const file = path.join(shop, 'docs/backlog.md'); const done = '# Backlog\n\n- **B1. First item, new.** One, new.\n  And more.\n- **B3. Third item.** Three.\n- **B5. Fifth item.**\n';
  // Not on the default branch: nothing closes.
  sh(shop, 'git', 'switch', '-q', '-c', 'other'); write(file, done);
  scan({ ci: false });
  assert.deepEqual([1, edit, textOnly, addReq, move].map(state), ['open', 'open', 'open', 'open', 'open'], 'a branch that is not the default branch');
  // A file that gives no item: nothing closes.
  sh(shop, 'git', 'switch', '-q', 'main'); write(file, 'Nothing here.\n');
  scan({ ci: false });
  assert.deepEqual([1, edit, textOnly].map(state), ['open', 'open', 'open'], 'a file with no item');
  write(file, done); scan({ ci: false });
  assert.deepEqual([1, edit, textOnly, addReq, move].map(state), ['done', 'done', 'open', 'open', 'open']);
  assert.equal(state(2), 'done', 'a closed request stays closed');
});

test('BREQ-14 the finding opens for a request older than backlogRequestHours and closes; the scan deletes a closed row after 14 days', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'thresholds.json'), 'utf8')).backlogRequestHours;
  assert.equal(raw.value, 24); assert.match(raw.source, /backlog-requests\.md/); assert.match(raw.checked, /^\d{4}-\d\d-\d\d$/);
  const { db, shop } = world();
  const finding = () => db.prepare("select title, fix, severity from findings where key = ? and closed_at is null").get(`${shop}|backlog-requests`);
  scan({ ci: false });
  assert.equal(finding(), undefined, 'a request of 1 hour makes no finding');
  db.prepare("insert into backlog_requests (project, kind, title, detail, created_at, state) values (?, 'add', 'SECRET-TEXT of the request', 'SECRET-DETAIL', ?, 'open')").run(shop, ago(25));
  db.prepare("insert into backlog_requests (project, kind, item_id, created_at, state, closed_at) values (?, 'remove', 'B1', ?, 'rejected', ?)").run(shop, ago(400), ago(15 * 24));
  db.prepare("insert into backlog_requests (project, kind, item_id, created_at, state, closed_at) values (?, 'remove', 'B2', ?, 'rejected', ?)").run(shop, ago(400), ago(13 * 24));
  scan({ ci: false });
  const f = finding();
  assert.equal(f.title, '1 backlog request waits for a session'); assert.equal(f.severity, 'cleanup');
  assert.ok(f.fix.includes(NOTE) && f.fix.includes('bin/control requests'), 'the fix has the command and the note');
  assert.ok(!JSON.stringify(f).includes('SECRET'), 'the finding has no text of a request');
  assert.deepEqual(db.prepare("select item_id from backlog_requests where state = 'rejected'").all().map((r) => r.item_id), ['B2'], 'the row of 15 days goes, the row of 13 days stays');
  db.prepare("update backlog_requests set state = 'done', closed_at = ? where state = 'open'").run(ago(0));
  scan({ ci: false });
  assert.equal(finding(), undefined, 'the finding closes');
});
