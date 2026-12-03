# Architecture

A short map of the running system: how a request flows, which processes run, the data contracts between stages, and
what the system depends on. Every component has a full section in [`architecture_v3.md`](../architecture_v3.md),
which names the implementing file for each claim. Where that document and the code differ, the code is authoritative.

## Trust model in one paragraph

The local model only labels and points. It turns the user's words into an `IntentIR` made of handles (`$addr_1`,
`$amt_1`, `$doc_1.PAYEE`) and never sees an address, an amount, a key or document text. (The reader [4], a second quarantined model call, does
see short windows of a document's text around the addresses and amounts code found in it, so it can say which one is
the payee; it can only pick among those candidates and never sees a key.) Deterministic code resolves the
handles, the policy engine decides, code builds the transaction, and an independent verifier decodes it again. The user
then approves one exact digest on the app's confirmation screen before the transaction is handed to their own wallet (MetaMask shows and signs the transaction itself, and K6 checks what was mined against what was approved). A wrong or hostile model answer can cause a refusal or a question.
It cannot move funds the user did not approve.

## Request flow

Every arrow is code except [3], [4], [4b] and, for a help question, the help answerer (channel `AI1_HELP`,
`wallet-access-layer/src/help.ts`), which are the only model calls in a request. `pipeline.ts` sends a help question
down the explain path as `EXPLAIN` / `NONE`, which ends at `EXPLAINED`; a message that is exactly one catalogue code
("R5") goes there before the planner runs. The model is called once
more outside the request flow: when the user adds a preference sentence, R18's compiler turns it into a rule
(`ui/src/preferences-api.ts`). A typed balance question ("what is my USDC balance?") does not enter this flow: the
server matches it against a words-only grammar and answers from a chain read through [13], with no model and nothing to
sign (D-044, `ui/src/balance-question.ts`).

```
[U] chat ─► [1a] sanitiser ─► [1b] documents ─► [1c] candidates ─► [2] handles ─► [3] planner (model)
                                                                                    │
     [4] reader (rules first, model only if unsure) ◄──────── document roles ───────┘
                │
                ▼
        [5] resolver ─► [6] policy ─► [7] builder ─► [8] assertions ─► [9] verifier ─► [6] policy again
                                                                                          │
   [12] audit log records every step       [U] confirmation screen: user approves one digest ◄┘
                                                                                          │
              [13] egress gateway ◄── RPC ── [11] MetaMask signs ── [9] K6 checks what was mined
```

| Step | Package | What it does |
|---|---|---|
| [1a] sanitiser | `sanitizer` | Normalises text, blocks seed phrases and keys (the request stops at `BLOCKED_SECRET`), quarantines pastes, allocates handles |
| [1b] document normaliser | `docnorm` | PDF, HTML and text into blocks marked visible or hidden, parsed in a sandboxed child process (no network, no writes, no child processes) |
| [1c] candidates | `candidates` | Lists every address, amount, ENS name, EIP-681 URI, chain and token in a document; rules P1–P6 decide when they can |
| [2]–[5] | `wallet-access-layer` | Handle table, planner, quarantined reader, explainer, deterministic resolver, FX; entry point `runAccessLayer()` |
| bridge | `resolver-bridge` | Resolver output → `PolicyInput`, keeping taint (`selected_by`, `pasted`) |
| [6] policy | `policy` | R1–R18 as pure functions. Runs three times: before build, after verify, and at confirm with current settings |
| [7] builder | `builder` | viem builders: native transfer, ERC-20 transfer, bounded approve, revoke, session-permission grant/revoke/redeem |
| [8] assertions | `assertions` | `OutcomeAssertions.sol` checks balance deltas in the same atomic batch. Only for an account that sends its calls atomically (an EIP-7702 smart account). A plain account, the default, gets no on-chain assertion: the screen says "Simulation-only" and K6 compares the mined transaction afterwards |
| [9] verifier | `verifier` | K1 decodes calldata twice (viem, then Foundry `cast`, or the in-process ethers decoder when `cast` is not installed) and hashes EIP-712 data twice (viem and ethers); K2/K3 state diff and events when a simulation result is given; K4 assertions; K6 checks the mined transaction |
| [10] state machine | `orchestrator` | `RequestFlow` in `machine.ts`; pipeline, component registry. K5, the digest binding, is here and not in the verifier: `approvalDigest` (`packages/interfaces/src/digest.ts`) is computed at `verified()` and again in `sendToWallet()`, which refuses a payload that does not hash to the approved digest |
| [11] signers | `signer` | MetaMask (EIP-1193), Anvil test signer (only under `--conditions=acl-test-build`), and the session key in its own process `[S]` (`processManager.ts`, `signerWorker.ts`), which signs only a redemption inside a granted session permission |
| [12] audit log, vault | `orchestrator` | SQLCipher, hash-chained, append-only audit log; encrypted vault for documents and sent transactions |
| [13] egress | `egress` | Checking RPC listener (Host, Origin, method allowlist, DLP) and the three-tier backend |
| MCP gateway | `mcp-gateway` | Lets an outside agent propose a transfer (`AGENT_PROPOSED`). It stops at `AWAITING_CONFIRM` and has no confirm route |

