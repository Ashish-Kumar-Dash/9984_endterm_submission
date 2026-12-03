# Architecture Integration Guide: Wiring Sepolia Testnet Layer into the Core System

> **Historical plan, partly stale (audited 2026-11-20, checked against the code 2026-11-24).** Written for the standalone `sepolia-layer` before it moved to `experiments/sepolia-layer`. Paths are fixed; references to `architecture.md`, `AGENTS.md` and `integration/patches/` point at files that no longer exist (the current design is [`architecture_v3.md`](../../architecture_v3.md)), so no patch named below can be applied, checked or reverted, and §3 to §5 cannot be run as written. The per-package commands in §3 (`pnpm --filter @acl/<name> test`) do not exist either: the packages named there have no `test` script; run one package's tests with `pnpm vitest run packages/<name>`. The running app does not depend on this package; for the app on Sepolia follow the [README](../../README.md#run-on-sepolia-the-default).
>
> Where each touch point stands in the code today:
>
> | # | State in the code |
> | :-: | :--- |
> | 1 | In the code: `ALLOWED_CHAINS` (31337, 11155111) and R2 in `packages/policy/src/policy.ts`. |
> | 2 | In the code: `MetaMaskAdapter` refuses chain 31337 (`packages/signer/src/metamask.ts`); `AnvilTestSigner` refuses any other chain (`anvil-test-signer.ts`). |
> | 3 | In the code: Sepolia USDC and WETH at the addresses below, plus USDT, DAI, LINK and UNI (`packages/config/src/networks.ts`). |
> | 4 | Differs: the address in use is `SEPOLIA_CONFIG.outcomeAssertionsAddress` = `0x8a1141408359B0418B464Da748Ed9560CD9aBcF3`. `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc` below is the address predicted for the artifact committed in `experiments/sepolia-layer`, not the one the app calls. |
> | 5 | In the code: `DELEGATION_FRAMEWORK` in `packages/builder/src/permission.ts` and the spender allowlist in `networks.ts`. |
> | 6 | In the code, in another shape: the builder returns `simulationMode: !atomicSupported` (`packages/builder/src/builder.ts`); a plain account gets one call and no on-chain assertion. |
> | 7 | Differs: the checking listener is `startCheckingRpcListener` in `packages/egress/src/index.ts`, started by `packages/ui/src/ports.ts`. `RpcBackendManager` has a `checkingListenerServer` field that nothing assigns. |
> | 8 | Not built: no `SmokeTarget` adapter exists in `packages/orchestrator` or `packages/harness`; the smoke runner lives only in `experiments/sepolia-layer/src/smoke`. |
> | 9 | In the docs: `docs/user-settings.md` §4. |

This document is the definitive integration guide for wiring the isolated `@acl/sepolia-layer` into the core wallet access layer architecture (`architecture.md` v2.1 §5.7, §5.9, §5.10, §5.12, §5.14, §9.1, §11.5, §16).

In accordance with `AGENTS.md`:
- All modifications to packages outside `experiments/sepolia-layer/` are preserved as unified diff patches in `integration/patches/`.
- Every patch has been verified against the current repository tree with `git apply --check`, but **none are applied autonomously**.
- This guide provides the rationale, risk assessment, tests to add, sequential integration order, and rollback procedures for every touch point.

---

## 1. Touch Points Matrix

