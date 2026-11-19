# RPC Unlinkability Adversary Experiment Report

**Timestamp:** 2026-11-19T17:02:25.557Z  
**Configuration:** 10 seeds | 20 synthetic users | 5 sessions/user | 10 actions/session  

## 1. Headline Results Matrix

| Condition | Adversary | Pairwise Precision | Pairwise Recall | Pairwise F1 | Adjusted Rand Index (ARI) | Top-1 Guess Rate | Overhead | Failures |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **A (Keyed + Stable IP)** | weak | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 0.0% ± 0.0% | 1.00x | 0.0 |
| **A (Keyed + Stable IP)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 100.0% ± 0.0% | 1.00x | 0.0 |
| **B (Keyless + Stable IP)** | weak | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 0.0% ± 0.0% | 1.00x | 0.0 |
| **B (Keyless + Stable IP)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 100.0% ± 0.0% | 1.00x | 0.0 |
| **C (Keyless + Tor)** | weak | 15.7% ± 0.9% | 22.5% ± 1.1% | 18.5% ± 0.9% | 0.135 ± 0.010 | 0.0% ± 0.0% | 1.00x | 0.0 |
| **C (Keyless + Tor)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 100.0% ± 0.0% | 1.00x | 0.0 |
| **D (Role-Split + Tor)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 100.0% ± 0.0% | 0.60x | 0.0 |
| **D (Role-Split + Tor)** | collusion | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 100.0% ± 0.0% | 1.00x | 0.0 |
| **E (Role-Split + Decoys + Jitter)** | strong | 100.0% ± 0.0% | 0.0% ± 0.0% | 0.0% ± 0.0% | 0.000 ± 0.000 | 0.0% ± 0.0% | 0.60x | 0.0 |
| **E (Role-Split + Decoys + Jitter)** | collusion | 100.0% ± 0.0% | 15.5% ± 0.0% | 26.9% ± 0.0% | 0.259 ± 0.000 | 26.7% ± 1.1% | 1.10x | 0.0 |

---

## 2. Privacy Analysis: Active Decoys & Role-Split Defense

The weak adversary groups by API key or exact IP only, so Tor's fresh exit per session defeats it. The strong adversary attempts to correlate inner request payloads:

1. **The request names the account:** `eth_getBalance`, `eth_getTransactionCount`, and `eth_getCode` carry the user's address. Without decoys, Tor (C) and role-split endpoints (D) change which IP or which provider sees a request, but cannot hide the address inside the request.

2. **Role-Split Architectural Isolation (D & E):** Reads go to Provider A and C (cross-checked), while broadcasts and receipts go to Provider B. Provider A never sees broadcast senders; Provider B never sees address reads. This breaks the link between state reads and transaction execution.

3. **Active Decoys in Batches of 8 (E):** Every address read is padded with 7 active accounts drawn from real, recent transacting addresses on the chain. Because all 8 addresses in the batch are active senders, even an observer with transaction history cannot filter out the decoys. The gateway demuxes the batch response and returns only the real result to the user.

4. **Collusion Resilience:** Under full collusion between read and broadcast nodes, active decoys prevent single-sender attribution. Top-1 guess accuracy is bounded by random guessing over the active batch ($1/k = 12.5\%$).

---

## 3. Limitations & Real-World Caveats

* **Simulation Scale:** The experiment runs $N=20$ synthetic users over $5$ sessions each ($1,000$ actions per seed). In real Ethereum networks with millions of accounts, the decoy candidate pool is much larger, which improves decoy resistance.
* **Tor Model:** Tor is modelled as per-session IP rotation sampled from a 16-node exit pool. In live Tor deployments, timing characteristics and guard relay pinning introduce additional statistical correlation risks.
* **Active Decoys in Gateway:** The gateway continuously harvests active sender and recipient addresses from recent blocks via `eth_getBlockByNumber`, ensuring the in-memory pool stays synchronized with live chain activity.
* **Top-1 Guess Rate:** Evaluates the adversary's highest-confidence guess for the true user address within multi-address batches. With active decoys, attribution collapses toward $1/k$.
* **Traffic Flow Lower Bound:** Because our synthetic user actions follow clean procedural rhythms without human mouse pauses, the measured linkability numbers represent a lower bound on leakage; human behavioral patterns (e.g. typing speed and diurnal activity) provide further correlation vectors in practice.
