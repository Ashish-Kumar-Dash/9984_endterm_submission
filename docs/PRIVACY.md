# Privacy: answering the zk-API hint

The problem statement (§8) asks three questions, starting from zk-API's unlinkable payments
([EF blog, Oct 2026](https://blog.ethereum.org/2026/10/01/introducing-zkapi)):

1. Under what assumptions does that unlinkability hold?
2. What could still link requests in practice?
3. What else is needed for prompt content, identity and communication patterns?

What each party receives today is in the README table "Privacy: who sees what". This page answers the three questions,
for zk-API and then for this system. Each claim is marked **[measured]** (a command here reproduces it), **[code]** (read
from the source, not captured from traffic), **[source]** (stated by the cited source) or **[inference]** (our
reasoning, not stated by any source).

## Our starting point: no prompt leaves the machine

By default the model runs on `127.0.0.1` (llama-server or Ollama). `LOCAL_ONLY` refuses any provider that leaves the
machine, and the Settings panel does not offer a remote model **[code]** (`settings.ts` `assertModelProviderAllowed`,
`settings-api.ts` `NOT_AVAILABLE`). So in the default setup there is no model host to pay, and nothing for zk-API to
hide. zk-API matters only for a remote model, which the model client supports but the app does not offer yet
(`docs/model-providers.md`).

The questions still apply to the parties we do talk to: the RPC node, MetaMask's provider and the public chain.

## 1. When zk-API's unlinkability holds

zk-API makes the *payment* unlinkable. One deposit funds a private note, and each session pays with a Groth16 proof
that does not reveal which note paid **[source]**. The server learns that a valid payment exists and how much a session
cost; the AI provider learns the prompts but not who pays **[source]**.

That holds only if all of these are true:

- **The proofs are sound and the setup is honest.** The checked-in trusted setup is single-party, with no MPC ceremony
  yet **[source]** ([protocol docs](https://zkapi.openanonymity.ai/docs/protocol)). Today that is trust in whoever ran
  the setup.
- **Many notes are active at the same time.** A proof hides which leaf paid, among the notes that could have paid then.
  Few active notes, or notes with distinctive deposit sizes or expiry dates, make the set small. No source gives its
  size **[inference]**.
- **The zk-API server and the AI provider do not share logs.** In direct mode the server knows proof → leased key and
  the provider knows key → prompts; together they rebuild proof → prompts **[inference]**.
- **The network hides the user.** The post says a stable IP lets the gateway correlate request patterns and recommends
  Tor with a fresh circuit per session **[source]**. zk-API does not provide this.
- **The prompts do not identify the user.** The post says shared prompt contents act as fingerprints **[source]**.
- **Deposit and payout addresses are not otherwise tied to the user.** The deposit is an ordinary public transaction
  **[source]**; a funding address from an exchange account names its owner **[inference]**.

## 2. What still links requests

### For zk-API

- **IP and timing** at the zk-API server and the provider **[source]**.
- **Prompt content:** names, places, writing style, reused context **[source]**. LLM-based matching re-identified 45%
  of users at 99% precision from their text ([Lermen et al., 2026](https://arxiv.org/abs/2602.16800)) **[source]**.
- **Everything under one leased key** is linked by the provider by construction **[inference]**.
- **The next authorisation after a settlement.** The deployed design is one chain: state → nullifier → new signed
  state. With few active notes, the next request after a settlement is probably the same user **[inference]**.
- **Amounts at close.** The chain shows the deposit and the total spent; the server knows each session's charge. A set
  of sessions whose charges add up to that total links a history to the payout address **[inference]**.
- **Usage shape:** token counts, latency, model choice, time of day
  ([ethresear.ch thread](https://ethresear.ch/t/zk-api-usage-credits-llms-and-beyond/24104)) **[source]**. Streamed
  responses also leak the prompt's topic to anyone who sees the encrypted traffic, often above 98% AUPRC
  ([Whisper Leak](https://arxiv.org/abs/2511.03675)) **[source]**.

### For this system

`pnpm experiment:linkability` simulates 20 users × 5 sessions against an RPC provider and reports how many same-user
request pairs a linker recovers (F1; 100% means every session is re-linked) and, for decoy-padded reads, how often its
guess of which of the 8 addresses is real is right (top-1; chance is 1/k = 12.5%). E is the gateway before 2026-11-20
(a new decoy cohort per session), E2 the gateway now (one cohort per account), E2L E2 with a 20x larger decoy pool:

| Setup | Linker reads | Pairwise F1 | Adjusted Rand Index (ARI) | Top-1 Guess Rate **[measured]** |
|---|---|---|---|---|
| A: Public RPC, stable home IP | Keyed / IP | 100.0% | 1.000 | n/a |
| B: Keyless Public RPC, stable IP | IP | 100.0% | 1.000 | n/a |
| C: Keyless + Tor, new exit per session | IP only | 18.5% | 0.135 | n/a |
| C: Keyless + Tor, new exit per session | Strong (address co-occurrence) | 100.0% | 1.000 | n/a |
| D: Role-Split + Tor | Read provider's log | 100.0% | 1.000 | n/a |
| E: Role-Split + per-session decoys + Jitter | Read provider's log | 29.4% | 0.284 | 0.0% |
| E: Role-Split + per-session decoys + Jitter | Colluding providers (merged logs) | 35.6% | 0.344 | 2.2% |
| E2: Role-Split + sticky decoy cohort + Jitter | Read provider's log | 100.0% | 1.000 | 0.0% |
| E2: Role-Split + sticky decoy cohort + Jitter | Colluding providers (merged logs) | 67.6% | 0.665 | 0.0% |
| E2L: E2 with a 2,000-sender pool | Read provider's log | 100.0% | 1.000 | 8.2% |
| E2L: E2 with a 2,000-sender pool | Colluding providers (merged logs) | 67.6% | 0.665 | **63.0%** |

What links, and why:

- **The request names the account.** A balance or nonce read carries your address, so hiding the IP does not hide who
  is asking **[measured]**.
- **The broadcast names the sender.** Anyone relaying a signed transaction recovers its sender, and a gas estimate
  names `from` **[measured]**.
- **Decoys: sticky cohorts trade session-linking for attribution.** The gateway pads account reads with 7 decoys
  (`decoyPadder.ts`): accounts that sent a transaction in a block it fetched, one fixed cohort per account, stored
  across runs **[code]**. With a new cohort per session (E), intersecting an account's batches leaves only the real
  address for 100% of users; with the sticky cohort (E2) for 0% **[measured]**. The price: identical batches let a read
  node link all of an account's sessions (F1 100%), which it could anyway by intersection, since the real address is in
  every batch. So decoys hide *which* account, not *that* the sessions are one account's **[measured]**.
- **Decoys do not survive collusion.** A colluding provider counts how often each of the 8 is named in broadcasts and gas
  estimates; the real account sends far more than a decoy, so with a large pool (E2L) the top-1 guess is right 63.0% of
  the time. E2's 0.0% holds only because 20 users draw from 100 decoys and share them **[measured]**. Worse, in 100% of
  padded reads exactly one of the 8 also appears as `from` in the verify provider's `eth_estimateGas` log, and it is
  the real one: read + verify collusion undoes padding outright (no adversary in the run exploits it yet) **[measured]**.
  Candidate fix, not built: sign with the builder's static gas limits (`STATIC_GAS_UPPER_BOUNDS`) instead of
  `eth_estimateGas`. Cost: a higher gas *limit*; under EIP-1559 only gas used is paid, but the wallet must hold limit x
  max fee, and MetaMask may still estimate through its own provider **[inference]**.
- **Receipt polling.** After a send, the orchestrator polls `eth_getTransactionReceipt` until it lands
  (`pipeline.ts` `waitForReceipt`), and MetaMask polls through its own provider. When polling stops matches a public
  block time; that linked IP to address for over 95% of users
  ([Time Tells All](https://arxiv.org/abs/2508.21440)) **[source]**. Not measured on our traffic.
- **Transaction details before approval (non-local tiers vs opt-in simulation).** On non-local tiers with default settings (`preSignSimulation: AUTO`), pre-sign simulation (`eth_simulateV1`) is skipped and `/api/fee` shows a static gas upper bound priced against generic `eth_feeHistory` — so `eth_estimateGas` is not called until after the user presses Confirm, and a rejected request leaks no recipient, amount, or calldata to the RPC node **[code]**. Allowance reads (`/api/allowances`) only run when explicitly requested by a panel, not per chat request **[code]**. If the user sets `preSignSimulation: ON` on a non-local tier, `eth_simulateV1` sends transaction parameters before confirmation.
- **MetaMask's provider.** On Sepolia MetaMask broadcasts through its own RPC unless you point it at the gateway
  (`docs/user-settings.md` §4) **[code]**.
- **On-chain fingerprint of the assertion batch.** A smart account that sends `[assertPre, action, assertPost]` calls
  the same public contract every time. That separates our users from other wallets on chain **[inference]**. It is the
  price of the on-chain backstop.
- **Session permissions** ([`session-permissions.md`](session-permissions.md)). Funding the session key from your
  account links the two on chain, and so does the delegation itself once it is redeemed: the first automatic payment
  publishes the delegation, with your address, the session address and the limit, period and expiry **[code]**. Every
  automatic payment is sent from the session address, so a provider that sees broadcasts sees the session address,
  not yours, as the sender, while the payment still moves your tokens **[code]**. On Sepolia, MetaMask's permissions
  screen and ERC-7715 request also tell MetaMask the session address and the scope **[code]**.
- **The chain itself:** sender, recipient, amount, gas and time are public for every transaction **[code]**.

## 3. What else is needed, and what we do

| Channel | Protection | Status |
|---|---|---|
| Prompt content | Model on this machine by default; `LOCAL_ONLY` refuses a provider that leaves it | **[code]** |
| Prompt content | The model never sees an address, amount or key, only handles (`$addr_1`, `$amt_1`); secrets block the request, also when URL-, hex-, entity- or escape-encoded, reversed or in ROT13 | **[code]**; `sanitizer/test/decoded-views.test.ts`; the runtime DLP table in `results/canary_tests.md` lists what is still missed |
| Prompt content (remote model) | Values and contact labels become aliases (`<ADDR_1>`, `<NAME_1>`), and the user approves a preview of the exact body | **[code]** in the model client only; not offered by the app |
| Identity on chain | Native transfers carry empty calldata; ERC-20 calldata comes from fixed templates with no free-form field, so a note has nowhere to go (policy R10 states the rule; its input is constant because the builder cannot violate it) | **[code]** |
| Identity on chain | All Chainlink feeds of the chain are read at once, so the RPC does not learn which token a USD amount was for | **[code]** |
| Identity at rest | Audit log in SQLCipher; request text kept only as an HMAC unless transcripts are on; every string, and crash traces, pass `redactSecrets` (phrases, encodings, your accounts' keys) before they are written | **[code]**; `orchestrator/test/audit-redaction.test.ts` |
| Network: which account | Decoy-padded reads: balance, nonce, code, token balance and allowance go out in batches of 8 with a fixed cohort of recent senders, stored per account. Hides the account from a read provider alone; not from a provider that also sees broadcasts, and not for receipts or other `eth_call` reads. Your own node or private information retrieval would remove the leak | **[code]** in `decoyPadder.ts`, `RpcBackendManager`; `egress/test/decoy-hardening.test.ts` |
| Network: IP | Opt-in Tor (`Broadcast: Through Tor`) routes this app's non-local RPC traffic through `socks5h://127.0.0.1:9050` with strict fail-closed (`fallbackOnUnreachable: false`), with fresh SOCKS credentials per account connection so Tor gives each its own circuits. Not covered: Helios (it connects upstream outside the proxy, so it is not used while Tor is on and reads are UNVERIFIED), and MetaMask unless it uses the app's gateway network (its built-in Sepolia and its background traffic use MetaMask's provider) | **[code]** in settings, `CentralEgress`, `RpcBackendManager`; `egress/test/tor-coverage.test.ts` |
| Network: timing | Bounded pre-read (`20`–`150 ms`) and pre-broadcast (`100`–`600 ms`) jitter on non-local tiers when `TOR` or `trafficJitter: ON` is enabled; never delays local Anvil | **[code]** in `JitterManager`, `RpcBackendManager` |
| Network: role split | On by default with built-in public providers (`DEFAULT_ROLE_SPLIT`); `ROLE_SPLIT_*_RPCS` chooses others (distinct hostnames, overlaps refused), `ROLE_SPLIT=off` disables it. Cross-check witnesses come from the same role, so a read provider never sees a receipt lookup. The broadcast provider always sees the sender | **[code]** in `RoleSplitManager`, `RpcBackendManager`; `egress/test/decoy-hardening.test.ts` |
| Network: pre-approval leakage | On non-local tiers by default: `eth_simulateV1` is skipped (`preSignSimulation: AUTO`), `/api/fee` uses static gas upper bounds + `eth_feeHistory`, and `eth_estimateGas` runs only after Confirm | **[code]** in `settings`, `ports.ts`, `server.ts` |
| Network: prompt shape (remote model) | Non-streamed responses, fixed size buckets | Not built |

## 4. Addressing On-Chain Graph Disclosure: Stealth Addresses & Privacy Pools

While the egress gateway and active decoys prevent network-level attribution by RPC nodes and internet eavesdroppers, the Ethereum base layer is an open ledger. Standard transfers reveal `[sender, recipient, asset, amount]` to the world.

To address the zk-API prompt (§8) and achieve end-to-end payment privacy, two complementary cryptographic primitives are integrated into the architecture roadmap:

### 1. ERC-5564 Stealth Addresses
- **Mechanism:** The recipient publishes a stealth meta-address containing two secp256k1 public keys: a spending key $K_{\text{spend}}$ and a viewing key $K_{\text{view}}$.
- **One-Time Derivation:** When sending funds, the sender generates an ephemeral private key $r$, computes ephemeral public key $R = r \cdot G$, and computes the shared ECDH secret:
  $$S = r \cdot K_{\text{view}} = k_{\text{view}} \cdot R$$
- **Stealth Address Generation:** The sender derives a one-time stealth destination address:
  $$P = K_{\text{spend}} + \text{hash}(S) \cdot G$$
- **On-Chain Announcement:** The transaction sends funds directly to $P$, emitting an announcement event via the ERC-5564 announcer registry containing $R$.
- **Unlinkability:** An observer analyzing the blockchain sees a transfer to a fresh, random address $P$ with no prior history or cryptographic connection to the recipient. Only the recipient (holding $k_{\text{view}}$) can identify that $P$ belongs to them and derive the private key $p = k_{\text{spend}} + \text{hash}(S)$ to spend the funds.

### 2. Zero-Knowledge Privacy Pools (ERC-5564 + zk-SNARKs)
- For hiding the sender and deposit history, funds are routed through an on-chain Privacy Pool (e.g. 0xbow / Privacy Pools v2).
- Users deposit funds into a Merkle tree of commitments. When withdrawing or paying a counterparty, the user produces a Groth16 zk-SNARK proving membership in an honest subset (excluding sanctioned or tainted addresses) without revealing which commitment is being spent.
- Calldata privacy: Native transfers carry zero calldata; policy rule R10 blocks notes or memos from entering calldata. Together with outcome assertions, transaction execution remains private and safe.

The network rows that matter most are still partial: against an RPC provider, this system is linkable in every
configuration we measured except a read provider that never sees broadcasts. Decoys and the role split are what keep
the read provider in that position.

## Reproduce

```bash
pnpm experiment:linkability   # writes results/linkability.md (10 seeds, about a minute)
pnpm test:canary              # secrets across raw, hex, base64, URL-encoded and split encodings
```

The linkability run is a simulation: synthetic users, a mock chain, and a 16-exit Tor model. It shows which mechanism
links a request, not how private a real user is on mainnet.
