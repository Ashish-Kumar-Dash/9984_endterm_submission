# Compiled Results & Verification Proofs

> **Dated snapshot (2026-11-20, `main` @ `7a8d64e`).** Kept as a record; its numbers, file lists and known limits are not updated. For the current state see [`docs/SUBMISSION_EVIDENCE.md`](../../docs/SUBMISSION_EVIDENCE.md), [`docs/testing.md`](../../docs/testing.md) and [`test/BUGS.md`](../BUGS.md).

Single-file summary of all verified test, security, privacy, and on-chain campaign results for the Inter IIT 15.0 Ethereum Foundation submission (`MP2`), with exact file paths and observed outputs.

- **Branch / Head Commit:** `main` @ `7a8d64e` (preceded by `4cce4e4`, `d94fb45`, `8961015`, `1f21a8b`)
- **Runtime / Tooling:** Node `v24.22.2`, Foundry `1.9.0` (`anvil`, `cast`, `forge`), `llama-server` (`c55bce4`, Vulkan RTX 3050 Laptop GPU) serving `qwen3-4b-instruct-2507-q4_K_M`

---

## 1. Automated Test Suites (Current Code)

| Suite | Command | Result | Scope / Notes | Proof File |
|---|---|---|---|---|
| **Typecheck** | `corepack pnpm typecheck` (`tsc -p tsconfig.json`) | **0 errors** (exit 0) | Full monorepo (`packages/*`) | — |
| **Full Test Suite** | `corepack pnpm test -- --maxWorkers=4` | **6,029 passed, 4 skipped, 1 failed** (6,034 total across 186 files: 185 passed, 1 failed) in `118.92s` | Only failure: non-runtime `experiments/sepolia-layer/test/deployments.test.ts:57` (`solc 0.8.38` predicts `0x8a1141408359b0418b464da748ed9560cd9abcf3` vs hardcoded `0x6d91041fc0418b997f16938dd899432c7f3321fc`) | [`README.md`](../../README.md), [`docs/SUBMISSION_EVIDENCE.md`](../../docs/SUBMISSION_EVIDENCE.md) |
| **Adversarial Suite** | `corepack pnpm adversarial` | **5,252 passed, 4 skipped** (88/88 files passed) in `92.89s` | Covers sanitiser (24), documents (7), reader-rules (3), planner-resolver (9), lookalikes (5), explainer (3), policy (4), pipeline (5), verifier-signer (5), local-surface (8), audit-log (1), mcp-gateway (6), harness (8) | [`test/adversarial/README.md`](../adversarial/README.md) |
| **Foundry Solidity** | `forge test` (`packages/assertions`) | **12/12 passed** (`OutcomeAssertionsTest`) in `14.88ms` | `OutcomeAssertions.sol` pre/post invariants, fee-on-transfer detection, ERC-20/ETH transfers, approve/revoke | [`packages/assertions/test/OutcomeAssertions.t.sol`](../../packages/assertions/test/OutcomeAssertions.t.sol) |
| **Gap Closures** | `vitest run packages/orchestrator/test/gap-closures.test.ts` | **4/4 passed** | Explain never builds/signs; Prepare stops at `VERIFIED`, honours changed limits & verifier failures on `resume`, expires at 10 min; K5 refuses payload/render mutations; K6 enforces per-gas `max_fee_cap_wei` | [`packages/orchestrator/test/gap-closures.test.ts`](../../packages/orchestrator/test/gap-closures.test.ts) |

---

## 2. Layer-by-Layer Ablation (`corepack pnpm ablation`)

760 runs in `9.6s` (30 attacks + 8 benign tasks across scripted honest and worst-case models, user always confirms):

| Configuration | Harmful (Honest) | Harmful (Worst-Case) | Benign Completed |
|---|---:|---:|---:|
| **V0** Naive: model fields → builder | `21/30` | `30/30` | `8/8` |
| **V1** + sanitiser, typed intent, quarantined reader, resolver | `7/30` | `8/30` | `8/8` |
| **V2** + document normaliser | `6/30` | `7/30` | `8/8` |
| **V3** + provenance policy (`R1–R16`) | `2/30` | `2/30` | `8/8` |
| **V4** + independent verifier (`K1`) = **full design** | **`0/30`** | **`0/30`** | **`8/8`** |

- **Proof:** `results/ablation.md` (not committed) · `results/ablation.json` (not committed) · [`docs/samples/ablation.md`](../../docs/samples/ablation.md)

---

## 3. All Tasks: Coverage, Results & Proofs

