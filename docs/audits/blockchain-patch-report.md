# Blockchain-Side Audit Remediation Report

**Audit Source:** `docs/audits/blockchain-trace.md`  
**Environment:** WSL Linux (`Node.js v24.22.2`, Foundry `anvil`/`cast`/`forge`), repo at `MP2/` on branch `fix/network-privacy-egress-and-ports` (no commits, branches, or new dependencies added; `packages/assertions/contracts/*.sol` untouched).

---

## 1. Phase 0 Baseline & Re-Verification Table

### Baseline Runs
- `corepack pnpm typecheck`: Failed with 1 pre-existing workspace symlink issue (`packages/orchestrator/src/pipeline.ts(9,50): TS2307 Cannot find module '@acl/lookalike'`, missing symlink `packages/orchestrator/node_modules/@acl/lookalike -> ../../../lookalike`, restored).
- `corepack pnpm test -- --maxWorkers=4`: `173 passed | 1 skipped (174)` files; `5,940 passed | 7 skipped (5,947)` tests (`897.45s`).
- `corepack pnpm adversarial`: `88 passed (88)` files; `5,206 passed | 4 skipped (5,210)` tests (`732.50s`).

### Re-Verification of `F-01` – `F-14`
| ID | Reproduced? | Verified Location | Resolution |
|---|---|---|---|
| **F-01** | Yes | `packages/verifier/src/permission.ts:209-214,236` | Fixed (Phase 1): `verifyPermission` sets `K2: 'SKIPPED'`, `K3: 'SKIPPED'`, `simulation_mode: 'skipped'` when `input.simulation` is absent (`i5.ts` updated with `'skipped'` + `corepack pnpm schemas`). |
| **F-02** | Yes | `packages/verifier/src/verifier.ts:194-210`, `simulateAndVerify.ts:216-285`, `permission.ts:214,231`, `interfaces/src/i5.ts:103,111,126` | Fixed (Phase 1, Option b): Removed `computeK5ApprovalDigest`, removed `checks.K5` and dummy `approval_digest` from `SimulatedBundle` (`i5.ts`, `fixtures.ts`, `stubs.ts`, `simulateAndVerify.ts`, `permission.ts`, regenerated `schemas/`). `approvalDigest` in `@acl/interfaces` (`EF-AL/approval/v1`) enforced by `RequestFlow` (`[10]`) and `[S]` is now the single canonical K5 digest. |
| **F-03** | Yes | `packages/verifier/src/k6PostVerify.ts:74-96`, `packages/orchestrator/src/real.ts:436-437`, `packages/ui/src/server.ts:417-432` | Fixed (Phase 1): `verifyK6MinedTransaction` checks `minedTx.from` against `expectedFrom`; `real.ts:postVerify` passes `payload.from`; `server.ts:transactionFor` always checks `t.from` and returns `from: t.from` across both `metamask` and `anvil-test` modes. |
| **F-04** | Yes | `packages/mcp-gateway/src/gateway.ts:447,477-483` | Fixed (Phase 2): Replaced hardcoded `'USDC'` lookup with `findTokenMeta(args.chain_id, normalizedToken)`, failing closed with `UNSUPPORTED_TOKEN` if unregistered. |
| **F-05** | Yes | `packages/interfaces/src/render.ts:35`, `packages/ui/app/gas.ts:32-51`, `packages/signer/src/anvil-test-signer.ts:58-65`, `packages/signer/src/session-key.ts:38-45`, `packages/verifier/src/k6PostVerify.ts:74-96` | Fixed (Phase 1): Added optional `max_fee_cap_wei` to `RenderModel` (automatically covered by `approvalDigest`); enforced `FEE_CAP_EXCEEDED` in `withGas` (`eth_sendTransaction` and `wallet_sendCalls`), `withGasPrice`, `AnvilTestSigner`, `SessionKeyAdapter`, and `verifyK6MinedTransaction`. |
| **F-06** | Yes | `packages/ui/src/server.ts:1404-1424`, `packages/mcp-gateway/src/gateway.ts:75` | Fixed (Phase 2): `bridgeSink.explain` now appends an `AuditLog` event (`mcp.explain_tx`) with no raw external strings and marks `tx.to === null` as `CONTRACT_CREATION`; `cleanExplanation` preserves `CONTRACT_CREATION`. |
| **F-07** | Yes | `packages/ui/src/server.ts:606-610`, `packages/ui/app/Chat.tsx:374` | Fixed (Phase 3): Added explicit Anvil startup hint (`pnpm anvil:smart-account`) and actionable `NOT_A_SMART_ACCOUNT` guidance in `Chat.tsx` for both Sepolia (MetaMask Smart Account) and Anvil (`pnpm anvil:smart-account`). |
| **F-08** | Yes | `packages/wallet-access-layer/src/fx.ts:43-53`, `packages/ui/scripts/anvil-setup.ts:70-81` | Fixed (Phase 3): Added Anvil (`31337`) entries to `CHAINLINK_FEEDS` reusing the Sepolia feed addresses (no invented addresses), and updated `anvil-setup.ts` to etch a 28-byte `AggregatorV3Interface.latestRoundData()` mock for ETH/USD (`$2500`) and USDC/USD (`$1`), verified live via `cast call`. |
| **F-09** | Partial | `packages/orchestrator/src/pipeline.ts:801-815` (`server.ts:582-587` intentional) | Fixed (Phase 2): `pipeline.ts:confirm` checks `signer.callsStatus(outcome.calls_id)` when available so direct `MetaMaskAdapter` callers resolve `CONFIRMED`/`FAILED` instead of stalling in `SENT_TO_WALLET`. Kept `batchAccountFor` rejecting `'ready'` per explicit security comment at `server.ts:582-583`. |
| **F-10** | Yes | `packages/ui/src/server.ts:1447-1454` | Fixed (Phase 2): Added startup preflight check for `castBinary()` in `server.ts` warning explicitly when Foundry `cast` is missing, while keeping K1 strictly fail-closed. |
| **F-11** | Partial | `packages/config/src/networks.ts:40-47` (`packages/assertions/src/create2.ts` not present) | Fixed (Phase 4): `DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS` already lives in `packages/config/src/networks.ts`; clarified comments and docs that `networks.ts` is the single runtime source of truth (`ANVIL_CONFIG` = CREATE2 salt-0, `SEPOLIA_CONFIG` = live Sepolia deployment). |
| **F-12** | Yes | `packages/orchestrator/src/real.ts:385-390` | Fixed (Phase 2): `real.verifier` now invokes `opts.simulate(payload)` for `BATCH` payloads and passes state diff / events / revert status (or `simulationSkipped: true`) into `simulateAndVerify`. |
| **F-13** | Partial | `packages/egress/src/jitter.ts:23`, `socksTransport.ts:46`, `packages/orchestrator/src/vault.ts:8` (`egressGateway.ts` already absent) | Fixed (Phase 4): Aligned stale comments in `jitter.ts`, `socksTransport.ts`, and `vault.ts`. |
| **F-14** | Yes | `packages/orchestrator/src/real.ts:449-515` | Fixed (Phase 2): `real.explain` marks `tx.to === null` as `CONTRACT_CREATION` (instead of zero address) and runs `verifyK1TypedDataDigest(td)` on `EXPLAIN_SIGNATURE`, flagging any `viem` vs `ethers` digest mismatch. |

