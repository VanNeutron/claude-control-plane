// The plan limits from Anthropic: off by default; when on, the token stays in memory, goes to one address, and the
// keychain is read seldom.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { machine, repo, dump } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { makePoller, windowsOf, startUsage } from '../src/usage.mjs';
import { thresholds } from '../src/paths.mjs';
import { makeFindings } from '../src/findings.mjs';

const TOKEN = 'fake-TOKEN-4471-not-real'; const TOKEN2 = 'fake-TOKEN-9902-not-real';
// The form of the answer of Anthropic on 2026-11-29, with one limit for all models and one for a model.
const ANSWER = { five_hour: null, seven_day: { utilization: 65 }, limits: [
  { kind: 'weekly_all', group: 'weekly', percent: 65, resets_at: '2100-01-01T00:00:00+00:00', scope: null },
  { kind: 'weekly_scoped', group: 'weekly', percent: 78, resets_at: '2100-01-01T00:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null } }] };
const answer = (status, body = ANSWER) => ({ status, json: async () => body });
// A world for one poller: what the keychain gives, what Anthropic answers, and a record of each call.
function world({ tokens = [TOKEN], expiresIn = 3600000, reply = () => answer(200) } = {}) {
  const w = { clock: 1e12, keychainReads: 0, calls: [], saved: [] };
  w.poll = makePoller({ now: () => w.clock, save: (windows) => w.saved.push(windows),
    keychain: () => { const token = tokens[Math.min(w.keychainReads, tokens.length - 1)]; w.keychainReads++; return token ? { token, expiresAt: w.clock + expiresIn } : null; },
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
