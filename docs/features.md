# Features: what a user can do, and how each part works

Moved here word for word from the README (2026-11-20 docs audit). The text is the README as of commit `0c22b1e`. Dead paths were scanned and the decoy contradiction was fixed, but not every claim was re-verified line by line. Design detail
per component is in [`architecture.md`](architecture.md) and [`architecture_v3.md`](../architecture_v3.md).

## Checklist

Checked means done and working in the app today, or blocked on purpose where that is the goal. Each line says what
works and what does not; "verified" notes say how it was checked.

**Core wallet tasks**

- [ ] **Send ETH to a contact, ENS name, or `0x` address.** Contacts and `0x` addresses work. On Anvil (`31337`), `buildEnsRegistry` (`packages/ui/src/ens-registry.ts:13-24`) maps `alice.eth`, `bob.eth`, and `<contact>.eth` locally; on Sepolia (`11155111`), the map is empty so any `.eth` name gets `ENS_NOT_FOUND` (on-chain ENS in `packages/wallet-access-layer/src/ens.ts` is **Not implemented** in `ui/src/server.ts`); the MCP gateway refuses ENS outright.
- [x] **Send ERC-20 tokens (USDC, WETH) to a contact or address.** Both are in the Sepolia and Anvil token registries,
  with default limits of 100 USDC and 0.1 WETH per transaction. Needs Foundry's `cast` for K1.
- [x] **Approve a bounded token spend for a protocol; unlimited approvals are blocked.** R1 blocks unlimited
  approvals, R5 blocks an approval above the token's `approve_max` (the per-transaction limit) or a spender taken from
  untrusted content that is not allowlisted. Verified through the real resolver and policy.
- [x] **Revoke an existing token approval.** Builds `approve(spender, 0)` on the token, verified by K1, and shows
  "Revoke Approval" with an allowance of 0 on the confirmation screen. Fixed during the README rewrite: the build step
  used to require an amount, so every revoke was denied (`orchestrator/test/approvals.test.ts`).
- [x] **Get asked a clarifying question when a request is vague or over limit.** Over the per-transaction or daily
  limit (R4), ambiguous or conflicting values (R8), document conflicts (R13), cross-turn changes (R7). Questions are fixed
  templates, never model text, and say which value is the problem ("Please check who to pay: your message names more
  than one recipient").
- [x] **Review and approve or reject transfers proposed by an external AI agent (via MCP).** Proposals are labelled
  `AGENT_PROPOSED`, always need an explicit confirmation, appear in the chat, and can only be confirmed by you.
  Verified end to end on Sepolia.
- [x] **Paste safely.** Seed phrases (10 wordlists, split across turns, encoded) and private keys are blocked before
  the model; pasted text is quarantined and marked untrusted; look-alike addresses (R15) and look-alike sites (R17)
  are blocked, naming the real contact or site.

**Documents, explanations and advanced flows**

- [x] **Pay an invoice from a pasted or uploaded PDF, HTML, or text.** Works, with hidden-text attacks, vendor
  impersonation and conflicting totals stopped. An invoice in ETH is paid in ETH (the transfer kind follows the
  document's token), and near-identical contact names ("shivam", "shivam2") no longer make R16 block a correct invoice.
- [ ] **Explain a transaction in plain English before signing.** An existing transaction can be explained by its hash
  (`EXPLAIN_TX`), with the G10 check on the summary. Your own pending transaction gets the code-decoded confirmation
  screen, not an AI explanation.
- [x] **Explain an EIP-712 signature or Permit prompt.** Paste the typed data: it is decoded by code, Permit, Permit2
  and similar are flagged HIGH, and a summary that plays them down is dropped (G10). Nothing is signed.
- [x] **Grant or revoke scoped session permissions (recurring allowances, agent spending limits).** Ask in the chat
  ("let the session spend up to 20 USDC a day for 30 days", optionally "... to 0x…"): code builds the scope, the
  confirmation screen shows delegate, token, limit, period and expiry, and MetaMask's Delegation Framework v1.3.0
  enforces them on chain. With **Sign automatically** in Settings, payments inside the limit are signed by the session
  key with no wallet prompt (R9), and anything over it asks you. Revoke from Settings, Permissions. Works on Anvil;
  on Sepolia it goes through MetaMask's ERC-7715 permissions. See [`docs/session-permissions.md`](session-permissions.md).
- [x] **Draft a transaction now and sign it later.** "Prepare …" stops at `VERIFIED`; **Sign this request** rebuilds and
  re-verifies it against current chain state, then asks for confirmation (10-minute lifetime).
- [x] **Pre-sign simulation of state changes.** `eth_simulateV1` pre-sign simulation computes balance diffs and events; opt-in (`preSignSimulation`: AUTO / ON / OFF, default AUTO: local only) and skipped by default on non-local RPCs; when skipped, K2/K3 report "not run" (`SKIPPED`), not PASS.

**Queries, settings and what is out of scope**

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
  packages/orchestrator/src/audit-cli.ts verify|export|report <db>` reads it back.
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

- **Checking RPC listener** on 127.0.0.1:8545: Host check (DNS rebinding), Origin allowlist (the UI and MetaMask's
  extension), browser origins cannot call `anvil_*`, `evm_*`, `debug_*`, originless callers need the launch token, and
  every outbound body is scanned for seed phrases (plain and base64) and extended private keys. The scan does not decode
  hex or URL-encoded bodies, and a raw 32-byte private key looks like any other 32-byte value, so it is not caught;
  no request the app builds carries user or model text (every RPC value comes from the builder or a validated hash),
  so the scan is a backstop, not the protection.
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