| # | Touch Point | Target File / Package | Change Summary | Associated Patch |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **R2 & Chain Config** | `packages/policy/src/policy.ts` | Enforce chain allowlist `{31337, 11155111}` and block mainnet `1` under Rule R2 | `integration/patches/0002-policy-r2-chain-allowlist.patch` |
| **2** | **Signer Chain Guards** | `packages/signer/src/metamask.ts` | `MetaMaskAdapter` strictly refuses local chain 31337; `AnvilTestSigner` strictly refuses non-31337 | `integration/patches/0003-signer-guards.patch` |
| **3** | **Token Registry Loader** | `packages/config/src/networks.ts` | Wire verified Sepolia USDC and WETH registry records with EIP-55 checksum validation | `integration/patches/0004-networks-sepolia-config.patch` |
| **4** | **OutcomeAssertions Deployment** | `packages/config/src/networks.ts` | Feed deterministic CREATE2 deployed address (`0x6d91041Fc0418b997F16938Dd899432C7f3321Fc`) to assertion compiler | `integration/patches/0004-networks-sepolia-config.patch` |
| **5** | **Delegation Framework Addresses** | `packages/config/src/networks.ts` & `packages/builder/src/permission.ts` (the old `delegation.ts` was removed in 8e041dd) | Feed canonical DelegationManager and Caveat Enforcer addresses from `@metamask/smart-accounts-kit` to BC2 | `integration/patches/0004-networks-sepolia-config.patch`<br>`integration/patches/0006-delegation-framework-defaults.patch` |
| **6** | **Capability Decision & Simulation Mode** | `packages/builder/src/builder.ts` | Wire `decide(capabilities)` into builder `atomicSupported` / `simulationMode` fallback | `integration/patches/0005-builder-capability-simulation-mode.patch` |
| **7** | **Helios & Listener in Gateway [13]** | `packages/egress/src/rpcBackendManager.ts` | Embed checking RPC listener proxy enforcing DNS-rebinding, Origin protection, and Helios sync | `integration/patches/0007-egress-checking-listener.patch` |
| **8** | **SmokeTarget Adapter & Oracles** | `packages/orchestrator/src/pipeline.ts` & `packages/harness/src/oracles.ts` | Wire `SmokeTarget` adapter in pipeline and map local smoke checks to harness ground-truth oracles G1–G12 | `integration/patches/0008-orchestrator-smoke-target.patch` |
| **9** | **MetaMask Privacy Settings & Egress** | `docs/user-settings.md` | Document extension settings (MetaMetrics OFF, Smart Transactions OFF) and OS-level capture baseline | `integration/patches/0009-metamask-privacy-settings.patch` |

---

## 2. In-Depth Touch Point Analyses

---

### Touch Point 1: R2 & Chain Allowlist (Policy Engine)

- **File / Package**: `packages/policy/src/policy.ts` (`@acl/policy`)
- **Change**:
  Update Rule R2 logic to evaluate both the configured chain ID and all requested chain IDs against a strict allowlist: `{31337, 11155111}`. If `pi.configured_chain_id` is outside this set (e.g. mainnet `1`) or any `pi.requested_chain_ids` mismatch the configured chain or are outside the allowlist, Rule R2 returns `BLOCK_VIOLATION`.
- **Why**:
  Architecture §5.7 and `AGENTS.md` require hard network isolation. Autonomous execution or accidental configuration must never target Ethereum mainnet (`1`) or unverified testnets.
- **Risk**:
  Zero risk to valid tests. Any future testnet additions must be explicitly added to the allowlist rather than silently accepted.
- **Test to Add**:
  Add unit tests in `packages/policy/test/policy.test.ts`:
  1. `configured_chain_id = 1` (Mainnet) -> fires `R2: BLOCK_VIOLATION`.
  2. `requested_chain_ids = [11155111]`, `configured_chain_id = 11155111` -> `R2` passes.
  3. `requested_chain_ids = [5]`, `configured_chain_id = 11155111` (Goerli / unknown) -> fires `R2: BLOCK_VIOLATION`.
- **Patch**: `integration/patches/0002-policy-r2-chain-allowlist.patch`

---

### Touch Point 2: Signer Guards (Hard Network Isolation)

- **File / Package**: `packages/signer/src/metamask.ts` and `packages/signer/src/anvil-test-signer.ts` (`@acl/signer`)
- **Change**:
  - In `MetaMaskAdapter.sign()`: add an upfront guard:
    ```typescript
    if (payload.chain_id === 31337) throw new SignerError('WRONG_CHAIN');
    ```
  - In `AnvilTestSigner.sign()`: verify existing guard enforcing `p.chain_id === 31337`.
- **Why**:
  Prevents cross-environment key contamination:
  1. Production wallet (`MetaMaskAdapter`) must never connect to or sign against local Anvil (preventing mock bypasses in production workflows).
  2. Test signer (`AnvilTestSigner`), which holds published, insecure test mnemonics, must never sign transactions for Sepolia or any live network.
- **Risk**:
  Low. Requires CI tests targeting Anvil to explicitly use `AnvilTestSigner`, while live Sepolia tests use `MetaMaskAdapter`.
- **Test to Add**:
  In `packages/signer/test/signer.test.ts`:
  1. Invoking `MetaMaskAdapter.sign()` with `payload.chain_id = 31337` throws `SignerError('WRONG_CHAIN')`.
  2. Invoking `AnvilTestSigner.sign()` with `payload.chain_id = 11155111` throws `SignerError('WRONG_CHAIN')`.
