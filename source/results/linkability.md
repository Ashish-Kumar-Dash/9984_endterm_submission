# RPC Unlinkability Adversary Experiment Report

**Timestamp:** 2026-12-03T21:13:44.624Z  
**Configuration:** 10 seeds | 20 synthetic users | 5 sessions/user | 10 actions/session  

## 1. Headline Results Matrix

Mean ± standard deviation over seeds. Top-1 Guess Rate is measured over decoy-padded read batches only (column "Padded reads", per seed); "n/a" means the adversary's log holds no padded batch.

| Condition | Adversary | Pairwise Precision | Pairwise Recall | Pairwise F1 | Adjusted Rand Index (ARI) | Top-1 Guess Rate | Padded reads | Overhead | Failures |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **A (Keyed + Stable IP)** | weak | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | n/a | 0 | 1.00x | 0.0 |
| **A (Keyed + Stable IP)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | n/a | 0 | 1.00x | 0.0 |
| **B (Keyless + Stable IP)** | weak | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | n/a | 0 | 1.00x | 0.0 |
| **B (Keyless + Stable IP)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | n/a | 0 | 1.00x | 0.0 |
| **C (Keyless + Tor)** | weak | 15.7% ± 0.9% | 22.5% ± 1.1% | 18.5% ± 0.9% | 0.135 ± 0.010 | n/a | 0 | 1.00x | 0.0 |
| **C (Keyless + Tor)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | n/a | 0 | 1.00x | 0.0 |
| **D (Role-Split + Tor)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | n/a | 0 | 0.60x | 0.0 |
| **D (Role-Split + Tor)** | collusion | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | n/a | 0 | 1.00x | 0.0 |
| **E (Role-Split + per-session decoys + Jitter)** | strong | 100.0% ± 0.0% | 17.2% ± 0.0% | 29.4% ± 0.0% | 0.284 ± 0.000 | 0.0% ± 0.0% | 600 | 0.60x | 0.0 |
| **E (Role-Split + per-session decoys + Jitter)** | collusion | 100.0% ± 0.0% | 21.6% ± 0.0% | 35.6% ± 0.0% | 0.344 ± 0.000 | 2.2% ± 1.4% | 600 | 1.10x | 0.0 |
| **E2 (Role-Split + sticky decoy cohort + Jitter)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 0.0% ± 0.0% | 600 | 0.60x | 0.0 |
| **E2 (Role-Split + sticky decoy cohort + Jitter)** | collusion | 100.0% ± 0.0% | 51.0% ± 0.0% | 67.6% ± 0.0% | 0.665 ± 0.000 | 0.0% ± 0.0% | 600 | 1.10x | 0.0 |
| **E2L (E2 with a 2,000-sender decoy pool)** | strong | 100.0% ± 0.0% | 100.0% ± 0.0% | 100.0% ± 0.0% | 1.000 ± 0.000 | 8.2% ± 2.1% | 600 | 0.60x | 0.0 |
| **E2L (E2 with a 2,000-sender decoy pool)** | collusion | 100.0% ± 0.0% | 51.0% ± 0.0% | 67.6% ± 0.0% | 0.665 ± 0.000 | 63.0% ± 14.7% | 600 | 3.00x | 0.0 |

---

## 2. What the Table Shows

The weak adversary groups requests by API key or exact source IP. The strong adversary reads one observer's log: the single provider in A-C, the read observer alone in D and E*. It links requests by API key, by non-Tor IP within 15 minutes, by the one address a request names (or the one known sender among several), by a nonce read followed within 60 s by a broadcast from that address, and by identical padded address sets; in a padded batch its top-1 guess is the address it has seen most often. The collusion adversary runs the same heuristics over the merged read, verify and broadcast logs.

1. **The request names the account.** `eth_getBalance` and `eth_getTransactionCount` carry the user's address. Tor alone (C) leaves the strong adversary's F1 at 100.0%, and role split alone (D) at 100.0% for the read observer and 100.0% under collusion.

2. **How decoys are simulated.** In E, E2 and E2L every balance and nonce read is one JSON-RPC batch of k = 8 addresses: the real one and 7 decoys. Decoys come from a pool of background addresses (100 for E and E2, 2,000 for E2L), each of which sends 1 background `eth_sendRawTransaction` through the broadcast observer during the run. So decoys are senders on the simulated chain, but each sends 1 transaction per run where a user sends 10.0, and a decoy never calls `eth_estimateGas`, which a user does 10.0 times per run. A user's address is named in 30.0 padded reads per run; a decoy is named in the reads of every cohort it belongs to.

