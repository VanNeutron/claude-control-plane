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
- Kanban boards are in WAL mode. Python with `mode=ro` failed ("unable to open database file") while no `-shm` file existed. A plain `readOnly` connection of Node makes the files `-wal` and `-shm` when they are not there, so each database of Hermes, a board too, is opened by the rule of section 8: no file may appear beside it.
- Hermes tells plugins and shell hooks when it waits for a person (`on_human_input_request`, `on_human_input_resolved`). Read in the source, not yet tried in a real run (section 10).

## 3. What the store keeps
Ids, source, parent, model, times, counts, tool NAMES, context tokens and window, project, card id, card title, stage, pull request number, and the KIND of a wait. For files: path, lines, characters, limit.

## 4. What it never keeps
No message, prompt, answer, reasoning, tool input or output, subagent goal, memory text, or question. No body, comment, hand-over, error or attachment of a card. `tool_calls` is read for the name only. SCAN-2 plants a secret in each of these places for Hermes too, and fails if the store holds it. The control plane never writes to Hermes.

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
Cards, stages and waits are in sections 9 and 10, files and drift in section 11.

**The switch.** `hermes` in `config/thresholds.json`, false by default; only the value `true` turns it on. Off: the scan opens no file of Hermes (HERMES-3), and the rows of an earlier scan leave the store. The folder is `~/.hermes`; a test sets `CONTROL_HERMES_DIR`.

**What it reads.** `COLUMNS` in `src/hermes.mjs` is the full list. From `model_config` it takes two numbers. SQLite itself takes the name and the ids out of each call in `tool_calls`, so the arguments never come into the code of the scan. No other column with text is read.

| In the store | From Hermes |
|---|---|
| `source` | `hermes`; each row of Claude Code has `claude` |
| `kind` | `main` for a chat. `headless` for the sources with no person in them: `oneshot`, `cron`, `kanban` (the worker of a card), `tool`, `webhook` and `push`. A source that is not one word, or a missing column: empty, and the row is not on the page. A subagent is in the table `subagents` |
| `entrypoint` | The source as Hermes names it (`local`, `telegram`, `oneshot`, ...) |
| `project`, `cwd` | The project or worktree that holds the folder of the session; empty if there is none. Never the folder itself |
| `session_id`, `parent_id` of a subagent | The session at the top, and the subagent that started it |
| `last_at` | `max(messages.timestamp)`, or the start when there is no message |
| `ended_at` | The end of the session. Hermes writes it minutes late for a `kanban` session, so until then the end of the run on the board counts (HERMES-15) |
| `running_tool` | The first call of the newest assistant message with calls that has no result yet. Empty after the end, after a later message, and for a call that was taken back (`active = 0`) |
| `last_tool` | The last call of that message |
| `context_tokens`, `context_window` | The two numbers of section 2. 0 and empty while Hermes did not write them |
| The token counts, `tool_calls` of a subagent | The counts of `sessions` |

Not read for Hermes: `compactions`, `tool_counts` and `files_edited` keep their default. A session stays for 14 days after its last sign of life, a subagent for one day.

**It writes nothing to Hermes.** Measured on 2026-12-23 with Node 26: a `readOnly` connection to a database in WAL mode MAKES the files `-wal` and `-shm` when they are not there, and leaves them. So with no `-wal` file (no process has the database open) the scan opens it as `immutable`, which makes no file. A `-wal` with no `-shm` is not opened. One gap stays: when Hermes closes its database between this check and the open, SQLite can make the two files, both without data. As each reader does, a read of an open database marks its place in the `-shm` file.

**When something is wrong.** A database that is locked or damaged keeps its old rows and gives an error of the scan, in words of the control plane and never in words of SQLite; the error names the profile or the board. A read that fails for another reason than a lock is tried one more time after 50 milliseconds, because the files of a database can change between two looks. The other databases are read. A missing column gives fewer facts and one finding, `hermes-columns`.

**The JSON of the dashboard.** Each session and each subagent has `source` and `runningTool`.
- `projects[].sessions` stays the list of the main sessions; the chats of Hermes in that project come after the ones of Claude Code.
- `projects[].headless` is new: the headless runs of Hermes. `live`: it runs. `silent`: no end, no sign of life for `sessionActiveMinutes` and no live subagent. That can be a run that died, or one tool that takes long: `runningTool` names it. A run stays for 10 minutes after its end, a silent one for 12 hours after its last sign of life.
- `noProject.sessions` and `noProject.headless` are new: the same two lists for the sessions in no project. `totals` does not count them.

