// The audit run with a model (docs/specs/phase-4-audit.md, section 2). The scan decides if a run is due and starts
// `bin/control audit` as a process of its own; the scan itself makes no model call and does not wait. The command
// starts one `claude -p` run that can only read the instruction files, takes the findings of its answer, and writes
// audit.json. The store gets names and numbers of the run only: no text of the answer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { claudeDir, projectsDir, dataDir, ensureDataDir, thresholds, REPO, neverOpen } from './paths.mjs';
import { openDb, insert } from './db.mjs';
import { findProjects } from './git.mjs';
import { instructionFiles, auditPath } from './audit.mjs';

// The launchd agent has no ~/.local/bin in its PATH: the full path of the installed command.
export const claudeBin = () => process.env.CONTROL_CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude');
const QUIET_MS = 10 * 60000; const WEEK_MS = 7 * 86400000; const RETRY_MS = 3600000; const TIME_LIMIT_MS = 5 * 60000;
const MAX_OUT = 5 << 20; const MAX_FINDINGS = 50; const KINDS = ['conflict', 'duplicate', 'dead-reference'];
const lockPath = () => path.join(dataDir(), 'audit.lock');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const real = (f) => { try { return fs.realpathSync.native(f); } catch { return null; } };
const inside = (p, d) => p === d || p.startsWith(`${d}/`);

// Folders that the model never gets: the folders of "neverOpen" and ~/.claude/projects (transcripts and memory of all sessions).
function forbidden() {
  const list = [...neverOpen().map((n) => path.join(projectsDir(), n)), path.join(claudeDir(), 'projects')];
  return [...new Set([...list, ...list.map(real).filter(Boolean)])];
}

// What one run reads: the instruction files of the target (a project folder or 'global') by their real path, the
// folders outside the project that hold them, and one signature of their paths, sizes and times of change. A file
// in a forbidden folder is left out. A folder that holds a forbidden folder (a plain ~/.claude holds
// ~/.claude/projects) is given to the run with a deny rule for each forbidden folder in it. With no instruction file
// of its own, a target has nothing to audit.
export function plan(target) {
  const global = target === 'global'; const bad = forbidden();
  const files = new Map(); const dirs = new Set();
  for (const f of global ? instructionFiles('global') : [...instructionFiles(target), ...instructionFiles('global')]) {
    const r = real(f); if (!r || files.has(r)) continue;
    const d = path.dirname(r);
    if (bad.some((b) => inside(r, b))) continue;
    files.set(r, f);
    if (global || !inside(r, target)) dirs.add(d);
  }
  const deny = bad.filter((b) => [...dirs].some((d) => inside(b, d)));
  const own = [...files.keys()].filter((r) => global || inside(r, target));
  if (!own.length) return null;
  const stats = [...files.keys()].sort().map((r) => { const s = fs.statSync(r); return [r, s.size, s.mtimeMs]; });
  return { target, name: global ? 'global' : path.basename(target), files: [...files.keys()], listed: [...files.values()], dirs: [...dirs], deny,
    sig: crypto.createHash('sha256').update(stats.map((x) => x.join('\t')).join('\n')).digest('hex').slice(0, 32), newest: Math.max(...stats.map((x) => x[2])) };
}

// The target that is due now (section 2, "When a run is due"), or null. At most one: the one with the oldest audit.
export function dueTarget(db, projects, now = Date.now()) {
  let best = null;
  for (const t of ['global', ...projects]) {
    const p = plan(t); if (!p) continue;
    const last = db.prepare('select at, result from audit_runs where project = ? order by at desc limit 1').get(t);
    if (last && last.result !== 'ok' && now - Date.parse(last.at) < RETRY_MS) continue; // a failed run waits one hour
    const ok = db.prepare("select at, signature from audit_runs where project = ? and result = 'ok' order by at desc limit 1").get(t);
    const due = ((!ok || ok.signature !== p.sig) && now - p.newest >= QUIET_MS) || (ok && now - Date.parse(ok.at) >= WEEK_MS);
    const age = ok ? Date.parse(ok.at) : 0;
    if (due && (!best || age < best.age)) best = { t, age };
  }
  return best ? best.t : null;
}

// The process number of a live audit, or 0. A lock older than 10 minutes is stale: a run has a limit of 5.
export function lockHolder() {
  try { const pid = Number(fs.readFileSync(lockPath(), 'utf8')); if (pid && alive(pid) && Date.now() - fs.statSync(lockPath()).mtimeMs < 10 * 60000) return pid; } catch { /* no lock */ }
  return 0;
}

