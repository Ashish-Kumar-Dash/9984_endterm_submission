# Setup and Operations Guide

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../README.md).

This guide describes how to configure, run, and operate the system across native environments and Docker, following `architecture.md (v2.1)`.

---

## 1. Prerequisites & Runtime Binaries (§8.1, §15)

- **Node.js**: Node 24 LTS (`node -v` >= 24.12.0)
- **Package Manager**: `pnpm` v10+ (`pnpm -v` >= 10.0.0)
- **Foundry**: Foundry toolchain (`anvil --version`, `cast --version`)
- **Helios Light Client** *(Optional for Tier 1 verified mode)*:
  - Installed via `cargo install --git https://github.com/a16z/helios helios` or via `heliosup`.
  - Binary placed on `PATH` or in `~/.helios/bin/helios`.

---

## 2. RPC Backends (§5.14, §5.15, §8.2)

All blockchain communication routes strictly through the **[13] Egress Gateway** checking RPC listener on `127.0.0.1:8545`. No other component holds RPC endpoints or opens outbound network sockets. Behind this listener, `RpcBackendManager` manages three sequential tiers:

### Tier Order

```
[Client / MetaMask / Orchestrator]
               |
               v
  [13] Egress Gateway Listener (127.0.0.1:8545)
               |
               +---> Tier 1: Helios Light Client (Verified, Consensus Proofs)
               |          ↳ Fallback on failure or missing binary
               |
               +---> Tier 2: Keyless Public Sepolia RPCs (Direct, UNVERIFIED)
               |          ↳ Fallback on outage or 429 rate limit
               |
               +---> Tier 3: Local Pure Anvil Node (LOCAL MODE, ChainId 31337)
                          ↳ Fails closed if unavailable
```

1. **Tier 1: Helios Light Client (Verified)**
   - **Internal port**: `127.0.0.1:8546`
   - **Mode**: `HELIOS` | **Trust**: `VERIFIED`
   - Spawns Helios to verify Ethereum Sepolia execution state against consensus layer Merkle proofs using a pinned weak-subjectivity checkpoint.
   - Requires upstream execution RPCs to support `eth_getProof`. If an upstream fails or lacks proof capabilities, `RpcBackendManager` rotates through the candidate list.
   - If the `helios` binary is not found, Tier 1 is skipped cleanly with a log notice.

2. **Tier 2: Keyless Public Sepolia RPC Endpoints (UNVERIFIED)**
   - **Mode**: `PUBLIC_RPC` | **Trust**: `CROSS_CHECKED` (a second provider answers every state read and receipt; `UNVERIFIED` with the cross-check off)
   - Sequential failover pool (`packages/egress/src/types.ts`):
     - `https://ethereum-sepolia-rpc.publicnode.com`
     - `https://gateway.tenderly.co/public/sepolia`
     - `https://rpc.sepolia.ethpandaops.io`
     - `https://1rpc.io/sepolia`
   - **Role split** (on by default, `DEFAULT_ROLE_SPLIT`): reads go to publicnode/tenderly, fee estimates to ethpandaops, broadcasts and receipt lookups to 1rpc/tatum.
   - **Guarantees**: Short timeout (4s), exponential backoff with jitter, per-endpoint circuit breaker (trips after 3 failures with 30s cooldown), and staleness detection ($N \le 5$ blocks behind best seen).
   - **Note**: Data from this tier is direct and unverified. Status displays `trust = "UNVERIFIED"`.

3. **Tier 3: Local Pure Anvil Node (LOCAL MODE)**
   - **Internal port**: `127.0.0.1:8547`
   - **Mode**: `LOCAL_MODE` | **Trust**: `LOCAL`
   - Runs a pure local Anvil chain (`--hardfork prague`, chainId `31337`) loading canonical fixtures from `packages/harness/fixtures/anvil-prague-state.json`.
   - Needs no upstream network connection and no API keys, enabling 100% offline execution.
   - Status displays `"LOCAL MODE: not Sepolia"`. Chain ID 31337 prevents Sepolia transactions from ever executing silently against this chain.

### Privacy & Data Visibility per Tier

| Tier | External Entities Seeing Traffic | What They See | Privacy Safeguards |
| :--- | :--- | :--- | :--- |
| **Tier 1: Helios** | Upstream execution & consensus RPCs | Client IP, queried contract addresses, broadcast raw transactions | Constant query set for token balances; boundary handles; state verification |
| **Tier 2: Public RPCs** | Public RPC providers | Client IP, queried addresses and slots, broadcast raw transactions | Sequential single-provider queries (no fan-out); outbound DLP secret scanning |
| **Tier 3: Local Anvil** | **None** (100% Localhost) | Nothing leaves device | Complete offline isolation; strictly binds `127.0.0.1` |

### Failure Handling & Fail-Closed Principle

- **Tier 1 Outage**: Helios process termination or proof failure triggers automatic, seamless failover to Tier 2 without dropping client connections.
- **Tier 2 Outage**: Endpoint timeouts or HTTP 429 rate limits trip the endpoint's circuit breaker and sequentially try the next endpoint in the candidate pool. If all candidates fail, the manager transitions to Tier 3.
- **Complete Outage**: If all tiers fail health checks, `RpcBackendManager` **fails closed**, returning JSON-RPC error `{ code: -32000, message: "cannot verify chain state right now" }`. Downstream components are barred from signing or broadcasting transactions.

### MetaMask Configuration (§8.2)

To connect MetaMask to the hardened egress gateway:
1. Open MetaMask -> **Settings** -> **Networks** -> **Add a network manually**.
2. **Network Name**: `MP2 Egress Gateway (Sepolia)`
3. **New RPC URL**: `http://127.0.0.1:8545`
4. **Chain ID**: `11155111` (Sepolia) or `31337` (for local Anvil testing)
5. **Currency Symbol**: `ETH`
6. In MetaMask settings, disable **MetaMetrics**, **Smart Transactions**, and **Token Auto-Detection** to prevent auxiliary telemetry leaks outside the gateway.

### Stated Security & Privacy Limits

- **Integrity vs. Privacy**: Light client verification (Helios) guarantees cryptographic *state integrity* against spoofed RPC responses; it does *not* provide IP anonymity.
- **Censorship Unprovability**: An upstream provider cannot lie about state without invalidating proofs, but it can drop or delay transaction broadcasts (censorship). This is mitigated by broadcast inclusion checks and automatic retry across alternative upstreams.
- **Tor Transport**: Optional Tor SOCKS5 proxy support provides network stream isolation when enabled, separating circuits for balance reads and transaction broadcasts.

