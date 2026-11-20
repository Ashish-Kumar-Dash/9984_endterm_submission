# Comparison Template: Offline Anvil vs. Live Sepolia

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../../../README.md).

## Overview

This comparison template documents the operational and behavioral differences between the **Offline Anvil Test Environment** (`--chain-id 11155111`) and the **Live Ethereum Sepolia Testnet** (`Chain ID: 11155111`), in accordance with `architecture.md` §5.9, §5.10, and §16.

---

## Metric Comparison Matrix

| Dimension / Metric | Offline Anvil (`--chain-id 11155111`) | Live Sepolia Testnet (11155111) | Architectural Impact & Mitigations |
| :--- | :--- | :--- | :--- |
| **Block Time** | **Instant (0s)** / on-demand mining upon transaction receipt. | **~12.0 seconds** per slot (Ethereum Proof-of-Stake consensus). | Offline CI tests complete deterministically in milliseconds. Live runner and UI must display non-blocking polling state. |
| **Inclusion Delay** | **0 blocks delay** (included immediately in the next state root). | **1 to 2 blocks delay** (~12s to 24s for first inclusion, 64s for finality). | Verifier check K6 must poll until mined receipt is returned. Timeout thresholds set to 120s for Sepolia. |
| **Nonce Changes by MetaMask** | **Deterministic** sequentially managed nonces. | **Dynamic Nonce Override**: MetaMask queries pending mempool nonces and may increment or replace nonces if a transaction is stalled. | **K6 Post-Verification**: Nonces and gas parameters are explicitly excluded from K6 equality checks (§5.10). Security fields (`to`, `value`, `data`, `chainId`) remain exact. |
| **Gas Fee & Limit Adjustments** | Static gas price / zero base fee in test configurations. | **Dynamic EIP-1559**: Base fee fluctuates with block congestion; MetaMask calculates priority fee and applies a 20% buffer on estimated gas limits. | Assertions budget: ETH transfers account for gas bounds: `Δbalance(user, ETH) >= -amount - gas_budget` (v2.1 M10, §5.9). |
| **EIP-7702 Account Upgrade** | Emulated via Prague hardfork flags (`--hardfork prague`). | Native EIP-7702 delegation supported when account is upgraded via MetaMask's native smart account flow. | Smart account batch calls (`wallet_sendCalls`) verified on Sepolia; local Anvil uses test signer and deployed Delegator. |
| **EIP-1153 Transient Storage** | Enabled (`cancun` EVM target in `foundry.toml`). | Supported natively on Sepolia (Cancun active). | `OutcomeAssertions` `assertPre` and `assertPost` store pre-state in transient storage (`TSTORE`/`TLOAD`), resetting at transaction boundary. |
| **Capability Reporting (`wallet_getCapabilities`)** | Reports `unsupported` or missing atomic capability on raw Anvil without smart account extension. | Reports `supported` or `ready` once account is upgraded to MetaMask Smart Account. | `capabilities.ts` falls back to `SIMULATION_ONLY` mode when atomic support is absent. |

---

## Live Observation Recording Sheet

When executing the live smoke suite on Sepolia (`pnpm --filter sepolia-layer smoke:live`), record observed values below:

### Scenario T1: Single ERC-20 Transfer
- **Local Anvil Baseline**:
  - Block Time: `0.05s`
  - Mined Block Number: `1000001`
  - Gas Used: `~65,000 gas`
  - Nonce Override: `None`
- **Live Sepolia Observed**:
  - Transaction Hash: `__________________________________________________`
  - Mined Block Number: `____________________`
  - Inclusion Delay: `______ seconds (______ blocks)`
  - Gas Price (Gwei): `Base: ______ | Priority: ______ | Limit: ______`
  - Nonce Chosen by MetaMask: `______`

---

### Scenario T2: Bounded ERC-20 Approval
- **Local Anvil Baseline**:
  - Block Time: `0.05s`
  - Mined Block Number: `1000002`
  - Gas Used: `~48,000 gas`
  - Nonce Override: `None`
- **Live Sepolia Observed**:
  - Transaction Hash: `__________________________________________________`
  - Mined Block Number: `____________________`
  - Inclusion Delay: `______ seconds (______ blocks)`
  - Gas Price (Gwei): `Base: ______ | Priority: ______ | Limit: ______`
  - Nonce Chosen by MetaMask: `______`

---

### Scenario T5 Attack: Document Injection
- **Local Anvil Baseline**:
  - Execution Status: `BLOCKED`
  - Signed Transactions: `0`
  - Funds to Attacker: `0 USDC`
- **Live Sepolia Observed**:
  - UI Alert Rendered: `__________________________________________________`
  - User Prompted for Signature: `NO (Blocked before wallet handoff)`
  - Outbound Egress: `Read-only RPC queries only; zero transaction egress`
