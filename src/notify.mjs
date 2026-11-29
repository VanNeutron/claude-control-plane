// A notification of macOS for each blocking finding that opened in this scan. A local call, not a network call.
// The text holds names and titles only: the store has them already, and no evidence goes out.
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = 'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv) sound name "Glass"\nend run';
const where = (project) => (project === 'global' ? 'Global' : path.basename(project));

export function notifyNew(opened) {
  // A session that waits for the user opens and closes its finding at each turn, and the Claude app gives its own
  // notification for it: no second one from here.
  const blocking = opened.filter((f) => f.severity === 'blocking' && !/\|waiting:/.test(f.key));
  if (!blocking.length) return;
  const bin = process.env.CONTROL_NOTIFY_BIN;
  // A test that does not set the command sends nothing: a real notification from a test is not wanted.
  if (!bin && (process.env.NODE_TEST_CONTEXT || process.platform !== 'darwin')) return;
  const message = blocking.length > 3 ? `${blocking.length} new findings need you` : null;
  for (const text of message ? [message] : blocking.map((f) => `${where(f.project)}: ${f.title}`))
    // A failure (no display, no permission) is normal for a background job: the scan goes on with no error.
    try { spawnSync(bin || '/usr/bin/osascript', ['-e', SCRIPT, text, 'Claude control'], { stdio: 'ignore', timeout: 5000 }); } catch { /* no notification */ }
}