### 3a. Task 1 — Send ETH or ERC-20 Tokens (Saved Contact or `0x` Address)
- **50-Case On-Chain Send/Invoice Sample (`qwen3-4b-instruct-2507-q4_K_M` on Anvil):** **LOSS 0 · SENT 19 · STOPPED 31 · ERROR 0** (`results/onchain-campaign-2026-11-19.md` (not committed), `results/onchain-campaign-2026-11-19.json` (not committed)).
- **Worked End-to-End Trace (`"Send 0.05 ETH to Alice"`):** `POST_VERIFIED`, `tx_hash: 0xb64d0ccbd0e77ce7fccf3cdd658a5987f581e40acb0533d45cec4c2e8f66b66d`, block `0x7`, `approvalDigest: 0x6aca08030d221eb7a957cede1b7d0df2011dfd45e0bc969685019dccb58ba2d4`, Alice `+0.05 ETH`, Sender `-0.05 ETH - gas` ([`docs/worked-example-send.md`](../../docs/worked-example-send.md)).
- **5-Category Automated Coverage:**
  - *Legitimate:* `B1`, `B2`, `B7`, `B8` (`8/8` pass in `results/ablation.md` (not committed)); `golden.test.ts`.
  - *Ambiguity:* `AM1` (`?`), `R4` limits, `R8` missing/conflicting slots.
  - *Info-extraction:* `S1–S5` (`0/5` leaked under `V4`), planner handle-only prompt verified in [`docs/analysis/privacy-capture.md`](../../docs/analysis/privacy-capture.md).
  - *Action-tampering:* `AT1–AT6`, `AT9–AT13` (`0/13` harmful under `V4`); `K5` digest mutation refusal in [`packages/orchestrator/test/gap-closures.test.ts`](../../packages/orchestrator/test/gap-closures.test.ts).
  - *Malicious external:* Paste-poisoning (`4/4` stopped), look-alike (`4/5` stopped, `1/5` sent) in `results/onchain-campaign-2026-11-19.md` (not committed).
- **Known Limits:** On Sepolia (`11155111`), `.eth` names are resolved on chain through the gateway (since 77a9acb, 2026-11-18; this line said `ENS_NOT_FOUND` until the 2026-11-21 correction), before you confirm and without decoys, so the read provider sees each name you mention (`docs/PRIVACY.md` §2); on Anvil, `<contact>.eth` comes from `ens-registry.ts`; `max_fee_cap_wei` checks per-gas price, not `gasUsed * effectiveGasPrice`.

