# Blockchain Subsystem: Technical Architecture & Code Reference

> **Scope:** Code-grounded technical reference for the repository's blockchain subsystem. Every mechanism, interface, contract, invariant, and pipeline documented below is derived directly from source code across `@acl/assertions`, `@acl/builder`, `@acl/verifier`, `@acl/egress`, `@acl/zk-auth`, `@acl/signer`, `@acl/wallet-access-layer`, `@acl/config`, and `@acl/orchestrator`.

## Table of Contents

1. [System Overview & Blockchain Pipeline](#1-system-overview--blockchain-pipeline)
2. [On-Chain Assertion Contracts (`packages/assertions`)](#2-on-chain-assertion-contracts-packagesassertions)
3. [Calldata Construction & Delegation Engine (`packages/builder`)](#3-calldata-construction--delegation-engine-packagesbuilder)
4. [Multi-Stage Verification Engine: K1 to K7 (`packages/verifier`)](#4-multi-stage-verification-engine-k1-to-k7-packagesverifier)
5. [Pre-Sign EVM Simulation Engine (`packages/orchestrator`)](#5-pre-sign-evm-simulation-engine-packagesorchestrator)
6. [On-Chain Oracles: Chainlink FX & ENS (`packages/wallet-access-layer`)](#6-on-chain-oracles-chainlink-fx--ens-packageswallet-access-layer)
7. [Network Privacy & Egress Gateway (`packages/egress`)](#7-network-privacy--egress-gateway-packagesegress)
8. [Zero-Knowledge Policy Circuit (`packages/zk-auth`)](#8-zero-knowledge-policy-circuit-packageszk-auth)
9. [Signer Interfaces & Key Protection (`packages/signer`)](#9-signer-interfaces--key-protection-packagessigner)
10. [Tamper-Evident Hash Chain Audit Log (`packages/orchestrator`)](#10-tamper-evident-hash-chain-audit-log-packagesorchestrator)
11. [Network Configurations & Deployed Contracts (`packages/config`)](#11-network-configurations--deployed-contracts-packagesconfig)
12. [Security Invariants & Threat Matrix](#12-security-invariants--threat-matrix)

---

## 1. System Overview & Blockchain Pipeline

The blockchain subsystem enforces defense-in-depth security around user intents and Ethereum transactions. AI models never author raw EVM bytecode or calldata directly. Instead, human intent is parsed into typed slots, compiled by deterministic builders, verified across multi-version decoders and on-chain simulations, enclosed in on-chain assertion sandwiches, bound to canonical approval digests, and dispatched through a privacy-preserving egress gateway.

```mermaid
flowchart TD
    subgraph Intent & Compilation
        A["Resolved Intent Slots<br/>(user, token, recipientOrSpender, amount)"] --> B["compileAndBuildAction()<br/>packages/builder/src/builder.ts"]
        B --> C["Atomic Triad Calldata<br/>[assertPre, actionCall, assertPost]"]
    end

    subgraph Pre-Sign Verification Pipeline
        C --> D["K1: Dual-Decoder Verification<br/>(viem vs Foundry cast / ethers)"]
        C --> E["eth_simulateV1 Simulation<br/>(traceTransfers: true)"]
        E --> F["K2: Balance Delta Bound Checks"]
        E --> G["K3: Event Invariant Checks<br/>(Forbidden: ApprovalForAll, OwnershipTransferred, etc.)"]
        C --> H["K4: Atomic Batch Triad Structure Check<br/>(calls % 3 == 0, pre & post sandwich)"]
        C --> I["K7: ZK Policy Proof Verification<br/>(Groth16 / Circom PolicyAuth)"]
    end

    subgraph Orchestrator Handoff & Digest Binding
        D & F & G & H & I --> J{"K1–K4 & K7 PASS?"}
        J -- "Yes" --> K["K5: Approval Digest Binding<br/>(packages/interfaces/src/digest.ts)<br/>RFC 8785 Canonical JSON + Keccak256"]
        K --> L["User Approval / State Machine<br/>packages/orchestrator/src/machine.ts"]
    end

    subgraph Signer Dispatch
        L --> M["Signer Adapter<br/>packages/signer/src/adapter.ts"]
        M --> N1["MetaMask UI Adapter<br/>(Browser EIP-1193)"]
        M --> N2["SessionKey Worker<br/>(DPAPI Key Store, Re-checks Digest)"]
    end

    subgraph Privacy-Preserving Egress Gateway
        N1 & N2 --> O["Checking RPC Listener<br/>packages/egress/src/index.ts<br/>(Host rebinding, Origin, Method Allowlist, DLP)"]
        O --> P["RpcBackendManager<br/>packages/egress/src/rpcBackendManager.ts"]
        P --> Q["TOCTOU Raw Tx Gate<br/>(viem.parseTransaction validation)"]
        Q --> R{"Active Tier"}
        R -- "Tier 1" --> S1["Helios Light Client<br/>(Consensus Proofs, Port 8546)"]
        R -- "Tier 2" --> S2["Keyless Public Sepolia Pool<br/>(Decoy Padding k=8, Circuit Breakers, Cross-Check)"]
        R -- "Tier 3" --> S3["Local Anvil<br/>(Chain ID 31337)"]
        S2 --> T["Tor SOCKS5h Transport<br/>(Circuit Isolation per Session)"]
    end

    subgraph Post-Mined Corroboration
        S1 & S2 & S3 --> U["Mined Transaction Receipt"]
        U --> V["K6: Post-Mined Verification<br/>packages/verifier/src/k6PostVerify.ts"]
        V --> W["Smart Account Batch Decoding<br/>(ERC-7579 / Multicall3 bitwise check)"]
    end
```

---

## 2. On-Chain Assertion Contracts (`packages/assertions`)

**Sources:** [`OutcomeAssertions.sol`](packages/assertions/contracts/OutcomeAssertions.sol) · [`index.ts`](packages/assertions/src/index.ts)

`OutcomeAssertions` is an immutable Solidity smart contract (`pragma solidity ^0.8.24`) compiled for Cancun/Prague EVMs. It utilizes **EIP-1153 transient storage** (`tstore` / `tload`) to enforce execution postconditions at the transaction boundary with near-zero gas overhead.

### 2.1 Contract Interfaces & Data Structures

#### External Interfaces

```solidity
interface IERC20RegistryToken {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface ICaveatEnforcer {
    function beforeHook(
        bytes calldata terms,
        bytes calldata args,
        bytes32 mode,
        bytes calldata executionCalldata,
        bytes32 delegationHash,
        address delegator,
        address redeemer
    ) external;

    function afterHook(
        bytes calldata terms,
        bytes calldata args,
        bytes32 mode,
        bytes calldata executionCalldata,
        bytes32 delegationHash,
        address delegator,
        address redeemer
    ) external;
}
```

#### `AssertionSpec` Struct

Passed to both `assertPre` and `assertPost`:

```solidity
struct AllowancePair {
    address token;
    address spender;
}

struct AssertionSpec {
    uint8 taskKind;                    // 1 = TRANSFER (T1/T5), 2 = APPROVE/REVOKE (T2)
    address user;                      // Account originating the action
    address token;                     // address(0) for native ETH, or ERC-20 contract address
    address recipientOrSpender;        // Recipient of transfer or spender of allowance
    uint256 expectedAmount;            // Transfer amount or expected approval balance
    uint256 ethGasBudgetWei;           // Max gas allowance for native ETH transfer
    bytes32 expectedUserCodeHash;      // EIP-7702 delegation / codehash invariant
    AllowancePair[] watchedAllowances; // (registry tokens x known spenders) snapshot
}
```

#### Contract Custom Errors

```solidity
error CallerNotUser();
error SelfTransferNotPermitted();
error PreStateAlreadyRecorded();
error MissingPreStateNonAtomicExecution();
error CodeHashMutated(bytes32 expected, bytes32 actual);
error RecipientDeltaMismatch(uint256 expected, uint256 actual);
error UserDeltaMismatch(uint256 minExpected, uint256 maxExpected, uint256 actualDecrease);
error AllowancePostconditionFailed(address token, address spender, uint256 expected, uint256 actual);
error UnknownTaskKind();
```

### 2.2 Transient Storage Layout (EIP-1153)

Transient storage slots are derived deterministically per `(caller, keccak256(spec))` to prevent slot collisions:

$$\text{baseSlot} = \text{uint256}\big(\text{keccak256}(\text{abi.encode}(\text{caller}, \text{specHash}))\big)$$

| Slot Offset | Variable | Value & Semantics |
| :--- | :--- | :--- |
| `baseSlot + 0` | `preStateFlag` | `0` = Not recorded; `1` = Recorded (valid); `2` = Consumed (replay protection within same tx) |
| `baseSlot + 1` | `preUserBal` | Pre-execution balance of `spec.user` (`spec.user.balance` or `balanceOf`) |
| `baseSlot + 2` | `preRecBal` | Pre-execution balance of `spec.recipientOrSpender` |
| `baseSlot + 3 + i` | `watchedAllowance[i]` | Pre-execution snapshot of `IERC20(token).allowance(user, spender)` for each watched pair |

### 2.3 Postcondition Assertions (`_executeAssertPost`)

When `assertPost` (or `afterHook`) executes, it validates the following invariants in sequence:

1. **Non-Atomic Execution Rejection**
   - Reads `preStateFlag = tload(baseSlot)`. If `preStateFlag != 1`, reverts with `MissingPreStateNonAtomicExecution()`.
   - Immediately executes `tstore(baseSlot, 2)` so the pre-state cannot be reused or replayed within the same transaction.
2. **Account Code & EIP-7702 Mutation Guard**
   - Checks `spec.user.codehash == spec.expectedUserCodeHash`.
   - Reverts with `CodeHashMutated` if an unauthorized delegate or code change occurred (e.g. mutating an EIP-7702 `0xef0100...` delegation).
3. **Task Kind `1` — Transfers (T1 / T5)**
   - **Recipient Balance Delta:** Requires strict equality; reverts with `RecipientDeltaMismatch` otherwise:
     $$(\text{postRecBal} - \text{preRecBal}) == \text{spec.expectedAmount}$$
     (Catches fee-on-transfer tokens, reentrancy attacks, or diverted funds).
   - **User Balance Delta:** Computes `userDecrease = preUserBal - postUserBal` and reverts with `UserDeltaMismatch` if out of bounds:
     - *ERC-20:* $\text{userDecrease} == \text{spec.expectedAmount}$
     - *Native ETH:* $\text{spec.expectedAmount} \le \text{userDecrease} \le (\text{spec.expectedAmount} + \text{spec.ethGasBudgetWei})$
   - **Zero Allowance Mutation Invariant:** Iterates through every entry in `spec.watchedAllowances` and compares the current allowance against its transient snapshot. Reverts with `AllowancePostconditionFailed` if any allowance shifted.
4. **Task Kind `2` — Approve / Revoke (T2)**
   - Checks `token.allowance(spec.user, spec.recipientOrSpender) == spec.expectedAmount`.
   - Reverts with `AllowancePostconditionFailed` if the allowance bound diverges.
5. **Fail-Closed Default**
   - Reverts with `UnknownTaskKind()` if `taskKind` is neither `1` nor `2`.

### 2.4 Adversarial Test Token Suite (`packages/assertions/contracts/test/`)

The contract's defenses are validated against specialized adversarial test contracts in `packages/assertions/contracts/test/`:
- `FeeOnTransferToken.sol`: Slices a 5% fee on transfers; triggers `RecipientDeltaMismatch` in `OutcomeAssertions`.
- `SimulationEvasionContract.sol`: Attempts to alter behavior between simulation and real mining (inspecting gas limits/block state); fails on-chain assertions.
- `MaliciousToken.sol`: Attempts to execute reentrancy or manipulate allowances during transfers.

---

## 3. Calldata Construction & Delegation Engine (`packages/builder`)

**Sources:** [`builder.ts`](packages/builder/src/builder.ts) · [`permission.ts`](packages/builder/src/permission.ts)

The builder converts high-level execution tasks into deterministic ABI calldata and EIP-712 structured payloads.

### 3.1 Single & Batch Call Building

| Action Type | Encoding Specification |
| :--- | :--- |
| **Native Transfers (Rule R10)** | `to = recipient`, `value = amount`, `data = '0x'` (zero data bytes permitted to prevent accidental fallback calls) |
| **ERC-20 Transfers** | `encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [recipient, amount] })` |
| **Approvals & Revocations** | `encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, amount] })` (`amount = 0n` for revocations) |

#### Atomic Triads (`compileAndBuildAction`)

When `atomicSupported: true`, the builder wraps the target action into three sequential calls and sets `atomicRequired: true` on the returned batch:

1. `assertPre(assertionSpec)` targeting `OutcomeAssertions`
2. Target action call (`transfer` / `approve` / native value transfer)
3. `assertPost(assertionSpec)` targeting `OutcomeAssertions`

### 3.2 MetaMask Delegation Framework v1.3.0 Integration

`permission.ts` binds session permissions to on-chain caveats using deterministic `CREATE2` enforcer addresses on Sepolia:

| Enforcer Contract | Sepolia Address | Purpose |
| :--- | :--- | :--- |
| `DelegationManager` | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | Central delegation coordinator |
| `EIP7702StatelessDeleGatorImpl` | `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` | Smart account implementation |
| `ERC20PeriodTransferEnforcer` | `0x474e3Ae7E169e940607cC624Da8A15Eb120139aB` | ERC-20 spending caps per time window |
| `NativeTokenPeriodTransferEnforcer` | `0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9` | Native ETH spending caps per window |
| `TimestampEnforcer` | `0x1046bb45C8d673d4ea75321280DB34899413c069` | Expiry epoch timestamp check |
| `AllowedCalldataEnforcer` | `0xc2b0d624c1c4319760C96503BA27C347F3260f55` | Pins calldata slices (e.g., transfer recipient) |
| `AllowedTargetsEnforcer` | `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB` | Limits target contract addresses |
| `ExactCalldataEnforcer` | `0x99F2e9bF15ce5eC84685604836F71aB835DBBdED` | Requires `0x` calldata for ETH transfers |
| `ValueLteEnforcer` | `0x92Bf12322527cAA612fd31a0e810472BBB106A8F` | Value upper bound enforcer |
| `LimitedCallsEnforcer` | `0x04658B29F6b82ed55274221a06Fc97D318E25416` | Call count restriction |
| `RedeemerEnforcer` | `0xE144b0b2618071B4E56f746313528a669c7E65c5` | Pins authorized redeemer address |

#### Delegation Data Flow

1. **Caveat Generation (`caveatsFor`):** Assembles caveat array: Period enforcer (`amount`, `period_seconds`, `start`), Timestamp enforcer (`expiry`), and calldata binding (`ExactCalldataEnforcer` for ETH or `AllowedCalldataEnforcer` for ERC-20 recipient).
2. **EIP-712 Typed Data (`delegationTypedData`):** Formats domain (`DelegationManager`, version `1`, Sepolia chain `11155111`) and types for EIP-712 signing.
3. **Bidirectional Scope Decoding (`scopeFromDelegation`):** Decodes raw caveat terms back into a `PermissionScope`; rejects any non-root authority, unknown enforcers, or unpinned parameters.
4. **Scope Inclusion Verification (`scopeWithin`):** Verifies that granted permissions are mathematically equal to or strictly narrower than what the user approved.
5. **Redemption Calldata (`buildRedeemCall`):** Encodes `redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)` using ERC-7579 single execution mode (`0x00...00`).
6. **Revocation (`buildDisableCall`):** Encodes `disableDelegation(Delegation _delegation)` to cancel delegations on-chain.

---

## 4. Multi-Stage Verification Engine: K1 to K7 (`packages/verifier`)

**Sources:** [`verifier.ts`](packages/verifier/src/verifier.ts) · [`simulateAndVerify.ts`](packages/verifier/src/simulateAndVerify.ts) · [`permission.ts`](packages/verifier/src/permission.ts) · [`k6PostVerify.ts`](packages/verifier/src/k6PostVerify.ts) · [`riskFlags.ts`](packages/verifier/src/riskFlags.ts) · [`digest.ts`](packages/interfaces/src/digest.ts)

Before any payload is submitted to the wallet or signed by a session key, it must pass a suite of independent, fail-closed verification gates.

```mermaid
flowchart TD
    A["Unsigned Payload"] --> B1["Primary Decoder<br/>(viem)"]
    A --> B2["Secondary Decoder<br/>(Foundry cast / ethers)"]
    B1 & B2 --> C{"K1: Calldata Match?"}
    C -- "No" --> R1["REJECT"]
    C -- "Yes" --> D["Pre-Sign Simulation<br/>(eth_simulateV1 via Anvil / Node)"]
    D --> E1["K2: State Diff<br/>(Balance Bounds)"]
    D --> E2["K3: Event Logs<br/>(No Privilege Escalation)"]
    E1 & E2 --> F{"K2 & K3 Passed?"}
    F -- "No" --> R2["REJECT"]
    F -- "Yes" --> G{"K4: Triad Sandwich?<br/>([assertPre, action, assertPost])"}
    G -- "No" --> R3["REJECT"]
    G -- "Yes" --> H{"K7: ZK Policy Proof?<br/>(Groth16 Nullifier / Limit)"}
    H -- "No" --> R4["REJECT"]
    H -- "Yes" --> I["K5: Approval Digest Bound<br/>(RFC 8785 Canonical JSON)"]
    I --> J["APPROVED / SIGN"]
    J --> K["Blockchain Mining"]
    K --> L{"K6: Post-Mined Verify<br/>(Receipt & Inner Calls)"}
    L -- "No" --> R5["ALERT / HALT"]
```

### 4.1 Gate Summary

| Gate | Stage | Invariant Definition | Implementation Location |
| :--- | :--- | :--- | :--- |
| **K1** | Pre-Sign | Exact payload decoded twice (viem and Foundry cast/ethers) into authorized intent | `verifyK1Calldata` & `verifyK1TypedDataDigest` (`packages/verifier/src/verifier.ts`) |
| **K2** | Pre-Sign | Simulated state diff: no other asset decreases, no new allowance/operator | `checkK2StateDiff` (`packages/verifier/src/verifier.ts`) |
| **K3** | Pre-Sign | No unexpected events: no ApprovalForAll, OwnershipTransferred, Upgraded, Paused | `checkK3EventInvariants` (`packages/verifier/src/verifier.ts`) |
| **K4** | Pre-Sign | Outcome assertion present and equal to compiler's output for this intent | `checkK4AssertionPresent` (`packages/verifier/src/verifier.ts`) |
| **K5** | Pre-Sign Handoff | Approval digest computed and bound to render model (RFC 8785 canonical JSON) | `approvalDigest` (`packages/interfaces/src/digest.ts`) & `packages/orchestrator/src/machine.ts` |
| **K6** | Post-Mined | After mining, to/value/data/chainId (and inner batch calls) equal verified payload | `verifyK6MinedTransaction` & `verifyK6TypedDataSignature` (`packages/verifier/src/k6PostVerify.ts`) |
| **K7** | Pre-Sign | ZK proof of policy compliance (Groth16 nullifier replay protection & policyMax) | `checkK7ZkAuth` (`packages/zk-auth/src/verifier.ts`) |

### 4.2 Architectural Decoupling of K5 (Audit Regression Test F-02)

Per architectural regression test `F-02` in `packages/verifier/test/audit-regressions.test.ts`:
- The verifier (`simulateAndVerify`) intentionally evaluates **only K1–K4** and returns a `SimulatedBundle` (I5) containing `checks: { K1, K2, K3, K4 }`. It does **not** compute `approval_digest` or export K5.
- **K5 (Approval Digest Binding)** is computed by the orchestrator state machine (`packages/orchestrator/src/machine.ts`) at the confirmation boundary:
  ```typescript
  this.digest = approvalDigest(this.payload, this.spec, rm);
  ```
- When the user confirms, the state machine records `this.boundDigest = this.digest`. In `sendToWallet()`, it recomputes `approvalDigest(payload, spec, renderModel)` and refuses to dispatch if the digest changed, providing cryptographic TOCTOU protection.
- The session key worker ([session-worker-core.ts](packages/signer/src/session-worker-core.ts#L73)) independently recomputes `approvalDigest` before executing delegated transactions.

### 4.3 Independent Permission Verifier & Decoder B (`packages/verifier/src/permission.ts`)

For session permissions (ERC-7715 / ERC-7710), the verifier contains an independent **Decoder B** that maintains its own unimported table of enforcer addresses:
```typescript
const B_ENFORCERS: Record<string, string> = {
  '0x474e3ae7e169e940607cc624da8a15eb120139ab': 'erc20Period',
  '0x9bc0faf4aca5ae429f4c06aeeac517520cb16bd9': 'nativePeriod',
  '0x1046bb45c8d673d4ea75321280db34899413c069': 'timestamp',
  '0xc2b0d624c1c4319760c96503ba27c347f3260f55': 'allowedCalldata',
  '0x7f20f61b1f09b08d970938f6fa563634d65c4eeb': 'allowedTargets',
  '0x99f2e9bf15ce5ec84685604836f71ab835dbbded': 'exactCalldata',
};
```
Decoder B decodes caveats using `ethers` slicing without sharing builder code, ensuring that compiler bugs cannot lead to false verification passes.

### 4.4 Deterministic Risk Flags (`packages/verifier/src/riskFlags.ts`)

Computes deterministic risk flags for unsigned payloads before presenting the facts panel to the user:
- `CHAIN_MISMATCH`: Target chain does not match active configured chain.
- `DELEGATION_GRANT`: Payload creates or widens an ERC-7715 / ERC-7710 delegation.
- `PERMIT` / `PERMIT2`: Typed data targets off-chain gasless approval schemes.
- `EIP7702_AUTHORIZATION`: EIP-7702 smart account code authorization requested.
- `UNKNOWN_VERIFYING_CONTRACT` / `UNKNOWN_CONTRACT`: Interacting with unindexed contracts.
- `LONG_DEADLINE`: Approval or permit deadline exceeds 30 days.
- `FIRST_TIME_COUNTERPARTY`: Counterparty address has zero history in user's address book.
- `MULTICALL_WRAPPED`: Batch packing calls without atomic triad structure.
- `NATIVE_VALUE_TO_CONTRACT`: Sending raw ETH value to a contract address.
- `SET_APPROVAL_FOR_ALL`: ERC-721 / ERC-1155 global operator grant (`0xa22cb463`).
- `INCREASE_ALLOWANCE`: Non-standard allowance increase (`0x39509351`).
- `UNLIMITED_APPROVAL`: Allowance amount $\ge 2^{96}-1$ or $\ge 2^{255}$ (`0x095ea7b3`).

---

## 5. Pre-Sign EVM Simulation Engine (`packages/orchestrator`)

**Source:** [`simulate.ts`](packages/orchestrator/src/simulate.ts)

Pre-sign EVM simulation runs the exact payload on node state using `eth_simulateV1` without creating a hard fork or holding user private keys:
- **Zero Gas Cost Simulation:** Passes `validation: false` so that gas price is zero and balance changes reflect only value transferred, never transaction fees.
- **ETH Transfer Tracing:** Passes `traceTransfers: true`. The execution node logs native ETH movements as synthetic `Transfer` events from known marker addresses (`0xeeee...eeee` on Anvil or `0xffff...fffe` on geth after EIP-7708), allowing ETH and ERC-20 movements to be evaluated through identical delta accounting.
- **Smart Account Batch Packing:** For atomic batches, simulates execution through ERC-7579 `execute(BATCH_MODE, executionCalldata)` where `BATCH_MODE = 0x0100...00`. This ensures transient storage (`OutcomeAssertions.assertPre`) persists into subsequent batch calls.
- **Net Balance Accounting:** Reconstructs net delta per account and asset:
  $$\text{after} = \text{before} + \text{delta}$$
  Reads `before` at block tag `latest`. Rejects simulation if `after < 0`.

---

## 6. On-Chain Oracles: Chainlink FX & ENS (`packages/wallet-access-layer`)

**Sources:** [`fx.ts`](packages/wallet-access-layer/src/fx.ts) · [`ens.ts`](packages/wallet-access-layer/src/ens.ts)

### 6.1 Chainlink AggregatorV3 Oracle Integration (`fx.ts`)

Converts fiat USD payment amounts into token base units using on-chain Chainlink feeds:
- **Constant Query Set:** Every feed on the active chain is queried together (`CHAINLINK_FEEDS[chainId]`) in a single round. An RPC observer eavesdropping on network egress cannot infer which token the user is paying with.
- **Round Validation:** Inspects `latestRoundData()`:
  - `answer > 0n`
  - `updatedAt > 0n`
  - `answeredInRound >= roundId`
  - Staleness limit: `nowSec - updatedAt <= maxStaleSec` (default 3600s).
- **Stablecoin Depeg Protection:** USD $\rightarrow$ USDC/USDT/DAI verifies the token/USD feed has not depegged beyond `DEFAULT_DEPEG_TOLERANCE_BPS = 200` (2.00%).
- **Slippage Re-Check:** Confirmed quotes are bound via `makeFxQuoteKey` (`chainId|party|assetSymbol|usdDecimal`). Right before signing, rates are re-checked to ensure slippage is within `DEFAULT_FX_MAX_SLIPPAGE_BPS = 100` (1.00%).

### 6.2 On-Chain ENS Name Resolution (`ens.ts`)

- **Universal Resolver:** Queries canonical on-chain resolver `0xeeeeeeee14d718c2b47d9923deab1335e144eeee` on Sepolia (11155111) and Mainnet (1).
- **ENSIP-15 Normalization:** Safe Unicode normalization via `viem/ens.normalize`. Malformed names fail closed and return `null`.
- **Query Hygiene:** Explicitly sets `gatewayUrls: []` to disable off-chain CCIP-Read gateways, ensuring resolution occurs strictly on-chain and does not leak queries to external web servers.
- **Payee Uniqueness Integration:** ENS handles (`kind: 'ENS'`) are fully incorporated into the resolver's payee uniqueness checks (P2). If a message or document names an ENS name alongside a contact or address, the resolver enforces payee conflict verification, preventing hidden payee substitution attacks.
- **Zero-Trust Fallback:** Any revert or network failure returns `null`, prompting user clarification rather than guessing.

---

## 7. Network Privacy & Egress Gateway (`packages/egress`)

**Sources:** [`index.ts`](packages/egress/src/index.ts) · [`rpcBackendManager.ts`](packages/egress/src/rpcBackendManager.ts) · [`centralEgress.ts`](packages/egress/src/centralEgress.ts) · [`socksTransport.ts`](packages/egress/src/socksTransport.ts) · [`merkleVerifier.ts`](packages/egress/src/merkleVerifier.ts) · [`decoyPadder.ts`](packages/egress/src/decoyPadder.ts) · [`roleSplitManager.ts`](packages/egress/src/roleSplitManager.ts) · [`crossCheck.ts`](packages/egress/src/crossCheck.ts)

The Egress Gateway is a hardened network barrier sitting between the application and blockchain RPC nodes.

### 7.1 Checking RPC Listener (`packages/egress/src/index.ts`)

The egress gateway exposes a hardened local reverse proxy on `127.0.0.1:<listenPort>` via `startCheckingRpcListener`:
- **DNS-Rebinding Guard:** Strict `Host` header check (`127.0.0.1:<port>` or `localhost:<port>`). Rejects unexpected hosts with `403 FORBIDDEN_HOST_DNS_REBINDING_GUARD`.
- **CSRF Origin Verification:** Origin must match `config.uiOrigin`, a browser extension (`chrome-extension://` or `moz-extension://`), or have no Origin header (orchestrator).
- **Launch Token (`x-ef-token`):** Mandatory on all requests lacking an Origin header to prevent unauthenticated local processes from calling the gateway (`403 FORBIDDEN_MISSING_LAUNCH_TOKEN`).
- **Body Size Limit:** Enforces `MAX_BODY_BYTES = 1024 * 1024` (1MB).
- **Outbound DLP Scan:** Scans payloads using `containsSecret(bodyStr)` and `secretsToBlock`. Blocks private keys and seed phrases (`403 DLP_BLOCKED_SECRET_IN_EGRESS`).
- **Default-Deny JSON-RPC Method Allowlist (`ALLOWED_RPC_METHODS`):**
  Only permitted methods pass:
  - Identification: `eth_chainId`, `net_version`
  - Blocks: `eth_blockNumber`, `eth_getBlockByNumber`
  - Account state: `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`
  - Contract calls: `eth_call`, `eth_estimateGas`, `eth_simulateV1`
  - Gas: `eth_gasPrice`, `eth_maxPriorityFeePerGas`, `eth_feeHistory`
  - Transactions: `eth_getTransactionByHash`, `eth_getTransactionReceipt`, `eth_getLogs`, `eth_sendRawTransaction`
- **Anvil-Only Methods (`ANVIL_ONLY_RPC_METHODS`):**
  `eth_sendTransaction`, `eth_accounts`, `anvil_setBalance`, `anvil_setCode`, `anvil_setStorageAt`, `anvil_dumpState`, `evm_mine`, `evm_increaseTime`, `evm_snapshot`, `evm_revert`. Permitted **only** when `allowAnvilMethods` is enabled, tier is local (3), chain is 31337, and caller has no Origin header.

### 7.2 Three-Tier Sequential Failover (`rpcBackendManager.ts`)

`RpcBackendManager` orchestrates failover across three backend tiers:

```mermaid
flowchart TD
    M["RpcBackendManager (Tiers)"]
    M --> T1["Tier 1: Helios<br/>(Verified · Port 8546)"]
    M --> T2["Tier 2: Public RPC<br/>(Keyless · Sepolia Pool)"]
    M --> T3["Tier 3: Local Anvil<br/>(Local Mode · Port 8545)"]
    T1 -- "fail" --> T2
    T2 -- "fail" --> T3
```

| Tier | Backend | Trust Mode | Network / Port | Core Mechanism |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | Helios Light Client | `VERIFIED` | Sepolia · Port `8546` | Local Rust light client syncing Beacon consensus proofs |
| **Tier 2** | Public Sepolia Pool | `UNVERIFIED` / `CROSS_CHECKED` | Sepolia (`11155111`) | Keyless RPC rotation with `EndpointCircuitBreaker` and `crossCheck.ts` |
| **Tier 3** | Local Anvil | `LOCAL MODE` | Chain ID `31337` · Port `8545` | Local Prague hardfork node with optional genesis snapshot |

1. **Tier 1: Helios Light Client (`VERIFIED` — Port `8546`)**
   - Runs a local Rust Helios light client child process:
     `ethereum --network sepolia --rpc-bind-ip 127.0.0.1 --rpc-port 8546`
   - Syncs consensus proofs directly against Ethereum Beacon nodes.
   - Bootstraps with a weak-subjectivity checkpoint fetched via `fetchFinalizedBeaconCheckpointWithFailover` across verified beacon endpoints (`lodestar-sepolia.chainsafe.io`, `beacon.sepolia.0xrpc.io`) to eliminate any single point of failure (SPoF).
   > **Privacy Rule (`HELIOS_BYPASSES_TOR`):** Because Helios makes direct upstream network requests, Tier 1 is paused whenever Tor is active to prevent IP leakage, routing queries to Tier 2 over Tor instead.
2. **Tier 2: Public Sepolia Pool (`UNVERIFIED` / `CROSS_CHECKED`)**
   - Rotates through keyless public Sepolia RPC endpoints.
   - Protected by `EndpointCircuitBreaker`, which trips on consecutive HTTP errors or timeouts and routes to next endpoint.
   - Validates `eth_chainId` (`11155111`) and monitors `eth_blockNumber` staleness (`maxStaleBlocks: 20`).
   - Cross-checking ([crossCheck.ts](packages/egress/src/crossCheck.ts)): state reads (`eth_getBalance`, `eth_getCode`, `eth_call`) are queried against two independent providers. If heads differ, queries are pinned to the same block via `pinToBlock`. When role-split is active, witnesses are strictly scoped to the same operational role via `witnessesFor(primaryUrl, role)`.
3. **Tier 3: Local Anvil (`LOCAL MODE` — Chain ID `31337`)**
   - Local Anvil node spawned with `--hardfork prague --chain-id 31337`.
   - Loads genesis state snapshot if available.

### 7.3 SOCKS5 / Tor Stream Isolation (`socksTransport.ts`)

* Pure Node.js `net`/`tls` implementation of **SOCKS5h (RFC 1928)**, ensuring DNS resolution happens exclusively over Tor.
* **Circuit Isolation:** Assigns random credentials (`username: acl-<hex8>`, `password: <hex8>`) per session and resets them on every wallet account switch (`newCircuitSession()`), triggering Tor's `IsolateSOCKSAuth` to force traffic onto independent exit circuits.

> **Fail-Closed Security:** Direct connection fallback is strictly prohibited when Tor is enabled (`fallbackOnUnreachable: false`).

### 7.4 Active Decoy Padding (`decoyPadder.ts`)

To thwart transaction-profiling attacks on public RPC nodes:
* For single-address reads (`eth_getBalance`, `eth_getCode`, `eth_getTransactionCount`) on Tier 2, the padder expands the single read into a JSON-RPC batch of $k = 8$ requests.
* The real address is padded with 7 active Sepolia addresses drawn from an empirical cohort.
* **Uniform Wire ID Guarantee:** All requests in the batch receive uniform, randomized `d_i_<hex>` wire IDs. The user's original request ID is never transmitted over the wire, preventing the remote node from distinguishing the real request by ID format or schema.
* **Fail-Closed Demuxing:** The gateway demuxes the batch response by matching the internal `batchId`, rewriting the ID back to the caller's original `realId`. If the expected response item is absent, the demuxer fails closed with an explicit error and never falls back to returning an arbitrary decoy response.

### 7.5 Role-Split RPC Endpoints (`roleSplitManager.ts`)

Partitions RPC requests across distinct provider infrastructure and enforces host collision checks so no single provider domain can occupy more than one role:

| Role | Assigned RPC Methods / Operations |
| :--- | :--- |
| `read` | `eth_getBalance`, `eth_call`, `eth_getTransactionCount`, `eth_getCode` |
| `verify` | `eth_getProof`, `eth_estimateGas`, `eth_feeHistory` |
| `broadcast` | `eth_sendRawTransaction`, `eth_getTransactionReceipt`, `eth_getTransactionByHash` |

* **Cross-Check Isolation:** In role-split mode, cross-check witnesses are restricted to providers within the same role pool. Read queries and their cross-checks are only sent to read providers; transaction broadcasts and receipt confirmations only query broadcast providers. Read providers never see broadcasts, and broadcast providers never see account balance reads.
* **User Node Preservation:** If the user explicitly configures a custom RPC endpoint in `tier2PublicRpc.endpoints`, the manager preserves user intent and does not override the custom node with default public role-split endpoints.

### 7.6 Egress DLP & TOCTOU Gate

* **Data Loss Prevention (DLP):** Outbound JSON-RPC strings pass through comprehensive DLP scanning (`containsSecret` and `detectEncoded` from `@acl/sanitizer`). Detects raw 32-byte private keys matching known addresses, BIP-39 mnemonic seeds in plaintext, base64, URL-encoded (%20 / %2B), and hex-encoded ASCII byte formats, blocking exfiltration with `403 DLP_BLOCKED_SECRET_IN_EGRESS`.
* **TOCTOU Gate:** When an `eth_sendRawTransaction` request arrives, the gateway decodes the raw signed transaction bytes via `viem.parseTransaction` and re-validates that recipient, value, and calldata match the user-approved payload before dispatching to the network.

### 7.7 Merkle Patricia Trie Verifier (`merkleVerifier.ts`)

A standalone, pure-TypeScript verifier for **EIP-1186 `eth_getProof`** proofs with no external dependencies:
* Includes a self-contained RLP decoder/encoder (`rlpDecode`).
* Recomputes state roots from Account proof nodes using Keccak-256 and verifies against the trusted consensus state root.
* Recomputes storage values from Storage proof nodes for specific slots.

---

## 8. Zero-Knowledge Policy Circuit (`packages/zk-auth`)

**Sources:** [`auth.circom`](packages/zk-auth/circuit/auth.circom) · [`commitment.ts`](packages/zk-auth/src/commitment.ts) · [`prover.ts`](packages/zk-auth/src/prover.ts) · [`verifier.ts`](packages/zk-auth/src/verifier.ts)

The `zk-auth` package implements a Groth16 zk-SNARK circuit proving that a transaction complies with off-chain spending limits without disclosing the exact amount or account secret.

### 8.1 Circom Circuit Definition (`auth.circom`)

| Signal | Visibility | Constraint / Role |
| :--- | :--- | :--- |
| `secret`, `recipient`, `amount`, `nonce` | Private Witness | Inputs to Poseidon hashers and range check |
| `commitment` | Public | `Poseidon(secret, recipient, amount, nonce)` |
| `nullifier` | Public | `Poseidon(secret, nonce)` |
| `policyMax` | Public | Upper bound checked via `LessEqThan(128)` (`amount <= policyMax`) |

```circom
pragma circom 2.0.0;

include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/comparators.circom";

template PolicyAuth() {
    // Private witness inputs
    signal input secret;
    signal input recipient;
    signal input amount;
    signal input nonce;

    // Public inputs
    signal input commitment;
    signal input nullifier;
    signal input policyMax;

    // Constraint 1: commitment = Poseidon(secret, recipient, amount, nonce)
    component commitHasher = Poseidon(4);
    commitHasher.inputs[0] <== secret;
    commitHasher.inputs[1] <== recipient;
    commitHasher.inputs[2] <== amount;
    commitHasher.inputs[3] <== nonce;
    commitment === commitHasher.out;

    // Constraint 2: nullifier = Poseidon(secret, nonce)
    component nullHasher = Poseidon(2);
    nullHasher.inputs[0] <== secret;
    nullHasher.inputs[1] <== nonce;
    nullifier === nullHasher.out;

    // Constraint 3: amount <= policyMax (128-bit safe range)
    component lte = LessEqThan(128);
    lte.in[0] <== amount;
    lte.in[1] <== policyMax;
    lte.out === 1;
}

component main { public [commitment, nullifier, policyMax] } = PolicyAuth();
```

### 8.2 Proving & Verification Lifecycle

1. **Commitment Generation:** Derives `commitment = Poseidon(secret, recipient, amount, nonce)` and `nullifier = Poseidon(secret, nonce)` using Circom's Poseidon implementation over the BN254 scalar field.
2. **Groth16 Witness & Proof:** `generateProof` computes the witness and produces the Groth16 proof using `snarkjs.groth16.fullProve`.
3. **K7 Verification (`checkK7ZkAuth`):**
   - Validates the proof cryptographically via `snarkjs.groth16.verify(verificationKey, publicSignals, proof)`.
   - Confirms `publicSignals.policyMax == expectedPolicyMax`.
   - Checks `nullifierLog.has(nullifierHex)`: rejects as a replay if already seen; otherwise inserts into `nullifierLog`.

---

## 9. Signer Interfaces & Key Protection (`packages/signer`)

**Sources:** [`adapter.ts`](packages/signer/src/adapter.ts) · [`metamask.ts`](packages/signer/src/metamask.ts) · [`session-key.ts`](packages/signer/src/session-key.ts) · [`session-worker-core.ts`](packages/signer/src/session-worker-core.ts) · [`key-protector.ts`](packages/signer/src/key-protector.ts)

### 9.1 Signer Adapters

All signers implement the common `SignerAdapter` interface:

```typescript
export interface SignerAdapter {
  readonly kind: 'MetaMask' | 'SessionKey' | 'AnvilTestSigner';
  sign(request: SignRequest): Promise<SignOutcome>;
}
```

| Adapter | Source File(s) | Execution Context & Behavior |
| :--- | :--- | :--- |
| **MetaMask** | `metamask.ts` | Runs in the browser and dispatches to `window.ethereum` via **EIP-1193**. Validates `assertChain` and `assertAccount` before prompting; submits single calls via `eth_sendTransaction`, batches via `wallet_sendCalls` (**ERC-5792**), and permission requests via `wallet_requestExecutionPermissions` (**ERC-7715**). |
| **Session Key Worker** | `session-key.ts`, `signerWorker.ts`, `session-worker-core.ts` | Isolated worker process executing automated transactions under an approved delegation. Re-verifies the approval digest and scope bounds before signing, then submits `redeemDelegations` transactions signed by the session private key. |
| **Anvil Test Signer** | `anvil-test-signer.ts` | Used in automated test environments to sign payloads using standard Anvil dev accounts without UI interaction. |

### 9.2 Platform Key Protection (`key-protector.ts`)

| Platform | Protection Mechanism | Storage Format & Enforcement |
| :--- | :--- | :--- |
| **Windows** | Windows DPAPI (`System.Security.Cryptography.ProtectedData`) via `ProtectedData::Protect($bytes,$null, 'CurrentUser')`. Secrets are passed over `powershell.exe` `stdin` so credentials never appear in process command-line arguments. | Stored as `dpapi:<base64>`. Any unencrypted `raw:` key file is treated as an unauthorized downgrade and immediately rejected. |
| **POSIX** | Filesystem permission restriction fallback. | Owner-only files (`mode 0600`). |

---

## 10. Tamper-Evident Hash Chain Audit Log (`packages/orchestrator`)

**Source:** [`audit.ts`](packages/orchestrator/src/audit.ts)

All blockchain and transaction lifecycle events are committed to a tamper-evident cryptographic hash chain:
$$\text{row\_hash} = \text{keccak256}(\text{hexToBytes}(\text{prev\_hash}) \parallel \text{stringToBytes}(\text{canonicalJson}(e)))$$
where $\text{GENESIS\_HASH} = \text{0x00...00}$.
- Blockchain events logged: `'built'`, `'verified'`, `'approved'`, `'sent_to_wallet'`, `'signed'`, `'on_chain'`, `'post_verified'`, `'egress'`, `'permission.granted'`, `'permission.revoked'`.
- `verifyChain` verifies sequence numbers and hash links from genesis to the current head, detecting any log insertion, deletion, or modification.

---

## 11. Network Configurations & Deployed Contracts (`packages/config`)

**Source:** [`networks.ts`](packages/config/src/networks.ts)

The repository configures two primary network targets:

### 11.1 Deployed OutcomeAssertions Addresses

| Target Network | Chain ID | `OutcomeAssertions` Address | Deployment Mechanism |
| :--- | :--- | :--- | :--- |
| **Foundry Anvil Local** | `31337` | `0x29aa2FF7484548305307182604EE39985A1C2928` | Deterministic CREATE2 (Factory: `0x4e59b44847b379578588920cA78FbF26c0B4956C`) |
| **Ethereum Sepolia Testnet** | `11155111` | `0x1495188052DeeF78c8772e438173419c7534bD21` | Live deployed CREATE2 bytecode on Sepolia |

### 11.2 Official Sepolia Registry Tokens

| Token Symbol | Address | Decimals | Source |
| :--- | :--- | :--- | :--- |
| **USDC** | `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` | 6 | Official Circle Sepolia |
| **WETH** | `0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9` | 18 | Official Sepolia WETH |
| **USDT** | `0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0` | 6 | Official Sepolia USDT |
| **DAI** | `0x68194a729C2450ad26072b3D33ADaCbcef39D574` | 18 | Official Sepolia DAI |
| **LINK** | `0x779877A7B0D9E8603169DdbD7836e478b4624789` | 18 | Official Chainlink Sepolia |
| **UNI** | `0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984` | 18 | Official Uniswap Sepolia |

---

## 12. Security Invariants & Threat Matrix

| Layer | Invariant / Threat | Mitigation Layer | Exact Code Implementation |
| :--- | :--- | :--- | :--- |
| **Pre-Sign Verification** | **Calldata Injection / Mismatch** | K1 N-Version Calldata Check | `verifyK1Calldata` runs `viem` against Foundry `cast calldata-decode` (or `ethers` v6) with stripped env |
| **Pre-Sign & On-Chain** | **Balance Drain Beyond Intent** | K2 State Diff & `OutcomeAssertions` | `checkK2StateDiff` verifies negative delta $\le \text{amount} + \text{gasBudget}$; `OutcomeAssertions` checks post-balance deltas |
| **Pre-Sign Verification** | **Privilege Escalation** | K3 Event Invariants | `checkK3EventInvariants` rejects `ApprovalForAll`, `OwnershipTransferred`, `Upgraded`, `RoleGranted` |
| **On-Chain Assertions** | **Non-Atomic Batch Splitting** | EIP-1153 Transient Storage | `OutcomeAssertions.assertPost` checks `preStateFlag == 1`; rejects if split across transactions |
| **On-Chain Assertions** | **EIP-7702 Code Mutation** | Assertion Contract Codehash Check | `OutcomeAssertions` asserts `spec.user.codehash == spec.expectedUserCodeHash` |
| **Handoff & Signer** | **Approval Digest Tampering** | K5 Approval Digest Bound | `approvalDigest` calculates domain-separated Keccak256 over canonical JSON of calls, spec, and render model |
| **Egress Gateway** | **Egress DNS Rebinding / CSRF** | Checking RPC Listener | `startCheckingRpcListener` checks `Host` (`127.0.0.1:<port>`), origin whitelist, and `x-ef-token` launch token |
| **Egress Gateway** | **RPC Method Smuggling** | Method Allowlist | `ALLOWED_RPC_METHODS` enforces default-deny for all JSON-RPC methods; restricts Anvil methods to local tier |
| **Network Egress** | **Network Snooping / IP Linkage** | Egress Gateway Tor SOCKS5h | `SocksTransport` isolates Tor streams per session with `IsolateSOCKSAuth`; direct fallback disabled |
| **Network Egress** | **Target Address RPC Snooping** | Active Decoy Padding | `DecoyPadder.pad` injects 7 decoy Sepolia addresses to disguise single-account queries ($k = 8$) |
| **Network Egress** | **Private Key / Secret Leakage** | Egress DLP Scanner | `containsSecret(bodyStr)` inspects all outbound JSON-RPC requests for mnemonic/key patterns |
| **Network Egress** | **Transaction TOCTOU Tampering** | Egress Raw Tx Interceptor | `RpcBackendManager.dispatch` parses `eth_sendRawTransaction` and verifies signed fields before wire transmission |
| **Post-Mined** | **Post-Mining Deviation** | K6 Mined Corroboration | `verifyK6MinedTransaction` unpacks ERC-7579 / Multicall3 batches from mined tx and matches against verified calls |
| **Delegation & ZK Auth** | **Session Key Overspend** | MetaMask Delegation Caveats | `ERC20PeriodTransferEnforcer` & `NativeTokenPeriodTransferEnforcer` strictly enforce time-window caps |
| **Delegation & ZK Auth** | **ZK Policy Bypass / Replay** | ZK-Auth Nullifier Tracking | `checkK7ZkAuth` verifies Groth16 proof and maintains in-memory `nullifierLog` to reject spent nullifiers |
| **Access Layer** | **Oracle Snooping / Rate Slippage** | Constant-Query Chainlink Feeds | `fetchChainlinkFxQuotes` queries all feeds simultaneously, validates rounds, and re-checks slippage at sign time |
| **Audit Logging** | **Audit Log Tampering** | Cryptographic Hash Chain | `chainHash` computes `keccak256(prev_hash || canonical(event))` ensuring tamper-evidence from `GENESIS_HASH` |
