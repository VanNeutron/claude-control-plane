// Where things are. Each path has an environment variable, so a test uses folders of its own.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const dataDir = () => process.env.CONTROL_DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'claude-control');
// The projects folder and the gh command come from the config ("projectsDir", "ghPath"). A path that starts with
// "~/" is in the home folder. The environment variable comes first.
const home = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
export const projectsSetting = () => thresholds().projectsDir || '~/Projects';
export const projectsDir = () => process.env.CONTROL_PROJECTS_DIR || home(projectsSetting());
export const claudeDir = () => process.env.CONTROL_CLAUDE_DIR || path.join(os.homedir(), '.claude');
export const hermesDir = () => process.env.CONTROL_HERMES_DIR || path.join(os.homedir(), '.hermes'); // read only while the switch "hermes" is on
export const ghBin = () => process.env.CONTROL_GH_BIN || home(thresholds().ghPath || '/opt/homebrew/bin/gh');
export const dbPath = () => path.join(dataDir(), 'control.db');
export const eventsPath = () => path.join(dataDir(), 'events.jsonl');
// Folders of the projects folder that the scan and the audit never open, for example a folder of reference material
// with private data (phase 2 spec, section 4, rule 4). The config value "neverOpen"; empty by default.
// thresholds() checks the value, so a wrong value stops the scan and opens no folder.
export const neverOpen = () => thresholds().neverOpen || [];

export function ensureDataDir() {
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir(), 0o700);
}
// The config: config/thresholds.json (tracked, each value with its source), with the values of config/local.json
// (gitignored, written by the user) over it. local.json holds plain values: { "projectsDir": "~/Code" }.
// CONTROL_LOCAL_CONFIG names another local file (the tests use it). The result is kept while no file changes.
// A config that cannot be read throws an error with `config: true` and the message "<file> is not valid: <reason>":
// the server shows that message, and the scan skips its round.
export const localConfigPath = () => process.env.CONTROL_LOCAL_CONFIG || path.join(REPO, 'config', 'local.json');
let cache = { key: null, value: null };
export function thresholds() {
  const base = path.join(REPO, 'config', 'thresholds.json'); const local = localConfigPath();
  const mtime = (f) => { try { const st = fs.statSync(f); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return 0; } };
  const key = `${mtime(base)}|${local}|${mtime(local)}`;
  if (cache.key !== key) {
    const out = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(base, 'utf8'))).map(([k, v]) => [k, v.value]));
    const name = path.relative(REPO, local).startsWith('..') ? local : path.relative(REPO, local);
    const bad = (reason) => Object.assign(new Error(`${name} is not valid: ${reason}`), { config: true });
    let over = {}; try { over = JSON.parse(fs.readFileSync(local, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw bad(e instanceof SyntaxError ? `not JSON (${e.message})` : e.message); }
    if (!over || typeof over !== 'object' || Array.isArray(over)) throw bad('the file must hold one JSON object');
    for (const [k, v] of Object.entries(over)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && 'value' in v ? v.value : v;
    if (!Array.isArray(out.neverOpen) || !out.neverOpen.every((n) => typeof n === 'string' && n && !n.includes('/') && n !== '.' && n !== '..'))
      throw bad('"neverOpen" must be a list of folder names, for example ["client-files"]');
    cache = { key, value: out };
  }
  return structuredClone(cache.value);
}
