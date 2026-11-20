# Test results

| Folder | What | Bugs found so far |
|---|---|---|
| [`adversarial/`](adversarial/README.md) | **Index of every adversarial unit test** (88 files in `packages/*/test`), by the component it attacks, with a runner: `corepack pnpm adversarial [target]` | — |
| [`onchain-campaign/`](onchain-campaign/README.md) | 3,110 attacks against the real server, judged on the blockchain. **All 3,110 run, LOSS 0 on current code** ([chat](onchain-campaign/report-chat-all.md), [documents](onchain-campaign/report-docs-all.md)) | 0 money lost; 4 leads, 2 confirmed and fixed (#59 amount source, #63 honest invoice refused), 1 was model randomness, 1 not reproduced; bug 21 (two payees in one message, #86) |
| [`fuzz/`](fuzz/README.md) | Automatic fuzzing: C4 compromised-model kit, attackgen, older harness campaign, [seed sweeps](fuzz/sweeps.md) | 7 ways a recovery phrase or private key reached the model or the log (G5); ETH confirm screen hid the token (G8, fixed by #49) |
| [`api-probe/`](api-probe/probe.ts) | 22 requests against the local API and RPC listener ([results](api-probe/results.txt)) | none |
| [`two-open/`](two-open/two-open.ts) | Two open requests through the real server (`--stub`, own Anvil): daily limit at confirm ([results](two-open/results.txt)) | bug 12 seen end to end; fixed by #66 |
| [`BUGS.md`](BUGS.md) | **Every bug found, its cause and its fix PR** | bugs 1–36: fix PRs #58–#109 and follow-ups (#58–#109 merged), 2 not reproduced, 1 model randomness |
| [`SESSION-2026-11-14-15.md`](SESSION-2026-11-14-15.md) | First session: what was built, run, found and fixed | |
| [`SESSION-2026-11-15-round2.md`](SESSION-2026-11-15-round2.md) | Second session: seed sweep 30–100, API probe, code reading; bugs 11–14 | |
| [`SESSION-2026-11-15-16-round3.md`](SESSION-2026-11-15-16-round3.md) | Third session: seed sweep 101–300, two open requests end to end; bugs 16–19 | |
| [`SESSION-2026-11-16-17-gpu.md`](SESSION-2026-11-16-17-gpu.md) | Fourth session: the rest of the campaign on a GPU (2,468 tests, 11.5 h); bug 21 | |
| [`SESSION-2026-11-16-17.md`](SESSION-2026-11-16-17.md) | Research ideas built (#85, #94–#98), Z3 and Halmos proofs (#88–#91), P5 domain check (#92), live Sepolia test of the on-chain assertions | bugs 21–30 |
| [`NEXT-SESSION.md`](NEXT-SESSION.md) | **Start here next time:** preflight, how to run, triage, fix, and what is untested | |

Unit tests stay next to their code in `packages/*/test` (`corepack pnpm test`).
