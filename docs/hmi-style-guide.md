# HMI style guide of the dashboard

The dashboard follows the practice of ISA-101 (high performance HMI). A test (DASH-10) reads this table and `web/style.css`: a colour in the style that is not in the table makes the test fail.

## Principles
- Normal is grey. A colour is a state that is not normal. With no problem, a page has only grey and the blue of active work.
- Each colour has one meaning. A shape goes with each colour, so the colour is never the only sign.
- A number shows with its range or its limit (a bar with its levels, or "of N GB" with the ceiling of the config). A value that is zero is not shown.
- Movement is for two cases only: a new priority 1 finding, and the grey lines from a session to its cards.
- The overview comes first. A detail opens on a click.

## Colours
| Token | Value | The one meaning |
|---|---|---|
| `--bg` | `#0E1116` | Page background |
| `--bar` | `#0B0E13` | Header, rail and inset background |
| `--line` | `#222933` | Thin dividers |
| `--card` | `#161B22` | Card |
| `--edge` | `#2A313C` | Card border, the track of a bar or a ring |
| `--raised` | `#1B222C` | Raised card (main session) |
| `--raised2` | `#1F2733` | An open row, a selected item |
| `--edge2` | `#3B4656` | Strong border, idle dot |
| `--text` | `#E6EAF0` | Main text |
| `--body` | `#C5CCD6` | Body text, a clean-up title |
| `--meta` | `#9AA4B2` | Meta text, a normal value, a good state with a check icon |
| `--dim` | `#7D8898` | A quiet value, the fill of a ring below its first level |
| `--run` | `#5AA9FF` | Work in progress: the dot or left edge of active work, the active stage of a strip, the keyboard focus |
| `--need` | `#FFA63D` | Needs you (priority 1 and 2). No other use |
| `--ink` | `#1A1206` | Text on an orange area |
| `--needbg` | `#241B0E` | The background of a card or cell that needs you |
| `--warn` | `#E3B341` | A measured value above a guide |
| `--bad` | `#F85149` | A measured value over a limit, or a run that failed |

There is no green. "CI green", "merged" and "pushed" are grey with a check icon.

## Shapes
| Shape | Meaning |
|---|---|
| Orange filled square with 1 | Priority 1: needs you now |
| Orange outline square with 2 | Priority 2: needs you today |
| Grey ring with 3 | Priority 3: clean-up |
| Blue dot | Active work |
| Grey dot | Idle or normal |
| Yellow triangle | Above a guide |
| Red octagon with a cross | Over a limit, or failed |

## Priorities
1. Needs you now: a blocking finding that is not a change that waits for the merge.
2. Needs you today: a change that waits for your merge (`waiting-merge:`).
3. Clean-up: each cleanup finding.

The pill of the header is the one place that says if something needs the user; a page has no second banner for it. It has three states: "Nothing needs you" (grey), "N need you today" (an orange outline), "N need you now" (filled orange). A click on it opens the most urgent finding. The rail shows the count of each project. A finding that the user marked as seen keeps its shape and has the label "seen". It is not in a count and has no orange edge. A shelved finding is in the closed fold "Shelved (n)" at the end of its list (`docs/specs/finding-ack-shelve.md`).

## Movement
The mark of a priority 1 finding that this browser did not show yet pulses slowly. A click on the finding, or on its project in the rail, stops it. With `prefers-reduced-motion`, a second outline replaces the pulse. Each line from a session to one of its cards flows slowly, in grey; with `prefers-reduced-motion` it is still. Nothing else moves.

## Levels of display
- Level 1: All projects. One row for each project, then the health grid, then the findings.
- Level 2: one project. Its sessions, workstreams, findings, backlog and files.
- Level 3: one open finding. Its evidence, its fix and the copy button.