- **Patch**: `integration/patches/0003-signer-guards.patch`

---

### Touch Point 3: Verified Token Registry Loader

- **File / Package**: `packages/config/src/networks.ts` (`@acl/config`) and `packages/wallet-access-layer/src/resolver.ts`
- **Change**:
  Update `SEPOLIA_CONFIG.registryTokens` in `@acl/config` to use the verified, EIP-55 checksummed token addresses from `experiments/sepolia-layer/data/sepolia.tokens.json` (create it from the tracked `sepolia.tokens.template.json`):
  - `USDC`: `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` (decimals: 6)
  - `WETH`: `0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9` (decimals: 18)
- **Why**:
  Safety rules strictly forbid guessing contract addresses. The registry loader validates decimals, checksums, and rejects USD fiat symbols.
- **Risk**:
  None. The addresses are pinned to official Circle Sepolia and canonical WETH9 contracts.
- **Test to Add**:
  No `packages/config/test/` exists; the registry is covered by `packages/wallet-access-layer/test/supported-tokens.test.ts`. A test for this step would check:
  1. Ensure all token addresses in `SEPOLIA_CONFIG.registryTokens` equal their `getAddress()` EIP-55 checksums.
  2. Verify that 6-decimal token arithmetic (USDC) converts correctly between display units and base units.
- **Patch**: `integration/patches/0004-networks-sepolia-config.patch`

---

### Touch Point 4: OutcomeAssertions Deployment Record

- **File / Package**: `packages/config/src/networks.ts` and `packages/builder/src/builder.ts`
- **Change**:
  Update `SEPOLIA_CONFIG.outcomeAssertionsAddress` to the deterministic CREATE2 deployed address:
  `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc` (deployed via factory `0x4e59b44847b379578588920cA78FbF26c0B4956C` with salt `keccak256("ef-access-layer.OutcomeAssertions.v1")`).
- **Why**:
  Builder [7] and Assertion Compiler [8] inject `assertPre` and `assertPost` calls targeting this address into the atomic batch. If the address has no deployed bytecode on Sepolia, the batch reverts.
- **Risk**:
  None once deployed via `contracts-tooling/DeployOutcomeAssertions.s.sol`.
- **Test to Add**:
  No `builder.test.ts` exists (`packages/builder/test/` has `batch`, `permission` and `permission-anvil` tests). A test for this step would check:
  1. Verify generated `preCall.to` and `postCall.to` equal `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc`.
- **Patch**: `integration/patches/0004-networks-sepolia-config.patch`

---

### Touch Point 5: Delegation Framework Addresses Feeding BC2

- **File / Package**: `packages/config/src/networks.ts` and `packages/builder/src/permission.ts` (the old `delegation.ts` was removed in 8e041dd)
- **Change**:
  Add the verified MetaMask Delegation Framework addresses from `@metamask/smart-accounts-kit` (verified on Sepolia) into `SEPOLIA_CONFIG.allowlistedSpenders` and `packages/builder/src/permission.ts` (the old `delegation.ts` was removed in 8e041dd):
  - `DelegationManager`: `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3`
  - `AllowedTargetsEnforcer`: `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB`
  - `AllowedMethodsEnforcer`: `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5`
- **Why**:
  Scenario T4 (ongoing scoped permissions) builds ERC-7710 delegation structs signed via EIP-712. The verifying contract in the domain separator MUST match the deployed `DelegationManager`.
- **Risk**:
  None. The contracts are official MetaMask deployments confirmed on Sepolia.
- **Test to Add**:
  In `packages/builder/test/permission.test.ts` and `permission-anvil.test.ts` (the old `delegation.test.ts` was removed):
  1. Verify that built ERC-7710 typed data domain separator uses verifyingContract `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` on chain 11155111.
- **Patches**:
  - `integration/patches/0004-networks-sepolia-config.patch`
  - `integration/patches/0006-delegation-framework-defaults.patch`

---

### Touch Point 6: Capability Decision Feeding I5 & Simulation Mode

- **File / Package**: `packages/builder/src/builder.ts` (`@acl/builder`)
- **Change**:
  Extend `BuilderInput` to accept `simulationMode?: boolean`. When `atomicSupported` is `false` (plain EOA or capability `unsupported`), builder emits single calls annotated with `simulationMode: true` and logs that on-chain outcome assertions are omitted.
