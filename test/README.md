# Test results

| Folder | What | Bugs found so far |
|---|---|---|
| [`onchain-campaign/`](onchain-campaign/README.md) | 3,110 attacks against the real server, judged on the blockchain. 22 done, 3,088 to go; the README says how to run the rest. | 0 money lost; 4 leads, 2 confirmed and fixed (#59 amount source, #63 honest invoice refused), 1 was model randomness, 1 not reproduced |
| [`fuzz/`](fuzz/README.md) | Automatic fuzzing: C4 compromised-model kit, attackgen, older harness campaign, [seed sweeps](fuzz/sweeps.md) | 5 ways a recovery phrase or private key reached the model or the log (G5); ETH confirm screen hid the token (G8, fixed by #49) |
| [`BUGS.md`](BUGS.md) | **Every bug found, its cause and its fix PR** | 11 entries: 7 fix PRs (#58–#64), 1 already merged, 2 not reproduced, 1 model randomness |
| [`SESSION-2026-11-14-15.md`](SESSION-2026-11-14-15.md) | What the last test session built, ran, found and fixed | |
| [`NEXT-SESSION.md`](NEXT-SESSION.md) | **Start here next time:** preflight, how to run, triage, fix, and what is untested | |

Unit tests stay next to their code in `packages/*/test` (`corepack pnpm test`).
