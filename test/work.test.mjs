// Work in progress of a main session: its pull requests, its background commands, and a claim of a finding.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { machine, repo, write, sh, dump, SECRET } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { thresholds, REPO } from '../src/paths.mjs';
import { encoded } from '../src/context.mjs';
import { buildState } from '../src/view.mjs';

const line = (o) => `${JSON.stringify(o)}\n`;
const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
// A fake `gh`: it prints gh-prs.json of the data folder for `pr list` and gh-runs.json for `api` (the runs, as the jq filter gives them).
function fakeGh(dirs, prs, runs) {
  fs.mkdirSync(dirs.data, { recursive: true });
  write(path.join(dirs.root, 'gh-prs.json'), JSON.stringify(prs)); write(path.join(dirs.root, 'gh-runs.json'), JSON.stringify(runs));
  const bin = path.join(dirs.root, 'fake-gh');
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = pr ]; then exec cat "${dirs.root}/gh-prs.json"; fi\nif [ "$1" = api ]; then exec cat "${dirs.root}/gh-runs.json"; fi\nif [ "$1" = issue ]; then echo "[]"; exit; fi\necho '{"jobs":[]}'\n`, { mode: 0o755 });
  process.env.CONTROL_GH_BIN = bin;
}
function project(dirs) {
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', '.github/workflows/gates.yml': 'name: gates\n' });
  sh(p, 'git', 'remote', 'add', 'origin', 'https://github.com/Owner/Shop.git');
  return p;
}
const use = (id, name, input, at) => ({ type: 'assistant', sessionId: 's1', entrypoint: 'cli', timestamp: at, uuid: `u-${id}`,
  message: { id: `m-${id}`, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id, name, input }] } });
const hook = (dirs, input) => execFileSync(path.join(REPO, 'hooks', 'report.sh'), { input: JSON.stringify(input), env: { ...process.env, CONTROL_DATA_DIR: dirs.data, CLAUDE_PROJECT_DIR: input.dir || '' } });

test('WORK-1 a main session shows its pull request with its stage, its open background commands as a count, and each subagent with names and numbers only', () => {
  const dirs = machine(); const p = project(dirs);
  fakeGh(dirs, [{ number: 7, headRefName: 'fix/scan', state: 'OPEN', isDraft: false, title: 'Fix the   image scan', headRefOid: 'a'.repeat(40), createdAt: iso(20), updatedAt: iso(1), mergedAt: null,
    comments: [{ author: { login: 'Owner' }, body: `review verdict about ${SECRET}` }, { author: { login: 'render[bot]' }, body: 'preview' }, { author: { login: 'github-actions' }, body: 'x' }] }],
  [{ databaseId: 1, headBranch: 'fix/scan', workflowName: 'gates', status: 'in_progress', conclusion: '', event: 'pull_request', headSha: 'a'.repeat(40), createdAt: iso(4), updatedAt: iso(0), headRepoId: 1, repoId: 1 }]);
  const file = path.join(dirs.claude, 'projects', encoded(p), 's1.jsonl');
  write(file, line({ ...use('toolu_wait1', 'Bash', { command: `gh pr checks 7 --watch # ${SECRET}`, description: `Wait for ${SECRET}`, run_in_background: true }, iso(6)), cwd: p })
    + line(use('toolu_wait2', 'Bash', { command: 'sleep 1', description: 'x', run_in_background: true }, iso(5)))
    + line(use('toolu_wait3', 'Bash', { command: 'sleep 2', description: 'x', run_in_background: true }, iso(5)))
    + line(use('toolu_agent', 'Agent', { prompt: SECRET, run_in_background: true }, iso(5))) // a subagent is not a background command
    + line(use('toolu_short', 'Bash', { command: 'ls', description: 'x' }, iso(5)))
    + line({ type: 'pr-link', sessionId: 's1', prNumber: 7, prUrl: 'https://github.com/Owner/Shop/pull/7', prRepository: 'Owner/Shop', timestamp: iso(5) })
    + line({ type: 'queue-operation', operation: 'enqueue', sessionId: 's1', timestamp: iso(4), content: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_wait2</tool-use-id>\n<status>completed</status>\n<summary>${SECRET}</summary>\n</task-notification>` })
    + line({ type: 'attachment', sessionId: 's1', timestamp: iso(4), attachment: { type: 'queued_command', prompt: `<task-notification>\n<task-id>b2</task-id>\n<tool-use-id>toolu_wait3</tool-use-id>\n<status>completed</status>\n<summary>${SECRET}</summary>\n</task-notification>` } })
    // A text that only quotes a notification (a file that the session read) ends no command.
    + line({ type: 'user', sessionId: 's1', timestamp: iso(3), message: { role: 'user', content: 'The log says: <task-notification><tool-use-id>toolu_wait1</tool-use-id></task-notification>' } })
    + line(use('toolu_last', 'Read', { file_path: '/x' }, iso(0))));
  // Subagents: Claude Code keeps a transcript and a record for each one below <session>/subagents/. One works, one ended
  // 2 minutes ago and one ended 30 minutes ago. The secret is in the description, in the prompt, in an answer and in a tool call.
  const agent = (id, meta, lines) => { const base = path.join(dirs.claude, 'projects', encoded(p), 's1', 'subagents', `agent-${id}`);
    write(`${base}.meta.json`, JSON.stringify({ description: `Look at ${SECRET}`, toolUseId: 'toolu_agent', ...meta })); write(`${base}.jsonl`, lines.join('')); return `${base}.jsonl`; };
  const turn = (id, at, name) => line({ isSidechain: true, agentId: 'x', type: 'assistant', message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 },
    content: [{ type: 'text', text: SECRET }, { type: 'tool_use', name, input: { command: `grep ${SECRET}`, file_path: `/x/${SECRET}` } }] }, uuid: `u-${id}`, timestamp: at, sessionId: 's1' });
  const ask = (at) => line({ isSidechain: true, type: 'user', message: { role: 'user', content: `find ${SECRET}` }, uuid: 'u0', timestamp: at, sessionId: 's1' });
  const active = agent('a1', { agentType: 'Explore', model: 'claude-opus-5-5' }, [ask(iso(5)), turn('m1', iso(4), 'Grep'), turn('m1', iso(4), 'Read')]);
  agent('a2', { agentType: 'reviewer', model: 'claude-opus-5-5', finished: true }, [ask(iso(9)), turn('m1', iso(2), 'Bash')]);
  agent('a4', { agentType: 'Explore', model: `model ${SECRET}`, finished: true }, [ask(iso(40))]); // no answer yet: the model comes from the record
  agent('a5', { agentType: 'Explore' }, [ask(iso(90)), turn('m1', iso(80), 'Bash')]); // it ended with no mark: not live after one hour
  agent('a3', { agentType: `reviewer of ${SECRET}`, model: SECRET, finished: true, parentAgentId: SECRET }, [ask(iso(40)), turn('m1', iso(30), 'Bash')]);
  // A subagent of a subagent: Claude Code 2.1.330 writes the id of its parent and the depth in its record, in the same folder.
  agent('a6', { agentType: 'Explore', spawnDepth: 2, parentAgentId: 'a1' }, [ask(iso(3)), turn('m1', iso(1), 'Read')]);
  agent('a7', { agentType: 'Explore', spawnDepth: 2, parentAgentId: 'a4' }, [ask(iso(12)), turn('m1', iso(1), 'Read')]); // its parent ended 40 minutes ago
  assert.deepEqual(scan().errors, []);
  const db = openDb();
  const s = db.prepare('select bg_open from sessions').get();
  assert.deepEqual(JSON.parse(s.bg_open).map((b) => b[0]), ['toolu_wait1'], 'one command is still active; the ended one and the short one are not counted');
  assert.deepEqual({ ...db.prepare('select repo, number from session_prs').get() }, { repo: 'Owner/Shop', number: 7 });
  assert.deepEqual({ ...db.prepare('select number, branch, state, comments, title from prs').get() }, { number: 7, branch: 'fix/scan', state: 'OPEN', comments: 1, title: 'Fix the image scan' }, 'one comment by a person; the two of bots do not count; the title is kept');
  assert.ok(!dump(db).includes(SECRET), 'no command, no description, no summary of a notification and no text of a review comment is in the store');
  const card = buildState(db, thresholds()).projects[0].sessions[0];
  assert.equal(card.background.length, 1); assert.equal(card.subagents, 3, 'a live subagent of a subagent counts too');
  assert.deepEqual(card.agents.map((a) => [a.id, a.type, a.live, a.toolCalls, a.lastTool, a.tokens, a.model, a.session]), [['a1', 'Explore', true, 2, 'Read', 16, 'claude-opus-5-5', 's1'], ['a2', 'reviewer', false, 1, 'Bash', 16, 'claude-opus-5-5', 's1'], ['a7', 'Explore', true, 1, 'Read', 16, 'claude-opus-5-5', 's1']],
    'the one that works and the one that ended 2 minutes ago are on the page; one answer in two lines counts one time; the one of 30 minutes ago is gone; a child whose parent is not on the page is at the top');
  assert.deepEqual(card.agents.map((a) => [a.id, a.children.map((c) => [c.id, c.children.length])]), [['a1', [['a6', 0]]], ['a2', []], ['a7', []]], 'a subagent of a live subagent is in its children, not in the top list');
  assert.deepEqual(db.prepare('select id, parent_id from subagents where parent_id is not null').all().map((r) => [r.id, r.parent_id]).sort(), [['a6', 'a1'], ['a7', 'a4']],
    'a parent id is kept only when the transcript of that parent is in the folder');
  assert.deepEqual({ ...db.prepare("select type, model from subagents where id = 'a3'").get() }, { type: null, model: 'claude-opus-5-5' }, 'a type or a model that is not one word is not kept');
  // The next scan reads only the new lines, and the end mark of the record ends the subagent.
  fs.appendFileSync(active, turn('m2', iso(0), 'Bash')); fs.writeFileSync(active.replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'Explore', finished: true }));
  assert.deepEqual(scan().errors, []);
  assert.deepEqual({ ...db.prepare("select tokens, tool_calls, finished from subagents where id = 'a1'").get() }, { tokens: 32, tool_calls: 3, finished: 1 });
  assert.equal(db.prepare('select count(*) n from subagents').get().n, 7, 'a row stays while its file is on the disk and is new');
  assert.deepEqual(card.changes.map((c) => [c.number, c.title, c.branch, c.ci, c.reviewed, c.stageIndex, c.done, c.ciMinutes]), [[7, 'Fix the image scan', 'fix/scan', 'running', true, 2, false, 4]]);
  assert.ok(!JSON.stringify(buildState(db, thresholds())).includes(SECRET));
  // The same answer in a second scan, with the end of the last command: the count goes to zero.
  fs.appendFileSync(file, line({ type: 'user', sessionId: 's1', timestamp: iso(0), message: { role: 'user', content: '<task-notification>\n<tool-use-id>toolu_wait1</tool-use-id>\n<status>completed</status>\n</task-notification>' } }));
  db.close(); scan({ ci: false });
  assert.deepEqual(JSON.parse(openDb().prepare('select bg_open from sessions').get().bg_open), []);
});

test('WORK-2 a claim links a finding to the session and the pull request that work on it; the finding still closes by itself', () => {
  const dirs = machine(); const p = project(dirs); const old = 'b'.repeat(40);
  const runs = [{ databaseId: 9, headBranch: 'main', workflowName: 'Image scan', status: 'completed', conclusion: 'failure', event: 'schedule', headSha: old, createdAt: iso(5 * 1440), updatedAt: iso(5 * 1440 - 3), headRepoId: 1, repoId: 1 }];
  fakeGh(dirs, [{ number: 7, headRefName: 'fix/scan', state: 'OPEN', isDraft: false, title: 'x', headRefOid: 'a'.repeat(40), createdAt: iso(20), updatedAt: iso(1), mergedAt: null, comments: [] }], runs);
  write(path.join(dirs.claude, 'projects', encoded(p), 's1.jsonl'), line({ ...use('toolu_1', 'Bash', { command: 'x' }, iso(0)), cwd: p }));
  assert.deepEqual(scan().errors, []);
  let db = openDb();
  const f = { ...db.prepare("select id, title, evidence, fix from findings where category = 'ci'").get() };
  assert.match(f.title, /^Image scan was red on main at its last run \(5 day\(s\) old\)$/, 'the title says that the evidence is old');
  assert.match(f.evidence, /main has more than 50 newer commit\(s\), so no run tested the current commit/);
  assert.match(f.fix, /start Image scan by hand on main/);
  db.close();
  const control = (...args) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.mjs'), ...args], { cwd: control.cwd || p, encoding: 'utf8', env: { ...process.env } });
  // The session works in a worktree of the project, below its root: the claim holds the project, not that folder.
  const wt = path.join(dirs.projects, '.worktrees', 'Shop', 'fix'); sh(p, 'git', 'worktree', 'add', '-q', '-b', 'fix/scan', wt); fs.mkdirSync(path.join(wt, SECRET)); scan({ ci: false });
  control.cwd = dirs.root; assert.throws(() => control('claim', `F-${f.id}`), (e) => e.status === 1 && /in the folder of a project/.test(e.stdout), 'a folder that is no project is refused');
  control.cwd = path.join(wt, SECRET);
  assert.match(control('claim', `F-${f.id}`, '--pr', '7'), /Claimed F-\d+: Image scan was red/);
  assert.throws(() => control('claim', 'F-99999'), (e) => e.status === 1 && /No finding F-99999/.test(e.stdout));
  hook(dirs, { hook_event_name: 'PostToolUse', session_id: 's1', dir: p, tool_name: 'Bash' }); // the Bash call that ran the claim
  hook(dirs, { hook_event_name: 'PostToolUse', session_id: 'other', dir: path.join(dirs.projects, 'Elsewhere'), tool_name: 'Bash' });
  assert.deepEqual(scan().errors, []);
  db = openDb();
  let row = buildState(db, thresholds()).findings.find((x) => x.id === `F-${f.id}`);
  assert.deepEqual([row.claim.session, row.claim.sessionKind, row.claim.pr, row.claim.change.number, row.claim.change.ci, row.claim.change.stageIndex], ['s1', 'main', 7, 7, 'pending', 2], 'a project with CI and no run yet is not past the CI stage');
  assert.deepEqual({ ...db.prepare('select root, pr from claims').get() }, { root: p, pr: 7 }); assert.ok(!dump(db).includes(SECRET));
  db.close();
  // A new run on main is green: the finding closes with no action in the control plane.
  runs.unshift({ databaseId: 10, headBranch: 'main', workflowName: 'Image scan', status: 'completed', conclusion: 'success', event: 'workflow_dispatch', headSha: 'c'.repeat(40), createdAt: iso(1), updatedAt: iso(0), headRepoId: 1, repoId: 1 });
  fakeGh(dirs, [], runs); db = openDb(); db.prepare("delete from meta where key like 'ci:%'").run(); db.close();
  scan(); db = openDb();
  assert.ok(db.prepare('select closed_at from findings where id = ?').get(f.id).closed_at);
  assert.ok(!buildState(db, thresholds()).findings.some((x) => x.id === `F-${f.id}`));
  assert.equal(db.prepare('select count(*) n from claims').get().n, 0, 'the claim goes with the finding');
  db.close(); assert.throws(() => control('claim', `F-${f.id}`), (e) => /is closed/.test(e.stdout));
});

test('WORK-11 a claim works in a worktree whose folder has another name and that no scan saw yet, and takes a list of finding ids', () => {
  const dirs = machine(); const p = project(dirs); fakeGh(dirs, [], []);
  assert.deepEqual(scan({ ci: false }).errors, []);
  let db = openDb(); const add = db.prepare("insert into findings (key, project, category, severity, title, evidence, fix, first_seen, last_seen) values (?, ?, 'repo', 'cleanup', ?, '', '', ?, ?)");
  const [a, b] = ['one', 'two'].map((k) => Number(add.run(`test:${k}`, p, `Finding ${k}`, iso(1), iso(1)).lastInsertRowid)); db.close();
  // The folder name is not "Shop", and the scan has not seen this worktree: only git knows that it belongs to the project.
  const wt = path.join(dirs.root, 'elsewhere', 'runner-B7-x'); sh(p, 'git', 'worktree', 'add', '-q', '-b', 'fix/two', wt);
  const control = (...args) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.mjs'), ...args], { cwd: wt, encoding: 'utf8', env: { ...process.env } });
  const out = control('claim', `F-${a}`, `F-${b}`, '--pr', '12');
  assert.match(out, new RegExp(`Claimed F-${a}: Finding one \\(pull request 12\\)`)); assert.match(out, new RegExp(`Claimed F-${b}: Finding two`));
  db = openDb();
  assert.deepEqual(db.prepare('select finding_id, root, pr from claims order by finding_id').all().map((r) => ({ ...r })), [{ finding_id: a, root: p, pr: 12 }, { finding_id: b, root: p, pr: 12 }], 'each claim holds the project, not the worktree');
  db.prepare('delete from claims').run(); db.close();
  // An id that does not exist: a clear fault, no row for it, and the good id of the same list is still claimed.
  assert.throws(() => control('claim', 'F-99999', `F-${b}`), (e) => e.status === 1 && /No finding F-99999/.test(e.stdout) && new RegExp(`Claimed F-${b}`).test(e.stdout));
  db = openDb(); assert.deepEqual(db.prepare('select finding_id from claims').all().map((r) => r.finding_id), [b]); db.close();
  assert.throws(() => control('claim', '--pr', '12'), (e) => e.status === 1 && /Use: bin\/control claim F-12 \[F-13/.test(e.stdout), 'no id is a fault');
});

test('WORK-3 a subagent of a runner session is on the card of its workstream, also when the runner gives its folder in another letter case', () => {
  const dirs = machine(); const p = project(dirs); fs.mkdirSync(dirs.data, { recursive: true });
  const wt = path.join(dirs.projects, '.worktrees', 'Shop', 'runner-38-address'); sh(p, 'git', 'worktree', 'add', '-q', '--detach', wt);
  write(path.join(p, '.runner', 'queue.md'), '# Runner queue\n\n## [blocked] 38-address: Check the address\nDone when: the test passes.\n');
  write(path.join(p, '.runner', 'sessions', 'run-2026-11-28-10-00-001-38-address.json'), JSON.stringify({ item: '38-address', title: 'Check the address', run: 1, pid: 999999999, model: 'opus', worktree: wt,
    start: iso(60), end: iso(1), stage: 'blocked', result: 'blocked', branch: 'feature/38-address', commits: 2, pushed: false }));
  const given = path.join(dirs.projects, '.worktrees', 'shop', 'runner-38-address'); // the same folder, as the runner names it
  fs.appendFileSync(path.join(dirs.data, 'events.jsonl'), line({ at: iso(5), event: 'SessionStart', session_id: 'r1', dir: given }) + line({ at: iso(4), event: 'PostToolUse', session_id: 'r1', dir: given, tool: 'Bash' }));
  const base = path.join(dirs.claude, 'projects', encoded(given), 'r1', 'subagents', 'agent-k1');
  write(`${base}.meta.json`, JSON.stringify({ agentType: 'reviewer', description: SECRET }));
  write(`${base}.jsonl`, line({ type: 'user', message: { role: 'user', content: SECRET }, timestamp: iso(3) }));
  assert.deepEqual(scan().errors, []);
  const db = openDb();
  assert.deepEqual({ ...db.prepare("select kind, cwd from sessions where id = 'r1'").get() }, { kind: 'runner', cwd: wt }, 'the root of the session is the worktree as git names it');
  const state = buildState(db, thresholds()); const card = state.projects[0].workstreams.find((w) => w.item === '38-address');
  assert.deepEqual(card.agents.map((a) => [a.id, a.type, a.live]), [['k1', 'reviewer', true]]);
  assert.ok(!JSON.stringify(state).includes(SECRET) && !dump(db).includes(SECRET));
});

test('WORK-12 a [ci] item and a [held] item are in the store and on their cards, and neither makes "waits for your merge"; a [waiting] item beside them still does', () => {
  const dirs = machine(); const p = project(dirs); fakeGh(dirs, [], []);
  const items = [['60-ci', 'At CI'], ['61-held', 'Kept open'], ['62-due', 'A change to merge']];
  const rec = (item, result) => write(path.join(p, '.runner', 'sessions', `run-${item}.json`), JSON.stringify({ item, title: item, run: 1, pid: 999999999, model: 'opus',
    worktree: path.join(dirs.projects, '.worktrees', 'Shop', `runner-${item}`), start: iso(60), end: iso(1), stage: result, result, branch: `feature/${item}`, commits: 1, pushed: true }));
  const queue = (marks) => write(path.join(p, '.runner', 'queue.md'), items.map(([id, title], i) => `## [${marks[i]}] ${id}: ${title}\nDone when: x.\n`).join('\n'));
  // The store first holds the three items as [waiting]: each one makes the finding, so the absence below is not an empty table.
  queue(['waiting', 'waiting', 'waiting']); for (const [id] of items) rec(id, 'waiting');
  let db = openDb();
  for (const [n, [id]] of items.entries()) db.prepare("insert into prs (project, number, branch, state, draft, comments, title, updated_at) values (?, ?, ?, 'OPEN', 0, 0, ?, ?)").run(p, 70 + n, `feature/${id}`, `feat: ${id}`, iso(1));
  db.close();
  assert.deepEqual(scan({ ci: false }).errors, []);
  const merge = () => openDb().prepare("select title from findings where closed_at is null and title like '%waits for your merge' order by title").all().map((r) => r.title);
  assert.deepEqual(merge(), items.map(([id]) => `Runner item ${id} waits for your merge`));
  // The runner sets the marks [ci] and [held]. The pull request of the held item is no draft and has no "not for merge": only the mark holds it.
  queue(['ci', 'held', 'waiting']); rec('60-ci', 'ci'); rec('61-held', 'held');
  assert.deepEqual(scan({ ci: false }).errors, []);
  db = openDb();
  assert.deepEqual(db.prepare('select id, status from queue_items where project = ? order by id').all(p).map((r) => [r.id, r.status]), [['60-ci', 'ci'], ['61-held', 'held'], ['62-due', 'waiting']]);
  assert.deepEqual(merge(), ['Runner item 62-due waits for your merge']);
  const cards = Object.fromEntries(buildState(db, thresholds()).projects[0].workstreams.map((w) => [w.item, w]));
  assert.deepEqual(['60-ci', '61-held', '62-due'].map((i) => [cards[i]?.stage, cards[i]?.waiting, cards[i]?.held, cards[i]?.atCi]),
    [['ci', false, null, { pr: 70 }], ['ci', false, { pr: 71, draft: false, mark: true }, null], ['merged', true, null, null]]);
});