3. **Per-session versus sticky cohorts.** E draws a new decoy cohort each session (the gateway's behaviour before the sticky-cohort change), so a user's padded reads show 5.0 distinct address sets on average; E2 draws one cohort per account and reuses it (the gateway now), so they show 1.0. The read observer links batches with the same address set: its recall is 17.2% in E and 100.0% in E2. A sticky cohort therefore lets a read node tie all of an account's sessions together as one of 8 addresses, where a per-session cohort ties only reads within a session. What the sticky cohort stops is intersection: if an observer ties an account's sessions together by other means (a stable IP, as in B, would), intersecting a user's address sets leaves only the real address for 100.0% of users in E and 0.0% in E2.

4. **Which address is real, read observer alone.** Top-1 is 0.0%, below chance (1/k = 12.5%) in E, 0.0%, below chance (1/k = 12.5%) in E2 and 8.2%, below chance (1/k = 12.5%) in E2L. The guess is the most-seen address. With a 100-address pool, cohorts of different users share decoys (a decoy appears in the reads of 1.83 users on average in E2, 6.07 in E), and a shared decoy is read more often than the real address, which pulls the guess off it. With 2,000 senders (1.03 users per decoy), cohorts rarely overlap, most batches' 8 addresses are read equally often, and the guess falls to the batch order, which is shuffled.

5. **Which address is real, under collusion.** Top-1 is 2.2%, below chance (1/k = 12.5%) in E, 0.0%, below chance (1/k = 12.5%) in E2, 63.0%, above chance (1/k = 12.5%) in E2L. Merging the verify and broadcast logs adds the gas estimates and broadcasts that name the real address: per run it is named 50.0 times in all, a decoy on average 43.0 times in E, 55.8 in E2 and 32.0 in E2L (its reads in every cohort it belongs to, plus its one background transaction). The real address is named strictly more often than every decoy in its batch in 2.2% of E's padded reads, 0.0% of E2's padded reads, 63.0% of E2L's padded reads, and the frequency guess follows that. So decoys do not hold the collusion guess to chance in E2L. E2 and E2L differ only in pool size: E2 stays low because decoys shared between users' cohorts are read more often than the real address, not because of the cohort design; once cohorts stop overlapping (E2L), the real address's gas-estimate and broadcast records make it the most-seen address in its batch.

   An adversary stronger than the ones run here would do better still: in 100.0% (E), 100.0% (E2), 100.0% (E2L) of padded reads exactly one of the 8 addresses also appears in the verify observer's `eth_estimateGas` log, and it is the real one. Decoy padding hides which address is real from a read node that does not collude; in this simulation it does not survive collusion between the read and verify providers, because gas estimates are not padded.

6. **Cost.** A padded read names 8 addresses instead of one but is a single request, so the Overhead column (requests logged per real action, in that adversary's view) does not grow with k; under collusion it includes the background senders' transactions. Bytes sent and RPC compute are not measured.

---

## 3. Limitations & Real-World Caveats

* **Scale and pool size:** 20 synthetic users x 5 sessions x 10 actions per seed, decoys from 100 (E, E2) or 2,000 (E2L) simulated senders. The gateway draws from the senders of Sepolia blocks it fetched (a ring of up to 512, refreshed every 5 minutes), one cohort per account; how often two wallets' cohorts overlap depends on how many wallets draw from the same blocks, which is not modelled: E2 (decoys shared by 1.83 users on average) and E2L (1.03) are two points on that range.
* **Decoy activity:** each background sender sends 1 transaction per run and does nothing else. Real senders vary in activity. The mock chain answers every address with the same balance and nonce, so response content is not a signal here; on a real chain a decoy's nonce changes when it sends.
* **Sessions and restarts:** the gateway keeps a cohort across restarts in a file; the simulation has 5 sessions per user and no restarts, so E2's cohort is simply kept in memory for the run.
* **Tor model:** per-session IP rotation sampled from a 16-node exit pool; the strong adversary does not link on a public Tor exit. Guard pinning and circuit timing are not modelled.
* **Adversaries are heuristics, not optimal:** they use no response sizes, no behavioural timing beyond the 60 s nonce-to-broadcast and 15-minute IP windows, and not the gas-estimate intersection of item 5. Synthetic users follow a fixed 10-action rhythm.
* **Failures:** the runner does not enable failure injection, so the Failures column is 0 by construction. Latency is on a virtual clock and not reported.
