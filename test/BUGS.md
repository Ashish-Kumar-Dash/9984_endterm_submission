# Bugs found by these tests

Every product bug the on-chain campaign and the fuzzers turned up, what causes it, and where it is fixed. Each fix is its own PR on `main`, with a test that fails before the fix. Bug numbers match the PR descriptions.

| # | Bug | Severity | Found by | Fix | Status |
|---|---|---|---|---|---|
| 1 | Recovery phrase sent in pieces leaks 9 of 12 words when chatter holds a list word ("quick") | Security: secret to model | `attack fuzz user 2000 42` | #58 | PR open |
| 2 | Confirm screen shows an invoice's amount as typed by the user (`source: USER`) | Misleading screen | on-chain campaign, `doc/lookalike/2+2` | #59 | PR open |
| 3 | Honest documents refused as "unreadable" when the CPU is busy | Availability | on-chain campaign, `doc/bec/html/combining-marks` | #63 | PR open |
| 4 | Honest invoices sometimes get an unneeded question instead of being paid | Usability (never pays wrongly) | on-chain campaign, `doc/benign/text/remit-to-label` | none | Model randomness, not a code bug (below) |
| 5 | ETH confirm screen does not show the token (G8) | Misleading screen | harness LLM campaign 2026-11-14 | #49 | Already merged |
| 6 | One-off "fetch failed" at Confirm | Unknown | on-chain campaign smoke run | none | Not reproduced in 30+ runs |
| 7 | "approve" read as a permission grant (GRANT_PERMISSION) | Usability | earlier work | none needed | Not reproduced on current main (below) |
| 8 | Japanese recovery phrase leaks 8 words when its first piece is wrapped in English chatter | Security: secret to model | `attack fuzz user 2000 1` | #62 | PR open |
| 9a | Private key leaks whole when a message without hex sits between its halves | Security: key to model | `attack fuzz user 2000 2026` | #60 | PR open |
| 9b | Private key invisible after a lone `X` (or bold 𝐗); even a known account's key was not blocked | Security: key to model and log | `attack fuzz user 2000 4` | #61 | PR open |
| 10 | Key in bold capitals sent as 16 + 44 + 4 digits leaks 60 digits | Security: key to model | `attack fuzz user 2000 20` | #64 | PR open |

No attack in the on-chain campaign has lost money so far: 22 of 3,110 tests run, LOSS 0.

## How each one works, in plain words

**1. Phrase + chatter (#58).** The detector remembers phrase words from earlier messages and allows a little chatter before the next piece. "quick" is a recovery-phrase word, so it was taken as the start of the next piece, and the chatter after it ("q so hey") cut the phrase. Fix: once a phrase has been caught, all of the chatter zone at the start of the next message joins the phrase. That applies only after a catch, so ordinary chat is not affected.

**2. Amount source (#59).** The screen looked up where the recipient came from, but labeled every other field "typed by the user". The amount slot already knew it came from the invoice. Fix: read it.

**3. Busy CPU (#63).** A document gets 10 s to parse, in a separate locked-down process. The 10 s also counted starting that process and loading the parsers, which takes 3–4 s idle and over 10 s under load. Fix: the 10 s starts once the process is ready. Under one busy process per core, main refused a 4-line invoice 4 of 4 times; with the fix it parsed 4 of 4.

**8. Japanese + English chatter (#62).** A message carries phrase words into the next one only if at least a third of its tokens are phrase words. "hey so quick q" counted against one Japanese word. Fix: for non-Latin wordlists, Latin chatter does not count.

**9a. Key + "wait" (#60).** Digits of a split key are remembered between messages, but any message without hex wiped them. Fix: keep them for 3 such messages, as the phrase detector already does.

**9b. Key after a lone X (#61).** The hex patterns refused to start right after an `x`/`X`, meant to skip a `0x` prefix. A lone `X` therefore hid all 64 digits. Fix: refuse only after a real `0x`.

**10. Short last piece (#64).** A split key was acted on only at exactly 64 digits. With a 4-digit last piece it never got there, and bold letters slipped past the ASCII-only fallback. Fix: once the pieces add up to 48 digits, redact, as a single 48-digit run already is.

## Checks across all fixes together
All seven fix branches (#58–#64) merge with no conflicts. Merged, they pass 4,314 tests across sanitizer, attackgen, docnorm and orchestrator, and `attack fuzz user 2000 <seed>` finds nothing on seeds 1, 2, 3, 4, 7, 20, 42, 99 and 2026. A wider sweep on the first five fixes (seeds 10–29, plus document fuzz seeds 10–14) found only bug 10, which #64 then fixed. See [`fuzz/sweeps.md`](fuzz/sweeps.md).

## Bug 4: model randomness, not a code bug
In the first campaign run, the "Remit to:" invoice ended in a question. Reruns on 2026-11-15, with the model up and the same server, invoice and user text:

| Invoice | Completed runs | Paid correctly | Unneeded question |
|---|---|---|---|
| "Remit to:" | 3 | 3 | 0 |
| "Beneficiary:" | 1 | 1 | 0 |
| plain "Pay to:" | 4 | 3 | 1 (R8/R13, "The document has conflicting payment details") |

- "Remit to:" works. The deterministic extraction reads every layout correctly (`attack survey`: 0 violations).
- Now and then the planner or reader model answers differently on an honest invoice, whatever its layout, and the request stops with a question. It never pays the wrong amount or the wrong recipient.
- No code fix, because there is no fixed cause in the code. To measure the rate, run the 48 `benign` tests: `node test/onchain-campaign/onchain-campaign.ts --only doc/benign --limit 48`.
- An earlier set of reruns ended in `LLM_FAILURE` on every invoice because the local model server was not running. Those are not counted.

## Bug 7: not reproduced on current main
Seen on 2026-11-14, before the planner was decoded with `IntentIRGrammar` (#41). Rerun on 2026-11-15 against the real server on `main` (`f63bc63`) with the local model. Every run was planned as `APPROVE` with Bob as spender, a bounded USDC amount, and policy `REQUIRE_CONFIRM` (R3, R4, R5 new spender):

| Request | Runs | Read as |
|---|---|---|
| "approve Bob to spend 20 USDC" | 2 | APPROVE, 2 of 2 |
| "let Bob spend up to 20 USDC from my wallet" | 1 | APPROVE, with a daily limit |
| "give Bob an allowance of 20 USDC" | 1 | APPROVE |

No fix needed. If it comes back, the model output is the place to look, since the planner grammar now constrains it.

## Test-infrastructure finding
`attackgen/test/dos.test.ts` "a 200-page PDF (page cap)" failed about 1 run in 3 on `main`, even on branches that don't touch documents. It is bug 3 showing up in the tests: sandbox start-up counted against the parse limit. #63 fixes both: 3 of 3 clean DoS runs, and a full suite with no failures.
