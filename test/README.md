# Test results

| Folder | What | Bugs found so far |
|---|---|---|
| [`onchain-campaign/`](onchain-campaign/README.md) | 3,110 attacks against the real server, judged on the blockchain. 22 done, 3,088 to go; the README says how to run the rest. | 0 money lost; 4 leads (misleading amount source, honest invoice refused, too many questions, one-off crash) |
| [`fuzz/`](fuzz/README.md) | Automatic fuzzing: C4 compromised-model kit, attackgen, older harness campaign | Recovery phrase leaks to the model (G5); ETH confirm screen hides the token (G8) |

Unit tests stay next to their code in `packages/*/test` (`corepack pnpm test`).
