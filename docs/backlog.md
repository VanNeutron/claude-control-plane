# Backlog

The open work of the control plane. An item is its state and its next step; a done item is removed (git holds the history). The dashboard reads this file.

## Open

- **B6. A held runner item is found by two weak signs.** A `[waiting]` item is held when its open pull request is a draft or has "not for merge" in its title. An item with no branch takes the first pull request number of its queue text, which can be another pull request. An item that says "not for merge" only in its own text still shows "waits for your merge". The store keeps a merged pull request for 14 days only: if the mark `[waiting]` stays in the queue longer, the finding comes back. **Next:** a runner that writes the marks `[ci]` and `[held]` makes the guess unnecessary (`docs/specs/phase-1-runner.md`).
- **B18. A request reaches a session only through the finding.** `bin/control requests` gives the open requests of a project, but no session calls it at its start. **Next:** the skills that start a session or a runner call it; that change is outside this repository.
- **B19. Small points of the backlog requests on the page.** (1) The legend at the end of the page says "This page only shows", but the page now also takes backlog requests. (2) A cancel that the server refuses stops "Reset order"; a second click finishes it. (3) An open move request that moves no row shows no "Reset order". (4) The page has no narrow layout: at 390 px it is wider than the screen (the cause is in `docs/specs/backlog-requests.md`, section 8). **Next:** correct the legend text; correct (2) and (3) only if they occur in use; (4) needs a decision on a narrow layout.
