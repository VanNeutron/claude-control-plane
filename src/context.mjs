// The size of each instruction file: lines and bytes, with one row each day for the growth rate. The scan reads
// the files to count them and stores no text of them. With the switch "hermes" on, the files of Hermes count too
// (docs/specs/hermes-source.md, section 11): this file says which ones, and which of them the audit gets.
import fs from 'node:fs';
import path from 'node:path';
import { claudeDir, projectsDir, neverOpen, hermesDir, thresholds } from './paths.mjs';
import { replaceRows, insert } from './db.mjs';

const count = (t) => ({ lines: t.split('\n').length - (t.endsWith('\n') ? 1 : 0), bytes: Buffer.byteLength(t), text: t });
const size = (p) => { try { return count(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const mdIn = (dir) => { try { return fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.md')).map((f) => path.join(dir, String(f))); } catch { return []; } };

// A CLAUDE.md with each file that it imports with "@path" (at most four hops, as Claude Code does): the total counts.
export function withImports(file, depth = 0, seen = new Set()) {
  // An import that points into a folder that the scan never opens is not followed (spec section 4, rule 4).
  if (neverOpen().some((n) => file === path.join(projectsDir(), n) || file.startsWith(`${path.join(projectsDir(), n)}/`))) return { lines: 0, bytes: 0, files: 0 };
  const s = size(file);
  if (!s || seen.has(file)) return { lines: 0, bytes: 0, files: 0 };
  seen.add(file);
  const total = { lines: s.lines, bytes: s.bytes, files: 1 };
  if (depth < 4) for (const m of s.text.matchAll(/(?:^|\s)@((?:~|\.{0,2})?\/?[\w./-]+\.md)\b/g)) {
    const p = m[1].startsWith('~') ? path.join(process.env.HOME || '', m[1].slice(1)) : path.resolve(path.dirname(file), m[1]);
    const t = withImports(p, depth + 1, seen); total.lines += t.lines; total.bytes += t.bytes; total.files += t.files;
  }
  return total;
}
// The folder of a project in ~/.claude/projects: each character that is not a letter or a digit becomes "-".
export const encoded = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');

const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const inside = (p, dir) => { const a = p.toLowerCase(); const b = dir.toLowerCase(); return a === b || a.startsWith(`${b}/`); }; // the disk of a Mac does not see the case of a letter
const closed = (r) => neverOpen().some((n) => { const d = path.join(projectsDir(), n); return inside(r, d) || inside(r, real(d) || d); });
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }; // not a pipe: a read of one waits for ever
// The files of one folder whose name fits, with the name that the disk has: docs/decisions.md and docs/DECISIONS.md are one file.
const named = (dir, form) => { try { return fs.readdirSync(dir).filter((f) => form.test(f)).map((f) => path.join(dir, f)); } catch { return []; } };

// --- The files of Hermes (docs/specs/hermes-source.md, section 11) ---
export const hermesOn = () => thresholds().hermes === true;
const PROFILE = /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,79}$/;
const KINDS = ['hermes_memory', 'hermes_user', 'soul', 'agents', 'handover', 'skill']; // each kind that is counted only with the switch on
const FACTORY_SKILL = 'software-factory'; // the one skill that the audit gets
const NOT_SKILLS = new Set(['node_modules', 'venv', 'site-packages', '__pycache__']); const PARTS = new Set(['references', 'templates', 'assets', 'scripts']); // the lists of Hermes

// The folder of the default profile and of each other profile.
function homes() {
  const root = hermesDir(); let names = [];
  try { names = fs.readdirSync(path.join(root, 'profiles')).filter((n) => PROFILE.test(n)); } catch { /* no other profile */ }
  return [root, ...names.map((n) => path.join(root, 'profiles', n))];
}
// A file as text, or null: a folder, a pipe, a file that is gone, or one whose real place is in a folder of "neverOpen".
function textOf(file) {
  const r = real(file); if (!r || closed(r)) return null;
  try { return isFile(r) ? fs.readFileSync(r, 'utf8').replace(/^\ufeff/, '') : null; } catch { return null; }
}

// One value of config.yaml: `key` directly below the top-level `section`, as a list of texts. Not a YAML reader: it knows
// the forms that this file needs (a plain or quoted value, a list in one or more lines, a section in { }) and gives [] for the rest.
function setting(text, section, key) {
  const bare = (v) => { const q = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(v.trim()); return q ? q[2] : v.replace(/(^|\s)#.*$/, '').trim(); };
  const pair = /^\s*(["']?)([\w-]+)\1\s*:(?:\s+(.*))?$/; let on = false; let level = null; let list = null;
  for (const l of (text || '').split(/\r?\n/)) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const m = pair.exec(l); const indent = /^\s*/.exec(l)[0].length;
    if (list && /^\s*-\s/.test(l) && indent >= level) { list.push(bare(l.replace(/^\s*-\s+/, ''))); continue; }
    if (list) return list;
    if (indent === 0) {
      on = m?.[2] === section; level = null;
      const flow = on && /^\{(.*)\}/.exec((m[3] || '').trim()); const v = flow && flow[1].split(',').map((x) => pair.exec(x)).find((x) => x?.[2] === key);
      if (v) return [bare(v[3] || '')];
    } else if (on) {
      level ??= indent; if (indent !== level || m?.[2] !== key) continue;
      const v = (m[3] || '').trim(); const flow = /^\[(.*)\]/.exec(v);
      if (flow) return flow[1].split(',').map(bare).filter(Boolean);
      if (bare(v)) return [bare(v)];
      list = [];
    }
  }
  return list || [];
}
// The limits of the memory and of the user profile, in characters: from config.yaml of the profile, else the defaults of Hermes.
export function hermesLimits(home, text = textOf(path.join(home, 'config.yaml'))) {
  const limits = thresholds();
  const number = (key, other) => { const v = setting(text, 'memory', key)[0] || ''; const n = /^\d[\d_]*$/.test(v) ? Number(v.replaceAll('_', '')) : 0; return n > 0 ? n : other; };
  return [number('memory_char_limit', limits.hermesMemoryChars), number('user_char_limit', limits.hermesUserChars)];
}
// The characters of a memory file as Hermes counts them: its entries with no space around them, each one time, with the sign between them.
function memoryChars(text) {
  const entries = text.replace(/\r\n?/g, '\n').split('\n§\n').map((e) => e.trim()).filter(Boolean);
  return [...[...new Set(entries)].join('\n§\n')].length;
}

// The skills in one folder that came with Hermes or from its hub, by name: the user did not write them.
function suppliedSkills(dir) {
  const listed = (f) => (textOf(path.join(dir, f)) || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(':')[0].trim());
  const names = new Set([...listed('.bundled_manifest'), ...listed('.curator_suppressed')]);
  try {
    for (const [name, e] of Object.entries(JSON.parse(textOf(path.join(dir, '.hub', 'lock.json'))).installed)) { names.add(name); if (typeof e?.install_path === 'string') names.add(path.basename(e.install_path)); }
  } catch { /* nothing from the hub */ }
  return names;
}
// The name in the first lines of a SKILL.md.
const skillName = (text) => { const head = /^---\s*\n([\s\S]*?)(?:\n---|$)/.exec(text.slice(0, 4000))?.[1] || ''; return /^name:\s*(.+)$/m.exec(head)?.[1].trim().replace(/^["']|["']$/g, ''); };
// Each SKILL.md below a folder that the user or Hermes wrote. `seen` stops a loop of links.
function ownSkills(dir, supplied = suppliedSkills(dir), depth = 0, seen = new Set()) {
  const r = real(dir); if (!r || closed(r) || seen.has(r) || depth > 6) return [];
  seen.add(r); let names; try { names = fs.readdirSync(r); } catch { return []; }
  const out = []; const here = names.includes('SKILL.md'); const file = path.join(dir, 'SKILL.md');
  if (here && !supplied.has(path.basename(dir))) { const text = textOf(file); if (text !== null && !supplied.has(skillName(text))) out.push(file); }
  for (const n of names) if (!n.startsWith('.') && !NOT_SKILLS.has(n) && !(here && PARTS.has(n)) && isDir(path.join(r, n))) out.push(...ownSkills(path.join(dir, n), supplied, depth + 1, seen));
  return out;
}
// The folders with skills of one profile: its own one, and the ones that its config names.
function skillFolders(home, config) {
  const expand = (p) => path.resolve(home, p.replace(/^~(?=\/|$)/, () => process.env.HOME || '~').replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => process.env[a || b] ?? all));
  return [path.join(home, 'skills'), ...[...setting(config, 'skills', 'create_dir'), ...setting(config, 'skills', 'external_dirs')].map(expand)];
}

// The files of Hermes of one project, or of 'global', each one time: { file, kind, limit }. Empty with the switch off.
export function hermesFiles(project) {
  if (!hermesOn()) return [];
  const out = []; const seen = new Set();
  const add = (kind, files, limit = null) => { for (const file of files) { const r = real(file); if (r && !seen.has(r) && !closed(r) && isFile(r)) { seen.add(r); out.push({ file, kind, limit }); } } };
  if (project !== 'global') {
    seen.add(real(path.join(project, 'CLAUDE.md'))); // AGENTS.md is often a link to it
    add('agents', named(project, /^agents\.md$/i));
    // HANDOVER.md first: when one name is a link to the other, the one row keeps this name, and with it its history.
    for (const form of [/^handover\.md$/i, /^handoff\.md$/i]) add('handover', [...named(project, form), ...named(path.join(project, 'docs'), form)]);
    return out;
  }
  for (const home of homes()) {
    const config = textOf(path.join(home, 'config.yaml')); const [memory, user] = hermesLimits(home, config);
    add('hermes_memory', [path.join(home, 'memories', 'MEMORY.md')], memory); add('hermes_user', [path.join(home, 'memories', 'USER.md')], user);
    add('soul', [path.join(home, 'SOUL.md')]); add('agents', named(home, /^agents\.md$/i));
    for (const dir of skillFolders(home, config)) add('skill', ownSkills(dir));
  }
  return out;
}
// The files of Hermes that the audit gets: AGENTS.md, SOUL.md and the factory skill, and no other kind.
export const hermesAuditFiles = (project) => hermesFiles(project)
  .filter((f) => f.kind === 'agents' || f.kind === 'soul' || (f.kind === 'skill' && path.basename(path.dirname(f.file)) === FACTORY_SKILL)).map((f) => f.file);

// The memory and the user profile of each profile, as folders and files, also where a link leads. No run with a model gets them.
export function hermesPrivate() {
  const folders = homes().map((h) => path.join(h, 'memories'));
  return [...new Set([...folders, ...folders.flatMap((d) => [d, path.join(d, 'MEMORY.md'), path.join(d, 'USER.md')]).map(real).filter(Boolean)])];
}
// Is this file (a real path) in the memory of Hermes? An import in a CLAUDE.md, or a link, can lead there. With the switch
// off it looks at the path only, and opens and lists nothing of Hermes.
export function isHermesMemory(file) {
  const root = hermesDir(); const below = [root, real(root)].filter(Boolean).some((d) => inside(file, d) && /^\/(profiles\/[^/]+\/)?memories(\/|$)/i.test(file.slice(d.length)));
  return below || (hermesOn() && hermesPrivate().some((p) => inside(file, p)));
}
// The name of a file outside the projects: "~/.hermes/..." below the folder of Hermes, "~/..." below the home folder.
export function outsideName(file) {
  for (const [dir, name] of [[hermesDir(), '~/.hermes'], [process.env.HOME, '~']]) if (dir && file.startsWith(`${dir}/`)) return `${name}/${path.relative(dir, file)}`;
  return file;
}

function filesOf(project) {
  const rows = []; const add = (p, kind, s, more = {}) => { if (s && s.lines) rows.push({ path: p, kind, lines: s.lines, bytes: s.bytes, ...more }); };
  const sum = (files) => files.map(size).filter(Boolean).reduce((a, s) => ({ lines: a.lines + s.lines, bytes: a.bytes + s.bytes }), { lines: 0, bytes: 0 });
  const global = project === 'global';
  if (global) {
    add('~/.claude/CLAUDE.md', 'claude_md', withImports(path.join(claudeDir(), 'CLAUDE.md')));
    add('~/.claude/rules/', 'rules', sum(mdIn(path.join(claudeDir(), 'rules'))));
  } else {
    add('CLAUDE.md', 'claude_md', withImports(path.join(project, 'CLAUDE.md')));
    add('.claude/rules/', 'rules', sum(mdIn(path.join(project, '.claude', 'rules'))));
    add('MEMORY.md', 'memory', size(path.join(claudeDir(), 'projects', encoded(project), 'memory', 'MEMORY.md')));
    for (const f of [...named(path.join(project, 'docs'), /^decisions\.md$/i), ...named(project, /^decisions\.md$/i)]) add(path.relative(project, f), 'decisions', size(f));
  }
  for (const { file, kind, limit } of hermesFiles(project)) {
    const text = textOf(file);
    if (text) add(global ? outsideName(file) : path.relative(project, file), kind, count(text), limit ? { chars: memoryChars(text), char_limit: limit } : {});
  }
  return rows;
}

export function scanContext(db, project, now) {
  const rows = filesOf(project);
  // With the switch off, the files of Hermes leave the store, with their history.
  if (!hermesOn()) db.prepare(`delete from context_history where project = ? and path in (select path from context_files where project = ? and kind in (${KINDS.map(() => '?')}))`).run(project, project, ...KINDS);
  replaceRows(db, 'context_files', project, rows);
  for (const r of rows) insert(db, 'context_history', { day: now.slice(0, 10), project, path: r.path, lines: r.lines, bytes: r.bytes });
  return rows;
}

// The row of a file from `days` days ago: { day, lines }, or undefined with less history. The Mac can be off on that day:
// then the newest row before it counts, but not one that is more than two times as old (that is no growth of one week).
export function sizeBefore(db, f, now, days) {
  const ago = (n) => new Date(Date.parse(now) - n * 86400000).toISOString().slice(0, 10);
  return db.prepare('select day, lines from context_history where project = ? and path = ? and day <= ? and day >= ? order by day desc limit 1').get(f.project, f.path, ago(days), ago(2 * days));
}
