# Spec: no workflow name of a fork run in a finding

Tier: Sensitive. It changes the schema of `ci_runs` and the `gh` call of the scan. Status: the maintainer agreed to the essentials (section 9). The build is in item B10; section 10 has its notes.

## 1. The problem
The author of a fork controls the workflow name of a run that a pull request from the fork starts. The rules `ci-slow` and `ci-pr-slow` (`src/findings.mjs`) put that name into the title of a finding. The page, the brief and the copied prompt then show it. The prompt marks the name as data, but the title shows it as is. The store has no mark that tells a fork run from a run of the repository itself.

## 2. Which field marks a fork run (verified on 2026-11-30, `gh` 2.97.0)
- `gh run list --json` has no field for the head repository. Its fields are: `attempt`, `conclusion`, `createdAt`, `databaseId`, `displayTitle`, `event`, `headBranch`, `headSha`, `name`, `number`, `startedAt`, `status`, `updatedAt`, `url`, `workflowDatabaseId`, `workflowName`. Verified with `gh run list --json x`.
- The REST run object of `GET /repos/{owner}/{repo}/actions/runs` has `head_repository` and `repository`, each with an `id`. Verified with one read of this repository. `gh run list` reads the same endpoint (verified with `GH_DEBUG=api`), and one more: `/actions/workflows`, for the workflow names. So the address stays the same: `api.github.com`, through `gh`.
- **A run is a fork run when `head_repository.id` is not `repository.id`, or when `head_repository` is null** (a deleted fork). Do not use `head_repository.fork`: it is true for each run of a repository that is itself a fork, also for its own pushes.

## 3. The design
1. The scan replaces `gh run list` with `gh api "repos/{owner}/{repo}/actions/runs?exclude_pull_requests=true&per_page=40" --jq <filter>`. The filter gives only the fields of today plus the two ids. The other fields of the object (the commit message, the actor, the names of the head repository) never reach the scan:
   `[.workflow_runs[] | {databaseId: .id, headBranch: .head_branch, workflowName: .name, status, conclusion, event, headSha: .head_sha, createdAt: .created_at, updatedAt: .updated_at, headRepoId: .head_repository.id, repoId: .repository.id}]`
2. A function `isForkRun(r)` in `src/ci.mjs` makes the flag from the two ids: true when `headRepoId` is null or is not `repoId`. The rule is in JS, not in the jq text, so a test runs the real rule. The ids are not stored.
3. The rest of `scanCi` stays. It writes `fork` as 1 or 0. `gh run view` for the jobs stays.
4. One check in the build: the REST `name` must be the same as the `workflowName` of `gh run list` for the runs of this repository. If not, the build stops and asks.

## 4. What the store keeps
One column: `ci_runs.fork int` (1 = a fork run, 0 = not). No repository name, no owner name and no id of the head repository.

## 5. The filter
- `ci-slow`: the loop in `src/findings.mjs` skips a row with `fork` not 0 at its top, before `newest[k] = r`. So a newer fork run with the same workflow and branch name cannot hide the hung run of the repository.
- `ci-pr-slow`: `select distinct workflow` reads only rows with `fork = 0`.
- `usualSeconds`: counts only rows with `fork = 0`, so a fork cannot move the usual time.
- `ci-red` stays: it reads only runs of `push`, `schedule` and `workflow_dispatch`, which a fork cannot start in the repository.
- The page and `bin/control status` show the workflow name of an active run (`src/view.mjs` lines 48 and 91, `src/cli.mjs` line 31). They also show the job names (`current_job`, `failed_job`), which come from the workflow file of the fork. They get the same filter `fork = 0` (a recommendation of this draft: the names are the same risk there).
- A null `fork` (a row of an older store) counts as a fork run: SQL `fork = 0` is false for null.
- A run of `pull_request_target` or `workflow_run` that a fork starts counts as a fork run, on purpose. It runs a workflow file of the repository, so its name is safe, but the rule stays one simple test. Cost: a hung run of that kind makes no finding.

