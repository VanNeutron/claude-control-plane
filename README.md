# Claude Code control plane

A local dashboard over all Claude Code work on one Mac. It changes nothing in a project or in Claude Code; its one write is a mark on a finding (seen, or shelved for 7 days). It shows each project, each main session and subagent, each headless runner, the backlogs, git, CI, the load of the Mac and, if you turn it on, the limits of your Claude plan. A launchd job scans the Mac each 30 seconds with no model call and writes names and numbers into one SQLite file. A session hook logs the names and times of session events. Findings (repo, CI, runner, instructions, backlog, harness) open and close by themselves when their condition changes. A blocking finding gives one macOS notification. The dashboard is at http://127.0.0.1:4319/. It uses no npm package.

![The dashboard with the project Shop selected: plan limit, CPU and memory rings in the header, the project list and machine charts on the left, a main session card with two pull requests, runner cards at different stages (one waits for a merge, one is held), and below them an open finding with the buttons Seen and Shelve, up next and the open pull requests.](docs/img/dashboard.webp)

*Fake data.*

See it with fake data before you install: `bin/control demo` (then open http://127.0.0.1:4331/).

`control-plane-spec.md` is the design. `docs/specs/` has the detail of the store, the scan, the audit, the marks of a finding and the runner queue. `docs/backlog.md` has the open work.

## What it warns about

| Category | Finding | Priority |
|---|---|---|
| repo | A `.env` file in a project (or one folder below) that git does not ignore. The file is never opened | 1, now |
| repo | A worktree that a runner left behind; worktrees with no active work; merged branches that are not deleted; branches whose remote branch is gone; commits on no remote; no remote at all; changed files with no active session | 3, clean-up |
| ci | The newest run of a workflow on the default branch is red. A run of the default branch is a run with the branch name of the default branch and the event `push`, `schedule` or `workflow_dispatch`; each other event (for example `pull_request` or `workflow_run`) can carry the branch name of a fork and never counts. The finding says how old the evidence is | 1, now |
| ci | A run that is active for more than twice the usual time of its workflow and more than 5 minutes; with fewer than 3 green runs of the workflow, more than 20 minutes. A workflow whose usual time on pull requests is above 5 minutes (`ciPrSlowMinutes`) | 3, clean-up |
| harness | A runner item that is blocked on a question; a session that waits for a permission or for your input; a Hermes card that its worker blocked or that Hermes gave up on (not one that you parked), and a Hermes chat that waits for you (only with `hermes` on) | 1, now |
| harness | A runner item whose change waits for your merge. An item that is held (the mark `[held]`, a draft pull request, or "not for merge" in its title), an item at CI (`[ci]`) and an item whose pull request is merged do not count. A Hermes card that is approved and not merged (only with `hermes` on) | 2, today |
| harness | A runner session that ended with no result; a scan with errors; a scan that takes more than 20 seconds; plan limits that are old or never came (only with `planLimits` on); a Hermes database with other columns, and a Hermes card whose process is gone (only with `hermes` on) | 3, clean-up |
| backlog | A backlog file in a format that the parser cannot read | 3, clean-up |
| instructions | A CLAUDE.md over 200 lines with its imports; a MEMORY.md over 200 lines or 25 KB; an instruction file or a decision log that grew by more than 25 lines and more than 10% in 7 days; a memory or a user profile of Hermes at 90% of its limit (only with `hermes` on); a path in backticks in an instruction file that is not on the disk (not a path that git ignores, a name pattern such as `docs/NN-name.md`, a credentials file, or a line of a decision log); an audit finding (two rules that conflict, a duplicate rule, a rule that names a thing that is gone); no audit result for 9 days | 3, clean-up |

A priority 1 finding gives one macOS notification, except a session that waits (Claude Code notifies for that itself). Each finding has a "Copy for Claude Code" button: a prompt with the evidence and the suggested fix. Each finding also has the buttons "Seen" (it stays in its list and leaves the orange count) and "Shelve 7 days" (it leaves its list and gives no notification until the end of the 7 days). The control plane never fixes a thing itself.

The runner panels read the files that a runner skill writes in `.runner/` of a project (`control-plane-spec.md`, section 3). With no such files, those panels stay empty.

## Requirements

- macOS (it uses launchd, `ps`, `osascript` and, if you turn it on, the keychain).
- Node.js 26 or later, with `node:sqlite`, as `node` in the `PATH` of your shell. `bin/install` checks the version and gives the folder of that `node` to the launchd agents, so Node.js from nodejs.org, Homebrew, nvm or Volta works. If you change your Node.js later, run `bin/install` again. With nvm the folder of `node` holds its version number, so run `bin/install` again after each Node.js upgrade.
- `jq` at `/usr/bin/jq` (macOS 15 and later have it). For another path, set `CONTROL_JQ_BIN` in the `env` of `~/.claude/settings.json`.
- The GitHub CLI `gh`, signed in. The default path is `/opt/homebrew/bin/gh` (`ghPath`).
- Claude Code. The audit uses the `claude` command at `~/.local/bin/claude`.
- Your projects as git repositories directly in one parent folder. The default is `~/Projects` (`projectsDir`).

## Install

1. Clone this repository. Put your own settings in `config/local.json` (git ignores this file). Its values go over the defaults in `config/thresholds.json`. For example:

```json
{ "projectsDir": "~/Code", "ghPath": "/usr/local/bin/gh", "neverOpen": ["client-files"], "runnerTargetGb": 20, "runnerCeilingGb": 24, "planLimits": false, "audit": false }
```

   `neverOpen` names folders in the projects folder that the scan and the audit never open; it is empty by default. The memory defaults (11 and 13 GB) are an example for a 16 GB Mac; set your own.
2. Run `bin/install --print` to see the two agent files, then `bin/install`. It installs two launchd agents of your user: the scan (about each 30 seconds) and the dashboard server. They run the code of this folder, so keep this folder on `main`. The labels are `ca.grunertlabs.claude-control.scan` and `ca.grunertlabs.claude-control.serve`; to use your own labels, change the two lines `SCAN=` and `SERVE=` in `bin/install` before you run it.
3. Add the session hook to `~/.claude/settings.json`. Replace `/path/to/claude-control-plane` with the folder of this repository. Each event needs one entry:

```json
{
  "hooks": {
    "SessionStart":  [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "SessionEnd":    [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "Stop":          [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "StopFailure":   [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "SubagentStart": [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "SubagentStop":  [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "PreCompact":    [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "PostCompact":   [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "Notification":  [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }],
    "PostToolUse":   [{ "hooks": [{ "type": "command", "command": "/path/to/claude-control-plane/hooks/report.sh", "async": true, "timeout": 5 }] }]
  }
}
```

Merge these entries with the hooks that you have. Check the event names against the current hooks page of the Claude Code docs.

4. Optional: the status line helper writes the plan limits that the terminal status line of Claude Code reports, with no keychain read and no network call. Put it before your own status line command:

```json
{
  "statusLine": {
    "type": "command",
    "command": "input=$(cat); printf '%s' \"$input\" | /path/to/claude-control-plane/hooks/limits.sh; printf '%s' \"$input\" | your-status-line-command"
  }
}
```

5. Optional, for the Hermes agent (with `"hermes": true` in `config/local.json`): the recorder of its waits. It writes one line when a Hermes chat waits for an approval or an answer, and one when it has it: the kind, the session id and the time, never the prompt. Add it to `config.yaml` of Hermes, and to the one of each Hermes profile that you use. Hermes asks one time for your consent for each entry:

```yaml
hooks:
  on_human_input_request:
    - command: /path/to/claude-control-plane/hooks/hermes-wait.sh
      timeout: 5
  on_human_input_resolved:
    - command: /path/to/claude-control-plane/hooks/hermes-wait.sh
      timeout: 5
```

6. Open http://127.0.0.1:4319/.

## Remove

1. `bin/install remove` stops the scan and the dashboard server and removes the two agents.
2. Remove the hook entries and the status line helper from `~/.claude/settings.json`, and the two hook entries from `config.yaml` of Hermes.
3. Delete `~/Library/Application Support/claude-control/` to remove the data.

## What it stores, and where

All data is in `~/Library/Application Support/claude-control/` (folder mode 700, files mode 600), in no git repository: `control.db` (the store), `events.jsonl` (the hook lines), `hermes-waits.jsonl` (the lines of the Hermes recorder), `limits.json`, `audit.json`, and the logs of the two agents and of the audit. The store holds names and numbers only: no prompt, no answer, no command text, no file content and no file path of a session. It does hold branch names, commit subjects, workflow and job names, and the titles of pull requests, issues, backlog items and Hermes cards. `docs/specs/phase-2-store-and-scan.md` lists each field. The scan never opens a folder of `neverOpen` in the projects folder.

## Know this before you install

- **A hook runs in each Claude Code session.** It is async, has a time limit of 5 seconds and exits 0 on each error, so it cannot stop a session. It appends one line with names and times.
- **Plan limits from Anthropic: off by default.** With `"planLimits": true` in `config/local.json`, the dashboard server reads the Claude Code sign-in token from the macOS keychain (item `Claude Code-credentials`) and sends it each 10 minutes to `https://api.anthropic.com/api/oauth/usage`. That address is not a documented API. Anthropic can change it or stop it at any time, and its use can be outside of what Anthropic supports. The token stays in the memory of the server: it is in no file, no log and no table, and it goes to that one address only. The server never renews it. A token with no end time is sent for 24 hours at most. While the switch is off, the server makes no keychain read and no request (test USAGE-5), and the header shows "plan limits: not configured". The status line helper and `bin/control limits` are ways to get the limits with no token.
- **The audit starts `claude -p` runs by itself, and each run uses your plan usage.** With `"audit": true` in `config/local.json`, the scan starts one read-only run for a project when its instruction files changed and one time each week, at most one run each 10 minutes. The run reads the project folder and copies of your global instruction files in a temporary folder; it never gets `~/.claude` or your session transcripts. The default of this public version is **off**. `bin/control audit <project>` (or `global`) runs one audit by hand also when the switch is off.
- **The dashboard has no sign-in.** It binds to 127.0.0.1 and refuses each other host name, but each local process and each user of the Mac can read it. It shows project names, branch names and titles. Each local process can also mark a finding as seen or shelve it for 7 days: the write endpoint refuses a request of another site (Host, Origin and Sec-Fetch-Site), but it has no token.
- **Text that an outsider can set reaches the copied prompt.** The names of workflows and jobs, and the branch names and titles of pull requests, come from GitHub. The "Copy for Claude Code" prompt marks the text of a finding as data, but read what you paste.
- **It runs git each 30 seconds in each repository of the projects folder.** Each call turns off `core.fsmonitor` and `log.showSignature`, so a repository config cannot make the scan start a program by these keys. A repository whose own `.git/config` and `.gitattributes` define a clean filter can still run that filter during `git status`, as it does when you run `git status` there yourself. Do not put a repository that you do not trust in the projects folder.
- **It reads GitHub with your `gh` sign-in**, read only, each 10 minutes for a project with no work and each scan while a run is active.
- **Hermes as a second source: off by default.** With `"hermes": true` in `config/local.json`, the scan reads the sessions, headless runs and subagents of the Hermes agent from `~/.hermes/state.db` and from the database of each Hermes profile, and the cards from its Kanban boards. These databases also hold your conversations with Hermes and the text of the cards. The scan takes ids, names, times and counts and the titles of the cards, and writes nothing there (`docs/specs/hermes-source.md`, tests SCAN-2, HERMES-7 and HERMES-16). It also counts the size of the memory, the user profile, `SOUL.md`, `AGENTS.md`, the handover files and your own skills, and reads the two memory limits and the skill folders from `config.yaml` of each profile. The audit gets `AGENTS.md`, `SOUL.md` and a skill named `software-factory`, and never the memory or the user profile (HFILE-9). While the switch is off, it opens no file of Hermes (HERMES-3). The page shows a Hermes chat in a project as a main session, and a finding for each card or chat that waits for you; headless runs, cards and chats in no project are only in the JSON (the fields `headless`, `cards` and `noProject`).

## Limits and status

This is one person's tool for one Mac. It is not supported, and it can change with no notice. It is tested on macOS with Node 26 only.

- A few values are in the code, not in `config/thresholds.json`: the port 4319 (`src/server.mjs`), the data folder (`src/paths.mjs`), the `claude` path (`src/audit-run.mjs`, or the environment variable `CONTROL_CLAUDE_BIN`, which launchd does not pass), and the Homebrew fallback folders for Node.js in `bin/control`. The hooks take `jq` from `CONTROL_JQ_BIN`, because a hook needs `jq` to read the config file.
- The context fill of a session uses the window size in `contextWindowByModel`; the list holds the current models, each with 1,000,000 tokens. A model that is not in the list gets the default of 200,000 tokens. If you set `contextWindowByModel` in `config/local.json`, your list replaces the full list.
- The backlog parser knows three formats (`src/backlog.mjs`).

## Development

```bash
node --disable-warning=ExperimentalWarning --test "test/*.test.mjs"   # all tests; no test starts the real claude, reads the keychain or binds port 4319
bin/control serve 4320   # a second dashboard on another port (it never reads the plan limits)
bin/control status       # what the store holds
```

After a change of `src/server.mjs` or `src/view.mjs`, start the installed server again: `launchctl kickstart -k gui/$(id -u)/ca.grunertlabs.claude-control.serve`. A change in `web/` needs only a reload of the page.

## Licence

MIT, see `LICENSE`. The IBM Plex fonts in `web/fonts/` are under the SIL Open Font License, see `web/fonts/LICENSE.txt`.