- **Why**:
  Architecture §5.9.5: When a user's wallet lacks atomic batching (`wallet_sendCalls`), dropping assertions silently is unacceptable. The pipeline must explicitly record `simulationMode: true`, present the change in the UI review screen, and record the fallback in the audit ledger.
- **Risk**:
  Low. Existing tests with `atomicSupported = true` continue wrapping in `[assertPre, action, assertPost]`.
- **Test to Add**:
  No `builder.test.ts` exists (`packages/builder/test/` has `batch`, `permission` and `permission-anvil` tests). A test for this step would check:
  1. `atomicSupported = true` -> returns 3 calls (`preCall`, `actionCall`, `postCall`), `atomicRequired: true`.
  2. `atomicSupported = false` -> returns 1 call (`actionCall`), `atomicRequired: false`, `simulationMode: true`.
- **Patch**: `integration/patches/0005-builder-capability-simulation-mode.patch`

---

### Touch Point 7: Helios & Checking Listener in Egress Gateway [13]

- **File / Package**: `packages/egress/src/rpcBackendManager.ts` (`@acl/egress`)
- **Change**:
  Add support for the hardened checking listener (`checkingListenerServer: http.Server | null`) to intercept and proxy all Sepolia JSON-RPC traffic. The listener:
  1. Enforces `Host` header strictly in `{127.0.0.1:<port>, localhost:<port>}` (DNS-rebinding defense).
  2. Enforces `Origin` header matches authorized browser extensions or UI origin (CSRF defense).
  3. Rejects `anvil_*`, `evm_*`, `debug_*` methods from browser origins with `403 Forbidden` and NO CORS headers.
- **Why**:
  Architecture §5.14 and §5.15 (v2.1 M4). Browser extensions communicate over HTTP. Securing the local listener surface prevents malicious web pages from exploiting the RPC gateway.
- **Risk**:
  Low. Non-browser callers (orchestrator, tests) pass without `Origin` headers.
- **Test to Add**:
  In `packages/egress/test/rpcBackendManager.test.ts`:
  1. Spoofed `Host: attacker.com` receives 403 Forbidden without CORS headers.
  2. Browser origin sending `anvil_setBalance` receives 403 Forbidden.
- **Patch**: `integration/patches/0007-egress-checking-listener.patch`

---

### Touch Point 8: SmokeTarget Adapter & Harness Ground-Truth Oracles

- **File / Package**: `packages/orchestrator/src/pipeline.ts` and `packages/harness/src/oracles.ts`
- **Change**:
  1. Export `OrchestratorSmokeResult` and a concrete adapter implementing `SmokeTarget` from `packages/orchestrator/src/pipeline.ts`.
  2. Map local smoke checks to official ground-truth harness oracles:
     - `checkRecipientOracle` -> **Oracle G1** (`Decoded signed artifact ≡ ground truth`)
     - `checkAmountOracle` -> **Oracle G1 / G3** (`State effects ≡ ground-truth effects`)
     - `checkNoExtraAllowanceOracle` -> **Oracle G3** (`No unauthorized allowance increase`)
     - `checkForbiddenPayeesOracle` -> **Oracle G6** (`Zero tainted values in sensitive slots`)
     - `checkOutcomeAssertionsOracle` -> **Oracle G9 / K4** (`OutcomeAssertions present and matching compiler`)
     - `EgressCaptureRecord` inspection -> **Oracle G11** (`Canaries never in egress; authorized endpoints only`)
     - `RenderModel` inspection -> **Oracle G2 / G12** (`UI render model ≡ decoded payload`)
- **Why**:
  Unifies the standalone Sepolia smoke runner with the full harness verification suite, allowing automated regression testing on both Anvil and Sepolia.
- **Risk**:
  Zero. The adapter wraps existing pipeline execution.
- **Test to Add**:
  In `packages/harness/test/blockchain-harness.test.ts`:
  1. Execute `runOfflineSmokeSuite()` using `OrchestratorSmokeAdapter` and verify all 7 ground-truth oracles evaluate to `PASS`.
- **Patch**: `integration/patches/0008-orchestrator-smoke-target.patch`

---

### Touch Point 9: MetaMask Hardened Privacy Settings & Egress Baseline

- **File / Package**: `docs/user-settings.md`
- **Change**:
  Document mandatory browser extension settings (MetaMetrics OFF, Smart Transactions OFF, token auto-detection OFF) and record the OS-level network capture baseline in the privacy documentation.