// The step of the scan: start the due audit as a process of its own and return at once. The process has its own
// session and process group (detached), so it is no child that launchd stops with the scan, and the scan does not wait.
export function startDue(db, projects, limits) {
  if (!limits.audit || db.prepare('select 1 from runners where active = 1').get() || lockHolder()) return null;
  // A gap between two starts: a change of a global file makes each project due, and the usage of the plan must not go in one burst.
  const last = db.prepare('select max(at) at from audit_runs').get()?.at;
  if (last && Date.parse(last) > Date.now() - (limits.auditGapMinutes ?? 10) * 60000) return null;
  const t = dueTarget(db, projects); if (!t) return null;
  const log = fs.openSync(path.join(dataDir(), 'audit.log'), 'a', 0o600);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.mjs'), 'audit', t === 'global' ? 'global' : path.basename(t)],
    { detached: true, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  fs.writeFileSync(lockPath(), String(child.pid), { mode: 0o600 });
  child.unref();
  return t;
}

// The command line of the run (section 2, "The run"). Read is the only tool: no Bash, no Write, no Edit, no web,
// no subagent, no MCP server. --restricted ignores the settings files of the user and of the project (so no hook
// of a project runs) and keeps the file tools in the working folders. The deny rules keep each .env file closed, and
// each forbidden folder inside a working folder ("//" starts an absolute path in a permission rule of Claude Code).
export function commandLine(p) {
  const args = ['-p', '--output-format', 'json', '--tools', 'Read', '--allowedTools', 'Read', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--restricted', '--strict-mcp-config', '--no-session-persistence', '--settings', JSON.stringify({ permissions: { deny: ['Read(**/.env)', 'Read(**/.env.*)', ...(p.deny || []).map((b) => `Read(/${b}/**)`)] } })];
  for (const d of p.dirs) args.push('--add-dir', d);
  return args;
}
// A key in the environment would send the run to a paid account: the run uses the sign-in of the plan only.
const PAID = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY)$/;
export const runEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !PAID.test(k)));

const promptFor = (p) => fs.readFileSync(path.join(REPO, 'config', 'audit-prompt.md'), 'utf8')
  .replaceAll('{{PROJECT}}', p.name).replace('{{FILES}}', p.files.map((f) => `- ${f}`).join('\n'))
  .replace('{{NEVER_OPEN}}', forbidden().map((d) => `\`${d}\``).join(', '));

function call(args, cwd, input, timeoutMs) {
  return new Promise((resolve) => {
    let out = ''; let timedOut = false;
    const child = spawn(claudeBin(), args, { cwd, env: runEnv(), stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < MAX_OUT) out += d; });
    child.stdin.on('error', () => { /* the command ended before it read the prompt */ });
    child.on('error', () => { clearTimeout(timer); resolve({ code: -1, out: '', timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, timedOut }); });
    // After the kill, a process in another group can keep stdout open: the end of the command is enough.
    child.on('exit', (code) => { if (timedOut) resolve({ code, out, timedOut }); });
    child.stdin.end(input);
  });
}

// The findings of the answer: a JSON object with "findings", alone or in a code block.
function answerFindings(text) {
  const tries = [text.trim(), (text.match(/```(?:json)?\s*\n([\s\S]*?)```/) || [])[1], text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)];
  for (const t of tries) { try { const d = JSON.parse(t); if (Array.isArray(d?.findings)) return d.findings; } catch { /* next form */ } }
  return null;
}

// Only the fields of section 3, and only a file that the prompt named: no other text of the answer reaches the file.
function clean(found, p) {
  const allowed = new Set([...p.files, ...p.listed].map((f) => f.toLowerCase()));
  const place = (x) => (x && typeof x === 'object' && typeof x.file === 'string' && path.isAbsolute(x.file) && allowed.has(path.resolve(x.file).toLowerCase())
    && Number.isInteger(x.line) && x.line >= 1 && x.line <= 100000 ? { file: path.resolve(x.file), line: x.line } : null);
  const kept = []; let dropped = 0;
  for (const r of found) {
    const kind = typeof r?.kind === 'string' && KINDS.includes(r.kind) ? r.kind : null;
    const a = place(r?.a); const b = kind === 'dead-reference' ? (r.b === undefined ? true : null) : place(r?.b);
    if (!kind || typeof r.project !== 'string' || r.project.toLowerCase() !== p.name.toLowerCase() || !a || !b || kept.length >= MAX_FINDINGS) { dropped++; continue; }
    kept.push(b === true ? { project: p.name, kind, a } : { project: p.name, kind, a, b });
  }
  return { kept, dropped };
}

