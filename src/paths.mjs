// Where things are. Each path has an environment variable, so a test uses folders of its own.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const dataDir = () => process.env.CONTROL_DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'claude-control');
// The projects folder and the gh command come from config/thresholds.json ("projectsDir", "ghPath"). A path that
// starts with "~/" is in the home folder. The environment variable comes first.
const home = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
export const projectsSetting = () => thresholds().projectsDir || '~/Projects';
export const projectsDir = () => process.env.CONTROL_PROJECTS_DIR || home(projectsSetting());
export const claudeDir = () => process.env.CONTROL_CLAUDE_DIR || path.join(os.homedir(), '.claude');
export const ghBin = () => process.env.CONTROL_GH_BIN || home(thresholds().ghPath || '/opt/homebrew/bin/gh');
export const dbPath = () => path.join(dataDir(), 'control.db');
export const eventsPath = () => path.join(dataDir(), 'events.jsonl');
// Folders of the projects folder that the scan never opens, for example a folder of reference material with
// private data (phase 2 spec, section 4, rule 4).
export const NEVER_OPEN = ['reference'];

export function ensureDataDir() {
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir(), 0o700);
}
export const thresholds = () => Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'thresholds.json'), 'utf8'))).map(([k, v]) => [k, v.value]));
