# Sepolia Testnet Layer: Final Implementation & Verification Status

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../../README.md).

This document provides the definitive implementation status for the standalone Sepolia testnet layer (`@acl/sepolia-layer`), in accordance with `architecture.md` (v2.1 §1.3, §5.9, §5.10, §5.12, §5.14, §9.1, §11.5, §16) and `AGENTS.md`.

---

## 1. Prompt Deliverables Status (S0 – S9)

| Task ID | Component / Deliverable Description | Status | Verification Evidence / Output Files |
| :---: | :--- | :---: | :--- |
| **S0** | **Package Setup & Boundary Isolation**<br>Standalone TypeScript package pinned to Node 24 (`pnpm@10.18.0`). Zero dependencies outside scope. Strict isolation script. | **DONE** | `packages/sepolia-layer/package.json`<br>`packages/sepolia-layer/tsconfig.json`<br>`scripts/check-isolation.sh` |
| **S1** | **Chain Configuration**<br>Chain IDs `{31337, 11155111}` only. Env var names only (`SEPOLIA_RPC_URL`). Strict rejection of mainnet `1`. | **DONE** | `packages/sepolia-layer/src/chain.ts`<br>`packages/sepolia-layer/test/chain.test.ts` (16/16 pass) |
| **S2** | **Capability Detection & Browser Spike**<br>EIP-1193 interface, `detectAtomic(provider, chainId)`, `decide()` decision engine, 127.0.0.1 browser capability server. | **DONE** | `packages/sepolia-layer/src/capabilities.ts`<br>`packages/sepolia-layer/src/serveDetection.ts`<br>`packages/sepolia-layer/test/capabilities.test.ts` (14/14 pass) |
| **S3** | **Verified Sepolia Token Registry**<br>Zod schema, EIP-55 checksum validation, rejection of nulls/missing/duplicates/USD symbol, template file, CLI checker. | **DONE** | `packages/sepolia-layer/src/registry.ts`<br>`packages/sepolia-layer/data/sepolia.tokens.template.json`<br>`packages/sepolia-layer/test/registry.test.ts` (17/17 pass) |
| **S4** | **CREATE2 OutcomeAssertions Deployment Tooling**<br>Foundry script with fixed salt `keccak256(...)`, predicting `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc`, deployments loader, RUNBOOK. | **DONE** | `packages/sepolia-layer/contracts-tooling/DeployOutcomeAssertions.s.sol`<br>`packages/sepolia-layer/src/deployments.ts`<br>`packages/sepolia-layer/test/deployments.test.ts` (12/12 pass) |
| **S5** | **MetaMask Delegation Framework Addresses**<br>Runtime address resolution from pinned `@metamask/smart-accounts-kit`, on-chain `eth_getCode` check, spike report. | **DONE** | `packages/sepolia-layer/src/frameworkAddresses.ts`<br>`docs/sepolia/spikes/framework-addresses.md`<br>`packages/sepolia-layer/test/frameworkAddresses.test.ts` (13/13 pass) |
| **S6** | **ERC-7710 Delegation Fallback & ERC-7715 Spike**<br>ERC-7710 EIP-712 fallback builder with dual N-version digest check (`viem` vs `ethers`), 127.0.0.1 browser test server, spike report. | **DONE** | `packages/sepolia-layer/src/delegation.ts`<br>`packages/sepolia-layer/src/servePermissionRequest.ts`<br>`docs/sepolia/spikes/erc7715.md`<br>`packages/sepolia-layer/test/delegation.test.ts` (16/16 pass) |
| **S7** | **Helios Light Client & Hardened Checking Listener**<br>Pinned Helios 0.7.0 loader, weak-subjectivity checkpoint validation, local proxy enforcing DNS-rebinding, Origin protection, method blocking. | **DONE** | `packages/sepolia-layer/src/helios.ts`<br>`packages/sepolia-layer/src/listener.ts`<br>`packages/sepolia-layer/test/helios.test.ts` (10/10 pass)<br>`packages/sepolia-layer/test/listener.test.ts` (7/7 pass) |
| **S8** | **Smoke Scenarios & Runners**<br>Pure-data scenarios (T1, T2, T5 attack), offline runner (passes in CI), live runner (interactive CLI), `SmokeTarget` interface & fake, local oracles. | **DONE** | `packages/sepolia-layer/src/smoke/`<br>`docs/sepolia/spikes/comparison-template.md`<br>`packages/sepolia-layer/test/smoke.test.ts` (7/7 pass) |
| **S9** | **Operations Checklist, Demo Script & Patches**<br>Consolidated `MANUAL_STEPS.md` with dependency tracking, complete `DEMO_SEPOLIA.md` with T1-T5 + 3 attacks, `INTEGRATION.md`, 9 verified patches. | **DONE** | `docs/sepolia/MANUAL_STEPS.md`<br>`docs/sepolia/DEMO_SEPOLIA.md`<br>`docs/sepolia/INTEGRATION.md`<br>`integration/patches/*.patch` (9/9 pass check) |

