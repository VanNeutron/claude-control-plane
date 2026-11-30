# Spec: "Seen" and "Shelve" for a finding

Tier: Sensitive. This is the one write endpoint of the dashboard server. The server stays on 127.0.0.1: no access from another device. Do not add a second write endpoint without a spec of its own.

## 1. The two actions (ISA-18.2: acknowledge and shelve)
| Action | Page | Brief | macOS notification |
|---|---|---|---|
| **Seen** (acknowledge) | The finding stays in its list with its shape and the label "seen". It leaves the orange count of the "needs you" pill. A button "Not seen" removes the mark | It stays under "Needs you", with "(seen)" after the title | No change: a notification comes only when a finding opens |
| **Shelve 7 days** | The finding leaves its list and the counts. A closed fold "Shelved (n)" at the end of the findings shows it with its end date and a button "Unshelve" | It leaves "Needs you". One line "Shelved: n, the first ends <date>" | None while it is shelved, also when it closes and opens again |

- A click changes the page after the next load of `/api/state` (at most 2 seconds after the click). The page does not guess the state.
- Each finding has the two buttons. A finding that is closed has none.

## 2. The data (names and numbers only)
A new table: `finding_marks (finding_id int primary key, seen_at text, shelved_until text)`.
- No free text of a person. A note "why shelved" is not necessary: the finding has its title and evidence. A note can come later.
- `finding_id` is the integer id of `findings` (the page shows it as `F-12`). The id stays the same when a finding closes and opens again, because the key is the same row.
- The table is in `docs/specs/phase-2-store-and-scan.md`, section 4, and SCAN-2 checks its columns.

## 3. Close, open again, end of the 7 days
- A finding closes (`saveFindings`): its `seen_at` is cleared, as its claim is. A finding that opens again is new to the user and notifies again.
- `shelved_until` stays when the finding closes. A finding that opens again inside the 7 days stays shelved and gives no notification. A shelve is for a finding that opens and closes many times.
- At the end of the 7 days the finding goes back to its list and its counts. If it is open and blocking, the next scan gives one notification for it. Then the scan deletes the row.
- "Unshelve" before the end does the same as the end of the 7 days, with no notification.

## 4. The endpoint and its guards
`POST /api/findings/<id>/<action>`, where `<action>` is one of `seen`, `unseen`, `shelve`, `unshelve`. No body: a request with a body of more than 0 bytes gets 413.
1. **Loopback only.** The server listens on 127.0.0.1 (as today). No change of the bind address.
2. **Host.** `127.0.0.1:4319` or `localhost:4319`, as for GET. This stops DNS rebinding.
3. **Origin.** The header must be there and must be `http://127.0.0.1:4319` or `http://localhost:4319`. No Origin, `null` or another origin: 403. This stops a request from another site.
4. **Sec-Fetch-Site.** If the header is there, it must be `same-origin`. A second guard for a browser that sends it.
5. **Method.** POST only on this path. GET on it is 405. Other paths stay GET only.
6. **A fixed set.** An action outside the four is 404. The id must be digits, at most 9, and must be an open finding in the store: if not, 404 and no write.
7. **No CORS.** No `Access-Control-Allow-*` header. The page calls with `fetch` from the same origin; `connect-src 'self'` stays. `form-action 'none'` stays.
8. **No token.** A token of the page adds nothing here. A page of another site cannot send the right Origin. A local process can read any token from `/api/state`, and it can write the SQLite file directly.
9. **The answer** is 204 with no body. An error has a fixed text with no part of the request in it.
- The server opens the store for each write and closes it, with the busy timeout of `openDb` (5 seconds). The scan writes each 30 seconds; a write that waits longer gets 503 and writes nothing.

## 5. Acceptance criteria (each is true or false)
Each test of absence pre-populates `findings` with 2 open rows and `finding_marks` with 1 row, and asserts that the table is unchanged and not empty after the request. Each guard gets a mutation: remove the guard, and the test fails.
- **ACK-1** A POST with the right Host and Origin to `seen` on an open finding gives 204 and sets `seen_at`. `unseen` clears it.
- **ACK-2** `shelve` sets `shelved_until` to the time of the request plus 7 days. `unshelve` deletes the row.
- **ACK-3** A POST with `Origin: https://evil.example` gives 403 and writes nothing.
- **ACK-4** A POST with no Origin header, and one with `Origin: null`, give 403 and write nothing.
- **ACK-5** A POST with `Host: evil.example:4319` and the right Origin gives 403 and writes nothing.
- **ACK-6** A POST with `Sec-Fetch-Site: cross-site` and the right Origin and Host gives 403 and writes nothing.
- **ACK-7** A GET, PUT and DELETE on the path give 405 and write nothing.
- **ACK-8** An unknown action, an id that is not digits, an id with no row and the id of a closed finding each give 404 and write nothing.
- **ACK-9** A POST with a body gives 413 and writes nothing.
- **ACK-10** No answer of the server has an `Access-Control-Allow-*` header.
- **ACK-11** A seen finding is not in the orange count of `/api/state`; it is in its list with `seen: true`. The brief shows "(seen)".
- **ACK-12** A shelved finding is not in the list or the counts of `/api/state`; it is in `shelved` with its end. The brief does not list it under "Needs you".
- **ACK-13** A finding closes: `seen_at` is cleared, `shelved_until` stays.
- **ACK-14** A blocking shelved finding that closes and opens again gives no notification. After the end of the 7 days, the next scan gives one notification and deletes the row.
- **ACK-15** SCAN-2 includes `finding_marks`, and the table has no text column other than the two times.
- **ACK-16** PAGE-1 clicks the four buttons and each sends one POST to the right path.
- **ACK-17** All tests pass, and the check `gates` is green.

## 6. Choices of the build (the smaller behaviour where the spec says nothing)
- The buttons are in the open row of a finding (Level 3), beside the copy button. The summary line of a seen finding has the label "seen".
- "Seen" removes a finding from every count of priorities 1 to 3 and from `blocking` and `needsYou`. Its shape and its cell in the health grid stay. A seen row has no orange edge and does not pulse.
- The brief keeps its line "N item(s) need you" with the seen findings in it; only "(seen)" marks them.
- "Unshelve" deletes the row, also its "seen" (ACK-2). "Unseen" on a shelved finding keeps the shelve.
- A refused click shows one alert chip in the header until the next click of a mark.
- Node answers 400 to a request with no Host header, before the server code runs.

## 7. Not in this version
An edit of a backlog from the page. Access from another device. A note of the user on a mark. Shelve for a time other than 7 days. A mark from `bin/control`.
