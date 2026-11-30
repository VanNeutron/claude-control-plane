# Spec: a sign-in token with no end time is used for 24 hours at most

Tier: Sensitive. It changes how the dashboard server holds and sends the sign-in token of Claude Code (`src/usage.mjs`). Status: the maintainer agreed to the four essentials of section 9. Built in `src/usage.mjs`, `src/findings.mjs` and `web/app.js`; tests in `test/usage.test.mjs`.

## 1. The problem
With `planLimits` on, `makePoller` in `src/usage.mjs` holds the token of the keychain item in memory and sends it each 10 minutes. `fresh()` is true for a token with an end time until 1 minute before that end. `readKeychain` gives `expiresAt` 0 when the item has no end time, and `fresh()` is then always true. So the server sends a token with no end time until Anthropic refuses it, with no limit in time. A token that leaked and that the user replaced in the keychain can stay in use while Anthropic accepts it.

## 2. The agreed rule
A token with no end time is used for at most 24 hours. After that the server sends it no more, and the plan limits show as old until Claude Code gives a new token. A token with an end time keeps the rule of today.

## 3. From which moment the 24 hours count
- The 24 hours start at the first read of that token value by the server: the poll in which `take()` gives a non-empty value that is not the value of the last token. A recommendation of this draft.
- The value of the last token and its start time stay in memory until the keychain gives a different, non-empty value. A keychain read that gives null (a timeout, a locked keychain, a missing item) and a refusal never clear them. Today `take()` and the refusal path set `held = null`: the build keeps the last value apart from `held`.
- The start time is kept in the memory of the server process only, beside the token. It is never written: not to a file, a log, the store or `limits.json`.
- A new read of the same value (after a refusal, or after the 30-minute wait) keeps the start time. It does not start a new 24 hours.
- Cost: a restart of the server forgets the start time, so the same token gets a new 24 hours after each restart. The launchd agent starts the server again at a sign-in to the Mac, after a crash and at each `bin/install`. A start time that survives a restart needs a write of the token or of a hash of it, and section 5 forbids that.
- The limit is a value in `config/thresholds.json`: `planLimitsTokenHours`, 24, with its source and date. `config/local.json` can set it. A value that is not a number from 1 to 24 counts as 24, so a local edit cannot remove the limit.

## 4. What "a new token" means
- A new token is a value from the keychain that is not the same string as the value that the server held. The server compares the two strings in memory.
- After the 24 hours the server keeps the old value in memory, only for this comparison, and never sends it again. It reads the keychain at most each 30 minutes (`KEYCHAIN_WAIT_MS`, as today). The same value: no request. A different value: the server uses it, with its own rule (end time, or a new 24 hours).
- `fresh()` becomes: a token with an end time is fresh until 1 minute before that end; a token with no end time is fresh until its start time plus 24 hours.

## 5. What does not change
- No new network call. The one address and the request of today stay. The stop removes requests and adds none.
- No write of the token, of a hash of the token or of its start time. The token stays in the memory of the server process only.
- The server never renews the token (rule 9 of today).

## 6. What the page and the finding show after the stop
- The poll returns a new word for the log of the server: `token too old`, with no part of the token. Each poll after the stop returns this word, also in the 30-minute wait, until a different value comes. So the log gets one line at the stop, as today for a change of state.
- The page: no new read reaches `limits.json`, so the ring dims after 60 minutes, and its title says "Read 1 h 10 min ago" (the `dur` form of `web/app.js`), as today for an old read. The title also says "(the dashboard server asks Anthropic each 10 minutes)", which is false after the stop. A recommendation of this draft: when the ring is dim, the title says "(no new read: see the finding)" instead.
- The finding `limits-stale` opens after `limitsStaleMinutes` (60). Its detail adds the word "token too old" to the list of log words. Its fix adds one sentence: "If the log says "token too old", the token has no end time and is older than its limit (planLimitsTokenHours, 24 hours by default): sign in to Claude Code again, or set planLimits to false."

## 7. Lines to change in the other docs
- `docs/specs/phase-2-store-and-scan.md`, section 4, rule 9: after "The server never renews the token." add "A token with no end time is sent for at most 24 hours from its first read by the server (the start time is in memory only); then the server sends it no more and waits for a different value in the keychain. USAGE-6 to USAGE-11 prove this." Change "USAGE-1 to USAGE-4 prove these points" to "USAGE-1 to USAGE-4 and USAGE-10 prove these points".
- `CLAUDE.md`, the paragraph on the plan limits: "tests USAGE-1 to USAGE-5" becomes "tests USAGE-1 to USAGE-12".
- `README.md`, "Know this before you install", the plan limits line: after "The server never renews it." add "A token with no end time is sent for 24 hours at most."

## 8. Acceptance criteria (each is true or false)
The tests use the fake keychain, fetch and clock of `test/usage.test.mjs`.
- **USAGE-6** A token with no end time: polls each 10 minutes for 23 h 50 min each send it. The first poll at 24 hours or later sends nothing and returns `token too old`. Mutation: remove the 24-hour check, and USAGE-6 fails.
- **USAGE-7** After the stop, the keychain gives the same value: no request in the next 48 hours, at most one keychain read each 30 minutes, and each poll returns `token too old`. In these 48 hours the keychain gives null one time, then the same value again: still no request. Then the keychain gives a different value: the next poll after the wait sends the new value and returns `read`. Mutations: take each value as new, and USAGE-7 fails; clear the last value on a null read, and USAGE-7 fails.
- **USAGE-8** A refusal of a no-end token at hour 10, then the same value again from the keychain: the stop still comes at hour 24 from the first read, not at hour 34.
- **USAGE-9** A token with an end time 3 days ahead is sent for the 3 days less 1 minute, as today (USAGE-2 and USAGE-3 stay green with no change).
- **USAGE-10** USAGE-4 extended: after the stop, the token is in no file of the data folder, no table of the store and no line of the log of the server. (The start time is not a secret, so no test looks for it.)
- **USAGE-11** A `planLimitsTokenHours` of 0, -5, "x" and 1000 in the local config each give the stop at 24 hours.
- **USAGE-12** The finding `limits-stale` holds the words "token too old" in its detail, and the title of a dim ring does not say "each 10 minutes".
- **USAGE-13** All tests pass, and the check `gates` is green.

Decisions of the build (technical):
- The limit is read one time, when the server makes the poller. A change of `planLimitsTokenHours` takes effect at the next start of the server. A config that cannot be read gives 24.
- A value is valid only as a JSON number from 1 to 24. A string such as "12" counts as 24.
- The same value with a different end time from the keychain is the same token: it keeps its first end time and its start time.
- `README.md` is not in this build (the item names no change of it). Its line in section 7 stays open.

Not in this spec (open for the maintainer): a token with an end time far ahead keeps the rule of today, so it is sent until that end. A start time that survives a restart (for example the change date of the keychain item) needs its own check.

## 9. Essentials for the maintainer's yes
1. A token with no end time is sent for at most 24 hours, counted from the first read of that value by the server.
2. The start time is in memory only, so a restart of the server gives the same token a new 24 hours.
3. After the stop, only a different value from the keychain starts the requests again; a failed keychain read does not. The page and the finding show the limits as old.
4. No new network call, and no write of the token or of a hash of it.
