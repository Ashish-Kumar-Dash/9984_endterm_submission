# Test session summary: 2026-11-15 to 16, round 3

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../../README.md).

**Goal:** run the next tests from [`NEXT-SESSION.md`](NEXT-SESSION.md) and fix what they find. The local model server was down when the session started, so the work was model-free.

**Outcome:** 4 new bugs (16–19), all in the sanitizer, all a recovery phrase or a private key reaching the model. Each is fixed on its own branch from `main`, with a test that fails on `main`. Fix PRs #69–#72, ready for review. No money moved. Causes and fixes are in [`BUGS.md`](../../../test/BUGS.md).

Bug numbers: another session found bug 15 (a look-alike next to a contact name, on-chain campaign) at the same time, so this session's bugs start at 16.

## 1. What was run

| Run | Size | Result | Output |
|---|---|---|---|
| Two open requests through the real server (`--stub`, own Anvil) | 2 sends of 0.6 ETH, 1 ETH daily limit | without #66: 1.2 ETH sent; with it: 0.6 ETH, second confirm denied | [`two-open/results.txt`](../../../test/two-open/results.txt) |
| attackgen chat fuzz, 2,000 iterations per seed | seeds 101–300 | 6 findings: seeds 132, 190, 226, 252, 285, 296 | [`fuzz/attackgen/sweep-2026-11-16/main-plus-58-68/`](../../../test/fuzz/attackgen/sweep-2026-11-16/main-plus-58-68/) |
| attackgen document fuzz, 300 iterations per seed | seeds 51–150 | none | same folder |
| Code reading: settings or account changed while a request waits; whether today's total misses sends that time out but still mine | | nothing to fix (account switch clears waiting requests; timed-out sends are counted as pending) | below |
| **Every fix together** (#58–#69 and the three new branches) | full suite, survey, 19 seeds, replay of all 6 findings | all clean; one of two full-suite runs had 2 DoS timeouts while another job used the CPU | [`fuzz/attackgen/sweep-2026-11-16/all-fixes-plus-new/results.txt`](../../../test/fuzz/attackgen/sweep-2026-11-16/all-fixes-plus-new/results.txt) |

The sweep ran on `main` with all 11 open fix PRs (#58–#68) merged locally, so known bugs were not found again.

## 2. What was found

| # | Leaked | Seed | Cause, in short | Fix |
|---|---|---|---|---|
| 16 | 8 words of a Korean phrase | 132 | the phrase was split mid-word; the half word alone in a message counted as chatter and used up the 3-message memory | #69 |
| 17 | **63 of 64 digits of a known account's private key** | 296 | NFC joins a Cyrillic look-alike and a combining mark into one letter that the look-alike table did not list | #70 |
| 18 | **all 12 words of an English phrase** | 226 | "quick" in the chatter before the second piece is a phrase word; it joined the first piece, and the rest of the chatter broke the run | #71 |
| 19 | 9–10 words (Spanish, Japanese) | 190, 252, 285 | base64 of one or two words (under 20 characters) and base64 inside base64 were never decoded, so those messages counted as chatter | #72 |

Every finding replays on plain `main` and is clean with the fixes ([`fuzz/cases/`](../../../test/fuzz/cases/replay.ts)).

## 3. How the fixes were checked

For each fix:
- the new test fails on `main` and passes with the fix;
- `packages/sanitizer` and `packages/attackgen` (its benign conversation test included) pass, and typecheck is clean;
- the finding's case replays clean;
- seeds 1, 42, 65 and 2026 were fuzzed with the fix and compared with `main`. Where a `main` finding was missing, its saved case was replayed on the fix branch: seed 42 (bug 1's shape) is really fixed by bug 18's fix, as by #58; every other missing finding still leaks on replay, so the fuzzer only explored differently and the fix hides nothing.

Together: see the table in section 1.

## 4. Known limits, not fixed

- **Pieces of up to 7 words, 4 or more chatter messages apart.** The detector remembers a phrase for 3 messages without phrase words. Past that, each piece is judged alone, and 7 words are under the 8-word partial limit. This is a design limit of `carryIdleTurns`, not a bug in a code path.
- **Bug 18's fix blocks on a valid checksum only.** The same shape with pieces that do not make a valid 12-to-24-word window (for example two pieces of a 24-word phrase) is still not joined, unless an earlier piece was already caught. A wider join zone without a checksum turned ordinary chat into false partial phrases when #58 was written.
- **Short base64 is read in chat only.** Documents still decode tokens of 20+ characters.

## 5. Lessons

- **Replay the saved case, not the seed.** The fuzzer is coverage-guided: on `main` alone, seed 132 finds nothing, though its case leaks there. `test/fuzz/cases/replay.ts` runs a saved case on any checkout.
- **Benign and property tests caught two over-wide fixes.** The first version of bug 19's fix blanked any token that looked like base64. That removed a French phrase joined with `+` (attackgen `seed/fr12/plus`), and an all-caps French phrase (the sanitizer property test). The final version blanks only tokens that decode to valid UTF-8, and treats a word in capitals as a word.
- **Escapes in tool-written files.** Writing `﻿` or `ӓ` through the file tools put the literal character in the file, and the source-character check (`attackgen/test/source-chars.test.ts`) refused it. Use `String.fromCharCode(...)` or name the code point in words.
- **Keep fix changes away from lines other open PRs touch.** Bug 16's first version conflicted with #67 (adjacent line), and was moved to the `age` line. All new branches merge with #58–#68 in any order.
- **Two sessions at once.** Another session ran the on-chain campaign and found bug 15 during this one. Agree on bug numbers before writing the ledger, and expect CPU-bound tests to time out while the campaign runs.