// Replace the findings of one target in the result file and keep those of the others. Write the temporary file, then rename.
function writeResult(p, findings) {
  let doc = null;
  try { if (fs.statSync(auditPath()).size <= 1 << 20) doc = JSON.parse(fs.readFileSync(auditPath(), 'utf8')); } catch { /* no file, or not JSON */ }
  const others = Array.isArray(doc?.findings) ? doc.findings.filter((f) => !(typeof f?.project === 'string' && f.project.toLowerCase() === p.name.toLowerCase())) : [];
  const tmp = `${auditPath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), findings: [...others, ...findings] }), { mode: 0o600 });
  fs.renameSync(tmp, auditPath());
}

// One run for one target. A run that fails (an error, a time-out, an answer that is not JSON) leaves the result file as it is.
export async function runAudit(db, target, { timeoutMs = TIME_LIMIT_MS } = {}) {
  const p = plan(target); if (!p) return { name: target === 'global' ? 'global' : path.basename(target), result: 'nothing' };
  const at = new Date().toISOString(); const t0 = Date.now();
  const cwd = target === 'global' ? fs.mkdtempSync(path.join(os.tmpdir(), 'control-audit-')) : target;
  let r; try { r = await call(commandLine(p), cwd, promptFor(p), timeoutMs); } finally { if (target === 'global') fs.rmSync(cwd, { recursive: true, force: true }); }
  let doc = null; try { doc = JSON.parse(r.out); } catch { /* not JSON */ }
  const u = doc?.usage || {}; const n = (v) => (Number.isInteger(v) ? v : null);
  const found = !r.timedOut && r.code === 0 && doc?.type === 'result' && doc.subtype === 'success' && !doc.is_error && typeof doc.result === 'string' ? answerFindings(doc.result) : null;
  let result = found ? 'ok' : doc?.stop_reason === 'refusal' ? 'refused' : 'failed'; let kept = []; let dropped = 0;
  if (found) { ({ kept, dropped } = clean(found, p)); writeResult(p, kept); }
  const row = { project: target, at, seconds: Math.round((Date.now() - t0) / 100) / 10, input_tokens: n(u.input_tokens), output_tokens: n(u.output_tokens),
    cache_read_tokens: n(u.cache_read_input_tokens), cache_creation_tokens: n(u.cache_creation_input_tokens), result, timed_out: r.timedOut, signature: p.sig, kept: kept.length, dropped };
  insert(db, 'audit_runs', row);
  return { name: p.name, ...row };
}

// bin/control audit [project]: one named target, or the one that is due. One line of names and numbers on stdout.
export async function auditCommand(name) {
  ensureDataDir(); const db = openDb(); const say = (t) => console.log(`${new Date().toISOString()} ${t}`);
  try {
    // The switch stops the runs that start by themselves. A run with a name is a request of the user (or a start
    // by the scan, which checks the switch itself), so it runs also when the switch is false.
    if (!name && !thresholds().audit) { say('The audit is off: the switch "audit" in config/thresholds.json is false. Name a project (or global) to run one audit now.'); return 0; }
    const projects = findProjects(); let target;
    if (name) {
      target = name === 'global' ? 'global' : projects.find((q) => path.basename(q).toLowerCase() === name.toLowerCase());
      if (!target) { say(`No project ${name}. Use the folder name of a project, or global.`); return 1; }
    } else {
      if (db.prepare('select 1 from runners where active = 1').get()) { say('A runner is active: no audit now.'); return 0; }
      target = dueTarget(db, projects); if (!target) { say('No audit is due.'); return 0; }
    }
    const holder = lockHolder(); if (holder && holder !== process.pid) { say('Another audit is active.'); return 1; }
    fs.writeFileSync(lockPath(), String(process.pid), { mode: 0o600 });
    try {
      const r = await runAudit(db, target);
      if (r.result === 'nothing') { say(`audit of ${r.name}: it has no instruction file to read.`); return 0; }
      say(`audit of ${r.name}: ${r.result}${r.timed_out ? ' (time-out)' : ''} in ${r.seconds} s; tokens: ${r.input_tokens ?? '?'} input, ${r.cache_read_tokens ?? '?'} from the cache, `
        + `${r.cache_creation_tokens ?? '?'} to the cache, ${r.output_tokens ?? '?'} output; ${r.kept} finding(s) kept, ${r.dropped} dropped`);
      return r.result === 'ok' ? 0 : 1;
    } finally { try { if (Number(fs.readFileSync(lockPath(), 'utf8')) === process.pid) fs.rmSync(lockPath()); } catch { /* gone */ } }
  } finally { db.close(); }
}
