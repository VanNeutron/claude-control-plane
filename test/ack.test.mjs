// The buttons Seen and Shelve of a finding (docs/specs/finding-ack-shelve.md, ACK-1 to ACK-17): the one write
// endpoint of the server, its guards, and what a mark changes in the state, the brief and the notifications.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { machine, SECRET } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { dbPath, thresholds, REPO } from '../src/paths.mjs';
import { handler } from '../src/server.mjs';
import { buildState } from '../src/view.mjs';
import { buildBrief } from '../src/brief.mjs';
import { saveFindings } from '../src/findings.mjs';
import { notifyNew } from '../src/notify.mjs';

const DAY = 86400000;
const row = (key, severity = 'blocking') => ({ key: `global|${key}`, project: 'global', category: 'harness', severity, title: `Title ${key}`, evidence: 'e', fix: 'f' });
// The store of each test of absence: 2 open findings (ids 1 and 2), 1 closed finding (id 3), and 1 mark (on id 2).
function store() {
  machine(); const db = openDb();
  const now = new Date().toISOString();
  saveFindings(db, now, [row('a'), row('b', 'cleanup'), row('c')]);
  saveFindings(db, now, [row('a'), row('b', 'cleanup')]); // c closes
  db.prepare('insert into finding_marks (finding_id, seen_at) values (2, ?)').run(now);
  return db;
}
const tables = (db) => JSON.stringify([db.prepare('select * from findings order by id').all(), db.prepare('select * from finding_marks order by finding_id').all()]);
// The table is unchanged after a request that a guard refused, and it is not empty.
function unchanged(db, before, what) {
  assert.equal(tables(db), before, `${what} wrote to the store`);
  assert.ok(db.prepare('select count(*) n from finding_marks').get().n > 0 && db.prepare('select count(*) n from findings').get().n > 0, 'the tables are not empty');
}

async function withServer(fn) {
  let h; const srv = http.createServer((q, r) => h(q, r));
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port; h = handler(port, dbPath());
  const ok = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` };
  // A request with exactly these headers: a header with the value undefined is not sent.
  const send = (pathname, { method = 'POST', headers = {}, body } = {}) => new Promise((res, rej) => {
    const all = { Host: ok.host, Origin: ok.origin, ...headers }; for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: all, setHost: false }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: b })); });
    req.on('error', rej); if (body) req.write(body); req.end();
  });
  try { await fn(send, port); } finally { await new Promise((res) => srv.close(res)); }
}

test('ACK-1 a POST with the right Host and Origin to "seen" gives 204 and sets seen_at; "unseen" clears it', async () => {
  const db = store();
  await withServer(async (send, port) => {
    const r = await send('/api/findings/1/seen');
    assert.equal(r.status, 204); assert.equal(r.body, '');
    assert.ok(Date.parse(db.prepare('select seen_at from finding_marks where finding_id = 1').get().seen_at) > Date.now() - 60000);
    assert.equal((await send('/api/findings/1/unseen', { headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}`, 'Sec-Fetch-Site': 'same-origin' } })).status, 204);
    assert.equal(db.prepare('select count(*) n from finding_marks where finding_id = 1').get().n, 0, 'a mark with no time is deleted');
  });
});

test('ACK-2 "shelve" sets shelved_until to the time of the request plus 7 days; "unshelve" deletes the row', async () => {
  const db = store();
  await withServer(async (send) => {
    const t = Date.now(); assert.equal((await send('/api/findings/2/shelve')).status, 204);
    const m = db.prepare('select * from finding_marks where finding_id = 2').get();
    assert.ok(Math.abs(Date.parse(m.shelved_until) - (t + 7 * DAY)) < 5000, m.shelved_until); assert.ok(m.seen_at, 'the shelve keeps the mark "seen"');
    assert.equal((await send('/api/findings/2/unshelve')).status, 204);
    assert.equal(db.prepare('select count(*) n from finding_marks where finding_id = 2').get().n, 0);
  });
});

test('ACK-3 a POST from another origin gives 403 and writes nothing', async () => {
  const db = store(); const before = tables(db);
  await withServer(async (send, port) => {
    for (const origin of ['https://evil.example', `http://evil.example:${port}`, `https://127.0.0.1:${port}`, 'http://127.0.0.1:1'])
      for (const a of ['seen', 'shelve', 'unseen', 'unshelve']) assert.equal((await send(`/api/findings/2/${a}`, { headers: { Origin: origin } })).status, 403, `${origin} ${a}`);
  });
  unchanged(db, before, 'a POST from another origin');
});

