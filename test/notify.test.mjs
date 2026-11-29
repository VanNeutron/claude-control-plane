// A notification of macOS for a blocking finding that opens: one time, with names and titles only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { machine, repo, write, SECRET } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';

// A fake notify command: it writes all its arguments; the line <end> ends one call. `fails` makes it exit with an error.
function fakeNotify(dirs, fails = false) {
  const log = path.join(dirs.root, 'notify.log'); const bin = path.join(dirs.root, 'fake-notify');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s|' "$@" >> "${log}"\necho '<end>' >> "${log}"\n${fails ? 'echo broken >&2\nexit 3\n' : ''}`, { mode: 0o755 });
  process.env.CONTROL_NOTIFY_BIN = bin;
  return () => { try { return fs.readFileSync(log, 'utf8').split('<end>\n').filter(Boolean); } catch { return []; } };
}
// A project with no remote (a cleanup finding) and a blocked runner item whose title holds the secret (the evidence).
function shop(dirs, items = 1) {
  const p = repo(dirs, 'Shop');
  const queue = Array.from({ length: items }, (_, i) => `## [blocked] 3${i}-address: Check the address ${SECRET}\nDone when: the test passes.\n`).join('\n');
  write(path.join(p, '.runner', 'queue.md'), `# Runner queue\n\n${queue}`);
  return p;
}

test('NOTIFY-1 a blocking finding gives one call with the project and the title, and no second call while it stays open', () => {
  const dirs = machine(); const calls = fakeNotify(dirs); const p = shop(dirs);
  // A main session that waits for a permission is a blocking finding too, but the Claude app notifies for it.
  fs.mkdirSync(dirs.data, { recursive: true }); fs.writeFileSync(path.join(dirs.data, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), event: 'Notification', session_id: 'm1', dir: p, notification_type: 'permission_prompt' })}\n`);
  const db = openDb();
  const r = scan({ db, ci: false });
  assert.deepEqual(r.errors, []);
  assert.ok(db.prepare("select 1 from findings where title = 'A session waits for a permission' and closed_at is null").get(), 'the finding of the session is open');
  assert.equal(calls().length, 1, 'the blocked item gives one call; the session that waits and the cleanup finding "no remote" give none');
  assert.ok(calls()[0].includes('Shop: Runner item 30-address is blocked|Claude control|'), calls()[0]);
  assert.ok(db.prepare("select 1 from findings where severity = 'cleanup' and closed_at is null").get(), 'the scan has an open cleanup finding');
  assert.ok(!calls().join('\n').includes(SECRET), 'the evidence of the finding is not in the call');
  scan({ db, ci: false });
  assert.equal(calls().length, 1, 'the next scan with the same open finding gives no call');
  db.close();
});

test('NOTIFY-2 more than 3 new blocking findings give one call with the count', () => {
  const dirs = machine(); const calls = fakeNotify(dirs); shop(dirs, 4);
  const db = openDb(); scan({ db, ci: false }); db.close();
  assert.deepEqual(calls().map((c) => c.split('|').at(-3)), ['4 new findings need you']);
});

test('NOTIFY-3 the switch notify false gives no call', () => {
  const dirs = machine(); const calls = fakeNotify(dirs); shop(dirs);
  const db = openDb(); scan({ db, ci: false, limits: { notify: false } });
  assert.ok(db.prepare("select 1 from findings where severity = 'blocking' and closed_at is null").get(), 'the blocking finding is open');
  db.close();
  assert.equal(calls().length, 0);
});

test('NOTIFY-4 a notify command that fails leaves the scan with no error', () => {
  const dirs = machine(); const calls = fakeNotify(dirs, true); shop(dirs);
  const db = openDb(); const r = scan({ db, ci: false });
  assert.deepEqual(r.errors, []);
  assert.equal(calls().length, 1, 'the command ran');
  assert.ok(db.prepare("select 1 from findings where severity = 'blocking' and closed_at is null").get(), 'the finding is in the store');
  db.close();
});
