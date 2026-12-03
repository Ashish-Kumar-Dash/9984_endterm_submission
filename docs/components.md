# Components: what exists, what we built, and who can see or sign what

This page lists every component in the system. For each one it gives the role, what information it can see, and what
signing authority it holds. All paths are relative to `source/`. Where this page and the code disagree, the code wins.

**The short version.** Only two things in the whole system can sign for your account:

1. **Your own wallet** (MetaMask). It holds your key, shows you every transaction, and signs only after you approve it there.
2. **A session key that you create.** It is optional and lives in a separate process on your computer. It can only
   redeem a delegation that you signed in your wallet, inside that delegation's on-chain limits.

The AI model has no signing authority and never sees a key. This team runs no server, holds no key and has no
service in the request path: everything runs on your machine or is a third party you can replace (see
[Eligibility gate](#eligibility-gate-no-team-held-keys-no-unchecked-server-signing)).

**Contents:** [Eligibility gate](#eligibility-gate-no-team-held-keys-no-unchecked-server-signing) ·
[Existing components](#1-existing-components-we-use) · [What we built](#2-what-we-built-the-access-layer) ·
[Signers](#3-the-signers-and-their-limits) · [The model's limits](#4-the-model-what-it-sees-what-it-can-do-what-it-can-never-do) ·
[Prior art](#5-published-designs-this-builds-on)

---

## Eligibility gate: no team-held keys, no unchecked server signing

| Requirement                                                               | How it is met                                                                                                                                                                                                                                                                                                                                                                                                                                         | Where to check                                                                 |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| The team never holds users' private keys                                  | The account key stays in the user's wallet. The app talks to it only through EIP-1193 requests (`packages/signer/src/metamask.ts`, run in the page by `packages/ui/app/wallet.ts`). The optional session key is created inside the user's own signer process `[S]` and is never exported. It is protected with DPAPI on Windows and is an owner-only file elsewhere (`packages/signer/src/key-protector.ts`)                                          | `packages/signer/`                                                             |
| No unchecked server signing                                               | The "server" is the user's own local process, bound to `127.0.0.1`. It cannot sign for the account. `[S]` signs only (a) a `redeemDelegations` call with value 0, after it has recomputed the approval digest, inside a delegation the user signed in the wallet, or (b) a transfer of its own gas ETH back to the account its key file is named for. The on-chain Delegation Framework enforces the delegation's amount per period, token and expiry | `packages/signer/src/session-worker-core.ts`                                   |
| Users can run signing and permission checks without any service run by us | Policy, building, verification and the approval digest are all local code. The model runs on loopback (`localOnly: true`, `packages/wallet-access-layer/src/llm.ts`). Chain access can be the user's own node (`SEPOLIA_RPC_URL`) or a local Anvil chain. Docker runs the whole stack in one container                                                                                                                                                | [`README.md`](README.md)                                                       |
| The one thing we put on a public network                                  | The `OutcomeAssertions` contract on Sepolia (`0x1495188052DeeF78c8772e438173419c7534bD21`). In the source it has no owner and no payable function. The app calls it only for an account that sends calls atomically (an EIP-7702 MetaMask smart account). The deployed bytecode is **not yet verified** against today's source (see [failure analysis §6](failure_analysis.md#6-remaining-weaknesses-and-trade-offs))                                 | `packages/assertions/`, `source/docs/analysis/outcomeassertions-deployment.md` |

---

## 1. Existing components we use

We did not write any of these, and the team does not run any of them. Each is either software on your computer or a
third party you can replace.

| Component | Role | What it sees | Signing authority |
|---|---|---|---|
| **MetaMask** (browser extension), or another EIP-6963 wallet | Holds your account key. Shows and signs every transaction, typed-data message and permission grant. Signing is tested with MetaMask. Another wallet (Rabby, Coinbase Wallet, …) is asked only for standard calls, and the confirmation screen warns about it | Everything it signs; your balance reads | **All of your account's.** Nothing leaves your account without your approval in the wallet |
| MetaMask's built-in Sepolia RPC (**Infura**) | MetaMask's own reads and broadcasts, unless you point MetaMask at the local gateway (`127.0.0.1:8545`) | Your address, balance reads, signed transactions, your IP | None |
| **MetaMask Delegation Framework v1.3.0** (on-chain contracts) | Enforces a session permission: amount per period, token, expiry, and the recipient when the grant is EIP-712 typed data | Public on chain | None of its own. It lets the session key redeem only what your signed delegation allows |
| **Public Sepolia RPC providers** (publicnode, Tenderly, ethPandaOps, Tatum, Nodies, ZAN, 0xRPC, 1RPC; `packages/egress/src/types.ts`), or **your own node** (`SEPOLIA_RPC_URL`) | Chain reads, ENS lookups, gas and broadcast. All go through the local gateway [13], with a role split and cross-checks | **Read providers** (two, for the cross-check): the addresses read, padded with 7 decoys for balance, nonce, code and ERC-20 reads, plus ENS names. **Verify provider:** fee reads, and gas estimates after you press Confirm. **Broadcast provider:** your signed transaction and its receipt. All of them see your IP unless Tor is on. **Your own node:** everything, and no third party sees anything | None |
| **Helios** (optional light client) | Verifies chain state against consensus proofs (Tier 1). Consensus endpoint `lodestar-sepolia.chainsafe.io` | Its own upstreams see the reads | None |
| **Tor** (privacy mode, off by default, set in Settings) | Hides your IP from RPC providers. Each role (read, verify, broadcast) gets its own circuit | The exit relay sees the RPC traffic, not who you are | None |
| **llama.cpp** (`llama-server`) or **Ollama**, with **Qwen3-4B-Instruct-2507** GGUF weights | The local model. It plays four parts: the planner [3], the reader [4], the explainer [4b] and the help answerer (`AI1_HELP`); it also compiles preference sentences in Settings. The app refuses a model server that is not on `127.0.0.1` | See [§4](#4-the-model-what-it-sees-what-it-can-do-what-it-can-never-do) | **None.** It proposes; code resolves, checks and builds |
| **Chainlink** price feeds (read on chain) | USD amounts (`packages/wallet-access-layer/src/fx.ts`) | Public on chain | None |
| **MCP clients** (Claude Code, Cursor, Codex; optional) | Propose transfers through our zero-authority MCP gateway | What its tools return: capabilities, the status of its own proposals, code-decoded transactions. It can infer your limits by probing (see [failure analysis §6](failure_analysis.md#6-remaining-weaknesses-and-trade-offs)) | None. Every proposal waits for your confirmation |
| **viem**, **ethers** | ABI encoding, EIP-712, transaction parsing. ethers is the verifier's second, independent decoder when Foundry `cast` is missing | Local only | None |
| **Foundry** `anvil`, `cast` (optional) | Local test chain; the verifier's second decoder (K1) | Local only | Anvil's public test keys, on the local chain only |
| `jsdom`, `pdfjs-dist`, `zod`, `better-sqlite3-multiple-ciphers` (SQLCipher), `@modelcontextprotocol/sdk`, `@scure/bip39`, `@noble/hashes` | Document parsing in the sandbox, schema validation, encrypted storage, the MCP transport, seed-phrase detection | Local only | None |

---

## 2. What we built (the access layer)

All of these are TypeScript packages in `packages/`. They run on your computer. Numbers in brackets are the pipeline
stages from [`source/docs/architecture.md`](../source/docs/architecture.md).

**How a request flows:**

```
your words ─► [1a] sanitiser ─► [2] handles ─► [3] planner (model) ─► [5] resolver ─► [6] policy ─► [7] builder
document  ─► [1b] normaliser ─► [1c] candidates ─► (rules decide, or [4] reader picks) ─┘                │
                                                                                                        ▼
  [12] audit log  ◄── every step ──  [10] state machine ◄── [6] policy again ◄── [9] verifier ◄── [8] assertions
                                            │
                                            ▼
             [U] confirmation screen: you approve ONE digest ─► [11] your wallet signs ─► [13] gateway ─► chain
                                                                             [9] K6 compares what was mined ◄─┘
```

| Package | Stage | What it does | What it sees | Authority |
|---|---|---|---|---|
| `sanitizer` | [1a] | Normalises text. Blocks seed phrases and private keys before anything else sees them (the request stops at `BLOCKED_SECRET`). Marks pasted text. Replaces addresses, amounts and names with handles. Flags odd characters (direction overrides, look-alike letters) | Your raw message | Can stop a request. Cannot start one |
| `docnorm` | [1b] | Turns a PDF, HTML or text file into blocks, each marked **visible** or **hidden** with the reason (white-on-white, zero size, `display:none`, off-screen, covered, …). Parses inside a sandboxed child process that has no network, no file writes and no child processes | The uploaded document only | None |
| `candidates` | [1c] | Lists every address, ENS name, amount, EIP-681 link, chain and token in a document. Rules P1–P6 decide the payee and amount when they can (for example P1: hidden text is never a candidate; P5: the vendor must match a saved contact) | The normalised document | None. Its output is re-checked by policy |
| `lookalike` | R15, R17 | The address-poisoning rule (a new address that shares ≥ 6 hex characters at its ends with a known one) and the look-alike website rule | Addresses and site names | None (feeds policy) |
| `wallet-access-layer` | [2]–[5] | **Handle table** [2]: keeps the real values, so the model only ever gets `$addr_1`, `$amt_1`. **Planner** [3] and **reader** [4] wiring. **Explainer** [4b]. **Resolver** [5]: turns handles back into values, compares the plan with your own words (action, amount, payee, corrections, "is this really a command?") and flags any mismatch. FX conversion. The hardened model client | Values behind the handles (code only) | None. It flags and asks; it cannot approve |
| `resolver-bridge` | [5]→[6] | Turns the resolver's output into the policy's input. Keeps provenance: where each value came from (typed, pasted, document, model's choice) | Resolved values and their provenance | None |
| `policy` | [6] | Rules R1–R18 as pure functions: allowed actions, chain, provenance, limits, approval bounds, look-alikes, hidden text, user preferences. Runs three times: before build, after verify, and at confirm with your current settings. Its answer is one of `BLOCK_VIOLATION`, `HALT_CLARIFY` (ask you), `REQUIRE_EXPLICIT_TAINT_CONFIRM`, `REQUIRE_CONFIRM`, `ALLOW_AUTO` | The policy input and your settings | Decides whether a request can go ahead. **It never signs** |
| `builder` | [7] | Fixed-template transaction builders (viem): native transfer, ERC-20 transfer, bounded approve, revoke, session grant/revoke/redeem. There is no free-text field, so no note or personal data can enter calldata | Resolved values | None |
| `assertions` | [8] | `OutcomeAssertions.sol` plus a compiler. On a smart account, the action is wrapped as `[assertPre, action, assertPost]` in one atomic batch, and the batch reverts if balances or allowances change more than approved | The planned outcome | None. It can only make a transaction revert |
| `verifier` | [9] | K1: decodes the calldata twice, independently (viem, then Foundry `cast` or ethers), and hashes typed data twice. K2/K3: state-diff and event checks when a simulation ran. K4: assertions. K6: after mining, compares what landed on chain with what you approved | The built transaction; the mined transaction | Can stop a request |
| `orchestrator` | [10], [12] | The request state machine (`RequestFlow`). **K5**: computes the approval digest (a hash of what the screen shows, the payload and the assertions) and refuses to hand the wallet any payload that does not hash to the digest you approved. Also the encrypted, hash-chained audit log, the encrypted vault, and the reminder store | Everything in the request, inside your machine | Hands the approved payload to your wallet. Cannot sign |
| `signer` | [11], [S] | The MetaMask adapter (asks the wallet, holds no key). The session signer `[S]`, a separate process. The Anvil test signer, which exists only in test builds | See [§3](#3-the-signers-and-their-limits) | See [§3](#3-the-signers-and-their-limits) |
| `egress` | [13] | The local checking RPC gateway. It checks Host, Origin and the method allowlist, scans for leaked secrets (DLP) and allows only listed hosts. It also runs the three backend tiers (Helios / cross-checked public providers / your node or Anvil), decoy padding, the role split, Merkle account proofs (on by default on Sepolia; `ACL_ACCOUNT_PROOFS=0` turns them off), Tor and jitter. Its **broadcast gate** lets out only a signed transaction that matches a call you approved (same destination, value, calldata, sender and fee cap), the session key's redemption, or the session key's gas sweep. Anything else gets HTTP 403 (`TOCTOU_GATE_REJECTED`) | Every RPC call the app (and the wallet, if pointed at it) makes | Can block a broadcast. Cannot sign |
| `ui` | [U] | The local API server and the React app: chat, the confirmation screen, MetaMask connection, payment reminders, request retry, the Audit tab (what left the computer, per request), the privacy receipt under each reply and the developer trace page | Your session | Shows you the digest you approve |
| `settings` | — | Permission presets, per-token limits and privacy choices, mapped onto policy inputs | Your settings | Sets the limits that policy enforces |
| `mcp-gateway` | — | A zero-authority MCP server for outside agents. A proposal enters labelled `AGENT_PROPOSED`, goes through policy, build and verify, and stops at `AWAITING_CONFIRM`. The bridge has no confirm route | Its own proposals | None |
| `help` | help mode | The user manual's sections and their BM25 search, the error catalogue (one fixed text per code), the user's recent outcomes as catalogue codes, and the backup route that sends a question to help. Code only, no model | Your sanitised question; outcome codes, never request text | None. Help ends at `EXPLAINED` |
| `interfaces` | contracts | The zod schemas (I1–I5, `RenderModel`, `PolicyInput`), the approval digest, the rule registry. Parsed at every boundary | — | — |
| `config` | — | Network configs: chain ids, token registry (USDC, WETH, USDT, DAI, LINK, UNI), default limits | — | — |
| `harness`, `attackgen`, `ablation`, `devtui` | tests | Scenarios and oracles, attack generators and fuzzers, the layer-by-layer attack table, the alternative-fix comparisons, a terminal UI | — | Test only |

---

## 3. The signers and their limits

| Signer                                                                                       | Holds                                                                                                                                                                 | May sign                                                                                                                                                                                                               | Bounded by                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Browser wallet adapter** (`signer/src/metamask.ts`, run in the page by `ui/app/wallet.ts`) | No key. It asks your wallet                                                                                                                                           | What you approve in the wallet                                                                                                                                                                                         | Your approval, one action at a time. The chain and account are checked first. The fee cap you approved (`max_fee_cap_wei`, default 500 gwei per gas) is enforced before sending (`ui/app/gas.ts`) and checked again after mining (K6)                                                                    |
| **Session signer [S]** (`signer/src/session-worker-core.ts`), a separate process             | The session key. It is created inside [S], protected by DPAPI on Windows (owner-only file elsewhere) and never exported. [S] gets no API key, RPC URL or launch token | (1) `redeemDelegations` to the DelegationManager, value 0, from the session address, on Anvil or Sepolia, after recomputing the approval digest. (2) Sending its own ETH back to the account its key file is named for | (1) The on-chain caveats you signed (amount per period, token, expiry). Before asking [S], policy applies your settings' limits (R4, R9); [S] itself checks that policy said `ALLOW_AUTO`, the digest, gas ≤ 1,000,000 and the gas price cap. (2) A fixed recipient, 21,000 gas and gas price ≤ 500 gwei |
| **Anvil test signer** (`signer/src/anvil-test-signer.ts`)                                    | Anvil's public test keys                                                                                                                                              | Anvil (chain 31337) only                                                                                                                                                                                               | Exists only in a test build (`--conditions=acl-test-build`). The normal build loads `anvil-test-disabled.ts`, which refuses with `NOT_A_TEST_BUILD`                                                                                                                                                      |

**Explain vs prepare vs sign.** The planner chooses a mode (`EXPLAIN`, `PREPARE` or `EXECUTE`), but code can only make
it weaker, never stronger. "Explain / simulate / maybe send…" is lowered to prepare-only, and questions, conditions
and later times ask you instead (`packages/wallet-access-layer/src/request-shape.ts`). An `EXPLAIN` request stops
before anything is built. A `PREPARE` request stops at `VERIFIED` and is rebuilt and checked again when you resume it.
An `EXECUTE` request reaches the confirmation screen, and so does a `PREPARE` request once you press **Sign this request**
to resume it; only the digest you approve there reaches your wallet.
A hedge ("maybe send…"), a dry-run or explain request, or a correction ("actually make it 5") still reaches that
screen, but Sign stays off until you tick a separate "Yes, send it". The kind and your words are in the render model
(`words_check`), so the digest binds them, and `/api/confirm` and the state machine refuse a Sign without the box.

**Leaving the app.** The app never holds your account key, so deleting it takes no funds from you. A session permission
ends at its on-chain expiry whatever happens to the app. The **revoke kit** (`pnpm exit:kit export`) lets you disable it
early from any wallet, and `pnpm exit:kit sweep` returns the session key's gas ETH. The audit log is yours
(`pnpm audit:log report`). Details: [`source/README.md`, Leaving this app](../source/README.md#leaving-this-app-what-you-keep).

---

## 4. The model: what it sees, what it can do, what it can never do

| Model role | When it runs | Sees | Never sees | Output, and how it is checked |
|---|---|---|---|---|
| **Planner** [3] | Every request | Your sanitised words, with every address, ENS name, amount, hash and contact replaced by a handle. Per handle: only its kind, an amount's unit, a contact's label | Keys and seed phrases (the request is blocked first), real addresses, amounts, balances, document text | A typed `IntentIR` of handles. Schema-parsed, then the resolver compares it with your own words |
| **Reader** [4] | Only for a document that rules P1–P6 could not decide | One document's selectable candidates, each inside a 160-character text window either side, datamarked (Spotlighting) | Keys the document scan recognises (such a document is refused or redacted), the address book, other documents, hidden text as a choice | Candidate ids only. Re-checked by the rules and policy |
| **Explainer** [4b] | Explain requests only | Decoded fields and risk flags; every untrusted string replaced by `<STR_n>` | Raw untrusted strings, your text, keys | Prose. Checked by G10; a summary that fails is dropped and logged |
| **Help answerer** (`AI1_HELP`) | Only for a help question ("how do I…?", "why?", a code alone) | Your sanitised question, with handles; the manual sections and catalogue texts code picked for it; for a question about a failure or a code, the outcome codes of your last three requests | A question with pasted text (it is never sent: `PASTED`), keys, real addresses and amounts, documents | A short answer citing the given ids. A code post-check drops it on a wrong length, citation, link or number, a request for a secret or advice to skip a check; the given texts are shown instead. It ends at `EXPLAINED` |
| **Preference compiler** | Only when you add a preference sentence in Settings | That sentence, contact labels, token symbols | Contact addresses, balances, any key material (the sentence is refused first) | A rule from a fixed grammar |

**What the model can never do:** choose an address or amount that is not in your words or the document, choose the
policy verdict, build or change calldata, sign, or reach the network (the model server must be on loopback, and the
model gets no tools). The worst a wrong or hostile model answer can do is cause a refusal or a question. This is
measured: with a worst-case scripted model, 0 of 30 attacks get through the full design, and an exhaustive adversary
that tries every planner output and reader labelling on 38 cases finds 0 harmful runs in 36,168
([failure analysis §1](failure_analysis.md#1-how-failures-were-found)).

**What leaves this computer, and why.** See [`source/docs/PRIVACY.md`, Who sees what, by party](../source/docs/PRIVACY.md#who-sees-what-by-party).
In short: RPC providers see the addresses you read (padded with decoys) and your broadcast, because the chain has to;
the public chain sees sender, recipient, amount and gas, and never a note. The Audit tab lists every RPC call and each model request per
request (provider, role, method, whether decoys or Tor were used), without its parameters. Under each finished reply,
a **privacy receipt** says the same per party: who it was, what it saw (in kind: "your address", "the ENS name you
looked up", never the value), why the app asked, and whether Tor carried it; a request that reached no one says
"nothing left this machine" (`packages/ui/app/privacy-receipt.ts`).

---

## 5. Published designs this builds on

These are ideas, not code. The handle-only planner and the quarantined reader follow the **Dual LLM pattern**
(S. Willison, 2023) and **CaMeL** (Debenedetti et al., 2025). Provenance as a policy input follows CaMeL's
capabilities and information-flow control (**FIDES**). The reader's datamarked windows are **Spotlighting** (Hines et
al., 2024). Full citations, and what each one changed here:
[`source/heimdall-novelty.md`, Prior art](../source/heimdall-novelty.md#prior-art-this-builds-on).