test('ACK-4 a POST with no Origin, and one with "Origin: null", give 403 and write nothing', async () => {
  const db = store(); const before = tables(db);
  await withServer(async (send) => {
    for (const a of ['seen', 'unseen', 'shelve', 'unshelve']) {
      assert.equal((await send(`/api/findings/2/${a}`, { headers: { Origin: undefined } })).status, 403, `no Origin, ${a}`);
      assert.equal((await send(`/api/findings/2/${a}`, { headers: { Origin: 'null' } })).status, 403, `Origin null, ${a}`);
    }
  });
  unchanged(db, before, 'a POST with no Origin');
});

test('ACK-5 a POST with another Host and the right Origin gives 403 and writes nothing', async () => {
  const db = store(); const before = tables(db);
  await withServer(async (send, port) => {
    for (const host of [`evil.example:${port}`, '127.0.0.1', `localhost:${port + 1}`]) assert.equal((await send('/api/findings/2/unseen', { headers: { Host: host } })).status, 403, String(host));
  });
  unchanged(db, before, 'a POST with another Host');
});

test('ACK-6 a POST with "Sec-Fetch-Site: cross-site" and the right Origin and Host gives 403 and writes nothing', async () => {
  const db = store(); const before = tables(db);
  await withServer(async (send) => {
    for (const site of ['cross-site', 'same-site', 'none']) assert.equal((await send('/api/findings/2/unseen', { headers: { 'Sec-Fetch-Site': site } })).status, 403, site);
  });
  unchanged(db, before, 'a cross-site POST');
});

test('ACK-7 a GET, PUT and DELETE on the path give 405 and write nothing', async () => {
  const db = store(); const before = tables(db);
  await withServer(async (send) => {
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) assert.equal((await send('/api/findings/2/unseen', { method })).status, 405, method);
  });
  unchanged(db, before, 'another method');
});

test('ACK-8 an unknown action, an id that is not digits, an id with no row and a closed finding each give 404 and write nothing', async () => {
  const db = store(); const before = tables(db);
  await withServer(async (send) => {
    for (const p of ['/api/findings/2/delete', '/api/findings/2/constructor', '/api/findings/2/__proto__', '/api/findings/2/', '/api/findings/F-2/unseen', '/api/findings/2.0/unseen',
      '/api/findings/-2/unseen', '/api/findings/1234567890/seen', '/api/findings/99/seen', '/api/findings/3/seen', '/api/findings/3/shelve'])
      assert.equal((await send(p)).status, 404, p);
  });
  unchanged(db, before, 'a POST to a path that is not served');
});

test('ACK-9 a POST with a body gives 413 and writes nothing', async () => {
  const db = store(); const before = tables(db);
  await withServer(async (send) => {
    assert.equal((await send('/api/findings/2/unseen', { body: 'x', headers: { 'Content-Length': '1' } })).status, 413);
    assert.equal((await send('/api/findings/2/unseen', { body: 'x', headers: { 'Transfer-Encoding': 'chunked' } })).status, 413);
  });
  unchanged(db, before, 'a POST with a body');
});

test('ACK-10 no answer of the server has an Access-Control-Allow-* header, and an error has no part of the request', async () => {
  store();
  await withServer(async (send) => {
    const answers = [await send('/api/findings/1/seen'), await send(`/api/findings/2/${SECRET}`), await send('/api/findings/2/seen', { headers: { Origin: `https://${SECRET}.example` } }),
      await send('/api/findings/2/seen', { method: 'GET' }), await send('/api/findings/2/seen', { body: SECRET, headers: { 'Content-Length': String(SECRET.length) } }), await send('/api/state', { method: 'GET' }), await send('/', { method: 'GET' })];
    for (const r of answers) {
      assert.deepEqual(Object.keys(r.headers).filter((k) => k.startsWith('access-control-')), [], r.status);
      assert.ok(!r.body.includes(SECRET), 'the answer repeats the request');
    }
  });
});

