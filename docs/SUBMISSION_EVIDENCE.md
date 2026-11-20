# Submission Evidence Matrix

Every headline claim in `README.md` is backed by a file or command output recorded on current code.

## 1. Core Headline Tasks (4 Flows)

| Task | Runtime Code | Automated Tests | Real-Model / On-Chain Evidence | Known Gaps / Limits |
|---|---|---|---|---|
| **1. Send ETH / ERC-20** | `packages/ui/src/server.ts`, `packages/orchestrator/src/pipeline.ts`, `packages/builder/src/calls.ts` | `packages/orchestrator/test/golden.test.ts`, `packages/orchestrator/test/gap-closures.test.ts` | [`results/onchain-campaign-2026-11-19.md`](../results/onchain-campaign-2026-11-19.md) (50-case sample: `0 LOSS`, `19 SENT`, `31 STOPPED`, `0 ERROR`); [`docs/worked-example-send.md`](worked-example-send.md) | ENS resolution reads from an empty server map (`ENS_NOT_FOUND`); `max_fee_cap_wei` checks per-gas price, not `gasUsed * effectiveGasPrice` |
| **2. Pay an invoice** | `packages/docnorm/src/normalise.ts`, `packages/candidates/src/rules.ts`, `packages/policy/src/policy.ts` | `packages/candidates/test/rules.test.ts`, `packages/docnorm/test/` | [`docs/analysis/invoice-hidden-link.md`](analysis/invoice-hidden-link.md) (`P6_CHAIN` fix: `204/204` hidden-`eip681` fixed `ok: 204, harm: 0`); [`results/ablation.md`](../results/ablation.md) (`V4: 0/30`) | Full 3,110-case campaign was not re-run in full in this session (50-case sample + 204 hidden-`eip681` sweep run instead) |
| **3. Approve / Revoke** | `packages/builder/src/calls.ts`, `packages/policy/src/policy.ts`, `packages/verifier/src/verifier.ts` | `packages/orchestrator/test/approvals.test.ts` | [`results/approval-campaign.md`](../results/approval-campaign.md) (90 cases: `14/15` legit `SENT`, `52 STOPPED`, `24 HARM`, `0 ERROR`) | Open gap: user-typed non-allowlisted or lookalike spenders in chat return `REQUIRE_CONFIRM` (6 HARM); model misclassified 12 `ext/*` approval docs as `TRANSFER_ERC20` |
| **4. Explain / Prepare → Sign** | `packages/wallet-access-layer/src/explainer.ts`, `packages/orchestrator/src/machine.ts`, `packages/verifier/src/k6PostVerify.ts` | `packages/orchestrator/test/gap-closures.test.ts`, `packages/ui/test/explainer-wiring.test.ts` | [`docs/analysis/privacy-capture.md`](analysis/privacy-capture.md) (`Prepare` → `VERIFIED` → `Resume` → `AWAITING_CONFIRM` → `POST_VERIFIED`) | `"Explain <txHash>"` replaces the 32-byte hash with `[PENDING_HEX32_1]`; `qwen3-4b` halted `CLARIFYING` on raw `"Explain <hash>"` |

## 2. Security Invariants & Privacy

| Claim | Implementation | Verification |
|---|---|---|
| **K1–K4 verifier + K5 digest binding + K6 post-mining** | `packages/verifier/src/simulateAndVerify.ts`, `packages/interfaces/src/digest.ts`, `packages/orchestrator/src/machine.ts`, `packages/verifier/src/k6PostVerify.ts` | `packages/orchestrator/test/gap-closures.test.ts` (K5 mutation refusal, K6 `FEE_CAP_EXCEEDED`), `packages/verifier/test/` |
| **On-chain `OutcomeAssertions`** | `packages/assertions/contracts/OutcomeAssertions.sol`, `packages/config/src/networks.ts` (`0x1495188052DeeF78c8772e438173419c7534bD21`) | `forge test` in `packages/assertions`; bytecode comparison in [`docs/analysis/outcomeassertions-deployment.md`](analysis/outcomeassertions-deployment.md) (Sepolia `6,834` hex chars vs local `6,852` hex chars, differs from char 15) |
| **Privacy & pre-approval leakage** | `packages/sanitizer/`, `packages/ui/src/ports.ts` (`staticGasUpperBound`), `packages/egress/` | [`docs/analysis/privacy-capture.md`](analysis/privacy-capture.md) (LLM sees handles only; non-local Tier 2 `AUTO` skips `eth_simulateV1` and runs `eth_estimateGas` only post-confirm) |
| **Non-runtime / experimental modules** | `experiments/sepolia-layer/`, `packages/egress/src/merkleVerifier.ts`, `packages/egress/src/canaryDetector.ts`, `packages/ui/src/spent-today.ts`, `packages/mcp-gateway/src/sink.ts` | Documented as non-runtime / standalone-tested in `README.md`, `architecture_v3.md`, `docs/session-permissions.md` |
| **Human-only steps** | — | [`docs/audits/MANUAL-TODO.md`](audits/MANUAL-TODO.md) (MetaMask on Sepolia, Tor daemon, demo video) |
