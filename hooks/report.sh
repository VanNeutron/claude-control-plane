#!/bin/sh
# The session hook of the control plane. Claude Code gives one JSON object on stdin; this script appends ONE line
# with the fields below to events.jsonl. It never writes tool_input, tool_response, a prompt or a message
# (docs/specs/phase-2-store-and-scan.md, section 4, rule 5). It cannot stop a session: it exits 0 on each error.
d="${CONTROL_DATA_DIR:-$HOME/Library/Application Support/claude-control}"
[ -d "$d" ] || exit 0
umask 077
# The jq command: /usr/bin/jq on macOS 15 and later. CONTROL_JQ_BIN (in the "env" of the Claude Code settings) names another one.
jq="${CONTROL_JQ_BIN:-/usr/bin/jq}"
# "dir" is the root of the git repository or worktree where the session started. It is not the folder where a
# command of the session is at this moment, and not a folder below the root: such a folder can have the name of a
# customer. A session that did not start in a repository gives no folder.
dir=""
[ -n "${CLAUDE_PROJECT_DIR:-}" ] && dir=$(/usr/bin/git -c core.fsmonitor=false -C "$CLAUDE_PROJECT_DIR" rev-parse --show-toplevel 2>/dev/null)
line=$("$jq" -c --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg dir "$dir" \
  '{at: $at, event: .hook_event_name, session_id, dir: $dir, permission_mode, tool: .tool_name, agent_type, notification_type, source, reason, trigger}
   | with_entries(select(.value != null and .value != "" and (.value | type) == "string"))' 2>/dev/null) || exit 0
# One write for the whole line, after jq is done: the scan cannot take the file between the open and the write.
[ -n "$line" ] && printf '%s\n' "$line" >> "$d/events.jsonl" 2>/dev/null
exit 0