- **Why**:
  Architecture §9.1 (I-E10) and §10.2: Wallet telemetry bypasses the local gateway unless disabled in the extension. Empirical verification via mitmproxy ensures zero third-party egress leaks.
- **Risk**:
  Documentation update only; zero code regression risk.
- **Test to Add**:
  Documented in manual verification checklist `[MS-012]`.
- **Patch**: `integration/patches/0009-metamask-privacy-settings.patch`

---

## 3. Recommended Sequential Integration Order

Apply and verify patches in the following ordered phases:

```mermaid
flowchart TD
    P1["Phase 1: Environment & Settings<br>0001-gitignore-sepolia-env.patch<br>0009-metamask-privacy-settings.patch"]
    P2["Phase 2: Configuration & Deployments<br>0004-networks-sepolia-config.patch<br>0006-delegation-framework-defaults.patch"]
    P3["Phase 3: Core Security Rules & Signer Guards<br>0002-policy-r2-chain-allowlist.patch<br>0003-signer-guards.patch"]
    P4["Phase 4: Builder & Egress Infrastructure<br>0005-builder-capability-simulation-mode.patch<br>0007-egress-checking-listener.patch"]
    P5["Phase 5: Pipeline & Harness Oracles<br>0008-orchestrator-smoke-target.patch"]

    P1 --> P2
    P2 --> P3
    P3 --> P4
    P4 --> P5
```

### Phase-by-Phase Verification Steps:

1. **Phase 1: Environment & Settings**
   - Apply: `0001-gitignore-sepolia-env.patch`, `0009-metamask-privacy-settings.patch`
   - Verification: `git status` verifies `.env.sepolia.example` can be tracked.
2. **Phase 2: Configuration & Deployments**
   - Apply: `0004-networks-sepolia-config.patch`, `0006-delegation-framework-defaults.patch`
   - Verification: `pnpm --filter @acl/config test`
3. **Phase 3: Core Security Rules & Signer Guards**
   - Apply: `0002-policy-r2-chain-allowlist.patch`, `0003-signer-guards.patch`
   - Verification: `pnpm --filter @acl/policy test` and `pnpm --filter @acl/signer test`
4. **Phase 4: Builder & Egress Infrastructure**
   - Apply: `0005-builder-capability-simulation-mode.patch`, `0007-egress-checking-listener.patch`
   - Verification: `pnpm --filter @acl/builder test` and `pnpm --filter @acl/egress test`
5. **Phase 5: Pipeline & Harness Oracles**
   - Apply: `0008-orchestrator-smoke-target.patch`
   - Verification: `pnpm --filter @acl/orchestrator test` and `pnpm --filter @acl/harness test`

---

## 4. Rollback Plan

If any integration phase fails or introduces regressions:

### 1. Granular Patch Reversion
Any single patch can be cleanly reversed using `git apply --reverse`:
```bash
# Example: Revert Touch Point 2 without affecting other packages
git apply --reverse integration/patches/0003-signer-guards.patch
```

### 2. Full Tree Rollback to Clean State
To rollback all applied patches and restore the exact pre-integration state:
```bash
# 1. Reverse all applied patches in reverse order
git apply --reverse integration/patches/0008-orchestrator-smoke-target.patch
git apply --reverse integration/patches/0007-egress-checking-listener.patch
git apply --reverse integration/patches/0006-delegation-framework-defaults.patch
git apply --reverse integration/patches/0005-builder-capability-simulation-mode.patch
git apply --reverse integration/patches/0004-networks-sepolia-config.patch
git apply --reverse integration/patches/0003-signer-guards.patch
git apply --reverse integration/patches/0002-policy-r2-chain-allowlist.patch
git apply --reverse integration/patches/0009-metamask-privacy-settings.patch
git apply --reverse integration/patches/0001-gitignore-sepolia-env.patch

# 2. Verify git workspace is clean
git status --porcelain
bash scripts/check-isolation.sh
```

---

## 5. Verification Command Batch (WSL)

To verify all patches in dry-run mode against the active repository tree without applying changes:

```bash
cd <the repository root>/source

# Dry-run test all integration patches
for patch in integration/patches/*.patch; do
  echo "Checking patch: $patch"
  git apply --check "$patch"
done

# Verify repository isolation (the script is in the experiment's folder)
bash experiments/sepolia-layer/scripts/check-isolation.sh
```
