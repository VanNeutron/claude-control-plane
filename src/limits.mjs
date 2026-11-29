// The plan limits of the account: the percent used of each window that the status line of Claude Code reports.
// Claude Code 2.1.330 reports the 5 hours and the week of all models; it does NOT report the week of one model
// (Fable). The code takes each window that is there. hooks/limits.sh writes limits.json: numbers and names only.
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, ensureDataDir } from './paths.mjs';

export const limitsPath = () => path.join(dataDir(), 'limits.json');

// bin/control limits seven_day=63 seven_day_fable=76 [--resets <time>]: a Claude session read the limits with the
// tool of the desktop app and writes them. The status line does not run in the desktop app, and it has no limit of
// one model, so a session can be the source of the limits when the switch "planLimits" is off.
// It returns the text of an error, or null. The file has the same form as the one that hooks/limits.sh writes.
export function writeLimits(args, now = new Date()) {
  const at = args.indexOf('--resets'); const resetText = at >= 0 ? args[at + 1] : null;
  const pairs = args.filter((a, i) => at < 0 || (i !== at && i !== at + 1));
  // The exact form only: Date.parse alone takes a text with a number in it as a time.
  const resets = resetText && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(resetText) ? Date.parse(resetText) : NaN;
  if (at >= 0 && Number.isNaN(resets)) return 'The time after --resets is not a time. Use the form 2026-12-01T12:00:00Z.';
  const windows = [];
  for (const p of pairs) {
    const m = /^([a-z0-9_]{1,40})=(\d{1,3}(?:\.\d+)?)$/.exec(p);
    if (!m || Number(m[2]) > 100) return `"${p}" is not a limit. Use name=percent, for example seven_day=63 (the week of all models) or seven_day_fable=76.`;
    windows.push({ name: m[1], pct: Number(m[2]), resets: at >= 0 ? Math.round(resets / 1000) : null });
  }
  if (!windows.length) return 'Use: bin/control limits seven_day=63 seven_day_fable=76 --resets 2026-12-01T12:00:00Z';
  saveWindows(windows, now);
  return null;
}

// Write limits.json: one rename, so the scan never reads a part of it. windows: [{ name, pct, resets }].
export function saveWindows(windows, now = new Date()) {
  ensureDataDir();
  const tmp = `${limitsPath()}.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ at: now.toISOString().replace(/\.\d+Z$/, 'Z'), windows })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, limitsPath());
}

export function scanLimits(db) {
  let doc; try { doc = JSON.parse(fs.readFileSync(limitsPath(), 'utf8')); } catch { return 'no file'; }
  const at = Number.isNaN(Date.parse(doc?.at)) ? null : new Date(doc.at).toISOString();
  if (!at || !Array.isArray(doc.windows)) return 'not read';
  // A reset time is a number of seconds between 2020 and 2100; each other value is no reset time.
  const resetOf = (v) => (Number.isFinite(v) && v > 1577836800 && v < 4102444801 ? new Date(v * 1000).toISOString() : null);
  const rows = doc.windows.filter((w) => w && typeof w === 'object' && typeof w.name === 'string' && /^[a-z0-9_]{1,40}$/.test(w.name) && Number.isFinite(w.pct))
    .map((w) => ({ name: w.name, used_pct: Math.max(0, Math.min(100, w.pct)), resets_at: resetOf(w.resets), seen_at: at }));
  // A window that the newest file does not have keeps its last row: Claude Code drops a window for a time after its reset.
  const put = db.prepare('insert or replace into limits (name, used_pct, resets_at, seen_at) values (?, ?, ?, ?)');
  for (const r of rows) put.run(r.name, r.used_pct, r.resets_at, r.seen_at);
  return 'read';
}
