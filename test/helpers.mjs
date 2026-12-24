// A machine for one test: a projects folder, a Claude folder and a data folder, all in a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const SECRET = 'ZEBRA-CUSTOMER-7731';

// The folders that this process made, by the exact path that mkdtemp gave. They go when the process of the test file
// ends, also after a failure (CLEAN-1). Never by a name pattern: a folder of another process can have the same form.
const made = [];
process.on('exit', () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { console.error(`This temp folder stays: ${dir} (${e.code})`); }
  }
});
// Without these lines a test file that gets a stop signal ends with no 'exit' event. Known limit: Ctrl-C on a whole
// run can still leave folders.
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) process.on(signal, () => process.exit(code));

export function machine() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'control-')); made.push(temp);
  const root = fs.realpathSync(temp);
  const dirs = { root, projects: path.join(root, 'Projects'), claude: path.join(root, 'claude'), data: path.join(root, 'data') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  process.env.CONTROL_PROJECTS_DIR = dirs.projects; process.env.CONTROL_CLAUDE_DIR = dirs.claude; process.env.CONTROL_DATA_DIR = dirs.data;
  process.env.CONTROL_GH_BIN = '/usr/bin/false';
  process.env.CONTROL_HERMES_DIR = path.join(root, 'hermes'); // not made here; so no test can reach the real folder of Hermes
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
  sh(dir, 'git', 'init', '-q', '-b', 'main');
  // No git work in the background: after a commit, git starts `git maintenance run --auto --detach`, which makes and
  // removes .git/objects/maintenance.lock while a test can list and touch the files of the repository (B16).
  sh(dir, 'git', 'config', 'gc.auto', '0'); sh(dir, 'git', 'config', 'maintenance.auto', 'false');
  sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', 'first');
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
// A fake `gh` that answers as GitHub does: `api` gets the full REST document of the runs and applies the real jq
// filter of the scan to it (with the `jq` of the system), `run view` gives the jobs, `pr list` and `issue list` give
// their lists. Each call goes to gh-calls.log, one argument after each tab. It returns the path of that log.
export function fakeGhRest(dirs, { runs = [], jobs = [], prs = [] } = {}) {
  write(path.join(dirs.root, 'gh-rest-runs.json'), JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
  write(path.join(dirs.root, 'gh-jobs.json'), JSON.stringify({ jobs })); write(path.join(dirs.root, 'gh-prs.json'), JSON.stringify(prs));
  const log = path.join(dirs.root, 'gh-calls.log'); const bin = path.join(dirs.root, 'fake-gh-rest');
  fs.writeFileSync(bin, `#!/bin/sh
for a in "$@"; do printf '%s\\t' "$a"; done >> "${log}"; echo >> "${log}"
case "$1 $2" in
  "pr list") exec cat "${dirs.root}/gh-prs.json";;
  "issue list") echo '[]'; exit 0;;
  "run view") exec cat "${dirs.root}/gh-jobs.json";;
esac
if [ "$1" = api ]; then f=""; prev=""; for a in "$@"; do [ "$prev" = --jq ] && f="$a"; prev="$a"; done; exec jq -c "$f" "${dirs.root}/gh-rest-runs.json"; fi
exit 1
`, { mode: 0o755 });
  process.env.CONTROL_GH_BIN = bin;
  return log;
}
// One run as the REST endpoint of the runs gives it, with the fields that a fork controls.
export const restRun = (id, over = {}) => ({ id, name: 'gates', head_branch: 'feature/x', head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success', event: 'pull_request',
  created_at: new Date(Date.now() - 600000).toISOString(), updated_at: new Date(Date.now() - 300000).toISOString(), display_title: 'x', actor: { login: 'someone' },
  head_commit: { message: 'x' }, repository: { id: 1, full_name: 'Owner/Shop' }, head_repository: { id: 1, full_name: 'Owner/Shop', owner: { login: 'Owner' } }, ...over });
