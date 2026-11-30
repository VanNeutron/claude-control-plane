# Backlog

The open work of the control plane. An item is its state and its next step; a done item is removed (git holds the history). The dashboard reads this file.

## Open

- **B6. A held runner item is found by two weak signs.** A `[waiting]` item is held when its open pull request is a draft or has "not for merge" in its title. An item with no branch takes the first pull request number of its queue text, which can be another pull request. An item that says "not for merge" only in its own text still shows "waits for your merge". The store keeps a merged pull request for 14 days only: if the mark `[waiting]` stays in the queue longer, the finding comes back. **Next:** a runner that writes the marks `[ci]` and `[held]` makes the guess unnecessary (`docs/specs/phase-1-runner.md`).
- **B17. Four weak points of the backlog requests on the page.** (1) A click on "Up" or "Down" can send nothing and show nothing, when the move request of another item already put the item at that place. (2) The page keeps one form draft: a second open form loses the text of the first. (3) After a request button, the keyboard focus goes to the page, not back to the item. (4) At 390 px the page is wider than the screen; this was true before the requests. **Next:** correct (1) first: show a label when a click changes nothing.
- **B18. A request reaches a session only through the finding.** `bin/control requests` gives the open requests of a project, but no session calls it at its start. **Next:** the skills that start a session or a runner call it; that change is outside this repository.
