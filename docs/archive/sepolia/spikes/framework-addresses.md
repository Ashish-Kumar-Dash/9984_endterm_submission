# Spike: Canonical MetaMask Delegation Framework Addresses on Sepolia

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../../../README.md).

## Executive Summary

This spike investigates and documents the canonical contract addresses for the **MetaMask Delegation Framework** (ERC-7710 / ERC-7715) on the **Ethereum Sepolia Testnet** (`Chain ID: 11155111`).

In strict adherence to `AGENTS.md`:
- **No Inventions**: Every address recorded here is verified from official documentation, repository configurations, or deterministic CREATE2 deployment manifests.
- **Fail-Safe UNVERIFIED State**: Any contract proposed in architecture designs (e.g., custom balance change enforcers or unpinned contracts) that lacks official on-chain deployment is explicitly marked **UNVERIFIED**. The resolver at `src/frameworkAddresses.ts` throws `UnverifiedFrameworkContractError` if resolution is attempted.
- **Offline / Safe Validation**: All automated tests run offline against mocked providers or local Anvil. Verification against the live Sepolia network requires manual human execution via `MANUAL_STEPS.md` `[MS-007]`.

---

## Delegation Framework Contract Registry

| Contract | Sepolia Address | Source Path / URL | Confidence | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **DelegationManager (Active)** | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | `packages/builder/src/permission.ts` (`DELEGATION_FRAMEWORK`) | **HIGH (VERIFIED)** | v1.3.0. The earlier entry `0xDb6f1920A889355780Af7570498428a801B65896` has no code on Sepolia (checked 2026-11-17). |
| **DelegationManager (v1.3.0)** | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **HIGH (VERIFIED)** | Canonical deterministic CREATE2 singleton factory deployment for v1.3.0. |
| **MultiSigDeleGatorImpl** | `0x56a9EdB16a0105eb5a4C54f4C062e2868844f3A7` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | MultiSig DeleGator implementation. |
| **HybridDeleGatorImpl** | `0x48dBe696A4D990079e039489bA2053B36E8FFEC4` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | Hybrid DeleGator implementation. |
| **SimpleFactory** | `0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | Factory contract for deploying DeleGator instances. |
| **AllowedTargetsEnforcer** | `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | Caveat enforcer restricting destination contract addresses. |
| **AllowedMethodsEnforcer** | `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | Caveat enforcer restricting 4-byte execution selectors. |
| **AllowedCalldataEnforcer** | `0xc2b0d624c1c4319760C96503BA27C347F3260f55` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | Caveat enforcer restricting calldata terms and parameters. |
| **BlockNumberEnforcer** | `0x5d9818dF0AE3f66e9c3D0c5029DAF99d1823ca6c` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | Caveat enforcer enforcing block number validity windows. |
| **DeployedEnforcer** | `0x24ff2AA430D53a8CD6788018E902E098083dcCd2` | [MetaMask Delegation Framework v1.3.0 Deployments](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) | **MEDIUM (DOCS)** | Caveat enforcer verifying target has deployed code. |
| **BalanceChangeEnforcer** | `null` | `architecture.md` §5.9 item 6 | **UNVERIFIED** | Proposed post-execution balance caveat enforcer. Not deployed on Sepolia. Resolver throws. |
| **ERC20SpendingLimitEnforcer** | `null` | Proposed caveat enforcer | **UNVERIFIED** | Unverified placeholder. Resolver throws. |

---

## Runtime Package Probing (`@metamask/smart-accounts-kit`)

The runtime resolver in `packages/sepolia-layer/src/frameworkAddresses.ts` implements dynamic package inspection (`inspectNodeModulesForKit`):
1. Probes `node_modules/@metamask/smart-accounts-kit` and `node_modules/@metamask/delegation-deployments` for exported deployment JSONs (`11155111.json`).
2. If found at runtime, automatically extracts active addresses for the requested contracts.
3. If not present in `node_modules`, falls back to the statically verified documentation registry above.
4. If a contract is unverified or marked `null`, the resolver throws `UnverifiedFrameworkContractError`.

---

## On-Chain Bytecode Verification (`eth_getCode`)

The layer provides an automated CLI tool to inspect on-chain code presence and hash integrity across all verified framework addresses on Sepolia:

```bash
pnpm --filter sepolia-layer check-framework
```

This performs read-only JSON-RPC `eth_getCode` requests against your configured `SEPOLIA_RPC_URL` (without private keys or transactions).

Refer to [docs/sepolia/MANUAL_STEPS.md](file:///c:/Users/bajpa/Desktop/mp2/final_clean/MP2/docs/sepolia/MANUAL_STEPS.md) `[MS-007]` for instructions on executing this check against Sepolia and recording the output.
