#!/bin/sh
# The plan limits of the account, from the status line of Claude Code. Claude Code gives the JSON of the status line
# on stdin; this script writes limits.json beside the store with NUMBERS only: for each window of "rate_limits" its
# name, the percent used and the time of the reset. It never writes a folder, a path, a model or a text
# (docs/specs/phase-2-store-and-scan.md, section 4, rule 5). It prints nothing and exits 0 on each error, so the status line stays as it is.
d="${CONTROL_DATA_DIR:-$HOME/Library/Application Support/claude-control}"
[ -d "$d" ] || exit 0
umask 077
# The jq command: /usr/bin/jq on macOS 15 and later. CONTROL_JQ_BIN (in the "env" of the Claude Code settings) names another one.
jq="${CONTROL_JQ_BIN:-/usr/bin/jq}"
out=$("$jq" -c --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '(.rate_limits // {}) | to_entries
   | map(select((.key | test("^[a-z0-9_]{1,40}$")) and (.value | type) == "object" and (.value.used_percentage | type) == "number")
         | {name: .key, pct: .value.used_percentage, resets: (.value.resets_at | if type == "number" then . else null end)})
   | select(length > 0) | {at: $at, windows: .}' 2>/dev/null) || exit 0
# One rename for the whole file: the scan never reads a part of it.
[ -n "$out" ] && printf '%s\n' "$out" > "$d/limits.json.$$" 2>/dev/null && mv -f "$d/limits.json.$$" "$d/limits.json" 2>/dev/null
exit 0