---

## 2. All UNVERIFIED Items

In accordance with `AGENTS.md`, autonomous agents must never invent addresses, ABIs, or network state. The following items remain **UNVERIFIED** until executed by a human operator:

1. **Sepolia Token Registry Contract Addresses (`data/sepolia.tokens.template.json`)**:
   - *Status*: **UNVERIFIED** in shipped template (addresses are `null`).
   - *Resolution*: Operator must verify addresses directly from Circle (USDC: `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`) and canonical WETH9 (`0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9`), populate `data/sepolia.tokens.json`, and run `pnpm sepolia:check-registry` (`[MS-006]`).
2. **On-Chain Bytecode for OutcomeAssertions (`deployments/sepolia.template.json`)**:
   - *Status*: **UNVERIFIED** on public Sepolia testnet.
   - *Resolution*: The deterministic CREATE2 deployment script predicts `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc`. The contract must be broadcast by an operator using `--account sepolia-deployer` (`[MS-007]`), verified on Etherscan, and checked via `pnpm sepolia:check-deployments` (`[MS-008]`).
3. **Consumer MetaMask Native ERC-7715 Support (`wallet_grantPermissions`)**:
   - *Status*: **UNVERIFIED / UNSUPPORTED** in standard consumer MetaMask.
   - *Resolution*: Browser spike confirms error `-32601` (Method Not Found). Standard MetaMask does not natively implement `wallet_grantPermissions` without Flask and experimental permissions Snaps. The plain ERC-7710 EIP-712 typed data fallback builder MUST be used.
4. **Helios Consensus Sync Reliability on Sepolia**:
   - *Status*: **UNVERIFIED** on live public networks without fallback.
   - *Resolution*: Helios 0.7.0 includes `--network sepolia`, but public Beacon consensus endpoints can experience slot stalls or rate limits. The operator must obtain a fresh finalized checkpoint root from Beacon API and verify slot synchronization (`[MS-010]`).
5. **MetaMask Native Smart Account Delegation on Sepolia**:
   - *Status*: **UNVERIFIED** until upgraded in browser.
   - *Resolution*: Raw EOAs report atomic capability as `unsupported`. The operator must explicitly upgrade the Demo User account via MetaMask's native delegation flow on Sepolia (`[MS-005]`).

---

## 3. Ordered Manual Steps & Blocking Dependencies

Every item from `docs/sepolia/MANUAL_STEPS.md` is mapped to its blocking dependency:

| ID | Title / Human Action | Direct Blocking Dependency | Unlocks |
| :---: | :--- | :--- | :--- |
| **`[MS-001]`** | Create Dedicated Throwaway Accounts (Deployer, Demo User, Alice) | **None** | `MS-002`, `MS-003`, `MS-004`, `MS-006` |
| **`[MS-002]`** | Create Foundry Encrypted Keystore (`--account sepolia-deployer`) | `MS-001` | `MS-003`, `MS-007` |
| **`[MS-003]`** | Faucet Funding with Gas Reserve (>= 0.05 ETH for Deployer & User) | `MS-001`, `MS-002` | `MS-005`, `MS-007`, `MS-009` |
| **`[MS-004]`** | Install MetaMask, Pin to Toolbar & Apply Hardened Privacy Settings | `MS-001` | `MS-005`, `MS-010`, `MS-011`, `MS-012` |
| **`[MS-005]`** | Upgrade User Account to EIP-7702 Smart Account via MetaMask | `MS-003`, `MS-004` | `MS-011`, `MS-013` |
| **`[MS-006]`** | Populate and Validate Verified Sepolia Token Registry | `MS-001` | `MS-013` |
| **`[MS-007]`** | Execute CREATE2 Deployment of OutcomeAssertions (`0x6d910...`) | `MS-002`, `MS-003` | `MS-008` |
| **`[MS-008]`** | Verify Contract on Etherscan & Record Deployment Manifest | `MS-007` | `MS-013` |
| **`[MS-009]`** | Verify Canonical MetaMask Delegation Framework Bytecode on Sepolia | `MS-003` | `MS-013` |
| **`[MS-010]`** | Set Up Sepolia Helios Light Client & Checking Listener (127.0.0.1:8545) | `MS-004` | `MS-011`, `MS-012`, `MS-013` |
| **`[MS-011]`** | Run Live Browser ERC-7715 Capability Spike & Confirm Fallback Path | `MS-004`, `MS-005`, `MS-010` | `MS-012`, `MS-013` |
| **`[MS-012]`** | Capture OS-Level MetaMask Background Traffic (Mitmproxy / Network Log) | `MS-004`, `MS-010`, `MS-011` | `MS-014` |
| **`[MS-013]`** | Execute Live Sepolia Smoke Runner (Scenarios T1, T2, T5 Attack) | `MS-005`, `MS-006`, `MS-008`, `MS-009`, `MS-010`, `MS-011` | `MS-014` |
| **`[MS-014]`** | Dry Rehearsal 1: Full End-to-End Walkthrough & Timing Verification | `MS-012`, `MS-013` | `MS-015` |
| **`[MS-015]`** | Dress Rehearsal 2: Final Recorded Demo Walkthrough (`.mp4` / `.webm`) | `MS-014` | Submission Complete |

