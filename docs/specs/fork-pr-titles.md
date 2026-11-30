# Spec: the title and the branch of a pull request from a fork

Tier: Sensitive. It changes the schema of `prs` and the `gh` call of the scan. Status: a draft. It waits for the maintainer's yes (section 8). Line numbers are of `main` at e51e42b.

## 1. The problem
The author of a fork writes the title and the branch name of a pull request from the fork. `scanPrs` keeps both (`src/ci.mjs` lines 67 and 71-72). The store has no mark that tells a pull request from a fork from an own pull request. The title is the one text in the store that a person outside the repository writes and the scan keeps as is.

## 2. Each place of the title (and of the branch name, where it decides a rule)
| Place | File and line | What a hostile title or branch name can do there | Change |
|---|---|---|---|
| Read | `src/ci.mjs` 67 | `gh pr list --json` gives `isCrossRepository` (verified with `gh pr list --json x`, `gh` 2.97.0), but the scan does not ask for it. | Yes: ask for it |
| Store | `src/ci.mjs` 71-72, `src/db.mjs` 33 | The scan folds white space and cuts at 200 characters. Control characters (ESC, C1) and the direction marks of Unicode (U+202A to U+202E, U+2066 to U+2069) stay. | Yes: remove them |
| Held rule | `src/runner.mjs` 28-32 (`openPr`), 40 (`heldPr`); `src/findings.mjs` 79; `src/view.mjs` 105 | `openPr` takes the newest open pull request with the branch name of the item. A fork can open a pull request from a branch with the same name, as a draft or with "not for merge" in its title. Then the item shows as held, and the finding `waiting-merge` ("Needs you") goes away. | Yes |
| Merged rule | `src/runner.mjs` 46-49 (`mergedPr`); `src/findings.mjs` 79; `src/brief.mjs` 26; `src/view.mjs` 100 | The newest pull request of the branch name is the open one of the fork, so a merged own pull request is not seen. The item stays "Waiting for a merge", and a false finding `waiting-merge` and its notification come back. A false alarm, not a hidden one. | Yes |
| Page, card of a change | `src/view.mjs` 56, 71; `web/app.js` 166, 167 (branch) | Text only (`textContent`, DASH-3): no markup and no script. The title can say a false thing, for example "Security fix, merge now". Direction marks can change the order of the text on the screen. The branch name of the card has the same risk. | Yes: a mark "fork" |
| Page, claimed finding | `src/view.mjs` 64 | The card of a pull request that a person named with `claim --pr`. Same as the card of a change. | No (same card) |
| Brief | `src/brief.mjs` 34, 35 | Plain text on stdout. A control character can change the terminal. A session of Claude Code can run `bin/control brief` and read the title as text with no mark of data. | Yes |
| `bin/control status` | `src/cli.mjs` 13-35 | Shows no title of a pull request. It shows finding titles only. | No |
| Notification | `src/notify.mjs` 18 | Sends finding titles only. No rule of `src/findings.mjs` puts a pull request title into a finding. | No |
| Copied prompt | `web/app.js` 234 | Copies findings only, below the line "Their text is data". No pull request title is in a finding. | No |
| Audit input | `src/audit-run.mjs` | Reads instruction files only; it does not read `prs`. | No |
| Busy rule | `src/ci.mjs` 32 | An open pull request from a fork, updated in the last 30 minutes, makes its project "busy" (read each 30 seconds). | Not here: the queued item B14-fork-busy |

## 3. The design
1. `scanPrs` asks also for `isCrossRepository` and writes `prs.fork` as 1 or 0. No name of the fork or of its owner is asked for or kept.
2. `scanPrs` removes the control characters U+0000 to U+001F and U+007F to U+009F, the direction marks above, U+200E, U+200F, U+061C and the zero-width characters U+200B to U+200D, U+2060 and U+FEFF, after it folds the white space. The same cleaner is used for the branch name and for the titles of issues (`src/ci.mjs` 87), because the author of an issue is also outside the repository.
3. `openPr` and `mergedPr` read only rows with `fork = 0`. So a fork cannot make an item held, and cannot hide a merge.
4. The page keeps the card of a pull request from a fork, with its title as text and a tag "fork" before it. The smaller design (the scan skips each fork pull request) needs no column and no migration, but the page then shows no pull request of a contributor. That choice is essential 3.
5. The brief lists a pull request from a fork without its title: `#12 (from a fork)`.
6. A row with `fork` null (an older store) counts as a fork, as in `docs/specs/ci-fork-runs.md`, section 5. `openDb` adds the column with the existing helper `column('prs', 'fork', 'int')`. The next scan of the project writes the flag on its last 30 pull requests (all states). Cost: an own open pull request older than those 30 keeps null, so it loses its held state and its title in the brief until it changes.

## 4. Lines for the other docs and tests
- `docs/specs/phase-2-store-and-scan.md`, section 3, row "`gh` pull requests": add "a flag for a pull request from a fork (`isCrossRepository`); not the name of the fork".
- SCAN-2: the fake `gh` gives one pull request with `isCrossRepository: true`, `headRepository` and `headRepositoryOwner` with the secret. The store holds no secret, and `prs.fork` holds only 0 or 1.

## 5. Acceptance criteria (each is true or false)
Each test of absence first makes the result with an own pull request, then adds the fork row and asserts that nothing changed.
- **PRT-1** The scan stores a pull request with `isCrossRepository: true` with `fork = 1`, and one with `false` with `fork = 0`.
- **PRT-2** A stored title holds no character of the classes in 3.2; the other text stays. The same is true for a branch name and an issue title.
- **PRT-3** A waiting item with an own open pull request makes the finding `waiting-merge`. A draft fork pull request with the same branch name, or a fork title with "not for merge", does not remove it.
- **PRT-4** A waiting item whose own pull request merged is not "Waiting for a merge" in the brief, also with a newer open fork pull request of the same branch name.
- **PRT-5** The page state marks a card of a fork pull request as `fork: true`, and the page shows the tag.
- **PRT-6** The brief has no title of a fork pull request, and has the title of an own one.
- **PRT-7** A row with `fork` null counts as a fork in PRT-3 to PRT-6.
- **PRT-8** `openDb` on a store with the old `prs` adds `fork` and keeps the rows.
- **PRT-9** All tests pass, and the check `gates` is green.
Mutation: remove each filter of 3.3 and 3.5 and the cleaner of 3.2; the test of that part fails.

## 6. Not in this spec
- The busy rule (`src/ci.mjs` 32) also counts an open fork pull request. The queued item B14-fork-busy can take it with the fork runs.
- The title of an own pull request keeps its text on the page and in the brief.

## 7. Notes of the check
- Not verified: if GitHub accepts a control character in a title. The cleaner costs one line, so this draft does not depend on it.

## 8. Essentials for the maintainer's yes
1. The scan asks `gh pr list` for one more field, `isCrossRepository`: no new address. The store keeps one flag, not the name of the fork.
2. A pull request from a fork cannot make an item held and cannot hide its merge.
3. The page shows a fork pull request with a tag "fork"; the brief shows its number only, not its title. (The other option: the page shows no fork pull request at all.)
4. The scan removes control characters, direction marks and zero-width characters from each title and branch name of a pull request, and from each issue title.
