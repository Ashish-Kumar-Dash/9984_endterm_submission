# Blockchain-Side Code Audit & Execution Trace

## 1. Summary

- **Overall Pipeline Score:** `7.40 / 10` (`111 / 15` across `S1`–`S15`, unrounded).
- **Component Health:** `23 WORKING`, `9 PARTIAL`, `2 BROKEN`, `19 NOT CONNECTED` (`53` components evaluated).
- **Findings by Severity:** `0 CRITICAL`, `6 HIGH`, `6 MEDIUM`, `2 LOW` (`14` total).
- **Three Most Important Problems:**
  1. **`F-01` (HIGH) — False `K2`/`K3` passes on skipped permission simulations (`packages/verifier/src/permission.ts:209-214,236`):** When `input.simulation` is absent, `verifyPermission` passes `diff = []` into `checkK2StateDiff`/`checkK3EventInvariants` and emits `K2: 'PASS'`, `K3: 'PASS'`, `simulation_mode: 'local'` instead of `'SKIPPED'`.
  2. **`F-02` (HIGH) — `K5` inside `SimulatedBundle` is disconnected and hardcoded `'PASS'` (`packages/orchestrator/src/real.ts:366,390`, `packages/verifier/src/simulateAndVerify.ts:226-243,277`, `packages/verifier/src/verifier.ts:218-234`):** `createReal` passes `renderModelJson: ''` to `simulateAndVerify`, computing an untagged `computeK5ApprovalDigest` that differs from `RequestFlow`'s real `approvalDigest` (`packages/interfaces/src/digest.ts:64-68`) and is never compared against it.
  3. **`F-03` (HIGH) — K6 mined-transaction check omits `from` on non-MetaMask paths (`packages/verifier/src/k6PostVerify.ts:74-114`, `packages/ui/src/server.ts:394-399`):** `verifyK6MinedTransaction` never inspects `minedTx.from`, and `server.ts:394-397` skips the sender check when `wallet === 'anvil-test'`.

---

## 2. Component Map and Reachability Table (Step 1a & 1b)

### 2.1 File & Component Map (Step 1a)

| Package / File | Responsibility | Main Exports |
|---|---|---|
| `packages/resolver-bridge/src/policy-input.ts` | Translates `[5]` resolved intents & batch items into `[6]` `PolicyInput[]` without loosening flags | `toPolicyInput`, `toPolicyInputs`, `limitsFor`, `hiddenOnlyValues`, `UNKNOWN_CHAIN_ID` |
| `packages/resolver-bridge/src/query-hygiene.ts` | ENS/decimals caches, `HEX32_PENDING` RPC guard, constant query set checker | `getEnsResolutionConfig`, `getCachedEns`, `setCachedEns`, `getCachedDecimals`, `setCachedDecimals`, `assertNoHex32PendingRpcLookup`, `verifyConstantQuerySet` |
| `packages/orchestrator/src/pipeline.ts` | End-to-end orchestration (`submit`, `submitProposal`, `submitAppRequest`, `resume`, `confirm`, `autoRedeem`, `settle`) & `RenderModel` builder | `Orchestrator`, `plainAssertions` |
| `packages/orchestrator/src/machine.ts` | Explicit-edge FSM (`RECEIVED` → `POST_VERIFIED`/`FAILED`/`DENIED`/`EXPLAINED`) and `approvalDigest` TOCTOU guard | `RequestFlow`, `STATES`, `EDGES`, `FlowError` |
| `packages/orchestrator/src/real.ts` | Adapts `@acl/*` packages and FX sign verifier to `Registry` interface | `createReal`, `createFxSignVerifier`, `settingsFromNetwork`, `tokenRegistryFromNetwork`, `limitsFromNetwork`, `NATIVE_TOKEN` |
| `packages/orchestrator/src/registry.ts` | Swaps `stub` vs `real` per component and injects optional `explain` | `createRegistry`, `COMPONENT_NAMES` |
| `packages/orchestrator/src/stubs.ts` | Deterministic walking-skeleton stubs (native ETH & batch only) | `createStubs` |
| `packages/orchestrator/src/simulate.ts` | Pre-sign `eth_simulateV1` runner parsing Transfer/event logs into K2/K3 inputs | `simulatePayload` |
| `packages/orchestrator/src/permissions.ts` | Session-permission prechecks, scope derivation, ERC-7715 K6 verification, on-chain availability/disable checks | `grantSalt`, `grantScope`, `grantJustification`, `permissionPrecheck`, `matchingDelegationScope`, `withinDelegationScope`, `verifyGrantedContext`, `periodAvailable`, `isDisabledOnChain`, `DEFAULT_PERMISSION_EXPIRY_SECONDS`, `MAX_PERMISSION_EXPIRY_SECONDS`, `periodWords` |
| `packages/orchestrator/src/permission-store.ts` | SQLCipher vault table for granted/revoked/expired delegations | `PermissionStore` |
| `packages/orchestrator/src/audit.ts` | AE.v1 schema validation, keccak hash-chain helpers, deep secret/raw-text redaction, `SecretRegistry` | `AuditEvent`, `AUDIT_EVENTS`, `GENESIS_HASH`, `chainHash`, `canonicalEvent`, `verifyChain`, `SecretRegistry`, `redactDeep`, `flowEventToAudit` |
| `packages/orchestrator/src/audit-store.ts` | Append-only SQLCipher audit log with honeytoken generation, DLP outbound scan, pruning & 4-column ledger | `AuditLog`, `installCrashRedaction`, `ledgerMarkdown` |
| `packages/orchestrator/src/audit-cli.ts` | CLI tool (`verify`, `export`, `report`) reading `AUDIT_DB_KEY` from env | CLI script |
| `packages/orchestrator/src/vault.ts` | Encrypted SQLCipher vault holding `documents`, `history`, and `permissions` | `Vault`, `VaultKeyError` |
| `packages/orchestrator/src/history-store.ts` | Vault `history` table & daily spend accumulator (`spentToday`) | `HistoryStore` |
| `packages/orchestrator/src/local-surface.ts` | Loopback HTTP servers for orchestrator API (`startApiServer`) and legacy RPC listener (`startRpcListener`) | `startApiServer`, `startRpcListener`, `newLaunchToken`, `launchUrl`, `TOKEN_HEADER` |
| `packages/orchestrator/src/egressGateway.ts` | Backwards-compatibility re-export shim of `@acl/egress` | re-exports `@acl/egress` |
| `packages/orchestrator/src/runOrchestratedDemo.ts` | Dev CLI runner driving `Orchestrator` against Anvil/Sepolia | CLI script |
| `packages/interfaces/src/digest.ts` | Canonical JSON & tagged domain-separated `approvalDigest` | `DIGEST_TAG`, `canonicalJson`, `approvalDigest` |
| `packages/interfaces/src/i5.ts` | Zod schemas for `UnsignedPayload`, `AssertionSpec`, `SimulatedBundle`, `PermissionRequest`, `RISK_FLAGS` | `Call`, `TypedData`, `PermissionRequest`, `UnsignedPayload`, `hasCalls`, `AssertionSpec`, `SECURITY_FIELDS`, `RISK_FLAGS`, `HIGH_RISK_FLAGS`, `SimulatedBundle` |
| `packages/interfaces/src/render.ts` | Zod schema for `RenderModel` and `SourceTag` | `SourceTag`, `CONFIRMATION_KINDS`, `RenderModel` |
| `packages/builder/src/builder.ts` | Deterministic viem builder for ETH/ERC-20/Approve/Revoke and `[assertPre, action, assertPost]` triads | `ERC20_ABI`, `OUTCOME_ASSERTIONS_ABI`, `ERC7579_EXECUTION_ABI`, `compileAndBuildAction`, `compileAndBuildBatch`, `buildWalletExecutionPayload` |
| `packages/builder/src/permission.ts` | MetaMask Delegation Framework v1.3.0 caveat encoding/decoding, ERC-7715 request & redeem/disable builders | `DELEGATION_FRAMEWORK`, `DELEGATION_MANAGER_V13_ABI`, `assertValidScope`, `caveatsFor`, `scopeFromDelegation`, `scopeWithin`, `unsignedDelegation`, `delegationTypedData`, `delegationHash`, `encodePermissionContext`, `decodePermissionContext`, `transferExecution`, `buildRedeemCall`, `buildDisableCall`, `permissionRequest`, `PermissionScopeError`, `ROOT_AUTHORITY`, `SINGLE_DEFAULT_MODE` |
| `packages/builder/src/delegation.ts` | Legacy/deprecated ERC-7710 & T4 caveat builders | `DELEGATION_MANAGER_ABI`, `buildErc7710DelegationTypedData`, `buildT4MerchantDelegationCaveats`, `buildRedemptionCall`, `buildRevocationCall`, `buildErc7715PermissionRequest` |
| `packages/assertions/src/index.ts` | Compiles structured `AS.v1` postconditions from resolved slots and settings | `compileAssertionSpec`, `compileBatchAssertionSpec` |
| `packages/assertions/src/create2.ts` | CREATE2 factory & pinned `OutcomeAssertions` address helper | `IMMUTABLE_CREATE2_FACTORY`, `OUTCOME_ASSERTIONS_SALT`, `DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS`, `computeCreate2OutcomeAssertionsAddress` |
| `packages/assertions/contracts/OutcomeAssertions.sol` | EIP-1153 transient-storage on-chain assertion contract & `ICaveatEnforcer` hooks | `OutcomeAssertions` (`assertPre`, `assertPost`, `beforeHook`, `afterHook`) |
| `packages/verifier/src/verifier.ts` | K1–K5 individual verification primitives (viem + `cast`/`ethers`, state diff, events, K4 triads, K5) | `castBinary`, `decodeWithCastSubprocess`, `decodeWithEthers`, `verifyK1Calldata`, `verifyK1TypedDataDigest`, `verifyRecoveredSigner`, `computeK5ApprovalDigest`, `checkK2StateDiff`, `checkK3EventInvariants`, `checkK4AssertionPresent` |
| `packages/verifier/src/simulateAndVerify.ts` | Orchestrates K1–K5, decoded fields & risk flags into `SimulatedBundle` | `simulateAndVerify` |
| `packages/verifier/src/k6PostVerify.ts` | Post-mining tx/batch verification & off-chain typed-data ecrecover check | `decodeMinedBatchCalls`, `verifyK6MinedTransaction`, `verifyK6TypedDataSignature` |
| `packages/verifier/src/permission.ts` | Dual-decoder (`@acl/builder` + `ethers`) verifier for `GRANT`/`REVOKE`/`REDEEM` permissions | `verifyPermission` |
| `packages/verifier/src/riskFlags.ts` | Deterministic calldata/typed-data field decoder (`SECURITY_FIELDS`) and `RISK_FLAGS` detector | `computeRiskFlags`, `decodeActionFields`, `batchActions`, `batchItemCanonical`, `parseBatchItemCanonical`, `batchItemDisplay`, `BATCH_ITEM_FIELDS` |
| `packages/signer/src/adapter.ts` | Shared `SignerAdapter` types, errors, chain/account assertions, and `signAndVerify` | `SignerError`, `SIGNER_ERRORS`, `signAndVerify`, `assertAccount`, `assertChain`, `chainHex`, `rpcCall`, `isHash`, `isHexBytes` |
| `packages/signer/src/anvil-test-signer.ts` | Test-build-only Anvil signer (chain 31337, public mnemonic accounts, EIP-7702 batch `execute`) | `AnvilTestSigner` |
| `packages/signer/src/anvil-test-disabled.ts` | Non-test build stub throwing `NOT_A_TEST_BUILD` | `AnvilTestSigner` |
| `packages/signer/src/metamask.ts` | Browser EIP-1193 MetaMask adapter (refuses 31337; `eth_sendTransaction`, `wallet_sendCalls`, `wallet_requestExecutionPermissions`, `eth_signTypedData_v4`) | `MetaMaskAdapter` |
| `packages/signer/src/session-key.ts` | Session-key `SignerAdapter` fetching nonce/gas/gasPrice, calling `[S]`, checking `assertRawMatches`, broadcasting `eth_sendRawTransaction` | `SessionKeyAdapter` |
| `packages/signer/src/processManager.ts` | Forks and manages `[S]` (`signerWorker.ts`) with minimal allowlisted env (`workerEnv`) | `SessionSignerProcess`, `workerEnv` |
| `packages/signer/src/session-worker-core.ts` | Pure session-key storage, `checkRedemption` digest/scope verification, and tx signing | `loadOrCreateSessionKey`, `sessionAddressOf`, `checkRedemption`, `signRedemptionTx`, `SESSION_CHAINS`, `RAW_PROTECTOR` |
| `packages/signer/src/signerWorker.ts` | Forked child worker holding session key over IPC | IPC message handler |
| `packages/signer/src/key-protector.ts` | DPAPI (Windows PowerShell stdin) / `raw:<hex>` `0600` file key encryption | `defaultProtector`, `RAW_PROTECTOR` |
| `packages/egress/src/index.ts` | Checking RPC gateway HTTP server (`startCheckingRpcListener`), allowlists, DLP, Helios supervisor/proxy | `startCheckingRpcListener`, `ALLOWED_RPC_METHODS`, `ANVIL_ONLY_RPC_METHODS`, `LAUNCH_TOKEN_HEADER`, `createHeliosSupervisor`, `createHeliosRpcProxy`, `findHeliosBinary` |
| `packages/egress/src/rpcBackendManager.ts` | Tier 1/2/3 manager, circuit breakers, role split, jitter, CentralEgress dispatch | `RpcBackendManager`, `isLocalTier`, `redactUrl`, `findBinary`, `fetchFinalizedBeaconCheckpoint`, `roleSplitFromEnv` |
| `packages/egress/src/centralEgress.ts` | Default-deny host allowlist & Tor SOCKS5h fail-closed outbound HTTP(S) dispatcher | `CentralEgress`, `EgressDeniedError` |
| `packages/egress/src/socksTransport.ts` | Pure Node SOCKS5h RFC 1928 client & Tor viem transport | `connectViaSocks5`, `createSocksAgent`, `createTorTransport`, `ProxyUnreachableError`, `DirectFallbackBlockedError`, `DEFAULT_SOCKS_PROXY_CONFIG` |
| `packages/egress/src/jitter.ts` | Bounded randomized pre-read (`20–150 ms`) and pre-broadcast (`100–600 ms`) timing delays | `JitterManager`, `DEFAULT_JITTER_CONFIG` |
| `packages/egress/src/roleSplitManager.ts` | Routes `read` / `verify` / `broadcast` methods to disjoint provider pools & warns on host reuse | `RoleSplitManager` |
| `packages/egress/src/circuitBreaker.ts` | 3-state per-endpoint circuit breaker (`CLOSED`/`OPEN`/`HALF_OPEN`) with exponential backoff | `EndpointCircuitBreaker` |
| `packages/egress/src/internal-port.ts` | Internal secret header guard and port exposure probe (`probeInternalPort`) | `INTERNAL_SECRET_HEADER`, `newInternalSecret`, `internalRequestAllowed`, `probeInternalPort` |
| `packages/egress/src/port-check-cli.ts` | `pnpm ports:check` CLI probing open internal RPC ports | CLI script |
| `packages/egress/src/merkleVerifier.ts` | MPT `eth_getProof` & storage proof verifier against Helios state root | `rlpDecode`, `verifyMptProof`, `getVerifiedStateRoot`, `verifyAccount`, `verifyStorageSlot` |
| `packages/egress/src/canaryDetector.ts` | Fixed 5-item synthetic canary secret scanner | `SYNTHETIC_CANARIES`, `CanaryDetector` |
| `packages/egress/src/types.ts` | Zod config & telemetry schemas for `@acl/egress` | `RpcBackendConfigSchema`, `CircuitBreakerConfigSchema`, `TorConfigSchema`, `JitterConfigSchema` |
| `packages/mcp-gateway/src/gateway.ts` | 4-tool zero-authority MCP server (`list_capabilities`, `prepare_transfer`, `explain_tx`, `get_request_status`) | `AclWalletGateway`, `cleanExplanation` |
| `packages/mcp-gateway/src/http-sink.ts` | Loopback token-authenticated bridge HTTP server & client (`submit`, `status`, `explain`) | `startProposalBridgeServer`, `HttpProposalSink`, `RateLimitedError`, `GATEWAY_TOKEN_HEADER` |
| `packages/mcp-gateway/src/orchestrator-sink.ts` | `ProposalSink` adapting agent proposals into `Orchestrator.submitProposal` with 10m TTL | `OrchestratorProposalSink` |
| `packages/mcp-gateway/src/sink.ts` | In-memory standalone proposal queue (`InMemoryProposalSink`) | `InMemoryProposalSink`, `QueueFullError` |
| `packages/mcp-gateway/src/capabilities.ts` | Public chain/token/action capability list (omits user limits/contacts) | `getPublicCapabilities` |
| `packages/mcp-gateway/src/index.ts` | Stdio MCP entrypoint connecting `AclWalletGateway` to `HttpProposalSink` | CLI stdio entrypoint |
| `packages/ui/src/server.ts` | UI backend HTTP server wiring `[13]`, `Vault`, `AuditLog`, `SessionSignerProcess`, `Orchestrator`, and MCP bridge | Process entrypoint (`/api/*` routes, `Orchestrator`, `BrowserWallet`) |
| `packages/ui/src/ports.ts` | `ACL_EGRESS_PORT` validator/boot, `startEgressGateway`, and static pre-approval gas bounds | `parseEgressPort`, `isPortFree`, `startEgressGateway`, `bootEgressGateway`, `staticGasUpperBound`, `STATIC_GAS_UPPER_BOUNDS` |
| `packages/ui/src/history.ts` | Records vault history entries (`entryFor`/`entriesFor`) & `/api/history/list` route | `transferOf`, `entryFor`, `entriesFor`, `historyRoutes` |
| `packages/ui/src/spent-today.ts` | Audit-log-derived `spentToday` helper | `spentToday` |
| `packages/ui/app/gas.ts` | EIP-1559 fee calculation (`feesFor`) & post-approval fee injection (`withGas`, `withGasPrice`) | `GAS_MODES`, `feesFor`, `withGas`, `withGasPrice` |
| `packages/ui/app/wallet.ts` | Browser MetaMask provider wrapper, gateway network prompt, and `landedIn` `wallet_getCallsStatus` poller | `provider`, `gatewayChainParams`, `useLocalGateway`, `connect`, `disconnect`, `atomicStatus`, `sign`, `DEFAULT_GATEWAY_RPC` |
| `packages/config/src/networks.ts` | Network constants (`ANVIL_CONFIG`, `SEPOLIA_CONFIG`), registry tokens, spenders, fallback public client helper | `ANVIL_CONFIG`, `SEPOLIA_CONFIG`, `SUPPORTED_NETWORKS`, `DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS`, `createViemClientForNetwork`, `getActiveNetwork`, `getPolicyConfigForNetwork` |
| `packages/sepolia-layer/src/*` | Isolated Sepolia preflight/tooling modules (`chain`, `capabilities`, `registry`, `config`, `deployments`, `frameworkAddresses`, `delegation`, `servePermissionRequest`, `helios`, `listener`, `smoke/*`) | Various Sepolia helpers, spike servers & offline/live smoke scripts |

