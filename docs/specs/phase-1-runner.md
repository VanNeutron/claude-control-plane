# Spec: what the control plane reads from a runner queue

Tier: Normal. A runner is a tool of the user that starts headless Claude Code sessions for backlog items. It is not part of this repository. This spec says only what the scan reads from the files of a runner in `.runner/` of a project (`control-plane-spec.md`, section 3). The control plane never writes there.

## 1. The queue file
`.runner/queue.md` has one heading for each item: `## [<mark>] <id>: <title>`. The id has letters, digits, `.`, `_` and `-`. The lines below a heading are the detail of the item. A line `Backlog: <id>` links the item to a backlog item. A heading with a mark that is not in the table is not read, and its item is not on the page.

| Mark | Meaning | On the page |
|---|---|---|
| `open` | The item waits for a session | In "up next", or as a live card when a session works on it |
| `done` | The work is merged | No card |
| `blocked` | The item waits for a decision of the user | A priority 1 finding; the card shows the block |
| `waiting` | The change waits for the merge of the user | A priority 2 finding "waits for your merge"; the card is at the last stage |
| `ci` | The session ended, and the runner reads the check of the pull request | The card is at the stage CI. No finding |
| `held` | The user keeps the pull request open on purpose (a draft, or "not for merge") | The card is at the stage CI and says that it is held. No finding |

## 2. Rules
1. The store keeps the mark, the id, the title, the backlog id and the NUMBER of the first pull request that the text of the item names. It keeps no other part of that text in the table of the queue (`docs/specs/phase-2-store-and-scan.md`, section 3).
2. The open pull request of an item is the newest open one of its branch. If the item has no branch, it is the one that the item names.
3. A `waiting` item is held, also with no mark `held`, when its open pull request is a draft or has "not for merge" in its title. This is a guess for a runner that does not write `held`.
4. A `waiting`, `ci` or `held` item whose branch has a merged pull request as its newest one is done: its card is at "merged", and it makes no finding. A merged pull request that the text of the item only names does not count, because an item can name a pull request of other work.
5. The card of the newest session of a `ci` or `held` item stays on the page while the mark is in the queue, also when its worktree is gone.
6. A `ci` or `held` item never makes the finding "waits for your merge". A `waiting` item beside it still does.

## 3. Acceptance criteria (each is true or false)
- DASH-4b: a `waiting` item with a draft pull request, or with "not for merge" in the title of its pull request, makes no finding, and its card is at CI. An item with a plain open pull request, with a closed one, or that only names a merged one, makes the finding.
- WORK-12: a `[ci]` item and a `[held]` item are in the store and on their cards, and neither makes "waits for your merge"; a `[waiting]` item beside them still does.
- PAGE-1 draws a card of each kind with no fault.
- SCAN-2 stays true: no text of the queue reaches a table that the spec of the store does not list.

## 4. Not in this repository
The runner itself: how it starts sessions, reads CI, merges or sets a mark. `docs/backlog.md` has the open points of the guess of rule 3.
