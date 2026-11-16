# RPC Unlinkability Adversary Experiment Report

**Timestamp:** 2026-11-16T18:03:04.096Z  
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
| **E (Role-Split + Decoys + Jitter)** | collusion | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 100.0% ± 0.0% | 1.00x | 0.0 |

---

## 2. Failure Analysis: Why the Strong Adversary Still Links

The weak adversary groups by API key or exact IP only, so Tor's fresh exit per session defeats it. The strong adversary also reads what the provider sees inside each request:

1. **The request names the account:** `eth_getBalance` and `eth_getTransactionCount` carry the user's address. Tor (C) and role-split endpoints (D) change which IP or which provider sees a request, not what it says, so every read of one address is linked across sessions.

2. **The broadcast names the sender:** a provider recovers the sender of every raw transaction it relays (ecrecover), and `eth_estimateGas` names `from`. A request naming several addresses is attributed to the one of them this observer has seen send.

3. **Decoys hold only against an observer that never sees the sender:** in E the read provider alone links nothing. Once it colludes with the broadcast provider, each padded read holds exactly one address that has sent a transaction, so the decoys fall away.

---

## 3. Limitations & Real-World Caveats

* **Simulation Scale:** The experiment runs $N=20$ synthetic users over $5$ sessions each ($1,000$ actions per seed). In real Ethereum networks with millions of accounts, the decoy candidate pool is much larger, which improves decoy resistance.
* **Tor Model:** Tor is modelled as per-session IP rotation sampled from a 16-node exit pool. In live Tor deployments, timing characteristics and guard relay pinning introduce additional statistical correlation risks.
* **Decoy Pool:** decoys come from 100 synthetic addresses that never send a transaction. Anyone reading the public chain can tell them from real users; the isolated E observer here does not use the chain, so E's isolated row is a best case. Useful decoys must be active accounts.
* **Top-1 Guess Rate** counts every request naming more than one address (gas estimates as well as decoy batches). The weak adversary makes no guesses, hence 0%.
* **Traffic Flow Lower Bound:** Because our synthetic user actions follow clean procedural rhythms without human mouse pauses, the measured linkability numbers represent a lower bound on leakage; human behavioral patterns (e.g. typing speed and diurnal activity) provide further correlation vectors in practice.
