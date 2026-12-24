# CLAUDE.md

This file gives guidance to Claude Code when it works with code in this repository.

## What the system is

A local control plane that shows all Claude Code work on one Mac: projects, main sessions, headless runners, backlogs, commits, CI and the health of the harness. A launchd agent runs a scan each 30 seconds, and a second one keeps the dashboard server active on http://127.0.0.1:4319/. `control-plane-spec.md` is the design. Read it, and the spec in `docs/specs/` for the part you change, before you design or build something. When a design fact changes, update the spec.

## Commands

```bash
bin/control scan      # one scan now (the launchd agent does this each 30 seconds)
bin/control status    # print what the store holds
bin/control brief     # what happened in the last 12 hours and what waits for the user
bin/control limits seven_day=63 --resets 2026-12-01T12:00:00Z   # write the plan limits by hand
bin/control demo      # the dashboard with made-up data from a temporary store, on http://127.0.0.1:4331/
bin/control serve 4320   # a second dashboard on another port, for a look at a branch (never use 4319 for a test)
bin/control claim F-12 F-13 --pr 582   # say that this session works on findings F-12 and F-13; the dashboard then shows them as in work
bin/control requests [project]   # the backlog requests from the page; then: bin/control requests done|reject <id> ...
bin/control audit [project]   # one audit run with a model (uses plan usage)
node --disable-warning=ExperimentalWarning --test "test/*.test.mjs"                               # all tests
node --disable-warning=ExperimentalWarning --test --test-name-pattern "SCAN-2" "test/*.test.mjs"  # one test
```

`README.md` has the install and remove steps. The launchd agents and the session hook run the code of the installed folder: keep that folder on `main`, and build in a worktree.

## Code

`src/scan.mjs` calls one module for each source (`git`, `runner`, `sessions`, `machine`, `ci`, `backlog`, `context`, `limits`, `audit`), then `findings`. Each module writes its own tables in the one SQLite file (`src/db.mjs` has the schema). `src/view.mjs` makes the one JSON document of the dashboard from the store, `src/server.mjs` serves it with the files of `web/` and has the two writes of the page, both into the store only (the marks Seen and Shelve of a finding, `docs/specs/finding-ack-shelve.md`, and the backlog requests, `docs/specs/backlog-requests.md`), and `web/app.js` draws it. A test makes a whole machine in a temporary folder (`test/helpers.mjs`): the environment variables `CONTROL_PROJECTS_DIR`, `CONTROL_CLAUDE_DIR`, `CONTROL_DATA_DIR` and `CONTROL_GH_BIN` point the code at it. No test may start the real `claude`, read the real keychain, run `bin/install` without `--print`, or bind port 4319. Each git call uses `GIT_SAFE` (`src/git.mjs`).

All settings and limits are in `config/thresholds.json`, each with its source and the date of the last check. A user puts own values in `config/local.json` (gitignored); `thresholds()` in `src/paths.mjs` merges it. Tests set `CONTROL_LOCAL_CONFIG` to a file of the test machine.

**The plan limits from Anthropic are off by default** (`planLimits` in `config/thresholds.json`). When the switch is on, `src/usage.mjs` holds the sign-in token of Claude Code in the memory of the dashboard server and asks one fixed address each 10 minutes. The token is never written and never renewed (`docs/specs/phase-2-store-and-scan.md`, section 4, rule 9; tests USAGE-1 to USAGE-12). Do not add a network call, and do not change the default of a switch, without the explicit yes of the maintainer.

**Hermes is a second source, off by default** (`hermes` in `config/thresholds.json`, `docs/specs/hermes-source.md`). When the switch is on, the scan also calls `src/hermes.mjs`: sessions, headless runs, subagents, and the cards of the Kanban boards. The databases of Hermes hold conversations and the text of the cards: the module reads only the columns of its list `COLUMNS`, keeps the title of a card and no other text of it, and never writes to Hermes. The sizes of the files of Hermes are in `src/context.mjs` (`docs/specs/hermes-source.md`, section 11). The audit gets `AGENTS.md`, `SOUL.md` and the skill `software-factory`, and never the memory or the user profile: HFILE-9 keeps that true. `hooks/hermes-wait.sh` records that a chat waits for a person (the kind, the session id and the time, never the prompt); `bin/install` does not set it up (README). A test points the code at made-up databases with `CONTROL_HERMES_DIR`; no test and no build session reads the real ones, and that holds for the boards too.

**The store holds names and numbers only** (`docs/specs/phase-2-store-and-scan.md`, section 4): no prompt, no answer, no command, no file path of a session, no question of a blocked runner. SCAN-2 plants a secret in each of these places and fails if the store holds it. Keep that true: a new field needs a line in that spec and in SCAN-2.

## Rules of the design (do not trade these away)

- **Visibility only.** The control plane shows problems. It does not fix them. The user fixes them at the source, in Claude Code. The page has two writes, both into the store only: a mark on a finding (seen, or shelved for 7 days), and a backlog request (a session of the project writes it into the backlog file). No click changes a file of a project. Do not add a third write endpoint without a spec and the explicit yes of the maintainer.
- **No prompt goes into a live session.** All dialogue stays in Claude Code.
- **Never write to instruction files.** The control plane reads CLAUDE.md files, rules, memory and decision logs of other projects. It reports a finding with evidence and a suggested fix in words.
- **State first.** All data goes into one local store. The notifications, the brief and the dashboard are views of that store.
- **The frequent scan uses no model tokens.** Only the audit uses a model, and only when its switch is on or a person runs it by hand.
- **Local first.** No cloud dependency. The dashboard binds to 127.0.0.1 only. No package from npm.
- **Verify Claude Code facts against the current docs** (https://code.claude.com/docs) before you rely on a hook name, a file location or a size limit.

## Limits of this project

- A folder of `neverOpen` (the config) can hold private data. The scan and the audit must never open it or copy its content.
- The page writes each text of the store with `textContent`, never as markup, and has no inline style. DASH-3 keeps that true.
- The style follows `docs/hmi-style-guide.md`. DASH-10 fails on a colour that the guide does not list.
- This project monitors itself. Keep this file below 200 lines (CI checks it).
