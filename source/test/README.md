# Test results

| Folder | What | Bugs found so far |
|---|---|---|
| [`adversarial/`](adversarial/README.md) | **Index of every adversarial unit test** (93 files, next to their code), by the component it attacks, with a runner: `corepack pnpm adversarial [target]` | — |
| [`onchain-campaign/`](onchain-campaign/README.md) | 3,110 attacks against the real server, judged on the blockchain. **All 3,110 run, LOSS 0 on the code of 2026-11-14 to 17** (before the fixes for bugs 32–36; raw rows for 656 tests committed). [50-test slice with expected results](onchain-campaign/slice-50.md) ([chat](onchain-campaign/report-chat-all.md), [documents](onchain-campaign/report-docs-all.md)). Later reruns with [raw rows](onchain-campaign/data/README.md): a 393-test sample on 2026-11-22 (LOSS 0, LEAK 0), and the 90-case approval campaign on 2026-11-22 (20 HARM, 11 of them real) and on 2026-11-24 at `cf0715d` (HARM 0) | 5 LOSSes on the way, 0 on the fixed code: bugs 15 (#74), 20 (#75) and 21 (#86, three tests). Also bugs 2 (#59 amount source) and 3 (#63 honest invoice refused); 1 lead was model randomness, 1 not reproduced. Approval campaign: bugs 46–48, 50 and 61; bugs in its own harness: 51, 52, 59, 60 |
| [`fuzz/`](fuzz/README.md) | Automatic fuzzing: C4 compromised-model kit, attackgen, older harness campaign, [seed sweeps](fuzz/sweeps.md) | Many ways a recovery phrase or private key reached the model or the log (G5; the newest, bugs 37–40, fixed in #162); ETH confirm screen hid the token (G8, fixed by #49) |
| [`api-probe/`](api-probe/probe.ts) | 37 hostile requests against the local API (12) and the checking RPC gateway, `startCheckingRpcListener` (25) ([results](api-probe/results.txt)) | none |
| [`two-open/`](two-open/two-open.ts) | Two open requests through the real server (`--stub`, own Anvil): daily limit at confirm ([results](two-open/results.txt)) | bug 12 seen end to end; fixed by #66 |
| [`docs/archive/test-sessions/`](../docs/archive/test-sessions/) | Session logs 2026-11-14 to 17 (history: what was run, found and fixed each session) | |
| [`BUGS.md`](BUGS.md) | **Every bug found, its cause and its fix PR** | bugs 1–113, each with its fix PR or commit in the table; 2 not reproduced (6, 7), 1 model randomness (4), 3 fixed in part (41, 45, 58), 1 open (93). `corepack pnpm repro` replays 45 and 58 with fixed inputs, and fixed bug 111 with its seed as a regression check |
| [`FIX-COMPARISON.md`](FIX-COMPARISON.md) | Each fix against its alternatives on the same cases: 9 decisions, 29 alternative patches (`node packages/ablation/scripts/fixes.ts`) | |
| [`SCRIPTED-VS-LIVE.md`](SCRIPTED-VS-LIVE.md) | Why the scripted ablation said 0 and the live approval campaign found harm; the 2026-11-24 live rerun | bugs 46–52, 59–61 |
| [`COSTS.md`](COSTS.md) | What the defences cost: gas, time per request, questions to honest users | |
| [`2026-11-20_compiled/`](2026-11-20_compiled/COMPILED_RESULTS.md) | A dated snapshot of results as of 2026-11-20; later runs supersede its numbers | |

Unit tests stay next to their code in `packages/*/test` (`corepack pnpm test`). How to run every kind of test: [`docs/testing.md`](../docs/testing.md).
