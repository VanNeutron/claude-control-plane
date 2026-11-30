// The page of the dashboard: web/app.js runs against a small fake page, with the state that src/view.mjs makes for a
// test machine. A draw that throws, or a call of a function that has no definition, makes the test fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { machine, repo, write, sh } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { thresholds, REPO } from '../src/paths.mjs';
import { encoded } from '../src/context.mjs';
import { saveWindows } from '../src/limits.mjs';
import { buildState } from '../src/view.mjs';
import { checkBody, saveRequest, cancelRequest, openRequests } from '../src/requests.mjs';

// The fake page: only what web/app.js uses. A selector that this engine does not know throws, so a new selector in
// the page shows here and is not read as "no element".
let focusDoc = null; // the fake document of the page: focus() and blur() change its activeElement
class Text { constructor(data) { this.nodeType = 3; this.data = String(data); this.parent = null; } get textContent() { return this.data; } }
class El {
  constructor(tag) { this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = new Map(); this.childNodes = []; this.parent = null; this.listeners = {}; this.open = false; this.tabIndex = 0; }
  get className() { return this.attrs.get('class') || ''; }
  set className(v) { this.attrs.set('class', String(v)); }
  get id() { return this.attrs.get('id') || ''; }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    return { contains: (c) => list().includes(c), add: (...c) => { this.className = [...new Set([...list(), ...c])].join(' '); }, remove: (...c) => { this.className = list().filter((x) => !c.includes(x)).join(' '); } };
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.replaceChildren(new Text(v)); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  append(...nodes) {
    for (const n of nodes) {
      const node = typeof n === 'string' ? new Text(n) : n;
      if (!node || (node.nodeType !== 1 && node.nodeType !== 3)) throw new TypeError(`append: not a node: ${n}`);
      if (node.parent) node.parent.childNodes.splice(node.parent.childNodes.indexOf(node), 1);
      node.parent = this; this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) { for (const n of this.childNodes) n.parent = null; this.childNodes = []; this.append(...nodes); }
  remove() { if (this.parent) { this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1); this.parent = null; } }
  replaceWith(node) { const p = this.parent; if (!p) return; const i = p.childNodes.indexOf(this); p.append(node); p.childNodes.splice(p.childNodes.indexOf(node), 1); p.childNodes.splice(i, 1, node); this.parent = null; }
  focus() { if (focusDoc) focusDoc.activeElement = this; } blur() { if (focusDoc && focusDoc.activeElement === this) focusDoc.activeElement = focusDoc.body; } scrollIntoView() {}
  closest(sel) { for (let e = this; e; e = e.parent) if (e.nodeType === 1 && one(e, sel.split('.').map((x, i) => (i ? `.${x}` : x)).filter((x) => x !== ''))) return e; return null; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; }
  *descendants() { for (const c of this.children) { yield c; yield* c.descendants(); } }
  querySelectorAll(sel) { const parts = parse(sel); return [...this.descendants()].filter((e) => matches(e, parts, this)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
// A selector: compounds of tag, .class, #id, [name] and [name="value"], with the descendant combinator only.
function parse(sel) {
  return sel.trim().split(/\s+/).map((part) => {
    const tokens = part.match(/^[a-z][a-z0-9]*|\.[\w-]+|#[\w-]+|\[[\w-]+(?:="[^"]*")?\]/g) || [];
    if (tokens.join('') !== part) throw new Error(`the fake page does not know the selector "${sel}"`);
    return tokens;
  });
}
function one(e, tokens) {
  return tokens.every((t) => (t[0] === '.' ? e.classList.contains(t.slice(1)) : t[0] === '#' ? e.id === t.slice(1)
    : t[0] === '[' ? ((m) => (m[2] == null ? e.attrs.has(m[1]) : e.getAttribute(m[1]) === m[2]))(/^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(t)) : e.tagName === t.toUpperCase()));
}
function matches(e, parts, root) {
  if (!one(e, parts.at(-1))) return false;
  let i = parts.length - 2; let a = e.parent;
  while (i >= 0 && a && a !== root.parent) { if (one(a, parts[i])) i--; a = a.parent; }
  return i < 0;
}

// The page of web/index.html, web/app.js in it, and its first load with the state. state: the state, or a function
// that gives it at each load. onPost(url, body): a fake server for a POST; it gives the status (default 204).
async function openPage(state, onPost = () => 204) {
  const stateNow = typeof state === 'function' ? state : () => state;
  const body = new El('body'); const byId = {};
  for (const id of ['totals', 'rail', 'main']) { byId[id] = new El(id === 'rail' ? 'nav' : id === 'main' ? 'main' : 'div'); byId[id].setAttribute('id', id); body.append(byId[id]); }
  const storage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
  const document = {
    body, activeElement: body,
    createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), createTextNode: (t) => new Text(t),
    getElementById: (id) => body.querySelector(`#${id}`), querySelector: (s) => body.querySelector(s), querySelectorAll: (s) => body.querySelectorAll(s),
  };
  const timers = []; const posts = [];
  const ctx = vm.createContext({
    document, localStorage: storage(), sessionStorage: storage(), console,
    navigator: { clipboard: { writeText: async () => {} } }, location: { reload: () => { throw new Error('the page loaded itself again'); } },
    // A POST of a mark is recorded; each other call gets the state.
    fetch: async (url, opts) => {
      if (opts?.method) { posts.push(`${opts.method} ${url}${opts.body ? ` ${opts.body}` : ''}`); const status = onPost(url, opts.body); return { ok: status < 300, status }; }
      return { ok: true, json: async () => JSON.parse(JSON.stringify(stateNow())) };
    },
    setInterval: () => 0, setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {},
    ResizeObserver: class { constructor(fn) { this.fn = fn; } observe(target) { this.fn([{ target }]); } disconnect() {} },
    scrollY: 0, scrollTo: () => {},
  });
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(REPO, 'web', 'app.js'), 'utf8'), ctx, { filename: 'web/app.js' });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // the first load() answers
  const run = (code) => vm.runInContext(code, ctx);
  focusDoc = document;
  return { byId, run, timers, posts, document };
}
// Each click and each toggle of the page as it is now. A handler that calls a function with no definition throws.
async function useEach(page) {
  const all = [...page.byId.rail.descendants(),...page.byId.main.descendants(), ...page.byId.totals.descendants()];
  let n = 0;
  for (const e of all) for (const [type, fns] of Object.entries(e.listeners)) for (const fn of fns) {
    if (type === 'toggle') e.open = !e.open;
    await fn({ type, target: e, currentTarget: e, preventDefault() {}, stopPropagation() {} }); n++;
  }
  for (const fn of page.timers.splice(0)) fn();
  return n;
}

// A test machine with work on each part of the page: a main session with a background command and a pull request
// with a CI run, a blocked runner item with its worktree on disk, an open queue item, a backlog, findings and limits.
function fixture() {
  const dirs = machine();
  const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', '.gitignore': '.runner/\n', 'CLAUDE.md': 'a\n', '.github/workflows/gates.yml': 'name: gates\n', 'docs/backlog.md': '- **B1. Check the address.** The form takes a wrong code.\n' });
  repo(dirs, 'Notes');
  sh(p, 'git', 'remote', 'add', 'origin', 'https://github.com/Owner/Shop.git');
  write(path.join(dirs.root, 'gh-prs.json'), JSON.stringify([{ number: 7, headRefName: 'fix/scan', state: 'OPEN', isDraft: false, title: 'Fix the scan', headRefOid: 'a'.repeat(40), createdAt: iso(20), updatedAt: iso(1), mergedAt: null, comments: [] }]));
  write(path.join(dirs.root, 'gh-runs.json'), JSON.stringify([{ databaseId: 1, headBranch: 'fix/scan', workflowName: 'gates', status: 'in_progress', conclusion: '', event: 'pull_request', headSha: 'a'.repeat(40), createdAt: iso(4), updatedAt: iso(0), headRepoId: 1, repoId: 1 }]));
  const gh = path.join(dirs.root, 'fake-gh');
  fs.writeFileSync(gh, `#!/bin/sh\nif [ "$1" = pr ]; then exec cat "${dirs.root}/gh-prs.json"; fi\nif [ "$1" = api ]; then exec cat "${dirs.root}/gh-runs.json"; fi\nif [ "$1" = issue ]; then echo "[]"; exit; fi\necho '{"jobs":[]}'\n`, { mode: 0o755 });
  process.env.CONTROL_GH_BIN = gh;
  const line = (o) => `${JSON.stringify(o)}\n`;
  const use = (id, name, input, at) => ({ type: 'assistant', sessionId: 's1', entrypoint: 'cli', timestamp: at, uuid: `u-${id}`, cwd: p,
    message: { id: `m-${id}`, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id, name, input }] } });
  write(path.join(dirs.claude, 'projects', encoded(p), 's1.jsonl'), line(use('t1', 'Bash', { command: 'gh pr checks 7 --watch', description: 'x', run_in_background: true }, iso(6)))
    + line({ type: 'pr-link', sessionId: 's1', prNumber: 7, prUrl: 'https://github.com/Owner/Shop/pull/7', prRepository: 'Owner/Shop', timestamp: iso(5) })
    + line(use('t2', 'Read', { file_path: '/x' }, iso(0))));
  const wt = path.join(dirs.projects, '.worktrees', 'Shop', 'runner-38-address'); fs.mkdirSync(wt, { recursive: true });
  write(path.join(p, '.runner', 'status.json'), JSON.stringify({ state: 'stopped', reason: 'each remaining item is blocked', runs: 1, at: '2026-11-28 10:10' }));
  write(path.join(p, '.runner', 'queue.md'), '## [blocked] 38-address: Check the address\nDone when: the test passes.\n\n## [open] 39-export: Export the list\nDone when: a file comes.\n'
    + '\n## [ci] 40-ci: Wait for the check\nDone when: x.\n\n## [held] 41-held: Keep it open\nDone when: x.\n');
  write(path.join(p, '.runner', 'BLOCKED.md'), '## 38-address\nWhich customer?\n');
  write(path.join(p, '.runner', 'sessions', 'run-1.json'), JSON.stringify({ item: '38-address', title: 'Check the address', run: 1, pid: 999999999, model: 'opus', worktree: wt,
    start: iso(60), end: iso(0), stage: 'blocked', result: 'blocked', branch: 'feature/38-address', commits: 2, pushed: false, peakRssGb: 1.4, activity: 'Bash', blocker: 'x' }));
  // An item at CI and a held item: their sessions ended, and their worktrees are gone.
  for (const [item, n] of [['40-ci', 3], ['41-held', 4]]) write(path.join(p, '.runner', 'sessions', `run-${n}.json`), JSON.stringify({ item, title: item, run: n, pid: 999999999, model: 'opus',
    worktree: path.join(dirs.projects, '.worktrees', 'Shop', `runner-${item}`), start: iso(50), end: iso(20), stage: item.slice(3), result: item.slice(3), branch: `feature/${item}`, commits: 1, pushed: true }));
  // A live runner item: its process is this test, so the heavy sessions of the machine chart have one line.
  const wt2 = path.join(dirs.projects, '.worktrees', 'Shop', 'runner-39-export'); fs.mkdirSync(wt2, { recursive: true });
  write(path.join(p, '.runner', 'sessions', 'run-2.json'), JSON.stringify({ item: '39-export', title: 'Export the list', run: 2, pid: process.pid, model: 'opus', worktree: wt2,
    start: iso(10), stage: 'building', branch: 'feature/39-export', commits: 0, pushed: false, peakRssGb: 1.2, activity: 'Edit' }));
  saveWindows([{ name: 'five_hour', pct: 40, resets: Math.round(Date.now() / 1000) + 3600 }, { name: 'seven_day', pct: 63, resets: Math.round(Date.now() / 1000) + 86400 }]);
  assert.deepEqual(scan().errors, []);
  // A second sample of the machine, 5 minutes earlier: with one sample the chart draws only "No samples yet".
  const db = openDb();
  db.prepare('insert into samples (at, cpu_pct, mem_used_gb, mem_total_gb, runner_rss_gb) values (?, 30, 9, 16, 1.2)').run(iso(5));
  // A claim of the first finding by the main session with its pull request: the claim line of the finding.
  db.prepare('insert into claims (finding_id, root, pr, at, session_id) values ((select min(id) from findings where closed_at is null and project = ?), ?, 7, ?, ?)').run(p, p, iso(2), 's1');
  db.prepare("insert into findings (key, project, category, severity, title, evidence, fix, first_seen, last_seen) values (?, ?, 'repo', 'cleanup', 'One more finding', 'e', 'f', ?, ?)").run(`${p}|extra`, p, iso(3), iso(0));
  // The marks of the user: the first finding is seen, the last one is shelved (the buttons Not seen and Unshelve).
  db.prepare('insert into finding_marks (finding_id, seen_at) select min(id), ? from findings where closed_at is null and project = ?').run(iso(1), p);
  db.prepare('insert into finding_marks (finding_id, shelved_until) select max(id), ? from findings where closed_at is null and project = ?').run(new Date(Date.now() + 7 * 86400000).toISOString(), p);
  return buildState(db, thresholds());
}