## Request state machine

`packages/orchestrator/src/machine.ts` (`STATES`, `EDGES`). Every transition is written to the audit log, and every input
is schema-parsed before it can move a request. The Mermaid diagram in
[`packages/orchestrator/README.md`](../packages/orchestrator/README.md) is checked against `EDGES` by
`packages/orchestrator/test/diagram.test.ts`, so it is always exact.

| From | To |
|---|---|
| `RECEIVED` | `SANITISED` |
| `SANITISED` | `BLOCKED_SECRET` (terminal), `INTERPRETED` |
| `INTERPRETED` | `CLARIFYING`, `RESOLVED` |
| `CLARIFYING` | `INTERPRETED` |
| `RESOLVED` | `POLICY_CHECKED` |
| `POLICY_CHECKED` | `DENIED` (terminal), `CLARIFYING`, `EXPLAINED` (terminal), `PREPARED` |
| `PREPARED` | `VERIFIED`, `DENIED` |
| `VERIFIED` | `AWAITING_CONFIRM`, `AUTO_REDEEM`, `PREPARED` (resume of a prepared request) |
| `AWAITING_CONFIRM` | `SENT_TO_WALLET`, `DENIED` (user rejected) |
| `SENT_TO_WALLET`, `AUTO_REDEEM` | `POST_VERIFIED` (terminal), `FAILED` (terminal) |

A `PREPARE` request stops at `VERIFIED` and is rebuilt and re-verified when resumed (10-minute lifetime). `AUTO_REDEEM`
is the session-key path: payments inside a live delegation, under an `ALLOW_AUTO` verdict (R9).

## Processes and ports

All listeners bind 127.0.0.1.

| Process | Port (env override) | Started by |
|---|---|---|
| API server `packages/ui/src/server.ts` | 8787 (`ACL_API_PORT`) | `pnpm app:server` / `app:sepolia` / `app:anvil` |
| Vite dev server (UI) | 5173; proxies `/api/` to the API port | `pnpm app:ui` |
| Checking RPC gateway [13] | Sepolia 8545, Anvil mode 8546 (`ACL_EGRESS_PORT`, 1024–65535) | the API server |
| MCP proposal bridge | 43123 (`ACL_GATEWAY_PORT`) | the API server |
| Model server | 8080 llama-server (`ACL_LLM_URL`); 11434 for Ollama | `pnpm llama`, or the user |
| Anvil | 8545 | `pnpm anvil` |
| Helios (optional, Tier 1) | internal port, Sepolia only | the backend manager, only with `STRICT_HELIOS=1` or when Tier 1 is chosen through `POST /api/egress/layer`, and only when the binary is on `PATH` or in `~/.helios/bin/` (Sepolia starts on Tier 2: `tierOrder` in `packages/ui/src/ports.ts`) |
| Document sandbox | none | `docnorm/src/sandbox.ts`, once per document |
| Session signer `[S]` (`packages/signer/src/signerWorker.ts`) | none (IPC with the API server) | the API server, when an account connects (`useSessionKeyFor` in `packages/ui/src/server.ts`, through `SessionSignerProcess.start` in `packages/signer/src/processManager.ts`); stopped when it disconnects. It holds the session key only and is given no API key, RPC URL or launch token (`workerEnv`) |
| MCP gateway | stdio | the agent (Claude Code, Cursor, Codex); see [`mcp-gateway.md`](mcp-gateway.md) |

