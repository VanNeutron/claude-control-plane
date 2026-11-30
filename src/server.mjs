// The dashboard server. It listens on this Mac only (127.0.0.1). It reads the store and gives the page and one JSON
// document. It writes only into the store: the marks of a finding (docs/specs/finding-ack-shelve.md) and the backlog
// requests (docs/specs/backlog-requests.md).
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.mjs';
import { REPO, thresholds } from './paths.mjs';

// The switch "planLimits"; a config that cannot be read counts as off, so the server does not stop at its start.
export const planLimitsOn = () => { try { return thresholds().planLimits === true; } catch (e) { console.log(`${new Date().toISOString()} ${e.message}`); return false; } };
import { buildState } from './view.mjs';
import { startUsage } from './usage.mjs';
import { BODY_LIMIT, checkBody, saveRequest, cancelRequest, readBody } from './requests.mjs';

export const PORT = 4319;
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'] };
// The six font files of the page (IBM Plex, SIL Open Font License). A fixed list: no part of an address becomes a path.
const FONTS = new Set(['Sans-Regular', 'Sans-Medium', 'Sans-SemiBold', 'Mono-Regular', 'Mono-Medium', 'Mono-SemiBold'].map((n) => `/fonts/IBMPlex${n}.woff2`));
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };

// The version of what the browser must have: the three files of the page and this server process. An open page
// compares it with the version of its first load and loads itself again when it changed, so an update of the
// control plane reaches a page that is open.
const STARTED = Date.now();
export const version = () => crypto.createHash('sha1').update(String(STARTED)).update(Object.values(FILES).map((f) => fs.readFileSync(path.join(REPO, 'web', f[0]))).join('\0')).digest('hex').slice(0, 12);

