// The demo: a store with made-up data in a temporary folder, served by the real handler.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { demoEnv, fillDemo, demoCommand } from '../src/demo.mjs';
import { openDb, insert } from '../src/db.mjs';
import { dbPath, thresholds } from '../src/paths.mjs';
import { buildState } from '../src/view.mjs';
import { handler } from '../src/server.mjs';

test('DEMO-1 the demo store opens, and the page state has the made-up projects, the Shop work and the plan limits', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'control-demo-test-')));
  try {
    demoEnv(dir);
    assert.equal(path.dirname(dbPath()), path.join(dir, 'data'), 'the store is in the folder of the demo');
    const db = openDb(); fillDemo(db, insert);
    const st = buildState(db, thresholds());
    assert.deepEqual(st.projects.map((p) => p.name), ['Atlas', 'Docs Site', 'Field Notes', 'Harbor', 'Kiosk', 'Ledger', 'Relay', 'Shop']);
    assert.deepEqual([st.projects.filter((p) => p.active).map((p) => p.name), st.totals.runners, st.totals.priorities[1], st.planLimits], [['Atlas', 'Shop'], 3, 1, true]);
    const shop = st.projects.find((p) => p.name === 'Shop');
    assert.deepEqual(shop.workstreams.map((w) => [w.item, w.stage, w.waiting]), [['41-address', 'building', false], ['42-export', 'ci', false], ['40-pay', 'merged', true], ['39-labels', 'ci', false]]);
    assert.deepEqual(shop.workstreams[3].held, { pr: 116, draft: true, mark: true }, 'the held item names its draft pull request');
    assert.deepEqual([st.findings.filter((f) => f.seen).map((f) => f.project), st.shelved.map((f) => f.project), st.findings.some((f) => f.project === 'Kiosk')], [['Ledger'], ['Kiosk'], false], 'one finding is seen, and one is shelved and not in the list');
    assert.deepEqual(shop.workstreams[1].ci, { workflow: 'gates', job: 'tests', minutes: 3, usual: 5 });
    assert.deepEqual(shop.workstreams[1].agents.map((a) => a.type), ['reviewer']);
    const s = shop.sessions[0];
    assert.deepEqual([s.model, s.contextPct, s.background.length, s.subagents, s.changes.length], ['claude-fable-5-2', 34, 1, 1, 2]);
    assert.deepEqual(shop.contextFiles.map((f) => `${f.path} ${f.lines}`), ['CLAUDE.md 142', 'MEMORY.md 31', 'web/CLAUDE.md 236']);
    assert.ok(shop.upNext.length >= 5 && st.machine.series.length >= 50);
    assert.deepEqual(st.limits.map((l) => [l.name, l.pct]), [['seven_day', 41], ['seven_day_fable', 58]]);
    // The real handler serves the demo store.
    const srv = http.createServer(handler(0, dbPath())); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port; srv.removeAllListeners('request'); srv.on('request', handler(port, dbPath()));
    const body = await new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/api/state', headers: { Host: `127.0.0.1:${port}` } }, (x) => { let b = ''; x.on('data', (d) => { b += d; }); x.on('end', () => res(b)); }).on('error', rej));
    await new Promise((r) => srv.close(r)); db.close();
    assert.equal(JSON.parse(body).projects.length, 8);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(await demoCommand('4319'), 1, 'the port of the service is refused');
});
