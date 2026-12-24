// Sessions, from two sources: the lines of the session hook (events.jsonl) and the transcripts of Claude Code.
// The store gets numbers and names only (spec section 4, rules 1 and 5): each field below is on an allow list.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { claudeDir, eventsPath } from './paths.mjs';
import { insert } from './db.mjs';
import { placeOf } from './git.mjs';

const EVENT_FIELDS = ['at', 'event', 'session_id', 'dir', 'tool', 'permission_mode', 'agent_type', 'notification_type', 'source', 'reason', 'trigger'];
const NAME = /^[A-Za-z0-9_.:\-]{1,80}$/; // a name of a tool, an event, a model or a type: one word, so not a sentence and not a path
const WAITING = ['permission_prompt', 'idle_prompt', 'agent_needs_input', 'elicitation_dialog'];
const kindOf = (cwd) => (/\/\.worktrees\/[^/]+\/runner-[^/]+$/.test(cwd || '') ? 'runner' : 'main');

// The folder of a session is kept as the root of its project or worktree only (placeOf); a folder that is in no
// project is not kept at all.
const upsertSession = (db, id, cwd, at, worktreeMap) => {
  const [root, project] = placeOf(cwd, worktreeMap);
  const kind = kindOf(cwd); // from the folder as given: the kind is one of two words, and a runner worktree can be gone from git
  db.prepare('insert or ignore into sessions (id, cwd, project, kind, first_at, last_at) values (?, ?, ?, ?, ?, ?)').run(id, root, project, kind, at, at);
  // The first root stays, but a root below it replaces it: a worktree is more exact than the folder that holds the worktrees.
  if (root) db.prepare("update sessions set kind = case when cwd is null then ? else kind end, project = coalesce(project, ?), cwd = case when cwd is null or lower(substr(?, 1, length(cwd) + 1)) = lower(cwd) || '/' then ? else cwd end where id = ?").run(kind, project, root, root, id);
  db.prepare('update sessions set last_at = max(coalesce(last_at, ?), ?), first_at = min(coalesce(first_at, ?), ?) where id = ?').run(at, at, at, at, id);
};

// Take the lines of the hook. The file is moved away first, so a hook that runs at the same time makes a new file.
export function ingestEvents(db, worktreeMap) {
  const taken = `${eventsPath()}.ingest`;
  if (!fs.existsSync(taken)) { try { fs.renameSync(eventsPath(), taken); } catch { return 0; } }
  let n = 0;
  for (const line of fs.readFileSync(taken, 'utf8').split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e.session_id !== 'string' || typeof e.event !== 'string' || Number.isNaN(Date.parse(e.at))) continue;
    for (const k of Object.keys(e)) if (!EVENT_FIELDS.includes(k) || typeof e[k] !== 'string' || (k !== 'dir' && k !== 'at' && !NAME.test(e[k]))) delete e[k];
    if (!e.session_id || !e.event) continue;
    insert(db, 'events', { session_id: e.session_id, event: e.event, at: new Date(e.at).toISOString(), cwd: placeOf(e.dir, worktreeMap)[0], tool: e.tool,
      detail: e.notification_type || e.source || e.reason || e.trigger || e.agent_type || null }, 'insert');
    upsertSession(db, e.session_id, e.dir, e.at, worktreeMap);
    if (e.event === 'SessionEnd') db.prepare('update sessions set ended_at = ?, waiting = null where id = ?').run(e.at, e.session_id);
    else if (e.event === 'SessionStart') db.prepare('update sessions set ended_at = null where id = ?').run(e.session_id);
    if (e.event === 'Notification' && WAITING.includes(e.notification_type)) db.prepare('update sessions set waiting = ? where id = ?').run(e.notification_type, e.session_id);
    else if (['PostToolUse', 'Stop', 'UserPromptSubmit'].includes(e.event)) db.prepare('update sessions set waiting = null where id = ?').run(e.session_id);
    if (e.tool) db.prepare('update sessions set last_tool = ? where id = ?').run(e.tool, e.session_id);
    n++;
  }
  db.prepare('delete from events where at < ?').run(new Date(Date.now() - 14 * 86400000).toISOString());
  return n;
}

