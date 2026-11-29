# Design reference

The first design of the dashboard was a mockup of the project detail view, made in a design tool with sample data. The mockup is not in this repository. This file keeps its values and the places where the build differs from it.

## Values to keep
| Use | Value |
|---|---|
| Page background | `#0E1116` |
| Header and rail background | `#0B0E13`, border `#222933` |
| Card | `#161B22`, border `#2A313C`, radius 10 px |
| Raised card (main session, open item) | `#1B222C` or `#1F2733`, border `#3B4656` |
| Text | `#E6EAF0` main, `#C5CCD6` body, `#9AA4B2` meta |
| Status colours and shapes | See `docs/hmi-style-guide.md` |
| Fonts | IBM Plex Sans 400/500/600; IBM Plex Mono 400/500 for meta lines and labels |
| Section label | Plex Mono 12 px, letter spacing 0.08 em, capitals |
| Layout | 1440 px wide; header 72 px; rail 280 px; content from 312 px to 1376 px; 16 px between cards |

The colours, the shapes, the priorities and the rule for movement are in `docs/hmi-style-guide.md` (ISA-101 practice).

## Where the build differs from the mockup, and why
- **Stage strip.** The mockup has one progress line on a runner card. The design asks for five segments: queued, building, committed, CI, merged. The build uses the five segments.
- **Stat tiles.** The mockup has five tiles. The build has one row of facts: a value that is zero is not shown (`docs/hmi-style-guide.md`).
- **Activity text.** The mockup shows "running tests" and "editing 14 files". The store holds names and numbers only (`control-plane-spec.md`, principle 8), so the card shows the name of the last tool and stores no command text and no file name.
- **Fonts.** The mockup loads the fonts from an outside host. The build serves IBM Plex from `web/fonts/` (local first, no request to an outside host).
- **Machine numbers.** The build shows the memory of the Mac and the budget of the runners (`runnerTargetGb`, `runnerCeilingGb`).
- **"Proposed trim ready to review".** A finding gives a suggested fix in words to copy into Claude Code. The control plane never edits an instruction file (principle 3).
- **All projects view.** There is no mockup for it. It uses the same values.
