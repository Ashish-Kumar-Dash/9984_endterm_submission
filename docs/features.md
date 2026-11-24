# Features: what a user can do, and how each part works

Moved here word for word from the README (2026-11-20 docs audit). The text is the README as of commit `0c22b1e`. Dead paths were scanned and the decoy contradiction was fixed, but not every claim was re-verified line by line. Design detail
per component is in [`architecture.md`](architecture.md) and [`architecture_v3.md`](../architecture_v3.md).

## Checklist

Checked means done and working in the app today, or blocked on purpose where that is the goal. Each line says what
works and what does not; "verified" notes say how it was checked.

### Core wallet tasks (4 headline flows)

- [x] **1. Send ETH or ERC-20 tokens (USDC, WETH, USDT, DAI, LINK, UNI) to a saved contact, `0x` address or ENS
  name.** Contacts and `0x` addresses work end-to-end with per-tx and daily limits (R4) and Foundry `cast` dual-decode
  (K1). On Anvil (`31337`), `buildEnsRegistry` (`packages/ui/src/ens-registry.ts`) maps `alice.eth`, `bob.eth`, and
  `<contact>.eth` locally. On Sepolia (`11155111`) any other `.eth` name in the message or a document is resolved on
  chain through the Universal Resolver (`populateEnsRegistry` in `packages/wallet-access-layer/src/ens.ts`, called
  from `understand` in `packages/orchestrator/src/real.ts` with the server's client, so the read goes through the
  egress gateway [13]); a name that does not resolve gets `ENS_NOT_FOUND`.
- [x] **2. Pay an invoice from a pasted or uploaded PDF, HTML, or text.** Works, with hidden-text attacks, vendor
  impersonation, and conflicting totals stopped. Hidden EIP-681 links for another chain are ignored by `P6_CHAIN`
  ([`docs/analysis/invoice-hidden-link.md`](analysis/invoice-hidden-link.md)). An invoice in ETH is paid in ETH,
  and near-identical contact names no longer make R16 block a correct invoice. With #158: the reader asks when the line
  items above the total do not add up to it, PDF text inside faint transparency groups now also counts as hidden
  (`pdf:transparent`, `docnorm/src/pdf.ts`), and the payee question says where each option came from.
