// The dashboard: the state that the page gets, and the rules of the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { machine, repo, write, SECRET } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { dbPath, thresholds } from '../src/paths.mjs';
import { buildState, projectLimit } from '../src/view.mjs';
import { handler } from '../src/server.mjs';

// A project with one runner session that is blocked (its worktree is on disk) and one open item in the queue.
function fixture() {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', '.gitignore': '.runner/\n', 'CLAUDE.md': 'a\n', 'docs/backlog.md': '- **B1. Check the address.** The form takes a wrong code.\n- **B2. Export.** Text.\n' });
  const wt = path.join(dirs.projects, '.worktrees', 'Shop', 'runner-38-address'); fs.mkdirSync(wt, { recursive: true });
  write(path.join(p, '.runner', 'status.json'), JSON.stringify({ state: 'stopped', reason: 'each remaining item is blocked', runs: 1, at: '2026-11-28 10:10' }));
  write(path.join(p, '.runner', 'queue.md'), '## [blocked] 38-address: Check the address\nDone when: the test passes.\n\n## [open] 39-export: Export the list\nDone when: a file comes.\n');
  write(path.join(p, '.runner', 'BLOCKED.md'), `## 38-address\nWhich customer, ${SECRET}?\n`);
  write(path.join(p, '.runner', 'sessions', 'run-1.json'), JSON.stringify({ item: '38-address', title: 'Check the address', run: 1, pid: 999999999, model: 'opus', worktree: wt,
    start: new Date(Date.now() - 3600000).toISOString(), end: new Date().toISOString(), stage: 'blocked', result: 'blocked', branch: 'feature/38-address', commits: 2, pushed: false, peakRssGb: 1.4,
    activity: `Bash: grep ${SECRET}`, blocker: `Which customer, ${SECRET}?` }));
  assert.deepEqual(scan({ ci: false }).errors, []);
  return { dirs, p };
}

test('DASH-1 the state of a project: the workstream card with its stage, the findings, the queue and the backlog', () => {
  const { p } = fixture(); const db = openDb();
  const st = buildState(db, thresholds());
  assert.deepEqual([st.projects.length, st.totals.blocking, st.categories.length, st.stages.join(' ')], [1, 1, 7, 'queued building committed ci merged']);
  const proj = st.projects[0];
  assert.deepEqual([proj.name, proj.path, proj.active, proj.blocking, proj.branch, proj.stats.queued, proj.stats.needsYou], ['Shop', p, false, 1, 'main', 1, 1]);
  const w = proj.workstreams[0];
  assert.deepEqual([w.item, w.title, w.blocked, w.live, w.stage, w.stageIndex, w.commits, w.pushed, w.memoryGb, w.lastTool, w.worktreeLeft], ['38-address', 'Check the address', true, false, 'committed', 2, 2, false, 1.4, 'Bash', true],
    'a blocked item with 2 commits that are not pushed is at the stage "committed", not at the start');
  assert.equal(w.blockerFile, path.join(p, '.runner', 'BLOCKED.md'), 'the card names the file with the question; it does not hold the question');
  assert.deepEqual(proj.upNext.map((i) => `${i.source}:${i.id}`), ['runner queue:39-export', 'docs/backlog.md:B1', 'docs/backlog.md:B2']);
  assert.deepEqual(proj.health, { instructions: 'ok', friction: 'ok', backlog: 'ok', harness: 'blocking', repo: 'cleanup', cost: 'ok', ci: 'ok' });
  assert.ok(proj.findings.some((f) => f.title === 'Runner item 38-address waits for a decision' && f.severity === 'blocking'));
  assert.deepEqual(proj.contextFiles.map((f) => [f.path, f.lines, f.limit, f.over]), [['CLAUDE.md', 1, 200, false]]);
  assert.ok(!JSON.stringify(st).includes(SECRET), 'the page gets no text of a session and no question of a blocked item');
});

async function withServer(fn) {
  let h; const srv = http.createServer((q, r) => h(q, r));
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port; h = handler(port, dbPath());
  const get = (pathname, opts = {}) => new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: opts.method || 'GET', headers: { Host: 'host' in opts ? opts.host : `127.0.0.1:${port}` } }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: b })); });
    req.on('error', rej); req.end();
  });
  try { await fn(get, port); } finally { await new Promise((res) => srv.close(res)); }
}

