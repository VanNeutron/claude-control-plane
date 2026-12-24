// The scan with a machine made for the test: no network, no real session, no real project.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { machine, repo, write, sh, snapshot, dump, SECRET, fakeGhRest, restRun } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { buildState } from '../src/view.mjs';
import { dbPath, eventsPath, REPO, thresholds } from '../src/paths.mjs';
import { encoded } from '../src/context.mjs';
import { parseBacklog } from '../src/backlog.mjs';
import { findProjects } from '../src/git.mjs';

const run = () => { const r = scan({ ci: false }); assert.deepEqual(r.errors, []); return openDb(); };
// Claude Code gives the folder where the session started in CLAUDE_PROJECT_DIR, and the folder of the moment as "cwd" in the input.
const hook = (dirs, input) => execFileSync(path.join(REPO, 'hooks', 'report.sh'), { input: JSON.stringify(input), env: { ...process.env, CONTROL_DATA_DIR: dirs.data, CLAUDE_PROJECT_DIR: input.dir || '' } });
// The status line of Claude Code gives its JSON to the helper of the limits.
const statusLine = (dirs, input) => execFileSync(path.join(REPO, 'hooks', 'limits.sh'), { input: JSON.stringify(input), env: { ...process.env, CONTROL_DATA_DIR: dirs.data } });
const line = (o) => `${JSON.stringify(o)}\n`;
const plain = (rows) => JSON.parse(JSON.stringify(rows));
const assistant = (id, extra = {}) => ({ type: 'assistant', sessionId: 's1', cwd: extra.cwd, entrypoint: 'cli', timestamp: extra.at || '2026-11-28T10:00:00.000Z', uuid: `u-${id}`,
  message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 },
    content: extra.content || [{ type: 'text', text: `the answer mentions ${SECRET}` }] } });
// A transcript of session s1 in the folder of a project, with the secret in each place where a real one has text.
function transcript(dirs, project, extraLines = '') {
  const file = path.join(dirs.claude, 'projects', encoded(project), 's1.jsonl');
  write(file, line({ type: 'user', sessionId: 's1', cwd: project, entrypoint: 'cli', timestamp: '2026-11-28T09:59:00.000Z', message: { role: 'user', content: `prompt with ${SECRET}` } })
    + line(assistant('m1', { cwd: project }))
    + line(assistant('m1', { cwd: project, content: [{ type: 'tool_use', name: 'Edit', input: { file_path: `/x/${SECRET}.py`, old_string: SECRET } }] }))
    + line(assistant('m2', { cwd: project, at: '2026-11-28T10:05:00.000Z', content: [{ type: 'tool_use', name: 'Bash', input: { command: `grep ${SECRET} /data/${SECRET}.csv`, description: `find ${SECRET}` } }] }))
    + line({ type: 'system', subtype: 'compact_boundary', sessionId: 's1', timestamp: '2026-11-28T10:06:00.000Z', compactMetadata: { note: SECRET } })
    + line({ type: 'last-prompt', sessionId: 's1', lastPrompt: SECRET }) + extraLines);
  return file;
}
// The files of a runner with one ended session that blocked, and the secret in its question and its activity.
function runnerState(project, over = {}) {
  write(path.join(project, '.gitignore'), '.runner/\n');
  write(path.join(project, '.runner', 'status.json'), JSON.stringify({ state: 'stopped', reason: 'each remaining item is blocked', runs: 1, at: '2026-11-28 10:10' }));
  write(path.join(project, '.runner', 'queue.md'), '# Runner queue\n\n## [blocked] 38-address: Check the address\nDone when: the test passes.\nBacklog: B1 in docs/backlog.md.\n');
  write(path.join(project, '.runner', 'BLOCKED.md'), `## 38-address: Check the address\nWhich customer, ${SECRET}?\n`);
  write(path.join(project, '.runner', 'sessions', 'run-2026-11-28-10-00-001-38-address.json'), JSON.stringify({ item: '38-address', title: 'Check the address', backlog: 'B1 in docs/backlog.md.',
    run: 1, pid: 999999999, model: 'opus', worktree: path.join(project, '..', '.worktrees', path.basename(project), 'runner-38-address'), start: new Date(Date.now() - 3600000).toISOString(),
    end: new Date().toISOString(), stage: 'blocked', result: 'blocked', branch: 'feature/38-address', commits: 2, pushed: false, peakRssGb: 1.4,
    activity: `Bash: grep ${SECRET}`, blocker: `Which customer, ${SECRET}?`, ...over }));
}

