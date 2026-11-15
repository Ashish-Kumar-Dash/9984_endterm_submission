# Fuzz sweeps: main against the fixes

`corepack pnpm attack fuzz user 2000 <seed>` (chat channel, 2,000 iterations). It is coverage-guided, so a code change can shift which cases a seed explores. A seed's finding list is compared on the same code, not across code changes. Findings are G5_SECRET (a secret reaching the planner, a handle or a log line).

## 12 seeds, main vs #58 (2026-11-15)

| Seed | main | with #58 |
|---|---|---|
| 1 | Japanese phrase, 8 words (bug 8) | same (bug 8, fixed by #62) |
| 2, 3, 5, 6, 7, 8, 99, 1234 | none | none |
| 4 | key after lone `X`, 64 digits (bug 9b) | same (fixed by #61) |
| 42 | phrase + chatter, 9 words (bug 1) | **none** |
| 2026 | key + "wait", 64 digits (bug 9a) | same (fixed by #60) |

Seeds that timed out at 90 s while the full test suite ran alongside reran cleanly on their own (seed 3: 11–19 s on main, 11–13 s with the fix). No slowdown.

## All fixes merged (#58–#64)

| Seeds | Findings |
|---|---|
| 1, 2, 3, 4, 7, 20, 42, 99, 2026 | none |

## Wider sweep on #58–#62 merged

| Seeds | Findings |
|---|---|
| chat 10–19, 21–29 | none |
| chat 20 | key in bold capitals, 16 + 44 + 4 digits, 60 digits leaked (bug 10, fixed by #64) |
| document 10–14 (`attack fuzz doc 300 <seed>`) | none |

`attack survey` (874 chat + 2,436 document cases): 0 violations on main and on every fix branch.

## Seeds 30–100 (chat) and 15–50 (documents), main with #58–#64 merged (2026-11-15)

| Seeds | Findings |
|---|---|
| chat 30–57, 59–64, 66–79, 81–85, 87–100 | none |
| chat 58 | key in base64, a damaged byte decoding to U+FFFD inside a hex group, 56 digits leaked (bug 14) |
| chat 65, 80 | French phrase, first word wrapped in chatter, 8 words leaked (bug 13) |
| chat 86 | Spanish phrase, same shape, 8 words leaked (bug 13) |
| document 15–50 (`attack fuzz doc 300 <seed>`) | none |

With the fixes for bugs 13 and 14, seeds 58, 65, 80 and 86 find nothing.