test('ACK-11 a seen finding is in its list with seen: true and not in the orange count; the brief shows "(seen)"', () => {
  machine(); const db = openDb(); const now = new Date().toISOString();
  saveFindings(db, now, [row('a'), row('b')]);
  db.prepare('insert into finding_marks (finding_id, seen_at) values (1, ?)').run(now);
  const st = buildState(db, thresholds());
  assert.deepEqual(st.findings.map((f) => [f.id, f.seen]), [['F-1', true], ['F-2', false]]);
  assert.deepEqual([st.totals.priorities[0], st.totals.blocking], [1, 1], 'the seen finding is not counted');
  const brief = buildBrief(db, { now });
  assert.match(brief, /Title a \(seen\)/); assert.match(brief, /Title b \(open/);
});

test('ACK-12 a shelved finding is not in the list or the counts; it is in "shelved" with its end; the brief does not list it under "Needs you"', () => {
  machine(); const db = openDb(); const now = new Date().toISOString(); const until = new Date(Date.now() + 7 * DAY).toISOString();
  saveFindings(db, now, [row('a'), row('b')]);
  db.prepare('insert into finding_marks (finding_id, shelved_until) values (1, ?)').run(until);
  const st = buildState(db, thresholds());
  assert.deepEqual(st.findings.map((f) => f.id), ['F-2']);
  assert.deepEqual(st.shelved.map((f) => [f.id, f.shelvedUntil]), [['F-1', until]]);
  assert.deepEqual([st.totals.priorities[0], st.totals.blocking], [1, 1]);
  const brief = buildBrief(db, { now });
  assert.doesNotMatch(brief, /Title a/); assert.match(brief, /1 item\(s\) need you/);
  assert.match(brief, new RegExp(`Shelved: 1, the first ends ${until.slice(0, 10)}`));
});

test('ACK-13 a finding that closes loses its "seen"; its shelve stays', () => {
  machine(); const db = openDb(); const now = new Date().toISOString(); const until = new Date(Date.now() + 7 * DAY).toISOString();
  saveFindings(db, now, [row('a'), row('b'), row('c')]);
  db.prepare('insert into finding_marks (finding_id, seen_at, shelved_until) values (1, ?, null), (2, ?, ?), (3, ?, null)').run(now, now, until, now);
  saveFindings(db, now, [row('c')]); // a and b close; c stays open
  assert.deepEqual(db.prepare('select finding_id, seen_at is not null seen, shelved_until from finding_marks order by finding_id').all().map((r) => ({ ...r })),
    [{ finding_id: 2, seen: 0, shelved_until: until }, { finding_id: 3, seen: 1, shelved_until: null }]);
  // a opens again: it is new to the user, with the same id.
  saveFindings(db, now, [row('a'), row('c')]);
  assert.equal(buildState(db, thresholds()).findings.find((f) => f.id === 'F-1').seen, false);
});

test('ACK-14 a shelved blocking finding that opens again gives no notification; after 7 days the next scan gives one and deletes the row', () => {
  const dirs = machine(); const db = openDb(); const t0 = Date.now(); const at = (days) => new Date(t0 + days * DAY).toISOString();
  const log = path.join(dirs.root, 'notified.txt'); const bin = path.join(dirs.root, 'notify');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$3" >> "${log}"\n`, { mode: 0o755 });
  process.env.CONTROL_NOTIFY_BIN = bin;
  const notified = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  try {
    notifyNew(saveFindings(db, at(0), [row('a'), row('b', 'cleanup')]));
    assert.deepEqual(notified(), ['Global: Title a']);
    db.prepare('insert into finding_marks (finding_id, shelved_until) values (1, ?), (2, ?)').run(at(7), at(7));
    notifyNew(saveFindings(db, at(1), [])); // both close
    assert.deepEqual(saveFindings(db, at(2), [row('a'), row('b', 'cleanup')]), [], 'a shelved finding that opens again is not given to notify');
    notifyNew(saveFindings(db, at(3), [row('a'), row('b', 'cleanup')]));
    assert.equal(notified().length, 1, 'no notification while shelved');
    // The end of the 7 days: one notification for the open blocking finding, none for the clean-up, and the rows go.
    notifyNew(saveFindings(db, at(7.01), [row('a'), row('b', 'cleanup')]));
    assert.deepEqual(notified(), ['Global: Title a', 'Global: Title a']);
    assert.equal(db.prepare('select count(*) n from finding_marks').get().n, 0);
    notifyNew(saveFindings(db, at(7.02), [row('a'), row('b', 'cleanup')]));
    assert.equal(notified().length, 2, 'one notification only');
  } finally { delete process.env.CONTROL_NOTIFY_BIN; }
});

test('ACK-15 the table finding_marks has no text column other than the two times (SCAN-2 checks it for a secret)', () => {
  machine(); const db = openDb();
  assert.deepEqual(db.prepare('pragma table_info(finding_marks)').all().map((c) => `${c.name} ${c.type}`), ['finding_id INT', 'seen_at TEXT', 'shelved_until TEXT']);
  assert.match(fs.readFileSync(path.join(REPO, 'test', 'scan.test.mjs'), 'utf8'), /finding_marks/, 'SCAN-2 names the table');
});

test('ACK-17 each criterion ACK-1 to ACK-16 has a test with its id (the check "gates" runs them all)', () => {
  const titles = fs.readdirSync(path.join(REPO, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => fs.readFileSync(path.join(REPO, 'test', f), 'utf8')).join('\n')
    .match(/test\('[^']*'/g).filter((t) => !t.startsWith("test('ACK-17")).join('\n');
  for (let n = 1; n <= 16; n++) assert.match(titles, new RegExp(`ACK-${n}\\b`), `ACK-${n}`);
});
