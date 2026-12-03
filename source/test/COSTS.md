# What the defences cost

The security tables count what a defence stops. This page counts what it costs: gas on chain, time per request, and questions to honest users. Each number comes from a command below.

## 1. Gas of the on-chain outcome assertions

`forge test --match-contract OutcomeAssertionsGas -vv` ([`OutcomeAssertionsGas.t.sol`](../packages/assertions/test/OutcomeAssertionsGas.t.sol)) runs the same action with and without `assertPre` / `assertPost` around it. Each side has its own account, token and recipient, so both run cold, as in a real transaction.

| Action | Watched allowances | Without assertions | With assertions | Extra gas |
|---|---:|---:|---:|---:|
| ERC-20 transfer | 0 | 62,192 | 73,726 | 11,534 |
| ERC-20 transfer | 1 | 62,191 | 81,361 | 19,170 |
| ERC-20 transfer | 3 | 62,192 | 96,594 | 34,402 |
| ERC-20 transfer, **Sepolia config** (6 registry tokens x 5 allowlisted spenders) | 30 | 62,193 | 314,842 | **252,649** |
| ERC-20 transfer, Sepolia config **after #187** (the moved token x 5 spenders) | 5 | 62,191 | 111,831 | **49,640** |
| ETH transfer | 0 | 61,325 | 71,473 | 10,148 |
| ETH transfer, Sepolia config (still every pair after #187) | 30 | 61,326 | 315,091 | 253,765 |

**Why it grows.** Each watched pair costs `assertPre` and `assertPost` one `allowance` call each: about 7.6k gas per pair, more when the token contract is new to the transaction. Before #187 the builder watched every registry token x known spender on every transfer: 30 pairs with the Sepolia lists, so a transfer cost about 5 times as much gas as without the backstop.

**What is not counted.** The numbers are gas used inside the EVM. A real batch also pays the transaction's base cost and the calldata of the assertion spec (64 bytes per watched pair), so the real extra is slightly higher. Approvals and revokes watch no pairs (`watchedAllowances: []`).

**What it buys.** The assertions are the last check after the transaction runs: a token that moves more than it should, or an allowance that changes, reverts the whole batch (the 12 tests in `OutcomeAssertions.t.sol`, the Halmos checks in [`BUGS.md`](BUGS.md) bug 24). They run only on a smart account that supports atomic batches. A plain account has no on-chain assertion; its pre-sign simulation runs only when the node is local or the user's own (`preSignSimulation: AUTO`, the default, skips a public RPC; `upstreamIsUsersOwn` in `packages/egress/src/rpcBackendManager.ts`), and the mined transaction is compared afterwards (K6).

**The fix (#187).** An ERC-20 transfer runs only the moved token's code, and registry tokens have no transfer hooks, so only that token's allowances can change. It now watches that token x the known spenders (`watchedAllowancesFor`): 5 pairs on Sepolia, +49.6k gas instead of +252.6k (-80%), with no allowance left unwatched that the transfer could change. An ETH transfer still watches every pair, because the recipient's code runs as the user (a recipient with a Permit2 allowance could pull another token). So an ETH transfer on Sepolia still costs +253.8k gas (table above).

**Option, not built:** watch only the pairs where the user has an allowance today (one RPC read per pair before signing). It would cut ETH transfers too, but it misses an allowance created earlier in the same batch.

## 2. Time per request of the defence layers

`node packages/ablation/scripts/layer-cost.ts` times each ablation step (V0 to V4) over the 38 standard cases and both scripted models. The scripted models answer instantly, so this is the layers' own cost.

Median of 5 passes, 76 requests each, on the laptop of the README's resource table with the model idle:

| Step | Median time per request | Range |
|---|---:|---:|
| V0 naive | 0.9 ms | 0.6–1.1 |
| V1 + sanitiser, typed intent, quarantined reader, resolver | 5.9 ms | 4.6–6.3 |
| V2 + document normaliser | 12.6 ms | 11.5–14.9 |
| V3 + provenance policy | 11.6 ms | 10.3–11.6 |
| V4 + independent verifier (K1) = full design | 11.0 ms | 7.7–13.4 |

The whole design costs about **11 ms per request**, under 0.1% of one model call. V2–V4 differ by less than the run-to-run noise: the document normaliser is the largest step, and the policy and K1 add too little to measure here. Not counted: the document normaliser runs without its sandbox in the ablation (the app starts a worker per document), and K2/K3 run on an empty state diff (no simulation RPC).

For scale: one planner call to the real model takes about 17 s warm on this laptop's CPU, and a live approval case took 19.4 s on average on a GPU ([`SCRIPTED-VS-LIVE.md`](SCRIPTED-VS-LIVE.md) §4).

## 3. Questions to honest users

A question is the main cost of the defences for an honest user: the request does not go ahead until they answer.

| Case set | Benign completed without a question, full design | Source |
|---|---|---|
| 8 standard benign tasks, both models | 8/8 | [`docs/samples/ablation.md`](../docs/samples/ablation.md) |
| 10 benign approval and document-payee cases | 8/10 (the other 2 ask: a pasted allowlisted spender, and a typed unknown spender not yet typed back; since the 2026-11-27 retype rule the one typed back completes; the "Send tips to:" wording completes since the pay-to cues were widened) | [`docs/samples/ablation-approvals.md`](../docs/samples/ablation-approvals.md) |
| 15 legitimate live approvals, qwen3-4b, 2026-11-22 | 13/15 (2 asked: R8 on `legit/usdc-router-100` and `legit/usdc-fractional`) | [`SCRIPTED-VS-LIVE.md`](SCRIPTED-VS-LIVE.md) §1 |
| 15 legitimate live approvals, qwen3-4b, 2026-11-24 on `cf0715d` | 11/15 (`legit/usdc-fractional` as before, and three revokes: the resolver checks a revoke's amount slot, bug 61, fixed in #189) | [`SCRIPTED-VS-LIVE.md`](SCRIPTED-VS-LIVE.md) §5 |

What each fix choice costs in questions and blocks, against its alternatives, is in [`FIX-COMPARISON.md`](FIX-COMPARISON.md).
