# Claude Code control plane: design

This file is the design of the control plane. Read all of it before you change the design. When a design fact changes, update this file.

## 1. What this is

A local visibility layer over all Claude Code work on one Mac: each project, each main session, each headless runner, the backlogs, the commits, CI and the health of the harness itself.

A person who runs many projects at the same time works with Claude in Claude Code. A runner skill can start parallel headless sessions for backlog items. The control plane shows, across all projects, what runs, what waits, what was left untidy, and where the harness has drifted.

## 2. Principles

1. **Visibility only.** The dashboard shows the health of the development pipeline. The user fixes a problem at its source, in Claude Code. The dashboard does not fix things. The page has two writes, both into the store only: a mark on a finding, and a backlog request. A session of the project writes a request into its backlog file (`docs/specs/backlog-requests.md`).
2. **Conversation stays in Claude Code.** Model choice, effort, the browser and all dialogue happen there. The control plane never sends a prompt into a live session.
3. **Never edit instruction files.** The control plane reads CLAUDE.md files, rules, memory and decision logs. It never writes to them. It reports a finding with evidence and a suggested fix in words.
4. **State first, screens second.** All data goes into one local store. The notifications, the brief and the dashboard are views of that store.
5. **Push before pull.** A thing that waits silently (a failed CI run, a blocked runner) gives a notification. The dashboard is the place for detail.
6. **Prevent at the source, monitor the exceptions.** Where the harness can stop a problem, change the harness. The dashboard shows the cases where prevention failed.
7. **Local first.** It runs on the Mac as a background service that survives a restart. The dashboard binds to 127.0.0.1 and is for a browser on the same Mac only. No cloud dependency. The frequent scan uses no model tokens.
8. **Names and numbers only.** For each session the store holds the model, the times, the tokens, the context fill, the compactions, and tool names with counts. It holds no prompt text, no file content, no command text and no file name of a session. A notification gives the project and the title of a finding, not the text of a question.
9. **Verify Claude Code facts against the current docs.** Hook names, file locations and size guidance change. Check https://code.claude.com/docs before you rely on a fact in this file.

## 3. What a runner writes

The runner features read files that a runner skill writes in `.runner/` of a project. A runner that does not write them gives empty runner panels; the rest works.

- **Workstreams.** Each backlog item is a workstream with five stages: queued, building, committed, CI, merged.
- **Status record.** A runner writes `.runner/sessions/<run>.json` when it starts, at each milestone and when it ends: item, title, branch, worktree, model, process id, start time, stage, commit count, pushed, peak memory, blocker, end time and result. `.runner/status.json` holds the state of the runner. `.runner/queue.md` holds the queue (`## [open|done|blocked|waiting] <id>: <title>`). `.runner/BLOCKED.md` holds the question of a blocked item.
- **Branch names** carry the backlog number (for example `feature/38-address`), so that commits and CI runs link to a workstream.
- **Blockers go to the main session.** The control plane shows that an item is blocked and the file that holds the question. It does not copy the question.

## 4. The store and the scan

One SQLite file (`node:sqlite`) holds: projects, sessions, subagents, workstreams, runner state, branches, worktrees, commits, CI runs, pull requests, backlog items, context files, plan limits, audit runs, claims, findings and machine samples. `docs/specs/phase-2-store-and-scan.md` lists each field and the privacy rules.

A scan runs each 30 seconds, with no model call:

- **Sessions.** A user-level hook reports each session event (start, end, stop, subagent start and stop, compaction, notification, tool use). The scan reads the session transcripts for model, context fill, compactions and token use.
- **Runners.** The status records of section 3. CPU and memory of each runner tree with its child processes, and of the Mac.
- **Git.** For each project: branches, worktrees, uncommitted changes, unpushed commits, merged branches that are not deleted, the state of the default branch.
- **CI.** For each branch with work: queued, running (current job), passed, failed (failed job), with the run time against the recent runs of the same workflow. A run can hang when it is active for more than 2 times the usual time of its workflow, and not before 5 minutes; a workflow with fewer than 3 green runs has a limit of 20 minutes. A workflow whose usual time on pull requests is above 5 minutes is a finding too. The numbers are in `config/thresholds.json`.
- **Backlog.** Each `docs/backlog.md` (or `backlog.md`, `BACKLOG.md`) as items with id, title, detail and status. A project with no backlog file can use its open GitHub issues.
- **Context files.** Lines and bytes of the global and each project CLAUDE.md with its imports, the auto memory, the rules folders and decision logs, with a growth rate.

The projects are the git repositories directly in one parent folder (`projectsDir` in `config/thresholds.json`). A folder named in `neverOpen` (config, empty by default) is never opened.

## 5. Findings

A finding has: project, category (instructions, friction, backlog, harness, repo, cost, CI), severity (blocking or cleanup), title, evidence, a suggested fix in words, and the time it was first seen. A finding closes by itself when its condition is false, because the fix happens at the source.