// A database of Hermes with the secret in each place that docs/specs/hermes-source.md, section 4, names, and in each
// other text column that the scan does not read: a chat (h1), its subagent (h2), and a chat whose one-word fields hold sentences (h3).
function hermesState(dirs, project) {
  const root = path.join(dirs.root, 'hermes'); process.env.CONTROL_HERMES_DIR = root; fs.mkdirSync(path.join(root, 'memories'), { recursive: true });
  // The files of Hermes count with the switch in the config: the secret is in the text of each one. The memory is above its limit, so it has a finding.
  fs.writeFileSync(process.env.CONTROL_LOCAL_CONFIG, JSON.stringify({ neverOpen: ['reference'], hermes: true }));
  for (const f of ['MEMORY.md', 'USER.md']) write(path.join(root, 'memories', f), `memory of ${SECRET} and \`~/.hermes/${SECRET}\`\n§\n${'x'.repeat(2300)}\n`);
  write(path.join(root, 'config.yaml'), `api_key: ${SECRET}\nmemory:\n  memory_char_limit: 2000 # ${SECRET}\n  user_char_limit: ${SECRET}\n`);
  for (const f of [path.join(root, 'SOUL.md'), path.join(root, 'skills', 'mine', 'SKILL.md'), path.join(project, 'AGENTS.md'), path.join(project, 'docs', 'HANDOVER.md')]) write(f, `---\nname: ${SECRET}\n---\n${SECRET}\n`);
  const h = new DatabaseSync(path.join(root, 'state.db')); const t = Date.now() / 1000; const s = `text with ${SECRET}`;
  h.exec(`pragma journal_mode = wal; create table system_prompts (hash text, content text); create table state_meta (key text, value text);
    create table sessions (id text primary key, source text, parent_session_id text, model text, model_config text, system_prompt text, title text, display_name text, user_id text, chat_id text, session_key text, origin_json text,
      last_activity_description text, end_reason text, git_branch text, git_repo_root text, handoff_error text, tool_names text, started_at real, ended_at real, tool_call_count int, input_tokens int, output_tokens int, cache_read_tokens int, cache_write_tokens int, cwd text);
    create table messages (id integer primary key, session_id text, role text, content text, api_content text, reasoning text, reasoning_content text, reasoning_details text, tool_calls text, tool_call_id text, tool_name text, display_metadata text, timestamp real, active int default 1)`);
  h.prepare('insert into system_prompts values (?, ?)').run('x', s); h.prepare('insert into state_meta values (?, ?)').run('question', s);
  const session = h.prepare(`insert into sessions values (?, ?, ?, ?, ?, ${Array(13).fill('?').join(', ')}, ?, null, 1, 2, 3, 4, 5, ?)`);
  const conf = JSON.stringify({ note: s, _delegate_from: s, goal: s, _usage_anchor: { prompt_tokens: 40, text: s }, _context_route: { context_length: 100, model: s } });
  const deep = path.join(project, 'fixtures', SECRET);
  session.run('h1', 'telegram', null, 'claude-opus-5-5', conf, ...Array(13).fill(s), t - 60, deep);
  session.run('h2', 'subagent', 'h1', 'claude-opus-5-5', conf, ...Array(13).fill(s), t - 50, deep);
  session.run('h3', s, s, s, JSON.stringify({ _usage_anchor: { prompt_tokens: s }, _context_route: { context_length: s } }), ...Array(13).fill(s), t - 60, path.join(dirs.root, SECRET));
  session.run(`h4 ${SECRET}`, 'local', null, 'm', '{}', ...Array(13).fill(s), t - 60, deep); // an id that is not one word: no row
  const message = h.prepare('insert into messages (session_id, role, content, api_content, reasoning, reasoning_content, reasoning_details, tool_calls, tool_call_id, tool_name, display_metadata, timestamp) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const call = (id, name) => ({ id, call_id: id, type: 'function', note: s, function: { name, arguments: JSON.stringify({ command: s, goal: s, content: s, question: s }) } });
  for (const id of ['h1', 'h2', 'h3']) {
    message.run(id, 'user', s, s, null, null, null, null, null, null, s, t - 40);
    message.run(id, 'assistant', s, s, s, s, s, JSON.stringify([call(s, id === 'h3' ? s : 'read_file'), call('c2', id === 'h1' ? 'clarify' : id === 'h2' ? 'memory' : s)]), null, null, s, t - 30);
    message.run(id, 'tool', s, s, null, null, null, null, s, s, s, t - 20);
  }
  h.close();
  // A Kanban board: the secret is in the body, the comments, the question of the blocked card (the reason in its run and
  // in its event), the hand-over, the errors and each other text. The title of a card is kept (section 3), so it has none.
  const b = new DatabaseSync(path.join(root, 'kanban.db'));
  b.exec(`pragma journal_mode = wal; create table tasks (id text primary key, title text, body text, assignee text, status text, created_by text, created_at int, started_at int, completed_at int, workspace_path text, branch_name text, tenant text, result text,
      last_failure_error text, current_run_id int, skills text, block_kind text, claim_lock text);
    create table task_comments (id integer primary key, task_id text, author text, body text, created_at int); create table task_attachments (id integer primary key, task_id text, filename text, stored_path text);
    create table task_events (id integer primary key, task_id text, run_id int, kind text, payload text, created_at int);
    create table task_runs (id integer primary key, task_id text, profile text, outcome text, claim_lock text, claim_expires int, worker_pid int, started_at int, ended_at int, summary text, metadata text, error text)`);
  const now = Math.floor(t); const task = b.prepare(`insert into tasks values (${Array(18).fill('?').join(', ')})`);
  const card = (id, status, kind) => task.run(id, `Card ${id.slice(0, 2)}`, s, s, status, s, now - 90, now - 80, status === 'done' ? now : null, deep, `card/${SECRET}`, s, s, s, null, s, kind, s);
  card('k1', 'blocked', 'needs_input'); card('k2', 'done', null); card('k3', 'blocked', s); card(`k4 ${SECRET}`, 'blocked', s);
  b.prepare('insert into task_comments values (null, ?, ?, ?, ?)').run('k1', s, s, now); b.prepare('insert into task_attachments values (null, ?, ?, ?)').run('k1', s, s);
  const runOf = b.prepare(`insert into task_runs values (${Array(12).fill('?').join(', ')})`);
  runOf.run(1, 'k1', s, 'blocked', s, null, null, now - 70, now - 60, `the question: ${s}`, JSON.stringify({ note: s, published_pr: s, worker_session_id: s, head: s, review_outcome: s }), s);
  runOf.run(2, 'k2', s, 'completed', s, null, null, now - 70, now - 60, s, JSON.stringify({ review_outcome: 'approved', published_pr: `https://github.com/Owner/Shop/pull/7?${SECRET}`, files: [s] }), s);
  runOf.run(3, 'k3', s, s, s, null, null, now - 70, now - 60, s, s, s);
  const event = b.prepare('insert into task_events values (null, ?, ?, ?, ?, ?)');
  event.run('k1', 1, 'owner_admitted', JSON.stringify({ session_id: 'h1', db: s, request_id: s }), now); event.run('k1', 1, 'blocked', JSON.stringify({ reason: s, kind: 'needs_input' }), now);
  event.run('k2', 2, 'owner_admitted', JSON.stringify({ session_id: s }), now); event.run('k3', 3, s, s, now);
  b.close();
}

test('SCAN-1 a project, its git state, its runner, its backlog and its session reach the store', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', 'CLAUDE.md': 'a\nb\n', 'docs/backlog.md': '# Backlog\n\n- **B1. Check the address.** The form takes a wrong code. **Next:** a test.\n- **B2. Export.** Text.\n' });
  runnerState(p); sh(p, 'git', 'add', '-A'); sh(p, 'git', 'commit', '-q', '-m', 'state');
  sh(p, 'git', 'switch', '-q', '-c', 'feature/old'); write(path.join(p, 'old.txt'), 'x'); sh(p, 'git', 'add', '-A'); sh(p, 'git', 'commit', '-q', '-m', 'old');
  sh(p, 'git', 'switch', '-q', 'main'); sh(p, 'git', 'merge', '-q', '--no-ff', '-m', 'merge', 'feature/old'); sh(p, 'git', 'branch', 'feature/new');
  write(path.join(p, 'new.txt'), 'x');
  transcript(dirs, p);
  const db = run();
  const proj = db.prepare('select * from projects').get();
  assert.deepEqual([proj.name, proj.head_branch, proj.default_branch, proj.dirty_count], ['Shop', 'main', 'main', 1]);
  assert.deepEqual(db.prepare('select name, merged from branches order by name').all().map((b) => `${b.name}:${b.merged}`), ['feature/new:0', 'feature/old:1', 'main:0'], 'a new branch with no commit of its own is not a merged branch');
  const s = db.prepare('select * from sessions').get();
  assert.deepEqual([s.id, s.project, s.kind, s.model, s.entrypoint, s.compactions], ['s1', p, 'main', 'claude-opus-5-5', 'cli', 1]);
  assert.deepEqual([s.input_tokens, s.output_tokens, s.cache_read_tokens, s.context_tokens], [20, 10, 200, 111], 'an answer in two lines counts one time');
  assert.deepEqual(JSON.parse(s.tool_counts), { Bash: 1, Edit: 1 });
  const w = db.prepare('select * from workstreams').get();
  assert.deepEqual([w.item, w.stage, w.blocked, w.branch, w.commits, w.peak_rss_gb, w.last_tool], ['38-address', 'blocked', 1, 'feature/38-address', 2, 1.4, 'Bash']);
  assert.equal(w.blocker_file, path.join(p, '.runner', 'BLOCKED.md'));
  assert.deepEqual(plain(db.prepare("select id, title, status from backlog_items where source = 'docs/backlog.md' order by position").all()),
    [{ id: 'B1', title: 'Check the address', status: 'open' }, { id: 'B2', title: 'Export', status: 'open' }]);
  assert.deepEqual(plain(db.prepare('select kind, lines from context_files where project = ?').all(p)), [{ kind: 'claude_md', lines: 2 }]);
  assert.equal(db.prepare('select count(*) n from samples').get().n, 1);
  const titles = db.prepare('select title from findings where closed_at is null').all().map((f) => f.title);
  assert.ok(titles.includes('Runner item 38-address waits for a decision'), titles.join(' | '));
  assert.ok(titles.includes('1 merged branch(es) not deleted'));
  assert.equal(fs.statSync(dbPath()).mode & 0o777, 0o600, 'only the owner reads the store');
  assert.equal(fs.statSync(dirs.data).mode & 0o777, 0o700);
});

