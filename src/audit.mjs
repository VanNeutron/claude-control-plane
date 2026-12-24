// The audit checks that need no model (control-plane-spec.md, "The audit"): a path in an instruction file that
// is not on the disk, and a .env file that git does not ignore. No model, no network, no write. A .env file is
// never opened: only its name goes into a finding.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { claudeDir, projectsDir, projectsSetting, dataDir, neverOpen, hermesDir } from './paths.mjs';
import { setMeta } from './db.mjs';
import { GIT_SAFE } from './git.mjs';
import { withImports, encoded, hermesAuditFiles, isHermesMemory, outsideName } from './context.mjs';

const HOME = () => process.env.HOME || '';
const mdIn = (dir) => { try { return fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.md')).map((f) => path.join(dir, String(f))); } catch { return []; } };
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const closed = (p) => neverOpen().some((n) => { const d = path.join(projectsDir(), n); return p === d || p.startsWith(`${d}/`); });

// The instruction files of one project, as src/context.mjs lists them: CLAUDE.md with its imports, the rules,
// MEMORY.md and the decision log. With the switch "hermes" on also AGENTS.md, SOUL.md and the factory skill. Never the
// memory or the user profile of Hermes, also when a CLAUDE.md imports them or a link leads there.
export function instructionFiles(project) {
  const seen = new Set(); const global = project === 'global';
  withImports(path.join(global ? claudeDir() : project, 'CLAUDE.md'), 0, seen);
  const files = global ? [...seen, ...mdIn(path.join(claudeDir(), 'rules'))] : [...seen, ...mdIn(path.join(project, '.claude', 'rules')),
    path.join(claudeDir(), 'projects', encoded(project), 'memory', 'MEMORY.md'), ...['docs/decisions.md', 'docs/DECISIONS.md', 'DECISIONS.md'].map((r) => path.join(project, r))];
  // A file that CLAUDE.md imports can also be a rule file, and the disk of this Mac does not see the case of a
  // letter: docs/decisions.md and docs/DECISIONS.md can be one file. Each file counts one time.
  // The last name wins: an AGENTS.md that is a link to CLAUDE.md keeps the name CLAUDE.md.
  return [...new Map([...hermesAuditFiles(project), ...files].filter((f) => fs.existsSync(f)).map((f) => [fs.realpathSync.native(f), f]).filter(([r]) => !isHermesMemory(r))).values()];
}

// The place on the disk of a text in backticks, or null when the text is not a path that this check judges.
// "~/.claude" and the projects folder as config/thresholds.json writes it ("~/Projects") use the folders of the
// control plane, so that a test machine is complete.
function target(text, root) {
  if (/\s|[<*$…]|\.\.\./.test(text)) return null;
  // A name pattern (docs/NN-name.md, snapshot-YYYY-MM-DD) and a credentials file are not files that must be there.
  if (/(^|[/._-])(NN|XX|YYYY)([/._-]|$)/.test(text) || /credentials/i.test(path.basename(text))) return null;
  const t = text.replace(/:\d+(-\d+)?$/, '');
  let p; const pd = projectsSetting();
  if (t === '~/.claude' || t.startsWith('~/.claude/')) p = claudeDir() + t.slice(9);
  else if (t.startsWith('~/.hermes/')) p = hermesDir() + t.slice(9);
  else if (t === pd || t.startsWith(`${pd}/`)) p = projectsDir() + t.slice(pd.length);
  else if (t.startsWith('~/')) p = path.join(HOME(), t.slice(2));
  else if (t.startsWith('/Users/')) p = t;
  else if (!root) return null; // a global file has no project folder for a relative path
  else if (t.startsWith('./')) p = path.join(root, t);
  else if (t.split('/')[0] && t.includes('/') && isDir(path.join(root, t.split('/')[0]))) p = path.join(root, t);
  else return null;
  if (neverOpen().includes(t.split('/')[0]) || closed(path.resolve(p))) return null; // spec section 4, rule 4: never opened
  return path.resolve(p);
}

// Each text in backticks, outside a fenced code block, that is a path and is not on the disk: [line number, text].
// A path of the project that git ignores is not dead: such a file (a local config, a data folder) is on the disk
// only when a user makes it. When git fails, the path stays in the list.
export function deadPaths(text, root) {
  const out = []; let fence = false;
  text.split('\n').forEach((l, i) => {
    if (/^\s*```/.test(l)) { fence = !fence; return; }
    if (fence) return;
    for (const m of l.matchAll(/`([^`]+)`/g)) { const p = target(m[1], root); if (p && !fs.existsSync(p)) out.push([i + 1, m[1], p]); }
  });
  // "data/" in .gitignore matches a folder only, and the folder is not there: the slash of the text says that it is one.
  const rel = ([, t, p]) => { const r = root ? path.relative(root, p) : '..'; return !r || r.startsWith('..') ? null : r + (t.endsWith('/') ? '/' : ''); };
  let live = null; try { live = new Set(notIgnored(root, [...new Set(out.map(rel).filter(Boolean))])); } catch { /* git failed: keep each path */ }
  return out.filter((x) => !live || !rel(x) || live.has(rel(x))).map(([n, t]) => [n, t]);
}
// A decision log is a record: its old entries name things that are gone, and that is correct.
const isRecord = (f) => path.basename(f).toLowerCase() === 'decisions.md';

const shown = (f, project) => {
  if (project !== 'global' && f === path.join(claudeDir(), 'projects', encoded(project), 'memory', 'MEMORY.md')) return 'MEMORY.md';
  if (project !== 'global' && f.startsWith(`${project}/`)) return path.relative(project, f);
  if (f.startsWith(`${claudeDir()}/`)) return `~/.claude/${path.relative(claudeDir(), f)}`;
  return outsideName(f);
};

// Each file named .env in the project root or one folder below it. A hidden folder of git, node_modules, a
// worktree folder and a folder with its own .git (another repository or a worktree) are not opened.
const SKIP = new Set(['.git', 'node_modules', '.worktrees', 'worktrees']);
function envFiles(project) {
  const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const isEnv = (d) => d.name === '.env' && (d.isFile() || d.isSymbolicLink());
  const out = list(project).filter(isEnv).map((d) => '.env');
  for (const d of list(project)) if (d.isDirectory() && !SKIP.has(d.name) && !fs.existsSync(path.join(project, d.name, '.git')))
    out.push(...list(path.join(project, d.name)).filter(isEnv).map(() => `${d.name}/.env`));
  return out;
}
// The paths of the list that git does not ignore. A file that git tracks counts as not ignored.
function notIgnored(project, rels) {
  if (!rels.length) return [];
  // -z: git gives each path as it is, with no quotes around a name with special characters.
  const r = spawnSync('git', [...GIT_SAFE, 'check-ignore', '-z', '--stdin'], { cwd: project, input: `${rels.join('\0')}\0`, encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git check-ignore failed in ${path.basename(project)}`);
  const ignored = new Set(r.stdout.split('\0').filter(Boolean));
  return rels.filter((f) => !ignored.has(f));
}

// The findings of both checks for the projects and the global files, in the form of src/findings.mjs. When git
// fails in a project, its open .env findings stay as they are and the error goes to the errors of the scan: a
// blocking finding that closed and opened again would give a second notification.
export function auditFindings(db, projects, errors, limits = { audit: false }) {
  const out = []; const add = (project, category, severity, key, title, evidence, fix) => out.push({ key: `${project}|${key}`, project, category, severity, title, evidence, fix });
  const files = new Map(['global', ...projects].map((p) => [p, instructionFiles(p)]));
  for (const project of ['global', ...projects]) {
    const root = project === 'global' ? null : project; const where = project === 'global' ? 'Global' : path.basename(project);
    for (const f of files.get(project)) {
      const dead = isRecord(f) ? [] : deadPaths(read(f) || '', root); if (!dead.length) continue;
      const name = shown(f, project);
      add(project, 'instructions', 'cleanup', `dead-paths:${name}`, `${where} ${name} names ${dead.length} path(s) that are not on the disk`,
        dead.slice(0, 5).map(([n, p]) => `line ${n}: ${p.slice(0, 200)}`).join('\n'), `In ${name}: correct each path, or remove the line if the file is gone.`);
    }
    if (project === 'global') continue;
    let bad;
    try { bad = notIgnored(project, envFiles(project)); } catch (e) {
      errors.push(`audit: ${e.message}`);
      out.push(...db.prepare('select key, project, category, severity, title, evidence, fix from findings where closed_at is null and key like ?').all(`${project}|env-not-ignored:%`).map((f) => ({ ...f })));
      continue;
    }
    for (const rel of bad)
      add(project, 'repo', 'blocking', `env-not-ignored:${rel}`, `${where}: git does not ignore ${rel}`, `${rel} can hold secrets, and "git check-ignore" does not ignore it. The control plane did not open the file.`,
        `In ${where}: add ".env" to .gitignore. If git tracks the file, run "git rm --cached ${rel}" and change each secret in it.`);
  }
  out.push(...sessionFindings(db, projects, files, limits));
  return out;
}

// The result file of the audit (docs/specs/phase-4-audit.md, sections 3 to 5; src/audit-run.mjs writes it). The scan only
// reads it: no write, no move, no delete. Only names and numbers that the scan checks itself reach the store.
export const auditPath = () => path.join(dataDir(), 'audit.json');
const KINDS = { // one fixed sentence for each kind (section 4, rule 4); a pair in one file has its own sentence
  conflict: { title: (w, a, b) => a === b ? `${w} ${a} has two rules that conflict` : `${w} ${a} has a rule that conflicts with ${b}`, fix: 'Read both lines, keep the rule that is true and change or remove the other.' },
  duplicate: { title: (w, a, b) => a === b ? `${w} ${a} has a rule that is two times in ${a}` : `${w} ${a} has a rule that is also in ${b}`, fix: 'Keep the rule in one file and remove the other copy.' },
  'dead-reference': { title: (w, a) => `${w} ${a} has a rule that names a thing that is gone`, fix: 'Correct the rule, or remove it if the thing is gone.' },
};
const MAX_BYTES = 1 << 20; const MAX_PER_PROJECT = 50; const STALE_DAYS = 9;
const lineCount = (f) => { const t = read(f); return t === null ? 0 : t.split('\n').length - (t.endsWith('\n') ? 1 : 0); };

function sessionFindings(db, projects, files, limits) {
  // One file handle for the size and the read: a file that the session renames in between cannot pass the size check.
  let fd; try { fd = fs.openSync(auditPath(), 'r'); } catch { return []; } // no file: no audit ran yet (section 5)
  let st; let text = null;
  try { st = fs.fstatSync(fd); if (st.isFile() && st.size <= MAX_BYTES) text = fs.readFileSync(fd, 'utf8'); } catch { /* read as not JSON */ } finally { fs.closeSync(fd); }
  if (!st) return [];
  const keep = () => db.prepare("select key, project, category, severity, title, evidence, fix from findings where closed_at is null and key like '%|audit-session:%'").all().map((f) => ({ ...f }));
  let doc = null;
  if (text !== null) try { doc = JSON.parse(text); } catch { /* not JSON */ }
  const at = typeof doc?.at === 'string' && /^\d{4}-\d\d-\d\dT/.test(doc.at) ? Date.parse(doc.at) : NaN;
  // A file that cannot be read keeps the findings that are open: the last good result stays until a next good one.
  // Its age comes from the time of the file.
  const time = Number.isNaN(at) ? st.mtimeMs : at;
  const stale = Date.now() - time > STALE_DAYS * 86400000 ? [{ key: 'global|audit-session:stale', project: 'global', category: 'instructions', severity: 'cleanup',
    title: 'The audit did not run', evidence: `The newest result of the audit is from ${new Date(time).toISOString().slice(0, 10)}.${limits.audit === true ? ' The scan starts an audit of each project at least one time each week.' : ' The automatic audit is off (the switch "audit" in config/local.json).'}`,
    fix: 'In the folder of the control plane, run "bin/control audit global" and read its line. If it says "failed", start "claude" one time in a terminal to check the sign-in.' }] : [];
  if (Number.isNaN(at) || !Array.isArray(doc.findings)) return [...keep().filter((f) => !f.key.endsWith(':stale')), ...stale];

  // The known files of a project: its own instruction files and the global ones. The disk ignores letter case and
  // ~/.claude holds symlinks, so a name of the file matches in lower case, as written and with its links resolved.
  // The path of the file is compared as text: the scan opens no file that the result file names.
  const index = (list, project) => { const m = new Map(); for (const f of list) { const v = { name: shown(f, project), lines: lineCount(f) };
    m.set(f.toLowerCase(), v); try { m.set(fs.realpathSync.native(f).toLowerCase(), v); } catch { /* gone since the list */ } } return m; };
  const known = new Map(); const byName = new Map(projects.map((p) => [path.basename(p).toLowerCase(), p]));
  const lookup = (project) => { if (!known.has(project)) known.set(project, project === 'global' ? index(files.get('global'), 'global') : new Map([...index(files.get('global'), 'global'), ...index(files.get(project), project)])); return known.get(project); };
  const place = (m, x) => { if (!x || typeof x !== 'object' || typeof x.file !== 'string' || !path.isAbsolute(x.file)) return null;
    const f = m.get(path.resolve(x.file).toLowerCase()); return f && Number.isInteger(x.line) && x.line >= 1 && x.line <= f.lines ? { name: f.name, line: x.line } : null; };

  // One finding for each project, kind and pair of files (one file for a dead reference). Its key holds no line
  // number, so an edit that moves a line keeps the finding; its evidence lists each pair of lines.
  const out = new Map(); const seen = new Set(); const per = new Map(); let dropped = 0;
  for (const r of doc.findings) {
    const kind = r && typeof r === 'object' && typeof r.kind === 'string' && Object.hasOwn(KINDS, r.kind) ? r.kind : null;
    const project = typeof r?.project !== 'string' ? null : r.project === 'global' ? 'global' : byName.get(r.project.toLowerCase()) || null;
    const m = project && lookup(project); const a = m && place(m, r.a);
    const b = kind === 'dead-reference' ? (r.b === undefined ? true : null) : m && place(m, r.b);
    if (!kind || !a || !b || (per.get(project) || 0) >= MAX_PER_PROJECT) { dropped++; continue; }
    // A pair in the other order is the same: the two places go in a fixed order, by file and then by line.
    const [x, y] = b === true ? [a] : [a, b].sort((p, q) => (p.name < q.name ? -1 : p.name > q.name ? 1 : p.line - q.line));
    const pair = `${project}|${kind}:${x.name}:${x.line}:${y ? `${y.name}:${y.line}` : ''}`;
    if (seen.has(pair)) continue;
    seen.add(pair); per.set(project, (per.get(project) || 0) + 1);
    const key = `${project}|audit-session:${kind}:${y ? `${x.name}:${y.name}` : x.name}`;
    // The title and the evidence name the two files in the order of the first pair of the result file.
    const where = project === 'global' ? 'Global' : path.basename(project);
    if (!out.has(key)) out.set(key, { key, project, category: 'instructions', severity: 'cleanup', title: KINDS[kind].title(where, a.name, b.name), first: a.name, lines: [], fix: KINDS[kind].fix });
    const g = out.get(key); const [u, v] = y && x.name !== y.name && y.name === g.first ? [y, x] : [x, y];
    const line = !v ? `${u.name} line ${u.line}` : u.name === v.name ? `${u.name} lines ${u.line} and ${v.line}` : `${u.name} line ${u.line}; ${v.name} line ${v.line}`;
    g.lines.push([u.line, v?.line ?? 0, line]);
  }
  const found = [...out.values()].map(({ lines, first, ...f }) => ({ ...f, evidence: lines.sort((p, q) => p[0] - q[0] || p[1] - q[1]).map((l) => l[2]).join('\n') }));
  setMeta(db, 'audit_session', JSON.stringify({ at: new Date(at).toISOString(), kept: seen.size, dropped }));
  return [...found, ...stale];
}
