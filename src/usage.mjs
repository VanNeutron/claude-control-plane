// The plan limits, read from Anthropic. This is OFF by default: the switch "planLimits" in config/thresholds.json
// must be true. While it is false, startUsage returns at once: no read of the keychain and no request.
// When it is on, the dashboard server is the one process of the control plane that stays active, so it holds the
// sign-in token of Claude Code in its memory: one read of the keychain for each life of the token, one small
// request each 10 minutes. The address is not a documented API: Anthropic can change it or stop it at any time.
//
// Rules of this file (phase 2 spec, section 4, rule 9):
// - The token is never written: not to a file, not to a log, not to the store, not into an error text.
// - Read only. This code never renews the token: a renewal by another program can sign Claude Code out.
// - The token goes to ONE address, the constant below. No setting, no environment variable changes it.
// - Only the percent, the reset time and a short name of each limit are kept (names and numbers).
import { execFileSync } from 'node:child_process';
import { saveWindows } from './limits.mjs';
import { thresholds } from './paths.mjs';

const ADDRESS = 'https://api.anthropic.com/api/oauth/usage'; // the address that Claude Code 2.1.330 asks for /usage
const KEYCHAIN_ITEM = 'Claude Code-credentials';
const KEYCHAIN_WAIT_MS = 30 * 60000; // after a token that is too old or refused: the next read of the keychain

// The access token and its end time from the keychain item of Claude Code. The item has more (a renewal token, the
// tokens of connectors): this function returns two values and drops the rest.
export function readKeychain() {
  let raw;
  try { raw = execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_ITEM, '-w'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  try { const o = JSON.parse(raw).claudeAiOauth; const end = Number(o?.expiresAt) || 0; // milliseconds; a value in seconds is made milliseconds; 0: no end time is known
    return typeof o?.accessToken === 'string' && o.accessToken ? { token: o.accessToken, expiresAt: end && end < 1e11 ? end * 1000 : end } : null; } catch { return null; }
}

// A kind is a short word of Anthropic ("weekly_all"); a model is a short name ("Fable"). A longer or other text is
// not a name: its limit is dropped, so no part of an unknown text reaches the store.
const KIND = /^[a-z][a-z0-9_]{0,23}$/; const MODEL = /^[A-Za-z0-9][A-Za-z0-9 .-]{0,19}$/;
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
// The answer of Anthropic as windows: [{ name, pct, resets }]. The week of all models has the name of the status
// line ("seven_day"); the week of one model is "seven_day_<model>". A limit with no number is dropped.
export function windowsOf(answer) {
  const out = []; const seen = new Set();
  for (const l of Array.isArray(answer?.limits) ? answer.limits : []) {
    if (!l || typeof l !== 'object' || !Number.isFinite(l.percent) || typeof l.kind !== 'string' || !KIND.test(l.kind)) continue;
    const given = l.scope?.model?.display_name;
    if (given != null && (typeof given !== 'string' || !MODEL.test(given))) continue;
    const model = given ? slug(given) : '';
    const name = l.kind === 'weekly_all' ? 'seven_day' : l.kind === 'weekly_scoped' && model ? `seven_day_${model}` : `${l.kind}${model ? `_${model}` : ''}`.slice(0, 40);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const at = Date.parse(l.resets_at);
    out.push({ name, pct: Math.max(0, Math.min(100, l.percent)), resets: Number.isNaN(at) ? null : Math.round(at / 1000) });
  }
  return out;
}

// One poller. `deps` exist for the tests only: the real ones are the keychain, fetch and the clock.
export function makePoller({ keychain = readKeychain, ask = fetch, now = () => Date.now(), save = saveWindows } = {}) {
  let held = null; let nextKeychainRead = 0;
  const fresh = () => held && (!held.expiresAt || held.expiresAt > now() + 60000);
  const take = () => { if (now() < nextKeychainRead) return false; held = keychain(); nextKeychainRead = now() + KEYCHAIN_WAIT_MS; return fresh(); };
  const call = async () => ask(ADDRESS, { headers: { Authorization: `Bearer ${held.token}`, 'anthropic-beta': 'oauth-2025-04-20' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  // It returns one word for the log: 'read', 'no token', 'refused', 'failed'. Never a text of the answer.
  return async function poll() {
    try {
      let justRead = false;
      if (!fresh()) { if (!take()) return 'no token'; justRead = true; }
      let r = await call();
      // A refused token that this server held for a time: Claude Code has made a new one. Read the keychain one time
      // and try one time more. A token that came from the keychain in this same poll is not read again: the next
      // read is in 30 minutes.
      if (r.status === 401 || r.status === 403) {
        if (justRead) { held = null; return 'refused'; }
        nextKeychainRead = 0; const old = held.token;
        if (!take() || held.token === old) { held = null; return 'refused'; }
        r = await call();
        if (r.status === 401 || r.status === 403) { held = null; return 'refused'; }
      }
      if (r.status !== 200) return 'failed';
      const windows = windowsOf(await r.json());
      if (windows.length) save(windows);
      return 'read';
    } catch { return 'failed'; }
  };
}

// The dashboard server starts this one time. A state that changes makes one line in the log of the server.
// With the switch off, it returns null before it makes the poller. `deps` exist for the tests only (see makePoller).
export function startUsage({ everyMs = 10 * 60000, on = thresholds().planLimits === true, ...deps } = {}) {
  if (!on) return null;
  const poll = makePoller(deps); let last = '';
  const tick = async () => { const state = await poll(); if (state !== last) { console.log(`${new Date().toISOString()} plan limits: ${state}`); last = state; } };
  tick(); return setInterval(tick, everyMs).unref?.() ?? null;
}