test('SCAN-2 (A3) no text of a session reaches the store: not a prompt, an answer, a command, a file path or a blocked question', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop'); runnerState(p); transcript(dirs, p);
  // A subagent of the session: the secret is in its description, its type, its prompt, its answer and its tool call.
  const sub = path.join(dirs.claude, 'projects', encoded(p), 's1', 'subagents', 'agent-a1');
  write(`${sub}.meta.json`, JSON.stringify({ agentType: `helper ${SECRET}`, description: SECRET, model: 'claude-opus-5-5' }));
  write(`${sub}.jsonl`, line({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: SECRET } }) + line({ ...assistant('sa1', { at: new Date().toISOString(), content: [{ type: 'text', text: SECRET }, { type: 'tool_use', name: 'Bash', input: { command: SECRET } }, { type: 'tool_use', name: `Bash ${SECRET}`, input: {} }] }), isSidechain: true }));
  fs.mkdirSync(dirs.data, { recursive: true });
  // The folder of the moment is below the project and has the name of a customer.
  const deep = path.join(p, 'fixtures', SECRET); fs.mkdirSync(deep, { recursive: true });
  hook(dirs, { hook_event_name: 'PostToolUse', session_id: 's1', dir: p, cwd: deep, tool_name: 'Bash', permission_mode: 'auto',
    tool_input: { command: `cat ${SECRET}` }, tool_response: { stdout: SECRET }, prompt: SECRET, last_assistant_message: SECRET, message: SECRET, title: SECRET });
  hook(dirs, { hook_event_name: 'Notification', session_id: 's1', dir: p, cwd: deep, notification_type: 'permission_prompt', message: `Claude needs ${SECRET}` });
  hook(dirs, { hook_event_name: 'PostCompact', session_id: 's1', dir: p, cwd: deep, trigger: 'auto', compact_summary: `summary with ${SECRET}` });
  hook(dirs, { hook_event_name: 'PreCompact', session_id: 's1', dir: p, cwd: deep, trigger: 'manual', custom_instructions: SECRET, transcript_path: `/t/${SECRET}.jsonl` });
  hook(dirs, { hook_event_name: 'Stop', session_id: 's2', dir: deep, cwd: deep, last_assistant_message: SECRET }); // a session that started in that folder
  // A session that started in the folder below the root: Claude Code puts that folder into the path of its transcript.
  write(path.join(dirs.claude, 'projects', encoded(deep), 's4.jsonl'), line({ ...assistant('m9', { cwd: deep }), sessionId: 's4' }));
  // A runner session whose worktree is gone from git, in a folder with another letter case than the project.
  const gone = path.join(dirs.projects, '.worktrees', 'shop', 'runner-old'); fs.mkdirSync(path.dirname(gone), { recursive: true });
  write(path.join(dirs.claude, 'projects', encoded(gone), 's5.jsonl'), line({ ...assistant('m8', { cwd: gone }), sessionId: 's5' }));
  // The status line has the folder, the transcript and the name of the session; a window with a text is not a limit.
  statusLine(dirs, { cwd: deep, transcript_path: `/t/${SECRET}.jsonl`, session_name: SECRET, workspace: { current_dir: deep }, model: { display_name: SECRET },
    rate_limits: { seven_day: { used_percentage: 63, resets_at: 4102444800, note: SECRET }, [`x ${SECRET}`]: { used_percentage: 1 }, five_hour: { used_percentage: SECRET } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirs.data, 'limits.json'), 'utf8')).windows, [{ name: 'seven_day', pct: 63, resets: 4102444800 }]);
  const raw = fs.readFileSync(eventsPath(), 'utf8');
  assert.ok(!raw.includes(SECRET), 'the hook wrote no text of the session');
  assert.deepEqual(Object.keys(JSON.parse(raw.split('\n')[0])).sort(), ['at', 'dir', 'event', 'permission_mode', 'session_id', 'tool']);
  // A line that another program put into the file does not get its text into the store either.
  fs.appendFileSync(eventsPath(), line({ at: new Date().toISOString(), event: 'PostToolUse', session_id: 's1', dir: p, cwd: deep, tool: `Bash ${SECRET}`, tool_input: SECRET, detail: SECRET, reason: `overdue account of ${SECRET}` })
    + line({ at: new Date().toISOString(), event: 'Stop', session_id: 's2', dir: deep, cwd: deep, source: SECRET.toLowerCase() === 'x' ? 'x' : `${SECRET} family` }));
  // A CI run from a fork (FORK-6): the secret is in the names of its head repository and its owner, and in its commit message.
  // A second run comes from a fork that is gone. The fake gives the full REST object; the real filter of the scan reads it.
  sh(p, 'git', 'remote', 'add', 'origin', 'https://github.com/Owner/Shop.git'); write(path.join(p, '.github', 'workflows', 'gates.yml'), 'name: gates\n');
  fakeGhRest(dirs, { runs: [restRun(21, { head_repository: { id: 2, full_name: `${SECRET}/fork`, owner: { login: SECRET } }, head_commit: { message: SECRET }, actor: { login: SECRET }, display_title: SECRET }),
    restRun(22, { head_repository: null, head_commit: { message: SECRET } }), restRun(23)] });
  // Hermes, the second source, with its switch on.
  hermesState(dirs, p);
  // The recorder of the waits of Hermes: the prompt is in its input. Two more lines come from another program.
  const waits = path.join(dirs.data, 'hermes-waits.jsonl');
  execFileSync(path.join(REPO, 'hooks', 'hermes-wait.sh'), { env: { ...process.env, CONTROL_DATA_DIR: dirs.data }, input: JSON.stringify({ hook_event_name: 'on_human_input_request', session_id: 'h1', cwd: deep, profile: SECRET, tool_input: { command: SECRET },
    extra: { kind: 'clarify', prompt: `which one, ${SECRET}?`, session_key: SECRET, request_id: SECRET } }) });
  assert.ok(fs.readFileSync(waits, 'utf8').includes('clarify') && !fs.readFileSync(waits, 'utf8').includes(SECRET), 'the recorder wrote no text of the question');
  fs.appendFileSync(waits, line({ at: new Date().toISOString(), event: 'request', kind: `ask ${SECRET}`, session_id: 'h1', prompt: SECRET }) + line({ at: new Date().toISOString(), event: 'request', kind: 'sudo', session_id: `h1 ${SECRET}` }));
  assert.deepEqual(scan({ limits: { hermes: true } }).errors, []); const db = openDb();
  assert.deepEqual(db.prepare('pragma table_info(hermes_cards)').all().map((c) => c.name), ['board', 'id', 'title', 'project', 'stage', 'running', 'lost', 'wait', 'done', 'approved', 'pr', 'session_id', 'created_at', 'started_at', 'ended_at']);
  assert.deepEqual(db.prepare('pragma table_info(hermes_waits)').all().map((c) => c.name), ['id', 'session_id', 'kind', 'at']);
  assert.deepEqual(plain(db.prepare('select id, title, project, stage, wait, done, approved, pr, session_id from hermes_cards order by id').all()), [
    { id: 'k1', title: 'Card k1', project: p, stage: 'building', wait: 'question', done: 0, approved: 0, pr: null, session_id: 'h1' },
    { id: 'k2', title: 'Card k2', project: p, stage: 'committed', wait: null, done: 1, approved: 1, pr: 7, session_id: null },
    { id: 'k3', title: 'Card k3', project: p, stage: 'queued', wait: null, done: 0, approved: 0, pr: null, session_id: null }]);
  assert.equal(db.prepare("select waiting from sessions where id = 'h1'").get().waiting, 'clarify');
  assert.deepEqual(db.prepare('pragma table_info(context_files)').all().map((c) => c.name), ['project', 'path', 'kind', 'lines', 'bytes', 'chars', 'char_limit']);
  assert.deepEqual(plain(db.prepare('select path, kind, char_limit from context_files order by path').all()), [{ path: 'AGENTS.md', kind: 'agents', char_limit: null }, { path: 'docs/HANDOVER.md', kind: 'handover', char_limit: null }, { path: '~/.hermes/SOUL.md', kind: 'soul', char_limit: null },
    { path: '~/.hermes/memories/MEMORY.md', kind: 'hermes_memory', char_limit: 2000 }, { path: '~/.hermes/memories/USER.md', kind: 'hermes_user', char_limit: 1375 }, { path: '~/.hermes/skills/mine/SKILL.md', kind: 'skill', char_limit: null }]);
  assert.equal(db.prepare("select count(*) n from findings where key like '%hermes-memory:%'").get().n, 2);
  assert.deepEqual(plain(db.prepare("select id, project, cwd, kind, entrypoint, model, last_tool, running_tool, context_tokens, context_window from sessions where source = 'hermes' order by id").all()), [
    { id: 'h1', project: p, cwd: p, kind: 'main', entrypoint: 'telegram', model: 'claude-opus-5-5', last_tool: 'clarify', running_tool: 'clarify', context_tokens: 40, context_window: 100 },
    { id: 'h3', project: null, cwd: null, kind: null, entrypoint: null, model: null, last_tool: null, running_tool: null, context_tokens: 0, context_window: null }]);
  assert.deepEqual(plain(db.prepare("select id, session_id, parent_id, type, last_tool, running_tool from subagents where source = 'hermes'").all()), [{ id: 'h2', session_id: 'h1', parent_id: null, type: null, last_tool: 'memory', running_tool: 'memory' }]);
  assert.ok(!JSON.stringify(buildState(db, thresholds())).includes(SECRET), 'the JSON of the dashboard holds no secret');
  // BREQ-15: the table of the backlog requests has only the columns of the spec, and the check of the dump below covers it.
  assert.deepEqual(db.prepare('pragma table_info(backlog_requests)').all().map((c) => c.name), ['id', 'project', 'kind', 'item_id', 'before_id', 'title', 'detail', 'created_at', 'state', 'closed_at']);
  assert.deepEqual(plain(db.prepare('select run_id, fork from ci_runs order by run_id').all()), [{ run_id: 21, fork: 1 }, { run_id: 22, fork: 1 }, { run_id: 23, fork: 0 }]);
  assert.equal(db.prepare('select count(*) n from ci_runs where fork is null or fork not in (0, 1)').get().n, 0, 'the column holds 0 or 1 only');
  // A mark of the user on a finding (ACK-15): the table is in the dump, and it holds two times only.
  db.prepare('insert into finding_marks (finding_id, seen_at, shelved_until) select min(id), ?, ? from findings').run(new Date().toISOString(), new Date(Date.now() + 7 * 86400000).toISOString());
  const all = dump(db);
  assert.match(all, /finding_marks: \[\{"finding_id":\d+,"seen_at":"[^"]+","shelved_until":"[^"]+"\}\]/);
  assert.deepEqual(plain(db.prepare('select name, used_pct, resets_at from limits').all()), [{ name: 'seven_day', used_pct: 63, resets_at: '2100-01-01T00:00:00.000Z' }]);
  assert.ok(all.includes('38-address') && all.includes('claude-opus-5-5') && all.includes('permission_prompt'), 'the store is not empty: it holds the names and the numbers');
  assert.equal(db.prepare('select count(*) n from events').get().n, 7);
  assert.deepEqual(plain(db.prepare("select id, cwd, project from sessions where source = 'claude' order by id").all()), [{ id: 's1', cwd: p, project: p }, { id: 's2', cwd: p, project: p }, { id: 's4', cwd: p, project: p }, { id: 's5', cwd: path.dirname(gone), project: p }], 'a session keeps the root of its project, not the folder below it');
  assert.deepEqual(plain(db.prepare("select kind, input_tokens, length(transcript) n from sessions where id in ('s4', 's5') order by id").all()), [{ kind: 'main', input_tokens: 10, n: 32 }, { kind: 'runner', input_tokens: 10, n: 32 }]);
  assert.deepEqual(plain(db.prepare("select id, session_id, type, model, tool_calls, last_tool from subagents where source = 'claude'").all()), [{ id: 'a1', session_id: 's1', type: null, model: 'claude-opus-5-5', tool_calls: 1, last_tool: 'Bash' }]);
  assert.ok(!all.includes(SECRET), `the store holds the secret: ${all.slice(Math.max(0, all.indexOf(SECRET) - 120), all.indexOf(SECRET) + 40)}`);
  assert.equal(db.prepare("select waiting from sessions where id = 's1'").get().waiting, null, 'a tool call after the prompt clears the wait');
  for (const f of fs.readdirSync(dirs.data)) assert.ok(!fs.readFileSync(path.join(dirs.data, f)).includes(SECRET), `${f} holds the secret`);
  // The hook itself: with the folder of the moment as the only folder, its line has no folder.
  fs.rmSync(eventsPath(), { force: true });
  hook(dirs, { hook_event_name: 'Stop', session_id: 's3', cwd: deep });
  assert.ok(!fs.readFileSync(eventsPath(), 'utf8').includes(SECRET), 'the hook does not write the folder of the moment');
});

