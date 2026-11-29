// A machine for one test: a projects folder, a Claude folder and a data folder, all in a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const SECRET = 'ZEBRA-CUSTOMER-7731';

export function machine() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'control-')));
  const dirs = { root, projects: path.join(root, 'Projects'), claude: path.join(root, 'claude'), data: path.join(root, 'data') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  process.env.CONTROL_PROJECTS_DIR = dirs.projects; process.env.CONTROL_CLAUDE_DIR = dirs.claude; process.env.CONTROL_DATA_DIR = dirs.data;
  process.env.CONTROL_GH_BIN = '/usr/bin/false';
  // A local config of the test machine, so that the config/local.json of a developer does not change a test.
  process.env.CONTROL_LOCAL_CONFIG = path.join(root, 'local.json');
  fs.writeFileSync(process.env.CONTROL_LOCAL_CONFIG, JSON.stringify({ neverOpen: ['reference'] }));
  return dirs;
}
export const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
export const sh = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null' } });

export function repo(dirs, name, files = { 'README.md': 'x\n' }) {
  const dir = path.join(dirs.projects, name);
  for (const [f, text] of Object.entries(files)) write(path.join(dir, f), text);
  sh(dir, 'git', 'init', '-q', '-b', 'main'); sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', 'first');
  return dir;
}
// Each file below a folder with the hash of its content and its time of change: to prove that nothing changed.
export function snapshot(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const p = path.join(f.parentPath, f.name);
    if (f.isFile()) out[p] = `${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')} ${fs.statSync(p).mtimeMs}`;
  }
  return out;
}
// Each value of each table of the store, as one text.
export function dump(db) {
  const tables = db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name);
  return tables.map((t) => `${t}: ${JSON.stringify(db.prepare(`select * from ${t}`).all())}`).join('\n');
}