test('PAGE-1 (ACK-16) the page draws "All projects" and one project, each click and toggle works with no fault, and each button of a mark sends one POST', async () => {
  const state = { ...fixture(), version: 'v1' };
  const shop = state.projects.find((x) => x.name === 'Shop');
  // The fixture reaches the parts of the page: if one of these is empty, the test draws less than it says.
  assert.deepEqual([state.projects.length, shop.sessions.length, shop.sessions[0].changes.length, shop.workstreams.length, shop.workstreams.filter((w) => w.live).length, shop.upNext.length > 0,
    shop.findings.filter((f) => f.claim).length, state.limits.length, state.machine.series.length, shop.findings.filter((f) => f.seen).length, shop.shelved.length], [2, 1, 1, 4, 1, true, 1, 2, 2, 1, 1]);
  const page = await openPage(state);
  const first = page.byId.totals.textContent;
  // "All projects": a fault in a draw throws here, with its name, and is not hidden by the catch of load().
  page.run("select('')");
  assert.doesNotMatch(first, /fault|does not answer/, 'the first load drew the page');
  assert.match(page.byId.main.textContent, /Shop/); assert.match(page.byId.rail.textContent, /Notes/);
  assert.ok(await useEach(page) > 0, 'the page of all projects has controls');
  // One project: the main session, its pull request, the runner card and the findings.
  page.run("select('Shop')");
  const text = page.byId.main.textContent;
  for (const want of ['Main session', '38-address', 'Fix the scan', '39-export', 'At CI: the runner reads the check of its pull request.', 'Held: you keep this change open. No merge is due.']) assert.ok(text.includes(want), want);
  assert.deepEqual(['40-ci', '41-held'].map((id) => page.byId.main.querySelectorAll('.strip').find((e) => e.parent.textContent.includes(id))?.getAttribute('aria-label')), ['Stage: CI, the runner reads it', 'Stage: held']);
  assert.ok(page.byId.main.querySelector('.flow svg.wires'), 'the lines from the main session to its runner card');
  assert.ok(await useEach(page) > 0, 'the page of a project has controls');
  // ACK-16: each of the four buttons sends one POST to the path of its finding and its action.
  page.run("select('Shop')");
  const seenF = shop.findings.find((f) => f.seen); const other = shop.findings.find((f) => !f.seen); const shelvedF = shop.shelved[0];
  const button = (id, label) => [...page.byId.main.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === label && (e.parent.parent?.parent?.getAttribute('data-f') === id || e.parent.getAttribute('data-f') === id));
  for (const [f, label, action] of [[other, 'Seen', 'seen'], [seenF, 'Not seen', 'unseen'], [other, 'Shelve 7 days', 'shelve'], [shelvedF, 'Unshelve', 'unshelve']]) {
    page.posts.length = 0; const b = button(f.id, label); assert.ok(b, `${label} of ${f.id}`);
    for (const fn of b.listeners.click) await fn({ type: 'click', target: b });
    assert.deepEqual(page.posts, [`POST /api/findings/${f.id.slice(2)}/${action}`], label);
  }
  assert.match(page.byId.main.textContent, /Shelved \(1\)/);
  // A load with the same state: the page draws only the header and the machine chart again.
  await page.run('load()');
  page.run("select('Notes')");
  assert.match(page.byId.main.textContent, /Notes/);
  assert.doesNotMatch(page.byId.totals.textContent, /fault/);
});

