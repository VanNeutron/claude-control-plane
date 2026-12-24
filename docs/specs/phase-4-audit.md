# Spec: the audit with a model

Tier: Normal, with the security lens in its review. A run uses the usage of the Claude plan of the user. It makes no bill. It is off by default (`audit` in `config/thresholds.json`).

## 1. The design
The control plane starts the run itself, with the `claude` command of Claude Code. It does not depend on the Claude desktop app. The checks with no model are in the scan; a model run occurs when an instruction file changes and one time each week.

One measured run of a small project: 30.5 seconds, 91762 input tokens (49632 from the cache), 3324 output tokens, 10 findings.

## 2. Who does what
| Part | Function |
|---|---|
| `bin/control audit [project]` | For one named project (or `global`), or with no name for the project that is due: starts one `claude -p` run that can read files and can do nothing else, takes its answer, and writes the result file. A person can run it by hand; a run with a name runs also when the switch `audit` is false |
| The scan | When the switch `audit` is true, each 30 seconds it decides if an audit is due, and starts `bin/control audit` as a process of its own that goes on after the scan ends. It reads the result file and makes the findings (sections 3 to 5). The scan itself makes no model call and does not wait for one |
| The result file | `audit.json` in the data folder (`~/Library/Application Support/claude-control/`). The command writes `audit.json.tmp` first and then renames it. The model never writes a file |

### When a run is due
- The instruction files of a project changed since its last audit (their paths, sizes and times of change give one signature), and the last change is at least 10 minutes old. A change of a global file makes each project due.
- Or the last audit of the project is 7 days old.
- Never while a runner is active on the Mac, never a second audit at the same time (a lock file with the process number), and at most one project for each start, so that the usage is spread.
- At least 10 minutes between two starts (`auditGapMinutes`).
- The switch `audit` in `config/thresholds.json` (false by default) must be true for the scan to start a run.

### The run
- `claude -p` with the prompt of `config/audit-prompt.md`, the Read tool only (no Bash, no Write, no Edit, no web, no subagent, no MCP server), `--restricted`, JSON output, and a time limit of 5 minutes. Verify each flag with `claude --help` of the installed version.
- The run gets no folder outside the project. The command copies the global instruction files (`~/.claude/CLAUDE.md` with its imports and the files of `~/.claude/rules/`) into a new temporary folder: each file by its real path (a symlink is resolved), a regular file only, at most 1 MB, and never a file whose real path is in `~/.claude/projects/`, a folder of `neverOpen`, or the memory folder of a Hermes profile (its memory and its user profile). With the switch `hermes` on, the instruction files also include `AGENTS.md`, `SOUL.md` and the factory skill of Hermes (`docs/specs/hermes-source.md`, section 11). The run gets the project folder as its working folder (the temporary folder for `global`) and the temporary folder with `--add-dir`. The prompt names each copy and its real file. A finding on a copy is written with the real file. The temporary folder is deleted after the run. No folder at or above `~/.claude` is ever an argument of the run.
- The prompt names the instruction files to read. It forbids the folders of `neverOpen`, `~/.claude/projects/` and each `.env` file, and it asks for the findings as JSON in the form of section 3, with no text of a rule.
- A key of a paid account in the environment (`ANTHROPIC_API_KEY` and similar) is removed for the run: the run uses the sign-in of the plan only.
- The command takes only the findings of the answer, replaces the findings of this project in the result file, and sets `at`. It keeps for each run, in the store: the project, the time, the seconds, the token counts and the result (ok, failed, refused). No text of the answer.
- A run that fails (not signed in, the limit of the plan, a time-out) leaves the result file as it is. The project is due again after one hour, not at the next scan.

## 3. The result file
```json
{ "at": "2026-11-29T10:00:00Z",
  "findings": [ { "project": "Shop", "kind": "conflict",
                  "a": { "file": "/Users/x/Projects/Shop/CLAUDE.md", "line": 12 },
                  "b": { "file": "/Users/x/.claude/CLAUDE.md", "line": 40 } } ] }
```
- `project`: the folder name of a project, or `global`.
- `kind`: `conflict` (two rules that cannot both be true), `duplicate` (one rule in two places), `dead-reference` (a rule that names a thing that is gone; `b` is absent).
- The file holds no text of a rule, no summary and no suggested fix.

## 4. What the scan keeps (names and numbers only)
1. A finding of the file is kept only if: the kind is one of the three words; the project is a project of the store or `global`; each file is an instruction file that the scan lists (imports and single rule files included); each line is a whole number from 1 to the line count of that file itself. Each other finding is dropped, and the count of dropped ones is kept.
2. No other field of the file reaches the store. A test plants the secret in each field and in an unknown field.
3. At most 50 places (one line, or one pair of lines) for one project. A file above 1 MB is not read.
4. The title, the evidence ("file A line n; file B line m") and the suggested fix come from the code of the scan, one fixed sentence for each kind. A pair in one file has its own title ("a rule that is two times in <file>", "two rules that conflict").
5. One finding for each project, kind and pair of files (one file for a `dead-reference`). Its evidence has one line for each pair of lines. Its key holds the kind and the names of the two files, in a fixed order, and no line number: an edit that moves a line keeps the finding. The title names the two files in the order of the first pair of the result file. A finding with a key of an older version (with line numbers) closes at the next good read of the result file.

## 5. The findings
- Category `instructions`, severity `cleanup`. A cleanup finding sends no notification.
- A finding closes by itself when the next result file does not hold it.
- A result file whose `at` is older than 9 days gives one cleanup finding: "The audit did not run". With no file at all there is no finding: no audit ran yet.
- If the file is not JSON or is above 1 MB, the open audit findings stay open, and the age comes from the time of the file.

## 6. Acceptance criteria (each is true or false)
The reader:
1. A result file with a conflict between two known instruction files gives one finding with both files and both line numbers. Three duplicate lines over one pair of files give one finding with three pairs of lines in its evidence, and the same input with moved line numbers keeps the same finding (AUDIT-12).
2. A finding that names a file that is not an instruction file, a line above the line count, an unknown kind or an unknown project is dropped.
3. The secret, planted in each field and in an unknown field of the file, is not in the store and not in the state of the page.
4. A next result file with no findings closes the open audit findings.
5. A result file that is 10 days old gives the finding "The audit did not run"; a new file closes it.
6. A file that is not JSON, or that is above 1 MB, gives no error of the scan and no finding of a rule.
7. The scan makes no model call and no network call (SCAN-3 stays true).

The run, each with a fake `claude` command in the test:
8. A project whose instruction file changed 11 minutes ago is due; one that changed 5 minutes ago is not; one with an audit of 8 days ago is due; one with an audit of 2 days ago and no change is not.
9. With an active runner, with a lock of a live process, or with `audit` false, the scan starts no run.
10. The command line of the run has no tool that can write, run a command or use the network, and no folder of `neverOpen` or of `~/.claude/projects/`.
11. The answer of the fake command with one finding for project A replaces the findings of A in the result file and keeps those of project B.
12. An answer that is not JSON, an exit with an error, or a time-out leaves the result file as it is, makes the project due again only after one hour, and gives no error of the scan.
13. The secret in the answer text outside the findings is not in the result file and not in the store. The store has the seconds and the token counts of the run.

## 7. Not in this version
- Transcripts (the friction checks of the design).
- Guidance drift against the Claude Code docs (it needs the network).