The page in `web/` draws a chat of Hermes as a main session, and the findings of sections 9 and 10. It does not draw `headless`, `cards` and `noProject` yet.

## 9. Cards, stages and waits: as built (`src/hermes.mjs`)
**What it reads.** `~/.hermes/kanban.db` (the board `default`) and `~/.hermes/kanban/boards/<name>/kanban.db`; a folder that starts with `_` or `.` (`_archived`) is not read. `COLUMNS` names the columns of `tasks`, `task_runs` and `task_events`. From the metadata of a run SQLite takes four fields: `published_pr`, `head`, `review_outcome` and `worker_session_id`; from the event `owner_admitted` the session id. For a card in `blocked` or `triage` it also reads the kind and the run number of the newest event that stopped it or set it free, and whether that event is only a later label (`classified_in_place`); never the reason. The commit (`head`) and the branch find the pull request and are not kept.

**What it keeps**, in `hermes_cards`: the board, the card id, the title (200 characters), the project (from the folder of the card, by the rule of section 8), the stage on the board, running, lost, done and approved (yes or no), the kind of the wait, the pull request number, the session id of the last run, and three times. A card that is done leaves after 14 days, an archived one at once.

| Stage | When |
|---|---|
| `queued` | `todo`, `ready`, `scheduled`, `triage`; or `blocked` by a person, not by a run (a parked card: no wait, also when an older run asked or failed) |
| `building` | `running`, and its process is there |
| `committed` | In review, also while the reviewer runs; and done, but not merged |
| `ci` | A check of its open pull request runs, on the head commit and not from a fork |
| `merged` | GitHub says that its pull request is merged |
| `stopped` | The board says `running`, but the process is gone: "stopped without a word". Not one of the five stages: `stageIndex` says where the card stood |

*The process* is gone when `ps` does not list the number of the run, when it is a zombie, or when its start does not fit the start of the run (from 2 minutes before to 10 minutes after): then the number belongs to another process. A run with no number is gone when its claim ended. A board that is shared with another computer is not supported: its processes cannot be seen.

*The pull request* is the one that the hand-over names, only if it is in the repository of the project; else the newest one with the branch of the card or with the commit of its hand-over. Its state comes from the `gh` step of the scan, so with no GitHub, or before the first read, the card stays `committed` with no wait.

| Wait | When |
|---|---|
| `question` | The newest block came from a run of a worker, with a question (`needs_input`, or no kind); also in `triage` after the same question again |
| `capability`, `transient` | The same, with this kind |
| `gave_up` | The newest stop came from Hermes, after runs that failed |
| `merge` | Done and approved, and its pull request is open and not held (a draft, or "not for merge" in its title). With no pull request: its branch has a commit from after the start of the card that is not merged |

*Parked or asked.* When a person blocks a card that does not run, Hermes writes a `blocked` event with no run, or, with a reason, with a run that ends in the second in which it starts. Both are no wait. The process number does not help: Hermes clears it for each run that ended. One limit: when a person blocks a card while its worker runs, the board looks the same as a question of the worker, and the card shows `question`. On a board whose events cannot be read, the last run decides.

A card that waits stays where it stood: `committed` if its last hand-over was a request for a review, else `building`.

Approved: the last run says `review_outcome: approved`, or the last hand-over before the end was a request for a review. A card that its builder closed is approved only with `review_outcome: not_needed`: a small card has no review. A local branch that was merged as another commit (a squash) waits until the branch is deleted, or until a pull request with its name or commit is merged.

**Findings.** Each wait is a blocking finding: `merge` has priority 2, the others priority 1. A stopped card is a clean-up finding. A finding names the card, its title and its board, and never the question. A card in no project has a finding of `global`.

**In the JSON.** `projects[].cards` and `noProject.cards`: `id`, `board`, `title`, `stage`, `stageIndex`, `done`, `live`, `lost`, `wait`, `session`, `agents`, `startedAt`, `endedAt`, `pr`, and `change` (the pull request, as in `otherChanges`). A card that is done stays for 2 hours after its end or its merge, and as long as it waits. The totals do not count cards. Tests HERMES-11 to HERMES-16.