export function handler(port, dbFile) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return (req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { ...HEADERS, 'Content-Type': type }); res.end(body); };
    // A page of another site can make a browser call this server by a name that points to 127.0.0.1. The Host
    // header then has that name, and the server refuses. A cross-site page also cannot read an answer: no CORS header.
    if (!hosts.has(req.headers.host || '')) return send(403, 'text/plain', 'This address is not served.');
    const url = req.url.split('?')[0];
    const m = /^\/api\/findings\/([^/]*)\/([^/]*)$/.exec(url);
    if (m) return markFinding(req, send, port, dbFile, m[1], m[2]);
    const c = /^\/api\/backlog\/requests(?:\/([^/]*)\/cancel)?$/.exec(url);
    if (c) return backlogRequest(req, res, send, port, dbFile, c[1]);
    if (req.method !== 'GET') return send(405, 'text/plain', 'Only GET.');
    if (url === '/api/state') {
      let db;
      try { db = openDb(dbFile); return send(200, 'application/json; charset=utf-8', JSON.stringify({ ...buildState(db, thresholds()), version: version() })); }
      // A config that cannot be read: the page shows its one message, and the server stays up.
      catch (e) { return send(e.config ? 503 : 500, 'application/json; charset=utf-8', JSON.stringify({ error: e.config ? e.message : 'The store cannot be read.' })); }
      finally { if (db) db.close(); }
    }
    if (FONTS.has(url)) { res.writeHead(200, { ...HEADERS, 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=86400' }); return res.end(fs.readFileSync(path.join(REPO, 'web', url))); }
    const f = FILES[url];
    if (!f) return send(404, 'text/plain', 'Not found.');
    send(200, f[1], fs.readFileSync(path.join(REPO, 'web', f[0])));
  };
}

// The one write: POST /api/findings/<id>/<action>. Each guard answers before the store opens.
const ACTIONS = {
  seen: (db, id, now) => db.prepare('insert into finding_marks (finding_id, seen_at) values (?, ?) on conflict(finding_id) do update set seen_at = excluded.seen_at').run(id, now),
  unseen: (db, id) => { db.prepare('update finding_marks set seen_at = null where finding_id = ?').run(id); db.prepare('delete from finding_marks where finding_id = ? and shelved_until is null').run(id); },
  shelve: (db, id, now) => db.prepare('insert into finding_marks (finding_id, shelved_until) values (?, ?) on conflict(finding_id) do update set shelved_until = excluded.shelved_until')
    .run(id, new Date(Date.parse(now) + SHELVE_DAYS * 86400000).toISOString()),
  unshelve: (db, id) => db.prepare('delete from finding_marks where finding_id = ?').run(id),
};
export const SHELVE_DAYS = 7;
// A page of another site can send a POST, but its browser sends the Origin of that site: the server refuses it.
// No CORS header: a page of another site cannot read the answer either.
const foreign = (req, port) => ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(req.headers.origin)
  || (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin');
const hasBody = (req) => Number(req.headers['content-length'] || 0) !== 0 || req.headers['transfer-encoding'] !== undefined;
function markFinding(req, send, port, dbFile, id, action) {
  if (req.method !== 'POST') return send(405, 'text/plain', 'Only POST.');
  if (foreign(req, port)) return send(403, 'text/plain', 'This origin is not served.');
  if (hasBody(req)) return send(413, 'text/plain', 'No body.');
  if (!Object.hasOwn(ACTIONS, action) || !/^\d{1,9}$/.test(id)) return send(404, 'text/plain', 'Not found.');
  let db;
  try {
    db = openDb(dbFile);
    // One transaction that takes the write lock first: the scan cannot close the finding between the check and the write.
    db.exec('begin immediate');
    if (!db.prepare('select 1 from findings where id = ? and closed_at is null').get(Number(id))) { db.exec('rollback'); return send(404, 'text/plain', 'Not found.'); }
    ACTIONS[action](db, Number(id), new Date().toISOString());
    db.exec('commit');
    return send(204, 'text/plain', '');
  } catch (e) {
    // The scan holds the store for longer than the busy time of 5 seconds: nothing is written.
    return /locked|busy/i.test(e.message) ? send(503, 'text/plain', 'The store is busy. Try again.') : send(500, 'text/plain', 'The store cannot be written.');
  } finally { if (db) { if (db.isTransaction) db.exec('rollback'); db.close(); } }
}

// The second write: POST /api/backlog/requests (a JSON body) and POST /api/backlog/requests/<id>/cancel (no body).
// Each guard answers before the store opens; the write is one transaction (docs/specs/backlog-requests.md, section 3).
async function backlogRequest(req, res, send, port, dbFile, cancelId) {
  if (req.method !== 'POST') return send(405, 'text/plain', 'Only POST.');
  if (foreign(req, port)) return send(403, 'text/plain', 'This origin is not served.');
  // A body that is too long: the server does not read the rest, and closes the connection after the answer.
  const tooLong = () => { res.setHeader('Connection', 'close'); return send(413, 'text/plain', cancelId === undefined ? 'The text is too long.' : 'No body.'); };
  let body = null;
  if (cancelId !== undefined) {
    if (hasBody(req)) return tooLong();
    if (!/^\d{1,9}$/.test(cancelId)) return send(404, 'text/plain', 'Not found.');
  } else {
    // A form of another site cannot send this type without a preflight, and the server answers no preflight.
    if (!/^application\/json\s*(;\s*charset=utf-8\s*)?$/i.test(req.headers['content-type'] || '')) return send(415, 'text/plain', 'Only application/json.');
    if (Number(req.headers['content-length'] || 0) > BODY_LIMIT) return tooLong();
    const text = await readBody(req);
    if (text === null) return tooLong();
    body = checkBody(text);
    if (!body) return send(400, 'text/plain', 'The request is not valid.');
  }
  let db;
  try {
    db = openDb(dbFile);
    // The check of the limit, the replacement and the insert take the write lock first.
    db.exec('begin immediate');
    const now = new Date().toISOString();
    const code = body ? saveRequest(db, body, now) : cancelRequest(db, Number(cancelId), now);
    db.exec(code === 204 ? 'commit' : 'rollback');
    return send(code, 'text/plain', { 204: '', 404: 'Not found.', 409: 'The request cannot be kept: too many open requests, or the text of the item is too long for an edit.' }[code]);
  } catch (e) {
    return /locked|busy/i.test(e.message) ? send(503, 'text/plain', 'The store is busy. Try again.') : send(500, 'text/plain', 'The store cannot be written.');
  } finally { if (db) { if (db.isTransaction) db.exec('rollback'); db.close(); } }
}

export function serve(port = Number(process.argv[3]) || PORT) {
  const server = http.createServer(handler(port));
  // Only the server of the service can read the plan limits from Anthropic, and only when the switch "planLimits" is
  // true; a preview on another port never does. The read starts AFTER the port is taken: a second server that
  // cannot take the port ends with no read of the keychain.
  server.listen(port, '127.0.0.1', () => {
    console.log(`${new Date().toISOString()} dashboard: http://127.0.0.1:${port}/`);
    if (port === PORT && !startUsage({ on: planLimitsOn() })) console.log(`${new Date().toISOString()} plan limits: off (the switch "planLimits" in config/local.json)`);
  });
  return server;
}