test('SCAN-3 (A4) the scan changes no file of a project and no file of the Claude folder', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'README.md': 'x\n', 'docs/backlog.md': '- **B1. One.** x\n' }); runnerState(p);
  sh(p, 'git', 'worktree', 'add', '-q', '-b', 'feature/w', path.join(dirs.projects, '.worktrees', 'Shop', 'runner-w'));
  write(path.join(p, 'dirty.txt'), 'x'); transcript(dirs, p);
  const before = [snapshot(dirs.projects), snapshot(dirs.claude)];
  assert.ok(Object.keys(before[0]).length > 20 && Object.keys(before[1]).length === 1, 'the folders are not empty before the scan');
  run(); run();
  assert.deepEqual([snapshot(dirs.projects), snapshot(dirs.claude)], before);
});

test('SCAN-4 (A5) a finding opens when its condition is true and closes by itself when it is false', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop'); const wt = path.join(dirs.projects, '.worktrees', 'Shop', 'runner-38-address');
  runnerState(p, { stage: 'waiting', result: 'waiting', worktree: wt }); fs.mkdirSync(wt, { recursive: true });
  write(path.join(p, '.runner', 'queue.md'), '## [waiting] 38-address: Check the address\n');
  let db = run();
  const open = () => db.prepare("select title, first_seen, closed_at from findings where title like 'Worktree left%'").all();
  assert.equal(open().length, 1); assert.equal(open()[0].closed_at, null);
  const first = open()[0].first_seen; db.close();
  db = run(); assert.equal(open()[0].first_seen, first, 'the first time stays'); assert.equal(open()[0].closed_at, null); db.close();
  fs.rmSync(wt, { recursive: true });
  db = run(); assert.ok(open()[0].closed_at, 'the finding closed after the worktree went'); db.close();
  fs.mkdirSync(wt, { recursive: true });
  db = run(); assert.equal(open()[0].closed_at, null, 'it opens again'); assert.ok(open()[0].first_seen > first, 'with a new first time');
});

