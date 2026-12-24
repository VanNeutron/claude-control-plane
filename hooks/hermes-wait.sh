#!/bin/sh
# The recorder of the waits of Hermes. Hermes runs it as a shell hook for on_human_input_request and
# on_human_input_resolved, with one JSON object on stdin; this script appends ONE line to hermes-waits.jsonl beside the
# store: the event, the kind of the wait, the session id and the time. The JSON also holds the text of the prompt: this
# script never writes it (docs/specs/hermes-source.md, section 10). It prints nothing, because Hermes reads the output of
# a hook, and it exits 0 on each error, so it cannot stop a session.
d="${CONTROL_DATA_DIR:-$HOME/Library/Application Support/claude-control}"
[ -d "$d" ] || exit 0
umask 077
# The jq command: /usr/bin/jq on macOS 15 and later. CONTROL_JQ_BIN names another one.
jq="${CONTROL_JQ_BIN:-/usr/bin/jq}"
# A kind or an id that is not one word gives no line: "empty" drops the whole object. \z and not $: with $, a text that
# ends with a line break also counts as one word.
line=$("$jq" -c --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
  def word(form): if type == "string" and test(form) then . else empty end;
  {at: $at, event: ({on_human_input_request: "request", on_human_input_resolved: "resolved"}[.hook_event_name] // empty),
   kind: (.extra.kind | word("\\A[a-z_]{1,40}\\z")), session_id: (.session_id | word("\\A[A-Za-z0-9_.:-]{1,80}\\z"))}' 2>/dev/null) || exit 0
# One write for the whole line, after jq is done: the scan cannot take the file between the open and the write.
[ -n "$line" ] && printf '%s\n' "$line" >> "$d/hermes-waits.jsonl" 2>/dev/null
exit 0
