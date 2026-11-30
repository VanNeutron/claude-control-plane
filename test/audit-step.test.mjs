// A scan whose audit step fails keeps the open findings of that step: no close, no lost claim, no second notification.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { machine, repo } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';

test('AUDIT-STEP-1 a failed audit step keeps each open audit finding with its id and its claim, and sends no notification', () => {
  const dirs = machine();
  const log = path.join(dirs.root, 'notify.log'); const bin = path.join(dirs.root, 'fake-notify');
  fs.writeFileSync(bin, `#!/bin/sh\necho call >> "${log}"\n`, { mode: 0o755 });
  process.env.CONTROL_NOTIFY_BIN = bin;
  const calls = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  // A .env that git does not ignore (blocking) and a path in CLAUDE.md that is not on the disk (cleanup).
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', '.env': 'A=1\n', 'docs/a.md': 'x\n', 'CLAUDE.md': '# Shop\n\nRead `docs/gone.md`.\n' });

  const db = openDb();
  assert.deepEqual(scan({ db, ci: false }).errors, []);
  const audit = () => db.prepare("select id, key, closed_at from findings where key like '%|env-not-ignored:%' or key like '%|dead-paths:%' order by key").all().map((r) => ({ ...r }));
  const before = audit();
  assert.equal(before.length, 2, 'the good scan opens the two audit findings');
  assert.ok(before.every((f) => f.closed_at === null));
  assert.equal(calls(), 1, 'the blocking .env finding gives one notification');
  for (const f of before) db.prepare('insert into claims (finding_id, root, pr, at) values (?, ?, ?, ?)').run(f.id, p, 7, new Date().toISOString());

  // The audit step throws: instructionFiles of src/audit.mjs resolves each file, and only that call is not guarded.
  const broken = mock.method(fs.realpathSync, 'native', () => { throw new Error('disk fault'); });
  let r; try { r = scan({ db, ci: false }); } finally { broken.mock.restore(); }
  assert.ok(r.errors.some((e) => e.startsWith('audit: disk fault')), JSON.stringify(r.errors));
  assert.deepEqual(audit(), before, 'each audit finding is open, with the same id');
  assert.deepEqual(db.prepare('select finding_id from claims order by finding_id').all().map((x) => x.finding_id), before.map((f) => f.id).sort((a, b) => a - b), 'each claim stays');
  assert.equal(calls(), 1, 'no second notification');

  // The next good scan finds the same findings: still the same ids, and no notification.
  assert.deepEqual(scan({ db, ci: false }).errors, []);
  assert.deepEqual(audit(), before);
  assert.equal(calls(), 1);
  db.close();
});