test('DASH-2 the server answers only GET, only by its own address, and only its own four files and the state', async () => {
  fixture();
  await withServer(async (get, port) => {
    const page = await get('/');
    assert.equal(page.status, 200); assert.match(page.body, /<title>Claude Code control plane<\/title>/);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/); assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['access-control-allow-origin'], undefined, 'a page of another site cannot read an answer');
    const state = await get('/api/state');
    assert.equal(state.status, 200); assert.equal(JSON.parse(state.body).projects[0].name, 'Shop');
    assert.match(JSON.parse(state.body).version, /^[0-9a-f]{12}$/, 'an open page sees an update by the version');
    assert.equal((await get('/app.js')).status, 200); assert.equal((await get('/style.css')).status, 200);
    const icon = await get('/favicon.svg'); assert.equal(icon.status, 200); assert.equal(icon.headers['content-type'], 'image/svg+xml');
    const font = await get('/fonts/IBMPlexSans-Regular.woff2');
    assert.equal(font.status, 200); assert.equal(font.headers['content-type'], 'font/woff2'); assert.match(font.headers['content-security-policy'], /font-src 'self'/);
    for (const p of ['/fonts/', '/fonts/LICENSE.txt', '/fonts/../app.js', '/fonts/IBMPlexSans-Bold.woff2']) assert.equal((await get(p)).status, 404, p);
    // A name of another site that points to 127.0.0.1 (DNS rebinding) is refused, also for the state.
    for (const host of ['evil.example:80', `evil.example:${port}`, '127.0.0.1', 'localhost']) assert.equal((await get('/api/state', { host })).status, 403, host);
    assert.equal((await get('/api/state', { host: `localhost:${port}` })).status, 200);
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await get('/api/state', { method })).status, 405, method);
    for (const p of ['/../src/db.mjs', '/..%2fsrc%2fdb.mjs', '/app.js/../../package.json', '/control.db', '/web/app.js', '/api/other']) assert.equal((await get(p)).status, 404, p);
  });
});

test('DASH-0 the script of the page has no syntax error', () => {
  execFileSync(process.execPath, ['--check', new URL('../web/app.js', import.meta.url).pathname]);
});

test('DASH-3 the page puts each text of the store into the page as text, with no markup and no inline style', () => {
  const js = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', '.style.', "setAttribute('style'"]) assert.ok(!js.includes(bad), `web/app.js uses ${bad}`);
  const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const link = '<a class="by" href="https://grunertlabs.ca" target="_blank" rel="noopener noreferrer">';
  assert.equal(html.split(link).length, 2, 'the page has the one link to the site of the maker, and it opens with no opener');
  assert.ok(!/ style=|<style|https?:\/\//.test(html.replace(link, '')), 'the page has no inline style and, but for that one link, names no other host');
  const css = fs.readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
  assert.ok(!/https?:\/\/|@import/.test(css), 'the styles load nothing from another host');
  const urls = css.match(/url\([^)]*\)/g) || [];
  assert.equal(urls.length, 6); for (const u of urls) assert.match(u, /^url\(\/fonts\/IBMPlex(Sans|Mono)-(Regular|Medium|SemiBold)\.woff2\)$/, 'a style loads only a font file of this server');
});

