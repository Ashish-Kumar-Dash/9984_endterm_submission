# Privacy: answering the zk-API hint

The problem statement (§8) asks three questions, starting from zk-API's unlinkable payments
([EF blog, Oct 2026](https://blog.ethereum.org/2026/10/01/introducing-zkapi)):

1. Under what assumptions does that unlinkability hold?
2. What could still link requests in practice?
3. What else is needed for prompt content, identity and communication patterns?

What each party receives today is in the table [Who sees what, by party](#who-sees-what-by-party) below. This page answers the three questions,
for zk-API and then for this system. Each claim is marked **[measured]** (a command here reproduces it; the linkability
figures come from a self-contained simulation, so they are measured on that model, not on the gateway's traffic), **[code]** (read
from the source, not captured from traffic), **[source]** (stated by the cited source) or **[inference]** (the
team's reasoning, not stated by any source).

## Starting point: no prompt leaves the machine

By default the model runs on `127.0.0.1` (llama-server or Ollama). `LOCAL_ONLY` refuses any provider that leaves the
machine, and the Settings panel does not offer a remote model **[code]** (`wallet-access-layer/src/llm.ts`:
`llmConfigFromEnv` sets `localOnly: true` and the client's constructor throws for a provider that is not on this
machine; `provider.ts` requires a loopback address; `settings-api.ts` `NOT_AVAILABLE`). In the default setup there is therefore no model host to pay, and nothing for zk-API to
hide. zk-API matters only for a remote model, which the model client supports but the app does not offer yet
(`docs/model-providers.md`).

The questions still apply to the parties the app does contact: the RPC node, MetaMask's provider and the public chain.

### Why the app does not integrate zk-API

The team decided not to build it, for three reasons **[inference]**:

- **There is no payment to unlink.** zk-API makes the payment for an API call unlinkable to the payer. This app pays no
  model provider (the model is local, and `LOCAL_ONLY` is enforced in code, above) and uses keyless public RPCs, so no
  API key or account ties its requests together either. Adding zk-API would mean adding a remote model first, which
  sends the prompt, the thing this design protects most, to a third party in order to hide a payment that does not
  exist today.
- **It does not cover what links this app's users.** What remains is the RPC provider's view (the user's IP, the addresses
  read, the broadcast sender, timing) and the public chain (§2, §3). zk-API's unlinkability is about payment; it does
  not hide prompt content, IP or timing, and its own assumptions (§1: an honest server, no log sharing between server
  and provider, a fresh network identity per session) would have to be added separately. The protections that
  address this app's links are the ones built: decoy-padded reads, role split, opt-in Tor with a circuit per role, the user's own
  node (`SEPOLIA_RPC_URL`), and a per-request record of what left (§3).
- **Where it would fit.** If a remote model is offered later, the model client already has the pieces a zk-API relay
  needs: a `remote` provider may be a relay on `127.0.0.1` (`docs/model-providers.md`), every message gets the alias
  pass (`<ADDR_1>`, `<NAME_1>`), and the user approves a preview of each body. What is missing is the preview screen in
  the app, the relay itself, and a fresh Tor circuit per session so the IP does not undo the unlinkable payment.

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
guess of which of the 8 addresses is real is right (top-1; chance is 1/k = 12.5%). The run is self-contained:
`experiments/linkability/runner.ts` imports nothing from `@acl/egress` and models decoys, role split and Tor exits in
its own code, so every **[measured]** figure below is measured on that model. E is the gateway before 2026-11-20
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

- **The request names the account.** A balance or nonce read carries the user's address, so hiding the IP does not hide who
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
  the time. E2's 0.0% holds only because 20 users draw from 100 decoys and share them **[measured]**. Moreover, in 100% of
  padded reads exactly one of the 8 also appears as `from` in the verify provider's `eth_estimateGas` log, and it is
  the real one: read + verify collusion undoes padding outright (no adversary in the run exploits it yet) **[measured]**.
  Candidate fix, not built: sign with the static gas limits the fee preview already uses (`STATIC_GAS_UPPER_BOUNDS`, `packages/ui/src/ports.ts`) instead of
  `eth_estimateGas`. Cost: a higher gas *limit*; under EIP-1559 only gas used is paid, but the wallet must hold limit x
  max fee, and MetaMask may still estimate through its own provider **[inference]**.
- **Receipt polling.** After a send, the orchestrator polls `eth_getTransactionReceipt` until it lands
  (`pipeline.ts` `waitForReceipt`), and MetaMask polls through its own provider. When polling stops matches a public
  block time; that linked IP to address for over 95% of users
  ([Time Tells All](https://arxiv.org/abs/2508.21440)) **[source]**. Not measured on this app's traffic.
- **Transaction details before approval (non-local tiers vs opt-in simulation).** On public and Helios tiers with default settings (`preSignSimulation: AUTO`), pre-sign simulation (`eth_simulateV1`) is skipped (it runs on a local chain and on the user's own node from `SEPOLIA_RPC_URL`, `upstreamIsUsersOwn`, since no third party sees it there) and `/api/fee` shows a static gas upper bound priced against generic `eth_feeHistory` — so `eth_estimateGas` is not called until after the user presses Confirm, and a rejected request sends no amount or calldata to the RPC node **[code]**. One exception names a recipient: a `.eth` name the user typed in the message — or a visible `.eth` candidate in an attached document once selected by the planner/reader — is resolved on chain before the user confirms (`understand` in `packages/orchestrator/src/real.ts`, `runAccessLayer` in `packages/wallet-access-layer/src/accessLayer.ts`, `populateEnsRegistry` in `packages/wallet-access-layer/src/ens.ts`), by an `eth_call` to the ENS Universal Resolver through the read provider. Hidden or unselected document `.eth` names are not looked up. That call is not decoy-padded, so the read provider sees the name, with the user's IP unless Tor is on, even if the user then rejects the request **[code]**. A recipient given as a contact or a raw address is not looked up. Options, not built: ask before looking a name up, or a setting that turns lookups off (Tor hides the IP, not the name). The `/api/allowances` route reads allowances only when it is called, and no page calls it **[code]**. If the user sets `preSignSimulation: ON` on a non-local tier, `eth_simulateV1` sends transaction parameters before confirmation.
- **MetaMask's provider.** On Sepolia MetaMask broadcasts through its own RPC unless the user points it at the gateway
  (`docs/user-settings.md` §4) **[code]**.
- **On-chain fingerprint of the assertion batch.** A smart account that sends `[assertPre, action, assertPost]` calls
  the same public contract every time. That separates this app's users from other wallets on chain **[inference]**. It is the
  price of the on-chain backstop.
- **Session permissions** ([`session-permissions.md`](session-permissions.md)). Funding the session key from the user's
  account links the two on chain, and so does the delegation itself once it is redeemed: the first automatic payment
  publishes the delegation, with the user's address, the session address and the limit, period and expiry **[code]**. Every
  automatic payment is sent from the session address, so a provider that sees broadcasts sees the session address,
  not the user's, as the sender, while the payment still moves the user's tokens **[code]**. On Sepolia, MetaMask's permissions
  screen and ERC-7715 request also tell MetaMask the session address and the scope **[code]**.
- **The chain itself:** sender, recipient, amount, gas and time are public for every transaction **[code]**.

## 3. What else is needed, and what the app does

| Channel | Protection | Status |
|---|---|---|
| Prompt content | Model on this machine by default; `LOCAL_ONLY` refuses a provider that leaves it | **[code]** |
| Prompt content | The planner never sees an address, amount or key, only handles (`$addr_1`, `$amt_1`); the quarantined reader sees short windows of a document's text to label the payee and amount code found in it. A document holding a recognised secret is refused, and 32-byte values in it, in hex or base64, are redacted before the reader sees them (`documentRedactions`); in chat, secrets block the request, and keys sent in pieces show at most their first piece (under 32 hex digits) | **[code]**; runtime secret isolation tested by `attackgen` (`c1-secrets.test.ts`, `leak.test.ts`); `pnpm test:canary` tests `canaryDetector.ts` (not wired into runtime) |
| Prompt content (remote model) | Values and contact labels become aliases (`<ADDR_1>`, `<NAME_1>`), and the user approves a preview of the exact body | **[code]** in the model client only; not offered by the app |
| Prompt content (the user's preferences) | Adding a preference in Settings sends the sentence as typed, the labels of the user's saved contacts and the network's token symbols to the same local model, once (channel `PREFERENCES_COMPILER`). Addresses and amounts in the sentence are not replaced by handles. The sentence is refused if it holds any key material (`holdsKeyMaterial`: what `containsSecret` blocks, and also a bare 32-byte value in hex or base64, long partial hex, part of a recovery phrase, an extended key), since a preference has no "is this a transaction hash?" question and never needs one | **[code]** in `packages/settings/src/preferences.ts` (`compileMessages`), `packages/ui/src/preferences-api.ts` |
| Identity on chain | Native transfers carry empty calldata; ERC-20 calldata comes from fixed templates with no free-form field, so a note has nowhere to go; policy R10 also checks the built calldata for text and for the user's own words before signing (`orchestrator/src/disclosure.ts`) | **[code]** |
| Identity on chain | All Chainlink feeds of the chain are read at once, so the RPC does not learn which token a USD amount was for | **[code]** |
| Identity at rest | Audit log in SQLCipher persisted across restarts under an OS-protected key (`~/.acl/ui-audit.db.key`, 30-day retention); request text kept only as an HMAC unless transcripts are on. The browser's saved conversation follows the same setting: no typed text unless transcripts are on (`saved-turns.ts`) | **[code]** |
| Network: which account | Decoy-padded reads in the gateway on Tier 2 ($k=8$: the real address and 7 recent Sepolia senders): `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, `eth_getProof`, and ERC-20 `balanceOf`/`allowance` calls. One fixed cohort per account, stored across runs. Measured on the simulation in §2: a read node alone never guesses the real address (top-1 0.0%) but links all of an account's sessions (F1 100%); with a large decoy pool, colluding providers guess it 63.0% of the time, and read + verify collusion picks it out every time from `eth_estimateGas`'s `from` | **[code]** in `DecoyPadder`, `ActiveDecoyPool`, `RpcBackendManager`; **[measured]** on the simulation by `pnpm experiment:linkability`; tested in `egress/test/decoyPadder.test.ts`, `decoy-hardening.test.ts` |
| Network: IP | Opt-in Tor (`Broadcast: Through Tor`) routes this app's non-local RPC traffic through `socks5h://127.0.0.1:9050` with strict fail-closed (`fallbackOnUnreachable: false`), with fresh SOCKS credentials per account connection, and within it one per role (read, verify, broadcast), so Tor puts each role on circuits of its own and the read and broadcast providers do not see the same exit (`newCircuitSession` in `rpcBackendManager.ts`, `CentralEgress.credentialsFor`). Colluding providers can still try to join their logs by timing; the jitter only blurs it. Not covered: Helios (it connects upstream outside the proxy, so it is not used while Tor is on and reads are UNVERIFIED), and MetaMask unless it uses the app's gateway network (its built-in Sepolia and its background traffic use MetaMask's provider) | **[code]** in settings, `CentralEgress`, `RpcBackendManager`; `egress/test/tor-coverage.test.ts` |
| Network: timing | Bounded pre-read (`20`–`150 ms`) and pre-broadcast (`100`–`600 ms`) jitter on non-local tiers when `TOR` or `trafficJitter: ON` is enabled; never delays local Anvil | **[code]** in `JitterManager`, `RpcBackendManager` |
| Network: role split | On by default on Tier 2 with built-in public providers (`DEFAULT_ROLE_SPLIT`); not on Tier 1, where Helios's one upstream node sees reads, gas estimates and the broadcast together (Helios is used only when its binary is installed); `ROLE_SPLIT_*_RPCS` chooses others (distinct hostnames, overlaps refused), `ROLE_SPLIT=off` disables it. Cross-check witnesses come from the same role, so a read provider never sees a receipt lookup. The broadcast provider always sees the sender; the broadcast pool rotates across five providers as each hits its limit, so over time more than one operator sees broadcasts and receipt lookups of the same account | **[code]** in `RoleSplitManager`, `RpcBackendManager`; `egress/test/decoy-hardening.test.ts` |
| Network: pre-approval leakage | On public and Helios tiers by default: `eth_simulateV1` is skipped (`preSignSimulation: AUTO`; it runs on a local chain and on the user's own node), `/api/fee` uses static gas upper bounds + `eth_feeHistory`, and `eth_estimateGas` runs only after Confirm. On a local chain and on the user's own node (`upstreamIsUsersOwn`), where no third party sees it, `/api/fee` runs the real `eth_estimateGas` before Confirm and reads are not padded with decoys (F-01). "Own node" is decided only by the URL: any `SEPOLIA_RPC_URL` that is not one of the built-in public hosts counts as the user's (`resolveOwnNode`, `packages/ui/src/ports.ts`), so a hosted provider URL (Infura, Alchemy, a paid endpoint) gets the own-node treatment too, and that third party then sees the gas estimate before Confirm and reads without decoys. Not covered: a `.eth` name is looked up before Confirm (§2) | **[code]** in `settings`, `ports.ts`, `server.ts` |
| Network: prompt shape (remote model) | Non-streamed responses, fixed size buckets | Not built |
| Showing the user what left | The Audit tab lists, per request, the RPC calls the gateway sent inside that request: provider domain, role, methods, what each `eth_call` read, decoy padding, Tor or direct, and calls the gateway stopped. Parameters are not stored. Calls made outside any request (the header's balance and fee reads, the permissions panel, MetaMask's polling through the gateway) are listed as one row per hour, each kind of call once (`backgroundFiler` in `egress-ledger.ts`); the server console prints every one. MetaMask's traffic on its own provider never reaches the gateway, so it is not listed either. A real export from Sepolia and Anvil, with what each row shows and its limits: [`docs/samples/audit-ledger-sepolia.md`](samples/audit-ledger-sepolia.md). | **[code]** in `requestScope.ts`, `ui/src/egress-ledger.ts`, `ui/app/egress-summary.ts`; `ui/test/egress-ledger.test.ts` |
| Showing the user what goes on chain | The confirmation screen's "Public on chain" line depends on the action built: a payment names the recipient and amount (and the token for a token transfer), an approval the spender and an allowance that stays visible until revoked, a revoke the spender the user had approved, a batch every party and amount; a smart-account bundle adds that the account is EIP-7702 and that it calls OutcomeAssertions, which links the transaction to this app. Granting, using and revoking a session permission have a list each | **[code]** `publicDisclosureFor` in `packages/orchestrator/src/public-disclosure.ts`, `public_disclosure` in `packages/verifier/src/permission.ts`, shown by `ui/app/Chat.tsx` |

The network rows that matter most are still partial. In every configuration of the simulation, an RPC provider can link an
account's sessions (in E2, the gateway now, F1 is 100% for a read node alone). What decoys and the role split add is
attribution: a read provider that sees no broadcast and no gas estimate cannot tell which of the 8 addresses is the user's
(top-1 0.0%); one that colludes with the broadcast or verify provider can **[measured]**.

## 4. Not built: stealth addresses and privacy pools (proposal only)

> **Not built.** No code in this repo implements ERC-5564 stealth addresses or a privacy pool (checked 2026-11-20: no match for `stealth`, `5564` or `privacy pool` in `packages/` or `experiments/`). This section describes options only; every transfer the app makes today is a plain transfer that is public on chain.

The egress gateway, decoys and opt-in Tor reduce what RPC providers and network observers learn (§2 measures how far, and where they do not), but the Ethereum base layer is an open ledger. Standard transfers reveal `[sender, recipient, asset, amount]` to the world.

To address the zk-API prompt (§8) and achieve end-to-end payment privacy, two complementary cryptographic primitives could be added:

### 1. ERC-5564 Stealth Addresses
- **Mechanism:** The recipient publishes a stealth meta-address containing two secp256k1 public keys: a spending key $K_{\text{spend}}$ and a viewing key $K_{\text{view}}$.
- **One-Time Derivation:** When sending funds, the sender generates an ephemeral private key $r$, computes ephemeral public key $R = r \cdot G$, and computes the shared ECDH secret:
  $$S = r \cdot K_{\text{view}} = k_{\text{view}} \cdot R$$
- **Stealth Address Generation:** The sender derives a one-time stealth destination address:
  $$P = K_{\text{spend}} + \text{hash}(S) \cdot G$$
- **On-Chain Announcement:** The transaction sends funds directly to $P$, emitting an announcement event via the ERC-5564 announcer registry containing $R$.
- **Unlinkability:** An observer analyzing the blockchain sees a transfer to a fresh, random address $P$ with no prior history or cryptographic connection to the recipient. Only the recipient (holding $k_{\text{view}}$) can identify that $P$ belongs to them and derive the private key $p = k_{\text{spend}} + \text{hash}(S)$ to spend the funds.

### 2. Zero-knowledge privacy pools
- For hiding the sender and deposit history, funds are routed through an on-chain Privacy Pool (e.g. 0xbow / Privacy Pools v2).
- Users deposit funds into a Merkle tree of commitments. When withdrawing or paying a counterparty, the user produces a Groth16 zk-SNARK proving membership in an honest subset (excluding sanctioned or tainted addresses) without revealing which commitment is being spent.
- Calldata privacy: Native transfers carry zero calldata, and ERC-20 calldata is built from fixed templates with no field a note could go in (R10 also checks the built calldata for text and for the user's own words before signing). This keeps notes out of calldata; it does not hide sender, recipient or amount.

## Reproduce

```bash
pnpm experiment:linkability   # writes results/linkability.md (10 seeds, about a minute)
pnpm test:canary              # secrets across raw, hex, base64, URL-encoded and split encodings
```

The linkability run is a simulation: synthetic users, a mock chain, and a 16-exit Tor model. It shows which mechanism
links a request, not how private a real user is on mainnet.

## Who sees what, by party

Every party the system sends data to, what it receives, and where that is enforced. Moved here from the README (2026-11-20).

**What one request sent, in the app (2026-11-21):** the **Audit** tab's *Left this computer* lists, per request, every
RPC call the gateway sent for it, one line per provider, and each model request (since 2026-12-03): the provider's domain and role, the methods, what the
`eth_call`s read (price feed, ENS name lookup, token contract), whether decoys padded the address reads, whether Tor
carried it or the provider saw the user's IP address, and anything the gateway stopped (a secret in the body, a host off the
allowlist). Only the kind of each call is stored, never its parameters, so the log holds no address, amount or name
from it (`packages/ui/src/egress-ledger.ts`, `packages/egress/src/requestScope.ts`; test:
`packages/ui/test/egress-ledger.test.ts`). The server runs each request step in a scope and its RPC client sends the
request id to the gateway in a header, which the gateway takes only from a caller holding the launch token and never
forwards upstream. Not listed: MetaMask's traffic when MetaMask uses its own provider (it never reaches the gateway; the
entry then says MetaMask broadcast through the RPC it is set to), MetaMask's gateway traffic while more than one
request waits for it. The app's own calls outside any request (the header's balance and fee reads, the permissions
panel, MetaMask's polling when no single request waits for it) are written under `background:<hour>`, each kind of call
once per hour, and the Audit tab shows them as one row per hour (`backgroundFiler` in `packages/ui/src/egress-ledger.ts`;
the console still prints every call).

**Privacy receipt, under each reply (2026-12-03):** the same events, per party, folded under every finished reply in
the chat as a three-column table, Who, What it saw and Why (stacked cards in a column narrower than 520 px). Who is
the provider's host as the audit log stores it (Helios and its upstream, MetaMask's own RPC, a remote model, the public
chain), with its job in plain words under it ("reads the chain", "checks answers", "estimates the fee", "sends your
transaction") and a small "via MetaMask" tag for MetaMask's calls through the gateway. What it saw is in kind ("Your
address, hidden among 7 decoys.", "The draft transaction: from, to, amount.", "Only general network info (block,
fees). Nothing about you."), and Why is one reason ("to read the chain for this request", "a second provider, to
compare answers", "to send your signed transaction"). Rows for the same provider and job are merged into one line, with
their saw-items and reasons de-duplicated; nothing is dropped. The IP address is said once, under the table: "Tor is
off, so each provider here saw your IP address", or with Tor on that the providers saw a Tor relay's address; when Tor
carried only part of it, the rows that went without it are marked "saw your IP". The summary line counts distinct
parties, so a provider with two jobs counts once. Local work (the model on this computer, a local chain, a transaction mined on the local test chain: `chain_id` 31337 on
the `on_chain` event) is listed as staying here, and a
request that reached no outside party says "nothing left this machine". A "Chain calls" line counts each JSON-RPC call
the request made, local or outside, from the egress rows' own method lists (`calls` on the `egress` event, repeats
kept): a balance answer shows, for example, "eth_getBalance ×1, eth_call ×2". A transaction MetaMask broadcast is listed
under "MetaMask’s own RPC" unless the wallet-route probe (`ui/src/wallet-route.ts`) saw MetaMask's own reads
reach this app's gateway; then the broadcast event carries `wallet_route: gateway`, and the gateway's own rows say where
it went (the local chain on Anvil). The Audit panel follows the same rule (`packages/ui/app/privacy-receipt.ts`; tests:
`packages/ui/test/privacy-receipt.test.ts`, `privacy-receipt-screen.test.ts`). Model requests were not recorded per
request before: the model is called directly, not through the gateway. Each live model request is now written as an
`egress` event (`kind: model`; endpoint origin, prompt size, role, and `failed` if it got no answer, never the prompt)
under the request that made it (`onModelCall` in `packages/wallet-access-layer/src/llm.ts`, `modelAuditData` in
`packages/ui/src/egress-ledger.ts`). The app runs the model local-only (`llmConfigFromEnv` sets `localOnly: true`), so
the model is listed as staying here. Not recorded: the preference compiler's model requests (when you add a preference
in Settings; they run outside any request, and `modelCallToAudit` in `packages/ui/src/server.ts` drops a call with no
request id), the model-name check at `/v1/models` on each session load (a plain `fetch`, not the model client), and
Tor's own connections when the app starts it.

The broadcast entry says who broadcast (`by: app` or `by: wallet`); until 2026-11-21 it said
"via tor" or "via direct" from the setting, whatever route the transaction took.

**Now closed (under default settings):**
- **No pre-approval transaction leaks on public tiers:** `eth_simulateV1` is skipped by default (`preSignSimulation: AUTO` simulates only on local Anvil and on the user's own node from `SEPOLIA_RPC_URL`), `/api/fee` uses static gas upper bounds priced against generic `eth_feeHistory`, and `eth_estimateGas` runs only after the user presses Confirm (on the user's own node it runs before, since no third party sees it, and decoys are skipped there: `upstreamIsUsersOwn`, `packages/egress/test/own-node.test.ts`). A request the user rejects sends no amount or calldata to the public RPC, and no recipient given as a contact or an address; a `.eth` name is the exception (see *Still open*). Test: `packages/orchestrator/test/pre-sign-simulation.test.ts` (passes on `main` `3b78758`, 2026-11-20).
- **Default-deny gateway and no public-RPC fallback:** the checking gateway (`@acl/egress`) enforces exact-match method allowlists (`ALLOWED_RPC_METHODS` on Sepolia; `ANVIL_ONLY_RPC_METHODS` only for non-browser Anvil calls), `CentralEgress` denies unlisted external hosts, and a busy gateway port fails closed with exit code `1` rather than falling back to a public RPC.
- **Opt-in Tor and timing jitter:** `Broadcast: Through Tor` routes this app's non-local RPC traffic through `socks5h://127.0.0.1:9050` with bounded jitter and strict fail-closed (`fallbackOnUnreachable: false`), on new Tor circuits for each account connection (per-session SOCKS credentials, a separate one for each of the read, verify and broadcast roles, so their providers see different exits; timing can still be compared). Two limits: transactions signed in MetaMask go through Tor only if MetaMask uses the app's gateway network (MetaMask's built-in Sepolia and its background traffic use MetaMask's provider), and Helios is not used while Tor is on, because it connects to its upstream nodes outside the proxy, so reads are UNVERIFIED. Fail-closed is tested: with Tor selected and the proxy down, no request goes out (`packages/egress/test/network-privacy-wiring.test.ts` 3b and `packages/ui/test/leak-ledger.test.ts` Case 3; both failed open on `dfa8b0b` and pass on `main` `3b78758`, 2026-11-20).
- **Why Tor is off by default (a design choice, not a gap):** Tor is the privacy mode, chosen in Settings, not the
  default, because it slows every request. Each non-local RPC read, the cross-checks and the broadcast go through a Tor
  circuit (each role gets its own), jitter adds up to 150 ms per read and 600 ms per broadcast, and Helios (Tier 1,
  where it is installed) is not used, so reads are UNVERIFIED (see the bullet above). For a payment app that answers
  while the user waits, the faster direct path is the default and hiding the IP is left as a choice. What the
  default gives up: the RPC
  providers see the user's IP next to the (decoy-padded) reads and the broadcast. The extra time per request under Tor is not
  measured in this repo yet.

**Still open (stated plainly):**
- **Reads name the user's address:** balance, nonce, and receipt reads still name the user's account, so hiding the IP does not hide from the node who is asking.
- **The broadcast provider sees the sender:** `eth_sendRawTransaction` always reveals `from` to the broadcast node (role split is on by default on Sepolia via `DEFAULT_ROLE_SPLIT` so read nodes do not see broadcasts, though colluding providers or custom overlapping `ROLE_SPLIT_*_RPCS` can still correlate).
- **ENS names are looked up before the user confirms:** a `.eth` name the user typed in the message (or a visible `.eth` candidate selected from an attached document) is resolved through the read provider before confirmation, without decoys, so that provider sees the name (and the user's IP unless Tor is on) even if the user rejects the request. Hidden or unselected document `.eth` names are never looked up. The Audit tab lists any lookup as an ENS name lookup.
- **Decoy scope limits:** `DecoyPadder` (`k=8`, one cohort of recent Sepolia senders per account, stored across runs) pads single `eth_getBalance`/`eth_getTransactionCount`/`eth_getCode` reads on Tier 2, (#159) the `eth_getProof` reads that Merkle-proof mode turns them into, and ERC-20 `balanceOf`/`allowance` calls. It does not cover Tier 1 (Helios), requests already sent as a batch, other `eth_call`s (the ENS lookup, price feeds), `eth_getLogs`, or `eth_estimateGas`, whose `from` names the real account to the verify provider.
- **MetaMask's RPC and its own services:** signing does not depend on MetaMask's RPC. On its default provider (Infura for the built-in Sepolia) that provider sees the account's balance and nonce reads and the broadcast, with the user's IP address, and the gateway's egress records do not show them; point MetaMask's Sepolia at `http://127.0.0.1:8545` to keep them on the gateway. Settings → *MetaMask's traffic* → *Only through this computer's gateway* then makes signing wait until a check shows MetaMask really reads through the gateway; with `SEPOLIA_RPC_URL` set to your own node, no outside RPC provider sees these reads or the broadcast. MetaMetrics, Smart Transactions and Token Auto-Detection talk to MetaMask's services whatever the RPC; turn them off.
- **Cross-checked, not verified, without Helios:** Tier 2 answers are compared between two independent public providers of the same role (stops one lying node, not two colluding ones), and both providers see the addresses you read. With only one Tier 2 endpoint configured, answers are marked `UNVERIFIED`.
- **Helios's consensus endpoints (Tier 1 only):** Helios polls Nimbus's `unstable.sepolia.beacon-api.nimbus.team` (plain http) every 12 s, with ChainSafe's `lodestar-sepolia.chainsafe.io` as fallback; the server also fetches the checkpoint root from the https one. They see your IP and when Helios runs, not what you read: light-client updates are the same for every client. Over plain http the network path sees the same, and can delay updates but not forge them (`egress/src/types.ts`, `spawnHelios`).
- **Remote models (when enabled):** a remote provider sees your wording, IP, and request timing.
- **Contrived secret encodings reach the model** ([`test/BUGS.md`](../test/BUGS.md) #45): of 21 encodings tried on 2026-11-23, 15 were blocked or reduced to handles (plain, base64, base64url, full-width, reversed, dashed, split across lines, in a URL, octal, binary, decimal and several phrase spellings). Three more are blocked since #172: a private key written in base36, a recovery phrase written as its BIP-39 word numbers (`#1019 #2029 …`), and a phrase cut to 3-letter word prefixes. Three contrived ones still pass `Sanitizer.sanitize` (`packages/sanitizer`) unredacted into the planner's text: hex letters spelled as NATO words, the phrase in pig latin, and its words scattered through an ordinary sentence. The planner runs only on this machine, and until 2026-12-03 such a value could still be kept: the planner may copy the words into a free-text slot (an amount in words, a chain, an expiry), and the audit log, and from it the browser's saved conversation, kept the slots whatever the transcripts setting. Those values now follow the setting like the request text (`slotsForAudit` in `packages/orchestrator/src/pipeline.ts`, `packages/orchestrator/test/audit-slot-text.test.ts`); handles and token symbols stay. A review on 2026-11-24 added base32 of a key or phrase, a shift cipher and each word spelled backwards to the ones that pass. A private key written as base64 of its raw 32 bytes inside a document, which reached the reader until then, is redacted since 2026-11-24.
- **The first piece of a split secret reaches the model once** ([`test/BUGS.md`](../test/BUGS.md) #58): a key or recovery phrase sent in pieces over several turns is blocked at the piece that completes it, and since 2026-11-30 the earlier pieces are also taken out of the planner's history then (`packages/sanitizer/src/scrub.ts`). A first piece is ordinary text on its own, so the planner sees it once, on the turn it was typed (up to 31 hex digits of a key: 16 in 16-digit pieces, 24 in 8-digit pieces, none in halves; the first 3 or 4 words of a phrase), before a later piece shows what it was. Pieces of a base36 key or of a phrase in 3-letter prefixes are blocked but not yet scrubbed from the history.
- **An outside agent could find your spending limit (MCP); fixed 2026-11-29.** The gateway's own first check uses built-in default limits, which are public (`docs/mcp-gateway.md` §5), and the proposal then goes to the app, which applies your real limits, contacts and history. Until 2026-11-29 one the app stopped came back to the agent as `SUBMIT_FAILED`, one it let through as `AWAITING_CONFIRM`, so halving the amount each time found your per-transaction limit in a few dozen proposals. Now a proposal your checks stop is held (`OrchestratorProposalSink`): the agent sees `AWAITING_CONFIRM` until it expires (`EXPIRED`), exactly as for a proposal you never answer, and held proposals count toward the same queue limit, so a full queue says nothing either. You see it in the app marked "stopped by your settings (the agent was not told)", and it can never be confirmed. Test: `packages/mcp-gateway/test/orchestrator-sink.test.ts` (an over-limit and an under-limit proposal answer the agent identically).
- **"Your own node" is decided by the URL alone.** Any `SEPOLIA_RPC_URL` outside the built-in public list is treated as a node you run (`resolveOwnNode` in `packages/ui/src/ports.ts`). If it is a hosted provider, that provider gets what only your own node should: the gas estimate (and, with `preSignSimulation: AUTO`, the simulation) before you confirm, and reads without decoys. Fix options, not built: ask on first use whether the URL is really yours, or keep decoys and post-Confirm estimates unless the host is on this machine or your network.
- **A recovery phrase made mostly of everyday words is not recognised** ([`test/BUGS.md`](../test/BUGS.md) #62): a window of list words in which two thirds or more are everyday or wallet words ("can", "you", "what", "approve", "spend") is read as conversation, so that ordinary chat is no longer redacted or blocked as a phrase. A random 12-word phrase has that many about once in 85,000; a 6-word piece of one about once in 400, which then reaches the model until the next piece arrives.

| Party | Sees | Never sees | Enforced by |
|---|---|---|---|
| **Planner model** (local `llama-server` or Ollama, 127.0.0.1) | The sanitised request, with addresses, ENS names, amounts, hashes and contacts replaced by handles. Per handle only its kind, plus the unit for amounts and the label for contacts. Document handles only, never document text | Keys and seed phrases (the request is blocked first), addresses, amounts, balances, document contents | `@acl/sanitizer`, `plannerView()`, `provider.ts` (local providers must be on loopback), `llm.ts` (`LOCAL_ONLY` refuses a provider that leaves the machine) |
| **Reader model** (same runtime; only when the rules are unsure) | One normalised document, with only selectable candidates, in datamarked windows | Keys in the forms the document scan recognises (a document with a phrase, extended private key, keystore or the user's account key is refused; 32-byte values in hex or base64 are redacted), the address book, other documents, hidden text as a choice | `@acl/docnorm`, `@acl/candidates`, `reader.ts` |
| **Explainer model** (same runtime; explain requests only) | Decoded fields and risk flags of a transaction or typed data, every untrusted string replaced by `<STR_n>` | Raw untrusted strings, the user's text, keys | `explainer.ts`, the G10 check (`g10.ts`); a summary that fails is dropped and logged |
| **Help model** (same runtime, channel `AI1_HELP`; help questions only) | The sanitised question with handles in place of values (an amount handle with its unit); the user-manual sections and catalogue texts code picked; for a question about a failure or a code, the last three outcomes as catalogue codes | Pasted text (a question holding any is never sent: `PASTED`), keys, addresses, amounts, documents, request text of earlier turns | `help/src/index.ts` (`retrieve`, `parseRecent` keeps only catalogue codes), `pipeline.ts` (`pastedIn`), `wallet-access-layer/src/help.ts` and its post-check |
| **Preference compiler** (same runtime; only when you add a preference in Settings) | The sentence as typed, with any address or amount in it; the labels of all saved contacts; the network's token symbols | Contact addresses, balances, other requests; any key material: a recovery phrase or part of one, an extended key, a keystore, a 32-byte value in hex or base64, long partial hex (the sentence is refused first) | `settings/src/preferences.ts` (`compileMessages`, an output grammar of fixed options), `ui/src/preferences-api.ts` with `holdsKeyMaterial` from `@acl/sanitizer` |
| **Document parser** (sandboxed child process) | The uploaded PDF, HTML or text | The network: sockets, `fetch`, child processes and `eval` are refused in the sandbox | `docnorm/src/child.ts`, `sandbox.ts` |
| **RPC node**, through the local gateway (`127.0.0.1:8545` Sepolia, `127.0.0.1:8546` Anvil, `ACL_EGRESS_PORT`). On Tier 2, two providers per cross-checked read | The user's IP (unless Tor is enabled); addresses read, each inside a batch of 8 with 7 decoys on the public tier (balances, nonce, code, token balances and allowances); the chain's Chainlink feeds on every request (the same fixed set each time); `.eth` names the user mentions, before confirmation and without decoys; receipts; the broadcast sender at sign time, at the broadcast node | Request text, contact names, payment reason, keys and seed phrases in the encodings the gateway's DLP blocks (16 of 19 in `results/canary_tests.md`, which lists the 3 misses), which of the 8 addresses is the user's from the requests alone (a read node that sees no broadcast or gas estimate), amount and calldata before approval (on public tiers with defaults), unlisted hosts | `@acl/egress`: Host/Origin checks, default-deny method allowlists, `CentralEgress` host allowlist, opt-in strict fail-closed Tor (`socks5h`), decoy padding, role split, DLP scan (phrases, encodings, and the keys of the user's account and session key), egress records |
| **MetaMask** | The transaction to sign. It broadcasts through whatever RPC it uses: the local gateway if its Sepolia points at `http://127.0.0.1:8545`, else its own provider (Infura), which then also sees the account's reads and the user's IP | Request text; the access layer never holds the key | `signer/src/metamask.ts` (EIP-1193 only; refuses another chain or account) |
| **External AI agent** (MCP) | Supported chains and tokens, and the status of its own proposals. Not your limits: a proposal your checks stop gets the same answers as one waiting for you (`orchestrator-sink.ts`, since 2026-11-29) | Your contacts, balances, other requests; it cannot confirm, sign or read raw RPC | `@acl/mcp-gateway` (four tools only), the loopback bridge with its token and rate limit |
| **Ethereum (public)** | Sender, recipient or contract, amount, gas, time | Notes, memos or anything said to the model: native transfers carry empty calldata, and ERC-20 calldata is built only from fixed templates, so there is no field a note could go in | `@acl/builder` (by construction; policy R10 states the rule, and its input is always `false` because the builder cannot produce a violation) |
| **Block explorer** (Etherscan; only if you click a transaction link) | The tx hash, your IP and browser | Anything else: the app renders the link and never fetches the explorer, and history and receipts come from the RPC node | `app/Chat.tsx` `TxLink`, `ui/src/history.ts` |
| **Audit log** (`~/.acl/ui-audit.db`, SQLCipher; the app's own account, not the ground truth: the app holds its key, and only Ethereum's record of your account is beyond its reach) | Events, an HMAC of the request text, the approval digest, the signed transaction; per request, each RPC call's provider domain, role, methods, padding and route, without its parameters, and each model request's endpoint origin, prompt size and role, never the prompt | Raw text, and free-text values the planner wrote into slots (unless transcripts are on); seed phrases, extended keys, keystores, encoded secrets and your accounts' keys (`redactSecrets`, also on crash traces), while tx hashes and digests stay readable; registered secrets. Key stored via DPAPI on Windows / owner-only file elsewhere; retention via `ACL_AUDIT_RETENTION_DAYS` (default 30) | `orchestrator/src/audit.ts`, `audit-store.ts`, `ui/src/audit-key.ts` |
| **Vault** (`~/.acl/vault.db`, SQLCipher) | Your attached documents, your sent transactions, the session permissions you granted (the signed delegations), and your payment reminders (since PR #212: the request text with which parts were pasted, the due time and time zone, the recipient as saved then, any attached document ids, and the tx hash once paid) | — (yours: documents can be listed and deleted in the app; sent transactions can be listed, and are removed only by deleting the vault file or, for a local Anvil chain, when it restarts. Reminders are never deleted: a dismissed or paid one stays in the vault, listed under the closed reminders, until the vault file is deleted or, on Anvil, the chain restarts. A reminder's text goes to the planner only when you press Pay, through the same sanitizer and handles as a typed request) | `vault.ts`, `permission-store.ts`, `reminder-store.ts`; key in `~/.acl/vault.db.key`, DPAPI-protected on Windows, owner-only file elsewhere |
| **Session key file** (`~/.acl/vault.db.session-key.<chain>.<account>`) | The session key, one per chain and account. Opened only by the signer process `[S]` | — (DPAPI-protected for the current Windows user; on Linux and macOS the raw key in an owner-only file, not encrypted. No passphrase) | `signer/src/session-worker-core.ts` `loadOrCreateSessionKey`, `key-protector.ts` |
| **Decoy cohorts** (`~/.acl/decoy-cohorts-sepolia.json`, `ACL_DECOY_COHORTS`) | Each account read through the gateway (the user's and the session key's) with its 7 decoys | — (plain JSON, owner-only on Linux and macOS; Windows does not apply the file mode, and the file is not encrypted) | `egress/src/decoyPadder.ts` `DecoyCohortStore` |
| **Contacts, settings and preferences files** (`~/.acl/contacts.json`, `settings.json`, `preferences.json`) | Saved contacts per chain (names and addresses), limits, preset, privacy choices, and each preference's sentence and rule | — (plain JSON, not encrypted; written owner-only, a file mode Linux and macOS apply and Windows does not) | `ui/src/contacts.ts`, `settings/src/first-run.ts` `saveSettings`, `ui/src/preferences-api.ts` |
| **This browser's saved conversation** (`localStorage`, key `acl.turns.<chain>.<account>`, last 100 requests, so a reload or restart keeps the chat) | With transcripts off: what each request did (its states, verdict, screen and audit events, as the audit log has them) and no typed text: a restored message shows "Message not kept in this browser". With transcripts on (the default since D-044): the typed text too, except messages the sanitiser blocked or redacted, unchecked ones, an open "is this a transaction hash?" question, and every turn before a message that completes a secret sent in pieces | Typed text while transcripts are off (until 2026-12-03 the last 100 messages were kept in plain text whatever the setting); keys and seed phrases at any setting. Not encrypted: anyone with this browser profile can read it. "New conversation" in Settings clears it, and changing the transcripts setting starts a new one | `ui/app/saved-turns.ts`, `ui/test/saved-turns.test.ts` |
| **Developer trace page** (only with `ACL_DEV_UI=1`) | The sanitised text, resolved addresses and amounts, model prompts and answers | Keys and seed phrases (blocked upstream); nothing is written to disk | `ui/src/dev-traces.ts`, the launch token |

**What each setting changes:**

| Setting | Default | Other option | Effect |
|---|---|---|---|
| Model | `LOCAL_ONLY` | `REMOTE_WITH_PREVIEW` | No code reads this setting. The UI server is local-model-only by design whatever it says (`llmConfigFromEnv` sets `localOnly: true`, so a remote provider is refused). The model client library supports a remote provider with an alias pass (`<ADDR_1>`, `<NAME_1>`) and a preview the user approves per request ([`docs/model-providers.md`](model-providers.md)); the Settings panel keeps it disabled |
| Broadcast | `DIRECT` | `TOR` | Routes this app's non-local RPC traffic through local Tor SOCKS5h (`socks5h://127.0.0.1:9050`) with timing jitter and strict fail-closed (no direct fallback if Tor is unreachable), new circuits per account connection. MetaMask's traffic is covered only on the app's gateway network; Helios is off while Tor is on (reads UNVERIFIED) |
| Timing jitter | `OFF` (for `DIRECT`) | `ON` (auto-on for `TOR`) | Adds bounded pre-read (`20`–`150 ms`) and pre-broadcast (`100`–`600 ms`) delays on non-local tiers; never delays local Anvil |
| Pre-sign simulation | `AUTO` (local chain or the user's own node) | `ON` / `OFF` | Skips `eth_simulateV1` on public/Helios tiers under `AUTO`, runs it on Anvil and on the user's own node (`SEPOLIA_RPC_URL`); `ON` simulates everywhere (leaking tx details pre-approval); `OFF` never simulates |
| Transcripts | `ON`: the audit log keeps the request text, inside the encrypted file, and this browser keeps the chat; secrets are still scrubbed (D-044) | `OFF` | Only an HMAC of the request text in the log, and no typed text in this browser |
| Developer trace | off | `ACL_DEV_UI=1` | Holds full request detail in the server's memory for the last 100 requests |

---

## Unlinkability experiment and protections

### 1. Threat Model & External Party Visibility
This module evaluates what an untrusted or adversarial RPC provider can link about an Ethereum wallet user across multiple sessions and requests:
* **The Commercial Keyed RPC View:** The provider observes user requests tagged with a persistent API key (`x-api-key: key_xxx`) originating from a stable home IP address. An adversary clusters $100\%$ of user actions into a single identity profile.
* **The Keyless Public RPC View:** While eliminating API keys, requests originating from a static residential IP allow exact IP-level clustering and temporal correlation ($F_1 = 1.00$).
* **The Keyless + Tor View:** Requests route through randomized Tor SOCKS5 exit relays per session. This defeats an adversary that clusters by IP ($F_1 = 18.5\%$) but not one that reads the request: balance and nonce reads name the account, and every raw transaction reveals its sender.
* **Role-Split & Decoy Protection View:** Separating endpoints by operational role (`read`, `verify`, `broadcast`) keeps the broadcast's sender away from the read provider. Decoy-padded batch reads ($k=8$) hide the queried account from a read provider that never learns who sends. The running gateway keeps one decoy cohort per account (drawn from live senders, stored across runs); the experiment compares that with fresh decoys per batch.

### 2. How to Run
```bash
# 1. Run the 10-seed unlinkability adversary benchmark
pnpm experiment:linkability

# 2. Run the cross-egress canary secret-leak test suite
pnpm test:canary

# 3. Run all protections and static boundary lint tests
pnpm test packages/egress/test/protections.test.ts packages/egress/test/egress-boundaries.test.ts
```

### 3. Headline Results Summary (10 Seeds, 20 Users, 1,000 Actions/Seed)
Results from `results/linkability.md` (strong adversary unless noted):
* **Condition A (Keyed + Stable IP):** $F_1 = 100.0\%$, $\text{ARI} = 1.000$ (complete identity linkage).
* **Condition B (Keyless + Stable IP):** $F_1 = 100.0\%$, $\text{ARI} = 1.000$ (full linkage via static IP).
* **Condition C (Keyless + Tor):** weak adversary $F_1 = 18.5\%$; strong adversary $F_1 = 100.0\%$. Tor alone does not stop a provider that reads the addresses in the requests.
* **Condition D (Role-Split + Tor):** read provider alone $F_1 = 100.0\%$ (its reads name the account); colluding providers $F_1 = 100.0\%$.
* **Condition E (Role-Split + per-session decoys, the gateway before 2026-11-20):** read provider alone $F_1 = 29.4\%$, top-1 guess $0.0\%$; but intersecting each account's batches leaves only its real address for 100% of users.
* **Condition E2 (Role-Split + sticky decoy cohort, the gateway now):** intersection leaves the real address for 0% of users and top-1 stays $0.0\%$ (read alone) and $0.0\%$ (colluding), but identical batches let the read node link an account's sessions ($F_1 = 100\%$).
* **Condition E2L (E2 with a 2,000-sender pool):** colluding providers guess the real address $63.0\%$ of the time: it broadcasts far more often than any decoy. E2's $0.0\%$ relies on users sharing decoys in a small pool.

### 4. Failures & Linkage Analysis
* **Addresses in requests:** an RPC read names the account it asks about. Hiding the IP (Tor) or splitting providers does not hide that.
* **Broadcast sender:** `eth_sendRawTransaction` reveals the sender's EOA (ecrecover), and a gas estimate names `from`. Any provider that sees a broadcast can attribute other requests naming that address.
* **Decoys and collusion:** decoys hide which account is the user's from a read provider alone. A provider that also sees the user's broadcasts or gas estimates can count which of the 8 sends, and in 100% of padded reads the verify provider's `eth_estimateGas` log names exactly one of the 8 as `from`: the real one. Candidate fix (not built): sign with the static gas limits instead of `eth_estimateGas`; cost and limits in §2 above.
* **Sticky versus per-session cohorts:** a per-session cohort hides session linkage from a naive linker but gives the real address to intersection; a sticky cohort does the reverse. Attribution is what names the user, so the gateway keeps the cohort (`results/linkability.md` items 3-5).

### 5. Real vs. Simulated Components
* **Wired into the app** (through `RpcBackendManager`):
  * `packages/egress/src/socksTransport.ts` + `centralEgress.ts`: SOCKS5h over Node `net.Socket`, strict fail-closed (`ProxyUnreachableError`), per-session, per-role SOCKS credentials for Tor circuit isolation, and the deny-by-default outbound host allowlist. On from Settings (`Broadcast: Through Tor`).
  * `packages/egress/src/roleSplitManager.ts`: role-split routing (`read`, `verify`, `broadcast`) with duplicate-hostname refusal and failover, on the public-node tier, on by default (`DEFAULT_ROLE_SPLIT`), from `ROLE_SPLIT_*_RPCS` when set. Cross-check witnesses stay within the role.
  * `packages/egress/src/decoyPadder.ts`: decoy-padded account reads ($k=8$, on by default on Tier 2), cohorts of live senders from `eth_getBlockByNumber('latest', true)`, one per account, stored across runs; ERC-20 `balanceOf`/`allowance` included. Tests: `packages/egress/test/decoy-hardening.test.ts`.
  * `packages/egress/src/jitter.ts`: bounded pre-read (20–150ms) and pre-broadcast (100–600ms) delays on non-local tiers, with Tor or `trafficJitter: ON`. Not measured: no adversary in the experiment uses timing.
* **Implemented and tested; not wired into the app:**
  * `packages/egress/src/canaryDetector.ts`: 5-way encoding leak scanner (Raw, Hex, Base64, URL-encoded, Split-chunk) with positive control verification. Only `packages/egress/test/canary.test.ts` uses it, as the oracle that writes `results/canary_tests.*`; the 13/13 canary results are this scanner's, not the gateway's. The gateway's own outbound check is `containsSecret` (`@acl/sanitizer`); its result over 19 secret/encoding pairs, misses included, is the "Runtime DLP" table in `results/canary_tests.md`.
* **Simulated Components (Offline Benchmark Harness):**
  * VirtualClock: Replaces `setTimeout` with instant virtual timestamp advancement, so the 10-seed run takes under a minute (42 s and 71 s measured on 2026-11-21) instead of the hours its simulated sessions span.
  * Tor Exit Pool: Simulated as session-rotated IP selection from a 16-node synthetic exit pool.
  * Mock JSON-RPC Backend: Simulates EVM node responses offline without requiring live Anvil or faucet testnet funds.

---

## 6. Measured fixes and open privacy probes

All figures below were measured against the runtime modules (`real.ts`, `documentRoutes`, `RpcBackendManager`, `DecoyPadder`, `Sanitizer`) with recording HTTP RPC and LLM endpoints **[measured]**.

### Fixed

| Failure | Root cause | Before | After | Cost / trade-off | Regression test |
|---|---|---:|---:|---|---|
| Hidden-block `.eth` names in attached HTML fire pre-confirm `eth_call`s | `createReal()` (`packages/orchestrator/src/real.ts`) iterated over all document `candidates` without checking `c.visible` | 4 outbound `eth_call`s (for 2 hidden `.eth` names) | **0** outbound `eth_call`s | None: hidden-only values are never selectable (`P1_HIDDEN_ONLY`) | `packages/orchestrator/test/ens-integration.test.ts` |
| Session key's private key passes document upload and persists raw in `vault.db` | `packages/ui/src/server.ts` passed `account ? [account] : []` / `[from]` instead of `ownAccounts.list()` (omitting `sessionSigner.address()`) | HTTP `200`, persisted raw in `vault.db` | HTTP **`422`** (`contains_secret: PRIVATE_KEY`), not stored | None: only keys deriving to `ownAccounts.list()` are blocked | `packages/ui/test/documents.test.ts` |
| Visible `.eth` names in attached documents resolve pre-planner (even on `EXPLAIN`) | `real.ts` populated `dynamicEnsRegistry` for all document `candidates` before `runAccessLayer()` ran Planner `[3]` / Reader `[4]` | 1 eager `ensResolver` call on `"Explain this invoice"` (`slots: {}`) | **0** calls unless selected by Planner/Reader | None: legitimate `$doc_1.PAYEE` `.eth` invoices still resolve lazily before Resolver `[5]` | `packages/orchestrator/test/ens-integration.test.ts` |
| Base64-encoded connected or session private key bypasses egress DLP | `knownKeySpans` in `packages/sanitizer/src/redact.ts` checked 32-byte hex but not 32-byte Base64 against `knownAddresses` | HTTP `200`, forwarded to upstream | HTTP **`403`** (`DLP_BLOCKED_SECRET_IN_EGRESS`) | None: only 32-byte Base64 deriving to `knownAddresses` is blocked; arbitrary 32-byte hashes pass | `packages/egress/test/dlp-known-keys.test.ts`, `packages/egress/test/canary.test.ts` |
| The browser's saved conversation kept the raw text of messages the sanitiser redacted (a partial phrase, a key sent in pieces, a key written as a number) | `toSaved` (`packages/ui/app/saved-turns.ts`) dropped text only for *blocked* messages; the server did not tell the browser which messages were redacted | Half a key per message: both halves in `localStorage`, enough to rebuild the key | Text of any redacted message not saved; when a later message completes a secret begun earlier (`CROSS_TURN_SECRET`), the text of every earlier turn is dropped too | After a reload those messages show no text; ordinary chat is unaffected | `packages/ui/test/saved-turns.test.ts` |

### Open (measured, not yet fixed)

| Failure | Measured behaviour | Root cause & status |
|---|---|---|
| User-typed `.eth` names in chat resolve pre-confirm | `"Should I pay doctor.eth?"` fires `ensResolver` during `understand()` | `real.ts` resolves `intake.handles` (`kind === 'ENS'`) before confirmation (no user disclosure toggle yet) |
| `eth_estimateGas` defeats `DecoyPadder` under read+verify collusion | Padded `eth_getBalance` batch (`k=8`) + unpadded `eth_estimateGas` (`from`) yields exact 1-address `read ∩ verify` intersection | `roleSplitManager.ts` routes `eth_estimateGas` unpadded to `verify` (candidate fix: static gas limits on Tier 2) |
| `DecoyPadder` falls back to public repo seed list when live pool `< k-1` | With `eth_getBlockByNumber` returning 0 senders, 7 of 8 batch entries come from `ACTIVE_SEPOLIA_DECOYS`, isolating the 1 non-seed address | `rpcBackendManager.ts` (`paddedRead`) tries one pool refresh, then calls `pad()` even when `liveSize() < k-1` |