| Category | Finding | Severity |
|---|---|---|
| repo | A worktree that a runner left behind; worktrees with no active work; merged branches that are not deleted; branches whose remote branch is gone; unpushed commits; no remote; changed files with no active session | cleanup |
| repo | A `.env` file that git does not ignore (the file is never opened) | blocking |
| ci | The newest run of a workflow on the default branch is red (with the age of the evidence) | blocking |
| ci | A run that takes more than twice its usual time and more than 10 minutes | cleanup |
| harness | A runner item that is blocked; a change that waits for the merge; a session that waits for a permission or for input | blocking |
| harness | A runner session that ended with no result; a scan with errors; a scan that is slow; old or missing plan limits (only with `planLimits` on) | cleanup |
| backlog | A backlog file in a format that no parser reads | cleanup |
| instructions | A CLAUDE.md over the line guide; a MEMORY.md over its load limit; a path in an instruction file that is not on the disk; an audit finding (conflict, duplicate, dead reference); an audit that did not run for 9 days | cleanup |

The dashboard ranks findings in three priorities: 1 is a blocking finding (needs you now), 2 is a change that waits for the merge (needs you today), 3 is each cleanup finding.

## 6. Notifications and the brief

- A blocking finding that opens gives one macOS notification (`osascript`, a local call), with the project and the title. A session that waits gives none: Claude Code notifies for it. More than 3 in one scan give one notification with the count. The switch `notify` turns it off.
- `bin/control brief [hours]` prints what the runners and the sessions did, and what waits for the user, ranked. It sends nothing.

## 7. The audit

Two checks need no model and run in each scan: a dead path in an instruction file, and a `.env` file that git does not ignore. A path that git ignores, a name pattern (`docs/NN-name.md`), a credentials file and each line of a decision log (`decisions.md`) give no dead-path finding. When this step of the scan fails, its open findings stay as they are: they do not close and open again, and a claim on one stays.

With the switch `audit` on, the scan starts one `claude -p` run for a project when its instruction files changed (and the last change is 10 minutes old), and one time each week. The run can only read the instruction files. The scan reads its result file. `docs/specs/phase-4-audit.md` has the detail. A run uses plan usage.

Checks that are not built: guidance drift against the Claude Code docs, session friction, backlog quality, harness health, cost per item, and recommendations.

## 8. The dashboard

A dark instrument-panel look that follows ISA-101 practice (`docs/hmi-style-guide.md`). Normal is grey. Orange means "needs you" and nothing else. Status is never shown by colour alone: each colour has a shape.

- **Header.** One ring for each plan limit, CPU and memory of the Mac, the one status pill ("Nothing needs you", "N need you today", "N need you now"), and the age of the last scan.
- **Left rail.** All projects, grouped Active and Idle, each with a status mark and its counts. "All projects" is the first entry. A CPU and memory chart of the last 30 minutes.
- **Project detail.** The facts of the project; the main sessions as cards, with a line to each workstream and subagent; each workstream card with item, model, time, memory, last tool, branch, commits, pushed or not, and a five-stage strip; the findings of the project, ranked; "Up next" from the queue and the backlog; the repo and the context files with size against limit.
- **All projects.** One row for each project, a health grid (projects by the seven categories), the global context files, and one ranked list of all findings.
- **Actions.** Each finding has a "Copy for Claude Code" button: a prompt with the evidence and the fix, which a session checks before it changes a file. Each finding has the buttons Seen and Shelve 7 days (`docs/specs/finding-ack-shelve.md`); Each item of a backlog file has the buttons Up, Down, Edit and Remove, and "Up next" has the form "Add an item" (`docs/specs/backlog-requests.md`). These two are the writes of the page, both into the store only. A session card has no command to copy.

## 9. Thresholds

All limits are in `config/thresholds.json`, each with its source and the date of the last check, so that a person (or an audit) can update them. Starting values, from the Claude Code memory docs as of 2026-11-28:

- CLAUDE.md, global and project: a finding over 200 lines for each file, with its imports.
- Auto memory (`MEMORY.md`): a finding at 200 lines or 25 KB, because content after that does not load at session start.
- Rules folders and decision logs: no published limit. They show their size and growth rate, with no finding.

## 10. Acceptance checks

- With runners active in two projects, the store shows each one with its correct stage, memory and CI state within about one minute.
- A blocked runner and a failed CI run on the default branch each give a notification.
- Two conflicting rules in a test project give an audit finding with both files and both line numbers.
- A user finds, in less than one minute, each thing that waits for them across all projects.

## 11. Maintaining this system

- The control plane monitors itself: keep its CLAUDE.md under the size guide.
- A new field in the store needs a line in `docs/specs/phase-2-store-and-scan.md` and in the test SCAN-2.
