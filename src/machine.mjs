// One sample of the machine: CPU, memory, and the memory of all runner trees.
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { insert } from './db.mjs';

const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }); } catch { return ''; } };

// rows: [pid, ppid, rssKb, cpu]. The memory of some processes and of each process below them, in GB.
export function treeRssGb(rows, roots) {
  const inTree = new Set(roots);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (!inTree.has(pid) && inTree.has(ppid)) { inTree.add(pid); grew = true; } }
  return rows.reduce((sum, [pid, , rss]) => sum + (inTree.has(pid) ? rss : 0), 0) / 1048576;
}
export const psRows = () => run('ps', ['-axo', 'pid=,ppid=,rss=,%cpu=']).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r.length === 4);

// Memory in use as Activity Monitor counts it: active, wired and compressed pages.
export function memUsedGb(vmStat = run('vm_stat', [])) {
  const page = Number(vmStat.match(/page size of (\d+) bytes/)?.[1] || 16384);
  const pages = (name) => Number(vmStat.match(new RegExp(`${name}:\\s+(\\d+)`))?.[1] || 0);
  return (pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page / 2 ** 30;
}

export function sampleMachine(db, now, runnerPids, keepDays) {
  const rows = psRows();
  const cpu = Math.min(100, rows.reduce((s, r) => s + r[3], 0) / os.cpus().length);
  insert(db, 'samples', { at: now, cpu_pct: Number(cpu.toFixed(1)), mem_used_gb: Number(memUsedGb().toFixed(2)),
    mem_total_gb: Number((os.totalmem() / 2 ** 30).toFixed(1)), runner_rss_gb: Number(treeRssGb(rows, runnerPids).toFixed(2)) });
  db.prepare('delete from samples where at < ?').run(new Date(Date.parse(now) - keepDays * 86400000).toISOString());
  return rows;
}
