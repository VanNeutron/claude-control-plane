# Spec: Hermes as a second source of the control plane

Tier: Sensitive. It reads the database that also holds the user's conversations with Hermes. Status: the maintainer said yes on 2026-12-23, to the spec and to the start.

## 1. Goal
Sessions, headless runs, subagents, stages, "waits for you" and drift are measured for Hermes as they are for Claude Code. Off by default (`hermes` in `config/thresholds.json`), because the repository is public and most users have no Hermes.

## 2. What was measured on 2026-12-23 (Hermes on one Mac)
A headless run with two parallel subagents and a headless `builder` run were sampled about once a second.
- `~/.hermes/state.db` and `~/.hermes/profiles/<name>/state.db`, table `sessions`: a row appears when a run starts. `source` is `oneshot` (headless), `subagent`, `local`, `telegram` or `cron`. `parent_session_id` names the parent. Token and call counts change during the run, about 1 to 2 seconds after each step. `ended_at` and `end_reason` close it.
- Tool that runs now: the newest message is an assistant message with `tool_calls` and no result yet. `messages.tool_name` alone names the tool before it.
- Last sign of life: `max(messages.timestamp)`. Do NOT use `sessions.last_activity_at`: it stayed at the start of the turn for the whole run.
- Context: `model_config._usage_anchor.prompt_tokens` of `model_config._context_route.context_length`. Seen live on the headless run; on a subagent only after it ended.
- Memory: one shared Hermes process carries the runs (about 0.9 GB with everything in it). There is no true figure for one run.
- A subagent has no type, and its `cwd` is the folder of its parent, not the folder it works in.
- Kanban boards are in WAL mode. Python with `mode=ro` failed ("unable to open database file") while no `-shm` file existed. `mode=rw` with `pragma query_only=1` worked. Node `readOnly` worked, but only tried with the `-shm` file there (section 8 has the case without it).
- Hermes tells plugins when it waits for a person (`on_human_input_request`, `on_human_input_resolved`). Read in the source, not yet tried.

## 3. What the store keeps
Ids, source, parent, model, times, counts, tool NAMES, context tokens and window, project, card id, card title, stage, pull request number, and the KIND of a wait. For files: path, lines, characters, limit.

## 4. What it never keeps
No message, prompt, answer, reasoning, tool input or output, subagent goal, memory text, or question. `tool_calls` is read for the name only. SCAN-2 plants a secret in each of these places for Hermes too, and fails if the store holds it. The control plane never writes to Hermes.

## 5. Shown but not stored
The question of a blocked card and the short label of a subagent. The backend of a private front end reads them on the same Mac when its page asks, and saves them nowhere. This repository does not read them.

## 6. Files and drift
- Memory and user profile against Hermes' own character limits (`memory_char_limit`, `user_char_limit`): a finding at 90%.
- `SOUL.md`, `AGENTS.md`, handover files and the skills that the user or Hermes wrote: size and growth. Bundled skills do not count.
- Any instruction or decision file, Claude Code's too: a finding when it grows more than 10% and more than 25 lines in 7 days.
- The model audit (conflicts, duplicates, dead paths) also gets `AGENTS.md`, `SOUL.md` and the factory skill. It does NOT get Hermes' memory or user profile.

## 7. Limits
- The scan runs every 30 seconds, so a Hermes row can be that old, like a Claude Code row today.
- A chat about several projects is shown under none, unless its folder or card names one.
- Memory is one figure for Hermes as a whole; the rows leave that column empty.
- A new Hermes version can change its tables. A missing column gives fewer facts and one finding, never a failed scan.

## 8. Sessions, headless runs and subagents: as built (`src/hermes.mjs`)
Sections 3 and 6 name more than this part has. Cards, stages, waits, pull requests, files and drift are later parts.

**The switch.** `hermes` in `config/thresholds.json`, false by default; only the value `true` turns it on. Off: the scan opens no file of Hermes (HERMES-3), and the rows of an earlier scan leave the store. The folder is `~/.hermes`; a test sets `CONTROL_HERMES_DIR`.

**What it reads.** `COLUMNS` in `src/hermes.mjs` is the full list. From `model_config` it takes two numbers. SQLite itself takes the name and the ids out of each call in `tool_calls`, so the arguments never come into the code of the scan. No other column with text is read.

| In the store | From Hermes |
|---|---|
| `source` | `hermes`; each row of Claude Code has `claude` |
| `kind` | `main` for a chat. `headless` for the sources `oneshot`, `cron` and `kanban` (`kanban` is the worker of a card, seen on 2026-12-23). A source that is not one word, or a missing column: empty, and the row is not on the page. A subagent is in the table `subagents` |
| `entrypoint` | The source as Hermes names it (`local`, `telegram`, `oneshot`, ...) |
| `project`, `cwd` | The project or worktree that holds the folder of the session; empty if there is none. Never the folder itself |
| `session_id`, `parent_id` of a subagent | The session at the top, and the subagent that started it |
| `last_at` | `max(messages.timestamp)`, or the start when there is no message |
| `running_tool` | The first call of the newest assistant message with calls that has no result yet. Empty after the end, after a later message, and for a call that was taken back (`active = 0`) |
| `last_tool` | The last call of that message |
| `context_tokens`, `context_window` | The two numbers of section 2. 0 and empty while Hermes did not write them |
| The token counts, `tool_calls` of a subagent | The counts of `sessions` |

Not read for Hermes: `compactions`, `tool_counts` and `files_edited` keep their default. A session stays for 14 days after its last sign of life, a subagent for one day.

**It writes nothing to Hermes.** Measured on 2026-12-23 with Node 26: a `readOnly` connection to a database in WAL mode MAKES the files `-wal` and `-shm` when they are not there, and leaves them. So with no `-wal` file (no process has the database open) the scan opens it as `immutable`, which makes no file. A `-wal` with no `-shm` is not opened. One gap stays: when Hermes closes its database between this check and the open, SQLite can make the two files, both without data. As each reader does, a read of an open database marks its place in the `-shm` file.

**When something is wrong.** A database that is locked or damaged keeps its old rows and gives an error of the scan, in words of the control plane and never in words of SQLite; the error names the profile. The other databases are read. A missing column gives fewer facts and one finding, `hermes-columns`.

**The JSON of the dashboard.** Each session and each subagent has `source` and `runningTool`.
- `projects[].sessions` stays the list of the main sessions; the chats of Hermes in that project come after the ones of Claude Code.
- `projects[].headless` is new: the headless runs of Hermes. `live`: it runs. `silent`: no end, no sign of life for `sessionActiveMinutes` and no live subagent. That can be a run that died, or one tool that takes long: `runningTool` names it. A run stays for 10 minutes after its end, a silent one for 12 hours after its last sign of life.
- `noProject.sessions` and `noProject.headless` are new: the same two lists for the sessions in no project. `totals` does not count them.

The page in `web/` draws a chat of Hermes as a main session. It does not draw `headless` and `noProject` yet.