### Unused Code & Not-Connected Cleanup (Phase 4)
- **Removed:**
  - `buildWalletExecutionPayload` in `packages/builder/src/builder.ts` (unused EIP-5792 v1.0 helper, schema-incompatible with MetaMask v2).
  - `packages/builder/src/delegation.ts` (deprecated legacy T4 caveat builder that treated `OutcomeAssertions` as an `ICaveatEnforcer`) and its re-export in `packages/builder/src/index.ts`; updated `packages/harness/test/blockchain-harness.test.ts` to test active v1.3.0 `caveatsFor` / `delegationTypedData` from `packages/builder/src/permission.ts`.
- **Moved out of `packages/`:**
  - `packages/sepolia-layer` → `experiments/sepolia-layer` (with `experiments/sepolia-layer/README.md` marking it non-runtime; updated `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.json`, and `test/adversarial/targets.ts`).
- **Wired into live ENS path:**
  - `packages/resolver-bridge/src/query-hygiene.ts`: wired `assertNoHex32PendingRpcLookup` into `packages/orchestrator/src/real.ts` before ENS resolution, and wired `gatewayUrls: []` (disabling off-chain CCIP-Read) into `packages/wallet-access-layer/src/ens.ts`.
- **Marked experimental / test-only:**
  - `packages/egress/src/merkleVerifier.ts`: marked `@experimental` standalone MPT proof verifier (not wired into Tier 2 fallback because Tier 2 is only active when Helios is unavailable, so no trusted Helios `stateRoot` exists).
  - `canaryDetector.ts` (`CanaryDetector`, `SYNTHETIC_CANARIES`), `signer/src/adapter.ts` (`signAndVerify`), `mcp-gateway/src/sink.ts` (`InMemoryProposalSink`), and `ui/src/spent-today.ts` (`spentToday`): labeled `@internal Test-only`.