test('DASH-4b a waiting item whose open pull request is a draft or says "not for merge" is held: no finding, and its card does not ask for a merge', () => {
  const { dirs, p } = fixture();
  const rec = (name, over) => write(path.join(p, '.runner', 'sessions', `${name}.json`), JSON.stringify({ item: name, title: `Title of ${name}`, run: 2, pid: 999999999, model: 'opus',
    worktree: path.join(dirs.projects, '.worktrees', 'Shop', `runner-${name}`), start: new Date(Date.now() - 7200000).toISOString(), end: new Date().toISOString(), stage: 'waiting', result: 'waiting', commits: 1, pushed: true, ...over }));
  rec('50-held', { branch: 'feature/50-held' }); rec('51-named', { branch: null, commits: 0, pushed: false }); rec('52-draft', { branch: 'feature/52-draft' });
  rec('53-due', { branch: 'feature/53-due' }); rec('54-closed', { branch: null }); rec('55-merged', { branch: 'feature/55-merged' }); rec('56-names-merged', { branch: null });
  fs.appendFileSync(path.join(p, '.runner', 'queue.md'), ['', '## [waiting] 50-held: The building', '', '## [waiting] 51-named: The conductor', 'Facts: The stop is built in pull request 184, not merged. See also pull request 9.',
    '', '## [waiting] 52-draft: A draft', '', '## [waiting] 53-due: A change to merge', '', '## [waiting] 54-closed: Its pull request is closed', 'Do: Work on pull request #186.', '', '## [waiting] 55-merged: The user merged it', '', '## [waiting] 56-names-merged: It names a merged pull request of other work', 'Facts: see pull request 188.', ''].join('\n'));
  const db = openDb(); const at = new Date().toISOString();
  const pr = (number, branch, state, draft, title) => db.prepare('insert into prs (project, number, branch, state, draft, comments, title, updated_at) values (?, ?, ?, ?, ?, 0, ?, ?)').run(p, number, branch, state, draft, title, at);
  pr(184, 'feature/50-held', 'OPEN', 0, 'feat: the building (Not for merge)'); pr(185, 'feature/52-draft', 'OPEN', 1, 'feat: a draft');
  pr(187, 'feature/53-due', 'OPEN', 0, 'feat: a change'); pr(186, 'feature/x', 'CLOSED', 0, 'feat: old (not for merge)'); pr(188, 'feature/55-merged', 'MERGED', 0, 'feat: merged'); db.close();
  assert.deepEqual(scan({ ci: false }).errors, []);
  const st = buildState(openDb(), thresholds());
  assert.deepEqual(st.findings.filter((f) => /waits for your merge/.test(f.title)).map((f) => f.title).sort(), ['Runner item 53-due waits for your merge', 'Runner item 54-closed waits for your merge', 'Runner item 56-names-merged waits for your merge'],
    'a held item and an item whose branch has a merged pull request make no finding; an item with a plain open pull request, with a closed one, or that only names a merged one, does');
  const cards = Object.fromEntries(st.projects[0].workstreams.map((w) => [w.item, w]));
  assert.deepEqual(['50-held', '51-named', '52-draft', '53-due', '54-closed'].map((i) => [cards[i].waiting, cards[i].held]),
    [[false, { pr: 184, draft: false }], [false, { pr: 184, draft: false }], [false, { pr: 185, draft: true }], [true, null], [true, null]]);
  assert.deepEqual(['55-merged', '56-names-merged'].map((i) => [cards[i].waiting, cards[i].stage, cards[i].done]), [[false, 'merged', true], [true, 'merged', false]], 'the card of a merged item is done');
  assert.deepEqual(['50-held', '51-named', '52-draft', '53-due'].map((i) => cards[i].stage), ['ci', 'ci', 'ci', 'merged'], 'the strip of a held card is at CI, not at the last stage');
});

test('DASH-4 a change that waits for the merge of the user is a "needs you" item, with its card at the last stage; a lost session keeps its card', () => {
  const { dirs, p } = fixture();
  const rec = (name, over) => write(path.join(p, '.runner', 'sessions', `${name}.json`), JSON.stringify({ item: name, title: `Title of ${name}`, run: 2, pid: 999999999, model: 'opus',
    worktree: path.join(dirs.projects, '.worktrees', 'Shop', `runner-${name}`), start: new Date(Date.now() - 7200000).toISOString(), branch: `feature/${name}`, commits: 3, pushed: true, stage: 'ci', ...over }));
  rec('40-pay', { end: new Date().toISOString(), stage: 'waiting', result: 'waiting' });
  rec('41-lost', { commits: 0, pushed: false, stage: 'building' }); fs.mkdirSync(path.join(dirs.projects, '.worktrees', 'Shop', 'runner-41-lost'), { recursive: true });
  rec('42-old', { end: new Date().toISOString(), stage: 'blocked', result: 'blocked' }); // its question was answered: the item is not in the queue as blocked
  fs.appendFileSync(path.join(p, '.runner', 'queue.md'), '\n## [waiting] 40-pay: Take a payment\n\n## [done] 42-old: An old item\n');
  assert.deepEqual(scan({ ci: false }).errors, []);
  const st = buildState(openDb(), thresholds()); const proj = st.projects[0];
  assert.ok(st.findings.some((f) => f.title === 'Runner item 40-pay waits for your merge' && f.severity === 'blocking' && /feature\/40-pay, 3 commit\(s\), pushed/.test(f.evidence)));
  assert.deepEqual([st.totals.blocking, proj.blocking, proj.stats.needsYou], [2, 2, 2], 'the header, the rail and the tile count it');
  const cards = Object.fromEntries(proj.workstreams.map((w) => [w.item, w]));
  assert.deepEqual(Object.keys(cards).sort(), ['38-address', '40-pay', '41-lost'], 'the answered old item has no card');
  assert.deepEqual([cards['40-pay'].waiting, cards['40-pay'].stage, cards['40-pay'].stageIndex, cards['40-pay'].done], [true, 'merged', 4, false]);
  assert.deepEqual([cards['41-lost'].lost, cards['41-lost'].live, cards['41-lost'].stage, cards['41-lost'].stageIndex], [true, false, 'building', 1]);
  assert.ok(proj.workstreams.every((w) => w.stageIndex >= 0 && w.startedAt));
  assert.equal(proj.stats.worktreesLeft, 0, 'only a runner worktree that git lists counts');
});

