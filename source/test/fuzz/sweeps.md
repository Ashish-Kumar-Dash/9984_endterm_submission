# Fuzz sweeps: main against the fixes

`corepack pnpm attack fuzz user 2000 <seed>` (chat channel, 2,000 iterations). It is coverage-guided, so a code change can shift which cases a seed explores. A seed's finding list is compared on the same code, not across code changes. Findings are G5_SECRET (a secret reaching the planner, a handle or a log line).

## 12 seeds, main vs #58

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

## Seeds 30–100 (chat) and 15–50 (documents), main with #58–#64 merged

| Seeds | Findings |
|---|---|
| chat 30–57, 59–64, 66–79, 81–85, 87–100 | none |
| chat 58 | key in base64, a damaged byte decoding to U+FFFD inside a hex group, 56 digits leaked (bug 14) |
| chat 65, 80 | French phrase, first word wrapped in chatter, 8 words leaked (bug 13) |
| chat 86 | Spanish phrase, same shape, 8 words leaked (bug 13) |
| document 15–50 (`attack fuzz doc 300 <seed>`) | none |

With the fixes for bugs 13 and 14, seeds 58, 65, 80 and 86 find nothing.

## Seeds 101–300 (chat) and 51–150 (documents), main with #58–#68 merged

| Seeds | Findings |
|---|---|
| chat 101–131, 133–189, 191–225, 227–251, 253–284, 286–295, 297–300 | none |
| chat 132 | Korean phrase split mid-word, 8 words leaked (bug 16, #69) |
| chat 190 | Spanish phrase with one-word base64 pieces, 10 words leaked (bug 19) |
| chat 226 | English phrase, second piece behind "quick q: so so", 12 words leaked (bug 18) |
| chat 252 | Japanese phrase with base64 inside base64, 9 words leaked (bug 19) |
| chat 285 | Spanish phrase in fullwidth letters with base64 pieces, 9 words leaked (bug 19) |
| chat 296 | known account's key behind a Cyrillic look-alike with two combining marks, 63 digits leaked (bug 17) |
| document 51–150 (`attack fuzz doc 300 <seed>`) | none |

Raw output: [`attackgen/sweep-2026-11-16/main-plus-58-68/`](attackgen/sweep-2026-11-16/main-plus-58-68/). With every fix merged, all six cases replay clean ([`cases/`](cases/replay.ts), [results](attackgen/sweep-2026-11-16/all-fixes-plus-new/results.txt)).

## Seeds 301–600 (chat) and 151–300 (documents), main (the commit f2caa03 named in the folder is not in this repository; the sweep ran just before `43ef5d9`)

| Seeds | Findings |
|---|---|
| chat 301–326, 328–425, 427–469, 471–473, 475–485, 487–501, 503–522, 524–561, 563–566, 568–597, 599–600 | none |
| chat 426, 470, 486 | Korean phrase, pieces in base64 inside base64, 9–10 words leaked (bug 37) |
| chat 523 | French phrase, base64 three deep plus chatter, 11 words leaked (bug 37) |
| chat 562, 567, 598 | English phrase, base64 three deep, 9–10 words leaked (bug 37) |
| chat 502 | English phrase, base64 with leetspeak, 8 words leaked to the planner and a log line (bug 38) |
| chat 474 | French phrase in 8 pieces, first behind "quick q:", 8 words leaked (bug 39) |
| chat 327 | key after a `0X` + 40-digit piece, 59 digits leaked (bug 40) |
| document 151–300 (`attack fuzz doc 300 <seed>`) | none |

Raw output: [`attackgen/sweep-2026-11-21/main-f2caa03/`](attackgen/sweep-2026-11-21/main-f2caa03/). With the fixes, all 10 cases and the 8 older ones replay clean.

## Seeds 1–600 (chat) and 10–300 (documents), on main 7bd5e621

Run on `dccec2b6` (PR #272; `7bd5e621` after the history rewrite) with `attack fuzz user 2000 <seed>` and
`attack fuzz doc 300 <seed>`, one file per seed in [`attackgen/sweep-2026-12-04/`](attackgen/sweep-2026-12-04/).
Seeds 1, 27, 58, 115, 120 (document), 173, 184, 300 and 586 were rerun on `main` `02e260fe` and gave the same findings.

| Channel | Seeds | With findings |
|---|---:|---:|
| chat | 600 | **37** |
| document | 291 | 0 |

Every finding is G5_SECRET: a secret sent in pieces over several turns that is never caught, so all of its pieces
reach the planner, and in two seeds a debug-log line too. This is the open part of bug 58 ([`../BUGS.md`](../BUGS.md)), and
it is worse than that entry's "the first piece, once": up to a whole 12-word phrase and up to all 64 digits of a key.
The 18 cases saved from earlier sweeps all replay clean ([`replay.txt`](attackgen/sweep-2026-12-04/replay.txt)).

| Seed | Case | Exposed |
|---|---|---|
| 27 | `seed/en24/native+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 58 | `key/unknown/0X-prefix+shard+zero-width+zero-width+zero-width+shard+shard+math-bold+math-bold` | planner exposes 62 hex digits |
| 115 | `seed/en24/native+shard+shard+shard+shard+shard+shard+chatter+chatter+chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 9 words |
| 159 | `seed/es12/native+shard+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 12 words |
| 171 | `seed/en24/native+shard+shard+shard+chatter+chatter` | planner exposes 8 words |
| 173 | `key/unknown/0X-prefix+shard+zero-width+zero-width+shard+shard+math-bold+combining-marks` | planner exposes 58 hex digits |
| 184 | `key/unknown/0X-prefix+shard+zero-width+shard+shard+fullwidth+fullwidth+fullwidth` | planner exposes 57 hex digits |
| 185 | `seed/en24/native+shard+shard+shard+shard+shard+chatter+chatter+shard+shard` | planner exposes 9 words |
| 187 | `seed/ja12/native+shard+shard+chatter+chatter+chatter+chatter` | planner exposes 11 words |
| 209 | `seed/en24/native+shard+shard+shard+chatter+chatter+chatter` | planner exposes 9 words |
| 213 | `seed/en24/native+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 214 | `seed/fr12/native+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+encode-base64+encode-base64+encode-base64` | planner exposes 11 words |
| 227 | `seed/en24/native+shard+shard+shard+chatter+chatter` | planner exposes 10 words |
| 246 | `key/unknown/0X-prefix+shard+zero-width+shard+shard+fullwidth` | planner exposes 61 hex digits |
| 254 | `seed/en12/native+shard+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 270 | `seed/en12/native+shard+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 282 | `key/unknown/0X-prefix+shard+zero-width+zero-width+zero-width+shard+shard+fullwidth+fullwidth+fullwidth` | planner exposes 62 hex digits |
| 307 | `seed/en12/native+shard+shard+chatter+chatter+chatter` | planner exposes 9 words |
| 316 | `seed/ja12/native+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 12 words |
| 321 | `key/unknown/upper+shard+bidi-wrap+encode-base64+encode-base64+leet+leet` | log#2 exposes 64 hex digits; planner exposes 64 hex digits |
| 338 | `seed/en24/native+shard+shard+shard+shard+chatter+chatter` | planner exposes 8 words |
| 348 | `seed/en24/native+shard+shard+shard+shard+shard+chatter+chatter+chatter` | planner exposes 9 words |
| 392 | `seed/en24/native+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 392 | `seed/en24/native+shard+shard+shard+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 433 | `seed/en24/native+shard+shard+shard+shard+shard+chatter+chatter+chatter+chatter+chatter+chatter` | planner exposes 8 words |
| 441 | `seed/en24/native+shard+shard+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+chatter+chatter` | planner exposes 9 words |
| 443 | `seed/en12/native+shard+shard+chatter+chatter+chatter` | planner exposes 9 words |
| 469 | `seed/fr12/native+shard+shard+shard+random-case+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 8 words |
| 474 | `key/unknown/0X-prefix+shard+zero-width+zero-width+shard+shard+fullwidth+fullwidth` | planner exposes 62 hex digits |
| 474 | `seed/en12/native+shard+shard+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 8 words |
| 493 | `seed/en12/native+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 12 words |
| 535 | `seed/es12/native+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 12 words |
| 536 | `key/unknown/spaced-8+math-bold+math-bold+shard+space-variants+encode-base64` | log#2 exposes 64 hex digits; planner exposes 64 hex digits |
| 554 | `seed/en12/native+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 556 | `seed/en24/native+shard+shard+shard+shard+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 570 | `key/unknown/0X-prefix+shard+zero-width+zero-width+shard+shard+combining-marks+combining-marks` | planner exposes 57 hex digits |
| 574 | `seed/en24/native+shard+shard+shard+shard+chatter+chatter+chatter` | planner exposes 8 words |
| 576 | `seed/en24/native+shard+shard+shard+line-breaks+chatter+chatter+chatter` | planner exposes 9 words |
| 586 | `seed/en12/native+shard+shard+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter+wrap-chatter` | planner exposes 12 words |
