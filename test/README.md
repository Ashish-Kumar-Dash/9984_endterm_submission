# Test results

| Folder | What | Bugs found so far |
|---|---|---|
| [`adversarial/`](adversarial/README.md) | **Index of every adversarial unit test** (88 files in `packages/*/test`), by the component it attacks, with a runner: `corepack pnpm adversarial [target]` | — |
| [`onchain-campaign/`](onchain-campaign/README.md) | 3,110 attacks against the real server, judged on the blockchain. **All 3,110 run, LOSS 0 on the code of 2026-11-14 to 17** (before the fixes for bugs 32–36; raw rows for 656 tests committed). [50-test slice with expected results](onchain-campaign/slice-50.md) ([chat](onchain-campaign/report-chat-all.md), [documents](onchain-campaign/report-docs-all.md)) | 0 money lost; 4 leads, 2 confirmed and fixed (#59 amount source, #63 honest invoice refused), 1 was model randomness, 1 not reproduced; bug 21 (two payees in one message, #86) |
| [`fuzz/`](fuzz/README.md) | Automatic fuzzing: C4 compromised-model kit, attackgen, older harness campaign, [seed sweeps](fuzz/sweeps.md) | Many ways a recovery phrase or private key reached the model or the log (G5; the newest, bugs 37–40, fixed in #162); ETH confirm screen hid the token (G8, fixed by #49) |
| [`api-probe/`](api-probe/probe.ts) | 22 requests against the local API and RPC listener ([results](api-probe/results.txt)) | none |
| [`two-open/`](two-open/two-open.ts) | Two open requests through the real server (`--stub`, own Anvil): daily limit at confirm ([results](two-open/results.txt)) | bug 12 seen end to end; fixed by #66 |
| [`docs/archive/test-sessions/`](../docs/archive/test-sessions/) | Session logs 2026-11-14 to 17 (history: what was run, found and fixed each session) | |
| [`BUGS.md`](BUGS.md) | **Every bug found, its cause and its fix PR** | bugs 1–40: fix PRs #58–#109 and follow-ups (#58–#109 merged), bugs 37–40 in #162, 2 not reproduced, 1 model randomness |

Unit tests stay next to their code in `packages/*/test` (`corepack pnpm test`). How to run every kind of test: [`docs/testing.md`](../docs/testing.md).
