// The projects of this machine and the git state of each one. Read only: no fetch, no write (spec section 4, rule 6).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectsDir, neverOpen } from './paths.mjs';
import { replaceRows, insert, getMeta, setMeta } from './db.mjs';

// Each git call of the control plane starts with these options. A repository of the projects folder can come from an
// archive: its .git/config can name a program for core.fsmonitor (git status runs it) or set log.showSignature (git log
// then runs gpg). Both are off here; git passes -c options on to the git of a submodule.
export const GIT_SAFE = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];
export const git = (cwd, ...args) => execFileSync('git', [...GIT_SAFE, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 16 << 20 }).trimEnd();
const tryGit = (cwd, ...args) => { try { return git(cwd, ...args); } catch { return ''; } };

// Each git repository directly in the projects folder. A folder of "neverOpen" and a hidden folder are not opened.
export function findProjects() {
  return fs.readdirSync(projectsDir(), { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !neverOpen().includes(d.name))
    .map((d) => path.join(projectsDir(), d.name))
    .filter((p) => fs.existsSync(path.join(p, '.git')) && fs.statSync(path.join(p, '.git')).isDirectory())
    .sort();
}

// The project of a folder: the project folder itself, a folder in it, or a worktree of it that is somewhere else.
// It returns [root, project]: the root is the project folder or the worktree, never a folder below it, because a
// folder below it can have the name of a customer (spec section 4, rule 1).
export function placeOf(cwd, worktreeMap) {
  if (typeof cwd !== 'string' || !cwd) return [null, null];
  // The disk of this Mac does not see the case of a letter: a runner can give ".worktrees/shop/…" for the folder that git calls ".worktrees/Shop/…".
  let best = null; const low = cwd.toLowerCase();
  for (const [dir, project] of worktreeMap) { const d = dir.toLowerCase(); if ((low === d || low.startsWith(`${d}/`)) && (!best || dir.length > best[0].length)) best = [dir, project]; }
  return best || [null, null];
}
export const projectOf = (cwd, worktreeMap) => placeOf(cwd, worktreeMap)[1];

// What changes when a ref, a branch, a worktree or the remote of a repository changes: the reflogs (git writes one
// line for each move of HEAD and of a branch), the packed refs, the config and the list of the worktrees. Sizes and
// times only; no git process. null: this repository cannot be judged by its files.
export function fingerprint(project) {
  const g = path.join(project, '.git'); const parts = [];
  if (fs.existsSync(path.join(g, 'reftable'))) return null; // refs in one binary table: the files below do not show a commit
  const stat = (f) => { try { const s = fs.statSync(f); parts.push(`${path.relative(g, f)}:${s.size}:${s.mtimeMs}`); } catch { parts.push(`${path.relative(g, f)}:-`); } };
  try {
    for (const f of ['HEAD', 'packed-refs', 'config', 'FETCH_HEAD', 'refs/remotes/origin/HEAD']) stat(path.join(g, f));
    for (const top of ['logs', 'refs', 'worktrees']) {
      let list = []; try { list = fs.readdirSync(path.join(g, top), { recursive: true, withFileTypes: true }); } catch { /* a new repository has none */ }
      for (const e of list) if (e.isFile() && (top !== 'worktrees' || e.name === 'HEAD' || e.name === 'gitdir')) stat(path.join(e.parentPath, e.name));
    }
  } catch { return null; }
  return parts.sort().join('|');
}

// The full read of a repository starts about 12 git processes. A repository with no change since the last full read
// gets the short read: the changed files of each worktree, and nothing else. A full read comes at least each 10 minutes.
export function scanGit(db, project, now) {
  const fp = fingerprint(project); let old = null; try { old = JSON.parse(getMeta(db, `git:${project}`) || 'null'); } catch { /* a full read */ }
  const known = db.prepare('select * from worktrees where project = ?').all(project);
  if (fp && old && old.fp === fp && Date.parse(now) - Date.parse(old.at) < 10 * 60000 && known.length && known.every((w) => fs.existsSync(w.path))) {
    for (const w of known) {
      const dirty = tryGit(w.path, 'status', '--porcelain'); const n = dirty ? dirty.split('\n').length : 0;
      if (n !== w.dirty_count) db.prepare('update worktrees set dirty_count = ? where project = ? and path = ?').run(n, project, w.path);
      if (w.is_main) db.prepare('update projects set dirty_count = ?, has_ci = ?, scanned_at = ? where path = ?').run(n, Number(fs.existsSync(path.join(project, '.github', 'workflows'))), now, project);
    }
    return known.map((w) => [w.path, project]);
  }
  const map = fullGit(db, project, now);
  if (fp) setMeta(db, `git:${project}`, JSON.stringify({ fp, at: now }));
  return map;
}

function fullGit(db, project, now) {
  const remote = tryGit(project, 'remote', 'get-url', 'origin').replace(/\/\/[^@/]*@/, '//'); // no user name or token of the address
  const head = tryGit(project, 'branch', '--show-current');
  const def = (tryGit(project, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, '')) || (tryGit(project, 'rev-parse', '--verify', '--quiet', 'refs/heads/main') ? 'main' : head);
  const base = tryGit(project, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${def}`) ? `origin/${def}` : def;
  const count = (text) => (text ? text.split('\n').length : 0);

  // Worktrees: "worktree <path>", "HEAD <sha>", "branch refs/heads/<name>" blocks.
  const worktrees = [];
  for (const block of tryGit(project, 'worktree', 'list', '--porcelain').split('\n\n')) {
    const dir = block.match(/^worktree (.+)$/m)?.[1];
    if (!dir) continue;
    const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1] || '';
    worktrees.push({ path: dir, branch, dirty_count: fs.existsSync(dir) ? count(tryGit(dir, 'status', '--porcelain')) : 0,
      is_main: dir === project, is_runner: /\/runner-[^/]+$/.test(dir) });
  }
  const merged = new Set(tryGit(project, 'branch', '--merged', base, '--format=%(refname:short)').split('\n').filter(Boolean));
  const baseSha = tryGit(project, 'rev-parse', base);
  const branches = tryGit(project, 'for-each-ref', 'refs/heads', '--format=%(refname:short)\t%(upstream:short)\t%(upstream:track)\t%(committerdate:iso-strict)\t%(objectname)')
    .split('\n').filter(Boolean).map((l) => {
      const [name, upstream, track, at, sha] = l.split('\t');
      // A branch at the same commit as the base is new, not merged: a session made it and has no commit yet.
      return { name, merged: merged.has(name) && name !== def && name !== head && sha !== baseSha, upstream_gone: /gone/.test(track || ''), has_upstream: Boolean(upstream),
        worktree: worktrees.find((w) => w.branch === name)?.path || null, last_commit_at: at };
    });
  const unpushed = remote ? count(tryGit(project, 'log', '--branches', '--not', '--remotes', '--format=%h')) : 0;
  insert(db, 'projects', { path: project, name: path.basename(project), remote, default_branch: def, head_branch: head,
    dirty_count: worktrees.find((w) => w.is_main)?.dirty_count || 0, unpushed_count: unpushed,
    has_ci: fs.existsSync(path.join(project, '.github', 'workflows')), scanned_at: now });
  replaceRows(db, 'worktrees', project, worktrees);
  replaceRows(db, 'branches', project, branches);
  replaceRows(db, 'commits', project, tryGit(project, 'log', '-50', base, '--format=%H\t%cI\t%s').split('\n').filter(Boolean).map((l) => {
    const [sha, at, ...subject] = l.split('\t');
    return { sha, at, subject: subject.join('\t').slice(0, 200) };
  }));
  return worktrees.map((w) => [w.path, project]);
}