test('SCAN-5 the reference folder is never opened, and a folder that is not a repository is not a project', () => {
  const dirs = machine();
  repo(dirs, 'Shop'); repo(dirs, 'reference', { 'customers.csv': `${SECRET}\n`, 'CLAUDE.md': `${SECRET}\n` });
  fs.mkdirSync(path.join(dirs.projects, 'Notes')); fs.mkdirSync(path.join(dirs.projects, '.worktrees'));
  assert.deepEqual(findProjects().map((p) => path.basename(p)), ['Shop']);
  assert.ok(!dump(run()).includes('reference'));
});

test('SCAN-6 a transcript is read from where the last scan stopped, and the tokens of the new lines are added', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop'); const file = transcript(dirs, p);
  let db = run(); const a = db.prepare('select * from sessions').get(); db.close();
  assert.equal(a.offset, fs.statSync(file).size);
  // The second line of the answer m2 comes in this scan: its tokens were counted in the first scan.
  fs.appendFileSync(file, line(assistant('m2', { cwd: p, at: '2026-11-28T10:05:01.000Z', content: [{ type: 'text', text: 'x' }] }))
    + line(assistant('m3', { cwd: p, at: '2026-11-28T11:00:00.000Z', content: [{ type: 'tool_use', name: 'Bash', input: {} }] })) + '{"type":"assistant","half a li');
  db = run(); const b = db.prepare('select * from sessions').get();
  assert.deepEqual([b.input_tokens, b.output_tokens, b.last_at, b.compactions], [30, 15, '2026-11-28T11:00:00.000Z', 1]);
  assert.deepEqual(JSON.parse(b.tool_counts), { Bash: 2, Edit: 1 });
  assert.ok(b.offset < fs.statSync(file).size, 'the half line waits for the next scan');
});

