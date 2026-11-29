// The size of each instruction file: lines and bytes, with one row each day for the growth rate. The scan reads
// the files to count them and stores no text of them.
import fs from 'node:fs';
import path from 'node:path';
import { claudeDir, projectsDir, NEVER_OPEN } from './paths.mjs';
import { replaceRows, insert } from './db.mjs';

const size = (p) => { try { const t = fs.readFileSync(p, 'utf8'); return { lines: t.split('\n').length - (t.endsWith('\n') ? 1 : 0), bytes: Buffer.byteLength(t), text: t }; } catch { return null; } };
const mdIn = (dir) => { try { return fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.md')).map((f) => path.join(dir, String(f))); } catch { return []; } };

// A CLAUDE.md with each file that it imports with "@path" (at most four hops, as Claude Code does): the total counts.
export function withImports(file, depth = 0, seen = new Set()) {
  // An import that points into a folder that the scan never opens is not followed (spec section 4, rule 4).
  if (NEVER_OPEN.some((n) => file === path.join(projectsDir(), n) || file.startsWith(`${path.join(projectsDir(), n)}/`))) return { lines: 0, bytes: 0, files: 0 };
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

function filesOf(project) {
  const rows = []; const add = (p, kind, s) => { if (s && s.lines) rows.push({ path: p, kind, lines: s.lines, bytes: s.bytes }); };
  const sum = (files) => files.map(size).filter(Boolean).reduce((a, s) => ({ lines: a.lines + s.lines, bytes: a.bytes + s.bytes }), { lines: 0, bytes: 0 });
  if (project === 'global') {
    add('~/.claude/CLAUDE.md', 'claude_md', withImports(path.join(claudeDir(), 'CLAUDE.md')));
    add('~/.claude/rules/', 'rules', sum(mdIn(path.join(claudeDir(), 'rules'))));
    return rows;
  }
  add('CLAUDE.md', 'claude_md', withImports(path.join(project, 'CLAUDE.md')));
  add('.claude/rules/', 'rules', sum(mdIn(path.join(project, '.claude', 'rules'))));
  add('MEMORY.md', 'memory', size(path.join(claudeDir(), 'projects', encoded(project), 'memory', 'MEMORY.md')));
  for (const rel of ['docs/decisions.md', 'docs/DECISIONS.md', 'DECISIONS.md']) add(rel, 'decisions', size(path.join(project, rel)));
  return rows;
}

export function scanContext(db, project, now) {
  const rows = filesOf(project);
  replaceRows(db, 'context_files', project, rows);
  for (const r of rows) insert(db, 'context_history', { day: now.slice(0, 10), project, path: r.path, lines: r.lines, bytes: r.bytes });
  return rows;
}