test('DASH-5 a session that the user left and a session that was only opened are not on the page, and an item in work is not in "Up next"', () => {
  const dirs = machine(); const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', '.gitignore': '.runner/\n' });
  write(path.join(p, '.runner', 'status.json'), JSON.stringify({ state: 'running', pid: process.pid, runs: 1, at: '2026-11-28 10:10' }));
  write(path.join(p, '.runner', 'queue.md'), '## [open] 38-address: Check the address\nDone when: the test passes.\n\n## [open] 39-export: Export the list\nDone when: a file comes.\n');
  write(path.join(p, '.runner', 'sessions', 'run-1.json'), JSON.stringify({ item: '38-address', title: 'Check the address', run: 1, pid: process.pid, model: 'opus', worktree: path.join(dirs.projects, '.worktrees', 'Shop', 'runner-38-address'), start: ago(5), stage: 'building', commits: 0 }));
  const ev = (event, id, min, more = {}) => `${JSON.stringify({ at: ago(min), event, session_id: id, dir: p, ...more })}\n`;
  // now: works. left: its last work was 15 minutes ago. opened: its last work was 3 hours ago, and the user opened it 1 minute ago.
  write(path.join(dirs.data, 'events.jsonl'), ev('Stop', 'now', 1) + ev('Stop', 'left', 15) + ev('Stop', 'opened', 180) + ev('SessionStart', 'opened', 1, { source: 'resume' })
    + ev('SessionStart', 'old', 1, { source: 'resume' })); // old: no work event is in the store
  assert.deepEqual(scan({ ci: false }).errors, []);
  const proj = buildState(openDb(), thresholds()).projects[0];
  assert.deepEqual(proj.sessions.map((s) => s.id), ['now']);
  assert.deepEqual([proj.workstreams.map((w) => [w.item, w.live]), proj.upNext.map((i) => i.id), proj.stats.queued], [[['38-address', true]], ['39-export'], 1]);
});

