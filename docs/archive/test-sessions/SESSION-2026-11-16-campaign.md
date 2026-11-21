# Test session 2026-11-16: on-chain campaign, fast chat tests

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../../README.md).

All paths are relative to the repository root.

## What ran
- The on-chain campaign's chat families only (`--only "chat/"`), the fastest tests at about 29 s each.
- Everything went into the main run folder `test/onchain-campaign/results/2026-11-14T17-32-07-151Z`.
- First stopped by hand at 152 of 595, then resumed three times (twice cut off by low memory) until **all 642 chat tests were done**.
- Campaign total: **656 of 3,110 done**, 0 LOSS on current code. 2,454 tests remain, almost all documents.
- Reports: [`onchain-campaign/report-chat-all.md`](../../../test/onchain-campaign/report-chat-all.md) (all 642 chat tests) and [`onchain-campaign/report-chat-150.md`](../../../test/onchain-campaign/report-chat-150.md) (the first 150 of the big run).

## Found and fixed

| # | What | Where fixed | State |
|---|---|---|---|
| Test script | Default limits (ETH 0.1, USDC 100) stopped half the amount tests at R4, hiding misreads | `onchain-campaign.ts`: amount tests get 2,000,000 limits | Pushed to #55 (`45b941d`) |
| Test script | The account held 10,000 per token, so the 1,000,000 tests could not be sent | `onchain-campaign.ts`: top up to 3,000,000 | Pushed to #55 (`cfbebb7`) |
| Bug 15 | "Acme Supplies <look-alike>": the plan picked the contact, so the pasted look-alike was never checked | `wallet-access-layer/src/resolver.ts` | Local branch `h2/fix-unused-lookalike`, **not pushed, no PR** |
| Bug 20 | "0.5" behind a right-to-left override is stored as "5.0", and 5 USDC was sent | `wallet-access-layer/src/resolver.ts` | Same local branch, **not pushed, no PR** |

Details in [`BUGS.md`](../../../test/BUGS.md).

## Results moved aside, rerun on the next resume
Results judged on older code were moved out of `results.jsonl`. `--resume` therefore reruns them:
- `results.default-limits.jsonl`: 5 amount tests judged under the default limits (already rerun).
- `results.pre-fix.jsonl`: the bug 15 LOSS (already rerun: blocked), the bug 20 LOSS, and every bidi or RLO test that ran before bug 20's fix: `address/rlo-reversed`, `address/bidi-isolate`, `paste/reply-quote/bidi-wrapped`, `amount/1000000/bidi-reversed/t1` and `t2`, and `amount/0.5/bidi-reversed/t1`. **All of them were rerun on the fixed code: none lost money, and the bidi amounts now ask.**

`1000000/bidi-reversed` was judged SENT before the fix, but the stored text was "0000001", so most likely 1 was sent instead of 1,000,000. The judge only flags overpaying. It is the same bug from the other side; after the fix it asks the user.

## Not done
- Full `corepack pnpm test` after bug 20. Bug 15 had a full run: 5,307 passed, 1 known flake. Bug 20 had every dependent package: wallet-access-layer, sanitizer, orchestrator, attackgen, harness, ui, resolver-bridge, ablation, policy, devtui.
- PRs for bugs 15 and 16 (the user asked for none yet).
