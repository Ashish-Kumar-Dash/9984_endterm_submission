# Test session summary: 2026-11-15, round 2

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../../README.md).

**Goal:** find more bugs, model-free, since the local model server was down (the on-chain campaign needs it).

**Outcome:** 4 new bugs (11–14), each fixed in its own PR (#65–#68, ready for review). No money moved; the on-chain campaign was not resumed. Causes and fixes are in [`BUGS.md`](../../../test/BUGS.md).

## 1. What was run

All runs used main with the seven open fix PRs (#58–#64) merged locally, so known bugs were not found again.

| Run | Size | Result | Output |
|---|---|---|---|
| attackgen chat fuzz, 2,000 iterations per seed | seeds 30–100 | 4 findings: seeds 58, 65, 80, 86 (bugs 13, 14) | [`fuzz/attackgen/sweep-2026-11-15/main-plus-58-64/`](../../../test/fuzz/attackgen/sweep-2026-11-15/main-plus-58-64/) |
| attackgen document fuzz, 300 iterations per seed | seeds 15–50 | none | same folder |
| Local API and RPC listener probe | 22 probes | all as intended | [`api-probe/results.txt`](../../../test/api-probe/results.txt), script [`api-probe/probe.ts`](../../../test/api-probe/probe.ts) |
| Duplicate JSON keys against real Anvil | 2 requests | Anvil refuses them ("Invalid request") | [`BUGS.md`](../../../test/BUGS.md), "Checked" |
| Code reading with a repro per finding: audit log, confirm path, settings, contacts, documents, history, look-alike rule | | bugs 11 and 12; one design note (contact names that are ordinary words) | [`BUGS.md`](../../../test/BUGS.md) |
| **Every fix together** (#58–#68 merged) | full suite, survey, 10 seeds | typecheck clean, 5,321 tests passed, survey 0 violations, seeds 1, 2, 4, 20, 42, 58, 65, 80, 86, 2026 clean | [`fuzz/attackgen/sweep-2026-11-15/all-fixes/results.txt`](../../../test/fuzz/attackgen/sweep-2026-11-15/all-fixes/results.txt) |

## 2. What was found

| # | Bug | Found by | PR |
|---|---|---|---|
| 11 | Audit `verify()` passes after a row's `event`, `request_id` or `ts` column is edited; the ledger and the UI trace then hide the row | reading `audit.ts`, repro | #65 |
| 12 | Two requests open at once pass the daily limit together: with 1 ETH left, 1.2 ETH sent | reading `pipeline.ts` confirm, repro | #66 |
| 13 | French or Spanish phrase, first word wrapped in chatter, leaks 8 words | fuzz seeds 65, 80, 86 | #67 (stacked on #62) |
| 14 | Key in base64, a damaged byte decoding to U+FFFD inside a hex group, leaks 56 digits | fuzz seed 58 | #68 |

## 3. Lessons
- **Code reading found the two non-sanitizer bugs.** Both were "two copies of the same fact": a column and the hashed body (11), a verdict at prepare time and the limits at confirm time (12). Look for that shape elsewhere.
- **Benign tests caught a fix that was too wide.** The first weak-carry fix (13) redacted a benign "step 1: open the app ..." message. Always run `packages/attackgen` (its benign conversation test) after a sanitizer change.
- **Python on Windows writes CRLF** when it rewrites a file in text mode. Use `newline='\n'` or the Edit tool.
- `test/fuzz/dump-finding.ts <seed>` prints a finding's turns and what reached the planner. Run it on the same code the finding came from, because a code change shifts what a seed explores.