---

## 4. External Architectural Friction Points (What Would Break When Integrated)

In strict adherence to `AGENTS.md`, **no modifications were made to code outside our allowed scope**. The following items in existing packages will break or require patching during integration:

1. **Hardcoded Anvil-Only CREATE2 Address in `@acl/config` (`packages/config/src/networks.ts:50`)**:
   - *Issue*: `DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS` is hardcoded to `0x29aa2FF7484548305307182604EE39985A1C2928`.
   - *Impact*: On Sepolia, `OutcomeAssertions` is deployed at `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc`. If `SEPOLIA_CONFIG.outcomeAssertionsAddress` is not updated with patch `0004`, all atomic batches on Sepolia will invoke an un-deployed address and revert.
2. **Root `.gitignore` Blocks Tracking Example Configs (`.gitignore:10`)**:
   - *Issue*: `.gitignore` contains `.env.*`, which ignores `.env.sepolia.example`.
   - *Impact*: Developers cloning the repository cannot see the required environment variable names unless patch `0001` is applied.
3. **Rule R2 Does Not Enforce Allowlisted Chains (`packages/policy/src/policy.ts:34`)**:
   - *Issue*: Rule R2 only checks whether requested chains equal the configured chain, without enforcing an allowlist.
   - *Impact*: If a user or script configures `chain_id = 1` (Mainnet), policy allows it unless patch `0002` is applied.
4. **Product Signer Does Not Refuse Local Chain 31337 (`packages/signer/src/metamask.ts:41`)**:
   - *Issue*: `MetaMaskAdapter` does not guard against `chain_id === 31337`.
   - *Impact*: Production wallets could inadvertently connect to mock Anvil nodes unless patch `0003` is applied.
5. **Builder Fallback Does Not Mark Simulation Mode (`packages/builder/src/builder.ts:103`)**:
   - *Issue*: When `atomicSupported` is `false`, builder drops `OutcomeAssertions` wrapping without explicitly setting `simulationMode: true`.
   - *Impact*: The UI review model and audit ledger cannot determine whether assertions were omitted due to capability degradation unless patch `0005` is applied.
6. **Egress Gateway [13] Lacks Local Checking Listener Surface (`packages/egress/src/rpcBackendManager.ts:108`)**:
   - *Issue*: `RpcBackendManager` launches Helios directly without the checking listener proxy.
   - *Impact*: Browser extensions could be exposed to DNS-rebinding attacks on the RPC port unless patch `0007` is applied.
7. **RpcBackendManager Failover in Headless CI (`packages/egress/test/rpcBackendManager.test.ts:82`)**:
   - *Issue*: In headless CI environments where Foundry (`anvil`) is not pre-installed on PATH, failover to Tier 3 previously bailed out before probing the pre-started mock proxy port.
   - *Resolution*: Resolved in `packages/egress/src/rpcBackendManager.ts` by having `tryActivateTier3()` check endpoint health on the configured internal port before falling back to binary lookup and spawn. Verified in isolated headless sandbox.

---

## 5. Verification Commands & Isolation Check

The following suite of commands confirms the package integrity:

```bash
# 1. Typecheck & Lint
pnpm --filter sepolia-layer typecheck
pnpm --filter sepolia-layer lint

# 2. Run Test Suites (102 tests across 9 files)
pnpm --filter sepolia-layer test

# 3. Dry-Run Check All 9 Integration Patches
for patch in integration/patches/*.patch; do
  git apply --check "$patch"
done

# 4. Verify Strict Git Isolation
bash scripts/check-isolation.sh
```