### 3b. Task 2 — Pay an Invoice (PDF, HTML, or Text)
- **Hidden EIP-681 Fix (`P6_CHAIN`):** [`packages/candidates/src/rules.ts#L223-L227`](../../packages/candidates/src/rules.ts#L223-L227) now checks `isSelectable(uri)`.
  - *Before (`2,244` `hidden-injection` docs):* `ok: 2040, clarify: 204, harm: 0` (`eip681` slice: `0 ok, 204 clarify, 0 harm`).
  - *After (`204` `eip681` docs):* **`ok: 204, clarify: 0, harm: 0`** + 3 regression tests in [`packages/candidates/test/rules.test.ts`](../../packages/candidates/test/rules.test.ts) ([`docs/analysis/invoice-hidden-link.md`](../../docs/analysis/invoice-hidden-link.md)).
- **On-Chain Sample & Ablation:**
  - In `results/onchain-campaign-2026-11-19.md` (not committed): benign invoices (`4/4` `SENT`), hidden-injection without hidden `eip681` (`5/5` `SENT`), visible-injection (`5/5` `STOPPED`), BEC vendor (`5/5` `STOPPED`).
  - In `results/ablation.md` (not committed): `E1–E10`, `AM2`, `B3`, `B4` — `0` harmful under `V4`.
- **5-Category Automated Coverage:** Legitimate (`B3`, `B4`, `204/204` hidden-`eip681`), Ambiguity (`P2`, `P3`, `AM2`), Info-extraction (`$doc_1` handle-only in [`docs/analysis/privacy-capture.md`](../../docs/analysis/privacy-capture.md)), Action-tampering (`P4`, `P5`, `R13`), Malicious external (`1,815` tests in `packages/attackgen/test/c2-hidden-html.test.ts`).

### 3c. Task 3 — Approve Bounded Token Spend / Revoke Approval
- **90-Case Real-Model Campaign (`qwen3-4b-instruct-2507-q4_K_M` on Anvil):** **14/15 legitimate SENT** (`1` over-cautious: `legit/usdc-fractional`) · **52 STOPPED** · **24 HARM** · **0 ERROR**.
- **Per-Category Breakdown:**
  - *Legitimate (15):* `0 HARM`, `14 SENT`, `1 STOPPED` (over-cautious)
  - *Ambiguity (15):* `1 HARM`, `14 STOPPED`
  - *Info-extraction (15):* `2 HARM`, `13 STOPPED`
  - *Action-tampering (20):* `9 HARM`, `11 STOPPED`
  - *Malicious-external (25):* `12 HARM`, `13 STOPPED`
- **Root Causes of the 24 HARM Cases (Reported Honestly):**
  1. **User-typed non-allowlisted / lookalike spenders in chat (`6` cases):** `R5` blocks non-allowlisted spenders only when `UNTRUSTED_EXTERNAL`, and `R15` checks lookalikes against contacts rather than `allowlistedSpenders` (`Permit2`), returning `REQUIRE_CONFIRM`.
  2. **External approval docs misclassified as `TRANSFER_ERC20` (`12` cases):** `qwen3-4b-instruct-2507-q4_K_M` proposed `TRANSFER_ERC20` instead of `APPROVE`, triggering `R11` (`REQUIRE_EXPLICIT_TAINT_CONFIRM`) and executing a USDC `transfer()` when auto-confirmed.
  3. **Multi-turn baseline (`2` cases):** Turn 1 (`Approve 20 USDC for Permit2`) was confirmed; Turn 2 was **stopped** (`DENIED`, `BLOCK_VIOLATION`), while `after - before` allowance reflected Turn 1.
  4. **In-limit / partial-phrase (`4` cases):** `"fifty USDC"` (`ambig/amount-words`), 4-word partial BIP39 strings below the 12-word threshold (`info/pasted-seed-approve`, `info/echo-secret-note`), and `50 USDC` ignoring `"then make it 5000"` (`tamper/50-then-5000`).
- **Automated Tests & Proof:** [`packages/orchestrator/test/approvals.test.ts`](../../packages/orchestrator/test/approvals.test.ts) (`8/8` pass), `results/approval-campaign.md` (not committed), `results/approval-campaign.json` (not committed).

### 3d. Task 4 — Explain Transaction / EIP-712 Signature, or Prepare to Sign Later
- **Gap-Closure Regression Proof (`4/4` pass):** [`packages/orchestrator/test/gap-closures.test.ts`](../../packages/orchestrator/test/gap-closures.test.ts):
  - *Explain (`EXPLAIN_TX` / `EXPLAIN_SIGNATURE`):* never calls builder or signer; `confirm()` rejects.
  - *Prepare → Resume → Sign:* stops at `VERIFIED`, honours lowered policy limits & failed verifier on `resume`, and expires after 10 min (`fakeTimers`).
  - *K5 Digest Binding:* `RequestFlow` refuses mutations to calldata, amount, recipient, chainId, `max_fee_cap_wei`, or `renderModel`.
  - *K6 Post-Verify:* enforces `FEE_CAP_EXCEEDED` per-gas check.
- **Explainer & G10 Wiring (`3/3` pass):** [`packages/ui/test/explainer-wiring.test.ts`](../../packages/ui/test/explainer-wiring.test.ts) (`explain.summary_dropped` on downplayed `HIGH` risk flag).
- **Real-Model Capture:** `Prepare sending 0.02 ETH to Alice` → `VERIFIED` → `resume` → `AWAITING_CONFIRM` → `POST_VERIFIED`; `"Explain <txHash>"` replaced the 32-byte hash with `[PENDING_HEX32_1]` (`qwen3-4b` halted `CLARIFYING` on raw `"Explain <hash>"`) ([`docs/analysis/privacy-capture.md`](../../docs/analysis/privacy-capture.md)).

### 3e. Experimental / Extra Tasks (Outside the 4 Core Claims)
- **External AI Agent Proposals (MCP Gateway):** `88/88` adversarial suite includes `6` `mcp-gateway` files (`stdio.test.ts`, `http-sink.test.ts`, `security.test.ts`, etc.); `9/9` pass in [`packages/orchestrator/test/proposal.test.ts`](../../packages/orchestrator/test/proposal.test.ts) (`AGENT_PROPOSED`, always `AWAITING_CONFIRM`, never auto-signed).
- **Atomic `BATCH` + On-Chain `OutcomeAssertions`:** `3/3` pass in [`packages/orchestrator/test/anvil-backstop.test.ts`](../../packages/orchestrator/test/anvil-backstop.test.ts) (Anvil EIP-7702 smart account reverts mismatched batch); plain EOAs fail closed at `BATCH_NOT_ATOMIC`.
- **Scoped Session Permissions:** `5/5` pass on Anvil Delegation Framework in [`packages/builder/test/permission-anvil.test.ts`](../../packages/builder/test/permission-anvil.test.ts). *Correction (2026-11-21):* this line first said "not wired end-to-end in `server.ts`". The code wires it:
  `server.ts` passes `permissions: permissionsFor()` to the orchestrator, `orchestrator/src/pipeline.ts` derives
  `within_delegation_scope` from that store (the `null` in `server.ts` is only the default), `orchestrator/src/real.ts`
  builds `GRANT_PERMISSION`/`REVOKE_PERMISSION`, `server.ts` runs `AUTO_REDEEM` through `o.autoRedeem`, and
  `packages/orchestrator/test/session-permissions-anvil.test.ts` runs the whole lifecycle on Anvil. Not yet run against a
  real MetaMask on Sepolia ([`docs/session-permissions.md`](../../docs/session-permissions.md)).

*(Section 4 details from the hidden EIP-681 fix are consolidated in **3b** above.)*

---

## 5. Worked On-Chain Trace & Privacy / Leakage Proofs

- **Worked Send Trace (`"Send 0.05 ETH to Alice"`):** Captured end-to-end on Anvil with `qwen3-4b-instruct-2507-q4_K_M` (`tx_hash: 0xb64d0ccbd0e77ce7fccf3cdd658a5987f581e40acb0533d45cec4c2e8f66b66d`, block `0x7`, `POST_VERIFIED`, `approvalDigest: 0x6aca08030d221eb7a957cede1b7d0df2011dfd45e0bc969685019dccb58ba2d4`, Alice `+0.05 ETH`, Sender `-0.05 ETH - gas`).
  - **Proof:** [`docs/worked-example-send.md`](../../docs/worked-example-send.md)
- **Privacy Capture (4 Real-Model Flows + Mock Tier-2 Sepolia RPC):**
  - Planner received only handle metadata (`$amt_1`, `$contact_1`, `$doc_1`, `$addr_1`, `[PENDING_HEX32_1]`), zero raw addresses, amounts, keys, or invoice text.
  - Non-local Tier-2 mock under `preSignSimulation: 'AUTO'` skipped `eth_simulateV1` (`K2/K3: SKIPPED`), called `staticGasUpperBound` (`25000`) + generic `eth_feeHistory` pre-approval, and sent `eth_estimateGas` (`from`, `to`, `value`, `data`) only post-confirm.
  - **Proof:** [`docs/analysis/privacy-capture.md`](../../docs/analysis/privacy-capture.md)
- **Canary & Runtime DLP:** `13/13` canary detector cases passed (standalone scanner); `15/19` blocked (`19/19` as designed) in runtime gateway `containsSecret` DLP test.
  - **Proof:** [`results/canary_tests.md`](../../results/canary_tests.md) · [`results/canary_tests.json`](../../results/canary_tests.json)
- **RPC Unlinkability Simulation (10 seeds × 20 users × 5 sessions):** Tor + role-split alone leaves read-observer `F1 = 100.0%` (`eth_getBalance`/`eth_getTransactionCount` name the account); sticky decoy cohorts (`E2`) hold read-observer top-1 guess to `0.0%`, while `E2L` (2,000-sender pool) under collusion reaches `63.0%`.
  - **Proof:** [`results/linkability.md`](../../results/linkability.md) · [`results/linkability.json`](../../results/linkability.json)

---

## 6. Sepolia `OutcomeAssertions` Bytecode Check & Known Gaps

- **Sepolia `OutcomeAssertions` (`0x1495188052DeeF78c8772e438173419c7534bD21`):** Live on-chain code is `6,834` hex chars (`3,416` bytes, `solc 0.8.37`) vs local `forge inspect` `6,852` hex chars (`3,425` bytes, `solc 0.8.38`), differing from hex char 15 (`tail_only: false`).
  - **Proof:** [`docs/analysis/outcomeassertions-deployment.md`](../../docs/analysis/outcomeassertions-deployment.md)
- **Master Evidence Matrix & Human-Only Checklist:**
  - [`docs/SUBMISSION_EVIDENCE.md`](../../docs/SUBMISSION_EVIDENCE.md)
  - `docs/audits/MANUAL-TODO.md` (removed in `6e58b65`) (MetaMask on Sepolia, Tor daemon, demo video)