test('SCAN-7 a session of a runner worktree belongs to its project and has the kind "runner"; the hook events give start, wait and end', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop'); const wt = path.join(dirs.projects, '.worktrees', 'Shop', 'runner-38-address');
  sh(p, 'git', 'worktree', 'add', '-q', '--detach', wt);
  fs.mkdirSync(dirs.data, { recursive: true });
  hook(dirs, { hook_event_name: 'SessionStart', session_id: 'r1', dir: wt, source: 'startup' });
  hook(dirs, { hook_event_name: 'SessionStart', session_id: 'm1', dir: p, source: 'startup' });
  hook(dirs, { hook_event_name: 'Notification', session_id: 'm1', dir: p, notification_type: 'permission_prompt' });
  let db = run();
  assert.deepEqual(plain(db.prepare('select id, project, kind, waiting, ended_at from sessions order by id').all()),
    [{ id: 'm1', project: p, kind: 'main', waiting: 'permission_prompt', ended_at: null }, { id: 'r1', project: p, kind: 'runner', waiting: null, ended_at: null }]);
  assert.ok(db.prepare("select 1 from findings where title = 'A session waits for a permission' and closed_at is null").get());
  assert.ok(!fs.existsSync(eventsPath()), 'the lines of the hook are taken');
  db.close();
  hook(dirs, { hook_event_name: 'SessionEnd', session_id: 'm1', dir: p, reason: 'other' });
  db = run();
  assert.ok(db.prepare("select ended_at from sessions where id = 'm1'").get().ended_at);
  assert.ok(db.prepare("select closed_at from findings where title = 'A session waits for a permission'").get().closed_at);
});

test('SCAN-8 (A7) the three backlog formats of the projects are read, and a format that is not known is reported', () => {
  assert.deepEqual(parseBacklog('## Work\n- W15. A browser check in WebKit. It needs a run.\n- W16. Second item.\n  More detail.\n- Known limit with no id.\n').map((i) => [i.id, i.title]),
    [['W15', 'A browser check in WebKit'], ['W16', 'Second item']]);
  assert.deepEqual(parseBacklog('- **B1. Dependency updates.** Text. **Next:** x.\n  - **A1.3. Sub item.** y\n- **Not an item.** z\n').map((i) => i.id), ['B1', 'A1.3']);
  const tm = parseBacklog('- [x] **E1 · Catalogs** — **DONE** (v1)\n- [ ] **86 · Audit table, rows** — *Goal:* keep each change.\n');
  assert.deepEqual(tm.map((i) => [i.id, i.title, i.status]), [['E1', 'Catalogs', 'done'], ['86', 'Audit table, rows', 'open']]);
  assert.equal(tm[1].detail, '*Goal:* keep each change.');
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'docs/backlog.md': '# Backlog\n\nSome text\n\n* do this\n* do that\n* and more\n' });
  const db = run();
  assert.equal(db.prepare('select count(*) n from backlog_items').get().n, 0);
  assert.equal(db.prepare("select evidence from findings where title like 'The backlog has a format%'").get().evidence, 'docs/backlog.md');
  assert.equal(p, db.prepare('select path from projects').get().path);
});

test('SCAN-9 a CLAUDE.md counts with its imports; a file above the guide gives a finding', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'CLAUDE.md': `intro\n@docs/rules.md\n${'line\n'.repeat(150)}`, 'docs/rules.md': 'rule\n'.repeat(60) });
  write(path.join(dirs.claude, 'CLAUDE.md'), 'global\n'); write(path.join(dirs.claude, 'projects', encoded(p), 'memory', 'MEMORY.md'), 'm\n'.repeat(201));
  const db = run();
  assert.deepEqual(plain(db.prepare('select project, path, lines from context_files order by project, path').all()),
    [{ project: p, path: 'CLAUDE.md', lines: 212 }, { project: p, path: 'MEMORY.md', lines: 201 }, { project: 'global', path: '~/.claude/CLAUDE.md', lines: 1 }]);
  const titles = db.prepare('select title from findings where closed_at is null').all().map((f) => f.title);
  assert.ok(titles.includes('Shop CLAUDE.md has 212 lines; the guide is 200') && titles.includes('Shop MEMORY.md has 201 lines; lines after 200 do not load'), titles.join(' | '));
  assert.equal(db.prepare('select count(*) n from context_history').get().n, 3);
});

test('SCAN-10 a second scan does not start while one is active', () => {
  const dirs = machine(); repo(dirs, 'Shop');
  fs.writeFileSync(path.join(dirs.data, 'scan.lock'), String(process.pid));
  assert.deepEqual(scan({ ci: false }), { skipped: 'another scan is active' });
  fs.writeFileSync(path.join(dirs.data, 'scan.lock'), '999999999');
  assert.equal(scan({ ci: false }).projects, 1, 'the lock of a process that is gone is replaced');
});

test('SCAN-11 one scan reads GitHub for two projects with no work; the other projects wait for the next scan', () => {
  const dirs = machine(); const log = path.join(dirs.root, 'gh.log'); const gh = path.join(dirs.root, 'gh');
  write(gh, `#!/bin/sh\nbasename "$PWD" >> "${log}"\necho '[]'\n`); fs.chmodSync(gh, 0o755); process.env.CONTROL_GH_BIN = gh;
  for (const n of ['A', 'B', 'C', 'D', 'E']) sh(repo(dirs, n), 'git', 'remote', 'add', 'origin', `https://github.com/example/${n}.git`);
  const read = () => { assert.deepEqual(scan().errors, []); return [...new Set(fs.readFileSync(log, 'utf8').trim().split('\n'))]; };
  assert.deepEqual(read(), ['A', 'B']);
  assert.deepEqual(read(), ['A', 'B', 'C', 'D']);
  assert.deepEqual(read(), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(read(), ['A', 'B', 'C', 'D', 'E'], 'a project that was read is not due for 10 minutes');
});

test('SCAN-12 a project that GitHub refuses waits 10 minutes; it does not take the idle reads of the other projects', () => {
  const dirs = machine(); const log = path.join(dirs.root, 'gh.log'); const gh = path.join(dirs.root, 'gh');
  write(gh, `#!/bin/sh\nbasename "$PWD" >> "${log}"\nexit 1\n`); fs.chmodSync(gh, 0o755); process.env.CONTROL_GH_BIN = gh;
  for (const n of ['A', 'B', 'C']) sh(repo(dirs, n, { 'README.md': 'x\n', '.github/workflows/gates.yml': 'on: push\n' }), 'git', 'remote', 'add', 'origin', `https://github.com/example/${n}.git`);
  const read = () => { scan(); return fs.readFileSync(log, 'utf8').trim().split('\n').join(''); };
  assert.equal(read(), 'AAABBB', 'the pull requests, the issues and the runs of two projects');
  assert.equal(read(), 'AAABBBCCC');
  assert.equal(read(), 'AAABBBCCC');
});

test('SCAN-13 the limits of the plan: each window with its percent; a window keeps its last value, and is at 0 after its reset', async () => {
  const dirs = machine(); repo(dirs, 'Shop'); fs.mkdirSync(dirs.data, { recursive: true });
  const { buildState: build } = await import('../src/view.mjs'); const { thresholds } = await import('../src/paths.mjs'); const buildState = (d) => build(d, thresholds());
  const soon = Math.round(Date.now() / 1000) + 3600;
  statusLine(dirs, { rate_limits: { five_hour: { used_percentage: 12.4, resets_at: soon }, seven_day: { used_percentage: 63, resets_at: soon }, seven_day_fable: { used_percentage: 76, resets_at: Math.round(Date.now() / 1000) - 60 } } });
  let db = run(); let limits = buildState(db).limits; db.close();
  assert.deepEqual(limits.map((l) => [l.name, l.pct, Boolean(l.resetsAt)]), [['five_hour', 12, true], ['seven_day', 63, true], ['seven_day_fable', 0, false]]);
  statusLine(dirs, { rate_limits: { seven_day: { used_percentage: 64, resets_at: soon } } });
  db = run(); limits = buildState(db).limits; db.close();
  assert.deepEqual(limits.map((l) => [l.name, l.pct]), [['five_hour', 12], ['seven_day', 64], ['seven_day_fable', 0]]);
  // A file that another program wrote: a window that is not an object, a name that is no name, a reset time that is no time.
  fs.writeFileSync(path.join(dirs.data, 'limits.json'), JSON.stringify({ at: new Date().toISOString(), windows: [null, 7, { name: `x ${SECRET}`, pct: 5 }, { name: 'constructor', pct: 5, resets: 1e300 }, { name: 'seven_day', pct: 65, resets: 'soon' }] }));
  db = run(); assert.ok(!dump(db).includes(SECRET));
  assert.deepEqual(plain(db.prepare("select name, used_pct, resets_at from limits where name in ('constructor', 'seven_day') order by name").all()), [{ name: 'constructor', used_pct: 5, resets_at: null }, { name: 'seven_day', used_pct: 65, resets_at: null }]);
  db.close();
  statusLine(dirs, { rate_limits: { seven_day: { used_percentage: 64, resets_at: soon } } });
  statusLine(dirs, { model: { display_name: 'x' } }); // a status line with no limits (an API key) changes nothing
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.data, 'limits.json'), 'utf8')).windows.length, 1);
});