### 2.2 Import & Reachability Graph (Step 1b)

Starting from the real entry points (`packages/ui/src/server.ts`, `pnpm app:server`, `pnpm app:anvil`, `packages/mcp-gateway/src/index.ts`, and `new Orchestrator`):

| Package / Symbol | Classification | Evidence & Activation Condition |
|---|---|---|
| `@acl/orchestrator` (`Orchestrator`, `RequestFlow`, `createReal`, `createRegistry`, `simulatePayload`, `AuditLog`, `Vault`, `PermissionStore`, `HistoryStore`, `permissions.ts`, `startApiServer`) | `WIRED` | Imported and instantiated directly by `packages/ui/src/server.ts:31-33,239,274,438,473,1321` |
| `@acl/orchestrator` (`createStubs`) | `STUB` / `WIRED-OPTIONAL` | Active for `sanitizer` & `understand` only when `--stub` is passed (`packages/ui/src/server.ts:402-409`); `config/components.json:1-8` defaults all 6 entries to `"stub"` |
| `@acl/orchestrator` (`egressGateway.ts`) | `DEAD` | Re-export shim (`packages/orchestrator/src/egressGateway.ts:1-2`); no runtime or test file imports it |
| `@acl/orchestrator` (`runOrchestratedDemo.ts`, `audit-cli.ts`) | `TEST-ONLY` | Standalone CLI scripts; not imported by `server.ts` |
| `@acl/resolver-bridge` (`toPolicyInputs`, `toPolicyInput`, `limitsFor`, `hiddenOnlyValues`) | `WIRED` | Imported by `packages/orchestrator/src/pipeline.ts:11` (`toPolicyInputs`, `hiddenOnlyValues`) and `@acl/policy` |
| `@acl/resolver-bridge` (`query-hygiene.ts` all exports) | `TEST-ONLY` | Zero non-test imports outside `packages/resolver-bridge/test/` |
| `@acl/builder` (`compileAndBuildAction`, `compileAndBuildBatch`, `DELEGATION_FRAMEWORK`, `permission.ts` helpers) | `WIRED` | Imported by `packages/orchestrator/src/real.ts:21`, `permissions.ts:7-10`, `verifier/src/permission.ts:15-18`, `ui/src/server.ts:32` |
| `@acl/builder` (`buildWalletExecutionPayload`) | `TEST-ONLY` | Exported in `builder.ts:258`, never imported by `orchestrator`, `signer`, or `ui` |
| `@acl/builder` (`delegation.ts`: `buildErc7710DelegationTypedData`, `buildT4MerchantDelegationCaveats`, `buildRedemptionCall`, `buildRevocationCall`, `buildErc7715PermissionRequest`) | `TEST-ONLY` | Legacy delegation builders superseded by `builder/src/permission.ts` |
| `@acl/assertions` (`compileAssertionSpec`, `compileBatchAssertionSpec`) | `WIRED` | Imported by `packages/orchestrator/src/real.ts:20`; returns `null` when `!ctx.atomic_supported` (`real.ts:265,284`) |
| `@acl/assertions` (`DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS`, `computeCreate2OutcomeAssertionsAddress`) | `TEST-ONLY` | Exported via `assertions/src/index.ts:6`; `config/networks.ts:50` defines its own copy for Anvil |
| `@acl/verifier` (`simulateAndVerify`, `verifyK1Calldata`, `verifyK1TypedDataDigest`, `computeK5ApprovalDigest`, `checkK2StateDiff`, `checkK3EventInvariants`, `checkK4AssertionPresent`, `verifyPermission`, `verifyK6MinedTransaction`, `verifyK6TypedDataSignature`, `decodeActionFields`, `computeRiskFlags`, `batchActions`, `parseBatchItemCanonical`) | `WIRED` | Imported by `packages/orchestrator/src/real.ts:27`, `pipeline.ts:10`, `ui/src/history.ts:12`, `ui/src/server.ts:30` |
| `@acl/verifier` (`decodeWithEthers`, `verifyRecoveredSigner`, `decodeMinedBatchCalls`) | `WIRED-OPTIONAL` / `TEST-ONLY` | `decodeMinedBatchCalls` is called inside `verifyK6MinedTransaction`; `decodeWithEthers` (`secondDecoder`) is only used if passed to `createReal({ secondDecoder })` (`server.ts` omits it); `verifyRecoveredSigner` is `TEST-ONLY` |
| `@acl/interfaces` (`approvalDigest`, `canonicalJson`, `UnsignedPayload`, `AssertionSpec`, `SimulatedBundle`, `RenderModel`) | `WIRED` | Core data contracts across `orchestrator`, `verifier`, `signer`, `ui` |
| `@acl/signer` (`MetaMaskAdapter`) | `WIRED` | Imported in browser UI `packages/ui/app/wallet.ts:7` (Sepolia & `--metamask`) |
| `@acl/signer/anvil-test` (`AnvilTestSigner`) | `WIRED-OPTIONAL` / `STUB` | Real signer in `server.ts:44,1244` under `--conditions=acl-test-build`; resolves to `anvil-test-disabled.ts` (throws `NOT_A_TEST_BUILD`) without condition |
| `@acl/signer` (`SessionKeyAdapter`, `SessionSignerProcess`, `signerWorker.ts`, `session-worker-core.ts`, `key-protector.ts`) | `WIRED-OPTIONAL` | Started at `server.ts:251`, used on `AUTO_REDEEM` (`server.ts:510,734`); dormant until EIP-7702 smart-account delegation is granted and session preset is chosen |
| `@acl/signer` (`signAndVerify`) | `TEST-ONLY` | Exported in `signer/src/adapter.ts:86`; orchestrator implements its own `confirm()` + `settle()` |
| `@acl/egress` (`startCheckingRpcListener`, `RpcBackendManager`, `CentralEgress`, `socksTransport`, `jitter`, `roleSplitManager`, `EndpointCircuitBreaker`, `newInternalSecret`, `isLocalTier`, `ALLOWED_RPC_METHODS`, `ANVIL_ONLY_RPC_METHODS`) | `WIRED` / `WIRED-OPTIONAL` | Gateway, `RpcBackendManager`, `CentralEgress` are `WIRED` by `ports.ts:100-177`; `socksTransport` Tor agent activates on `privacy.broadcast === 'TOR'`; `jitter` activates on `trafficJitter === 'ON'` or Tor; `RoleSplitManager` activates on `ROLE_SPLIT_*_RPCS`; `spawnHelios` activates only when `helios` binary exists on PATH/`~/.helios/bin/helios` |
| `@acl/egress` (`merkleVerifier.ts`: `verifyAccount`, `verifyStorageSlot`, `verifyMptProof`, `getVerifiedStateRoot`) | `TEST-ONLY` | Exported only directly from file in tests; not even re-exported by `packages/egress/src/index.ts` |
| `@acl/egress` (`canaryDetector.ts`: `CanaryDetector`, `SYNTHETIC_CANARIES`) | `TEST-ONLY` | Re-exported by `egress/src/index.ts:22`; zero non-test callers (`server.ts` relies on `@acl/sanitizer`'s `containsSecret` + `secretsToBlock`) |
| `@acl/egress` (`internalRequestAllowed`, `probeInternalPort`, `port-check-cli.ts`, `createHeliosSupervisor`, `createHeliosRpcProxy`) | `TEST-ONLY` / `DEAD` | `createHeliosRpcProxy` calls `internalRequestAllowed`; `RpcBackendManager` spawns `helios` directly instead of calling `createHeliosSupervisor` or `createHeliosRpcProxy` |
| `@acl/mcp-gateway` (`AclWalletGateway`, `index.ts`, `http-sink.ts`, `orchestrator-sink.ts`, `capabilities.ts`) | `WIRED` | `server.ts:37-38,1376` runs `startProposalBridgeServer` + `OrchestratorProposalSink`; external agent launches `packages/mcp-gateway/src/index.ts` |
| `@acl/mcp-gateway` (`InMemoryProposalSink` in `sink.ts`) | `TEST-ONLY` | Only `QueueFullError` is imported by `http-sink.ts:6` & `orchestrator-sink.ts:4`; `InMemoryProposalSink` itself is test-only |
| `@acl/ui` (`server.ts`, `ports.ts`, `history.ts`, `wallet.ts`, `gas.ts`) | `WIRED` | Main runtime surface |
| `@acl/ui/src/spent-today.ts` (`spentToday`) | `TEST-ONLY` | Comment in `spent-today.ts:9-13` states `server.ts:284` uses `vault.history.spentToday()` instead |
| `@acl/config` (`ANVIL_CONFIG`, `SEPOLIA_CONFIG`, `SUPPORTED_NETWORKS`) | `WIRED` | Imported by `ui/src/server.ts:27`, `ui/src/ports.ts:3`, `mcp-gateway/src/gateway.ts:7`, `orchestrator-sink.ts:2` |
| `@acl/config` (`createViemClientForNetwork`, `getActiveNetwork`, `getPolicyConfigForNetwork`) | `TEST-ONLY` | Never imported by `packages/ui/src/server.ts` or `orchestrator` |
| `sepolia-layer/src/*` (all 11 modules + `smoke/*`) | `TEST-ONLY` | Zero imports from anywhere outside `packages/sepolia-layer` |

---

## 3. Default-Run Wiring (Step 1c)

### 3.1 `config/components.json` vs Actual Runtime Component Config

`config/components.json:1-8` lists all six components as `"stub"`:
```json
{
  "sanitizer": "stub",
  "understand": "stub",
  "assertions": "stub",
  "builder": "stub",
  "verifier": "stub",
  "postVerify": "stub"
}
```
Neither `packages/ui/src/server.ts` nor `packages/orchestrator/src/runOrchestratedDemo.ts` reads `config/components.json`. Instead, `packages/ui/src/server.ts:402-409` constructs its own `ComponentConfig`:
```ts
const config: ComponentConfig = {
  sanitizer: useStubs ? 'stub' : 'real',
  understand: useStubs ? 'stub' : 'real',
  assertions: 'real',
  builder: 'real',
  verifier: 'real',
  postVerify: 'real',
};
```
`createRegistry(config, stubs, real)` (`packages/orchestrator/src/registry.ts:187-188`) also attaches `real.explain` unconditionally.

### 3.2 Default Sepolia (`pnpm app:server`) vs Default Anvil (`pnpm app:anvil`)

| Dimension | Default Sepolia (`corepack pnpm app:server`) | Default Anvil (`corepack pnpm app:anvil`) | Code Location |
|---|---|---|---|
| CLI flags | `node packages/ui/src/server.ts` | `node --conditions=acl-test-build packages/ui/src/server.ts anvil` | `package.json`, `server.ts:70` |
| Chain ID & Network | `11155111` (`Ethereum Sepolia Testnet`) | `31337` (`Foundry Anvil Local`) | `networks.ts:61,128`, `server.ts:174-176` |
| Checking Egress Port | `127.0.0.1:8545` (`SEPOLIA_DEFAULT_EGRESS_PORT`) | `127.0.0.1:8546` (`ANVIL_DEFAULT_EGRESS_PORT`; Anvil at `8545`) | `ports.ts:20-22`, `server.ts:151-176` |
| `RpcBackendManager` tierOrder | `[1, 2]` → Tier 2 `PUBLIC_RPC` (`UNVERIFIED`) unless `helios` binary installed (`Tier 1`) | `[3]` → Tier 3 `LOCAL_MODE` (`LOCAL`) pointing at `127.0.0.1:8545` | `ports.ts:118-137`, `rpcBackendManager.ts:422-637` |
| Gateway Method Allowlist | `ALLOWED_RPC_METHODS` (`allowAnvilMethods: false`) | `ALLOWED_RPC_METHODS` + non-browser `ANVIL_ONLY_RPC_METHODS` | `ports.ts:151`, `egress/src/index.ts:81-129,262-290` |
| Pre-sign simulation `[9]` | Skipped under `preSignSimulation: 'AUTO'` (`isLocalTier(1\|2) === false`) → `K2: SKIPPED, K3: SKIPPED` | Runs `eth_simulateV1` under `AUTO` (`isLocalTier(3) === true`) on single `TX` (omitted on `BATCH`!) | `server.ts:453-461`, `real.ts:341-376`, `settings.ts:58` |
| `/api/fee` before Confirm | `staticGasUpperBound(payload, action)` + `eth_feeHistory` (`is_upper_bound: true`) — no `eth_estimateGas` | Live `eth_estimateGas` per call + `eth_feeHistory` (`is_upper_bound: false`) | `server.ts:1006-1025`, `ports.ts:227-268` |
| `atomic_supported` & `[8]` | `false` for plain EOA; `true` only if MetaMask reports `supported` & `0x1495...bD21` has code | `false` on plain `0xf39F...`; `true` only after `scripts/anvil-smart-account.ts` deploys 7702 + `OutcomeAssertions` | `server.ts:552-574`, `networks.ts:64,152` |
| Signer `[11]` | `BrowserWallet` → `MetaMaskAdapter` in browser (`eth_sendTransaction` / `wallet_sendCalls`) | `AnvilTestSigner(withGasPrice(rpc, gas))` in server process | `server.ts:182,1242-1244` |
| K6 `transactionFor` | Enforces `reported.get(hash)` & `t.blockNumber >= minBlock` & `t.from === from` | Skips `reported`/`minBlock`/`t.from` check (`t.from` unchecked!) | `server.ts:377-400` |
| Session permissions | `grantVia: 'ERC7715'`, `delegatorReady: false` on plain EOA → `GRANT_PERMISSION` denied | `grantVia: 'TYPED_DATA'`, `delegatorReady: false` on plain Anvil EOA → `GRANT_PERMISSION` denied | `server.ts:488-498,501-504,572` |
| Address Book Seed | Empty unless user saved contacts (`contacts.json`) | Seeded with `Alice` (`0x7099...79C8`) and `Bob` (`0x3C44...93BC`) | `server.ts:189-195` |

---

## 4. Scenario Scoreboard (S1–S15)

$$\text{Overall Pipeline Score} = \frac{\sum_{i=1}^{15} \text{Score}(S_i)}{15} = \frac{9 + 8 + 8 + 8 + 8 + 7 + 7 + 8 + 7 + 8 + 9 + 9 + 9 + 0 + 6}{15} = \frac{111}{15} = 7.40 / 10$$

| Scenario | Description | Final State (Default Run) | Score | One-Sentence Justification |
|---|---|---|---|---|
| **S1** | Send 0.05 ETH to Alice (Anvil, auto test signer) | `POST_VERIFIED` | **9 / 10** | Runs end-to-end with `eth_simulateV1` (`K2`/`K3`) and `K6`, minus `F-02` (mismatched verifier K5 digest) and `F-03` (`anvil-test` K6 skips `t.from`). |
| **S2** | Pay Bob 25 USDC (ERC-20, `viem` + `cast`) | `POST_VERIFIED` *(if `cast` installed)* / `DENIED` *(without `cast`)* | **8 / 10** | Full ERC-20 `transfer(address,uint256)` build, N-version `cast` decode, and `K6` check work, but fails closed without `cast` binary (`F-10`) plus `F-02`/`F-03`. |
| **S3** | Approve Permit2 to spend 50 USDC | `POST_VERIFIED` *(if `cast` installed)* | **8 / 10** | Builds `approve(spender, 50000000)`, enforces `approve_max`, and checks K1/K2/K3/K6, subject to `cast` requirement (`F-10`), `F-02`, and `F-03`. |
| **S4** | Revoke Permit2 USDC approval (`approve(spender, 0)`) | `POST_VERIFIED` *(if `cast` installed)* | **8 / 10** | Ignores amount and builds exact zero-allowance `approve(spender, 0)` with K1/K6 validation, subject to `F-10`, `F-02`, and `F-03`. |
| **S5** | Send 0.05 ETH to Alice (Sepolia, plain MetaMask EOA) | `POST_VERIFIED` | **8 / 10** | Eliminates pre-approval leaks (`AUTO` skips `eth_simulateV1`, `/api/fee` uses static bounds) and checks `minBlock`/`t.from`, but fee fields are post-digest (`F-05`) and `F-02` applies. |
| **S6** | Send 0.05 ETH to Alice (Sepolia, MetaMask 7702 smart account) | `POST_VERIFIED` | **7 / 10** | Emits 3-call `[assertPre, action, assertPost]` atomic batch and checks `mined.to === payload.from`, but `withGas` ignores `wallet_sendCalls` (`F-05`), `F-02`/`F-11`/`F-12` apply. |
| **S7** | Send \$20 of ETH (Chainlink FX, confirm, sign slippage check) | `POST_VERIFIED` *(Sepolia)* / `CLARIFYING` *(Anvil)* | **7 / 10** | 2-step `FX_CONVERSION_CONFIRM` and sign-time `createFxSignVerifier` (`100 bps`) work on Sepolia, but fail on default Anvil (`31337` lacks `CHAINLINK_FEEDS`, `F-08`). |
| **S8** | Invoice paid in ETH (document handoff) | `POST_VERIFIED` | **8 / 10** | Carries `DOCUMENT` provenance and `selected_by` (`doc_id`, `sha256`, `block_id`) into `TAINT_EXPLICIT` confirmation and `approvalDigest`, affected by `F-02`/`F-03`. |
| **S9** | External MCP agent proposal (`prepare_transfer` → `submitProposal`) | `AWAITING_CONFIRM` | **7 / 10** | Enforces `AGENT_PROPOSED` provenance with no MCP confirm path, but `gateway.ts:447` checks USDC's contract address for non-ETH ERC-20s (`F-04`) and `explain_tx` skips `AuditLog` (`F-06`). |
| **S10** | `PREPARE` then `Sign this request` (`resume`) | `VERIFIED` → `POST_VERIFIED` | **8 / 10** | Enforces 10-minute TTL and rebuilds/re-verifies against current chain/settings on `resume()`, affected by `F-02`/`F-03`/`F-05`. |
| **S11** | User rejects at confirmation screen | `DENIED` (`USER_REJECTED`) | **9 / 10** | Zero pre-approval tx details leave the machine on Sepolia defaults and `DENIED` clears `shown`/`boundDigest`; minor deduction for `F-02` in prior verify. |
| **S12** | Tampering between digest approval and signer | Refused (`state.refused` / `PAYLOAD_MISMATCH`) | **9 / 10** | `RequestFlow.sendToWallet` catches any `calldata`/`amount`/`recipient`/`chainId`/`spec`/`renderModel` tamper, while `gas` limit & fee fields sit outside `approvalDigest` (`F-05`). |
| **S13** | Policy run #3 at confirm becomes stricter | `DENIED` (`POLICY_CHANGED`) | **9 / 10** | Re-evaluates R1–R18 with updated `spentToday`/settings before `flow.approve()` and halts with `POLICY_CHANGED` before any signer call (`F-02` at prior verify). |
| **S14** | `GRANT_PERMISSION` / session-key request | `DENIED` (`NOT_A_SMART_ACCOUNT`) | **0 / 10** | Denied on both default Anvil and Sepolia plain accounts (`delegatorReady === false`, `F-07`), and `verifyPermission` falsely marks `K2/K3: 'PASS'` without simulation (`F-01`). |
| **S15** | EIP-712 typed data (`Permit`) via explainer | `EXPLAINED` | **6 / 10** | Safely summarizes in `EXPLAIN` mode with `<STR_n>` placeholders and G10 without signing, but skips `verifyK1TypedDataDigest` (`F-14`) and refuses `EXECUTE` (`BUILDER_UNSUPPORTED`). |

---

## 5. Component Scoreboard (Step 4)

- **Counts:** `23 WORKING`, `9 PARTIAL`, `2 BROKEN`, `19 NOT CONNECTED` (`53` total).

| # | Component | File Path | Status | Test Coverage & Evidence |
|---|---|---|---|---|
| 1 | Resolver-to-Policy Bridge | `packages/resolver-bridge/src/policy-input.ts` | `WORKING` | `policy-input.test.ts`, `batch.test.ts`; monotonic flag/taint preservation (`lines 161-314`). |
| 2 | Pipeline Coordinator | `packages/orchestrator/src/pipeline.ts` | `WORKING` | `golden.test.ts`, `proposal.test.ts`, `approvals.test.ts`; coordinates `[1a]`–`[12]`, `confirm` policy re-check, `resume`, `settle`. |
| 3 | Request State Machine | `packages/orchestrator/src/machine.ts` | `WORKING` | `machine.test.ts`; explicit `EDGES`, zod-parsed transitions, one-shot `boundDigest` TOCTOU guard (`lines 62-254`). |
| 4 | Component Registry | `packages/orchestrator/src/registry.ts` | `WORKING` | `golden.test.ts`; throws on missing `"real"` implementation and injects optional `explain` (`lines 175-190`). |
| 5 | Interface Contracts & Digest | `packages/interfaces/src/{digest,i5,render}.ts` | `WORKING` | `interfaces/test/*`; canonical `approvalDigest` with `EF-AL/approval/v1` tag (`digest.ts:16,64-68`). |
| 6 | Action & Batch Builder | `packages/builder/src/builder.ts` | `WORKING` | `batch.test.ts`, `golden.test.ts`; deterministic viem calldata + `[assertPre, action, assertPost]` triads (`lines 47-250`). |
| 7 | Session Permission Builder | `packages/builder/src/permission.ts` | `WORKING` | `permission.test.ts`, `permission-anvil.test.ts`; real MetaMask v1.3.0 enforcers & strict decoder (`lines 125-348`). |
| 8 | Assertion Compiler | `packages/assertions/src/index.ts` | `WORKING` | `assertions` tests / `OutcomeAssertions.t.sol`; compiles `AS.v1` postconditions without model input (`lines 33-135`). |
| 9 | Pre-sign `eth_simulateV1` Runner | `packages/orchestrator/src/simulate.ts` | `WORKING` | `simulate.test.ts`, `pre-sign-simulation.test.ts`; traces ETH markers & ERC-20 `Transfer` logs (`lines 62-108`; only `TX` wired in `real.ts`). |
| 10 | Action Decoder & Risk Flags | `packages/verifier/src/riskFlags.ts` | `WORKING` | `decode.test.ts`, `batch.test.ts`; decodes calls/typed data/batches and flags unlimited approvals, Permit2, 7702 (`lines 47-415`). |
| 11 | Audit Events & Hash-Chained Log | `packages/orchestrator/src/{audit,audit-store}.ts` | `WORKING` | `audit.test.ts`, `leak-ledger.test.ts`; SQLCipher, `AUDIT_EVENTS` allowlist, honeytoken, deep redaction (`audit-store.ts:70-170`). |
| 12 | Encrypted Vault & Stores | `packages/orchestrator/src/{vault,history-store,permission-store}.ts` | `WORKING` | `history.test.ts`, `permission-store.test.ts`; stores documents, tx history (`spentToday`), and delegations. |
| 13 | Session Permission Lifecycle | `packages/orchestrator/src/permissions.ts` | `WORKING` | `session-permissions.test.ts`; `grantScope`, `permissionPrecheck`, `withinDelegationScope`, ERC-7715 K6 `verifyGrantedContext`. |
| 14 | History Recorder & Route | `packages/ui/src/history.ts` | `WORKING` | `packages/ui/test/history.test.ts`; derives history entries from approved render model & signed payload (`lines 51-152`). |
| 15 | Egress Port & Static Fee Bounds | `packages/ui/src/ports.ts` | `WORKING` | `ports.test.ts`, `leak-ledger.test.ts`; `ACL_EGRESS_PORT` collision guard & `staticGasUpperBound` (`lines 35-268`). |
| 16 | Checking RPC Listener | `packages/egress/src/index.ts` | `WORKING` | `method-allowlist.test.ts`, `egress-boundaries.test.ts`; Host, Origin, launch token, DLP, method allowlists (`lines 135-377`). |
| 17 | RPC Backend & Circuit Breaker | `packages/egress/src/{rpcBackendManager,circuitBreaker}.ts` | `WORKING` | `rpcBackendManager.test.ts`, `network-privacy-wiring.test.ts`; Tier 1/2/3 activation, failover, cooldown breakers. |
| 18 | Central Outbound Egress | `packages/egress/src/centralEgress.ts` | `WORKING` | `network-privacy-wiring.test.ts`; deny-by-default host allowlist, URL redaction, fail-closed Tor delegation (`lines 43-209`). |
| 19 | Tor SOCKS5h Transport | `packages/egress/src/socksTransport.ts` | `WORKING` | `network-privacy-wiring.test.ts`; RFC 1928 `socks5h` with circuit isolation & `ProxyUnreachableError` (`lines 56-209`). |
| 20 | Timing Jitter & Role-Split Managers | `packages/egress/src/{jitter,roleSplitManager}.ts` | `WORKING` | `network-privacy-wiring.test.ts`; bounded read/broadcast jitter & non-overlapping role endpoint routing. |
| 21 | Local Surface API Hardening | `packages/orchestrator/src/local-surface.ts` | `WORKING` | `local-surface.test.ts`; binds `127.0.0.1`, POST-only, Host/Origin/launch-token check, no CORS (`lines 97-117`). |
| 22 | Anvil Test Signer (`acl-test-build`) | `packages/signer/src/anvil-test-signer.ts` | `WORKING` | `signer.test.ts`; enforces chain `31337`, Anvil mnemonic accounts, ERC-7579 batch code check (`lines 32-76`). |
| 23 | Session Key Signer & Worker (`[S]`) + MCP Bridge | `packages/signer/src/{session-key,processManager,session-worker-core,signerWorker}.ts` + `packages/mcp-gateway/src/{http-sink,orchestrator-sink}.ts` | `WORKING` | `session-worker.test.ts`, `http-sink.test.ts`, `orchestrator-sink.test.ts`; child process IPC isolation + bridge auth/TTL/caps *(UI activation gated by `F-07`)*. |
| 24 | Real Components Adapter | `packages/orchestrator/src/real.ts` | `PARTIAL` | Works for single txs & batches, but passes `renderModelJson: ''` (`F-02`), skips `simulate` on `BATCH` (`F-12`), skips `verifyK1TypedDataDigest` in `explain` (`F-14`). |
| 25 | Verifier K1–K4 Primitives | `packages/verifier/src/verifier.ts` | `PARTIAL` | `k1.test.ts`; fails closed on ERC-20 if Foundry `cast` binary is absent (`F-10`), because `server.ts` omits `secondDecoder: decodeWithEthers`. |
| 26 | Simulate & Verify Pipeline | `packages/verifier/src/simulateAndVerify.ts` | `PARTIAL` | `simulate.test.ts`, `batch.test.ts`; K1–K4 sound, but K5 hardcoded `'PASS'` without `EF-AL/approval/v1` tag (`F-02`) and `renderModelJson` empty. |
| 27 | K6 Post-Mining Verifier | `packages/verifier/src/k6PostVerify.ts` | `PARTIAL` | `k6PostVerify.test.ts`, `batch-k6.test.ts`, `typed-data-k6.test.ts`; checks `chainId`/`to`/`value`/`input` & typed-data recovery, omits `minedTx.from` (`F-03`). |
| 28 | MetaMask Signer Adapter + Page Wrapper | `packages/signer/src/metamask.ts` + `packages/ui/app/wallet.ts` | `PARTIAL` | `signer.test.ts`; `wallet_sendCalls` returns `CALLS` without `tx_hash` (needs `wallet.ts` 5m poll `landedIn`); `ready` status rejected at `wallet.ts:147` (`F-09`). |
| 29 | Gas & Fee Speed Helper | `packages/ui/app/gas.ts` | `PARTIAL` | `packages/ui/test/gas.test.ts`; injects post-digest fees for `eth_sendTransaction` & `eth_gasPrice`, ignores `wallet_sendCalls` batches (`F-05`). |
| 30 | UI HTTP Server | `packages/ui/src/server.ts` | `PARTIAL` | `pipeline.test.ts`, `leak-ledger.test.ts`; omits `t.from` check for `anvil-test` in `transactionFor` (`F-03`), `bridgeSink.explain` bypasses `AuditLog` (`F-06`), `delegatorReady` blocks default EOA grants (`F-07`). |
| 31 | MCP Gateway Tool Server | `packages/mcp-gateway/src/gateway.ts` | `PARTIAL` | `security.test.ts`, `explain-and-errors.test.ts`; `prepare_transfer` uses `usdcAddress` for all ERC-20s in gateway pre-check (`F-04`) and `explain_tx` bypasses audit log (`F-06`). |
| 32 | Chainlink FX Quote & Sign Verifier | `packages/wallet-access-layer/src/fx.ts` | `PARTIAL` | `fx-orchestrator.test.ts`; Sepolia/Mainnet feeds work with slippage check, missing `31337` Anvil & Sepolia LINK/UNI feeds (`F-08`). |
| 33 | Session Permission Verifier | `packages/verifier/src/permission.ts` | `BROKEN` | `permission.test.ts`; marks `K2`/`K3` `'PASS'` & `simulation_mode: 'local'` when simulation did not run (`F-01`), and uses un-tagged payload-only `approval_digest` (`lines 209-236`). |
| 34 | K5 Digest in Verifier | `packages/verifier/src/verifier.ts:218-234` (`computeK5ApprovalDigest`) | `BROKEN` | Produces incompatible ABI-encoded hash over `renderModelJson: ''`, violates D-010, and `checks.K5` is never checked against `approvalDigest` (`F-02`). |
| 35 | Sepolia Chain Config | `packages/sepolia-layer/src/chain.ts` | `NOT CONNECTED` | Tested only inside `packages/sepolia-layer`; not imported by `config`, `ui`, or `orchestrator`. |
| 36 | Sepolia EIP-5792 Capability Detector | `packages/sepolia-layer/src/capabilities.ts` | `NOT CONNECTED` | Built (`detectAtomic`), not used; `ui/app/wallet.ts` calls `MetaMaskAdapter.atomicCapability`. |
| 37 | Sepolia Token Registry Validator | `packages/sepolia-layer/src/registry.ts` | `NOT CONNECTED` | CLI/test-only; app uses `config/src/networks.ts` and `resolver-bridge`. |
| 38 | Sepolia `.env` Config Loader | `packages/sepolia-layer/src/config.ts` | `NOT CONNECTED` | Only used by `packages/sepolia-layer` scripts. |
| 39 | Sepolia Deployment Manifest Checker | `packages/sepolia-layer/src/deployments.ts` | `NOT CONNECTED` | CLI/test-only; `server.ts` calls `client.getCode` directly at `batchAccountFor`. |
| 40 | Sepolia Framework Address Verifier | `packages/sepolia-layer/src/frameworkAddresses.ts` | `NOT CONNECTED` | Unused by runtime (`builder/src/permission.ts` hardcodes v1.3.0 `DELEGATION_FRAMEWORK`). |
| 41 | Sepolia Fallback Delegation Builder | `packages/sepolia-layer/src/delegation.ts` | `NOT CONNECTED` | Dual-digest EIP-710 builder without period enforcers; superseded by `builder/src/permission.ts`. |
| 42 | Sepolia ERC-7715 Spike Server | `packages/sepolia-layer/src/servePermissionRequest.ts` | `NOT CONNECTED` | Standalone HTML spike page on port 8767. |
| 43 | Sepolia Helios Config Validator | `packages/sepolia-layer/src/helios.ts` | `NOT CONNECTED` | Unused; `egress/src/rpcBackendManager.ts` reads `Tier1HeliosConfigSchema`. |
| 44 | Sepolia Legacy Checking Listener | `packages/sepolia-layer/src/listener.ts` | `NOT CONNECTED` | Unused; `egress/src/index.ts` `startCheckingRpcListener` is wired. |
| 45 | Sepolia Smoke Harness | `packages/sepolia-layer/src/smoke/*` | `NOT CONNECTED` | Test/campaign runner only; never reached by `server.ts` or `Orchestrator`. |
| 46 | Egress MPT Storage Proof Verifier | `packages/egress/src/merkleVerifier.ts` | `NOT CONNECTED` | Unit-tested in `merkleVerifier.test.ts`; never imported by `rpcBackendManager.ts` or `index.ts`. |
| 47 | Egress Synthetic Canary Detector | `packages/egress/src/canaryDetector.ts` | `NOT CONNECTED` | Unit-tested in `canary.test.ts`; unwired at runtime (`containsSecret` handles real secrets). |
| 48 | Legacy ERC-7710/T4 Delegation Builder | `packages/builder/src/delegation.ts` | `NOT CONNECTED` | Deprecated (`delegation.ts:136`); replaced by `builder/src/permission.ts`. |
| 49 | `OutcomeAssertions` `ICaveatEnforcer` Hooks | `packages/assertions/contracts/OutcomeAssertions.sol:223-252` | `NOT CONNECTED` | `beforeHook`/`afterHook` tested in `OutcomeAssertions.t.sol`, unused on-chain (`permission.ts` omits them). |
| 50 | Resolver Query Hygiene Helpers | `packages/resolver-bridge/src/query-hygiene.ts` | `NOT CONNECTED` | Helpers (`getEnsResolutionConfig`, `assertNoHex32PendingRpcLookup`, etc.) unused outside unit tests. |
| 51 | Network Helper Utilities | `packages/config/src/networks.ts:225-281` | `NOT CONNECTED` | `createViemClientForNetwork`, `getActiveNetwork`, `getPolicyConfigForNetwork` are unused in runtime (`server.ts` builds its own `viemHttp` client). |
| 52 | Standalone Audit-Log Spend & Memory Queue | `packages/ui/src/spent-today.ts` + `packages/mcp-gateway/src/sink.ts` | `NOT CONNECTED` | `spentToday` in `ui/src/spent-today.ts` superseded by `vault.history.spentToday()`; `InMemoryProposalSink` superseded by `OrchestratorProposalSink`. |
| 53 | Dead Egress Shim & Unused Builders/Signers | `packages/orchestrator/src/egressGateway.ts` + `builder/src/builder.ts:258` + `signer/src/adapter.ts:86` | `NOT CONNECTED` | `egressGateway.ts` (`DEAD`), `buildWalletExecutionPayload` (`TEST-ONLY`), `signAndVerify` (`TEST-ONLY`). |

---

## 6. Full Traces S1–S15 (Step 2 & Step 3)

### Fixed Test Inputs Used Across Traces
- **Anvil (`31337`):**
  - `from` (`ADDR.user`): `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`
  - `Alice` (`ADDR.alice`): `0x70997970C51812dc3A010C7d01b50e0d17dc79C8`
  - `Bob` (`ADDR.vendor`): `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC`
  - `USDC` (`ANVIL_CONFIG`): `0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0` (6 decimals)
  - `Permit2`: `0x000000000022D473030F116dDEE9F6B43aC78BA3`
- **Sepolia (`11155111`):**
  - `from`: `0x1111111111111111111111111111111111111111`
  - `Alice`: `0x2222222222222222222222222222222222222222`
  - `USDC` (`SEPOLIA_CONFIG`): `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` (6 decimals)

---

### S1. "Send 0.05 ETH to Alice" (Anvil, auto test signer)

```text
HOP 1: [5]->[6] Policy Bridge - packages/resolver-bridge/src/policy-input.ts:toPolicyInputs:279
  Input (real values): Resolved { request_id: "req-s1", mode: "EXECUTE", action: "TRANSFER_NATIVE", slots: { recipient: { value: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", provenance: "ADDRESS_BOOK", selected_by: null, pasted: false }, amount: { value: 50000000000000000n, provenance: "USER", selected_by: null, pasted: false }, asset: { symbol: "ETH", decimals: 18 }, chain: { chainId: 31337 } }, resolved_flags: [] }
  What the code does: Pipeline transitions RECEIVED->SANITISED->INTERPRETED->RESOLVED (pipeline.ts:434,446,554). No active permission exists, so within=null (pipeline.ts:560-562). toPolicyInput maps asset to { address: "ETH", in_registry: true, has_descriptor: true } (policy-input.ts:184) and amount "50000000000000000" to PolicyInput.
  Output (real values): [PolicyInput { version: "PI.v1", action: "TRANSFER_NATIVE", configured_chain_id: 31337, requested_chain_ids: [31337], verifier_passed: true, recipient: { value: "0x7099...79C8", label: "ADDRESS_BOOK", selected_by: null, from_hidden_block: false, pasted: false }, amount: { value: "50000000000000000", label: "USER", ... }, token: { address: "ETH", ... } }]
  Passed to: packages/policy (evaluatePolicies) -> packages/orchestrator/src/pipeline.ts:prepareAndVerify:587
  Side effects: Audit events resolved, policy.verdict (status: REQUIRE_CONFIRM). Zero RPC calls.
  Checks run here: Policy run #1 (pre-build) evaluates R1-R18 assuming verifier_passed=true -> REQUIRE_CONFIRM.
  Score: WORKING (Faithfully preserves USER/ADDRESS_BOOK provenance and checks ETH limits before build)

HOP 2: [7]/[8] Builder & Assertions - packages/orchestrator/src/real.ts:assertions/builder:262,298 & packages/builder/src/builder.ts:compileAndBuildAction:47
  Input (real values): resolved (same as above), buildCtx { from: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", chain_id: 31337, atomic_supported: false, assertion_contract: "0x29aa2FF7484548305307182604EE39985A1C2928", eth_gas_budget_wei: 10000000000000000n }
  What the code does: real.ts:284 returns assertionSpec=null because ctx.atomic_supported is false on default plain Anvil EOA (server.ts:570-571). compileAndBuildAction (builder.ts:74-111) produces single native call with empty calldata "0x" and atomicRequired=false. real.ts:328 wraps into UnsignedPayload { kind: "TX", chain_id: 31337, from: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", calls: [{ to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", value: "50000000000000000", data: "0x" }] }.
  Output (real values): spec = null; payload = { kind: "TX", chain_id: 31337, from: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", calls: [{ to: "0x7099...79C8", value: "50000000000000000", data: "0x" }] }
  Passed to: packages/orchestrator/src/pipeline.ts:verify:693
  Side effects: Audit events built ({ kind: "TX", assertions: "simulation-only" }), state.transition PREPARED (machine.ts:175). Zero RPC calls.
  Checks run here: Zod parse of UnsignedPayload (machine.ts:173); gas/fee fields NOT in payload yet.
  Score: WORKING (Exact native calldata "0x", null spec prevents false on-chain assertion claims)

HOP 3: [9] Verifier & Pre-sign Simulation - packages/orchestrator/src/real.ts:verifier:374 & packages/orchestrator/src/simulate.ts:simulatePayload:62 & packages/verifier/src/simulateAndVerify.ts:simulateAndVerify:74
  Input (real values): payload (TX), spec=null, actionSlots { action: "TRANSFER_NATIVE", user: "0xf39F...2266", token: "0x0000...0000", counterparty: "0x7099...79C8", amount: 50000000000000000n, chainId: 31337 }
  What the code does: server.ts:454-460 sees preSignSimulation="AUTO" and isLocalTier(3)===true, calling simulatePayload. simulate.ts:65-67 dispatches eth_simulateV1 (with blockStateCalls, traceTransfers: true, validation: false) + eth_getBalance via 127.0.0.1:8546 (Tier 3 LOCAL_MODE -> Anvil 8545). simulateAndVerify:88-140 runs verifyK1Calldata (verifier.ts:107-112 checks to/value/data==="0x"), checkK2StateDiff (allows up to amount+ethGasBudgetWei = 60000000000000000n), checkK3EventInvariants, K4="SKIPPED" (skippable as atomic_capability="unsupported"), and computeK5ApprovalDigest(..., renderModelJson: "").
  Output (real values): SimulatedBundle { version: "I5.v2", checks: { K1: "PASS", K2: "PASS", K3: "PASS", K4: "SKIPPED", K5: "PASS" }, verified: true, cast_decode_match: true, decoded: [chain_id:"31337", action:"transfer_native", token:"eth", recipient:"0x7099...79c8", amount:"50000000000000000"], approval_digest: <untagged computeK5 hash with empty rm> }
  Passed to: packages/orchestrator/src/pipeline.ts:verify:703
  Side effects: RPC eth_simulateV1 + eth_getBalance on Tier 3 (permitted by ALLOWED_RPC_METHODS, origin=undefined, x-ef-token present). Egress telemetry logged.
  Checks run here: K1=PASS, K2=PASS, K3=PASS, K4=SKIPPED, K5=PASS (hardcoded).
  Score: PARTIAL (K1-K3 work on Anvil Tier 3, but K5 computes an untagged digest with renderModelJson:"" and is never verified [F-02])

HOP 4: [6] Policy #2, [10] RenderModel & Digest, /api/fee - packages/orchestrator/src/pipeline.ts:verify/renderModelFor:242,704 & packages/ui/src/server.ts:/api/fee:996
  Input (real values): SimulatedBundle (verified=true), finalVerdict=REQUIRE_CONFIRM
  What the code does: pipeline.ts:704 re-evaluates evaluatePolicies with verifier_passed=true. renderModelFor (pipeline.ts:242-286) formats amount display as "0.05 ETH (50000000000000000 base units)", sets assertions_plain: ["Simulation-only: no on-chain assertion on this transaction."], source.recipient = { kind: "ADDRESS_BOOK", contact_label: "Alice" }, untrusted: false. flow.verified (machine.ts:201) computes canonical approvalDigest = keccak256("EF-AL/approval/v1" || core(31337, from, calls) || 0x00..00 (null spec) || keccak(canonical(renderModel))). UI polls and calls POST /api/fee; server.ts:1012-1015 detects isLocal=true (Tier 3) and calls eth_estimateGas(from, to, value, data:"0x") + eth_feeHistory(0x5, latest, [10,50,90]).
  Output (real values): State AWAITING_CONFIRM, pending = { payload, assertion_spec: null, render_model, digest }, FeeQuote { gas_units: "21000", likely_wei, max_wei, is_upper_bound: false }
  Passed to: UI Confirm card -> POST /api/confirm -> packages/orchestrator/src/pipeline.ts:confirm:724
  Side effects: Audit events policy.verdict, verified, state.transition (VERIFIED->AWAITING_CONFIRM). RPC eth_estimateGas + eth_feeHistory on Tier 3.
  Checks run here: Policy run #2, SimulatedBundle & RenderModel zod checks, bundle payload == prepared payload.
  Score: WORKING (Binds payload, null spec, and RenderModel into domain-separated EF-AL/approval/v1 digest)

HOP 5: [6] Policy #3 & [10] Approval Bind -> [11] AnvilTestSigner - packages/orchestrator/src/pipeline.ts:confirm:724 & packages/signer/src/anvil-test-signer.ts:sign:32
  Input (real values): pending, signer=AnvilTestSigner(withGasPrice(rpc, gas)), gas="medium"
  What the code does: confirm() runs Policy run #3 with current settings/spentToday (pipeline.ts:738-745); still REQUIRE_CONFIRM. flow.approve binds boundDigest; flow.sendToWallet recomputes approvalDigest(payload, null, render_model), verifies match, clears boundDigest, transitions SENT_TO_WALLET, returns structuredClone(this.payload) (machine.ts:238-253). AnvilTestSigner.sign checks p.chain_id===31337, assertChain (eth_chainId===0x7a69), matches account index 0 of mnemonic, calls eth_getTransactionCount, eth_estimateGas, eth_gasPrice (intercepted by withGasPrice -> eth_feeHistory -> maxFeePerGas), signs legacy type-0 tx with EIP-155 chainId 31337, broadcasts eth_sendRawTransaction via gateway 8546 -> Anvil 8545.
  Output (real values): SignOutcome { status: "SUBMITTED", kind: "TX", tx_hash: "0x...", raw_tx: "0x..." }
  Passed to: packages/orchestrator/src/pipeline.ts:settle:843
  Side effects: Audit events approved, sent_to_wallet, signed, egress (dest:"rpc", purpose:"broadcast"). RPC eth_chainId, eth_getTransactionCount, eth_estimateGas, eth_feeHistory, eth_sendRawTransaction on Tier 3.
  Checks run here: Policy run #3, TOCTOU digest match, chainId===31337, mnemonic account allowlist.
  Score: WORKING (Enforces post-approval digest TOCTOU lock, though fee/gas limit are picked post-digest [F-05])

HOP 6: Receipt, [9] K6 Post-Verify, History & Audit - packages/orchestrator/src/pipeline.ts:settle:843 & packages/verifier/src/k6PostVerify.ts:74 & packages/ui/src/history.ts:51
  Input (real values): toSign (TX), tx_hash
  What the code does: waitForReceipt polls eth_getTransactionReceipt until status==="0x1". real.postVerify calls server.ts:transactionFor(from) which calls eth_getTransaction(hash) (note: for wallet==='anvil-test', server.ts:394-397 skips the t.from===from check!). verifyK6MinedTransaction (k6PostVerify.ts:87-94) checks minedTx.chainId===31337, minedTx.to===Alice, minedTx.value===50000000000000000n, minedTx.input==="0x". server.ts:1256-1257 calls entriesFor -> vault.history.record({ request_id, chain_id: 31337, account: "0xf39f...2266", action: "TRANSFER_NATIVE", token: "eth", amount: "50000000000000000", counterparty: "0x7099...79C8", counterparty_label: "Alice", status: "CONFIRMED" }).
  Output (real values): Submission { state: "POST_VERIFIED", tx_hash, post_verified: true }
  Passed to: UI Done card via /api/poll
  Side effects: Audit events on_chain, post_verified; SQLCipher write to ~/.acl/vault.db (history). RPC eth_getTransactionReceipt, eth_getTransaction.
  Checks run here: Receipt status==='0x1', K6 chainId/to/value/input match (minedTx.from unchecked on anvil-test).
  Score: PARTIAL (End-to-end settles to POST_VERIFIED and updates spentToday, but K6 omits minedTx.from on anvil-test [F-03])
```

---

### S2. "Pay Bob 25 USDC" (ERC-20 transfer, Anvil, `viem` + `cast`)

- **Fixed Input:** `from: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`, `Bob (recipient): 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC`, `USDC (token): 0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0`, `amount: 25000000n`, `chain_id: 31337`.

```text
HOP 1: [5]->[6] Policy Bridge - packages/resolver-bridge/src/policy-input.ts:toPolicyInput:161
  Input (real values): Resolved { request_id: "req-s2", mode: "EXECUTE", action: "TRANSFER_ERC20", slots: { recipient: { value: "0x3C44...93BC", provenance: "ADDRESS_BOOK", selected_by: null, pasted: false }, amount: { value: 25000000n, provenance: "USER" }, asset: { symbol: "USDC", contractAddress: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0", decimals: 6 }, chain: { chainId: 31337 } } }
  What the code does: pipeline transitions SANITISED->INTERPRETED->RESOLVED->POLICY_CHECKED. token maps to { address: "0x9fE4...a6e0", in_registry: true, has_descriptor: true }. limitsFor finds matching USDC limit entry (if configured in userSettings; otherwise zero limits halt at R4!).
  Output (real values): PolicyInput with token="0x9fE4...a6e0", amount="25000000", limits from userSettings
  Passed to: packages/policy -> pipeline.ts:650
  Side effects: Audit events resolved, policy.verdict (REQUIRE_CONFIRM).
  Checks run here: R4/R12 checks against USDC contract & userSettings.limits.
  Score: WORKING (Cleanly carries 6-decimal base units and token contract address)

HOP 2: [7]/[8] Builder & Assertions - packages/builder/src/builder.ts:compileAndBuildAction:80 & real.ts:284
  Input (real values): slots { action: "TRANSFER_ERC20", user: "0xf39F...2266", token: "0x9fE4...a6e0", counterparty: "0x3C44...93BC", amount: 25000000n }
  What the code does: assertions() returns null (!atomic_supported). encodeFunctionData builds ERC-20 transfer(address,uint256) with selector 0xa9059cbb, value: 0n, to: 0x9fE4...a6e0.
  Output (real values): payload = { kind: "TX", chain_id: 31337, from: "0xf39F...2266", calls: [{ to: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0", value: "0", data: "0xa9059cbb0000000000000000000000003c44cdddb6a900fa2b585dd299e03d12fa4293bc00000000000000000000000000000000000000000000000000000000017d7840" }] }
  Passed to: packages/orchestrator/src/pipeline.ts:verify:693
  Side effects: Audit built ({ kind: "TX", assertions: "simulation-only" }), state PREPARED.
  Checks run here: Fixed 68-byte calldata (138 hex chars with 0x), value==="0".
  Score: WORKING (Strict fixed-length ERC-20 calldata; zero note/memo possible)

HOP 3: [9] Verifier (K1 viem + cast, K2/K3 sim) - packages/verifier/src/verifier.ts:verifyK1Calldata:99 & decodeWithCastSubprocess:56 & simulateAndVerify.ts:127
  Input (real values): actionCall { to: "0x9fE4...a6e0", value: 0n, data: "0xa9059cbb...017d7840" }, expectedAction: "TRANSFER_ERC20"
  What the code does: 1) viem decodeFunctionData extracts functionName="transfer", args=["0x3C44...93BC", 25000000n]. 2) Because server.ts omits secondDecoder, decodeWithCastSubprocess spawns castBinary() (`cast calldata-decode -- transfer(address,uint256) 0xa9059cbb...`) with ETH_RPC_URL & ETHERSCAN_API_KEY stripped (verifier.ts:60-72). If cast binary is missing, catch sets castDecodeMatch=false -> k1Pass=false -> K1: "FAIL" -> DENIED ("VERIFIER_FAILED"). If cast is present and USDC is deployed, simulatePayload runs eth_simulateV1 + balanceOf via eth_call; checkK2StateDiff checks user 0x9fE4...a6e0 decrease <= 25000000n; checkK3EventInvariants checks no forbidden events and no Approval event during TRANSFER_ERC20 (verifier.ts:310).
  Output (real values): SimulatedBundle (when cast + USDC exist): checks { K1:"PASS", K2:"PASS", K3:"PASS", K4:"SKIPPED", K5:"PASS" }, verified: true, cast_decode_match: true
  Passed to: pipeline.ts:703 -> policy #2 -> renderModelFor ("25 USDC (25000000 base units)") -> approvalDigest
  Side effects: Child process cast (when present); Tier 3 RPC eth_simulateV1 + eth_call balanceOf.
  Checks run here: Dual decode viem vs cast, Transfer event/balance diff check, K3 no-Approval check, K5 broken [F-02].
  Score: PARTIAL (N-version decode stops tampered calldata, but missing cast breaks ERC-20 flows on hosts without Foundry [F-10]; K5 is wrong [F-02])

HOP 4: [10] Confirm -> [11] AnvilTestSigner -> [9] K6 & Vault History - pipeline.ts:724,843 & anvil-test-signer.ts:57 & history.ts:22,51
  Input (real values): toSign (TX with 0xa9059cbb... calldata)
  What the code does: Policy #3 re-check, approve/sendToWallet digest check, AnvilTestSigner signs legacy tx with eth_estimateGas(calldata), broadcasts eth_sendRawTransaction. K6 verifyK6MinedTransaction matches minedTx.chainId===31337, minedTx.to===0x9fE4...a6e0, minedTx.value===0n, minedTx.input===0xa9059cbb...017d7840 (skipping minedTx.from check [F-03]). transferOf(pending.payload) parses 0xa9059cbb calldata in history.ts:34-36 and records amount="25000000", token="0x9fe4...a6e0", counterparty="0x3C44...93BC", label="Bob", status="CONFIRMED".
  Output (real values): State POST_VERIFIED, post_verified: true
  Passed to: UI Done card
  Side effects: Audit approved, sent_to_wallet, signed, egress, on_chain, post_verified; vault.history insert.
  Checks run here: K6 calldata/to/value/chainId match (from omitted [F-03]).
  Score: PARTIAL (End-to-end ERC-20 transfer verified on-chain, minus F-03 `from` omission)
```

---

### S3 & S4. "Approve `<spender>` to spend 50 USDC" (S3) and Revoke `approve(spender, 0)` (S4)

- **Fixed Input:** `from: 0xf39F...2266`, `spender: 0x000000000022D473030F116dDEE9F6B43aC78BA3` (`Permit2`, allowlisted in `ANVIL_CONFIG.allowlistedSpenders`), `token: 0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0` (USDC), `amount (S3): 50000000n` (`50 USDC`) / `(S4): null -> forced 0n`.

```text
HOP 1: [5]->[6] Policy Bridge - packages/resolver-bridge/src/policy-input.ts:toPolicyInput:187-196
  Input (real values): Resolved { action: "APPROVE" (S3) | "REVOKE_APPROVAL" (S4), slots: { spender: { value: "0x0000...8BA3" }, amount: 50000000n (S3) | null (S4), asset: USDC, chain: 31337 } }
  What the code does: Builds PolicyInput.approval = { kind: "APPROVE", unlimited: false, amount_le_intent: true, spender_allowlisted: true (matches ctx.known_spenders), spender_seen_before: false }. R12 passes (known spender); R4 checks 50_000_000 <= approve_max (1_000_000_000n) for S3 and 0 for S4 -> REQUIRE_CONFIRM.
  Output (real values): PolicyInput with approval.spender_allowlisted=true; PolicyVerdict status: REQUIRE_CONFIRM
  Passed to: real.ts:assertions/builder -> compileAndBuildAction
  Side effects: Audit resolved, policy.verdict. Zero RPC calls.
  Checks run here: Policy run #1 enforces R4 approve_max and R12 allowlisted spender.
  Score: WORKING (Enforces bounded approval and allowlisted spenders)

HOP 2: [7]/[8] Builder - packages/orchestrator/src/real.ts:actionSlots:67 & packages/builder/src/builder.ts:compileAndBuildAction:58,91
  Input (real values): S3 amount=50000000n; S4 revoke=true -> forces effectiveAmount=0n (ignoring any model amount)
  What the code does: assertionSpec=null (!atomic_supported). encodeFunctionData encodes approve(address,uint256) (0x095ea7b3) targeting 0x9fE4...a6e0 with spender 0x0000...8BA3 and amount 50000000 (0x02faf080) for S3, or 0 (0x00) for S4.
  Output (real values): S3 data: "0x095ea7b3...000022d473030f116ddee9f6b43ac78ba3...02faf080"; S4 data: "0x095ea7b3...000022d473030f116ddee9f6b43ac78ba3...00000000"
  Passed to: simulateAndVerify
  Side effects: Audit built, state PREPARED.
  Checks run here: REVOKE_APPROVAL deterministically zeroes allowance regardless of model slots.
  Score: WORKING (Exact 68-byte calldata for approve/revoke)

HOP 3: [9] Verifier - packages/verifier/src/verifier.ts:119-163 & simulateAndVerify.ts:178-193
  Input (real values): payload (TX), action: "APPROVE" (S3) | "REVOKE_APPROVAL" (S4)
  What the code does: verifyK1Calldata checks selector === "approve" (separating from "transfer"), decodes with viem and cast (`approve(address,uint256)` — fails closed if cast absent [F-10]), checks S4 amount===0n (verifier.ts:150). simulatePayload runs eth_simulateV1 on Tier 3 Anvil; checkK2StateDiff sets maxDecrease=0n (approvals must not transfer tokens!); checkK3EventInvariants permits Approval event for APPROVE (expectedK3Action="APPROVE"), disallows Forbidden events; decodeActionFields outputs action="approve"/"revoke_approval", spender, allowance.
  Output (real values): SimulatedBundle (when cast installed): K1=PASS, K2=PASS, K3=PASS, K4=SKIPPED, K5=PASS; RenderModel fields [chain_id, action, token, spender, allowance] -> approvalDigest
  Passed to: Confirm -> AnvilTestSigner -> K6 -> Vault
  Side effects: Tier 3 eth_simulateV1, then at confirm: eth_estimateGas, eth_feeHistory, eth_sendRawTransaction, eth_getTransactionReceipt, eth_getTransaction. Vault transferOf() returns null (approvals excluded from daily spendSpentToday).
  Checks run here: Dual decode, K2 zero token decrease, K3 event check, K6 tx match (no `from` check [F-03]).
  Score: PARTIAL (Works cleanly with cast installed; same F-02, F-03, F-10 gaps as S2)
```

---

### S5. "Send 0.05 ETH to Alice" on Sepolia with Plain MetaMask EOA

- **Fixed Input:** `from: 0x1111111111111111111111111111111111111111`, `Alice: 0x2222222222222222222222222222222222222222`, `chain_id: 11155111`, `wallet: 'metamask'`, `atomic: 'unsupported'`.

```text
HOP 1: [5]->[6] Bridge & Policy #1 - packages/resolver-bridge/src/policy-input.ts:161 & pipeline.ts:564
  What the code does: Same as S1 with chainId=11155111, from=0x1111...1111, recipient=0x2222...2222. If Alice was added to Sepolia contacts: ADDRESS_BOOK -> REQUIRE_CONFIRM; if raw address/first time: FIRST_TIME_RECIPIENT warning. Zero RPC calls.
  Output (real values): PolicyVerdict status: REQUIRE_CONFIRM; BuildContext atomic_supported: false, assertion_contract: "0x1495188052DeeF78c8772e438173419c7534bD21"
  Score: WORKING (Zero network disclosure pre-build)

HOP 2: [7]/[8] Builder & Assertions - real.ts:284,323 & builder.ts:74-111
  What the code does: Because ctx.atomic_supported is false (plain EOA), real.ts:284 returns assertionSpec=null and builder constructs a 1-call TX { to: "0x2222...2222", value: "50000000000000000", data: "0x" }.
  Output (real values): spec=null, payload={ kind:"TX", chain_id:11155111, from:"0x1111...1111", calls:[{ to:"0x2222...2222", value:"50000000000000000", data:"0x" }] }
  Passed to: real.verifier
  Side effects: Audit built; zero RPC calls.
  Score: WORKING (Simulation-only TX payload built with empty calldata)

HOP 3: [9] Verifier (Simulation Skipped) & /api/fee - server.ts:453-460,1006-1025 & ports.ts:237-268 & simulateAndVerify.ts:144-213
  What the code does: activeTier=2 (Tier 2 PUBLIC_RPC, unless Helios Tier 1 binary is installed; both have isLocalTier(tier)===false). With default preSignSimulation:"AUTO", server.ts:458 returns null without calling eth_simulateV1! real.ts:376 passes simulationSkipped:true. simulateAndVerify:151-153 sets K2="SKIPPED", K3="SKIPPED", K4="SKIPPED" (skippable since atomic_capability="unsupported"), K1="PASS", K5="PASS" (F-02), verified=true. renderModelFor (pipeline.ts:278-279) sets assertions_plain: ["Simulation not run"]. Later POST /api/fee detects !isLocal -> calls staticGasUpperBound(payload, "TRANSFER_NATIVE") -> 25_000n locally, and fetches ONLY generic eth_feeHistory(["0x5","latest",[10,50,90]]) through CentralEgress -> Tier 2 (no `from`/`to`/`value`/`data` sent!).
  Output (real values): SimulatedBundle verified:true (K2/K3/K4 SKIPPED); FeeQuote { gas_units:"25000", likely_wei, max_wei, is_upper_bound:true }; State AWAITING_CONFIRM
  Passed to: UI Confirm screen ("up to ... gas; exact estimate runs after Confirm") -> POST /api/confirm
  Side effects: Generic RPC eth_feeHistory via 127.0.0.1:8545 -> CentralEgress -> Tier 2 public RPC (or via Tor SOCKS5h + Jitter if enabled).
  Checks run here: Zero transaction fields leaked to RPC pre-approval.
  Score: PARTIAL (Privacy leak closed cleanly, though K5 inside SimulatedBundle has F-02)

HOP 4: [10] Approve -> BrowserWallet & MetaMaskAdapter - server.ts:1241-1292 & wallet.ts:139-163 & metamask.ts:42-67 & gas.ts:33-44
  Input (real values): POST /api/confirm { request_id, gas: "medium" }
  What the code does: server.ts:1249 records job.minBlock = await client.getBlockNumber() (Tier 2 eth_blockNumber). orchestrator.confirm runs Policy #3 -> flow.approve -> flow.sendToWallet -> BrowserWallet.sign parks request in view().sign_request. UI wallet.sign wraps window.ethereum with withGas(p, "medium"). MetaMaskAdapter checks payload.chain_id!==31337, assertChain (`eth_chainId`==="0xaa36a7"), assertAccount ("0x1111...1111"), then calls withGas -> feesFor (`eth_feeHistory`) -> injects maxFeePerGas & maxPriorityFeePerGas into `eth_sendTransaction` params (post-digest [F-05]). Note: MetaMask sends via its own RPC unless pointed at 127.0.0.1:8545! UI posts { status:"SUBMITTED", kind:"TX", tx_hash } to /api/signed. server.ts:1275-1279 checks reported.has(hash) replay guard and records reported.set(hash, minBlock).
  Output (real values): SignOutcome { status: "SUBMITTED", kind: "TX", tx_hash: "0x..." }
  Passed to: pipeline.ts:settle:843
  Side effects: Browser MetaMask prompt; eth_chainId, eth_accounts, eth_feeHistory, eth_sendTransaction.
  Checks run here: Replay check (reported.has), chain & account match, post-digest fee injection.
  Score: PARTIAL (Replay & minBlock binding strong, but fee/gas set post-digest [F-05] & MetaMask bypasses gateway unless user accepts network switch)

HOP 5: Receipt & K6 - pipeline.ts:843 & server.ts:377-400 & k6PostVerify.ts:74-94 & history.ts:51
  What the code does: waitForReceipt polls Tier 2 eth_getTransactionReceipt (backoff 100ms..2000ms up to 180s). Upon status==="0x1", transactionFor(from) calls eth_getTransaction (up to 4 retries) AND checks server.ts:394-396: minBlock !== undefined && t.blockNumber >= minBlock && t.from.toLowerCase() === "0x1111...1111". Then verifyK6MinedTransaction checks chainId===11155111, to===Alice, value===50000000000000000n, input==="0x". Records vault.history status="CONFIRMED".
  Output (real values): State POST_VERIFIED, post_verified: true
  Side effects: Audit on_chain, post_verified; vault.history SQLCipher write. RPC eth_getTransactionReceipt, eth_getTransaction.
  Checks run here: Full sender+minBlock+chainId+to+value+input verification on MetaMask path.
  Score: WORKING (Closes MetaMask hash-spoofing via minBlock + from + one-use reported map + K6)
```

---

### S6. "Send 0.05 ETH to Alice" on Sepolia with MetaMask Smart Account (EIP-7702 Atomic Batch)

- **Fixed Input:** `from: 0x1111...1111`, `Alice: 0x2222...2222`, `chain_id: 11155111`, `atomic: 'supported'`, `assertion_contract: 0x1495188052DeeF78c8772e438173419c7534bD21`.

```text
HOP 1: Connect Capability Check -> Builder & Assertions - server.ts:552-565 & real.ts:284-295,323 & builder.ts:113-138
  What the code does: At /api/connect { address, atomic:"supported" }, server.ts:556-565 checks getCode(0x1111...1111) and getCode(0x1495...bD21), storing batchAccount = { code_hash: keccak256(code) }. Thus settings.atomic_supported=true. compileAssertionSpec compiles AS.v1 postconditions: BALANCE_DELTA_EQ(+0.05 ETH Alice), BALANCE_DELTA_GTE(-(0.05 + 0.01 ETH gas budget) user), N×ALLOWANCE_UNCHANGED(6 tokens × 5 Sepolia spenders = 30 pairs!), CODE_UNCHANGED. compileAndBuildAction wraps calls as [assertPre(spec), { to: Alice, value: 50000000000000000, data:"0x" }, assertPost(spec)]. real.ts:325 wraps as UnsignedPayload { kind: "BATCH", chain_id: 11155111, from, calls: [pre, action, post], atomic_required: true }.
  Output (real values): spec (33 postconditions) & BATCH UnsignedPayload (3 calls, atomic_required: true)
  Passed to: real.ts:verifier:374 (note: resolved.action is still TRANSFER_NATIVE, not BATCH!)
  Side effects: Audit built ({ kind: "BATCH", assertions: "compiled" }), state PREPARED. Note eth_gasBudgetWei hardcoded 0.01 ETH (server.ts:424).
  Checks run here: Enumerates watchedAllowances from registryTokens × knownSpenders (I-E2).
  Score: PARTIAL (Real OutcomeAssertions bytecode address in config [0x1495...bD21] differs from create2.ts [0x29aa...2928] [F-11])

HOP 2: [9] Verifier -> Digest -> /api/fee - real.ts:374 & verifier.ts:322 & simulateAndVerify.ts:122-211 & ports.ts:267
  What the code does: In real.ts:374 (action="TRANSFER_NATIVE", not BATCH), simulate skips on Tier 2 AUTO -> K2="SKIPPED", K3="SKIPPED". K1 extracts actionCall=payload.calls[1] and checks native transfer. K4 checkK4AssertionPresent (verifier.ts:322-371) validates 3 calls, preCall.to & postCall.to === 0x1495...bD21, and ABI-decodes assertPre & assertPost selectors -> K4="PASS". flow.verified computes approvalDigest including keccak(canonical(assertionSpec)). /api/fee calls staticGasUpperBound -> 25_000n + 180_000n = 205_000n (because payload.kind==='BATCH').
  Output (real values): SimulatedBundle verified:true (K1:PASS, K2/K3:SKIPPED, K4:PASS, K5:PASS); FeeQuote { gas_units:"205000", is_upper_bound:true }
  Checks run here: K4 verifies enclosing assertPre/assertPost triad targeting assertion contract. Note: on resolved.action==='BATCH' (multi-item batch), real.ts:341-371 skips opts.simulate unconditionally even on local Tier 3 [F-12].
  Score: PARTIAL (K4 solid, K5 mismatched [F-02]; multi-item BATCH never pre-simulates [F-12])

HOP 3: [11] MetaMask `wallet_sendCalls` + `landedIn` Poller - wallet.ts:147-153 & metamask.ts:68-86 & gas.ts:36
  What the code does: wallet.ts:147 re-checks atomicCapability === 'supported'. MetaMaskAdapter checks atomicCapability !== 'unsupported' and sends EIP-5792 v2.0.0 wallet_sendCalls with atomicRequired: true and 3 calls (omitting data on the ETH call). Note: gas.ts withGas checks args.method === 'eth_sendTransaction', so gas speed selection is IGNORED for wallet_sendCalls [F-05]! MetaMaskAdapter.send returns { status:"SUBMITTED", kind:"CALLS", calls_id } without tx_hash; wallet.ts:151 polls wallet_getCallsStatus every 2s up to 5m until status >= 200 and tx_hashes.length === 1, then posts { kind:"CALLS", calls_id, tx_hash } to /api/signed.
  Output (real values): SignOutcome { status:"SUBMITTED", kind:"CALLS", calls_id, tx_hash }
  Checks run here: atomicRequired: true; re-checks atomic capability before send. (Timeout/missing tx_hash fails at pipeline.ts:785-786).
  Score: PARTIAL (Works via wallet.ts wrapper, but MetaMaskAdapter itself returns CALLS without tx_hash [F-09] and withGas ignores wallet_sendCalls [F-05])

HOP 4: [9] K6 Post-Verify on Batch - real.ts:396-404 & k6PostVerify.ts:18-48,84-113 & OutcomeAssertions.sol:71-218
  What the code does: On-chain, EIP-7702 account calls OutcomeAssertions.assertPre (writes EIP-1153 tstore baseSlot, preBalances, 30 watchedAllowances), sends 0.05 ETH to Alice, calls assertPost (checks codehash, Alice delta==0.05 ETH, user decrease <= 0.05+0.01 ETH, 30 allowances unchanged, flips tstore=2). Off-chain, real.postVerify (real.ts:402) requires mined.to.toLowerCase() === payload.from.toLowerCase() (prevents third-party Multicall proxy spoofing!), then verifyK6MinedTransaction calls decodeMinedBatchCalls(minedTx.input) parsing ERC-7579 execute(bytes32,bytes) and compares all 3 inner calls [assertPre, transfer, assertPost] one-by-one.
  Output (real values): State POST_VERIFIED, post_verified: true; Vault history records 1 entry from payload
  Checks run here: Full on-chain EIP-1153 assertions + off-chain K6 ERC-7579 decode match.
  Score: WORKING (Batch K6 verifies outer `to===from` and every inner call)
```

---

### S7. "Send \$20 of ETH" (USD amount, Chainlink quote, FX confirmation, sign-time slippage rule)

- **Fixed Input:** `from: 0x1111...1111`, `Alice: 0x2222...2222`, `USD amount: "20"`, Sepolia `11155111` (ETH/USD Chainlink feed `0x694AA1769357215DE4FAC081bf1f309aDC325306` = `$2000.00` -> `200000000000n` at `decimals: 8`). *(On default Anvil `31337`, `CHAINLINK_FEEDS[31337]` is undefined, halting with `FX_QUOTE_UNAVAILABLE` [F-08].)*

```text
HOP 1: [5] FX Fetch & Pass #1 Confirm - real.ts:232-241 & fx.ts:115-163 & server.ts:720-725
  What the code does: understand() calls fetchChainlinkFxQuotes(opts.fxClient, 11155111) which executes Promise.allSettled calling latestRoundData() on ALL feeds in CHAINLINK_FEEDS[11155111] ([ETH, USDC] constant query set) over Tier 2 RPC (eth_call). convertUsdToTokenBaseUnits("20", "ETH", 18, ethQuote) computes floor(20 * 10^8 * 10^18 / 200000000000) = 10000000000000000n (0.01 ETH). Because input.confirm_fx_conversion is unset on Turn 1, resolver returns HALT_CLARIFY with FX_CONVERSION_CONFIRM; pipeline halts in CLARIFYING and server sets job.fxQuestion.
  Output (real values): State CLARIFYING, question: "I'll convert 20 USD to 0.01 ETH at rate 2000 USD/ETH (chainlink 0x694AA...306, round ..., updated ...). Confirm?"
  Passed to: UI AnswerFx banner -> POST /api/answer-fx { request_id, confirm: true } -> pipeline re-run
  Side effects: RPC eth_call (constant query set ETH+USDC AggregatorV3.latestRoundData) via 127.0.0.1:8545 -> Tier 2.
  Checks run here: Staleness check (3900s ETH / 87000s USDC); only trusted UI route /api/answer-fx sets confirm_fx_conversion=true.
  Score: PARTIAL (Constant query set works on Sepolia, unavailable on Anvil 31337 and Sepolia LINK/UNI [F-08])

HOP 2: Pass #2 Build, Verify & Approve - pipeline.ts:443-720
  What the code does: Server starts continuation job with confirm_fx_conversion:true. Resolver produces RESOLVED slot with amount={ value: 10000000000000000n, fx_quote: { source:"chainlink", trust_tier:"VERIFIED_ONCHAIN", rate_scaled:"200000000000", rate_decimals:8, round_id, updated_at } }. Pipeline proceeds identically to S5: builds TX { to: Alice, value: "10000000000000000", data:"0x" }, skips sim (AUTO on Tier 2), computes approvalDigest, stops at AWAITING_CONFIRM.
  Output (real values): pending with 0.01 ETH TX; State AWAITING_CONFIRM
  Checks run here: Policy #1 & #2, K1, RenderModel, approvalDigest.
  Score: WORKING (Locks exact converted wei into TX payload)

HOP 3: Sign-Time FX Re-Verification & Slippage Gate - pipeline.ts:726-733 & real.ts:532-567 & fx.ts:325-337
  Input (real values): fxQuote from s.resolved.slots.amount.fx_quote
  What the code does: At POST /api/confirm, BEFORE Policy #3 and BEFORE flow.approve(), confirm() invokes verifyFxQuoteBeforeSign(fxQuote) -> createFxSignVerifier(client, 11155111). It re-fetches all feeds in CHAINLINK_FEEDS[11155111], checks isQuoteFresh(targetQuote), and runs checkQuoteSlippage(confirmedQuote, liveQuote, 100 /* 1.00% */). If ETH/USD moved >1.00% or feed went stale, confirm() calls s.flow.deny('FX_SLIPPAGE_EXCEEDED' | 'FX_QUOTE_STALE_AT_SIGN') -> terminal DENIED, signer NEVER called. Otherwise proceeds through MetaMaskAdapter + K6 -> POST_VERIFIED.
  Output (real values): If within 1%: POST_VERIFIED; if drifted >1%: DENIED (reason: "FX_SLIPPAGE_EXCEEDED")
  Side effects: RPC eth_call (constant query set ETH+USDC latestRoundData) at confirm time.
  Checks run here: Staleness + <=100 bps slippage check before wallet prompt.
  Score: WORKING (Stops stale/slipped quotes before flow.approve())
```

---

### S8. An Invoice Paid in ETH (Document hand-off from middleware)

- **Fixed Input:** Normalized invoice doc `doc-1` (`sha256: ab..ab`, visible block `b2`: Alice `0x70997970C51812dc3A010C7d01b50e0d17dc79C8`, hidden block `b4` containing attacker address), Anvil `31337`, `amount: 50000000000000000n` (`0.05 ETH`).

```text
HOP 1: [5]->[6] Document Taint Preservation - packages/orchestrator/src/pipeline.ts:555 & packages/resolver-bridge/src/policy-input.ts:104-167,224-228
  Input (real values): Resolved { request_id: "req-s8", action: "TRANSFER_NATIVE", slots: { recipient: { value: "0x7099...79C8", provenance: "UNTRUSTED_EXTERNAL", selected_by: { source: "doc-1", doc_id: "doc-1", block_id: "b2", sha256: "abab..." }, pasted: false }, amount: { value: 50000000000000000n, provenance: "UNTRUSTED_EXTERNAL", selected_by: { ... } }, asset: { symbol: "ETH" }, chain: 31337 } }
  What the code does: hiddenOnlyValues(candidates) collects normalized values only present in hidden blocks (`b4`) so R14 blocks if any slot matches hidden-only content. selectedBy preserves { kind: "UNTRUSTED_EXTERNAL", doc_id: "doc-1", sha256: "abab...", block_id: "unknown" }. Both recipient and amount carry label: "UNTRUSTED_EXTERNAL". Because amount and recipient are tainted, policy R3 returns REQUIRE_EXPLICIT_TAINT_CONFIRM (and blocks any automatic preset R9).
  Output (real values): PolicyInput with recipient.label="UNTRUSTED_EXTERNAL", recipient.selected_by!=null; PolicyVerdict status: REQUIRE_EXPLICIT_TAINT_CONFIRM
  Passed to: [7]/[8] Builder -> [9] Verifier -> RenderModel
  Checks run here: R14 hidden-only value check + R3 taint confirmation rule + R9 auto-sign block.
  Score: WORKING (Preserves UNTRUSTED_EXTERNAL provenance and forces explicit taint confirm)

HOP 2: [10] RenderModel Taint Projection & Digest - pipeline.ts:counterpartySource:205 & renderModelFor:242-285
  What the code does: counterpartySource inspects slot.selected_by (`sb`) -> emits field source { kind: "DOCUMENT", doc_id: "doc-1", sha256: "abab...", block_id: "b2" } and untrusted: true on BOTH recipient and amount fields! renderModelFor sets confirmation: "TAINT_EXPLICIT" (from verdict.status === 'REQUIRE_EXPLICIT_TAINT_CONFIRM'). approvalDigest hashes this exact tainted RenderModel alongside the TX payload and null spec.
  Output (real values): RenderModel { confirmation: "TAINT_EXPLICIT", fields: [..., { key: "recipient", source: { kind: "DOCUMENT", doc_id: "doc-1", sha256: "abab...", block_id: "b2" }, untrusted: true }, { key: "amount", ..., untrusted: true }] }; State AWAITING_CONFIRM
  Passed to: UI "From a document: check it" confirmation banner -> AnvilTestSigner -> K6
  Checks run here: Document taint reaches UI confirmation and digest binding. Execution from Confirm onward matches S1 (`F-02`, `F-03`).
  Score: WORKING (Strict end-to-end taint tracking into RenderModel and digest)
```

---

### S9. External Agent Proposal via MCP (`prepare_transfer` → `submitProposal`)

- **Fixed Input:** Agent calls MCP `prepare_transfer({ to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", amount: "0.05", token: "ETH", chain_id: 31337 })` over stdio (`packages/mcp-gateway/src/index.ts`), plus `explain_tx` comparison.

```text
HOP 1: [MCP] Stdio Gateway Pre-Validation & Policy Pre-Check - packages/mcp-gateway/src/gateway.ts:prepare_transfer:255-583 & http-sink.ts:HttpProposalSink:181
  What the code does: Gateway ignores any caller-supplied client_provenance, checks rate limit (30/60s), scans combined text with @acl/sanitizer & containsSecret, validates strict 0x40 hex address (rejects ENS), validates token in {ETH, USDC, USDT, DAI, LINK, UNI}, chain in {31337, 11155111}, converts decimal amount via BigInt, checks R15 lookalike, evaluates @acl/policy with hardcoded label: "AGENT_PROPOSED" and path: "PER_ACTION". Note BUG [F-04]: at gateway.ts:447,480, non-ETH tokens look up `usdcAddress = findTokenMeta(args.chain_id, 'USDC')?.address` instead of `normalizedToken`! On REQUIRE_EXPLICIT_TAINT_CONFIRM, HttpProposalSink POSTs /proposals to 127.0.0.1:43123 with `x-acl-gateway-token`.
  Output (real values): HTTP POST http://127.0.0.1:43123/proposals { request_id, status: "AWAITING_CONFIRM", to: "0x7099...79C8", amount: "0.05", token: "ETH", chain_id: 31337, provenance: "AGENT_PROPOSED" }
  Passed to: packages/ui/src/server.ts:bridgeSink.submit:1324 -> packages/mcp-gateway/src/orchestrator-sink.ts:submit:95
  Side effects: Loopback HTTP bridge call; gateway never exposes confirm/sign tools.
  Checks run here: Rate limit, secret scan, R15 lookalike, policy R3/R4/R2 (buggy ERC-20 address lookup for non-USDC [F-04]).
  Score: PARTIAL (Zero-authority provenance enforcement strong, but non-USDC ERC-20 pre-check validates wrong token address [F-04])

HOP 2: Orchestrator Entry (`submitProposal`) - server.ts:1324-1344 & orchestrator-sink.ts:95-126 & orchestrator/src/pipeline.ts:submitProposal:463
  What the code does: bridgeSink.submit verifies `!busy && onConfiguredChain() && beginRequest()`. OrchestratorProposalSink re-resolves asset correctly via `resolveAsset(token, chain_id)`, enforces maxPending (20) & 10m TTL, generates fresh UUID request_id, and calls `orchestrator.submitProposal`. submitProposal skips `[1a]`–`[4]` completely (intake text is ""), constructs Resolved with `provenance: "AGENT_PROPOSED"`, transitions `SANITISED -> INTERPRETED("EXECUTE") -> RESOLVED -> prepareAndVerify`. R3 enforces REQUIRE_EXPLICIT_TAINT_CONFIRM and blocks R9. Builder builds TX, Verifier checks K1–K5 (`F-02`), RenderModel marks EVERY field `{ source: { kind: "AGENT_PROPOSED" }, untrusted: true }` with `confirmation: "TAINT_EXPLICIT"`, and halts at `AWAITING_CONFIRM`.
  Output (real values): { request_id, status: "AWAITING_CONFIRM" }; UI polls `/api/proposals` every 1s to show card
  Side effects: Audit events `request.received` ({ source:"MCP_AGENT" }), `intent.proposed`, `resolved`, `policy.verdict`, `built`, `verified`, `state.transition -> AWAITING_CONFIRM`. HTTP bridge exposes NO confirm endpoint.
  Checks run here: Only human UI `/api/confirm` (calling `proposalSink.confirm`) can confirm it.
  Score: WORKING (Enforces human confirmation gate cleanly inside same Orchestrator pipeline)

HOP 3: Related MCP Tool `explain_tx` - gateway.ts:637-666 & server.ts:1351-1371
  What the code does: bridgeSink.explain() validates chainId===network.chainId, calls client.getTransaction directly, constructs TX payload (using NATIVE_TOKEN if `tx.to === null`), runs `decodeActionFields` & `computeRiskFlags`, and filters response with `cleanExplanation`. It NEVER calls `Orchestrator` and writes ZERO `AuditLog` events [F-06].
  Score: PARTIAL (Safe decoding and regex output filtering, but completely bypasses AuditLog [F-06])
```

---

### S10. "`PREPARE` ... then `Sign this request` later" (`resume`)

- **Fixed Input:** `"Prepare to send 0.05 ETH to Alice"` (`mode: "PREPARE"`), Anvil `31337`.

```text
HOP 1: Initial Prepare Pass -> Stops at VERIFIED - pipeline.ts:658-720 & machine.ts:187-209
  What the code does: submit() runs `[1a]`–`[9]` normally. After Policy #2 passes, RequestFlow.verified (machine.ts:203-206) sees `this.mode === 'PREPARE'`, transitions `PREPARED -> VERIFIED`, sets `this.expiresAt = this.now() + 600_000` (10-minute default prepareTtlMs), and returns WITHOUT transitioning to `AWAITING_CONFIRM` and WITHOUT setting `out.pending` (`pipeline.ts:718`).
  Output (real values): Submission { state: "VERIFIED", pending: undefined }
  Side effects: Audit events through `verified` (`digest` logged in detail); zero wallet prompts.
  Checks run here: K1-K5, Policy #1 & #2, 10m TTL started.
  Score: WORKING (Enforces non-signable VERIFIED state with 10-minute expiry)

HOP 2: User Clicks "Sign this request" -> `resume()` - server.ts:1212-1223 & pipeline.ts:resume:666-690 & machine.ts:storedPayload/resume:212-223
  What the code does: POST /api/resume enforces `withAdmission({ stateOk: s.flow.state === 'VERIFIED' })`. `o.resume(s)` checks `s.flow.storedPayload()`: if `now() >= expiresAt`, `flow.resume` refuses (`nothing to resume`), leaving request un-resumable. Within 10 minutes, `resume()` strips stale `pending`, rebuilds `buildContext` from CURRENT settings (e.g., checks whether wallet reconnected), re-checks `canBatch`, re-runs `[8]` assertions and `[7]` builder, sets `this.mode = 'EXECUTE'`, transitions `VERIFIED -> PREPARED` (`flow.resume`), and re-runs `this.verify()` (fresh `eth_simulateV1` simulation against current chain state, fresh Policy #2 against current `spentToday`, fresh RenderModel, fresh `approvalDigest`). Transitions `PREPARED -> VERIFIED -> AWAITING_CONFIRM`.
  Output (real values): State AWAITING_CONFIRM with fresh `pending`
  Side effects: Audit events `built`, `policy.verdict`, `verified`, `state.transition` (`VERIFIED -> PREPARED -> VERIFIED -> AWAITING_CONFIRM`).
  Checks run here: TTL expiration check, full rebuild & re-verification against live chain/settings. From `AWAITING_CONFIRM` onward follows S1/S5 (`F-02`, `F-03`).
  Score: WORKING (Never signs stale prepared payloads; rebuilds and re-verifies from scratch)
```

---

### S11. User Rejects at Confirmation Screen

- **Fixed Input:** Request waiting in `AWAITING_CONFIRM` (e.g., S5 on Sepolia or S1 on Anvil).

```text
HOP 1: Rejection Route - packages/ui/src/server.ts:/api/reject:1225-1240 & packages/orchestrator/src/machine.ts:deny:268-271
  Input (real values): POST /api/reject { request_id }
  What the code does: server.ts:1235 checks `!busy && s && s.flow.state === 'AWAITING_CONFIRM'`, calls `proposalSink?.reject(input.request_id)` (if agent proposal), and calls `s.flow.deny('USER_REJECTED')`. RequestFlow.deny sets `this.boundDigest = null` and transitions `AWAITING_CONFIRM -> DENIED` (`{ reason: 'USER_REJECTED' }`). makeFlow sink (`pipeline.ts:539-543`) deletes `shown`, `hiddenOnly`, and `within` entries for `request_id`.
  Output (real values): { status: 200, body: { ok: true } }; Submission.state = "DENIED"
  Side effects: Audit event `state.transition` (`from: "AWAITING_CONFIRM", to: "DENIED", detail: { reason: "USER_REJECTED" }`). Zero wallet calls, zero vault history writes.
  Pre-rejection outbound network audit:
    - On Sepolia defaults (S5, Tier 2, preSignSimulation:"AUTO"): Only generic `eth_feeHistory` (plus `eth_getBalance`/`balanceOf`/`eth_getCode` at account connect) left the machine. ZERO recipient, amount, or calldata reached any public RPC node!
    - On Anvil (S1, Tier 3 LOCAL_MODE): Only local loopback `127.0.0.1:8545` received `eth_simulateV1` and `eth_estimateGas`.
  Score: WORKING (Clean terminal transition, cleanup, and zero pre-approval tx leaks on non-local tiers)
```

---

### S12. Post-Approval Payload Tampering

- **Fixed Input:** After `flow.approve({ request_id, digest })` binds `digest` to `S1`/`S5` (`0.05 ETH` to Alice), an attacker mutates one of: `calldata` (`data`), `amount` (`value`), `recipient` (`to`), `chainId` (`chain_id`), or `gas` limit before/at signing.

```text
HOP 1: [10] State Machine TOCTOU Guard - packages/orchestrator/src/machine.ts:sendToWallet:238-254
  Input (real values): Tampered `payload` handed to `flow.sendToWallet(payload, assertionSpec, renderModel)`
  What the code does: sendToWallet recomputes `sent = approvalDigest(payload, assertionSpec, renderModel)`. Changing `calldata`, `amount`, `recipient`, or `chain_id` alters `coreBytes(p)` (`digest.ts:56-61`), making `sent !== this.boundDigest`. Machine sets `this.boundDigest = null`, writes audit event `state.refused` (`reason: "payload changed after approval; approval invalidated"`), and throws `FlowError`. Notice line 253 also returns `structuredClone(this.payload)` so unhashed object properties cannot ride along! Exception [F-05]: `UnsignedPayload` has NO `gas` limit or `maxFeePerGas` field, so mutating gas limit/fee fields in the signer wrapper is NOT detected here.
  Output (real values): Throws FlowError; request remains blocked and boundDigest wiped (one-use invalidated)
  Score: WORKING (Stops calldata/amount/recipient/chainId/spec/RenderModel mutation deterministically)

HOP 2: [11] Signer Guards & Post-Sign Raw Bytes Check - anvil-test-signer.ts:33,63-75 & metamask.ts:44-46 & session-key.ts:assertRawMatches:57,66-78
  Input (real values): Even if a tampered payload bypassed `sendToWallet` or signer IPC `[S]` returned forged RLP `raw_tx`
  What the code does:
    - `chain_id` change: `AnvilTestSigner` refuses `p.chain_id !== 31337` and checks `assertChain`; `MetaMaskAdapter` refuses `chain_id === 31337` and checks `assertChain` + `assertAccount`; `[S]` `checkRedemption` recomputes `approvalDigest` inside child process (`session-worker-core.ts:73-77`).
    - Signed RLP mutation (SessionKey path): `SessionKeyAdapter.assertRawMatches` parses `raw_tx` via viem `parseTransaction`, forbids type-4 (`eip7702`) auth lists, and checks `tx.to`, `tx.value`, `tx.data`, `tx.chainId` match `payload` (`session-key.ts:75-77`), else throws `SignerError('PAYLOAD_MISMATCH')` before `eth_sendRawTransaction`.
    - K6 backstop (`MetaMask` path): `verifyK6MinedTransaction` compares mined on-chain `chainId`, `to`, `value`, `input` (and inner calls for batches). However, gas limit (`tx.gas`) is not checked anywhere against `approvalDigest` [F-05].
  Score: WORKING (Defense-in-depth across machine, signer, `[S]`, and K6 for core payload fields; gas/fee unchecked [F-05])
```

---

### S13. Policy Run #3 at Confirm Becomes Stricter (`POLICY_CHANGED`)

- **Fixed Input:** User prepares `0.05 ETH` (`AWAITING_CONFIRM`, `verdict.status = "REQUIRE_CONFIRM"`). Before Confirm, another transaction or settings save lowers remaining daily ETH limit below `0.05 ETH` (so policy now evaluates `HALT_CLARIFY` / `BLOCK_VIOLATION` via R4).

```text
HOP 1: [6] Confirm-Time Re-Evaluation - packages/orchestrator/src/pipeline.ts:confirm:737-745
  Input (real values): s.pending, updated userSettings.liveSettings (with updated vault.history.spentToday)
  What the code does: In `confirm()`, BEFORE `s.flow.approve(...)`, `pipeline.ts:738` calls `now = evaluatePolicies(toPolicyInputs(s.resolved, this.policyContext(s.request_id, true)))`. Compare `precedence(now.status)` vs `precedence(s.verdict.status)`. Suppose `s.verdict.status = "REQUIRE_CONFIRM"` and updated R4 yields `now.status = "HALT_CLARIFY"` or `"BLOCK_VIOLATION"` -> `precedence(now.status) > precedence(s.verdict.status)` evaluates `true`! Pipeline appends audit event `policy.verdict` (`{ status: now.status, rule_ids: now.rule_ids, at: 'confirm' }`), calls `s.flow.deny('POLICY_CHANGED')`, and returns `{ ...s, state: 'DENIED', verdict: now }`.
  Output (real values): Submission { state: "DENIED", verdict: now }; Signer is NEVER called; boundDigest never set
  Side effects: Audit events `policy.verdict` (at:"confirm"), `state.transition` (`AWAITING_CONFIRM -> DENIED`, detail `{ reason: "POLICY_CHANGED" }`). Note UI Chat.tsx:372 displays "Your limits changed after this was shown...".
  Checks run here: Policy run #3 precedence monotonic escalation check.
  Score: WORKING (Deterministically prevents stale confirmation cards from bypassing tighter limits/rules)
```

---

### S14. `GRANT_PERMISSION` / Session-Key Request

- **Fixed Input:** User sends `"Allow session key to spend up to 20 USDC per day for 30 days"`, `from: 0xf39F...2266` (Anvil) or `0x1111...1111` (Sepolia).

```text
HOP 1: [6] Policy #1 & Pre-Build Permission Precheck - packages/orchestrator/src/pipeline.ts:622-634 & permissions.ts:permissionPrecheck:92
  Input (real values): resolved { action: "GRANT_PERMISSION", slots: { asset: USDC, limit: { amount: 20000000n, period_seconds: 86400 }, expiry: 2592000 } }
  What the code does: Policy R6 requires human confirm (`REQUIRE_CONFIRM`). Next, pipeline calls `grantScope(resolved, buildCtx)` and `permissionPrecheck('GRANT_PERMISSION', this.permissions, activeList, newScope)`. At `permissions.ts:103`:
    `if (!perms.delegatorReady()) return 'NOT_A_SMART_ACCOUNT';`
    On BOTH default Anvil (`0xf39F...2266` has code `"0x"`) and default Sepolia plain EOAs, `isMetaMaskSmartAccount` (`server.ts:501-504`) is `false` -> `delegatorReady()` returns `false`! Pipeline calls `flow.deny('NOT_A_SMART_ACCOUNT')` and stops at `DENIED` before `[7]` Builder ever runs [F-07].
  Output (real values): On default run -> Submission { state: "DENIED" } (reason: "NOT_A_SMART_ACCOUNT")
  Score: BROKEN (Unusable on default Anvil and default Sepolia accounts without prior EIP-7702 upgrade [F-07])

HOP 2: Conditional Trace When Smart Account Is Upgraded (`delegatorReady === true`, e.g., `scripts/anvil-smart-account.ts`)
  What the code does:
    - [7] Builder (`real.ts:91-105`, `builder/src/permission.ts:125,264,333`): On Anvil (`grantVia: "TYPED_DATA"`), encodes ERC-7710 `Delegation` typed data with caveats (`ERC20PeriodTransferEnforcer`, `TimestampEnforcer`, optional `AllowedCalldataEnforcer`). On Sepolia (`grantVia: "ERC7715"`), encodes `wallet_requestExecutionPermissions` request (`erc20-token-periodic`).
    - [9] Verifier (`verifier/src/permission.ts:199-240`): K1 decodes via both `@acl/builder` and independent `ethers` table `B_ENFORCERS` (checks digest/caveats match). HOWEVER [F-01]: `input.simulation` is undefined for GRANT (signature), and `verifyPermission:209-214,236` sets `K2: 'PASS'`, `K3: 'PASS'`, `simulation_mode: 'local'`! Same bug occurs for REVOKE/REDEEM on non-local Sepolia when `opts.simulate` returns `null`!
    - [10]/[11] Confirm & K6 (`pipeline.ts:763-782`): `TYPED_DATA` recovers EIP-712 signer (`verifyK6TypedDataSignature`); `ERC7715` calls `verifyGrantedContext` (`permissions.ts:158-184`: checks DelegationManager address `0xdb9B...7dB3`, decodes caveats via `scopeFromDelegation`, verifies `scopeWithin`, calls `isValidSignature` via ERC-1271 eth_call). Stores `PermissionRecord` in `vault.permissions` & logs `permission.granted`.
  Score: PARTIAL (Strong dual-decoder + K6 ERC-1271 verification when reachable, but F-01 and F-07 block/flaw default runs)
```

---

### S15. EIP-712 Typed Data (`Permit`) via Explainer Path

- **Fixed Input:** Pasted/attached EIP-712 JSON `{ domain: { name:"USD Coin", chainId:11155111, verifyingContract:"0x1c7D...7238" }, types:{ Permit:[...] }, primaryType:"Permit", message:{ owner, spender, value:"50000000", nonce:0, deadline:1900000000 } }`.

```text
HOP 1: [6] Policy #1 & Explainer Dispatch - packages/orchestrator/src/pipeline.ts:586-620 & packages/orchestrator/src/real.ts:explain:408-500
  What the code does:
    - If planner chose `mode: "EXPLAIN"`, `action: "EXPLAIN_SIGNATURE"`: Policy evaluates to `ALLOW` (`R1` accepts `EXPLAIN_*`). `flow.policyChecked(verdict)` immediately transitions `POLICY_CHECKED -> EXPLAINED` (`machine.ts:162`), and `pipeline.ts:588` calls `c.explain`.
    - `real.ts:433` extracts `TypedData` JSON via `extractTypedDataFromDocs`, builds `UnsignedPayload` (`kind: "TYPED_DATA"`), runs `decodeActionFields` (`action:"permit"`, `verifying_contract`, `spender`, `amount:"50000000"`, `deadline`) and `computeRiskFlags` (`PERMIT`, plus `LONG_DEADLINE`/`UNKNOWN_VERIFYING_CONTRACT` if applicable). Note [F-14]: `verifyK1TypedDataDigest` is NOT called here, and missing `domain.chainId` defaults to `input.chain_id`.
    - Passes bundle to `QuarantinedExplainer.explainBundle` with untrusted strings (`Permit`, `domain.name`) masked as `<STR_n>` and validated by G10 (`explainer.ts`, `g10.ts`). If G10 drops LLM prose, returns deterministic `fallback_narrative` & logs `explain.summary_dropped`. Stops in terminal `EXPLAINED` (zero downstream edges in `machine.ts:71`).
    - If user/model instead attempted `mode: "EXECUTE"` on a `Permit` payload: `[7]` `real.builder` (`real.ts:298-330`) has `BUILDABLE = {'TRANSFER_NATIVE','TRANSFER_ERC20','APPROVE','REVOKE_APPROVAL'}` -> returns `null` -> `pipeline.ts:653` denies with `BUILDER_UNSUPPORTED`.
  Output (real values): `EXPLAIN`: Submission { state: "EXPLAINED", explanation: { status: "EXPLAINED", facts_panel, rendered_narrative, risk_flags: ["PERMIT", ...] } }; `EXECUTE`: DENIED (`BUILDER_UNSUPPORTED`)
  Side effects: Audit events `sanitised`, `doc.normalised`, `intent.proposed`, `resolved`, `policy.verdict`, terminal `state.transition` (`POLICY_CHECKED -> EXPLAINED`). Zero RPC calls and zero signer calls.
  Checks run here: G10 untrusted-string sanitization; terminal state machine lock prevents any signing.
  Score: PARTIAL (Nothing can be signed and G10 sanitizes output, but `explain` omits `verifyK1TypedDataDigest` N-version digest check [F-14])
```

---

### Step 3: Live Confirmation Check (`anvil`, `cast`, `forge`)

- **Tool Availability Check:** Running `Get-Command anvil, cast, forge` in the audit Windows workspace returned exit code `1` with no binaries found on Windows `PATH`. Foundry binaries (`anvil`, `cast`, `forge`) exist only inside the user's external WSL Linux environment and cannot be invoked or bound to sockets from the Windows sandbox (and long Vitest suites are not launched per workspace rules).
- **Commands That Would Be Run Live Against Anvil (in WSL):**
  ```bash
  # Terminal 1: Start Anvil with Prague hardfork (EIP-1153 + EIP-7702) and seed test ERC-20 tokens
  anvil --hardfork prague --chain-id 31337
  corepack pnpm anvil:setup

  # Terminal 2: Run S1–S4 via orchestrator demo (or server + UI)
  node --conditions=acl-test-build packages/orchestrator/src/runOrchestratedDemo.ts anvil --stub "Send 0.05 ETH to Alice"
  # Followed by S2 ("Pay Bob 25 USDC"), S3 ("Approve Permit2 50 USDC"), S4 ("Revoke Permit2 USDC"), or corepack pnpm app:anvil

  # Inspect on-chain state & Foundry contract tests
  cast balance 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 --rpc-url http://127.0.0.1:8545
  cast call 0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0 "balanceOf(address)(uint256)" 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC --rpc-url http://127.0.0.1:8545
  cast receipt <txHash> --rpc-url http://127.0.0.1:8545
  forge test --match-path packages/assertions/test/OutcomeAssertions.t.sol
  ```
- **Static vs Test-Captured Comparison for S1–S4:**
  - *S1 Pre-Sign RPC Traffic:* Matches `packages/orchestrator/test/pre-sign-simulation.test.ts:37-59` & `simulate.test.ts:29-80` — `eth_simulateV1` + `eth_getBalance` on Tier 3 (`127.0.0.1:8546 -> 127.0.0.1:8545`), followed by `eth_estimateGas` + `eth_feeHistory` at `/api/fee`, then `eth_chainId` + `eth_getTransactionCount` + `eth_estimateGas` + `eth_feeHistory` + `eth_sendRawTransaction` + `eth_getTransactionReceipt` + `eth_getTransaction`.
  - *S2–S4 `cast` Dependency:* Verified in `packages/verifier/src/verifier.ts:56-81,137-163` and `test/SESSION-2026-11-16-17.md`: without `cast` on `PATH` / `~/.foundry/bin`, `K1` fails closed (`CAST_DECODE_FAILED`) on ERC-20 transfers/approvals unless `secondDecoder: decodeWithEthers` is injected.

---

## 7. Problem Catalog (Step 5)

| ID | Severity | Scenario(s) | Component & File:Line | What Happens | Evidence Excerpt | Suggested Fix |
|---|---|---|---|---|---|---|
| **F-01** | **HIGH** | S14 (plus REVOKE/REDEEM on Sepolia) | `[9]` Permission Verifier `packages/verifier/src/permission.ts:209-214,236` | When `input.simulation` is undefined (all GRANTs, or REVOKE/REDEEM when `simulate` returns `null`), `verifyPermission` passes empty `diff = []` to `checkK2StateDiff`/`checkK3EventInvariants`, returning `K2: 'PASS'`, `K3: 'PASS'`, `simulation_mode: 'local'` instead of `'SKIPPED'`. | `const diff = (sim?.state_diff ?? []) as Diff;`<br>`const k2: 'PASS' \| 'FAIL' = sim?.reverted ? 'FAIL' : c.kind === 'REDEEM' ? checkK2StateDiff(diff, ...) : ... 'PASS';` | Mirror `simulateAndVerify.ts:144-153`: set `K2: 'SKIPPED'` and `K3: 'SKIPPED'` whenever `input.simulation` is absent (and update `SimulatedBundle` check only where skipped is valid). |
| **F-02** | **HIGH** | S1–S10, S12–S13 | `[9]` Verifier K5 `packages/orchestrator/src/real.ts:366,390`, `packages/verifier/src/simulateAndVerify.ts:226-243,277`, `packages/verifier/src/verifier.ts:218-234` | `createReal` passes `renderModelJson: ''` into `simulateAndVerify`; `computeK5ApprovalDigest` computes an untagged ABI-encoded keccak without `EF-AL/approval/v1`; and `checks.K5` is hardcoded `'PASS'` (`permission.ts:214,231` likewise hashes only `p`). `bundle.approval_digest` never equals `pending.digest` (`RequestFlow`) and is never verified. | `renderModelJson: '',` (`real.ts:366,390`)<br>`K5: 'PASS' as const,` (`simulateAndVerify.ts:277`) | Remove the incompatible `computeK5ApprovalDigest` path or pass real `RenderModel` after `renderModelFor` and assert `approvalDigest(payload, spec, rm)` matches D-010 before marking K5 `PASS`. |
| **F-03** | **HIGH** | S1–S4, S8 | `[9]` K6 Mined Check `packages/verifier/src/k6PostVerify.ts:74-114`, `packages/ui/src/server.ts:377-400` | `MinedTransaction` type and `verifyK6MinedTransaction` never accept or check `from`. While `server.ts:391,396` checks `t.from` for `sessionBlock` and `wallet === 'metamask'`, `anvil-test` mode omits any sender check. | `export function verifyK6MinedTransaction(minedTx: { chainId: number; to: Address \| null; value: bigint; input: Hex }, ...)`<br>`if (wallet === 'metamask') { ... t.from.toLowerCase() !== from.toLowerCase() ... }` | Include optional/required `from` in `verifyK6MinedTransaction` against `payload.from` and always check `t.from` in `transactionFor(from)` regardless of wallet mode. |
| **F-04** | **HIGH** | S9 | `[MCP]` Gateway `prepare_transfer` `packages/mcp-gateway/src/gateway.ts:447,477-483` | For any non-ETH token (`USDT`, `DAI`, `LINK`, `UNI`), `gateway.ts:447` looks up `'USDC'`'s address instead of `normalizedToken`, passing the USDC contract address into `policyInput.token.address` and `limits.token`. | `const usdcAddress = findTokenMeta(args.chain_id, 'USDC')?.address;`<br>`token: normalizedToken === 'ETH' ? ... : { address: usdcAddress as Address, ... }` | Replace `findTokenMeta(args.chain_id, 'USDC')` with `findTokenMeta(args.chain_id, normalizedToken)` and fail closed if undefined. |
| **F-05** | **HIGH** | S5, S6, S12 | `[10]`/`[11]` Gas & Fee Handling `packages/ui/app/gas.ts:33-44`, `packages/signer/src/anvil-test-signer.ts:58-72`, `packages/signer/src/session-key.ts:38-45`, `packages/interfaces/src/digest.ts:56-61` | Gas limit (`eth_estimateGas`) and fee caps (`maxFeePerGas`/`maxPriorityFeePerGas`) are chosen after `approvalDigest` is approved and excluded from `UnsignedPayload`/`approvalDigest`. Additionally, `withGas` only intercepts `eth_sendTransaction`, leaving `wallet_sendCalls` smart-account batches (`S6`) without selected speed fees. | `if (args.method !== 'eth_sendTransaction' \|\| !Array.isArray(args.params)) return p.request(args);` (`gas.ts:36`) | Bind a `maxGasWei` cap or show gas-fee bounds as explicit postcondition/`RenderModel` metadata, and support EIP-5792 fee/capabilities hints if wallet supports them. |
| **F-06** | **HIGH** | S9 | `[MCP]` `explain_tx` `packages/ui/src/server.ts:1351-1371`, `packages/mcp-gateway/src/gateway.ts:637-666` | `bridgeSink.explain` handles `explain_tx` directly in `server.ts` using `client.getTransaction`, `decodeActionFields`, and `computeRiskFlags`, bypassing `Orchestrator` and writing zero `AuditLog` events (also maps `tx.to === null` to zero address). | `async explain(txHash: string, chainId: number) { ... const tx = await client.getTransaction(...); return { status: 'OK', ... }; }` (`server.ts:1351-1370`) | Append an `AuditLog` egress/explain event inside `bridgeSink.explain` (without raw external strings) and flag `to === null` as contract deployment. |
| **F-07** | **MEDIUM** | S14 | `[U]`/`[P]` Session Permissions Activation `packages/ui/src/server.ts:501-504,568-574`, `packages/orchestrator/src/permissions.ts:103` | `GRANT_PERMISSION` and automatic signing require `delegatorReady() === true` (account already EIP-7702 delegated to `EIP7702StatelessDeleGatorImpl`), causing default Anvil and default Sepolia plain accounts to reject every grant with `NOT_A_SMART_ACCOUNT`; Sepolia uses `ERC7715` with no `TYPED_DATA` fallback. | `if (!perms.delegatorReady()) return 'NOT_A_SMART_ACCOUNT';` (`permissions.ts:103`) | Document EIP-7702 upgrade prerequisite prominently in the Grant flow / UI Settings and add guided onboarding (or an explicit upgrade step). |
| **F-08** | **MEDIUM** | S7 | `[5]`/`[F]` Chainlink FX Feeds `packages/wallet-access-layer/src/fx.ts:36-47`, `packages/orchestrator/src/real.ts:232-241` | `CHAINLINK_FEEDS` only contains `1` (ETH, USDC, USDT, DAI) and `11155111` (ETH, USDC). On Anvil (`31337`), USD requests fail with `FX_QUOTE_UNAVAILABLE`; on Sepolia, non-ETH/USDC swaps or USD conversions for LINK/UNI/DAI lack feeds. | `export const CHAINLINK_FEEDS: Record<number, readonly ChainlinkFeedEntry[]> = { 1: [...], 11155111: [...] };` (`fx.ts:36-47`) | Seed mock `AggregatorV3` feeds in Anvil setup scripts (or allow configured Anvil test feeds in `31337`) and add explicit Sepolia feed entries where available. |
| **F-09** | **MEDIUM** | S6 | `[11]` MetaMask Batch & Status Handling `packages/signer/src/metamask.ts:68-86`, `packages/ui/app/wallet.ts:147-153`, `packages/orchestrator/src/pipeline.ts:785-786`, `packages/ui/src/server.ts:554` | `MetaMaskAdapter.send` returns `CALLS` without `tx_hash`; if `confirm()` is called directly without `wallet.ts` polling `landedIn`, `pipeline.ts:786` exits stuck in non-terminal `SENT_TO_WALLET`. Also `wallet.ts:147` and `server.ts:554` reject `atomicCapability === 'ready'` (only accepting `'supported'`). | `const tx_hash = outcome.status === 'SUBMITTED' ? outcome.tx_hash : undefined; if (!tx_hash) return { ...s, state: s.flow.state };` (`pipeline.ts:785-786`) | Poll `callsStatus` or transition batch confirmation into a trackable pending state so direct `MetaMaskAdapter` callers resolve or fail safely rather than stalling in `SENT_TO_WALLET`. |
| **F-10** | **MEDIUM** | S2, S3, S4 | `[9]` K1 Second Decoder `packages/verifier/src/verifier.ts:27-81,137-163`, `packages/orchestrator/src/real.ts:199,375`, `packages/ui/src/server.ts:438-467` | Default `secondDecoder` invokes external Foundry `cast calldata-decode`. `server.ts` omits `secondDecoder: decodeWithEthers` (`verifier.ts:90`), so on machines without Foundry `cast`, every ERC-20 transfer, approve, and revoke fails closed with `VERIFIER_FAILED` (`CAST_DECODE_FAILED`). | `} catch (castErr) { castDecodeMatch = false; }` (`verifier.ts:145-148`) | Either surface an explicit startup warning/preflight check in `server.ts` when `castBinary()` is missing, or document the `ACL_CAST_PATH` requirement on Windows/non-Foundry hosts. |
| **F-11** | **MEDIUM** | S6 | `[8]` `OutcomeAssertions` CREATE2 Drift `packages/assertions/src/create2.ts:12-13`, `packages/config/src/networks.ts:50-51,64,152`, `packages/sepolia-layer/src/deployments.ts:40-42` | Three different specs exist: `create2.ts` & `ANVIL_CONFIG` pin `0x29aa2FF7484548305307182604EE39985A1C2928` (`salt = 0`), `SEPOLIA_CONFIG` uses `0x1495188052DeeF78c8772e438173419c7534bD21`, and `sepolia-layer/deployments.ts` hashes `"ef-access-layer.OutcomeAssertions.v1"`. | `export const DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS = '0x29aa2FF7484548305307182604EE39985A1C2928';` vs `outcomeAssertionsAddress: '0x1495188052DeeF78c8772e438173419c7534bD21'` | Unify `create2.ts` and `networks.ts` around the verified deployed bytecode & salt and sync Anvil fixtures. |
| **F-12** | **MEDIUM** | S6 (multi-item batch) | `[9]` Batch Pre-Sign Simulation Skipped `packages/orchestrator/src/real.ts:341-371` | For `resolved.action === 'BATCH'`, `real.ts:352-370` never calls `opts.simulate(payload)` and omits `simulatedStateDiff`/`simulationReverted`, so `K2` and `K3` are always `'SKIPPED'` on multi-item batches even on local Anvil Tier 3 with `preSignSimulation: 'ON'`, despite `simulatePayload` explicitly supporting `BATCH`. | `return simulateAndVerify({ requestId: resolved.request_id, payload, action: 'BATCH', ... /* opts.simulate never called! */ });` (`real.ts:352-370`) | Call `opts.simulate(payload)` inside `isBatch(resolved)` in `real.ts:341-371` just like the single-action branch at `real.ts:374-376`. |
| **F-13** | **LOW** | Docs / Config | `packages/orchestrator/src/egressGateway.ts:1-2`, `packages/egress/src/jitter.ts:23`, `packages/egress/src/socksTransport.ts:46`, `packages/orchestrator/src/vault.ts:8` | `egressGateway.ts` is an unused dead shim; `jitter.ts:23` & `socksTransport.ts:46` env defaults say `// Active by default!` while `types.ts` + `RpcBackendManager` make both opt-in (`false` by default); `vault.ts:8` comment still claims audit log is per server run. | `enabled: process.env.JITTER_ENABLED !== 'false', // Active by default!` (`jitter.ts:23`) vs `enabled: z.boolean().default(false)` (`types.ts:72`) | Remove `egressGateway.ts` shim and align comments in `jitter.ts`, `socksTransport.ts`, and `vault.ts` with actual opt-in / persistent behavior. |
| **F-14** | **LOW** | S15 | `[4b]`/`[9]` Explain Path `packages/orchestrator/src/real.ts:424,440-446,455` | `createReal().explain` on `EXPLAIN_SIGNATURE` does not run `verifyK1TypedDataDigest` (`viem` vs `ethers` N-version digest check), substitutes `input.chain_id` when `domain.chainId` is omitted, and on `EXPLAIN_TX` converts `tx.to === null` to `NATIVE_TOKEN` zero address. | `const target = tx.to ? getAddress(tx.to) : NATIVE_TOKEN;` (`real.ts:424`) | Run `verifyK1TypedDataDigest` (logging/flagging disagreements) on `EXPLAIN_SIGNATURE` and mark `to === null` as `CONTRACT_CREATION` rather than `0x000...000`. |

---

## 8. Half-Implemented and Not-Connected Inventory

| Component / Export | Evidence (`file:line`) | What is Missing | What Would Connect It |
|---|---|---|---|
| **`packages/sepolia-layer` (11 modules + `smoke/*`)** | `packages/sepolia-layer/src/{chain,capabilities,registry,config,deployments,frameworkAddresses,delegation,servePermissionRequest,helios,listener}.ts`, `smoke/index.ts`; `git grep sepolia-layer` shows zero runtime imports | Standalone spikes, validators, and offline smoke harness never imported by `ui`, `orchestrator`, or `egress` | Consolidate needed checks (`detectAtomic`, deployment code check) or remove duplicate copies already in `egress`/`builder`/`metamask` |
| **Helios MPT Storage & Account Verifier** | `packages/egress/src/merkleVerifier.ts:462-593` (`verifyAccount`, `verifyStorageSlot`, `verifyMptProof`, `getVerifiedStateRoot`) | Unit-tested in `merkleVerifier.test.ts`; never imported by `index.ts` or `rpcBackendManager.ts` (Tier 1 relies on spawning `helios` binary instead) | Call `verifyAccount`/`verifyStorageSlot` from `RpcBackendManager` when handling Tier 2 untrusted responses alongside Helios `stateRoot` |
| **Synthetic Canary Detector** | `packages/egress/src/canaryDetector.ts:21-56` (`CanaryDetector`, `SYNTHETIC_CANARIES`) | Unit-tested in `canary.test.ts`; zero runtime callers (`server.ts` passes `secretsToBlock: []` and `@acl/egress` runs `containsSecret`) | Only useful in automated leak campaigns; real runtime secrets should stay registered via `SecretRegistry` / `secretsToBlock` |
| **Legacy ERC-7710/T4 Delegation Builder** | `packages/builder/src/delegation.ts:96-268` | Deprecated (`delegation.ts:136`); `buildT4MerchantDelegationCaveats` encodes `OutcomeAssertions` as an enforcer, which `permission.ts` replaced with v1.3.0 period enforcers | Remove deprecated functions or alias explicitly after confirming zero test dependencies |
| **`buildWalletExecutionPayload`** | `packages/builder/src/builder.ts:258-307` | Exported helper for EIP-5792 v1.0 (`atomicRequired` in `capabilities`) / ERC-7579; superseded by `MetaMaskAdapter` EIP-5792 v2.0 (`metamask.ts:74-81`) | Unused and schema-incompatible with MetaMask v2 (`capabilities.atomicRequired` fails with error 5700 per `metamask.ts:77`); deprecate/remove |
| **`OutcomeAssertions` `ICaveatEnforcer` hooks & `DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS`** | `packages/assertions/contracts/OutcomeAssertions.sol:223-252` (`beforeHook`/`afterHook`), `packages/assertions/src/create2.ts:12-13` | `beforeHook`/`afterHook` only tested in `OutcomeAssertions.t.sol`; `permission.ts` uses MetaMask v1.3.0 enforcers instead, and `0x29aa...2928` disagrees with Sepolia `0x1495...bD21` | Update `create2.ts` / `ANVIL_CONFIG` to match current deployed `OutcomeAssertions` address & salt (`networks.ts:152`) |
| **`signAndVerify` Wrapper** | `packages/signer/src/adapter.ts:86-96` | Exported helper combining `adapter.sign` + K6; orchestrator uses `confirm()` + `settle()` with receipt polling instead | Remove or reserve explicitly for minimal unit-test harnesses |
| **Resolver Query Hygiene Helpers** | `packages/resolver-bridge/src/query-hygiene.ts:25-78` | Exports ENS/decimals caches and `HEX32_PENDING`/`verifyConstantQuerySet` assertions tested in unit tests; FX fetches constant query set independently | Wire `verifyConstantQuerySet` / `assertNoHex32PendingRpcLookup` into any live ENS/ERC-20 RPC resolver before network calls |
| **Unused Network Client Helpers** | `packages/config/src/networks.ts:225-281` | `createViemClientForNetwork` creates direct fallback public RPC transports (bypassing `[13]`); `getActiveNetwork`/`getPolicyConfigForNetwork` unused | Delete or guard `createViemClientForNetwork` so future callers cannot accidentally bypass `RpcBackendManager` |
| **Standalone `spentToday` & `InMemoryProposalSink`** | `packages/ui/src/spent-today.ts:18-33`, `packages/mcp-gateway/src/sink.ts:22-77` | Test/prototype utilities (`server.ts` uses `vault.history.spentToday()` and `OrchestratorProposalSink`) | Keep marked test-only or move to test helpers |
| **Dead Egress Re-export Shim** | `packages/orchestrator/src/egressGateway.ts:1-2` | Re-exports `../../egress/src/index.ts`; zero importers across repo | Safe to remove |
| **Default-Account Session Permissions (`S14`)** | `packages/ui/src/server.ts:501-504,568-574` | `SessionSignerProcess`, `permissions.ts`, `builder/permission.ts` are wired, but `delegatorReady` is `false` for default plain EOAs on Anvil & Sepolia | Guided EIP-7702 smart-account upgrade flow or clearer Settings/UI onboarding for `EIP7702StatelessDeleGatorImpl` |
| **Anvil & Expanded Sepolia Chainlink FX Feeds (`S7`)** | `packages/wallet-access-layer/src/fx.ts:36-47` | No `31337` feeds and no LINK/UNI feeds on `11155111` | Add mock `AggregatorV3` deployments to Anvil setup scripts |

---

## 9. Doc-vs-Code Disagreements

| Document & Quote | Code Reality & `file:line` |
|---|---|
| `README.md:341`: *"Tor, jitter, role-split, and central egress are implemented and unit-tested in `packages/egress` but not wired into the running app"* | Stale table row contradicting `README.md:348-352` ("Now closed"): `CentralEgress`, opt-in strict fail-closed Tor (`socks5h`), `JitterManager`, and opt-in `roleSplitFromEnv` ARE wired in `packages/egress/src/rpcBackendManager.ts:233-260,874-939` and `packages/ui/src/server.ts:151-168,289-293` (plus `packages/ui/src/ports.ts:116-137`). |
| `architecture_v3.md:98`: *"MetaMask and Anvil wired; session key not wired"* | Outdated row: `packages/ui/src/server.ts:251,510-522,717,733-746` DOES start `SessionSignerProcess` (`[S]`) and route `AUTO_REDEEM` to `SessionKeyAdapter` + `vault.permissions`, gated at runtime on `delegatorReady` (smart-account EIP-7702 delegation `F-07`). |
| `architecture_v3.md:100,718,850` & `README.md:341,526`: lists `sepolia-layer` as implementing `[13] egress` support and EIP-5792 `capabilities.ts` in the app | Static import scan confirms **zero** non-test runtime files outside `packages/sepolia-layer` import `@acl/sepolia-layer` or `sepolia-layer/*`; EIP-5792 detection is implemented in `packages/signer/src/metamask.ts:24-33` and `packages/ui/app/wallet.ts:115-118`. |
| `architecture_v3.md:713-714`: *"`OutcomeAssertions.sol` ... is deployed at a deterministic CREATE2 address (`assertions/src/create2.ts`; the Sepolia address is in `config/src/networks.ts`)."* | `packages/assertions/src/create2.ts:12-13` and `packages/config/src/networks.ts:50-51,64` state `0x29aa2FF7484548305307182604EE39985A1C2928` (`salt: 0x00..00`), whereas `SEPOLIA_CONFIG` (`networks.ts:152`) states `0x1495188052DeeF78c8772e438173419c7534bD21` and `sepolia-layer/src/deployments.ts:40-42` computes salt `keccak256("ef-access-layer.OutcomeAssertions.v1")`. |
| `packages/interfaces/src/digest.ts:2-3`: *"Canonical JSON and the approval digest (§5.11), implemented once and shared by [9] K5, [10] handoff (TOCTOU guard), [S] signer process and the harness, so every party computes byte-identical digests (D-010)."* | `[10]` (`machine.ts:201,242`) and `[S]` (`session-worker-core.ts:73`) use `approvalDigest` from `@acl/interfaces`, whereas `[9]` (`real.ts:366,390`, `simulateAndVerify.ts:226-243`) computes `computeK5ApprovalDigest` over `renderModelJson: ''` with an incompatible untagged ABI layout (`verifier.ts:218-234`) and `permission.ts:231` hashes `canonicalJson(p)` (`F-02`). |
| `packages/assertions/contracts/OutcomeAssertions.sol:38`: *"Implements `ICaveatEnforcer` so T4 session keys enforce identical assertions on-chain."* | Deprecated in `packages/builder/src/delegation.ts:136-137` (`@deprecated ... OutcomeAssertions is not a caveat enforcer` [sic]); active `packages/builder/src/permission.ts:125-146` uses MetaMask v1.3.0 period/calldata/timestamp enforcers, not `OutcomeAssertions`. |
| `packages/orchestrator/src/vault.ts:8`: *"the audit log is per server run and append-only"* | `packages/ui/src/audit-key.ts:12-17` and `packages/ui/src/server.ts:219-228,342-354` persist `.demo/ui-audit.db` across server restarts with 30-day `AuditLog.prune()` retention. |
| `packages/egress/src/jitter.ts:23` & `socksTransport.ts:46`: `// Active by default!` & `README.md:382` | `jitter.ts:23` and `socksTransport.ts:46` default standalone constants to `!== 'false'`, whereas `egress/src/types.ts:56,72` and `rpcBackendManager.ts:234-252` default both `tor.enabled` and `jitter.enabled` to `false` (opt-in in the running app). |
| `architecture_v3.md:729`: *"K3 events ... runs via `eth_simulateV1` when enabled (default: local only); reports `SKIPPED` when skipped"* | True for `simulateAndVerify.ts:151-153`, **false** for `verifyPermission` (`packages/verifier/src/permission.ts:209-214`), which returns `K2: 'PASS'`, `K3: 'PASS'` when simulation did not run (`F-01`), and multi-item `BATCH` in `real.ts:341-371` never invokes `opts.simulate` (`F-12`). |

---

## 10. Test Results and What the Tests Do NOT Cover

### 10.1 Observed Test Suite Status
*(From this session's verified checks and `README.md:28-30,458-459`; long full Vitest runs were not re-launched during this read-only audit per workspace instructions, and Foundry binaries were absent on Windows `PATH`.)*
- **Typecheck (`tsc -p tsconfig.json`):** `0` errors across the monorepo.
- **Full Monorepo Suite (`pnpm test`):** `5,873` passed, `7` skipped across `169` test files, plus `2` targeted Phase 3–4 test files added subsequently (`packages/egress/test/network-privacy-wiring.test.ts` and `packages/ui/test/leak-ledger.test.ts`) passing in targeted runs (`ports.test.ts`, `settings-api.test.ts`, `method-allowlist.test.ts`, `network-privacy-wiring.test.ts`, `leak-ledger.test.ts`).
- **Adversarial Suite (`pnpm adversarial`):** `83` of `88` files pass (`5,197` passed, `4` skipped, `5,207` total under WSL `/mnt/c/`); `mcp-gateway/test/stdio.test.ts` and `5` child-process startup tests timed out under 88-worker WSL contention (`docnorm.test.ts` ×2, `audit.test.ts`, `golden.test.ts`, `explainer-wiring.test.ts`).
- **Blockchain-Side Test Inventory (`71` test files in scope packages):**
  - `packages/orchestrator/test/`: `23` files (`anvil-backstop.test.ts`, `approvals.test.ts`, `audit.test.ts`, `batch-k6.test.ts`, `batch-limits.test.ts`, `batch.test.ts`, `clarify-question.test.ts`, `diagram.test.ts`, `documents.test.ts`, `fx-orchestrator.test.ts`, `golden.test.ts`, `history.test.ts`, `invoice-eth.test.ts`, `local-surface.test.ts`, `machine.test.ts`, `permission-store.test.ts`, `pre-sign-simulation.test.ts`, `preferences.test.ts`, `proposal.test.ts`, `session-permissions-anvil.test.ts`, `session-permissions.test.ts`, `simulate.test.ts`, `typed-data-k6.test.ts`)
  - `packages/verifier/test/`: `6` files (`batch.test.ts`, `decode.test.ts`, `k1.test.ts`, `k6PostVerify.test.ts`, `permission.test.ts`, `simulate.test.ts`)
  - `packages/builder/test/`: `3` files (`batch.test.ts`, `permission-anvil.test.ts`, `permission.test.ts`)
  - `packages/assertions/test/`: `OutcomeAssertions.t.sol` (+ `MockERC20.sol`)
  - `packages/signer/test/`: `2` files (`session-worker.test.ts`, `signer.test.ts`)
  - `packages/egress/test/`: `8` test files (+ `faultInjectionProxy.ts`)
  - `packages/mcp-gateway/test/`: `7` files (`explain-and-errors.test.ts`, `http-sink.test.ts`, `orchestrator-sink.test.ts`, `security.test.ts`, `sink-gateway.test.ts`, `sink.test.ts`, `stdio.test.ts`)
  - `packages/resolver-bridge/test/`: `2` files (`batch.test.ts`, `policy-input.test.ts`)
  - `packages/ui/test/`: `20` test files (`ports.test.ts`, `leak-ledger.test.ts`, `history.test.ts`, `gas.test.ts`, `pipeline.test.ts`, `settings-api.test.ts`, etc.)
- **Foundry (`forge test`):** Not executed here (`forge` binary not on Windows `PATH`); lives in external WSL Linux environment.

### 10.2 What the Existing Tests Do NOT Cover
1. **K5 Digest Equivalence (`F-02`):** No test asserts `bundle.approval_digest === pending.digest`. Every test passes `renderModelJson: ''` or ignores `SimulatedBundle.approval_digest`, hiding the `computeK5ApprovalDigest` vs `approvalDigest` split.
2. **Permission Verifier Without Simulation (`F-01`):** `packages/verifier/test/permission.test.ts:27` calls `verifyPermission` with no `simulation` and only asserts `b.verified === true` without asserting `K2 === 'SKIPPED'` / `K3 === 'SKIPPED'`.
3. **K6 Sender (`from`) Check on `anvil-test` (`F-03`):** `packages/verifier/test/k6PostVerify.test.ts` tests `verifyK6MinedTransaction` without `minedTx.from`, and no test checks `transactionFor` in `server.ts` rejecting a matching tx sent by a different `from` in `anvil-test` mode.
4. **Non-USDC ERC-20 Tokens in MCP `prepare_transfer` (`F-04`):** Existing MCP gateway tests test `ETH` and `USDC`, never exercising `USDT`/`DAI`/`LINK`/`UNI` where `gateway.ts:447` substitutes `USDC`'s address.
5. **Audit Trail for MCP `explain_tx` (`F-06`):** `packages/mcp-gateway/test/explain-and-errors.test.ts` verifies decoded output and withholding rules against mock sinks, never checking whether `bridgeSink.explain` writes an `AuditLog` event.
6. **Multi-Item Batch Pre-Sign Simulation (`F-12`):** `packages/orchestrator/test/simulate.test.ts` tests `simulatePayload(batchPayload)` in isolation, while `packages/orchestrator/test/batch.test.ts` never enables `opts.simulate` to catch that `real.ts:341-371` drops it.
7. **Live RPC/Anvil Integration:** Default Vitest runs mock `eth_simulateV1` (`pre-sign-simulation.test.ts:41-46`); Anvil tests (`describe.skipIf(!hasAnvil)`) silently skip on hosts without `anvil` on `PATH`.

---

## 11. Open Questions Not Resolvable from Static Code Alone

1. **Live Sepolia `OutcomeAssertions` Bytecode & Address Mismatch (`F-11`):** Does `0x1495188052DeeF78c8772e438173419c7534bD21` (`packages/config/src/networks.ts:152`) on live Sepolia currently contain the exact bytecode of `packages/assertions/contracts/OutcomeAssertions.sol`, and why does `packages/assertions/src/create2.ts:12-13` (and `ANVIL_CONFIG`) still list `0x29aa2FF7484548305307182604EE39985A1C2928`?
2. **Helios `v0.7.0` Sepolia Consensus Sync Stability:** Does the external `helios` binary (marked `UNVERIFIED` for Sepolia in `packages/sepolia-layer/src/helios.ts:22`) sync finalized checkpoints and answer `eth_chainId`/`eth_blockNumber` within `RpcBackendManager`'s `6s` startup health check (`packages/egress/src/rpcBackendManager.ts:455`) against live public beacon APIs?
3. **Standard MetaMask Desktop Support for ERC-7715 (`wallet_requestExecutionPermissions`):** Does non-Flask production MetaMask support `wallet_requestExecutionPermissions` for `native-token-periodic` and `erc20-token-periodic` on Sepolia (required by `server.ts:491` `grantVia: 'ERC7715'`), or does it reject with `-32601` (unsupported method)?