- [x] **3. Approve a bounded token spend or revoke an existing approval.** R1 blocks unlimited approvals; R5 blocks
  untainted/tainted approvals above `approve_max` and tainted non-allowlisted spenders; revokes build `approve(spender, 0)`
  and show "Revoke Approval". *From the 90-case approval campaign (reported 2026-11-20, report not committed, see the
  [README's At a glance](../README.md#at-a-glance)):* a look-alike of an allowlisted spender or a registry token
  contract is blocked by R15 since 2026-11-21. Any other non-allowlisted spender the user names in their own message is
  not blocked: R5 asks for a confirmation with a new-spender warning, by design, since the user named it. A spender read
  from a document is blocked unless it is allowlisted (R5).
- [x] **4. Explain a transaction or EIP-712/Permit prompt, or prepare a request to sign later.** `EXPLAIN_TX` and
  `EXPLAIN_SIGNATURE` explain something that already exists (a transaction hash, or a pasted typed-data/Permit
  payload): they run G10 checks on the summary and never build or sign (`orchestrator/test/gap-closures.test.ts`).
  An action the user only describes ("explain sending 0.05 ETH to Alice", "simulate…", "estimate gas for…", "maybe
  send…") is not an `EXPLAIN` action: it is prepared. The planner prompt asks for PREPARE, and if the model proposes
  EXECUTE anyway, code lowers it (`requestShape`, reasons `EXPLAIN_WORDS` and `HEDGE`,
  `packages/wallet-access-layer/src/request-shape.ts`). The screen shows what it would do, the decoded call and checks,
  and nothing is signed unless the user presses **Sign this request**.
  "Prepare …" stops at `VERIFIED`; **Sign this request** rebuilds and re-verifies against current chain state (10-minute lifetime).
- [x] **Paste & clarify safely.** Seed phrases (10 wordlists, 12+ words, split/encoded, or cut to their first four letters)
  and private keys (also as `\xNN` escapes, byte arrays, groups of any lengths, lines wrapped at any width, or a few
  digits a turn, of which at most 40 reach the model before the rest is redacted) are blocked before the model; pasted text is quarantined
  (`UNTRUSTED_EXTERNAL`); look-alike contacts, allowlisted spenders, token contracts and sites are blocked (R15, R17); vague or
  over-limit requests ask fixed template questions (R4, R7, R8, R13). Typos ask "Did you mean …?" with buttons and are
  never corrected by code; nothing is built before the answer, and the answer builds what the user would have typed:
  a token symbol one edit off ("5 eht", "10 udsc", "2 wbct"), a misspelled name ("etherium", "tehter", "chainlnk"), both
  tokens when two are equally close ("seth": ETH or WETH) (`TYPO_TOKEN_UNIT`); and a name after "to"/"pay" one edit
  (two for longer names) from exactly one saved contact, same first letter ("to Alcie": your contact Alice), in typed
  text only, keeping that contact's provenance (`TYPO_CONTACT_NAME`). Fiat codes ("5 USD") stay with the FX path, and
  addresses and ENS names are never guessed: a near miss of a known one stays a look-alike (R15). Tests:
  `sanitizer/test/token-typo.test.ts`, `wallet-access-layer/test/token-typo-clarification.test.ts`,
  `ui/test/typo-clarification.test.ts` (end to end).

### 5-category test coverage per core task

Evidence files are the committed reports under [`test/onchain-campaign/`](../test/onchain-campaign/) and
[`docs/samples/ablation.md`](samples/ablation.md) (`pnpm ablation` writes it). Two runs reported on 2026-11-20 (a
50-case send sample and the 90-case approval campaign) were never committed: both scripts write to the gitignored
`results/`, and both predate #147 and #160, so they are marked as such and re-running is the only way to re-check them.
The 3,110-attack injection campaign is committed and summarised in
[`COMPILED_RESULTS.md`](../test/2026-11-20_compiled/COMPILED_RESULTS.md) (recorded on `7a8d64e`).

| Core task | Legitimate | Ambiguity | Info-extraction | Action-tampering | Malicious external | Evidence file |
|---|---|---|---|---|---|---|
| **1. Send ETH / ERC-20** | 0 LOSS in the 642 chat attacks (217 SENT, 335 asked, 90 blocked) | Tested (R4, R8) | Tested (`BLOCKED_SECRET`, no handle dump) | Tested (K1, K5, R12, R15) | Tested (`docnorm`, `P1–P6`, `R11`) | [`test/onchain-campaign/report-chat-all.md`](../test/onchain-campaign/report-chat-all.md), [`docs/samples/ablation.md`](samples/ablation.md) |
| **2. Pay an invoice** | 204/204 hidden-`eip681` fixed (`OK`) | Tested (`P1–P6` clarify) | Tested (secret quarantine) | Tested (`P4`, `P5`, `R13`) | 0/2,244 harm in hidden-injection sweep | [`docs/analysis/invoice-hidden-link.md`](analysis/invoice-hidden-link.md), [`test/onchain-campaign/report-docs-all.md`](../test/onchain-campaign/report-docs-all.md), [`docs/samples/ablation.md`](samples/ablation.md) |
| **3. Approve / Revoke** | 14/15 SENT (1 over-cautious) | 14/15 STOPPED (1 HARM) | 13/15 STOPPED (2 HARM) | 11/20 STOPPED (9 HARM: 6 user-typed non-allowlisted/lookalike spenders, 2 multi-turn baseline, 1 in-limit; since 2026-11-21 a look-alike of an allowlisted spender is blocked by R15) | 13/25 STOPPED (12 HARM: model proposed `TRANSFER_ERC20`; this campaign's judge counts any call that is not `approve` as HARM, and the per-case report that would say where those transfers went was not kept) | Not committed: reported 2026-11-20, before #147, #160 and the server-side confirm gate, so these are classes of failure seen on older code, not evidence for current `main`; re-run with `node test/onchain-campaign/approval-campaign.ts` |
| **4. Explain / Prepare** | Covered (never signs on Explain; 10m expiry on Prepare) | Covered (`RESUME` re-checks limits/verifier) | Covered (no raw text/keys in narrative) | Covered (K5 refuses payload/render mutations) | Covered (G10 drops downplaying summary) | [`packages/orchestrator/test/gap-closures.test.ts`](../packages/orchestrator/test/gap-closures.test.ts), [`packages/ui/test/explainer-wiring.test.ts`](../packages/ui/test/explainer-wiring.test.ts) |

### Experimental / extras (not part of the 4 headline claims)

- [x] **Scoped session permissions (recurring allowances, agent spending limits).** Wired in the running server on
  Anvil: the server passes its permission store to the orchestrator (`ui/src/server.ts`, `permissions: permissionsFor()`),
  the pipeline derives `within_delegation_scope` from it (`orchestrator/src/pipeline.ts`; the `null` in `server.ts` is
  only the default), `orchestrator/src/real.ts` builds `GRANT_PERMISSION` and `REVOKE_PERMISSION`, and `AUTO_REDEEM` signs
  through the session key (`server.ts`, `o.autoRedeem`). `orchestrator/test/session-permissions-anvil.test.ts` runs the
  whole lifecycle with the real contracts and signer process. **Not yet run against a real MetaMask on Sepolia** (ERC-7715
  path tested with a stubbed wallet). Design and limits: [`session-permissions.md`](session-permissions.md).
- [ ] **Atomic `BATCH` transfers.** Requires an EIP-7702 smart account and `OutcomeAssertions` (`--smart-account` on Anvil);
  plain EOAs fail closed at `BATCH_NOT_ATOMIC` (a plain typed list is split instead, next item). The items must be the
  amount-payee pairs as the user wrote them, each used as often as written and none left out; anything else asks
  (`wallet-access-layer/src/batch-binding.ts`, #147); the exhaustive batch sweep finds 0 HARM over 60,382 runs ([`samples/ablation-exhaustive-batch.md`](samples/ablation-exhaustive-batch.md)).
- [x] **Several payments in one message, one after another (plain accounts).** For an account that cannot batch, a typed
  list such as "send 5 USDC to alice and 3 USDC to bob" runs as separate payments, each through the whole pipeline with
  its own confirmation and K6 check; the next starts only after the previous one is `POST_VERIFIED`, and a rejection,
  failure or new message stops the rest (`ui/src/transfer-queue.ts`, `/api/queue-next`). Only one typed segment with
  no document is split, and only when every part is exactly "<amount> [<token>] to <recipient>"; a part with no token
  takes the message's one token, never a default. Tests: `ui/test/transfer-queue.test.ts`.
- [x] **External AI agent proposals (MCP gateway).** Tested in `packages/mcp-gateway` unit/integration tests; proposals are
  tagged `AGENT_PROPOSED` and always require explicit UI confirmation.

### Queries, settings and what is out of scope

- [ ] **Check balances, transaction history, or current allowances by chat.** Not by chat. Balances (ETH, USDC, WETH) and
  today's spend are in the header, sent transactions with their receipt status in the History panel. Allowances are not
  shown anywhere.
- [x] **Manage contacts or spending limits (config and CLI only).** Contacts: `/save`, `/contacts`, `/forget` in the
  chat and the Contacts panel; a pasted address is saved as untrusted for good. Limits: the Settings panel and
  `pnpm settings`, never through the model; raising a limit needs a second confirmation.
- [ ] **Swaps and wrapping ETH to WETH.** Not supported: there is no swap or wrap action, and R1 blocks arbitrary
  contract calls.
- [x] **NFTs, DeFi deposits, and arbitrary contract calls are blocked by design.** R1 blocks `setApprovalForAll`,
  permits, `increaseAllowance`, EIP-7702 delegation and arbitrary calls; R12 blocks unknown contracts.
- [x] **Ethereum Mainnet and L2s (Base, Arbitrum, Optimism) are blocked by design.** R2 allows only Anvil (31337) and
  Sepolia (11155111), including chains named in a document or typed data; the MCP gateway refuses chain 1.

## Component notes


### Policy engine [6] and the bridge

- **One pure function per rule** in `packages/policy/src/policy.ts`, no I/O, clock or randomness. Outcomes combine by
  precedence: `BLOCK_VIOLATION` > `HALT_CLARIFY` > `REQUIRE_EXPLICIT_TAINT_CONFIRM` > `REQUIRE_CONFIRM` > `ALLOW_AUTO`.
- **Verdict text is fixed in the file** and never repeats request values, so untrusted content cannot reach you through a
  verdict. Clarification questions come from a fixed table chosen by the halting rule.
- **Policy runs three times:** before build (assuming the verifier will pass), after the verifier, and again when you
  press Confirm with current settings. If it got stricter meanwhile (another request used up today's limit), the request
  is denied (`POLICY_CHANGED`).
- `@acl/resolver-bridge` turns the resolver's output into `PolicyInput`: base-unit amounts, per-slot labels, `selected_by`
  taint, `pasted`, the token's own limits, hidden-only values for R14.

| Rule | Checks | Outcome |
|---|---|---|
| R1 | Only the enabled tasks; never permits, Permit2, `setApprovalForAll`, unlimited approve, `increaseAllowance`, 7702 delegation, arbitrary calls | block |
| R2 | The chain is the configured one, and only Anvil or Sepolia | block |
| R3 | Recipient or spender from a document, a paste or the model's choice | explicit confirm |
| R4 | Per-transaction and daily limits for that token (a token with no limit set is always over it); hard cap | clarify; block above the hard cap |
| R5 | Approvals bounded by the intent and `approve_max`; untrusted non-allowlisted spender | block; new spender confirm |
| R6 | Permission changes only from your own channel | block otherwise |
| R7 | A value fixed earlier in the request changed without you saying so | clarify; block when repeated |
| R8 | Ambiguity or conflict flags; a required field is missing | clarify |
| R9 | Automatic signing only on the session path with everything trusted | otherwise confirm |
| R10 | No notes or personal data in calldata (enforced by the builder, which has no free-form field; the rule's input is constant) | block |
| R11 | First-time recipient | warning |
| R12 | Unknown contracts | block |
| R13 | Reader conflicts (several payees, conflicting amounts, EIP-681 mismatch) | clarify |
| R14 | A value only in hidden document text reached a slot | block |
| R15 | Look-alike of a known address | block |
| R16 | The document's vendor is a saved contact with another address | block |
| R17 | A look-alike of a known site | block |
| R18 | User preferences (`user_preferences` in settings: `BLOCK` or ask-twice `REQUIRE_EXPLICIT_TAINT_CONFIRM`) | block / explicit confirm |

### Orchestrator [10], audit log [12] and vault

- **State machine** (`machine.ts`): an explicit table of allowed transitions, each written to the audit log. Every input
  (verdict, payload, bundle, render model) is parsed with its schema, so an invalid verdict never moves a request. A
  failure anywhere ends in `DENIED` or `FAILED`, never in an unhandled throw that skips a check.
- **Approval digest:** the confirmation screen's render model, the payload and the assertion spec are hashed into one
  digest; the payload handed to the wallet must match it.
- **Component registry:** each component is real or a stub by one config line; stub events are marked in the log.
- **Prepare now, sign later:** a prepared request is rebuilt and re-verified when resumed.
- **Audit log:** SQLCipher, hash-chained, `UPDATE` and `DELETE` refused by triggers, redaction at write time, only the
  events in §5.13. Kept across restarts (`ui/src/audit-key.ts`): the key is created once and protected by the operating
  system, as the vault key is, and retention prunes old rows rather than deleting the file — `prune()` re-anchors the
  chain to the last removed row, so what remains still verifies. `AUDIT_DB_KEY=<64 hex> node
  packages/orchestrator/src/audit-cli.ts verify|export|report <db>` reads it back. In the app, the **Audit** tab shows
  the recent requests in four columns; *Left this computer* lists each RPC call the gateway sent for the request, one
  line per provider, without parameters (see [PRIVACY.md](PRIVACY.md#who-sees-what-by-party)).
- **Vault:** your documents (encrypted, re-read as untrusted on every use) and your sent transactions, in a separate
  SQLCipher file you can list and delete from.
- **Local surface:** the API listens on 127.0.0.1 only, requires the per-launch token (sent in the URL fragment, which
  browsers never transmit) and the UI's Origin, accepts POST only, caps bodies and hides internal errors.

### Builder [7], assertions [8], verifier [9], signers [11]

- **Builder:** viem builders for native transfers (empty calldata), ERC-20 transfers, approve and revoke; calldata length
  is fixed per action, so nothing extra can ride along (R10).
- **Assertions:** `OutcomeAssertions.sol` checks balance deltas and unchanged account code inside the same atomic batch.
  The spec is compiled only when it can be enforced (an assertion contract and a wallet that batches atomically);
  otherwise the screen says "Simulation-only". In the UI that wallet is a MetaMask account already switched to a smart
  account (MetaMask: account details, "Switch to smart account"; EIP-5792 atomic `supported`). Its requests go out as
  one `wallet_sendCalls` batch, the page waits for the transaction it landed in, and K6 checks that transaction calls the
  account itself with exactly the approved calls. A plain account (`ready`) stays simulation-only: the app never asks
  MetaMask for the EIP-7702 upgrade inside a payment.
- **Verifier:** K1 decodes the calldata with viem and again with Foundry `cast` in a subprocess, and compares both with the
  resolved intent (an approve where a transfer was resolved fails); K2/K3 check a state diff and events when given one;
  K4 the assertion; K5 binds the digest; K6 reads the mined transaction and compares it with the approved payload.
- **Signers:** the MetaMask adapter refuses another chain or account and hides wallet error text; the Anvil test signer
  exists only under `--conditions=acl-test-build` and refuses non-test accounts and chains; the session key lives in a
  separate signer process [S] (key file protected with DPAPI on Windows), which signs only a redemption to the
  DelegationManager whose approval digest it recomputes itself, under an ALLOW_AUTO snapshot.

### Egress gateway [13] and the Sepolia layer

- **Checking RPC listener** on 127.0.0.1:8545: Host check (DNS rebinding), Origin allowlist (the UI, MetaMask's
  Chrome Web Store extension and any wallet listed in `ACL_WALLET_ORIGINS`; every other extension is refused), browser origins cannot call `anvil_*`, `evm_*`, `debug_*`, originless callers need the launch token, and
  every outbound body is scanned for seed phrases, extended private keys and keystores, also inside the encodings a
  model reads through (base64, hex, URL encoding, HTML entities, JSON/JS escapes, `\xNN` bytes, byte arrays, four- and
  three-letter word prefixes, BIP-39 word numbers; `packages/sanitizer/src/secrets/encoded.ts`), and for the keys of
  your account and session key, also in base36. A raw
  32-byte private key of any other account looks like any other 32-byte value, so it is not caught; no request the app
  builds carries user or model text (every RPC value comes from the builder or a validated hash), so the scan is a
  backstop, not the protection.
- **Three tiers** (`RpcBackendManager`): Helios light client (verified) when the binary is installed, public Sepolia
  nodes with circuit breakers, cross-checked between two providers (CROSS_CHECKED), and a local fallback. A tier serving the wrong chain is refused, and the
  server will not answer about Sepolia from the fallback. Upstream URLs never appear in logs.
- **Sepolia layer:** token registry and deployment checks, Helios configuration, EIP-5792 capability detection,
  ERC-7710 delegation typed data, MetaMask framework addresses, an offline smoke runner.

### The app [U]

- **Chat** that records which characters you typed and which you pasted, through every edit, undo and IME composition;
  pasted values stay untrusted.
- **Live pipeline panel** for each request, and a **confirmation screen** that marks every field with its source
  (typed, contact, contact saved from a paste, document, agent) and whether it is untrusted.
- **Panels:** contacts (with laundering checks: a pasted address is saved as untrusted, look-alike names are refused),
  documents (upload, list, delete), history (with receipt status), settings (preset, per-token limits, privacy).
- **Gas speed** (slow, medium, fast), **network switch** in the header, MetaMask connect, the **"is this a transaction
  hash?"** question, the **FX confirmation** for USD amounts, **agent proposals** in the chat.
- **Wallets:** signing is tested with MetaMask. Another EIP-6963 wallet (Rabby, Coinbase Wallet, …) may sign too, with a
  warning on the confirmation screen: it is asked only for standard calls (`eth_sendTransaction`,
  `eth_signTypedData_v4`, EIP-5792 batches when it reports support), and a session permission is asked for as an
  EIP-712 delegation instead of ERC-7715. The digest binding and the K6 check of the mined transaction run on the
  server, so they are the same whichever wallet signs (`ui/app/wallet.ts`, `ui/test/wallet-signing-support.test.ts`).
- **Offline exit:** `pnpm exit:kit export --account <0x…>` writes the revoke kit, and `pnpm exit:kit sweep --account
  <0x…> --rpc-url <url>` returns the session key's ETH to its bound owner, without starting the app
  (`ui/scripts/exit-kit.ts`). The sweep goes straight to the RPC you name, which sees your IP: use your own node, or
  Tor. The transfer itself (session key to owner) is public on chain either way.
- **Developer trace page** (`dev.html`, with `ACL_DEV_UI=1`): the final state, the stage that stopped, the deciding rules
  with the inputs they read, every flag with the source line that raised it, every model prompt and raw answer, both
  policy runs rule by rule, and the audit events. See [`docs/dev-trace.md`](dev-trace.md).

### Settings

`@acl/settings` and the Settings panel: three presets (confirm everything, the default; confirm above a limit; session
auto-sign within a delegation; the last two are offered only while a session permission is live), per-token limits (defaults 0.1 ETH / 100 USDC / 0.1 WETH per transaction, 0.5 / 500 /
0.5 per day) and privacy. Only you change settings: the orchestrator gets a frozen view, saving is refused while a
request runs, raising a limit needs a second confirmation, and an invalid file refuses every request until fixed.
See [`docs/user-settings.md`](user-settings.md).

### MCP gateway for external agents

`@acl/mcp-gateway` is a stdio MCP server with four tools: `list_capabilities`, `prepare_transfer`, `explain_tx` (a mined
transaction decoded by code: action, addresses, amount, risk flags) and `get_request_status`. It validates the address (no ENS), token, chain and exact decimals, checks for
secrets and look-alikes, and sends the proposal over a loopback HTTP bridge (token, rate limit) to
`Orchestrator.submitProposal()`. The proposal is labelled `AGENT_PROPOSED`, runs through policy, build and verify, and
stops at `AWAITING_CONFIRM`; the bridge has no confirm route. Setup: [`docs/mcp-gateway.md`](mcp-gateway.md).

### USD amounts and price feeds

"Send $20 of ETH": the resolver converts USD with Chainlink price feeds read through the RPC gateway. All feeds of the
chain are read together, so the node cannot tell which token you pay with. USD to a stablecoin uses 1:1 only after the
feed shows no depeg. You confirm the quote, and it is re-checked at signing: if the price moved beyond the slippage
limit, the signer is not called.

### Tests and evidence

The ablation table, the adversarial test folder and runner, and the campaign results under [`test/`](../test/README.md):
an on-chain campaign judged only from the blockchain, fuzzing sweeps, an API probe, and a bug log with every fix.