test('SCAN-14 a repository with no change gets the short read; a commit, a branch, a worktree or a changed file is in the store after the next scan', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop');
  let db = run(); db.prepare("update projects set default_branch = 'marker'").run(); db.close();
  write(path.join(p, 'a.txt'), 'x');
  db = run();
  assert.deepEqual(plain(db.prepare('select default_branch, dirty_count from projects').get()), { default_branch: 'marker', dirty_count: 1 }, 'the short read: only the changed files are read again');
  db.close();
  sh(p, 'git', 'add', '-A'); sh(p, 'git', 'commit', '-q', '-m', 'second');
  db = run();
  assert.deepEqual(plain(db.prepare('select default_branch, dirty_count from projects').get()), { default_branch: 'main', dirty_count: 0 });
  assert.ok(db.prepare("select 1 from commits where subject = 'second'").get(), 'the new commit');
  db.close();
  const wt = path.join(dirs.projects, '.worktrees', 'Shop', 'w1'); sh(p, 'git', 'worktree', 'add', '-q', wt, '-b', 'feature/w1');
  db = run(); assert.deepEqual(db.prepare('select name from branches order by name').all().map((b) => b.name), ['feature/w1', 'main']); db.close();
  write(path.join(wt, 'b.txt'), 'x'); sh(wt, 'git', 'add', '-A'); sh(wt, 'git', 'commit', '-q', '-m', 'in the worktree');
  write(path.join(wt, 'c.txt'), 'x');
  db = run(); assert.equal(db.prepare('select dirty_count from worktrees where path = ?').get(wt).dirty_count, 1); db.close();
  sh(p, 'git', 'worktree', 'remove', '--force', wt); sh(p, 'git', 'branch', '-q', '-D', 'feature/w1');
  db = run(); assert.deepEqual(db.prepare('select name from branches').all().map((b) => b.name), ['main']); assert.equal(db.prepare('select count(*) n from worktrees').get().n, 1); db.close();
});

test('SCAN-15 the control plane reports on itself: a scan with an error or a long scan is a finding, and a scan names its longest steps', async () => {
  const dirs = machine(); repo(dirs, 'Shop');
  const { makeFindings } = await import('../src/findings.mjs'); const { thresholds } = await import('../src/paths.mjs');
  const r = scan({ ci: false }); assert.ok(Array.isArray(r.steps) && r.steps.every(([n, ms]) => typeof n === 'string' && ms >= 100));
  const db = openDb(); const now = new Date().toISOString();
  const titles = (info) => makeFindings(db, now, thresholds(), new Map(), info).filter((f) => f.project === 'global').map((f) => f.title);
  assert.deepEqual(titles({ errors: [], ms: 9000 }), []);
  assert.deepEqual(titles({ errors: ['git Shop: no'], ms: 25000 }), ['The scan of the control plane had 1 error(s)', 'The scan of the control plane took 25 seconds; its limit is 30']);
  db.close();
});

test('SCAN-18 with planLimits on, a store that never got the plan limits gives a finding after one hour of scans; the first row of limits closes it', async () => {
  const dirs = machine(); repo(dirs, 'Shop');
  const { makeFindings, saveFindings } = await import('../src/findings.mjs'); const { thresholds } = await import('../src/paths.mjs');
  const db = run(); const start = db.prepare('select min(at) at from samples').get().at; const at = (min) => new Date(Date.parse(start) + min * 60000).toISOString();
  assert.equal(db.prepare('select count(*) n from limits').get().n, 0);
  const check = (min) => { const f = makeFindings(db, at(min), { ...thresholds(), planLimits: true }, new Map()); saveFindings(db, at(min), f); return f.filter((x) => x.key === 'global|limits-none').length; };
  assert.equal(check(59), 0, 'no finding in the first hour');
  assert.equal(check(61), 1, 'a finding after one hour');
  assert.equal(db.prepare("select count(*) n from findings where key = 'global|limits-none' and closed_at is null").get().n, 1);
  db.prepare('insert into limits (name, used_pct, resets_at, seen_at) values (?, ?, ?, ?)').run('seven_day', 10, null, at(62));
  assert.equal(check(63), 0, 'no finding when a row is in limits');
  assert.equal(db.prepare("select count(*) n from findings where key = 'global|limits-none' and closed_at is not null").get().n, 1, 'the finding closed');
  db.close();
});