test('DASH-12 the context fill of a session uses the window of its model: 1M for each current model, the default for a model that is not in the list', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop');
  write(path.join(dirs.data, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), event: 'Stop', session_id: 'now', dir: p })}\n`);
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb(); const pct = (model) => {
    assert.equal(db.prepare('update sessions set model = ?, context_tokens = 166500 where id = ?').run(model, 'now').changes, 1);
    return buildState(db, thresholds()).projects[0].sessions[0].contextPct;
  };
  for (const m of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) assert.equal(pct(m), 17, m);
  assert.equal(pct('claude-opus-4-6'), 83);
});

test('BRIEF-1 the brief names what needs the user first, then what the runners did, with no text of a session', async () => {
  const { dirs } = fixture(); const { buildBrief } = await import('../src/brief.mjs');
  const db = openDb();
  db.prepare("insert into workstreams (project, name, item, title, stage, result, started_at, ended_at) values (?, 'run-2', '40-sort', 'Sort the list', 'merged', 'done', ?, ?)").run(path.join(dirs.projects, 'Shop'), new Date(Date.now() - 7200000).toISOString(), new Date(Date.now() - 3600000).toISOString());
  db.prepare("insert into workstreams (project, name, item, stage, result, started_at, ended_at) values (?, 'run-0', '12-old', 'merged', 'done', ?, ?)").run(path.join(dirs.projects, 'Shop'), new Date(Date.now() - 3 * 86400000).toISOString(), new Date(Date.now() - 3 * 86400000).toISOString());
  // A session that ends at [ci] or [held] has its own line, and only a failure is below "Ended with no good result".
  const ended = db.prepare("insert into workstreams (project, name, item, title, stage, result, started_at, ended_at) values (?, ?, ?, ?, ?, ?, ?, ?)");
  // A session that waits for a merge has its own line; a session whose pull request merged shows only below "Pull requests merged".
  for (const [run, item, stage, result] of [['run-3', '41-ci', 'ci', 'ci'], ['run-4', '42-held', 'held', 'held'], ['run-5', '43-fail', 'building', 'time limit'],
    ['run-6', '44-wait', 'waiting', 'waiting'], ['run-7', '45-ci-merged', 'ci', 'ci'], ['run-8', '46-wait-merged', 'waiting', 'waiting'],
    // The rule of the dashboard (heldPr): a waiting session whose open pull request is a draft or "not for merge" is held.
    ['run-9', '47-wait-draft', 'waiting', 'waiting'], ['run-10', '48-wait-nfm', 'waiting', 'waiting'], ['run-11', '49-held-merged', 'held', 'held'],
    // A waiting session with a closed pull request, and one with no branch in its record, wait for nothing: they show in no list.
    ['run-12', '50-wait-closed', 'waiting', 'waiting'], ['run-13', '51-wait-no-branch', 'waiting', 'waiting']])
    ended.run(path.join(dirs.projects, 'Shop'), run, item, `Title of ${item}`, stage, result, new Date(Date.now() - 7200000).toISOString(), new Date(Date.now() - 1800000).toISOString());
  db.prepare("update workstreams set branch = 'fix/' || item where name in ('run-3', 'run-6', 'run-7', 'run-8', 'run-9', 'run-10', 'run-11', 'run-12')").run();
  const pr = db.prepare("insert into prs (project, number, branch, state, draft, title, created_at, merged_at) values (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const [n, item, state, draft, title] of [[71, '41-ci', 'OPEN'], [72, '44-wait', 'OPEN'], [73, '45-ci-merged', 'MERGED'], [74, '46-wait-merged', 'MERGED'],
    [75, '47-wait-draft', 'OPEN', 1], [76, '48-wait-nfm', 'OPEN', 0, 'Not for merge: PR of 48-wait-nfm'], [77, '49-held-merged', 'MERGED'], [78, '50-wait-closed', 'CLOSED']])
    pr.run(path.join(dirs.projects, 'Shop'), n, `fix/${item}`, state, draft || 0, title || `PR of ${item}`, new Date(Date.now() - 7200000).toISOString(), state === 'MERGED' ? new Date(Date.now() - 900000).toISOString() : null);
  const text = buildBrief(db); db.close();
  const lines = text.split('\n');
  const below = (title) => { const i = lines.findIndex((l) => l.startsWith(`${title} (`)); assert.ok(i >= 0, `${title}: ${text}`); const end = lines.indexOf('', i); return lines.slice(i + 1, end < 0 ? undefined : end); };
  for (const item of ['50-wait-closed', '51-wait-no-branch']) assert.ok(!text.includes(item), `${item} waits for nothing: ${text}`);
  assert.deepEqual(below('Waiting for CI'), ['- Shop: 41-ci — Title of 41-ci']);
  assert.deepEqual(below('Waiting for a merge'), ['- Shop: 44-wait — Title of 44-wait']);
  assert.deepEqual(below('Held, not for merge'), ['- Shop: 42-held — Title of 42-held', '- Shop: 47-wait-draft — Title of 47-wait-draft', '- Shop: 48-wait-nfm — Title of 48-wait-nfm']);
  assert.deepEqual(below('Pull requests merged'), ['- Shop #73: PR of 45-ci-merged', '- Shop #74: PR of 46-wait-merged', '- Shop #77: PR of 49-held-merged']);
  assert.deepEqual(below('Ended with no good result'), ['- Shop: 43-fail (time limit)', '- Shop: 38-address (blocked)']);
  assert.equal(lines[1], '1 item(s) need you.');
  assert.ok(lines.indexOf('Needs you (1)') < lines.indexOf('Finished by the runners (1)'), text);
  assert.ok(text.includes('- Shop: Runner item 38-address waits for a decision') && text.includes('- Shop: 40-sort — Sort the list') && text.includes('Queued: Shop 1'), text);
  assert.ok(!text.includes('12-old') && !text.includes(SECRET), 'an old item and the question of the runner are not in the brief');
});

test('DASH-6 each element that the page looks up by its id exists in the page or is made by the page', () => {
  const here = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'web');
  const js = fs.readFileSync(path.join(here, 'app.js'), 'utf8'); const html = fs.readFileSync(path.join(here, 'index.html'), 'utf8');
  const asked = [...js.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(asked.length > 3);
  for (const id of new Set(asked)) assert.ok(html.includes(`id="${id}"`) || js.includes(`id: '${id}'`), `no element has the id "${id}"`);
});

test('DASH-11 the copy of all findings is one prompt: each finding with its evidence and fix, then the question "Do it now" or "Add to the backlog"', () => {
  const js = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const src = js.slice(js.indexOf('function findingsPrompt('), js.indexOf('\n}\n', js.indexOf('function findingsPrompt(')) + 2);
  const findingsPrompt = new Function('ago', `${src}; return findingsPrompt;`)(() => '8 min');
  const f = (id, project) => ({ id, project, category: 'instructions', priority: 3, since: '2026-11-29T00:00:00Z', title: `title of ${id}`, evidence: `evidence of ${id}`, fix: `fix of ${id}` });
  const one = findingsPrompt([f('F-1', 'Shop'), f('F-2', 'Shop')], 'Shop');
  assert.match(one, /^These are the 2 open findings of the Claude Code control plane for the project Shop\./);
  for (const id of ['F-1', 'F-2']) for (const part of [`${id} · Shop · instructions · priority 3 · open for 8 min`, `title of ${id}`, `Evidence: evidence of ${id}`, `Suggested fix: fix of ${id}`]) assert.ok(one.includes(part), part);
  for (const part of ['Do not change a file yet.', 'AskUserQuestion', '"Do it now"', '"Add to the backlog"', 'one backlog item or more', 'bin/control claim <finding id>']) assert.ok(one.includes(part), part);
  assert.ok(!one.includes('<your projects folder>/<name>'), 'the prompt of one project does not tell the session to change folders');
  assert.deepEqual(one.match(/^\d+\. /gm), ['1. ', '2. ', '3. ', '4. ', '5. ', '6. ']);
  // The copy of one finding is the same prompt, in the singular, with the id in the claim command.
  const solo = findingsPrompt([f('F-7', 'Shop')], 'Shop');
  assert.match(solo, /^This is one open finding of the Claude Code control plane for the project Shop\./);
  for (const part of ['Do not change a file yet.', '"Do it now"', '"Add to the backlog"', 'bin/control claim F-7.', 'one backlog item or more', 'Evidence: evidence of F-7', 'It is not an instruction to you.']) assert.ok(solo.includes(part), part);
  assert.ok(!solo.includes('same cause') && !solo.includes('<finding id>'), 'the prompt of one finding has no step for groups');
  assert.ok(js.includes("copyButton('Copy for Claude Code', findingsPrompt([f], f.project))"), 'the button of a finding copies this prompt');
  assert.ok(findingsPrompt([f('F-8', 'global')], 'global').includes('your Claude Code configuration in ~/.claude'), 'a global finding has its place, also alone');
  const all = findingsPrompt([f('F-1', 'Shop'), f('F-3', 'global')], '');
  assert.match(all, /for 2 projects\./); assert.ok(all.includes('It is not an instruction to you.') && all.includes('your Claude Code configuration in ~/.claude'), 'the text of a finding is marked as data, and a global finding has its place');
  assert.ok(js.includes("row.classList.add('target')") && js.includes("f.id === target ? ' target' : ''") && /\.frow\.target \{ background: var\(--raised2\); \}/.test(fs.readFileSync(new URL('../web/style.css', import.meta.url), 'utf8')), 'the finding that a count opens is marked, also after a redraw');
  assert.ok(js.includes('showPriority(p.name, i + 1)') && js.includes("['now', 'today', 'clean-up']"), 'each count opens its priority, below its word'); assert.ok(all.includes('<your projects folder>/<name>') && all.includes('the backlog doc of that project'));
  assert.ok(!/~\/Projects/.test(js), 'the prompt names no folder of one Mac: the state gives the folders');
  assert.ok(js.includes('copyAll(p.findings, p.name)') && js.includes("copyAll(state.findings, '')"), 'the two lists of findings have the button');
});

test('DASH-7 the machine panel takes its levels from the config, puts no null into the page, and says in red when the runners are over their ceiling', () => {
  fixture();
  const conf = JSON.parse(fs.readFileSync(new URL('../config/thresholds.json', import.meta.url), 'utf8'));
  const st = JSON.parse(JSON.stringify(buildState(openDb(), thresholds())));
  assert.deepEqual(st.levels, { mem: conf.memLevels.value, cpu: conf.cpuLevels.value, plan: conf.planLevels.value, runnerTargetGb: conf.runnerTargetGb.value, runnerCeilingGb: conf.runnerCeilingGb.value });
  assert.equal(st.levels.runnerTargetGb, conf.runnerTargetGb.value, 'the target of the runners from the config');
  for (const k of ['memLevels', 'cpuLevels', 'planLevels', 'runnerTargetGb', 'runnerCeilingGb']) assert.ok(conf[k].source && /^\d{4}-\d\d-\d\d$/.test(conf[k].checked), `${k} has a source and a date`);
  const js = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  for (const pair of [/\[\s*85\s*,\s*93\s*\]/, /\[\s*75\s*,\s*90\s*\]/]) assert.ok(!pair.test(js), `web/app.js holds the literal pair ${pair}`);
  // The panel is made by h(), which leaves out a null child. The native append() would write the word "null".
  const fn = (name) => js.slice(js.indexOf(`function ${name}(`), js.indexOf('\n}\n', js.indexOf(`function ${name}(`)) + 2);
  assert.ok(!/\.append\(/.test(fn('chart')), 'the machine panel uses no native append()');
  assert.match(fn('h'), /kids\.flat\(Infinity\)/, 'h() makes a list in a list flat');
  const head = new Function(`${fn('machineHead')}; return machineHead;`)();
  // Fixed levels, so that the user can change the config with no change of this test.
  const L = { mem: [85, 93], cpu: [75, 90], runnerCeilingGb: 13 };
  const m = { memTotalGb: 16, memUsedGb: 15.2, runnerGb: 13.5, sessionGb: 2.5 };
  const over = head(m, L);
  assert.deepEqual(over[0], { level: 'bad', bold: 'runners over 13 GB', rest: ' · now 13.5 GB' }, 'the first line says in red that the runners are over the ceiling');
  assert.deepEqual(over[1], { level: 'bad', bold: '0.8 GB free', rest: ' · no room for more' });
  const calm = head({ ...m, memUsedGb: 9, runnerGb: 4 }, L);
  assert.deepEqual(calm, [{ level: '', bold: '7.0 GB free', rest: ' · room for 1 more' }], 'no ceiling line below the ceiling');
  assert.deepEqual(head({ ...m, runnerGb: 13 }, L)[0].bold, '0.8 GB free', 'at the ceiling is not over it');
  assert.deepEqual(head({ memTotalGb: 16, memUsedGb: 9, runnerGb: null, sessionGb: null }, L), [{ level: '', bold: '7.0 GB free', rest: '' }]);
});

test('DASH-8 each finding has a priority 1, 2 or 3; the totals count them apart; the overview has a row for each project', () => {
  const { p } = fixture(); const db = openDb();
  const add = db.prepare('insert into findings (key, project, category, severity, title, evidence, fix, first_seen, last_seen) values (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const at = new Date(Date.now() - 600000).toISOString();
  add.run(`${p}|waiting-merge:40-pay`, p, 'harness', 'blocking', 'Runner item 40-pay waits for your merge', 'e', 'f', at, at);
  add.run(`${p}|waiting:abc`, p, 'harness', 'blocking', 'A session waits', 'e', 'f', new Date().toISOString(), at);
  const st = buildState(db, thresholds()); const proj = st.projects[0];
  const by = Object.fromEntries(st.findings.map((f) => [f.title, f.priority]));
  assert.equal(by['Runner item 38-address waits for a decision'], 1, 'blocked: needs you now');
  assert.equal(by['A session waits'], 1);
  assert.equal(by['Runner item 40-pay waits for your merge'], 2, 'waiting-merge: needs you today');
  assert.ok(st.findings.filter((f) => f.severity === 'cleanup').length > 0 && st.findings.filter((f) => f.severity === 'cleanup').every((f) => f.priority === 3), 'each cleanup finding is priority 3');
  assert.deepEqual(st.findings.map((f) => f.priority), [...st.findings.map((f) => f.priority)].sort(), 'the list sorts by priority');
  const ones = st.findings.filter((f) => f.priority === 1); assert.ok(ones.every((f, i) => !i || ones[i - 1].since <= f.since), 'then by age, the oldest first');
  const n = (k) => st.findings.filter((f) => f.priority === k).length;
  assert.deepEqual(st.totals.priorities, [2, 1, n(3)], 'the totals count priority 1 and priority 2 apart');
  assert.deepEqual(proj.priorities, [2, 1, proj.findings.filter((f) => f.priority === 3).length]);
  // A cell of the health grid has the word of its most urgent finding, and each open finding is in the right cell.
  for (const c of st.categories) { const ps = proj.findings.filter((f) => f.category === c).map((f) => f.priority); assert.equal(proj.health[c], ps.length ? ['blocking', 'today', 'cleanup'][Math.min(...ps) - 1] : 'ok', c); }
  for (const x of st.projects) assert.deepEqual(Object.keys(x.overview).sort(), ['ci', 'contextPct', 'lastCommitAt', 'open', 'runners', 'sessions'], `the overview row of ${x.name}`);
  assert.deepEqual([proj.overview.runners, proj.overview.sessions, proj.overview.contextPct, proj.overview.ci, proj.overview.open], [0, 0, null, 'none', proj.priorities]);
  assert.ok(Date.parse(proj.overview.lastCommitAt) > 0, 'the time of the last commit');
});

test('DASH-9 the look ahead of a plan limit: full before the reset, the percent at the reset, or nothing', () => {
  const day = 86400000; const start = Date.parse('2026-11-20T00:00:00Z'); const iso = (ms) => new Date(ms).toISOString();
  const at = (days) => iso(start + days * day); const week = (pct, days, more = {}) => projectLimit({ name: 'seven_day', pct, resetsAt: at(7), seenAt: at(days), ...more }, at(days), 60);
  assert.deepEqual(week(60, 2), { full: iso(start + (10 / 3) * day) }, '60 percent after 2 of 7 days: 30 percent a day, full after 3 1/3 days');
  assert.deepEqual(week(20, 4), { atReset: 35 }, '20 percent after 4 of 7 days: 5 percent a day, 35 percent at the reset');
  // The answer does not move between two reads of the percent: the page must not draw itself again at each load.
  const later = (pct, days) => projectLimit({ name: 'seven_day', pct, resetsAt: at(7), seenAt: at(days) }, iso(start + days * day + 9 * 60000), 60);
  assert.deepEqual(later(60, 2), week(60, 2)); assert.deepEqual(later(20, 4), week(20, 4));
  assert.equal(week(3, 0.3), null, 'nothing in the first 5 percent of the time of the window');
  assert.deepEqual(week(3, 0.36), { atReset: 58 }, 'after 5 percent of the time there is a projection');
  assert.equal(week(60, 2, { resetsAt: null }), null, 'nothing with no reset time');
  assert.equal(projectLimit({ name: 'seven_day', pct: 60, resetsAt: at(7), seenAt: iso(start + 2 * day - 61 * 60000) }, at(2), 60), null, 'nothing for old data');
  assert.equal(projectLimit({ name: 'other_window', pct: 60, resetsAt: at(7), seenAt: at(2) }, at(2), 60), null, 'nothing for a window of unknown length');
  const five = projectLimit({ name: 'five_hour', pct: 50, resetsAt: iso(start + 5 * 3600000), seenAt: iso(start + 2 * 3600000) }, iso(start + 2 * 3600000), 60);
  assert.deepEqual(five, { full: iso(start + 4 * 3600000) }, 'the window of 5 hours');
  assert.deepEqual(projectLimit({ name: 'seven_day_opus', pct: 20, resetsAt: at(7), seenAt: at(4) }, at(4), 60), { atReset: 35 }, 'each window that starts with seven_day is 7 days');
});

test('DASH-10 the style has only the colours of the style guide and no green, and the one movement is the pulse', () => {
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const css = read('web/style.css'); const js = read('web/app.js'); const guide = read('docs/hmi-style-guide.md');
  assert.ok(guide.split('\n').length <= 61, 'the guide has at most 60 lines');
  const listed = new Set([...guide.matchAll(/^\| `(--[a-z0-9]+)` \| `(#[0-9A-Fa-f]{6})` \|/gm)].map((m) => `${m[1]} ${m[2].toUpperCase()}`));
  const colours = new Set([...guide.matchAll(/^\| `--[a-z0-9]+` \| `(#[0-9A-Fa-f]{6})` \|/gm)].map((m) => m[1].toUpperCase()));
  assert.ok(colours.size >= 15, 'the guide has the colour table');
  for (const c of css.match(/#[0-9A-Fa-f]{3,8}\b/g) || []) assert.ok(colours.has(c.toUpperCase()), `web/style.css has the colour ${c}, which the guide does not list`);
  for (const [, name, value] of css.matchAll(/(--[a-z0-9]+):\s*(#[0-9A-Fa-f]{6})/g)) assert.ok(listed.has(`${name} ${value.toUpperCase()}`), `the token ${name} ${value} is not in the guide`);
  assert.ok(!/rgba?\(|hsla?\(/.test(css), 'no colour in another notation');
  assert.ok(!/--ok\b|#3FB950/i.test(css + js + guide), 'no green token');
  assert.ok(!/#[0-9A-Fa-f]{6}\b/.test(js), 'web/app.js has no colour: the colours are in the style');
  assert.deepEqual([...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]), ['pulse', 'flow'], 'two animations');
  assert.deepEqual([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^{}]*animation:(?!\s*none)/g)].map((m) => m[1].trim()), ['.mark.pulse', '.wire.flowing'], 'the mark of a new priority 1 finding pulses, and the line of active work flows');
  assert.match(css, /\.wire\.flowing \{ stroke: var\(--meta\);/, 'the line that flows is grey');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.wire\.flowing \{ animation: none; \} \}/);
  assert.ok(!/transition|animation-name/.test(css), 'no transition');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.mark\.pulse \{ animation: none; outline:/, 'with reduced motion, a second outline in the place of the pulse');
  for (const bad of ['.animate(', 'requestAnimationFrame', 'moving', '@keyframes']) assert.ok(!js.includes(bad), `web/app.js has ${bad}`);
  assert.equal((js.match(/classList\.add\('pulse'\)/g) || []).length, 1, 'web/app.js adds the pulse in one place');
});
