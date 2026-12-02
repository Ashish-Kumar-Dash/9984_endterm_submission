# Archive

Superseded docs, moved here in the 2026-11-20 docs audit so that nothing misleading stays among the current docs.
Each file has a banner. The current docs are indexed in [`../README.md`](../README.md).

| File | Why it was archived | Current replacement |
|---|---|---|
| `architecture_v2.md`, `architecture_v2.1.md` | The original design, before the code. The repo-root `_v2.md` was a byte-identical copy of v2.1 and was deleted | [`../../architecture_v3.md`](../../architecture_v3.md), [`../architecture.md`](../architecture.md) |
| `SETUP.md` | Cited a missing `architecture.md` and a missing Anvil fixture; said Tier 2 is unverified and single-provider (it is cross-checked); its MetaMask steps contradict the tested ones | [`../../README.md`](../../README.md#start-up-guide) |
| `rpc-resilience-results.md` | Hand-written results with no command to reproduce them; says Tier 2 is always `UNVERIFIED` and the breaker trips after 2 failures (SETUP said 3) | `packages/egress/test/` (run `pnpm vitest run packages/egress`) |
| `ai2-doc-sync.md`, `handoff-ai1-explainer.md` | One-off hand-off notes between team members (2026-11-07/09) | [`../../architecture_v3.md`](../../architecture_v3.md) |
| `sepolia/STATUS.md`, `sepolia/RUNBOOK.md`, `sepolia/spikes/*` | Written for `packages/sepolia-layer` (now `experiments/sepolia-layer`); about 30 dead paths, links to another person's local disk | [`../../experiments/sepolia-layer/README.md`](../../experiments/sepolia-layer/README.md), [`../../experiments/sepolia-layer/contracts-tooling/RUNBOOK.md`](../../experiments/sepolia-layer/contracts-tooling/RUNBOOK.md) |
| `test-sessions/*` | Per-session logs of 2026-11-14 to 17 | [`../../test/BUGS.md`](../../test/BUGS.md), [`../testing.md`](../testing.md) |