## 10. The waits of a chat: the recorder (`hooks/hermes-wait.sh`)
Hermes gives a shell hook the events `on_human_input_request` and `on_human_input_resolved`: an approval, a password (`sudo`), a question (`clarify`) or a form (`elicitation`). Their JSON also holds the prompt. The recorder appends one line to `hermes-waits.jsonl` in the data folder (mode 600): the event (`request` or `resolved`), the kind, the session id and the time. It never writes the prompt, and a field that is not one word gives no line (HERMES-17). It prints nothing, because Hermes reads the output of a hook, and exits 0 on each error. `bin/install` does not install it; the README has the lines for the config of Hermes.

The scan moves the lines into `hermes_waits` and marks the session (`waiting`); the wait of a subagent marks the session at the top. A wait ends with its answer, with the end of its session, with a message more than 30 seconds after the request, or after 12 hours. A session that waits stays on the page and has a finding of priority 1 (HERMES-18). With the switch off, the lines are deleted and not read. The scan sends no notification for a chat that waits: Hermes asks by itself.

## 11. Files and drift: as built (`src/context.mjs`, `src/findings.mjs`, `src/audit.mjs`)
**What counts**, only with the switch on. The default profile is `~/.hermes`, another one is `~/.hermes/profiles/<name>`.

| Kind | File | Limit |
|---|---|---|
| `hermes_memory`, `hermes_user` | `memories/MEMORY.md` and `memories/USER.md` of each profile | Characters |
| `soul` | `SOUL.md` of each profile | Growth |
| `agents` | `AGENTS.md` of each profile, and the one at the root of a project (not one that is a link to `CLAUDE.md`) | Growth |
| `handover` | `HANDOVER.md` and `HANDOFF.md`, at the root or in `docs/` of a project, in any letter case. Each file has a row; when one is a link to the other, there is one row, with the name `HANDOVER.md` | Growth |
| `skill` | Each `SKILL.md` in `skills/` of a profile and in the folders `skills.create_dir` and `skills.external_dirs` of its config. Not a skill that Hermes brought (`.bundled_manifest`, `.curator_suppressed`), not one of its hub (`.hub/lock.json`), not an archived one. Only the `SKILL.md`, not the other files of a skill | Growth |

The store keeps the path, the kind, the lines, the bytes and, for the first row, the characters and the limit (`context_files.chars`, `char_limit`), and one row each day in `context_history`. A file that two profiles share counts one time. A file whose real place is in a folder of `neverOpen` is not opened. With the switch off, no file of Hermes is opened, and the rows and their history leave the store (HFILE-7).

**The limits of the memory** come from `config.yaml` of the profile (`memory.memory_char_limit`, `memory.user_char_limit`), else from the defaults of Hermes, 2200 and 1375. That file can hold keys: the scan reads it in memory and takes these two numbers and the folders of the skills, nothing else (SCAN-2 plants the secret in it). It is read by a few lines of code and not by a YAML reader, so a value in a rare form (an anchor, a variable) counts as not set. The characters are counted as Hermes does: the entries with no space around them, each one time, with the sign between them. At 90% (`hermesMemoryPct`) a finding names the numbers and no text.

**Growth** is for each instruction file and decision log, also of Claude Code and also with the switch off; not for the memory of Hermes, which has its own limit. A finding opens when a file has more than 25 lines (`growthLines`) and more than 10% (`growthPct`) more than 7 days ago (`growthDays`). The base is the row of `context_history` from that day, or the newest one before it if the Mac was off, but not one older than 14 days. With less history there is no finding. The finding closes by itself when the size of 7 days ago is near the size of now. A `CLAUDE.md` counts with its imports, a rules folder as one.

**The audit** (the checks with no model, and the run with a model) also gets `AGENTS.md`, `SOUL.md` and the skill with the folder name `software-factory`; the name is in the code and not a setting. It never gets the memory folder of a profile. The check is on the real path, so an import in a `CLAUDE.md` or a link does not lead there, also with the switch off (HFILE-9). A change of one of the files of `~/.hermes` makes each project due, as a change of `~/.claude/CLAUDE.md` does.

**In the JSON.** `contextFiles` and `globalFiles` have the new kinds, with `chars` and `charLimit` (null for the others). The page in `web/` shows their lines, not the characters. Tests HFILE-1 to HFILE-12.
