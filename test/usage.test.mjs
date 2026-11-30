// The plan limits from Anthropic: off by default; when on, the token stays in memory, goes to one address, and the
// keychain is read seldom.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { machine, repo, dump, write } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import vm from 'node:vm';
import { makePoller, windowsOf, startUsage } from '../src/usage.mjs';
import { thresholds, REPO } from '../src/paths.mjs';
import { makeFindings } from '../src/findings.mjs';

const TOKEN = 'fake-TOKEN-4471-not-real'; const TOKEN2 = 'fake-TOKEN-9902-not-real';
// The form of the answer of Anthropic on 2026-11-29, with one limit for all models and one for a model.
const ANSWER = { five_hour: null, seven_day: { utilization: 65 }, limits: [
  { kind: 'weekly_all', group: 'weekly', percent: 65, resets_at: '2100-01-01T00:00:00+00:00', scope: null },
  { kind: 'weekly_scoped', group: 'weekly', percent: 78, resets_at: '2100-01-01T00:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null } }] };
const answer = (status, body = ANSWER) => ({ status, json: async () => body });
// A world for one poller: what the keychain gives, what Anthropic answers, and a record of each call.
// expiresIn null: the keychain item has no end time (expiresAt 0). w.give, when set, replaces the list of tokens.
function world({ tokens = [TOKEN], expiresIn = 3600000, reply = () => answer(200), hours, endAt } = {}) {
  const w = { clock: 1e12, keychainReads: 0, calls: [], saved: [], give: null };
  w.poll = makePoller({ now: () => w.clock, save: (windows) => w.saved.push(windows), ...(hours === undefined ? {} : { hours }),
    keychain: () => { const token = w.give ? w.give() : tokens[Math.min(w.keychainReads, tokens.length - 1)]; w.keychainReads++; return token ? { token, expiresAt: endAt ?? (expiresIn === null ? 0 : w.clock + expiresIn) } : null; },
    ask: async (url, options) => { w.calls.push({ url, auth: options.headers.Authorization, redirect: options.redirect }); return reply(w); } });
  return w;
}

test('USAGE-1 the answer of Anthropic gives a name, a percent and a reset time for each limit, and nothing else', () => {
  assert.deepEqual(windowsOf(ANSWER), [{ name: 'seven_day', pct: 65, resets: 4102444800 }, { name: 'seven_day_fable', pct: 78, resets: 4102444800 }]);
  assert.deepEqual(windowsOf({ limits: [null, 7, { kind: 'weekly_all', percent: 'x' }, { kind: 'weekly_all', percent: 140, resets_at: 'soon' }, { kind: 'weekly_all', percent: 5 }, { kind: 'Session Limit!', percent: 12 }, { kind: 'session', percent: 12 },
    { kind: 'weekly_scoped', percent: 3, scope: { model: { display_name: 'a name that is much too long for a model' } } }, { kind: 'weekly_scoped', percent: 4, scope: { model: { display_name: 'Opus 5.5' } } }] }),
    [{ name: 'seven_day', pct: 100, resets: null }, { name: 'session', pct: 12, resets: null }, { name: 'seven_day_opus_5_5', pct: 4, resets: null }], 'a limit with no number, with a kind that is not one short word, or with a model that is not a short name is dropped');
  for (const bad of [null, 5, 'x', {}, { limits: 'x' }]) assert.deepEqual(windowsOf(bad), []);
});

test('USAGE-2 the keychain is read one time for the life of a token, and the token goes to one address only', async () => {
  const w = world();
  for (let i = 0; i < 6; i++) { assert.equal(await w.poll(), 'read'); w.clock += 10 * 60000; }
  assert.equal(w.keychainReads, 1, 'six polls in one hour: one read of the keychain');
  assert.deepEqual([...new Set(w.calls.map((c) => c.url))], ['https://api.anthropic.com/api/oauth/usage']);
  assert.ok(w.calls.every((c) => c.auth === `Bearer ${TOKEN}` && c.redirect === 'error'), 'a redirect cannot take the token to another address');
  assert.ok(!JSON.stringify(w.saved).includes(TOKEN) && w.saved.length === 6);
});

test('USAGE-3 a token that is too old is not sent; a refused token gives one new read of the keychain, then a wait of 30 minutes', async () => {
  // Too old at the start, and the keychain has no newer one: no call to Anthropic.
  let w = world({ expiresIn: -1000 });
  assert.equal(await w.poll(), 'no token'); assert.equal(await w.poll(), 'no token');
  assert.deepEqual([w.calls.length, w.keychainReads], [0, 1], 'no second read of the keychain in the 30 minutes');
  w.clock += 31 * 60000; await w.poll(); assert.equal(w.keychainReads, 2);
  // Refused, and Claude Code has put a new token into the keychain: the new one is used.
  let firstGood = true;
  w = world({ tokens: [TOKEN, TOKEN2], reply: (x) => answer(firstGood || x.calls[x.calls.length - 1].auth === `Bearer ${TOKEN2}` ? 200 : 401) });
  assert.equal(await w.poll(), 'read'); firstGood = false; w.clock += 10 * 60000;
  assert.equal(await w.poll(), 'read'); assert.deepEqual([w.keychainReads, w.calls.map((c) => c.auth.slice(-13))], [2, ['4471-not-real', '4471-not-real', '9902-not-real']]);
  // Refused, and the keychain has the same token: stop, and do not ask the keychain again for 30 minutes.
  w = world({ reply: () => answer(401) });
  assert.equal(await w.poll(), 'refused'); assert.equal(await w.poll(), 'no token'); assert.equal(await w.poll(), 'no token');
  assert.deepEqual([w.keychainReads, w.calls.length], [1, 1], 'the token came from the keychain in this poll: no second read');
  // For 2 hours with a poll each 10 minutes and a token that stays refused: one read of the keychain each 30 minutes.
  for (let i = 0; i < 12; i++) { w.clock += 10 * 60000; await w.poll(); }
  assert.equal(w.keychainReads, 5, 'at the minutes 0, 30, 60, 90 and 120');
  // A token that was good for a time and is then refused, with the same token in the keychain: one new read, then the wait.
  let good = true; w = world({ reply: () => answer(good ? 200 : 401) });
  assert.equal(await w.poll(), 'read'); good = false; w.clock += 10 * 60000;
  assert.equal(await w.poll(), 'refused'); assert.equal(await w.poll(), 'no token'); assert.equal(w.keychainReads, 2);
  // An error of the network or of the server is one word, with no text of the answer.
  w = world({ reply: () => { throw new Error(`socket ${TOKEN}`); } }); assert.equal(await w.poll(), 'failed');
  w = world({ reply: () => answer(500, { error: TOKEN }) }); assert.equal(await w.poll(), 'failed'); assert.equal(w.saved.length, 0);
});

test('USAGE-4 the token is in no file of the data folder and in no table of the store', async () => {
  const dirs = machine(); repo(dirs, 'Shop'); fs.mkdirSync(dirs.data, { recursive: true });
  const poll = makePoller({ keychain: () => ({ token: TOKEN, expiresAt: Date.now() + 3600000 }), ask: async () => answer(200, { ...ANSWER, echo: TOKEN, limits: [...ANSWER.limits, { kind: TOKEN, percent: 1 }, { kind: 'weekly_scoped', percent: 9, scope: { model: { display_name: TOKEN } } }, { kind: 'weekly_scoped', percent: 2, scope: { model: { display_name: 'x' }, token: TOKEN } }] }) });
  assert.equal(await poll(), 'read');
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb();
  assert.deepEqual(db.prepare('select name, used_pct from limits order by name').all().map((l) => `${l.name}:${l.used_pct}`), ['seven_day:65', 'seven_day_fable:78', 'seven_day_x:2']);
  assert.ok(!dump(db).includes(TOKEN)); db.close();
  for (const f of fs.readdirSync(dirs.data)) assert.ok(!fs.readFileSync(path.join(dirs.data, f)).includes(TOKEN), `${f} holds the token`);
  assert.equal(fs.statSync(path.join(dirs.data, 'limits.json')).mode & 0o777, 0o600);
});

test('USAGE-5 the switch planLimits is off by default: the server reads no keychain and sends no request, and no finding opens', async (t) => {
  assert.equal(JSON.parse(fs.readFileSync(new URL('../config/thresholds.json', import.meta.url), 'utf8')).planLimits.value, false, 'the shipped config has the switch off');
  assert.equal(thresholds().planLimits, false);
  let keychainReads = 0; let asks = 0; let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetches++; return answer(200); });
  const deps = { keychain: () => { keychainReads++; return { token: TOKEN, expiresAt: Date.now() + 3600000 }; }, ask: async () => { asks++; return answer(200); }, save: () => {} };
  // The default of startUsage reads the switch from the config, as the server calls it.
  const off = startUsage({ everyMs: 5, ...deps });
  await new Promise((r) => { setTimeout(r, 50); });
  if (off) clearInterval(off);
  assert.deepEqual([keychainReads, asks, fetches], [0, 0, 0], 'no keychain read and no network call while the switch is off');
  assert.equal(off, null, 'with the switch off there is no poller');
  // The control: with the switch on, the same call reads the keychain and asks Anthropic.
  const timer = startUsage({ everyMs: 60000, on: true, ...deps });
  try { await new Promise((r) => { setTimeout(r, 50); }); assert.deepEqual([keychainReads, asks], [1, 1]); } finally { clearInterval(timer); }
  // Off: a store with no limits after hours of scans gives no finding of the plan limits.
  const dirs = machine(); repo(dirs, 'Shop'); fs.mkdirSync(dirs.data, { recursive: true });
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb(); const later = new Date(Date.now() + 5 * 3600000).toISOString();
  assert.ok(!makeFindings(db, later, thresholds(), new Map()).some((f) => /limits-(none|stale)/.test(f.key)), 'no finding while the switch is off');
  assert.ok(makeFindings(db, later, { ...thresholds(), planLimits: true }, new Map()).some((f) => f.key === 'global|limits-none'), 'the same store with the switch on gives the finding');
  db.close();
});

const HOUR = 3600000; const MIN = 60000;
// Polls each 10 minutes for the given time; it returns the words of the polls.
async function pollFor(w, ms) { const words = []; for (const end = w.clock + ms; w.clock < end; w.clock += 10 * MIN) words.push(await w.poll()); return words; }

test('USAGE-6 a token with no end time is sent for 23 h 50 min, and the poll at 24 hours sends nothing and says "token too old"', async () => {
  const w = world({ expiresIn: null });
  const words = await pollFor(w, 24 * HOUR);
  assert.equal(words.length, 144); assert.ok(words.every((x) => x === 'read'), 'each poll from 0 to 23 h 50 min sends the token');
  assert.equal(w.calls.length, 144);
  assert.equal(await w.poll(), 'token too old'); assert.equal(w.calls.length, 144, 'the poll at 24 hours sends nothing');
});

test('USAGE-7 after the stop, only a different value from the keychain starts the requests again; a null read does not', async () => {
  let value = TOKEN; let nulls = 0; const w = world({ expiresIn: null }); w.give = () => { if (value === null) nulls++; return value; };
  await pollFor(w, 24 * HOUR); const sent = w.calls.length; const reads = w.keychainReads;
  const at = []; const words = [];
  for (const end = w.clock + 48 * HOUR; w.clock < end; w.clock += 10 * MIN) {
    if (w.clock >= end - 30 * HOUR && w.clock < end - 30 * HOUR + 30 * MIN) value = null; else value = TOKEN; // one null read
    const before = w.keychainReads; words.push(await w.poll()); if (w.keychainReads > before) at.push(w.clock);
  }
  assert.equal(w.calls.length, sent, 'no request in 48 hours');
  assert.ok(words.every((x) => x === 'token too old'), 'each poll says "token too old", also after the null read');
  assert.ok(at.length >= 90 && at.every((t, i) => i === 0 || t - at[i - 1] >= 30 * MIN), 'at most one keychain read each 30 minutes');
  assert.ok(w.keychainReads > reads); assert.equal(nulls, 1, 'the keychain gave null one time');
  value = TOKEN2; const words2 = [];
  for (let i = 0; i < 4; i++) { words2.push(await w.poll()); w.clock += 10 * MIN; }
  assert.ok(words2.includes('read'), 'the next poll after the wait sends the new value');
  assert.equal(words2.at(-1), 'read'); assert.equal(w.calls.at(-1).auth, `Bearer ${TOKEN2}`);
  assert.ok(w.calls.slice(sent).every((c) => c.auth === `Bearer ${TOKEN2}`), 'the old value is never sent again');
});

test('USAGE-8 a refusal at hour 10 and the same value again: the stop still comes at hour 24 from the first read', async () => {
  let refuse = false; const w = world({ expiresIn: null, reply: () => answer(refuse ? 401 : 200) });
  await pollFor(w, 10 * HOUR);
  refuse = true; assert.equal(await w.poll(), 'refused'); refuse = false;
  const words = await pollFor(w, 14 * HOUR);
  assert.ok(words.includes('read'), 'the same value is sent again after the wait');
  const last = w.calls.length;
  assert.equal(await w.poll(), 'token too old', 'the stop at hour 24'); assert.equal(w.calls.length, last);
  await pollFor(w, 12 * HOUR); assert.equal(w.calls.length, last, 'no request up to hour 36');
});

test('USAGE-9 a token with an end time 3 days ahead is sent until 1 minute before that end, as before (no 24-hour stop)', async () => {
  const w = world({ endAt: 1e12 + 72 * HOUR }); // the keychain gives the same end time at each read, as a real token
  const words = await pollFor(w, 72 * HOUR - 10 * MIN);
  assert.ok(words.every((x) => x === 'read'), 'sent after 24 hours'); assert.equal(w.calls.length, 431);
  w.clock += 9 * MIN; // 72 h - 1 min: too old
  assert.equal(await w.poll(), 'no token');
});

test('USAGE-10 after the stop, the token is in no file of the data folder, no table of the store and no line of the log of the server', async (t) => {
  const dirs = machine(); repo(dirs, 'Shop'); fs.mkdirSync(dirs.data, { recursive: true });
  let clock = Date.now(); const lines = [];
  t.mock.method(console, 'log', (...a) => { lines.push(a.join(' ')); });
  const timer = startUsage({ everyMs: 5, on: true, now: () => clock, keychain: () => ({ token: TOKEN, expiresAt: 0 }),
    ask: async () => { clock += 25 * HOUR; return answer(200, { ...ANSWER, echo: TOKEN }); } });
  try { await new Promise((r) => { setTimeout(r, 60); }); } finally { clearInterval(timer); }
  t.mock.restoreAll();
  assert.deepEqual(lines.map((l) => l.replace(/^\S+ /, '')), ['plan limits: read', 'plan limits: token too old']);
  assert.ok(lines.every((l) => !l.includes(TOKEN)));
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb(); assert.ok(dump(db).includes('seven_day') && !dump(db).includes(TOKEN)); db.close();
  for (const f of fs.readdirSync(dirs.data)) assert.ok(!fs.readFileSync(path.join(dirs.data, f)).includes(TOKEN), `${f} holds the token`);
});

test('USAGE-11 a planLimitsTokenHours of 0, -5, "x" or 1000 in the local config gives the stop at 24 hours; 2 gives 2 hours', async () => {
  machine();
  for (const [value, stop] of [[0, 24], [-5, 24], ['x', 24], [1000, 24], [2, 2]]) {
    write(process.env.CONTROL_LOCAL_CONFIG, JSON.stringify({ neverOpen: [], planLimitsTokenHours: value }));
    const w = world({ expiresIn: null });
    const words = await pollFor(w, stop * HOUR);
    assert.ok(words.every((x) => x === 'read'), `${value}: sent until ${stop} hours`);
    assert.equal(await w.poll(), 'token too old', `${value}: the stop at ${stop} hours`);
  }
});

// The ring of one limit from web/app.js, drawn with a small fake page.
function limitRingTitle(minutesOld) {
  const el = (tag) => ({ tag, attrs: {}, kids: [], nodeType: 1, setAttribute(k, v) { this.attrs[k] = String(v); }, append(...k) { this.kids.push(...k); },
    classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {}, replaceChildren() {}, focus() {} });
  const document = { createElement: el, createElementNS: (ns, tag) => el(tag), createTextNode: (t) => ({ nodeType: 3, t }), getElementById: () => el('div'), querySelector: () => null, querySelectorAll: () => [], body: el('body') };
  const storage = { getItem: () => null, setItem() {} };
  const ctx = vm.createContext({ document, localStorage: storage, sessionStorage: storage, fetch: () => new Promise(() => {}), setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, ResizeObserver: class { observe() {} disconnect() {} }, console, navigator: {} });
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(REPO, 'web', 'app.js'), 'utf8'), ctx);
  ctx.seenAt = new Date(Date.now() - minutesOld * MIN).toISOString();
  return vm.runInContext("state = { planLimits: true, levels: { plan: [70, 90] } }; limitRing({ name: 'seven_day', pct: 40, seenAt, resetsAt: null }).attrs.title", ctx);
}

test('USAGE-12 the finding limits-stale names "token too old", and the title of a dim ring does not say "each 10 minutes"', () => {
  const dirs = machine(); fs.mkdirSync(dirs.data, { recursive: true });
  const db = openDb(); const now = new Date();
  db.prepare("insert into limits (name, used_pct, resets_at, seen_at) values ('seven_day', 40, null, ?)").run(new Date(now - 2 * HOUR).toISOString());
  const f = makeFindings(db, now.toISOString(), { ...thresholds(), planLimits: true }, new Map()).find((x) => x.key === 'global|limits-stale');
  db.close();
  assert.ok(f, 'the finding opens');
  assert.match(f.evidence, /"token too old"/); assert.match(f.fix, /"token too old", the token has no end time and is older than its limit/);
  const dim = limitRingTitle(70); const now2 = limitRingTitle(5);
  assert.ok(!dim.includes('each 10 minutes') && dim.includes('no new read: see the finding'), dim);
  assert.ok(now2.includes('each 10 minutes'), 'a ring that is not dim keeps the text');
});
