// One scan: read the machine, write the store. No model call, no write outside the data folder.
import fs from 'node:fs';
import path from 'node:path';
import { openDb, setMeta } from './db.mjs';
import { dataDir, ensureDataDir, thresholds, projectsDir } from './paths.mjs';
import { findProjects, scanGit } from './git.mjs';
import { sampleMachine } from './machine.mjs';
import { ingestEvents, dropTaken, scanTranscripts, scanSubagents, linkClaims } from './sessions.mjs';
import { scanHermes, clearHermes, dropWaits } from './hermes.mjs';
import { scanRunner } from './runner.mjs';
import { scanCi } from './ci.mjs';
import { scanBacklog } from './backlog.mjs';
import { checkRequests } from './requests.mjs';
import { scanContext } from './context.mjs';
import { scanLimits } from './limits.mjs';
import { makeFindings, saveFindings, openAuditFindings } from './findings.mjs';
import { auditFindings } from './audit.mjs';
import { startDue } from './audit-run.mjs';
import { notifyNew } from './notify.mjs';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// One scan at a time: a scan that is still active makes the next one exit (spec section 4, rule 10).
function lock() {
  const p = path.join(dataDir(), 'scan.lock');
  try { const old = Number(fs.readFileSync(p, 'utf8')); if (old && alive(old) && Date.now() - fs.statSync(p).mtimeMs < 10 * 60000) return null; } catch { /* no lock */ }
  fs.writeFileSync(p, String(process.pid), { mode: 0o600 });
  return () => fs.rmSync(p, { force: true });
}

// A log of a background job gets one line for each error. A file above 1 MB is made empty: an old error has no use.
function trimLogs() {
  try { for (const f of fs.readdirSync(dataDir())) if (f.endsWith('.log') && fs.statSync(path.join(dataDir(), f)).size > 1 << 20) fs.truncateSync(path.join(dataDir(), f)); } catch { /* the next scan tries again */ }
}

// `limits` replaces a threshold of config/thresholds.json for one scan (a test sets `notify` with it).
export function scan({ db: given, ci = true, limits: override = {} } = {}) {
  ensureDataDir();
  // A config that cannot be read: no scan in this round, one line in the log (cli.mjs prints the error).
  try { thresholds(); } catch (e) { if (e.config) return { skipped: e.message, errors: [e.message] }; throw e; }
  const release = lock();
  if (!release) return { skipped: 'another scan is active' };
  const db = given || openDb(); const t0 = Date.now(); const now = new Date().toISOString(); const limits = { ...thresholds(), ...override };
  const errors = []; const took = [];
  // One step is one transaction: its rows reach the store together or not at all, and the store syncs one time.
  // The CI step waits for GitHub for seconds, so it has no transaction: a claim of a session must not wait for it.
  const step = (name, fn, tx = true) => {
    const a = Date.now(); if (tx) db.exec('begin');
    try { const r = fn(); if (tx) db.exec('commit'); return r; } catch (e) { try { db.exec('rollback'); } catch { /* no transaction is open */ } errors.push(`${name}: ${e.message.split('\n')[0]}`); return undefined; }
    finally { took.push([name, Date.now() - a]); }
  };
  try {
    const projects = findProjects();
    db.prepare(`delete from projects where path not in (${projects.map(() => '?').join(',') || "''"})`).run(...projects);
    const worktreeMap = []; const runnerPids = []; const backlogs = new Map();
    let worktreeFolders = []; try { worktreeFolders = fs.readdirSync(path.join(projectsDir(), '.worktrees')); } catch { /* no such folder */ }
    for (const p of projects) {
      worktreeMap.push([p, p], ...(step(`git ${path.basename(p)}`, () => scanGit(db, p, now)) || []));
      // A worktree of a session that is gone from git was below .worktrees/<project>/ (the name in any letter case).
      for (const d of worktreeFolders) if (d.toLowerCase() === path.basename(p).toLowerCase()) worktreeMap.push([path.join(projectsDir(), '.worktrees', d), p]);
    }
    for (const p of projects) {
      const pid = step(`runner ${path.basename(p)}`, () => scanRunner(db, p, alive)); if (pid) runnerPids.push(pid);
      // The self check of the backlog requests reads the items of this scan (docs/specs/backlog-requests.md, section 4).
      backlogs.set(p, step(`backlog ${path.basename(p)}`, () => { const b = scanBacklog(db, p); checkRequests(db, p, now); return b; }));
      step(`context ${path.basename(p)}`, () => scanContext(db, p, now));
    }
    step('context global', () => scanContext(db, 'global', now));
    const audit = step('audit', () => auditFindings(db, projects, errors, limits), false);
    if (step('events', () => ingestEvents(db, worktreeMap)) !== undefined) dropTaken();
    step('transcripts', () => scanTranscripts(db, worktreeMap));
    step('subagents', () => scanSubagents(db));
    // Hermes, a second source, off by default (docs/specs/hermes-source.md). Only true turns it on. Off: no file of Hermes is opened.
    const hermes = step('hermes', () => (limits.hermes === true ? scanHermes(db, worktreeMap) : clearHermes(db))); errors.push(...(hermes?.errors || []));
    if (hermes) dropWaits(); // after the commit, as dropTaken
    step('claims', () => linkClaims(db));
    step('limits', () => scanLimits(db));
    step('machine', () => sampleMachine(db, now, runnerPids, limits.sampleKeepDays));
    // GitHub can be slow. The scan has 30 seconds (spec section 4, rule 10): after 20, the other projects wait for the next scan.
    const idle = { left: 2 }; // at most two reads of projects with no work in one scan, so that the reads of many idle projects spread over several scans
    if (ci) for (const p of projects) { if (Date.now() - t0 > 20000) { errors.push('ci: no time left in this scan'); break; } step(`ci ${path.basename(p)}`, () => scanCi(db, p, now, limits.ciIdleMinutes, idle), false); }
    const opened = step('findings', () => saveFindings(db, now, [...makeFindings(db, now, limits, backlogs, { errors: errors.filter((e) => !e.startsWith('ci: no time left')), ms: Date.now() - t0 }), ...(hermes?.findings || []), ...(audit || openAuditFindings(db))]));
    // The five longest steps of this scan, to see where the time goes (names and numbers).
    const result = { at: now, ms: Date.now() - t0, projects: projects.length, errors, steps: took.sort((x, y) => y[1] - x[1]).slice(0, 5).filter((x) => x[1] >= 100) };
    // After the commit and after the scan time: a notification is sent only for a finding that is in the store.
    if (opened && limits.notify) notifyNew(opened);
    // The audit with a model runs in a process of its own: the scan starts it and does not wait (phase 4 spec, section 2).
    step('audit start', () => startDue(db, projects, limits), false);
    trimLogs();
    setMeta(db, 'last_scan', JSON.stringify(result));
    return result;
  } finally { release(); if (!given) db.close(); }
}