// The lines that ingestEvents took are in the store: remove the file. The scan calls this after the commit of the
// step, so an error in the step does not lose the lines.
export const dropTaken = () => fs.rmSync(`${eventsPath()}.ingest`, { force: true });

// The complete lines of a file from a byte offset, read in parts so that a large transcript does not fill the memory.
export function* linesFrom(file, offset, size) {
  const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(1 << 20); let rest = Buffer.alloc(0); let pos = offset;
  try {
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (n <= 0) break;
      let chunk = Buffer.concat([rest, buf.subarray(0, n)]); pos += n;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10)) { yield { line: chunk.subarray(0, i).toString('utf8'), end: pos - (chunk.length - i - 1) }; chunk = chunk.subarray(i + 1); }
      rest = Buffer.from(chunk);
    }
  } finally { fs.closeSync(fd); }
}

// Read what is new in each transcript of the last days. From a line the scan takes: the session id, the folder, the
// entry point, the time, the model, the token counts, the names of the tools, and a compaction mark. Nothing else.
export function scanTranscripts(db, worktreeMap, days = 14) {
  const root = path.join(claudeDir(), 'projects'); const since = Date.now() - days * 86400000;
  let folders = []; try { folders = fs.readdirSync(root); } catch { return 0; }
  let parsed = 0;
  for (const folder of folders) {
    let files = []; try { files = fs.readdirSync(path.join(root, folder)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(root, folder, f); let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs < since) continue;
      const id = f.slice(0, -6);
      // The path of a transcript has the folder where the session started in its name, and that folder can be below
      // a project root. The store keeps a hash of the path, to know the file again, and not the path.
      const fileKey = crypto.createHash('sha256').update(file).digest('hex').slice(0, 32);
      const row = db.prepare('select * from sessions where id = ?').get(id);
      let offset = row?.transcript === fileKey ? row.offset : 0;
      if (offset > st.size) offset = 0; // the file was written again
      if (row && row.transcript === fileKey && offset === st.size) continue;
      const s = offset && row ? { input: row.input_tokens, output: row.output_tokens, cacheRead: row.cache_read_tokens, cacheNew: row.cache_creation_tokens,
        context: row.context_tokens, compactions: row.compactions, tools: JSON.parse(row.tool_counts || '{}'), model: row.model, cwd: row.cwd, lastMsg: row.last_msg,
        entry: row.entrypoint, first: row.first_at, last: row.last_at, lastTool: row.last_tool, bg: JSON.parse(row.bg_open || '[]') }
        : { input: 0, output: 0, cacheRead: 0, cacheNew: 0, context: 0, compactions: 0, tools: {}, model: null, cwd: null, lastMsg: null, entry: null, first: null, last: null, lastTool: null, bg: [] };
      // One answer of the model is in more than one line, and the lines can come in two scans: the id of the last
      // answer stays in the store, so its tokens count one time.
      let end = offset; const seen = new Set(s.lastMsg ? [s.lastMsg] : []); const prs = [];
      for (const { line, end: e } of linesFrom(file, offset, st.size)) {
        end = e;
        // Only three kinds of line hold what the scan takes. The others (prompts, file copies, request bodies) are not parsed.
        if (s.cwd && s.entry && !line.includes('"type":"assistant"') && !line.includes('"compact_boundary"') && !line.includes('"type":"pr-link"') && !line.includes('<task-notification>')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (typeof o.timestamp === 'string' && !Number.isNaN(Date.parse(o.timestamp))) { if (!s.first || o.timestamp < s.first) s.first = o.timestamp; if (!s.last || o.timestamp > s.last) s.last = o.timestamp; }
        if (!s.cwd && typeof o.cwd === 'string') s.cwd = o.cwd;
        if (!s.entry && typeof o.entrypoint === 'string' && NAME.test(o.entrypoint)) s.entry = o.entrypoint;
        if (o.type === 'system' && o.subtype === 'compact_boundary') s.compactions++;
        // A pull request that the session made: the number and the repository, from the line that Claude Code writes for it.
        if (o.type === 'pr-link' && Number.isInteger(o.prNumber) && typeof o.prRepository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(o.prRepository)) prs.push([o.prRepository, o.prNumber, typeof o.timestamp === 'string' && !Number.isNaN(Date.parse(o.timestamp)) ? o.timestamp : s.last]);
        // The end of a background command: the notification names the tool call that started it. Only its id is taken.
        // Claude Code writes the notification in one of three forms: a queue line, an attachment of a queued command, or a user message.
        const note = o.type === 'queue-operation' ? o.content : o.type === 'attachment' && o.attachment && o.attachment.type === 'queued_command' ? o.attachment.prompt : o.type === 'user' && o.message ? o.message.content : null;
        if (typeof note === 'string' && note.trimStart().startsWith('<task-notification>')) { const m = note.match(/<tool-use-id>([A-Za-z0-9_-]{1,80})<\/tool-use-id>/); if (m) s.bg = s.bg.filter((b) => b[0] !== m[1]); }
        const m = o.type === 'assistant' && o.message;
        if (!m || !m.usage) continue;
        if (typeof m.model === 'string' && NAME.test(m.model) && m.model !== '<synthetic>') s.model = m.model;
        const key = m.id || o.uuid; // one answer of the model is in more than one line; count its tokens one time
        if (!seen.has(key)) {
          seen.add(key); s.lastMsg = typeof key === 'string' && NAME.test(key) ? key : null;
          const u = m.usage; const n = (v) => (Number.isFinite(v) ? v : 0);
          s.input += n(u.input_tokens); s.output += n(u.output_tokens); s.cacheRead += n(u.cache_read_input_tokens); s.cacheNew += n(u.cache_creation_input_tokens);
          if (!o.isSidechain) s.context = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
        }
        for (const c of Array.isArray(m.content) ? m.content : []) if (c && c.type === 'tool_use' && typeof c.name === 'string' && NAME.test(c.name)) {
          s.tools[c.name] = (s.tools[c.name] || 0) + 1; s.lastTool = c.name;
          // The start of a background command: one flag of the tool call, and the id of the call. Not its command and not its description.
          if (c.name === 'Bash' && c.input && c.input.run_in_background === true && typeof c.id === 'string' && NAME.test(c.id) && !s.bg.some((b) => b[0] === c.id)) s.bg = [...s.bg, [c.id, typeof o.timestamp === 'string' && !Number.isNaN(Date.parse(o.timestamp)) ? new Date(o.timestamp).toISOString() : new Date().toISOString()]].slice(-20);
        }
      }
      if (!s.first) s.first = s.last = new Date(st.mtimeMs).toISOString();
      upsertSession(db, id, s.cwd, s.first, worktreeMap);
      db.prepare(`update sessions set entrypoint = ?, model = ?, first_at = min(first_at, ?), last_at = max(last_at, ?),
        input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_creation_tokens = ?, context_tokens = ?, compactions = ?, tool_counts = ?,
        last_tool = coalesce(?, last_tool), last_msg = ?, bg_open = ?, transcript = ?, offset = ?, size = ? where id = ?`)
        .run(s.entry, s.model, s.first, s.last, s.input, s.output, s.cacheRead, s.cacheNew, s.context, s.compactions,
          JSON.stringify(s.tools), s.lastTool, s.lastMsg || null, JSON.stringify(s.bg), fileKey, end, st.size, id);
      for (const [repo, number, at] of prs) db.prepare('insert or ignore into session_prs (session_id, repo, number, at) values (?, ?, ?, ?)').run(id, repo, number, at);
      parsed++;
    }
  }
  return parsed;
}

// The subagents of each session. Claude Code keeps one transcript and one small record for each subagent, below
// <session>/subagents/. The scan takes from the record: the type, the model and the end mark. It takes from the
// transcript: the times, the token counts and the names of the tools. It does not take the description of the
// record, and it does not take the prompt or an answer. A subagent that a subagent started has the id of its parent in its record;
// the scan keeps it only when the transcript of that parent is in the same folder. A subagent leaves the store when its file has no change for one day.
export function scanSubagents(db, now = Date.now()) {
  const root = path.join(claudeDir(), 'projects'); const since = now - 86400000; const word = (v) => (typeof v === 'string' && NAME.test(v) ? v : null);
  const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  let n = 0; const seen = [];
  for (const folder of dirs(root)) for (const session of dirs(path.join(root, folder))) {
    if (!NAME.test(session)) continue;
    const dir = path.join(root, folder, session, 'subagents'); let files = []; try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      const id = /^agent-([A-Za-z0-9_-]{1,80})\.jsonl$/.exec(f)?.[1]; if (!id) continue;
      const file = path.join(dir, f); let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs < since) continue;
      seen.push(id);
      const row = db.prepare('select * from subagents where id = ?').get(id);
      // A transcript with no new line is not read again. The desktop app touches old files, so the time of a file says little.
      if (row && row.finished && row.size === st.size) continue;
      let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${id}.meta.json`), 'utf8')) || {}; } catch { /* no record yet */ }
      if (row && row.size === st.size) { if (meta.finished === true) db.prepare('update subagents set finished = 1 where id = ?').run(id); continue; }
      const a = row && row.offset <= st.size ? row : { first_at: null, last_at: null, tokens: 0, context_tokens: 0, tool_calls: 0, last_tool: null, last_msg: null, offset: 0, model: null };
      let end = a.offset;
      for (const { line, end: e } of linesFrom(file, a.offset, st.size)) {
        end = e;
        // The time of a line is its last "timestamp" field. Only a line of the model is parsed.
        const k = line.lastIndexOf('"timestamp":"'); const t = k < 0 ? null : line.slice(k + 13, k + 37);
        if (t && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(t)) { if (!a.first_at || t < a.first_at) a.first_at = t; if (!a.last_at || t > a.last_at) a.last_at = t; }
        if (!line.includes('"type":"assistant"')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        const m = o.type === 'assistant' && o.message; if (!m || !m.usage) continue;
        if (word(m.model) && m.model !== '<synthetic>') a.model = m.model;
        const key = word(m.id || o.uuid);
        if (!key || key !== a.last_msg) { // one answer of the model is in more than one line: count its tokens one time
          a.last_msg = key; const u = m.usage; const num = (v) => (Number.isFinite(v) ? v : 0);
          a.tokens += num(u.input_tokens) + num(u.output_tokens) + num(u.cache_creation_input_tokens);
          a.context_tokens = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
        }
        for (const c of Array.isArray(m.content) ? m.content : []) if (c && c.type === 'tool_use' && word(c.name)) { a.tool_calls++; a.last_tool = c.name; }
      }
      if (!a.first_at) a.first_at = a.last_at = new Date(st.mtimeMs).toISOString();
      const parent = typeof meta.parentAgentId === 'string' && files.includes(`agent-${meta.parentAgentId}.jsonl`) && /^[A-Za-z0-9_-]{1,80}$/.test(meta.parentAgentId) ? meta.parentAgentId : null;
      insert(db, 'subagents', { id, session_id: session, type: word(meta.agentType), model: a.model || word(meta.model), first_at: a.first_at, last_at: a.last_at, finished: meta.finished === true,
        tokens: a.tokens, context_tokens: a.context_tokens, tool_calls: a.tool_calls, last_tool: a.last_tool, last_msg: a.last_msg, offset: end, size: st.size, parent_id: parent });
      n++;
    }
  }
  // A row leaves the store when its file has no change for one day.
  for (const r of db.prepare("select id from subagents where source = 'claude'").all()) if (!seen.includes(r.id)) db.prepare('delete from subagents where id = ?').run(r.id);
  return n;
}

// A claim says "this finding is in work" (bin/control claim). The command does not know its session. The scan
// finds it: the session of the same project with a Bash call in the two minutes around the claim. With two
// sessions in one project in the same minutes, the nearest call wins; the card shows the session, so a wrong one is visible.
export function linkClaims(db) {
  for (const c of db.prepare('select * from claims where session_id is null').all()) {
    const t = Date.parse(c.at); const from = new Date(t - 30000).toISOString(); const to = new Date(t + 120000).toISOString();
    // The claim holds the project. A session of the project can work in the main folder or in a worktree of it.
    const hit = db.prepare(`select e.session_id from events e join sessions s on s.id = e.session_id where s.project = ? and e.event = 'PostToolUse' and e.tool = 'Bash' and e.at between ? and ?
      order by abs(julianday(e.at) - julianday(?)) limit 1`).get(c.root, from, to, c.at);
    if (hit) db.prepare('update claims set session_id = ? where finding_id = ?').run(hit.session_id, c.finding_id);
  }
}