## RPC backend tiers

`packages/egress/src/rpcBackendManager.ts`. A tier serving the wrong chain is refused, and Sepolia questions are never
answered from the local tier.

1. **Tier 1, Helios** (`VERIFIED`): starts only when the binary exists. Consensus endpoint Nimbus's
   `unstable.sepolia.beacon-api.nimbus.team` (fallback Lodestar's; the checkpoint root comes over https only). Until
   2026-12-02 it was Lodestar's, whose light-client head moves once per epoch, so Helios was "out of sync" 89 % of the
   time; on Nimbus, 1 of 54 samples (`test/helios-lag/RESULTS.md`). A Helios that falls behind later fails the read
   over to Tier 2.
2. **Tier 2, public Sepolia nodes** (`CROSS_CHECKED`): every state read and receipt is asked of two providers of the same
   role. If they disagree, nothing is answered. A role split is on by default (`DEFAULT_ROLE_SPLIT` in
   `packages/egress/src/types.ts`): reads go to publicnode and tenderly, verify to ethpandaops, broadcasts and receipt
   lookups to a pool of five (tatum, nodies, zan, 0xrpc, 1rpc). Fee reads are not cross-checked. Each role uses two of
   its providers at a time, the sender and the cross-check witness; one that refuses (rate or usage limit) or fails is
   swapped for the next in its pool, in cyclic order, and passed over while its cooldown runs (60 s, doubled per
   refusal in a row, up to 30 min; `RoleSplitManager`, which also keeps a per-provider usage log) and rotates the Tor
   circuit on failover.
   - **Account proofs on Tier 2** (on by default on Sepolia since PR #212, `accountProofsOnBoot` in
     `ui/src/server.ts`; `ACL_ACCOUNT_PROOFS=0` (or `off`, `false`, `no`) turns it off; the package default `tier2PublicRpc.accountProofs` is `false`): balance, nonce and code reads at `latest` or a block number become `eth_getProof`,
     verified in-process (`merkleVerifier.ts`) against the state root of a block header that two providers agree on. A
     code read is answered only with code whose `keccak256` is the `codeHash` in that proof. A proof that does not match
     the agreed root, or two providers reporting different roots, fails closed (503). The trust label stays `CROSS_CHECKED`: two operators would
     have to tell the same lie. It is not a consensus proof; only Helios is `VERIFIED`.
3. **Local** (`LOCAL_MODE`, chain 31337): Anvil.

**Choosing a layer at run time**: `POST /api/egress/layer` with `{ "layer": "tier1" | "tier2" | "tier2-proofs" }` calls
`RpcBackendManager.selectLayer()`. `tier2-proofs` means Tier 2 with account proofs on, and automatically keeps Tor
enabled in Settings (auto-starting Tor if needed) while active; switching back to `tier2` or `tier1` restores the saved
Setting (default `DIRECT`). `tier1` is refused when Helios is missing or Tor was explicitly turned on in Settings. Tier 3
is not offered (a local Anvil is another chain), and with `SEPOLIA_RPC_URL` or on a local chain there is no other layer
to choose. The choice is not saved: a restart goes back to the configured layer.

| Trust label | Meaning |
|---|---|
| `VERIFIED` | Tier 1: Helios checked the state against consensus |
| `CROSS_CHECKED` | Tier 2: two independent providers of the same role agreed (also with account proofs on) |
| `UNVERIFIED` | Tier 2 with only one endpoint, or cross-checking off |
| `USER_NODE` | The user's own node (`SEPOLIA_RPC_URL`); trusted to the extent that node is trusted |
| `LOCAL` | Anvil |
| `NONE` | No backend is active |

`SEPOLIA_RPC_URL` replaces all of this with the user's own node (`USER_NODE`), which then becomes the only upstream. See
the README, [Run on Sepolia](../README.md#run-on-sepolia-the-default).

**Before a broadcast.** The gateway recovers the transaction signer (`recoverTransactionAddress`) and calls `rawTxValidator` (`rawTxValidator` in `packages/egress/src/index.ts`, step 6 of
the listener, and `RpcBackendManager.dispatch`) for every `eth_sendRawTransaction`; the app passes `BroadcastGate` (`packages/ui/src/broadcast-gate.ts`). A
transaction is let through only when:
- its chain, destination, value, calldata, recovered sender (`from`), and fee-per-gas ceiling (`max_fee_cap_wei`) match a call the user approved in this app,
- it is the session key's `redeemDelegations` with `value === 0`, recovered sender equal to the session address, and fee within cap (whose limits the on-chain caveats enforce),
- it is an approved batch's self-call to and from the connected account within `max_fee_cap_wei`: one per approved
  batch, since the wallet builds that calldata and a self-call of an EIP-7702 account can execute anything. The first
  matching self-call uses the approval up; only that same transaction (sender, nonce, calldata: a resend or speed-up) may
  be sent again, or
- it is the session key's recorded gas sweep within cap.
Anything else is refused before a node sees it: HTTP 403 with the JSON-RPC error `{ code: -32003, message:
"TOCTOU_GATE_REJECTED: <reason>" }` (`NOT_APPROVED`, `SENDER_MISMATCH`, `FEE_CAP_EXCEEDED`, `REDEEM_VALUE_NONZERO`,
etc.; `gate-errors.ts`), and bytes that do not decode get HTTP 400 with `-32602` `RAW_TX_DECODE_FAILED`. That includes
transactions the app did not build at all: on the gateway network, MetaMask's own "Cancel" (a zero-value transfer to
the account itself at the stuck nonce) and any other site's transactions are refused, so a stuck transaction has to be
cancelled on a network that does not use the gateway. Approvals live for ten minutes and the last 32 are kept;
nonce and gas limit are the wallet's and are not compared. This closes the gap between the digest the user approves and
the bytes MetaMask signs, but only for traffic that goes through the gateway: a wallet pointed at its own provider still
bypasses it, and K6 remains the check for that path.

## Data contracts

The zod schemas in `packages/interfaces/src` are the only shared types. They are parsed at every boundary.
`pnpm schemas` exports them to [`schemas/`](../schemas), and CI fails if the exported files are out of date.
Valid examples are in [`schemas/examples/`](../schemas/examples), and llama.cpp grammars are in
[`schemas/grammars/`](../schemas/grammars).

| Contract | Producer → consumer | Top-level fields (from the JSON schema) |
|---|---|---|
| I1 `SanitizedIntake` | [1a] → [2]/[3] | `version, request_id, turn, text, handles, blocked, pending_questions, flags, answer, pasted_inline` |
| `NormalisedDoc` | [1b] → [1c]/[4] | `version, doc_id, sha256, origin, type, blocks, doc_flags, blocked` |
| I2 `IntentIR` | [3] planner → [5] | `version, _slot_verification, mode, action, slots, ambiguity_flags, clarification_question` |
| I3 `QuarantinedExtraction` | [4] reader → [5] | `version, doc_id, doc_sha256, origin, requested_roles, candidates, llm, resolved, rules_fired, rule_fields, status, clarify, doc_flags` |
| `PolicyInput` | bridge → [6] | 40 fields: action, chain ids, recipient/spender/amount/token with provenance, limits, drift, ambiguity and conflict flags, look-alike flags, `verifier_passed`, `user_preferences`, … |
| I4 `PolicyVerdict` | [6] → [10] | `version, request_id, status, rule_ids, outcomes, reason, clarification_question, warnings` |
| I5 `SimulatedBundle` | [7]–[9] → [10]/[U] | `version, request_id, payload, decoded, state_diff, allowance_diff, events, assertion_spec, public_disclosure, cast_decode_match, k1_decoder, atomic_capability, risk_flags, untrusted_strings, simulation_mode, checks, verified` |
| `RenderModel` | [10] → [U] confirmation screen | `version, request_id, fields, warnings, assertions_plain, public_disclosure, confirmation, max_fee_cap_wei, words_check` |

**Approval digest** (`packages/interfaces/src/digest.ts`): this is the hash of the render model, the payload and the
assertion spec. The payload handed to the wallet must match it (K5, checked in `RequestFlow.sendToWallet`,
`packages/orchestrator/src/machine.ts`; the session signer `[S]` recomputes it too). MetaMask is given the payload, not
the digest: it shows and signs the transaction in its own way. **Verdict status** precedence:
`BLOCK_VIOLATION` > `HALT_CLARIFY` > `REQUIRE_EXPLICIT_TAINT_CONFIRM` > `REQUIRE_CONFIRM` > `ALLOW_AUTO`.

### Policy rules

The rule registry is generated into [`INVARIANTS.md`](INVARIANTS.md), which is the source of truth. This summary was
checked rule by rule against `packages/policy/src/policy.ts` at commit `65afe948` on 2026-12-03.

| Rule | Checks | Outcome |
|---|---|---|
| R1 | Only the enabled tasks; never permits, Permit2, `setApprovalForAll`, unlimited approve, `increaseAllowance`, 7702 delegation, arbitrary calls | block |
| R2 | The chain is the configured one, and only Anvil or Sepolia | block |
| R3 | Each sensitive slot (recipient, spender, target, delegate). One from a document, a paste, an agent proposal or the model's choice needs explicit confirmation (a pasted spender the user then typed back counts as confirmed); any other needs normal confirmation | explicit confirm; otherwise confirm |
| R4 | Per-transaction and daily limits for that token (a token with no limit set is always over it); hard cap; a pasted or untrusted amount; the limits and the amount's unit must match the token and action. The daily total counts transfers and approvals (an allowance uses up the limit like a payment, so N spenders share one daily limit); the window is a rolling 24 hours (`spentToday` in `packages/orchestrator/src/history-store.ts`), as in the MCP gateway ([`mcp-gateway.md`](mcp-gateway.md)) | confirm (explicit for a pasted or untrusted amount); clarify when over a limit or the amount or token is missing; block above the hard cap or when limits or unit do not match the token |
| R5 | Approvals bounded by the intent and `approve_max` (an approval with no amount counts as unbounded); a spender from untrusted content that is not allowlisted; a spender or amount that was pasted; a typed spender that is neither allowlisted nor a contact saved by typing; a spender not approved before (except on a revoke) | block (unbounded; untrusted or pasted and not allowlisted); clarify (pasted and allowlisted, until the user types the spender back; a typed unknown spender, which the question names); explicit confirm (a typed unknown spender whose address the user typed back); new spender confirm |
| R6 | Permission changes only from the user's own channel (evaluated in every mode) | confirm; block otherwise |
| R7 | A value fixed earlier in the request changed without the user saying so | clarify; block when repeated |
| R8 | Ambiguity or conflict flags; a required field is missing | clarify |
| R9 | Automatic signing only on the session path with everything trusted, no pasted text left in the typed words (`pasted_text`: a short pasted "send 0.05 ETH to Alice" names a saved contact, which is never marked pasted), and no document naming another chain (`doc_chain_mismatch`, warning `DOC_CHAIN_MISMATCH`). A contact saved from pasted text counts as trusted only when it is exactly the recipient the live grant names, which the user confirmed on the grant's own screen (`recipient_is_grant_recipient`, compared by address; bug 108) | otherwise confirm |
| R10 | No notes or personal data in calldata: the builder has no free-form field, and the built calldata is checked for text and for the user's own words before signing (`disclosure.ts`) | block |
| R11 | First-time recipient | warning |
| R12 | Unknown contracts; a token outside the registry or without a descriptor | block |
| R13 | Reader conflicts (several payees or none, conflicting amounts, EIP-681 mismatch, the reader model disagreeing with the rules); a document payee the document does not label as the one to pay | clarify |
| R14 | A value only in hidden document text reached a slot | block |
| R15 | Look-alike of a known address; a transfer whose recipient is a known contract (a spender or a token). Near tier: 4–5 characters shared with a known address asks for the explicit confirmation and names the address it resembles (bug 93, 103) | block; near tier: explicit confirm |
| R16 | The document's vendor is a saved contact with another address | block |
| R17 | A look-alike of a known site | block |
| R18 | User preferences (`user_preferences` in settings: `BLOCK` or ask-twice `REQUIRE_EXPLICIT_TAINT_CONFIRM`) | block / explicit confirm |

## State on disk

| What | Default path (env override) | Protection |
|---|---|---|
| Audit log | `~/.acl/ui-audit.db` (`ACL_AUDIT_DB`), key in `<db>.key` | SQLCipher; key via DPAPI on Windows, owner-only file elsewhere; retention `ACL_AUDIT_RETENTION_DAYS` (default 30, `0` keeps all) |
| Vault | `~/.acl/vault.db` (`ACL_VAULT`), key in `vault.db.key` | SQLCipher, same key protection |
| Settings | `~/.acl/settings.json` (`ACL_SETTINGS`) | plain JSON; invalid file → every request refused (HTTP 423) |
| Preferences (R18) | `preferences.json` next to settings (`ACL_PREFERENCES`) | plain JSON |
| Contacts | `~/.acl/contacts.json` (`ACL_CONTACTS`) | plain JSON |
| Model hardware choice | `~/.acl/model-compute.json` (`ACL_MODEL_COMPUTE`) | plain JSON |
| Decoy cohorts | `~/.acl/decoy-cohorts-sepolia.json` (`ACL_DECOY_COHORTS`) | plain JSON |
| Anvil state | `anvil-state.json` next to the vault (`ACL_ANVIL_STATE`) | — |
| Session key | `<vault>.session-key.<chainId>.<account>`, one per chain and account (`sessionKeyPath` in `packages/ui/src/server.ts`) | DPAPI on Windows, owner-only file elsewhere (`packages/signer/src/key-protector.ts`); opened only by `[S]` |

## External dependencies

**Runtime libraries:** these are the non-workspace `dependencies` in `packages/*/package.json`.

| Library | Used by | For |
|---|---|---|
| `viem` | most packages | ABI encoding, typed data, RPC types |
| `ethers` | `verifier` | Second, independent decoder for session-permission calldata (`verifier/src/permission.ts`); K1's second calldata decoder when `cast` is not installed (`decodeWithEthers`) and the second EIP-712 hasher (`verifyK1TypedDataDigest`), both in `verifier/src/verifier.ts` |
| `zod` | `interfaces`, `orchestrator`, `egress`, `ui`, `settings`, `mcp-gateway`, `harness`, `wallet-access-layer` | Contracts and input validation |
| `@scure/bip39`, `@noble/hashes`, `@adraffy/ens-normalize` | `sanitizer`, `candidates`, `docnorm`, `orchestrator`, `attackgen` | Seed-phrase detection, hashing, ENS normalisation |
| `jsdom`, `pdfjs-dist` | `docnorm` | HTML and PDF parsing inside the sandbox |
| `better-sqlite3-multiple-ciphers` | `orchestrator` | SQLCipher storage |
| `@modelcontextprotocol/sdk` | `mcp-gateway` | MCP stdio server |
| `fast-check` | `harness` | Property-based C4 kit |

**External programs and services:**

| Dependency | Required? | Failure behaviour |
|---|---|---|
| llama.cpp `llama-server` (or Ollama) | Yes, except with `--stub` | Planner errors; the request asks the user, nothing is signed |
| Foundry `cast` | No | Without it, K1's second decoder is the in-process ethers v6 decoder (`k1_decoder: 'ethers_fallback'` in the bundle). A `cast` that is found but fails (timeout, bad output) fails K1 closed |
| Foundry `anvil` | Anvil mode only | — |
| Public Sepolia RPCs (Tier 2) | Sepolia, unless `SEPOLIA_RPC_URL` | Disagreement or outage → no answer, request stops |
| Helios | Optional (Tier 1) | Skipped when absent |
| MetaMask | Sepolia | Signs; the app never holds the key |
| Chainlink price feeds (read via the gateway) | Only for USD amounts | Stale or invalid rounds are dropped (default max age 3600 s); a sign-time move beyond 1% slippage stops signing (`wallet-access-layer/src/fx.ts`) |
| Tor SOCKS5 at `127.0.0.1:9050` | Only with Broadcast: Through Tor | Strict fail-closed: no direct fallback |
| Windows PowerShell (DPAPI) | Windows | The server stops at start without it |

The app shows which of these the running setup depends on in Settings, **Independence check**: the model, chain access,
the wallet and the exit kit, each marked as on this computer, partly outside, an outside service or not running, with
how to remove it. The server builds the rows from its running config on each request (`/api/independence`,
`independenceCheck` in `ui/app/independence.ts`).

## Where to go next

- Failure handling per component: [`architecture_v3.md` §10](../architecture_v3.md#10-fallbacks-what-happens-when-something-fails)
- Limitations: [`architecture_v3.md` §11](../architecture_v3.md#11-limitations) and the README's [Known limits](../README.md#known-limits-and-open-bugs)
- Why things are the way they are: [`DECISIONS.md`](DECISIONS.md)