test('PAGE-1 (BREQ-10, BREQ-11) each button and the form of a backlog request send one POST with the right body; each label shows as text', async () => {
  const state = { ...fixture(), version: 'v1' };
  const shop = state.projects.find((x) => x.name === 'Shop'); const P = shop.path; const evil = '<img src=x onerror=alert(1)>';
  shop.requestFile = 'docs/backlog.md'; shop.upNextMore = false;
  shop.upNext = [...shop.upNext.filter((it) => it.source === 'runner queue'), ...['B1', 'B2', 'B3', 'B4'].map((id) => ({ id, title: `Item ${id}`, detail: 'Text.', source: 'docs/backlog.md' })), { id: '#7', title: 'An issue', detail: '', source: 'GitHub Issues' }];
  shop.requests = [{ id: 9, kind: 'move', itemId: 'B4', beforeId: 'B3', state: 'open' }, { id: 10, kind: 'edit', itemId: 'B2', title: 'x', detail: 'y', state: 'open' },
    { id: 11, kind: 'add', title: evil, detail: evil, state: 'open' }, { id: 12, kind: 'remove', itemId: 'B1', state: 'rejected' }];
  const page = await openPage(state); page.run("select('Shop')");
  const item = (id) => [...page.byId.main.descendants()].find((e) => e.tagName === 'DETAILS' && e.children[0]?.tagName === 'SUMMARY' && e.children[0].children[0]?.textContent === id);
  const button = (id, label) => [...item(id).descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === label);
  const click = async (b) => { page.posts.length = 0; for (const fn of b.listeners.click) await fn({ type: 'click', target: b }); return page.posts; };
  // The labels: a move, an edit, a new item and a request that a session did not apply. The markup is text (BREQ-11).
  for (const [id, label] of [['B4', 'moved, not in the file yet'], ['B3', 'moved, not in the file yet'], ['B2', 'edit requested'], ['new', 'add requested'], ['B1', 'not applied']]) assert.ok(item(id).children[0].textContent.includes(label), label);
  for (const id of ['B1', 'B2']) assert.ok(!item(id).children[0].textContent.includes('moved'), `${id} is at its place in the file`);
  assert.equal(button('B4', 'Cancel: moved, not in the file yet'), undefined, 'a move has no Cancel on its row');
  assert.ok(page.byId.main.textContent.includes(evil)); assert.ok(![...page.byId.main.descendants()].some((e) => e.tagName === 'IMG'), 'no element from the text of a request');
  // An item of the runner queue or of GitHub Issues has no button.
  assert.equal(button('#7', 'Remove'), undefined);
  const body = (o) => `POST /api/backlog/requests ${JSON.stringify({ project: P, ...o })}`;
  assert.deepEqual(await click(button('B2', 'Remove')), [body({ kind: 'remove', itemId: 'B2' })]);
  // The page shows B1 B2 B4 B3. "Down" on B1 gives B2 B1 B4 B3: B2 and B3 keep their place, B1 and B4 go before B3.
  assert.deepEqual(await click(button('B1', 'Down')), [body({ kind: 'move', itemId: 'B1', beforeId: 'B3' }), body({ kind: 'move', itemId: 'B4', beforeId: 'B3' })]);
  // B4 shows before B3: its "Up" puts it before B2.
  assert.deepEqual(await click(button('B4', 'Up')), [body({ kind: 'move', itemId: 'B4', beforeId: 'B2' })]);
  // B4 "Down" goes back to its place in the file: the move request goes.
  assert.deepEqual(await click(button('B4', 'Down')), ['POST /api/backlog/requests/9/cancel']);
  assert.deepEqual(await click(button('B2', 'Cancel: edit requested')), ['POST /api/backlog/requests/10/cancel']);
  assert.deepEqual(await click(button('new', 'Cancel: add requested')), ['POST /api/backlog/requests/11/cancel']);
  // The forms: "Edit" and "Add an item" open a form; its send is one POST with the typed text.
  const fill = async (title, detail) => {
    const form = page.byId.main.querySelector('form.req'); const [t, x] = [form.querySelector('input'), form.querySelector('textarea')];
    t.value = title; for (const fn of t.listeners.input) fn({ target: t }); x.value = detail; for (const fn of x.listeners.input) fn({ target: x });
    // The focus is in the form when it is sent (Enter in the title): the page must still draw the new state after the send.
    t.focus(); assert.ok(page.document.activeElement.closest('form.req'));
    page.posts.length = 0; for (const fn of form.listeners.submit) await fn({ preventDefault() {} });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // the send and the load answer
    assert.equal(page.byId.main.querySelector('form.req'), null, 'the form closes after a kept request');
    return page.posts;
  };
  await click(button('B3', 'Edit'));
  assert.deepEqual(await fill('New title', 'New text.\nMore.'), [body({ kind: 'edit', itemId: 'B3', title: 'New title', detail: 'New text.\nMore.' })]);
  const add = [...page.byId.main.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Add an item'); assert.ok(add);
  await click(add);
  assert.deepEqual(await fill(evil, 'Text'), [body({ kind: 'add', title: evil, detail: 'Text' })]);
  assert.doesNotMatch(page.byId.totals.textContent, /fault/);
});

test('PAGE-1 (B17) Up and Down always send or are off with a reason; each form keeps its own text; the focus goes back to the item after a request', async () => {
  const state = { ...fixture(), version: 'v1' };
  const shop = state.projects.find((x) => x.name === 'Shop'); const P = shop.path;
  shop.requestFile = 'docs/backlog.md'; shop.upNextMore = false;
  shop.upNext = ['B1', 'B2', 'B3', 'B4'].map((id) => ({ id, title: `Item ${id}`, detail: 'Text.', source: 'docs/backlog.md' }));
  // The move request of B3 puts B3 before B2: the page shows B1 B3 B2 B4. "Up" on B2 gives the order of the file again.
  shop.requests = [{ id: 9, kind: 'move', itemId: 'B3', beforeId: 'B2', state: 'open' }];
  let status = 204; const page = await openPage(state, () => status); page.run("select('Shop')");
  const item = (id) => [...page.byId.main.descendants()].find((e) => e.tagName === 'DETAILS' && e.children[0]?.tagName === 'SUMMARY' && e.children[0].children[0]?.textContent === id);
  const button = (id, label) => [...item(id).descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === label);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const click = async (b) => { page.posts.length = 0; for (const fn of b.listeners.click) await fn({ type: 'click', target: b }); await settle(); return [...page.posts]; };
  const body = (o) => `POST /api/backlog/requests ${JSON.stringify({ project: P, ...o })}`;
  // (1) Each "Up" and "Down" sends, or the button is off with a visible reason that a screen reader reads with it.
  const why = (b) => page.byId.main.querySelectorAll('.why').find((e) => e.id === b.getAttribute('aria-describedby'))?.textContent;
  for (const id of ['B1', 'B2', 'B3', 'B4']) for (const label of ['Up', 'Down']) {
    const b = button(id, label);
    if (b.getAttribute('aria-disabled') === 'true') { assert.ok(why(b), `${id} ${label} is off with a reason`); assert.equal(b.getAttribute('disabled'), null, 'a keyboard reaches it'); assert.deepEqual(await click(b), [], 'an off button sends nothing'); continue; }
    assert.ok((await click(b)).length >= 1, `${id} ${label} sends`);
  }
  assert.equal(why(button('B1', 'Up')), 'First item of the backlog file.');
  assert.equal(why(button('B4', 'Down')), 'Last item of the backlog file.');
  assert.deepEqual(await click(button('B2', 'Up')), ['POST /api/backlog/requests/9/cancel']);
  assert.deepEqual(await click(button('B3', 'Down')), ['POST /api/backlog/requests/9/cancel']);
  // (3) After a request button, the focus is on the same button of the same item in the new draw.
  const connected = (e) => { while (e && e !== page.document.body) e = e.parent; return e === page.document.body; };
  await click(button('B4', 'Up'));
  assert.ok(connected(page.document.activeElement), 'the focus is on an element of the page');
  assert.equal(page.document.activeElement, button('B4', 'Up'));
  await click(button('B2', 'Remove'));
  assert.equal(page.document.activeElement, button('B2', 'Remove'));
  // The button is gone after the draw: the focus goes to the row of the item.
  shop.requests = [...shop.requests, { id: 31, kind: 'edit', itemId: 'B3', title: 'x', detail: 'y', state: 'open' }]; await page.run('load()');
  const cancel = button('B3', 'Cancel: edit requested'); assert.ok(cancel);
  shop.requests = [];
  await click(cancel);
  assert.equal(page.document.activeElement, item('B3').children[0]);
  // (2) Two open forms: each keeps its own text over a draw, and a send closes only its own form.
  const formOf = (k) => page.byId.main.querySelectorAll('form.req').find((f) => f.getAttribute('data-k') === k);
  const type = (form, title, detail) => { const [t, x] = [form.querySelector('input'), form.querySelector('textarea')]; t.value = title; for (const fn of t.listeners.input) fn({ target: t }); x.value = detail; for (const fn of x.listeners.input) fn({ target: x }); };
  const editKey = `edit|Shop|docs/backlog.md|B1`; const addKey = 'add|Shop';
  await click(button('B1', 'Edit'));
  type(formOf(editKey), 'First title', 'First text.');
  const add = [...page.byId.main.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Add an item');
  await click(add);
  type(formOf(addKey), 'Second title', 'Second text.');
  page.run('draw()');
  assert.deepEqual([formOf(editKey).querySelector('input').value, formOf(editKey).querySelector('textarea').value], ['First title', 'First text.']);
  assert.deepEqual([formOf(addKey).querySelector('input').value, formOf(addKey).querySelector('textarea').value], ['Second title', 'Second text.']);
  page.posts.length = 0; for (const fn of formOf(addKey).listeners.submit) await fn({ preventDefault() {} }); await settle();
  assert.deepEqual(page.posts, [body({ kind: 'add', title: 'Second title', detail: 'Second text.' })]);
  assert.equal(formOf(addKey), undefined, 'the sent form closes');
  assert.equal(page.document.activeElement, [...page.byId.main.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Add an item'));
  assert.equal(formOf(editKey).querySelector('input').value, 'First title', 'the other form keeps its text');
  // Close removes the draft: the next "Edit" starts from the text of the file.
  await click([...formOf(editKey).descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Close'));
  assert.equal(formOf(editKey), undefined);
  assert.equal(page.document.activeElement, button('B1', 'Edit'));
  await click(button('B1', 'Edit'));
  assert.equal(formOf(editKey).querySelector('input').value, 'Item B1');
  await click([...formOf(editKey).descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Close'));
  shop.requests = [{ id: 30, kind: 'add', title: 'New', detail: '', state: 'open' }];
  await page.run('load()');
  // A request row that is gone after the draw: the focus goes to "Add an item".
  const cancelAdd = button('new', 'Cancel: add requested'); shop.requests = [];
  await click(cancelAdd);
  assert.equal(page.document.activeElement, [...page.byId.main.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Add an item'));
  assert.doesNotMatch(page.byId.totals.textContent, /fault/);
  // A send that the server refuses: the form stays open with its text, and the focus goes back into it.
  await click(button('B2', 'Edit')); const editB2 = formOf('edit|Shop|docs/backlog.md|B2');
  type(editB2, 'Refused title', 'x'); editB2.querySelector('input').focus(); status = 409;
  for (const fn of editB2.listeners.submit) await fn({ preventDefault() {} }); await settle();
  assert.match(page.byId.totals.textContent, /was not kept/);
  assert.equal(page.document.activeElement, formOf('edit|Shop|docs/backlog.md|B2').querySelector('input'));
  assert.equal(page.document.activeElement.value, 'Refused title');
});

// The order that a session makes: it applies each open move request to the file order, oldest first (spec section 1).
function applyMoves(file, moves) {
  const order = [...file];
  for (const m of moves) { order.splice(order.indexOf(m.itemId), 1); if (m.beforeId) order.splice(order.indexOf(m.beforeId), 0, m.itemId); else order.push(m.itemId); }
  return order;
}
const random = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
// The ids of the backlog rows as the page draws them, top to bottom, and a click on "Up" or "Down" of one row.
const shownIds = (page) => [...page.byId.main.descendants()].filter((e) => e.tagName === 'DETAILS' && /^B\d+$/.test(e.children[0]?.children[0]?.textContent || '')).map((e) => e.children[0].children[0].textContent);
const movedIds = (page) => [...page.byId.main.descendants()].filter((e) => e.tagName === 'SUMMARY' && /^B\d+$/.test(e.children[0]?.textContent || '') && e.textContent.includes('moved, not in the file yet')).map((e) => e.children[0].textContent);
const resetButton = (page) => [...page.byId.main.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Reset order');
async function clickReset(page) {
  const b = resetButton(page); page.posts.length = 0; for (const fn of b.listeners.click) await fn({ type: 'click', target: b });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}
async function clickMove(page, id, label) {
  const row = [...page.byId.main.descendants()].find((e) => e.tagName === 'DETAILS' && e.children[0]?.children[0]?.textContent === id);
  const b = [...row.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === label);
  page.posts.length = 0; for (const fn of b.listeners.click) await fn({ type: 'click', target: b });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  return b.getAttribute('aria-disabled') === 'true';
}

test('PAGE-1 (B17) a click on Up or Down moves only its row, by one place; the page draws the rows in the requested order', async () => {
  const state = { ...fixture(), version: 'v1' };
  const shop = state.projects.find((x) => x.name === 'Shop'); const file = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'];
  shop.requestFile = 'docs/backlog.md';
  shop.upNext = file.map((id) => ({ id, title: `Item ${id}`, detail: 'Text.', source: 'docs/backlog.md' }));
  // A fake server: a move request replaces the open move request of its item; a cancel closes one.
  let nextId = 1;
  const onPost = (url, body) => {
    const c = /^\/api\/backlog\/requests\/(\d+)\/cancel$/.exec(url);
    if (c) { const i = shop.requests.findIndex((r) => r.id === Number(c[1])); if (i < 0) return 404; shop.requests.splice(i, 1); return 204; }
    const b = JSON.parse(body); assert.equal(b.kind, 'move');
    assert.ok(b.itemId !== b.beforeId && file.includes(b.itemId) && (b.beforeId === undefined || file.includes(b.beforeId)), body);
    shop.requests = shop.requests.filter((r) => r.itemId !== b.itemId);
    shop.requests.push({ id: nextId++, kind: 'move', itemId: b.itemId, beforeId: b.beforeId ?? null, state: 'open' }); return 204;
  };
  let clicks = 0;
  for (const [seed, more, n] of [[1, false, 80], [2, false, 80], [3, false, 80], [4, true, 60]]) {
    shop.requests = []; shop.upNextMore = more;
    const page = await openPage(state, onPost); page.run("select('Shop')"); const rnd = random(seed);
    assert.deepEqual(shownIds(page), file);
    for (let k = 0; k < n; k++) {
      const before = shownIds(page); const at = Math.floor(rnd() * before.length); const step = rnd() < 0.5 ? -1 : 1;
      const off = await clickMove(page, before[at], step < 0 ? 'Up' : 'Down'); clicks++;
      const after = shownIds(page); const where = `seed ${seed}, click ${k}: ${step < 0 ? 'Up' : 'Down'} on ${before[at]} of ${before.join(' ')}`;
      // An off button is only on the first row (Up) or on the last row (Down), and it sends nothing.
      assert.equal(off, step < 0 ? at === 0 : at === before.length - 1, where);
      const want = [...before]; if (!off) [want[at], want[at + step]] = [want[at + step], want[at]];
      assert.deepEqual(after, want, where);
      if (off) assert.deepEqual(page.posts, [], where);
      // The rows show the order that the session makes from the open requests; each moved row has its label.
      assert.deepEqual(after, applyMoves(file, shop.requests), where);
      // A row has the label "moved" exactly when its place on the page is not its place in the file.
      assert.deepEqual(movedIds(page), after.filter((id, i) => file[i] !== id), where);
      assert.equal(!!resetButton(page), after.join() !== file.join(), where);
      // With more items in the file than on the page, no request puts an item at the end of the file.
      if (more) assert.ok(shop.requests.every((r) => r.beforeId), where);
    }
    assert.doesNotMatch(page.byId.totals.textContent, /fault/);
  }
  assert.ok(clicks >= 200);
});

test('PAGE-1 (B17) the order on the page is the order that bin/control requests gives to a session', async () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'docs/backlog.md': `# Backlog\n\n${[1, 2, 3, 4, 5, 6].map((i) => `- **B${i}. Item ${i}.** Text ${i}.\n`).join('')}` });
  assert.deepEqual(scan({ ci: false }).errors, []);
  const db = openDb();
  // The real write of the server (src/requests.mjs) in its transaction.
  const onPost = (url, body) => {
    const now = new Date().toISOString(); const c = /^\/api\/backlog\/requests\/(\d+)\/cancel$/.exec(url);
    if (c) return cancelRequest(db, Number(c[1]), now);
    db.exec('begin immediate'); try { return saveRequest(db, checkBody(body), now); } finally { db.exec('commit'); }
  };
  const page = await openPage(() => ({ ...buildState(db, thresholds()), version: 'v1' }), onPost); page.run("select('Shop')");
  const file = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6']; const rnd = random(7);
  for (let k = 0; k < 40; k++) {
    const before = shownIds(page); await clickMove(page, before[Math.floor(rnd() * 6)], rnd() < 0.5 ? 'Up' : 'Down');
    assert.deepEqual(shownIds(page), applyMoves(file, openRequests(db, p).filter((r) => r.kind === 'move')), `click ${k}`);
  }
  assert.ok(openRequests(db, p).length > 0, 'the clicks left open move requests');
  // "Reset order" cancels each open move request in the store: the file order, no label and no "Reset order".
  if (!resetButton(page)) await clickMove(page, 'B6', 'Up');
  await clickReset(page);
  assert.deepEqual(openRequests(db, p).filter((r) => r.kind === 'move'), []);
  assert.deepEqual(shownIds(page), file); assert.deepEqual(movedIds(page), []); assert.equal(resetButton(page), undefined);
});

test('PAGE-1 (B17) the label "moved" is on each row away from its place in the file and on no other row; "Reset order" cancels each move', async () => {
  const state = { ...fixture(), version: 'v1' };
  const shop = state.projects.find((x) => x.name === 'Shop'); const file = ['B1', 'B2', 'B3', 'B4', 'B5'];
  shop.requestFile = 'docs/backlog.md'; shop.upNextMore = false;
  shop.upNext = file.map((id) => ({ id, title: `Item ${id}`, detail: 'Text.', source: 'docs/backlog.md' }));
  // A request that changes nothing (B2 before B3) moves no row: no label and no "Reset order".
  shop.requests = [{ id: 1, kind: 'move', itemId: 'B2', beforeId: 'B3', state: 'open' }, { id: 2, kind: 'edit', itemId: 'B2', title: 'x', detail: 'y', state: 'open' }];
  const onPost = (url) => { const c = /\/requests\/(\d+)\/cancel$/.exec(url); const i = shop.requests.findIndex((r) => r.id === Number(c?.[1])); if (i < 0) return 404; shop.requests.splice(i, 1); return 204; };
  const page = await openPage(state, onPost); page.run("select('Shop')");
  assert.deepEqual(shownIds(page), file); assert.deepEqual(movedIds(page), []); assert.equal(resetButton(page), undefined);
  // B5 two places up: B1 B2 B5 B3 B4. B5, B3 and B4 are away from their places; B1 and B2 are not.
  shop.requests.push({ id: 3, kind: 'move', itemId: 'B5', beforeId: 'B3', state: 'open' }, { id: 4, kind: 'remove', itemId: 'B4', state: 'open' }); await page.run('load()');
  assert.deepEqual(shownIds(page), ['B1', 'B2', 'B5', 'B3', 'B4']); assert.deepEqual(movedIds(page), ['B5', 'B3', 'B4']);
  // "Reset order" cancels each open move request, also the one that changes nothing, and no other request.
  await clickReset(page);
  assert.deepEqual(page.posts, ['POST /api/backlog/requests/1/cancel', 'POST /api/backlog/requests/3/cancel']);
  assert.deepEqual(shop.requests.map((r) => r.id), [2, 4]);
  assert.deepEqual(shownIds(page), file); assert.deepEqual(movedIds(page), []); assert.equal(resetButton(page), undefined);
  // The button is gone after the draw: the focus goes to "Add an item".
  assert.equal(page.document.activeElement, [...page.byId.main.descendants()].find((e) => e.tagName === 'BUTTON' && e.textContent === 'Add an item'));
  assert.doesNotMatch(page.byId.totals.textContent, /fault/);
});
