# Spec: the state store and the scan

Tier: Sensitive. It adds a hook to each Claude Code session on the Mac, a background job, and a store that reads session data of all projects.

## 1. What it does
Each 30 seconds a small job reads the state of all Claude Code work on the Mac and writes it into one local database. No model call. The notifications, the audit and the dashboard only read that database.

## 2. The parts
| Part | Form |
|---|---|
| Code | Node 26, no package from npm. `node:sqlite` is the database driver. Code in `src/`, tests in `test/` (`node --test`), CI in `.github/workflows/gates.yml` |
| Store | One SQLite file in `~/Library/Application Support/claude-control/`, mode 600, in no git repository |
| Scan | `bin/control scan`: one short process each 30 seconds, started by a launchd agent of the user (`ca.grunertlabs.claude-control.scan`). No process stays in memory between two scans. launchd counts its interval from the end of a scan, so the interval in the agent is 20 seconds (a scan takes 6 to 13 seconds) |
| Session hook | One script, `hooks/report.sh`. It appends one line to `events.jsonl` beside the store. It is registered in `~/.claude/settings.json`, async, for: SessionStart, SessionEnd, Stop, StopFailure, SubagentStart, SubagentStop, PreCompact, PostCompact, Notification, PostToolUse |
| Limits helper | One script, `hooks/limits.sh`. The status line command gives it the status line JSON of Claude Code. It writes `limits.json` beside the store |
| CLI | `bin/control status` prints what the store holds, for a check without the dashboard |

## 3. What the scan reads, and what it stores
| Source | Stored |
|---|---|
| Hook events | Session id, the root of the git repository or worktree where the session started (the hook asks git for it; never the folder of the moment, never a folder below the root; the store keeps it only if it is a known project or worktree), event name, time, permission mode, name of the tool (PostToolUse), and the one-word fields of Claude Code `agent_type`, `notification_type`, `source`, `reason` and `trigger`. A value that is not one word is dropped |
| Transcripts (`~/.claude/projects/`) | For each session: model, first and last time, token counts, context fill, number of compactions, count of calls for each tool (the edit calls give "N edits"; a count of distinct files would need the file paths, which the store must not hold). Read in memory; nothing else is kept. The store knows a transcript file by a hash of its path, because the path has the start folder of the session in its name |
| Subagents | For each subagent of a session, from its transcript and its record below `<session>/subagents/`: its id, the id of its session, its type and its model (one word each), the first and last time, the end mark, token counts, context fill, the count of tool calls, the name of the last tool, and the id of the subagent that started it (kept only when the transcript of that subagent is in the same folder). Not its description, not its prompt, not an answer. A subagent leaves the store when its file has no change for one day |
| Transcripts, work in progress | The pull requests that a session made (repository and number, from the `pr-link` line). The background commands of a session that are still active (Bash calls only): for each one the id of its tool call and its start time, from the flag `run_in_background` and the notification of its end. Not the command, not its description, not the summary of the notification |
| Runner (`.runner/status.json`, `.runner/sessions/*.json`, `.runner/queue.md`) | Workstreams: item id, title, backlog id, branch, worktree, model, process, stage, commits, peak memory, cost, start, end, result, and "blocked: yes or no". Queue items with their mark |
| `ps` | CPU and memory of each runner tree and of the machine, one sample each scan, kept for 7 days |
| `git` in each repository of the projects folder | Branches, worktrees, changes that are not committed (a count), commits that are not pushed (a count), merged branches that are not deleted, the state of the default branch, the last 50 commits (id, time, subject) |
| `gh` (read only) | For each branch with a workstream or an open pull request (only a run with the event `push`, `schedule` or `workflow_dispatch` is a run of the default branch, because a run of another event can carry the branch name of a fork): the runs with status, conclusion, job in progress, name of the failed job, start and duration. Each scan while a run is active; each 10 minutes if not |
| `gh` pull requests | For each open pull request and the newest closed ones: number, branch, state, draft, title, head commit, times, and the COUNT of its comments by a person (not by a bot). The text of a comment is read to count it and is not kept. The title is kept and shown |
| Plan limits | From `limits.json`: for each window its name, the percent used, the time of its reset and the time of the read. A window with no number is dropped. Three writers can make the file: the status line helper (the `rate_limits` of the status line JSON), `bin/control limits` (a session gives the name, the percent and the reset time of each limit), and the dashboard server when the switch `planLimits` is on (rule 9). The scan makes no network call for this and reads no token |
| Claims | `bin/control claim F-<id> [--pr <number>]`, run by a session: the finding id, the project (only a project that the scan knows; the command refuses each other folder), the pull request number, the time. The scan adds the session id |
| Backlogs | Items with id, title, detail and status from `docs/backlog.md` and `.runner/queue.md`, by one parser for each known format. For a project with no backlog file: the open GitHub issues, read with the pull requests: the number and the title. The text of an issue is not read |
| Context files | Lines and bytes of the global and project `CLAUDE.md` (with imports), `MEMORY.md`, rules folders, decision logs; one row each day for the growth rate |
| Result file of the audit (`bin/control audit` writes it, `docs/specs/phase-4-audit.md`) | From `audit.json` in the data folder: for each finding that the scan accepts, the project, the kind, the two files as the scan names them (the instruction files of `context_files`, with a rule file and an imported file by its own name) and the two line numbers. The time of the file, and the counts of kept and dropped findings. No other field of the file. The scan reads the file and never writes, moves or deletes it |
| Audit runs | Written by `bin/control audit` (`docs/specs/phase-4-audit.md`, section 2), one row for each run: the project folder (or `global`), the start time, the seconds, the token counts (input, from the cache, to the cache, output), the result (`ok`, `failed`, `refused`), the time-out mark, a hash of the paths, sizes and times of change of the instruction files, and the counts of kept and dropped findings. No text of the answer and no text of the prompt |
| Findings | The scan makes the findings that need no model (categories repo, CI, harness, instructions by size, backlog by format). A finding closes when its condition is false |

