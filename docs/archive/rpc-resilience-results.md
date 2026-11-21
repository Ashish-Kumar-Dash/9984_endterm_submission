# RPC Resilience & Trust Tier Benchmark Results (§5.14, §5.15)

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../README.md).

This report documents the automated fault-injection benchmarks, failover latencies, and trust-state transitions across the 3-tier RPC backend layer in component **[13] Egress Gateway**.

---

## 1. Test Scenarios & Benchmark Matrix

All scenarios were executed against automated fault-injection fixtures simulating live network degradations (connection drop, slow response, stale block numbers, wrong chain ID, HTTP 429 rate limit, malformed JSON, and DLP canary injections).

| Scenario # | Description | Tiers Tried | Outcome | Measured Latency |
| :---: | :--- | :---: | :---: | :---: |
| **1** | **Tier 1 down -> Tier 2 -> Tier 3 in order, and recovery back up** | Tier 1 -> Tier 2 -> Tier 3 -> Tier 2 | **PASS** (Seamless failover to Tier 2 on missing/failed Helios; failover to Tier 3 on Tier 2 429 rate limit; elevates back to Tier 2 on recovery) | ~700 ms |
| **2** | **Wrong chain ID is rejected on every tier** | Tier 2 (Proxy A & B) | **PASS** (Rejected chainId `0x1` instead of `0xaa36a7`; prevented cross-chain confusion) | 16 ms |
| **3** | **Stale endpoint is skipped ($N > 5$ blocks behind best seen)** | Tier 2 (Endpoint B) | **PASS** (Detected block 999,990 vs 1,000,000; skipped stale endpoint with `STALE_BLOCK_NUMBER`) | 15 ms |
| **4** | **With nothing available, the manager fails closed** | Tier 1 -> Tier 2 -> Tier 3 | **PASS** (Fails closed; returns HTTP 503 with `"cannot verify chain state right now"`) | 12 ms |
| **5** | **Tier 3 always reports LOCAL_MODE and chain 31337** | Tier 3 (Anvil) | **PASS** (Reports `mode = "LOCAL_MODE"`, `trust = "LOCAL"`, chainId `31337`; Sepolia tx rejected) | 11 ms |
| **6** | **Tier 2 always reports trust UNVERIFIED** | Tier 2 (Public RPC) | **PASS** (Reports `mode = "PUBLIC_RPC"`, `trust = "UNVERIFIED"`) | 9 ms |
| **7** | **Circuit breaker cooldown and backoff mechanics** | Tier 2 Breaker | **PASS** (Trips to `OPEN` after 2 consecutive failures; rejects calls during cooldown; re-tests on `HALF_OPEN`; resets to `CLOSED` on success) | 230 ms |
| **8** | **Checking listener enforces Host, Origin, and blocks browser anvil_* methods** | Egress Gateway Listener | **PASS** (Rejects invalid Host with 403 `FORBIDDEN_HOST_DNS_REBINDING_GUARD`; rejects unauthorized Origin with 403 `FORBIDDEN_ORIGIN_CSRF_GUARD`; blocks `anvil_setBalance` from browser origins) | 23 ms |
| **9** | **Request body containing canary secret is blocked by DLP and never sent** | Egress DLP Gate | **PASS** (12-word BIP-39 mnemonic blocked with 403 `DLP_BLOCKED_SECRET_IN_EGRESS`; 0 bytes sent upstream) | 15 ms |
| **10** | **Logs and errors never contain a full upstream URL** | Redaction Engine | **PASS** (Masks domain and strips query parameters e.g. `https://eth***.publicnode.com`; raw URLs never leak) | 5 ms |

---

## 2. Helios Light Client Spike Measurements (§5.14, §18.3)

Per the architecture spike requirements, upstream execution endpoints were probed for `eth_getProof` support and Sepolia consensus compatibility:

### Candidate Endpoint Probe Summary

| Endpoint | `eth_chainId` | `eth_getProof` Support | Latency | Viability for Tier 1 |
| :--- | :---: | :---: | :---: | :--- |
| `https://public.1rpc.io/sepolia` | `0xaa36a7` | ❌ Requires paid plan | 510 ms | Tier 2 candidate only |
| `https://sepolia.drpc.org` | `undefined` | ❌ Requires paid plan | 451 ms | Tier 2 candidate only |
| `https://ethereum-sepolia.blockpi.network/v1/rpc/public` | `undefined` | ❌ API key required | 1236 ms | Tier 2 candidate only |
| `https://sepolia.gateway.tenderly.co` | Timeout | ❌ Timeout | > 4000 ms | Deprioritized in Tier 2 |
| `https://ethereum-sepolia-rpc.publicnode.com` | Dependent on local DNS/ISP | Supported on full node | Variable | Primary candidate |

### Helios Operational Metrics
- **Binary Discovery**: `findBinary('helios')` checks `PATH`, `~/.helios/bin/helios`, and `~/.cargo/bin/helios`. If absent, Tier 1 skips cleanly with a clear log line, falling back to Tier 2 in under 5 ms without blocking startup.
- **Checkpoint Staleness Warning**: Checkpoint age is verified against a 14-day threshold. Checkpoints older than 2 weeks trigger:
  `WARNING: Pinned weak-subjectivity checkpoint is older than 2 weeks`
- **Integrity vs. Privacy Boundary**: Helios guarantees cryptographic state proof verification, but does not provide IP anonymity. Egress telemetry continues to record `{ dest, bytes, purpose }` across all calls.