test('SCAN-16 a project with no backlog file takes its open GitHub issues as its backlog: the number and the title, not the text', async () => {
  const dirs = machine(); const gh = path.join(dirs.root, 'gh');
  write(gh, `#!/bin/sh\ncase "$1 $2" in "issue list") echo '[{"number":7,"title":"Export  the list","body":"${SECRET}"},{"number":9,"title":"Sort by date"}]';; *) echo '[]';; esac\n`); fs.chmodSync(gh, 0o755); process.env.CONTROL_GH_BIN = gh;
  const a = repo(dirs, 'A'); const b = repo(dirs, 'B', { 'README.md': 'x\n', 'docs/backlog.md': '# Backlog\n\n- **B1. Check the address.** Text.\n' });
  for (const p of [a, b]) sh(p, 'git', 'remote', 'add', 'origin', 'https://github.com/example/x.git');
  assert.deepEqual(scan().errors, []); assert.deepEqual(scan().errors, []); // the second scan: the backlog step must keep the issues
  const db = openDb();
  assert.deepEqual(plain(db.prepare('select project, source, id, title from backlog_items order by project, position').all()),
    [{ project: a, source: 'GitHub Issues', id: '#7', title: 'Export the list' }, { project: a, source: 'GitHub Issues', id: '#9', title: 'Sort by date' }, { project: b, source: 'docs/backlog.md', id: 'B1', title: 'Check the address' }]);
  assert.ok(!dump(db).includes(SECRET));
  const { buildState } = await import('../src/view.mjs'); const { thresholds } = await import('../src/paths.mjs');
  const proj = buildState(db, thresholds()).projects.find((x) => x.name === 'A');
  assert.deepEqual([proj.backlogFile, proj.upNext.map((u) => u.id)], ['GitHub Issues', ['#7', '#9']]);
  db.close();
});

test('SCAN-17 a session writes the plan limits with the command: names and numbers reach the store, each other text is refused', async () => {
  const dirs = machine(); repo(dirs, 'Shop');
  const { writeLimits, limitsPath } = await import('../src/limits.mjs');
  for (const bad of [[], ['seven_day=abc'], [`seven_day=${SECRET}`], [`${SECRET}=5`], ['seven_day=101'], ['Week=5'], ['seven_day=5', '--resets', SECRET]]) {
    assert.equal(typeof writeLimits(bad), 'string', JSON.stringify(bad)); assert.ok(!fs.existsSync(limitsPath()), 'a refused call writes no file');
  }
  assert.equal(writeLimits(['seven_day=63', 'seven_day_fable=76.4', '--resets', '2100-01-01T00:00:00Z']), null);
  assert.equal(fs.statSync(limitsPath()).mode & 0o777, 0o600);
  const db = run();
  assert.deepEqual(plain(db.prepare('select name, used_pct, resets_at from limits order by name').all()),
    [{ name: 'seven_day', used_pct: 63, resets_at: '2100-01-01T00:00:00.000Z' }, { name: 'seven_day_fable', used_pct: 76.4, resets_at: '2100-01-01T00:00:00.000Z' }]);
  db.close();
});

test('SCAN-19 a branch or a worktree that is in use is not a finding: checked out, or with a commit of the last day', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop'); fs.mkdirSync(dirs.data, { recursive: true });
  const open = (db) => db.prepare("select key, title, evidence from findings where closed_at is null and category = 'repo' and key not like '%no-remote' and key not like '%unpushed'").all().map((f) => `${f.key.split('|')[1]}: ${f.evidence}`);
  const origin = path.join(dirs.root, 'origin.git'); sh(dirs.root, 'git', 'init', '-q', '--bare', origin);
  sh(p, 'git', 'remote', 'add', 'origin', origin); sh(p, 'git', 'push', '-q', '-u', 'origin', 'main');
  // The work branch of a runner: pushed, then its remote branch is deleted after a ship. It is checked out in the main folder.
  sh(p, 'git', 'switch', '-q', '-c', 'next'); write(path.join(p, 'a.txt'), 'a\n'); sh(p, 'git', 'add', '-A'); sh(p, 'git', 'commit', '-q', '-m', 'work');
  sh(p, 'git', 'push', '-q', '-u', 'origin', 'next'); sh(p, 'git', 'push', '-q', 'origin', '--delete', 'next'); sh(p, 'git', 'fetch', '-q', '--prune');
  // A merged branch that a worktree still holds, with a commit of now.
  sh(p, 'git', 'branch', 'feature/done', 'main'); const wt = path.join(dirs.projects, 'wt-done'); sh(p, 'git', 'worktree', 'add', '-q', wt, 'feature/done');
  write(path.join(wt, 'b.txt'), 'b\n'); sh(wt, 'git', 'add', '-A'); sh(wt, 'git', 'commit', '-q', '-m', 'done');
  let db = run();
  assert.deepEqual(open(db), [], 'the checked-out branch with no remote branch and the worktree with a commit of now are in use');
  db.close();
  // The same commit, two days old: the worktree is not in use, but its branch is still checked out there.
  const old = new Date(Date.now() - 2 * 86400000).toISOString();
  execFileSync('git', ['commit', '-q', '--amend', '--no-edit', '--date', old], { cwd: wt, env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null' } });
  db = run();
  assert.equal(open(db).length, 1); assert.match(open(db)[0], /^worktrees-stray: .*wt-done \(feature\/done\)/);
  db.close();
  // A worktree with no branch (a session compares two states in it) is in use while the project has an active session.
  const tmp = path.join(dirs.projects, 'wt-compare'); sh(p, 'git', 'worktree', 'add', '-q', '--detach', tmp, 'main');
  hook(dirs, { hook_event_name: 'SessionStart', session_id: 'live1', dir: p, source: 'startup' });
  db = run();
  assert.ok(!open(db).some((f) => f.includes('wt-compare')), 'no finding for the worktree with no branch while a session is active');
  db.prepare("update sessions set ended_at = ? where id = 'live1'").run(new Date().toISOString()); db.close();
  db = run();
  assert.ok(open(db).some((f) => f.startsWith('worktrees-stray') && f.includes('wt-compare (no branch)')), 'with no active work it is a finding');
  db.close(); sh(p, 'git', 'worktree', 'remove', tmp);
  // The main folder goes back to main, and the worktree is removed: now the two branches are for a clean-up.
  sh(p, 'git', 'switch', '-q', 'main'); sh(p, 'git', 'merge', '-q', '--no-ff', '-m', 'merge', 'feature/done'); sh(p, 'git', 'push', '-q', 'origin', 'main'); sh(p, 'git', 'worktree', 'remove', wt);
  db = run();
  assert.deepEqual(open(db).sort(), ['branches-gone: next', 'branches-merged: feature/done']);
});