## 4. Privacy and security rules (binary)
1. The store holds no prompt text, no assistant text, no file content, no command text and no path of a file that a session read or edited.
2. Text that the store does hold comes only from: git (branch names, commit subjects, the remote address with no user name or token), GitHub (workflow names, job names, the titles of pull requests and of open issues), the runner itself (its state and its stop reason), the runner queue and backlogs (item titles and detail), and file names of context files.
3. The text of the question of a blocked runner is not copied into the store. The store holds "blocked" and the path of the file with the question.
4. A folder of `neverOpen` in the projects folder (a config value, empty by default) is never opened.
5. The hook script writes only the fields of section 3. It never writes `tool_input`, `tool_response`, a prompt or a message. The limits helper writes only the three numbers and the name of each window: no folder, no path, no model and no session of the status line JSON.
6. The writes into the store that are not the scan are `bin/control claim`, which writes one row with numbers and a folder root, and `bin/control audit`, which writes one row of names and numbers for each run. `bin/control limits` and the limits helper write `limits.json` beside the store: names and numbers only. `bin/control audit` writes `audit.json` beside the store: the fields of section 3 of the audit spec only. The scan never writes into a project folder, a `.runner/` folder or `~/.claude/`. It never runs `git fetch`, `git push` or a `gh` command that changes something. Each git call turns off `core.fsmonitor` and `log.showSignature` (`GIT_SAFE`), so the config of a repository cannot start a program by these keys.
7. The hook cannot stop or slow a session: it is async, has a timeout of 5 seconds, and exits 0 on each error.
8. The store, `events.jsonl` and `limits.json` are readable by the user only (mode 600; the folder 700).
9. The scan makes no network call except `gh` to GitHub. One more call can exist, in the dashboard server and not in the scan, and only when the switch `planLimits` is true (it is false by default). Then each 10 minutes the server asks `https://api.anthropic.com/api/oauth/usage` for the plan limits, with the sign-in token of Claude Code from the macOS keychain. This address is not a documented API: it can change or stop. The token stays in the memory of the server process: it is in no file, no log and no table, and it goes to that one address only. The server never renews the token. It reads the keychain one time for each token, and at most each 30 minutes when the token is old or refused. Only the name, the percent and the reset time of each limit are kept. USAGE-1 to USAGE-4 prove these points. USAGE-5 proves that with the switch off there is no keychain read and no request.
10. One scan uses less than 300 MB of memory and ends in less than 30 seconds (the first scan of a new store can take longer); a scan that is still active when the next one starts makes the next one exit.

## 5. Acceptance (each is true or false)
- A1. With two runners active in two projects, `bin/control status` shows each session with its correct stage, memory and CI state at most 60 seconds after a change.
- A2. A new Claude Code session in a project is in the store at most 60 seconds after its start, and is marked ended after its end.
- A3. A test plants a known secret string in a prompt, a file, a command and a blocked question of a fixture; after a scan the string is in no table of the store and not in `events.jsonl`. The test fails when a rule of section 4 is broken (mutation checked).
- A4. A test confirms that the scan of a fixture repository changes no file in it (pre-populated, then unchanged).
- A5. A finding for a left-behind worktree opens in the scan after the worktree is made and closes in the scan after it is removed.
- A6. With the launchd agents unloaded and the hook entries removed, no part of the control plane runs (the removal steps are in the README).
- A7. The scan reports a backlog format that it cannot read as a finding, not as an empty list.