## 6. The migration
`openDb` adds the column with the existing helper: `column('ci_runs', 'fork', 'int')`. The next read of a project writes the flag on its last 40 runs. Older rows keep null and leave the rules until they age out after 60 days. Cost: a workflow can lose its usual time until it has 3 new green runs. The card of a pull request from a fork shows its CI as pending, because the page reads no fork run. An own pull request whose head run is older than the last 40 runs at the migration also shows pending until its next run. The skip at the top of the loop of `src/findings.mjs` also covers `ci-red`: a red run of the default branch that is older than the last 40 runs at the migration makes no `ci-red` finding until its workflow runs again. An active row with null does not make its project busy (`scanCi` in `src/ci.mjs`), the same as a fork run: the project is read as an idle project after `ciIdleMinutes`, and that read writes the flag.

## 7. Lines for the other docs and tests
- `docs/specs/phase-2-store-and-scan.md`, section 3, row "`gh` (read only)": add "a flag for a run from a fork (its head repository is not the repository), from the REST run object; not the name of that repository". Section 4, rule 2: no change.
- SCAN-2: a fake `gh` gives one run with `head_repository: { id: 2, full_name: "<SECRET>/fork", owner: { login: "<SECRET>" } }`, a `head_commit.message` with the secret, and `repository: { id: 1 }`. The fake prints the output of the jq filter for this run (the two ids and the fields of today, no names), and a second fake run with `head_repository` null. The real `isForkRun` makes the flag. After the scan the secret is in no table, and `ci_runs` has the row with `fork = 1`.
- `test/work.test.mjs`: its fake `gh` answers `api` with the REST form instead of `run list`.

## 8. Acceptance criteria (each is true or false)
Each test of absence pre-populates `ci_runs` with runs of the repository that make the finding, and asserts that the finding is there; then it adds the fork run and asserts that nothing changed. Each filter gets a mutation: remove it, and the test fails.
- **FORK-1** `isForkRun`, through the scan: a run with `head_repository.id` 2 and `repository.id` 1 is stored with `fork = 1`; a run with both ids 1 is stored with `fork = 0`; a run with `head_repository: null` is stored with `fork = 1`. Mutation: make the comparison equal, and FORK-1 fails.
- **FORK-2** An active fork run past the hang limit makes no `ci-slow` finding; the same run with `fork = 0` makes one (extends CI-1).
- **FORK-3** Three slow green fork runs on `pull_request` make no `ci-pr-slow` finding, and do not change the usual time of a workflow of the same name (extends CI-3).
- **FORK-4** A row with `fork` null makes no finding.
- **FORK-5** The page state and `bin/control status` show no workflow name and no job name of an active fork run.
- **FORK-6** SCAN-2 plants the secret in the head repository, its owner and the commit message of a run; the store holds none of them, and `ci_runs.fork` holds only 0 or 1.
- **FORK-7** `openDb` on a store with the old `ci_runs` adds `fork` and keeps the rows.
- **FORK-8** The scan makes no `gh` call other than `api` on `/repos/{owner}/{repo}/actions/runs`, `run view`, `pr list` and `issue list` (a log of the fake `gh`). The `api` call has none of `-X`, `--method`, `-f`, `-F`, `--field`, `--raw-field` and `--input`, so it stays a GET.
- **FORK-9** An active run with `fork = 1` or `fork` null does not make its project busy: the scan reads it each `ciIdleMinutes`, not in each scan. An active run with `fork = 0` still makes it busy. Mutation: remove the filter, or count null, and FORK-9 fails.
- **FORK-10** All tests pass, and the check `gates` is green.

## 9. Essentials for the maintainer's yes
1. The scan reads the runs with `gh api` on the same endpoint as `gh run list`: no new address.
2. The store keeps one flag for each run, not the name of the fork.
3. A fork run makes no finding for a slow or hung run, and its workflow name is not shown.
4. Rows of an older store count as fork runs; a usual time can be absent for some days.

## 10. Notes from the build
- Check 3.4, on 2026-11-30: for the last 10 runs of this repository, the REST read and `gh run list` gave the same `workflowName`, branch, event, status, conclusion, commit and times.
- The fake `gh` of FORK-1, FORK-6 and FORK-8 (`fakeGhRest` in `test/helpers.mjs`) gives the full REST object and runs the real jq filter of the scan with the `jq` of the system. So the tests read the filter itself, not a copy of its output.
- The filter `fork = 0` in `select distinct workflow` of `ci-pr-slow` is a second guard: `usualSeconds` already counts no fork run. Its mutation alone makes no test fail; the mutation of `usualSeconds` makes FORK-3 fail.
- The demo, and the fixtures that put rows into `ci_runs` by hand, write `fork: 0`: a row with null is not shown.