- **Already absent / not reproduced:** `packages/orchestrator/src/egressGateway.ts`, `packages/assertions/src/create2.ts`, `createViemClientForNetwork`, `getPolicyConfigForNetwork`.

---

## 2. Regression Tests Added (Proven to Fail Before Patch, Pass After)
- `packages/verifier/test/audit-regressions.test.ts`: `F-01`, `F-02`, `F-03`, `F-05` (`RenderModel.max_fee_cap_wei` + K6 `FEE_CAP_EXCEEDED`).
- `packages/ui/test/audit-regressions.test.ts`: `F-05` (`withGas` refuses send when `maxFeePerGas > maxFeeCapWei`).
- `packages/mcp-gateway/test/audit-regressions.test.ts`: `F-04` (DAI address passed to `evaluatePolicy`, not USDC), `F-06` (`cleanExplanation` preserves `CONTRACT_CREATION`).
- `packages/orchestrator/test/audit-regressions.test.ts`: `F-12` (batch calls `opts.simulate`), `F-14` (`EXPLAIN_TX` with `to === null` reports `CONTRACT_CREATION`).
- `packages/wallet-access-layer/test/audit-regressions.test.ts`: `F-08` (`CHAINLINK_FEEDS[31337]` populated).

### Existing Tests Updated for Deliberate Schema Changes (`F-02`)
- `packages/verifier/test/batch.test.ts`: Removed `expect(bundle.checks.K5).toBe('PASS')` (K5 removed from `SimulatedBundle`).
- `packages/orchestrator/test/batch-limits.test.ts`: Removed `approval_digest` and `K5: 'PASS'` from inline `SimulatedBundle` fixture.
- `packages/harness/test/blockchain-harness.test.ts`: Removed unused `computeK5ApprovalDigest` and `buildWalletExecutionPayload` imports.

---

## 3. Design Decisions
1. **`F-02` Option (b):** Because `renderModelFor()` depends on `bundle.decoded` and Policy #2 (`pipeline.ts:696-718`), K5 was removed from `SimulatedBundle` rather than reordering the pipeline. `approvalDigest()` in `@acl/interfaces` (`EF-AL/approval/v1`) enforced by `RequestFlow` (`[10]`) and `[S]` is the sole canonical K5 digest.
2. **`F-09` `atomicCapability === 'ready'`:** Kept `batchAccountFor` requiring `'supported'` (never `'ready'`) so MetaMask never silently bundles an EIP-7702 account upgrade inside a payment prompt.
3. **`F-08` Anvil Chainlink Feeds:** Reused Sepolia's verified feed addresses on chain `31337` with a 28-byte `AggregatorV3Interface.latestRoundData()` mock etched by `anvil-setup.ts`, avoiding invented addresses while keeping Sepolia/Mainnet feeds untouched.

---

## 4. Final Verification Results
- Clean-copy check (`/tmp/mp2-clean-check`, `node_modules` stripped): `corepack pnpm install --frozen-lockfile && corepack pnpm typecheck`: **0 errors** (`4.8s` install)
- `corepack pnpm typecheck` (repo): **0 errors**
- Affected cleanup suite (`blockchain-harness.test.ts`, `experiments/sepolia-layer/test/listener.test.ts`, `merkleVerifier.test.ts`, `fx.test.ts`): **4 passed (4)** files; **59 passed | 1 skipped (60)** tests
- `corepack pnpm test -- --maxWorkers=4`: **182 passed | 1 skipped (183)** files; **5,958 passed | 7 skipped (5,965)** tests (`975.69s`)
- `forge test` (`packages/assertions`): **12 passed, 0 failed, 0 skipped**
- `corepack pnpm ablation`: **760 runs in 16.2 s** (`V4: 0/30 honest, 0/30 worst-case, 8/8 benign`)
- Live Anvil `anvil-setup.ts` + `cast call` on mock Chainlink feeds: **ETH/USD = `$2500` (`250000000000`)**, **USDC/USD = `$1` (`100000000`)**
- `corepack pnpm adversarial`: **88 passed (88)** files; **5,207 passed | 4 skipped (5,211)** tests (`739.01s`)
