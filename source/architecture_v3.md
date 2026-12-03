# Architecture v3: the access layer as built

**Status:** written against `e2e/v0` at `29da250` (2026-11-16), with sections updated since; last checked against the code on 2026-11-24, and spot-checked against `65afe948` on 2026-12-03. The short current map is [`docs/architecture.md`](docs/architecture.md). Where v2.1 ([`architecture_v2.1.md`](docs/archive/architecture_v2.1.md))
says one thing and the code does another, this document follows the code and lists the difference in
[§12](#12-differences-from-architecture-v21). Nothing here is a plan: a feature that exists only on paper is marked
**not built**, one that exists but is not reachable from the app is marked **not wired**.

Every statement names the file that implements it, so it can be checked. Paths are relative to `packages/`.

**Contents**

1. [Principles and how the code enforces them](#1-principles-and-how-the-code-enforces-them)
2. [System overview](#2-system-overview)
3. [Data contracts](#3-data-contracts)
4. [Request lifecycle](#4-request-lifecycle)
5. [Intake: sanitiser, documents, candidates](#5-intake-sanitiser-documents-candidates)
6. [Understanding: handle table, planner, reader, explainer, resolver](#6-understanding-handle-table-planner-reader-explainer-resolver)
7. [Decision: the bridge and the policy engine](#7-decision-the-bridge-and-the-policy-engine)
8. [Execution: builder, assertions, verifier, signers](#8-execution-builder-assertions-verifier-signers)
9. [Runtime: orchestrator, audit log, vault, egress, settings, UI, MCP](#9-runtime-orchestrator-audit-log-vault-egress-settings-ui-mcp)
10. [Fallbacks: what happens when something fails](#10-fallbacks-what-happens-when-something-fails)
11. [Limitations](#11-limitations)
12. [Differences from architecture v2.1](#12-differences-from-architecture-v21)
13. [Evidence: tests, harness, ablation](#13-evidence-tests-harness-ablation)

---

## 1. Principles and how the code enforces them

| Principle                                                                                                                   | Enforced by                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The model has no authority.** It proposes a typed intent; code resolves, decides, builds, verifies; the user approves     | The pipeline order in `orchestrator/src/pipeline.ts`; the state machine refuses any shortcut (`orchestrator/src/machine.ts`, `EDGES`)                                                                                                     |
| **The model never sees or writes a value.** Addresses, amounts, hashes, contacts and documents reach the planner as handles | `sanitizer` turns values into handles; `interfaces/src/i2.ts` (IntentIR) accepts only handles, document roles, token symbols and number words in the recipient, spender, amount, asset and subject slots; the planner grammar (`interfaces/src/i2-grammar.ts`) bounds every slot. The reader model (not the planner) sees short windows of document text (§6.4) |
| **Plans come from trusted input only.** Pasted text and documents never reach the planner as instructions                   | Paste quarantine (`sanitizer/src/paste.ts`, UI segments); documents enter only as `$doc_n` handles; the reader reads them with no tools and only labels candidates                                                                        |
| **Select, do not generate.** A value from a document must be a candidate code found in it                                    | `interfaces/src/i3.ts` refines every resolved value to equal a visible, selectable candidate of the right kind; the reader's output schema allows only existing candidate ids                                                             |
| **Every value carries a label** that never upgrades                                                                         | Labels in `interfaces/src/common.ts`; `joinLabels` (`interfaces/src/primitives.ts`) keeps the most restrictive of the labels it is given; the resolver uses it for a contact (`wallet-access-layer/src/resolver.ts`); the handle table refuses to relabel an `UNTRUSTED_EXTERNAL` handle as trusted (`handleTable.ts`, `setEntry`); the bridge maps labels into `PolicyInput` unchanged |
| **WYSIWYR** (what you see is what the reader read)                                                                          | `docnorm` keeps hidden text as hidden blocks with reasons; hidden candidates are never selectable (P1, I3 refinement, R14)                                                                                                                |
| **Fail closed.** Any parse error, timeout, unknown flag or unexpected state stops the request rather than guessing          | Schema parsing at every boundary; policy throws on invalid input and the pipeline turns that into `DENIED`; the bridge halts on any flag it does not know (§7.1)                                                                          |
| **What you see is what you sign.** One digest binds the payload, the assertion spec and the confirmation screen             | `interfaces/src/digest.ts`; `RequestFlow.approve` and `sendToWallet` (TOCTOU guard) inside the app. MetaMask never sees this digest, so on the wallet path the mined transaction is compared with the approved payload afterwards (K6). Only the session signer [S] re-checks the digest before it signs |
| **Local surface hardening.** Nothing on 127.0.0.1 trusts a web page                                                         | Launch token, Host and Origin checks on the API (`orchestrator/src/local-surface.ts`) and on the RPC listener (`egress/src/index.ts`). The per-launch secret guard for internal ports (`egress/src/internal-port.ts`) exists but the app starts no proxy that uses it; Helios and Anvil listen on loopback without one (§9.4) |

## 2. System overview

### 2.1 Components

```
 user ──► [U] chat (typed / pasted segments, attachments)
            │
            ▼
 [1a] sanitiser ──► blocked? ──► BLOCKED_SECRET (stop; nothing reaches a model or the log)
            │  handles ($addr, $amt, $contact, $ens, $hash, $doc)       pasted blocks
            │                                                              │
            │                    [1b] document normaliser (sandboxed child)◄┘◄── stored attachments
            │                                   │ blocks (visible / hidden + reasons)
            │                    [1c] candidate enumerator ─► candidates
            ▼                                   │
 [2] handle table ─► [3] planner (model) ─► IntentIR (handles and $doc.ROLE only)
                                                │ document roles requested
                          [4] reader: rules P1–P6 first, model only if unsure ─► I3 extraction
                                                │
                          [5] resolver ─► ResolvedIntent (values, labels, flags)
                                                │
                     bridge ─► [6] policy (before build) ─► DENIED / CLARIFYING / EXPLAINED
                                                │ signable
                          [7] builder + [8] assertions ─► unsigned payload (+ spec)
                                                │
                          [9] verifier K1–K4 ─► [6] policy again ─► render model + K5 approval digest ([10])
                                                │
                          [U] confirmation screen ─► user approves the digest
                                                │ [6] policy re-checked at confirm
                          [11] MetaMask (Sepolia) / Anvil test signer ─► broadcast
                                                │
                          [9] K6 compares the mined transaction with the approved payload

 [12] audit log: every step above, encrypted and hash-chained
 [13] egress gateway: every RPC call of the app (127.0.0.1:8545 on Sepolia, :8546 on Anvil → Helios / public nodes / local)
 [S]  session signer process: holds the session key, signs a checked redemption (AUTO_REDEEM)
 MCP gateway: external agents propose transfers that enter at [5] as AGENT_PROPOSED
```

| Component                    | Package (`packages/`) | Main files                                                                                                                                                                                                       | In the app                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [U] UI                       | `ui`                  | `src/server.ts`, `app/*.tsx`, `app/dev/*`                                                                                                                                                                        | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [1a] text sanitiser          | `sanitizer`           | `src/sanitize.ts`, `src/secrets/*`, `src/paste.ts`, `src/handles.ts`                                                                                                                                             | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [1b] document normaliser     | `docnorm`             | `src/normalise.ts`, `src/sandbox.ts`, `src/child.ts`, `src/html.ts`, `src/pdf.ts`                                                                                                                                | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [1c] candidates, P1–P6       | `candidates`          | `src/enumerate.ts`, `src/rules.ts`                                                                                                                                                                               | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| look-alike rules             | `lookalike`           | `src/index.ts` (R15), `src/domains.ts` (R17)                                                                                                                                                                     | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [2] handle table             | `wallet-access-layer` | `src/handleTable.ts`                                                                                                                                                                                             | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [3] planner                  | `wallet-access-layer` | `src/planner.ts`, `src/llm.ts`, `src/provider.ts`, `prompts/`                                                                                                                                                    | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [4] reader                   | `wallet-access-layer` | `src/reader.ts`                                                                                                                                                                                                  | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [4b] explainer               | `wallet-access-layer` | `src/explainer.ts`, `src/g10.ts`                                                                                                                                                                                 | wired for `EXPLAIN_TX`, `EXPLAIN_SIGNATURE`                                                                                                                                                                                                                                                                                                                                                                                                |
| [5] resolver                 | `wallet-access-layer` | `src/resolver.ts`, `src/fx.ts`, `src/accessLayer.ts`                                                                                                                                                             | wired (`buildEnsRegistry` on Anvil; `populateEnsRegistry` on Sepolia)                                                                                                                                                                                                                                                                                                                                                        |
| bridge [5]→[6]               | `resolver-bridge`     | `src/policy-input.ts`                                                                                                                                                                                            | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [6] policy                   | `policy`              | `src/policy.ts`                                                                                                                                                                                                  | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [7] builder                  | `builder`             | `src/builder.ts`                                                                                                                                                                                                 | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [8] assertions               | `assertions`          | `src/index.ts`, `contracts/OutcomeAssertions.sol`                                                                                                                                                                | wired; a spec is compiled only for an account that sends calls atomically (an EIP-7702 smart account whose wallet reports EIP-5792 `supported`) and only when the assertion contract has code. A plain MetaMask account gets no on-chain assertion (§8.2)                                                                                                                                                                                 |
| [9] verifier                 | `verifier`            | `src/simulateAndVerify.ts`, `src/verifier.ts`, `src/k6PostVerify.ts`, `src/riskFlags.ts`                                                                                                                         | wired; pre-sign simulation via `eth_simulateV1` per the `preSignSimulation` setting (AUTO/ON/OFF; default AUTO runs it only on a local chain or the user's own node, so not on the default public-RPC path); K2/K3 report SKIPPED when skipped                                                                                                                                                                                             |
| [10] state machine, pipeline | `orchestrator`        | `src/machine.ts`, `src/pipeline.ts`, `src/real.ts`, `src/registry.ts`                                                                                                                                            | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [11] signers                 | `signer`              | `src/metamask.ts`, `src/anvil-test-signer.ts`, `src/session-key.ts`, `src/processManager.ts`, `src/signerWorker.ts`, `src/session-worker-core.ts`                                                                 | MetaMask, Anvil test signer, and session key (`[S]` in its own process, gated on EIP-7702 smart account) wired                                                                                                                                                                                                                                                                                                                             |
| [12] audit log, vault        | `orchestrator`        | `src/audit.ts`, `src/audit-store.ts`, `src/vault.ts`, `src/document-store.ts`, `src/history-store.ts`                                                                                                            | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [13] egress                  | `egress`              | `egress/src/index.ts`, `egress/src/rpcBackendManager.ts`, `egress/src/centralEgress.ts`, `egress/src/socksTransport.ts`, `egress/src/jitter.ts`, `egress/src/roleSplitManager.ts`, `egress/src/decoyPadder.ts`, `egress/src/crossCheck.ts`, `egress/src/merkleVerifier.ts`, `egress/src/internal-port.ts` | checking listener wired with default-deny method allowlists (`ALLOWED_RPC_METHODS` + Anvil-only `ANVIL_ONLY_RPC_METHODS`); `CentralEgress` deny-by-default host allowlist active on all non-local requests; on Sepolia with public providers the role split (`RoleSplitManager`, `DEFAULT_ROLE_SPLIT`) and decoy padding of single-address reads (`DecoyPadder`) are on by default; Tor (strict fail-closed) and timing jitter are opt-in; account proofs are on by default on Sepolia since PR #212 (`accountProofsOnBoot` in `ui/src/server.ts`); `canaryDetector` is not called by the running app (it is the oracle of `egress/test/canary.test.ts`; the gateway's own outbound check is `containsSecret` + `secretsToBlock`); `createHeliosRpcProxy` and `internalRequestAllowed` are not started by the app (tests only) |
| settings                     | `settings`            | `src/settings.ts`, `src/first-run.ts`                                                                                                                                                                            | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| MCP gateway                  | `mcp-gateway`         | `src/gateway.ts`, `src/http-sink.ts`, `src/orchestrator-sink.ts`                                                                                                                                                 | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| contracts                    | `interfaces`          | `src/i1.ts` … `src/i5.ts`, `src/policy-input.ts`, `src/digest.ts`, `src/invariants.ts`                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| networks                     | `config`              | `src/networks.ts`                                                                                                                                                                                                | —                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### 2.2 Processes and ports

| Process                                 | Listens on                                      | Started by                                  | Trust                                              |
| --------------------------------------- | ----------------------------------------------- | ------------------------------------------- | -------------------------------------------------- |
| API server (`ui/src/server.ts`)         | 127.0.0.1:8787 (`ACL_API_PORT`)                 | `corepack pnpm app:server`                  | Holds the vault key; runs the whole pipeline       |
| Vite dev server (UI)                    | 127.0.0.1:5173                                  | `corepack pnpm app:ui`                      | Serves the page; proxies `/api/` to 8787           |
| Checking RPC listener + backend manager | 127.0.0.1:8545 on Sepolia, 127.0.0.1:8546 in Anvil mode, where Anvil keeps 8545 (`ACL_EGRESS_PORT`, 1024–65535; `ui/src/ports.ts`) | the API server at start; an invalid port, a port already in use, or the Anvil port stops the server with exit code 1 (`bootEgressGateway`) | The app's only door to the chain, in both modes. MetaMask uses its own provider unless it is pointed at the gateway |
| Session signer [S]                      | none (IPC with the API server)                  | the API server, when an account connects (`signer/src/processManager.ts` forks `signerWorker.ts`) | Holds the session key and nothing else; signs one checked redemption or the return of its gas ETH; takes the parent's policy snapshot as given (§8.4) |
| MCP proposal bridge                     | 127.0.0.1:43123 (`ACL_GATEWAY_PORT`)            | the API server                              | Accepts `submit`, `status` and a read-only `explain` only, with a token; never `confirm` |
| Document sandbox child                  | none                                            | `docnorm/src/sandbox.ts`, per document      | No writes, no network, no child processes, no eval |
| Model server                            | 127.0.0.1:8080 (llama-server) or 11434 (Ollama) | the user (`corepack pnpm llama`)            | Sees prompts only                                  |
| MCP gateway (stdio)                     | none (stdio)                                    | the agent (Claude Code, Cursor, Codex)      | Zero authority                                     |
| Anvil                                   | 127.0.0.1:8545                                  | `corepack pnpm anvil`                       | Local test chain only                              |
| Helios (optional)                       | 127.0.0.1:8546 (`tier1Helios.internalPort`); the binary itself checks no secret | the backend manager on Sepolia, only with `STRICT_HELIOS=1` or when Tier 1 is selected, the binary exists and Tor is off | Verifies RPC answers                               |

## 3. Data contracts

All contracts are zod schemas in `interfaces/src`, parsed at every boundary. JSON files generated from them live in `/schemas`
(`pnpm schemas`); a test fails when they drift.

### 3.1 Labels and handles (`common.ts`, `primitives.ts`)

- **Labels:** `USER`, `ADDRESS_BOOK`, `ADDRESS_BOOK_FROM_EXTERNAL`, `CHAIN_VERIFIED`, `UNTRUSTED_EXTERNAL`, `AGENT_PROPOSED`.
  `joinLabels` (`primitives.ts`, `LABEL_RANK`) ranks them from least to most restrictive as `USER` = `ADDRESS_BOOK` <
  `CHAIN_VERIFIED` < `ADDRESS_BOOK_FROM_EXTERNAL` < `UNTRUSTED_EXTERNAL` = `AGENT_PROPOSED`, and returns the most
  restrictive of its inputs. In the app the resolver calls it when a contact handle resolves (the handle's label joined
  with `ADDRESS_BOOK`). The handle table's `createDerivedValue` calls it too, but nothing calls `createDerivedValue`.
- **Handles:** `$addr_n`, `$ens_n`, `$amt_n`, `$hash_n`, `$contact_n`, `$doc_n`. One allocator per conversation keeps the
  same value on the same id across turns (`sanitizer/src/handles.ts`, `HandleAllocator`).
- **Amounts** cross every interface as base-unit decimal strings (`Uint256Str`, `Int256Str`), never floats; parsing is
  total (bad input gives null, never a throw).
- **`selected_by`:** a value chosen out of a document carries `{ doc_id, sha256, block_id, span }`. Any non-null
  `selected_by` counts as taint for R3, R4 and R9.
- **`pasted`:** set on a handle whose value the user pasted (from UI paste events), kept across turns, and never cleared
  by editing (`ui/app/provenance.ts`). A pasted recipient, spender or amount needs the explicit confirmation (R3, R4);
  any pasted text left in the typed words (`pasted_inline` → `pasted_text`) rules out automatic signing (R9).

### 3.2 I1 `SanitizedIntake` (`i1.ts`), producer [1a]

Sanitised text with handles in place of values, the handle table, `pending_questions` (a 32-byte value awaiting
"is this a transaction hash?"), intake `flags`, and `blocked` (`{ kind, count }`). Refinements: a blocked intake carries no text
and no handles; handle ids are unique and match their kind; every handle token in the text is defined.
`plannerView()` strips handle values before anything goes to the planner: an address, hash or document handle shows its
kind only; an amount shows its unit; a contact shows its display label.

### 3.3 I2 `IntentIR` (`i2.ts`, `i2-grammar.ts`), producer [3]

`{ mode: EXECUTE | PREPARE | EXPLAIN | CLARIFY, action, slots, ambiguity_flags, clarification_question }`.
Actions: `TRANSFER_NATIVE`, `TRANSFER_ERC20`, `APPROVE`, `REVOKE_APPROVAL`, `GRANT_PERMISSION`, `REVOKE_PERMISSION`,
`EXPLAIN_TX`, `EXPLAIN_SIGNATURE`, `BATCH`, `NONE`. Slots: `recipient`, `spender` (`handle` or `doc_role`), `amount` (`handle`,
`doc_role`, or `literal` number words only), `asset` (a `symbol` of 2–12 letters and digits, which the resolver then looks
up in the registry, or a `doc_role`; never a handle), `chain` (a name), `limit`, `expiry`, `subject`, and `batch` (up to 16
items, each with its own `action`, `recipient`, `amount`, `asset`, `spender`; used with action `BATCH`). The `recipient`,
`spender`, `amount`, `asset` and `subject` slots must match their handle, role or word pattern, so a raw `0x…` value does
not fit them; `chain`, `expiry` and `limit` are plain strings in `IntentIR` and are bounded patterns only in the grammar.
`IntentIRGrammar` is the grammar-safe twin used for constrained decoding (there a spender is never a `doc_role`); a
property test proves everything it admits parses as `IntentIR`. The grammar lets the model emit only these
ambiguity flags: `MISSING_*`, `AMBIGUOUS_*`, `CONFLICTING_VALUES`, `UNSUPPORTED_ACTION`, `MULTIPLE_ACTIONS`;
`LLM_FAILURE` and `PENDING_QUESTION` are set by code only.

### 3.4 `NormalisedDoc` (`doc.ts`), producer [1b]

`{ doc_id, sha256, origin: UPLOAD | PASTED | URL, type, blocks[], doc_flags[] }`. Every block has `block_id`, `text`,
`visible`, `hidden_reasons`, optional `page`. Nothing is dropped: hidden text is a block with `visible: false`. Document
flags (`DocFlag`): `HAS_HIDDEN_TEXT`, `HAS_METADATA_TEXT`, `HAS_ANNOTATIONS`, `HAS_FORMS`, `HAS_INVISIBLE_CHARS`,
`TRUNCATED`, `NO_TEXT_LAYER`, `SECRET_REDACTED`, and the failure flags `TOO_LARGE`, `UNSUPPORTED_TYPE`, `PARSE_ERROR`
(also used for a timeout) and `SECRET_BLOCKED`. The reader adds its own flags to the extraction (`HIDDEN_PAYMENT_DETAILS`,
`LOOKALIKE_DOMAIN:<site>`, §5.3).

### 3.5 I3 `QuarantinedExtraction` (`i3.ts`), producer [4]

`{ requested_roles, candidates, llm: { called, labels, none_found }, resolved: { ROLE: { candidate_id, value,
corroboration } }, rules_fired, status: OK | CLARIFY | BLOCK | NONE_FOUND, clarify?, doc_flags }`. Roles: `PAYEE`,
`AMOUNT_DUE`, `SUBTOTAL`, `TAX`, `TOKEN`, `CHAIN`, `VENDOR_NAME`. Candidate kinds: `ADDRESS`, `ENS`, `AMOUNT`, `EIP681`,
`CHAIN`, `TOKEN_SYMBOL`, `LINE`. Refinements: a resolved value equals the `normalized` text of a
visible, selectable candidate whose kind fits the role (`ROLE_KINDS`: a PAYEE is `ADDRESS`, `ENS` or `EIP681`); labels
reference only existing ids; `P5_VENDOR_MISMATCH` forces `BLOCK`; `P6_DOC_TOKEN_IGNORED` and `P5_VENDOR_UNVERIFIED` forbid `OK`.

### 3.6 `PolicyInput` (`policy-input.ts`), producer: the bridge

One flat record per request: `mode`, `action` (plus the never-proposable `DELEGATE_7702`, `PERMIT`, `PERMIT2`,
`SET_APPROVAL_FOR_ALL`, `INCREASE_ALLOWANCE`, `ARBITRARY_CALL`), `path` (`PER_ACTION` | `SESSION`), `act_mode`, `imperative`,
`prescheduled`, `pasted_text`, `configured_chain_id`, `requested_chain_ids`, labelled `recipient` / `spender` / `delegate` /
`target` / `amount` (each `{ value, label, selected_by, from_hidden_block, pasted }`), `token`, `limits` (for that token
only, with the token named in `limits.token`), `approval`, `permission_change`, `within_delegation_scope`,
`verifier_passed`, `drift`, `ambiguity_flags`, `conflict_flags`, `reader_rules_fired`, `lookalike_of_known`,
`recipient_is_contract`, `spender_confirmed`, `lookalike_domain`, `first_time_recipient`, `saved_from_paste`,
`vendor_name_match`, `lookalike_link`, `doc_chain_mismatch`, `contract_unknown`, `calldata_has_note_or_pii`,
`disclosure_beyond_policy`, `user_preferences` (R18: up to 64 `UserPreference` records from settings, each
`{ id, effect: BLOCK | CONFIRM_TWICE, counterparties, token, above }`). The optional fields (`pasted_text`,
`recipient_is_contract`, `spender_confirmed`, `saved_from_paste`, `vendor_name_match`, `lookalike_link`,
`doc_chain_mismatch`, `user_preferences`) mean "no" or "none" when absent. The bridge always sets `delegate` and `target`
to null. Fields are named after the rule that reads them (`invariants.ts`, `reads`).

### 3.7 I4 `PolicyVerdict` (`i4.ts`), producer [6]

`{ status, rule_ids, outcomes: [{ rule_id, status, detail? }], reason, clarification_question?, warnings }`. The schema
checks itself: `status` must equal `combineOutcomes(outcomes)`, each outcome must be one its rule may produce
(`rules.ts`, `RULE_OUTCOMES`), and `ALLOW_AUTO` can come only from R9.

### 3.8 I5 `UnsignedPayload` and `SimulatedBundle` (`i5.ts`), producers [7]–[9]

Payload kinds: `TX` (exactly one call), `BATCH` (1–16 calls, `atomic_required: true`), `TYPED_DATA` (EIP-712 JSON),
`PERMISSION_REQUEST` (an ERC-7715 request, with the recipient the app enforces, or null). The
bundle carries the payload, decoded fields, state and allowance diffs, events, the assertion spec, public disclosure,
`cast_decode_match`, `atomic_capability`, `risk_flags`, `untrusted_strings` (max 64),
`simulation_mode`, `checks: { K1…K4 }` and `verified`. Risk flags: `UNLIMITED_APPROVAL`, `SET_APPROVAL_FOR_ALL`,
`PERMIT`, `PERMIT2`, `EIP7702_AUTHORIZATION`, `DELEGATION_GRANT`, `UNKNOWN_VERIFYING_CONTRACT`, `CHAIN_MISMATCH` (these
eight are HIGH), `LONG_DEADLINE`, `INCREASE_ALLOWANCE`, `MULTICALL_WRAPPED`, `UNKNOWN_CONTRACT`,
`FIRST_TIME_COUNTERPARTY`, `NATIVE_VALUE_TO_CONTRACT`.

### 3.9 `RenderModel` (`render.ts`)

What the confirmation screen shows, as data: `fields[]` (`key`, `canonical`, `display`, `source`, `untrusted`),
`warnings`, `assertions_plain`, `public_disclosure`, `confirmation` (the pipeline sets `NORMAL` or `TAINT_EXPLICIT`; the
schema also lists `NONE` and `BLIND_CHECK`, which nothing produces) and optional `max_fee_cap_wei`. A field's `source` is
`USER`, `ADDRESS_BOOK` (with the contact label), `ADDRESS_BOOK_FROM_EXTERNAL`, `DOCUMENT` (doc id, hash, block),
`AGENT_PROPOSED` or, for the session key shown on a grant, `COMPUTED` (`orchestrator/src/pipeline.ts`, `renderModelFor`,
`counterpartySource`).

### 3.10 Approval digest (`digest.ts`)

`keccak256("EF-AL/approval/v1" ‖ core ‖ keccak(canonical(assertion_spec)) ‖ keccak(canonical(render_model)))`, where
`core = canonical(chainId, from, calls[(to, value, data)])` for transactions, `canonical(chainId, from,
typedDataHash)` for typed data, or `canonical(chainId, from, permissionRequest, recipient)` for a `PERMISSION_REQUEST`.
Canonical JSON sorts keys and allows only safe integers. An absent spec hashes as 32 zero
bytes. One implementation (`approvalDigest` in `@acl/interfaces`) is shared by `[10]` `RequestFlow`, `[S]` `checkRedemption`, and the harness.

### 3.11 Invariant registry (`invariants.ts`)

R1–R18, P1–P6, K1–K6 and G1–G12 as data: title, text, the `PolicyInput` fields each rule reads, the outcomes it may
produce, and the oracles that check it. `ACTION_REQUIRES` gives each action's required slots and payloads.
[`docs/INVARIANTS.md`](docs/INVARIANTS.md) is generated from it.

## 4. Request lifecycle

### 4.1 State machine (`orchestrator/src/machine.ts`)

One `RequestFlow` per request id. Every transition is checked against `EDGES` and written to the audit log; an illegal
transition or a failed guard writes `state.refused` and throws.

```
RECEIVED → SANITISED → { BLOCKED_SECRET | INTERPRETED }
INTERPRETED → { CLARIFYING | RESOLVED }          CLARIFYING → INTERPRETED
RESOLVED → POLICY_CHECKED → { DENIED | CLARIFYING | EXPLAINED | PREPARED }
PREPARED → { VERIFIED | DENIED }                VERIFIED → { AWAITING_CONFIRM | AUTO_REDEEM | PREPARED }
AWAITING_CONFIRM → { SENT_TO_WALLET | DENIED }  SENT_TO_WALLET, AUTO_REDEEM → { POST_VERIFIED | FAILED }
terminal: BLOCKED_SECRET, DENIED, EXPLAINED, POST_VERIFIED, FAILED
```

Guards:

- `BLOCKED_SECRET` is terminal; its audit event carries only the secret's kind and count.
- `policyChecked(verdict)`: the verdict is parsed; `BLOCK_VIOLATION` → `DENIED`; `HALT_CLARIFY` or mode `CLARIFY` →
  `CLARIFYING`; mode `EXPLAIN` → `EXPLAINED`.
- `prepared(payload, spec)`: only from `POLICY_CHECKED`, only in mode `PREPARE` or `EXECUTE`; the payload and spec are
  parsed and stored.
- `verified({ bundle, renderModel, verdict })`: the bundle must be `verified`, belong to this request, and be exactly
  the stored payload and spec (canonical JSON equality). The effective status is the stricter of the pre-build and
  post-verify verdicts; anything not signable → `DENIED`. The digest is computed here. Mode `PREPARE` stops at
  `VERIFIED` with a 10-minute TTL; `EXECUTE` moves to `AWAITING_CONFIRM`, or to `AUTO_REDEEM` only for `ALLOW_AUTO`
  and never after a `resume()`.
- `resume()`: only for a stored, unexpired prepared payload; switches to `EXECUTE` and goes back to `PREPARED`, so it is
  rebuilt and re-verified.
- `approve({ request_id, digest })`: only in `AWAITING_CONFIRM`, only for this request, only for the verified digest.
- `sendToWallet(payload, spec, renderModel)`: recomputes the digest of what is about to be sent; any difference
  invalidates the approval (TOCTOU guard). The approval is single-use, and the stored verified copy is handed over, not the
  caller's object.

### 4.2 Pipeline (`orchestrator/src/pipeline.ts`, `Orchestrator`)

`submit()` for a chat request:

1. **[1a]** `sanitizer(input)` → intake and quarantined pastes. `request.received` logs an HMAC of the text (the text
   itself only with transcripts on, and never when [1a] redacted anything).
2. **Documents** (`documents.ts`): pasted blocks and attachments go through [1b] and [1c]; `doc.normalised` logs ids,
   hashes, flags and counts. A secret anywhere in a document blocks the whole request.
3. `flow.sanitised(blocked)` → `BLOCKED_SECRET` ends here.
4. **[2]–[5]** `understand(intake, { docs, candidates, clarifications })` → `{ intent, resolved }`; `intent.proposed`
   logs the model's own proposal (copied before the clarification pass can rewrite it). Mode `CLARIFY` → `CLARIFYING`
   (`MODEL_ASKED`). The model's mode can only be lowered: when the user's own words do not read as a command to act
   now, the resolver turns `EXECUTE` into `PREPARE` (§6.5, `request-shape.ts`); the flow follows the lowered mode and
   `intent.mode_lowered` logs the reasons. The same reading is kept per request as R9's `imperative`, and
   `pasted_inline` as R9's `pasted_text`.
5. **[6] before build:** `evaluatePolicies(toPolicyInputs(resolved, ctx(verifier_passed: true, hidden_only_values)))`: one
   `PolicyInput` for a single action; for a `BATCH`, one for the request as a whole plus one per item, and the
   strictest verdict wins. It asks "would this be allowed once verified?", because R9 needs a passed verifier. A throw
   here becomes a fixed R1 `BLOCK_VIOLATION` verdict ("Invalid policy input").
6. Mode `EXPLAIN` → the explainer runs (§6.4) and the request ends `EXPLAINED`.
7. **[8]** `assertions(resolved, buildCtx)` and **[7]** `builder(resolved, buildCtx)`. No builder for the action →
   `DENIED: BUILDER_UNSUPPORTED`. A grant or revoke of a session permission is checked first (`permissionPrecheck`,
   `orchestrator/src/permissions.ts`) and refused with its own reason. A `BATCH` on a plain account, or without the
   assertion contract, is refused before the build → `DENIED: BATCH_NOT_ATOMIC` (a batch is only ever signed as one
   atomic bundle; the pipeline never splits it up). Before the pipeline, the server splits a plain list of payments
   on such an account into single payments that run one after another, each as its own request
   (`ui/src/transfer-queue.ts`, `splitTransfers`): only with no attached document, only when every part is
   "<amount> [<token>] to <recipient>", at most 10 parts, and only when the whole message reads as a command
   (`requestShape`). If any of the message was pasted, every step is submitted as pasted. A list it cannot split still
   reaches this check.
8. **[9]** `verifier(payload, spec, resolved, buildCtx)`. Not verified → `DENIED: VERIFIER_FAILED`.
9. **[6] after verify** with the real verifier result. A throw → `DENIED: POLICY_ERROR`.
10. The render model is built from the bundle (§3.9) and `flow.verified()` runs; `pending` holds the payload, spec,
    render model and digest.

`confirm(submission, signer)`:

1. If the amount came from an FX conversion, the quote is re-checked against live rates; slippage → `DENIED`.
2. **[6] at confirm**, with current settings. If the status is now stricter than what the user was shown (for example
   another request used up today's limit) → `DENIED: POLICY_CHANGED`.
3. `approve` → `sendToWallet` → `signer.sign()`. A signer error → `FAILED: <code>`; a wallet rejection → `FAILED: REJECTED`.
4. `signed` logs the payload; the receipt is polled (100 ms backing off to 2 s, up to 180 s). No receipt →
   `FAILED: RECEIPT_TIMEOUT`, or `FAILED: RECEIPT_UNAVAILABLE` when the RPCs refused the last lookup (rate limit, used-up
   quota, cross-check could not run), so whether it was mined is unknown; status not 1 → `FAILED: REVERTED`.
5. **K6** (`postVerify`) → `POST_VERIFIED` or `FAILED: K6_MISMATCH`.

`resume(submission)` rebuilds and re-verifies a prepared request (steps 7–10). `submitProposal(proposal)` is the agent
path (§9.7): no text reaches a model, every slot is `AGENT_PROPOSED`, and it joins at step 5. `submitAppRequest` is the
same for the app's own buttons (revoke a permission, fund the session key): no text, no model, slots labelled `USER`.
`autoRedeem(submission, signer)` runs a request that reached `AUTO_REDEEM`: it checks again that the transfer is inside
the live delegation (`OUTSIDE_DELEGATION` otherwise), has the session signer sign it, then waits for the receipt and
runs K6 as `confirm` does.

### 4.3 Component registry (`orchestrator/src/registry.ts`, `stubs.ts`, `real.ts`)

Each of `sanitizer`, `understand`, `assertions`, `builder`, `verifier`, `postVerify` is `real` or `stub` by config; the
state machine, policy, bridge, audit log and signer adapter are always real. Stub events are logged with `stub: true`. The
stubs handle only native-ETH transfers and are not security controls. The app runs everything real; `--stub` swaps [1a]
and [2]–[5] for stubs so the spine runs with no model.

`real.ts` adapters only translate representations. `actionSlots()` projects a resolved intent onto what [7]–[9] need:
counterparty (recipient or spender), token (zero address for ETH), amount (forced to 0 for a revoke), chain. It returns
null (no build) for any action outside `TRANSFER_NATIVE`, `TRANSFER_ERC20`, `APPROVE`, `REVOKE_APPROVAL`, for a missing
counterparty, for a missing amount (except revoke), or for a token without a contract address. Two cases are built
outside `actionSlots`: a `BATCH` (`batchItems`, only with the assertion contract and an atomic wallet), and the session
permission payloads (`permissionPlan`: a grant, a revoke, or a transfer redeemed by the session key).

## 5. Intake: sanitiser, documents, candidates

### 5.1 [1a] Text sanitiser (`sanitizer`)

Code only. `Sanitizer.sanitize()` (`src/sanitize.ts`) runs six steps in a fixed order; one `Sanitizer` per conversation
holds the handle allocator and the cross-turn seed carry.

1. **Bound.** Input over 50,000 characters is cut; malformed UTF-16 is repaired. If UI `segments` are given they must join
   to exactly the text, or it throws.
2. **Normalise** a working copy (`src/unicode.ts`) _before_ any detector: NFC, then strip zero-width and invisible
   formatting characters, bidi controls, Unicode tag characters and variation selectors. NFKC is not applied to the text,
   because it would rewrite values (`10²` → `102`); those characters are flagged in step 6 instead.
3. **Secrets** (`src/secrets/*`), first match by priority `PRIVATE_KEY` > `BIP39` > `XPRV` > `KEYSTORE` > `REGISTRY_SECRET`:
   - **BIP-39** (`bip39.ts`): all ten official wordlists, Latin lists without accents; separators, numbering ("1.", "#3")
     and up to a few noise tokens ignored; a window of 12/15/18/21/24 list words with a **valid checksum** blocks; a run of
     8 or more list words without a valid window is redacted as partial (`[REDACTED:bip39-partial]`); Chinese phrases
     without spaces are split. A **cross-turn carry** of trailing list words means a phrase sent in pieces blocks on the
     piece that completes it. An English window in which at least two thirds of the words are everyday chat words
     (`isChat`, `CHAT_WORDS`) is read as conversation: it is neither blocked on its checksum nor counted towards a
     partial phrase.
   - **Encoded** (`encoded.ts`): base64 and base64url (including short pieces), letters spaced out, leetspeak, and a
     phrase written as its BIP-39 word numbers (`#1019 #2029 …`, or plain numbers next to a seed word; counted from 0
     and from 1). A checksum-valid phrase or a decoded key counts; in decoded bytes a partial phrase, or a text made
     mostly of list words, counts too (`viewKinds`, `isListWordDump`); every hit blocks. One exception blocks on shape: 12 or more three-letter tokens in a row that all start words of one list
     (`findThreeLetterPhrases` in `bip39.ts`), since three letters leave too many candidates for the checksum to decide.
     A base36 key and a prefix phrase sent in pieces over several turns have their own carries (`detectSplitBase36`,
     `detectSplitThreeLetter`), like the split-key and BIP-39 carries: the piece that completes one blocks.
   - **32-byte hex** (`hex32.ts`): found contiguous, grouped or split over lines, with fullwidth digits read as ASCII,
     or written in base36 (45–52 characters, one case; a base36 value that is not blocked is redacted without the hash
     question below). The
     value is derived as a secp256k1 key locally; if that matches the user's own or a known address, or the message calls it
     a key ("private key", `PRIVATE_KEY=`) → block. Else a strong hash cue ("tx hash", "txid", "transaction hash") or a
     prior "yes, it is a hash" → a public `$hash` handle. An invalid scalar cannot be a key → hash. Otherwise →
     `PENDING`: redacted in the text, and the UI asks the user (never the model) "is this a transaction hash?". A run
     of 32 to 63 hex digits in chat that is not address-length and has a letter a–f is redacted (`findChatPartialHex`).
   - **Other** (`other.ts`): extended private keys (xprv and SLIP-132 variants, even with a bad checksum) block; extended
     public keys are redacted; keystore JSON v3 blocks; a WIF key with a valid checksum blocks, and other Base58
     key-shaped values are redacted unless they are the key of a known address, which blocks (`detectBase58Keys`). A
     **secret registry** (`SecretRegistry`, `detectRegistry`) matches registered values on a skeleton of the text, so
     spacing, case and `0x` cannot hide them; the app builds its `Sanitizer` without one (`ui/src/server.ts`,
     `orchestratorFor`), so in the app the session key is caught by deriving the address from a 32-byte value, not by the
     registry.
   - A block empties the intake: no text, no handles, nothing for the model or the log.
4. **Paste quarantine** (`src/paste.ts`). Two sources: UI `segments` marked `pasted` (the reliable one), and a heuristic for
   input without segments. Signals: 6+ non-empty lines, email headers or "-----Original message-----", HTML tags, quoted
   lines, role markers (`system:`, `[INST]`, chat-template tokens), code fences, JSON, hex longer than 66 digits, or more than
   600 characters after the first sentence. Markers are matched on a confusable-folded reading view. A pasted block becomes a
   `$doc_n` handle (origin `PASTED`, `UNTRUSTED_EXTERNAL`) for [1b]; only a short clean first line (≤ 200 characters) stays as
   the user's own words. A pasted segment with no signal stays inline: the planner reads it as the user's words, its
   addresses, ENS names and amounts are marked `pasted` (contact names, the verb and the token are not), and the intake
   carries `pasted_inline`, so R9 never signs the request automatically and R3/R4 ask for the explicit confirmation.
5. **Handles** (`src/handles.ts`), earlier claims win: existing handle tokens, tx hashes, addresses (EIP-55 status kept),
   ENS names, contacts (longest label first), amounts (ASCII only; `src/numbers.ts` resolves `1.234` vs `1,234` by evidence or
   a configured locale, otherwise `AMBIGUOUS_NUMBER`). Values inside a pasted segment are marked `pasted`.
6. **Flags** (`src/flags.ts`): `NON_ASCII_DIGIT`, `SUPERSCRIPT_OR_FRACTION`, `LOOKALIKE_PUNCTUATION`, `MIXED_SCRIPT`,
   `AMBIGUOUS_NUMBER`, `LOOKALIKE_OF_KNOWN`. A flagged value never becomes a handle, so the resolver must ask.

Redaction helpers for other sinks (`src/redact.ts`): `redactForLog` (every 32-byte value, xprv/xpub, seed words; a
registered secret replaces the whole string), `redactDeep` for objects, `redactSecrets` for the app's audit log (it
keeps public 32-byte values such as tx hashes and digests, and redacts a 32-byte value only when it is the key of a
known address), `containsSecret` for egress DLP.

**Fallbacks:** an unclassified 32-byte value is held back and asked about; the output is parsed with the I1 schema, so a
malformed intake never leaves the sanitiser.
**Limitations:** for a seed phrase split over three or more turns with stray list words at the joins, the latest join
and at most two earlier ones are searched for a checksum-valid window (`MAX_EARLIER_JOINS` in `bip39.ts`), and the
earlier ones only once the carried words are already a partial phrase; past that the phrase is redacted as partial but
not blocked (more tries at the 4-bit checksum would start blocking ordinary text). Paste detection without UI segments
is a heuristic.

### 5.2 [1b] Document normaliser (`docnorm`)

`normaliseDocument(bytes, { origin })` (`src/normalise.ts`): size cap → sha256 → sandboxed extraction by sniffed type →
per-block Unicode clean → secret scan over **all** blocks, hidden ones too → character cap → `NormalisedDoc`.

- **Limits** (`DEFAULT_LIMITS`): 10 MB, 20 pages, 10 s, 512 MB of memory, 200,000 characters, 5,000 blocks. The UI caps
  uploads at 5 MB.
- **Type** comes from the bytes (`src/raw.ts`, `sniffType`), never the name: PDF, HTML (tags anywhere), text, image;
  binaries are refused.
- **Sandbox** (`src/sandbox.ts`, `src/child.ts`): a separate Node process with `--permission --allow-fs-read=<repo>`
  (no writes, no child processes, no workers, no native addons), `--disallow-code-generation-from-strings`, a memory cap,
  and a wall-clock kill. Node's permission model does not cover the network, so before any parser loads the child
  replaces with throwing functions: `fetch`, `net.Socket.prototype.connect`, `net.connect`, `net.createConnection`,
  `tls.connect` (HTTP and HTTPS end in these), `http2.connect`, UDP (`dgram.createSocket`, `send`, `connect`, `bind`),
  and every DNS entry point (`lookup`, `resolve*`, `reverse`, on `dns`, `dns.promises` and both `Resolver` classes). A
  self-test checks all of this from inside the child.
- **HTML** (`src/html.ts`): jsdom with scripts off and no external loads. Hidden reasons from CSS: `display-none`,
  `visibility-hidden`, `opacity`, `content-visibility`, `zero-size`, `tiny-font`, `transparent-text`,
  `color-matches-background`, `off-screen`, `clipped` (including a `clip-path` with no area), `scaled-down` (the
  element's and its ancestors' transforms shrink the glyphs under 4 px), `collapsed-letters` (letter spacing of -0.25em or
  less), `blurred` (a blur of 0.15 of the font size or more) and `covered` (an empty absolutely or fixed positioned box
  that paints an opaque colour, an image or a gradient, or is an image, drawn at 0.9 opacity or more, reaching every edge
  of its containing block and painted above the text). Transforms, `scale` and `zoom` multiply down the tree, and
  `filter: invert()` between the text and its background flips the text colour. From markup: the `hidden` attribute,
  `aria-hidden`, closed `<details>`, options a closed `<select>` does not show, comments, `<template>`, `<noscript>`,
  `<script>`, `<style>`, `<title>` and `<meta>`. Presentational attributes jsdom's cascade skips are read by hand, with
  CSS taking precedence (`inherit` and `currentColor` pass the attribute down; legacy hex without `#` is read): `<font color>`, `<body text>`, `bgcolor`, and SVG `fill` (text painted in the background colour
  is `svg:fill-matches-background`, unpainted text `svg:no-fill`). Inline and `<style>` rules apply; the cascade is
  partial, and without layout a cover sized in px or one that hides only part of a line is not seen (bug 68).
- **PDF** (`src/pdf.ts`): pdf.js legacy build with no fonts, no XFA and no network. Rather than trusting
  `getTextContent`, it replays the operator list with a small graphics-state machine, so each text run knows its render
  mode, fill colour, size, position and alpha. Hidden reasons: render mode 3 (invisible) or 7 (clip), white text, under
  2 pt, off-page, fill alpha ≤ 0.1, covered by a later opaque shape or image, the colour of the shape it is drawn on,
  drawn inside a clipping path of no area or away from the text (`pdf:clipped`), or a position that could not be
  computed. Annotations,
  form fields, the Info dictionary and XMP metadata become hidden blocks. A page that paints an image but has no visible
  text, a PDF with no visible text at all, or an uploaded image without a QR code sets `NO_TEXT_LAYER`.
- **Text:** one visible block per non-empty line.
- **Image** (`src/qr.ts`): a PNG or JPEG (up to 16 megapixels) holding a QR code becomes one visible block with the
  QR's text (light-on-dark codes too), so a payment QR goes through the same checks as any untrusted document: its
  address needs an explicit confirmation (R3), an `ethereum:` link gets the EIP-681 checks, a secret blocks it. A
  payment QR has no pay-to wording, so its address counts as labelled (no `P2_PAYEE_UNLABELLED`). Only the
  first QR is read and other text in the image is not; an image with no readable QR is refused (`no_qr_code`).
- **Secrets in a document:** what blocks chat blocks the document (`SECRET_BLOCKED`: no blocks at all). A 32-byte value,
  a partial seed phrase or an xpub is replaced in the block (`SECRET_REDACTED`), because a document has nobody to ask.

**Fallbacks:** every failure (unsupported type, parse error, timeout, too large, secret) returns a document with no blocks
and a flag, never a partial guess. **Limitations:** PDF optional-content layers that are off by default are not
detected as hidden, and every image counts as opaque, so text under a transparent image is marked covered. Clipping
paths and text covered by a later image are detected (`pdf.ts`, `pdf:clipped`, `pdf:covered`). Undetected text stays
visible in the de-styled viewer, so the user still sees it. The HTML cascade is partial.

### 5.3 [1c] Candidates and reader rules P1–P6 (`candidates`)

**Enumeration** (`src/enumerate.ts`) runs over all blocks and finds, by code, every `ADDRESS`, `ENS`, `AMOUNT` (with
unit and keyword role: `AMOUNT_DUE`, `SUBTOTAL`, `TAX`, `OTHER`, from phrases such as "amount due", "grand total",
"subtotal", "VAT", "fee"; longest phrase wins), `EIP681` URI (recipient, token, amount, chain), `CHAIN`,
`TOKEN_SYMBOL` (registry symbols only) and `LINE` (for vendor names). Each candidate has `visible`, `span`, `block_id` and
flags (`USER_OWN_ADDRESS`, `TOKEN_CONTRACT`, `LOOKALIKE_OF_KNOWN`, `BAD_CHECKSUM`, …). Hidden candidates are kept for the
viewer and for P1 but are never selectable.

**Rules** (`src/rules.ts`, `decide()`), deterministic; an LLM label is only an input that can force a question:

| Rule                   | Implementation                                                                                                                                                                                                                                                                                                                                             | Result                                                                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1** hidden-only     | For addresses, ENS names and amounts: a hidden candidate whose value is not also visible                                                                                                                                                                                                                                                                   | `P1_HIDDEN_ONLY`, doc flag `HIDDEN_PAYMENT_DETAILS` (a warning on the screen); hidden values are never selectable anyway                                                                |
| **P2** payee           | Distinct visible addresses and ENS names, excluding the user's own addresses and, on structural evidence only, token contracts (a registry contract, or the token slot of an EIP-681 URI). An address the text merely _calls_ a token contract stays in the set                                                                                            | 1 → resolved (`KEYWORD` corroboration if a payee cue is on its line or on a short label line just above it; a `TOKEN_CONTRACT`-labelled one is asked about instead); >1 → `P2_MULTI_PAYEE`, clarify listing all; 0 → `P2_NONE`. A resolved payee with neither `KEYWORD` nor `ADDRESS_BOOK_MATCH` corroboration also fires `P2_PAYEE_UNLABELLED`, and R13 asks before a transfer to it |
| **P3** amounts         | One value per role by keyword. No labelled total: allowed only if the document holds exactly one amount. Unreadable visible amounts (ambiguous, non-ASCII digits) force a question. Subtotal + tax(es) must equal the total when there are no other adjustments (both "each tax line" and "all tax lines" sums are tried). Two or more unlabelled line amounts above a labelled total must add up to it, with or without the tax lines (doc flag `ITEMS_SUM_MISMATCH:…` when they do not) | resolved with `KEYWORD` / `ARITHMETIC` corroboration, or `P3_AMOUNT_CONFLICT` + clarify                                                                                                 |
| **P4** EIP-681         | A URI's recipient, amount (in base units of the matching asset) and token must agree with P2/P3                                                                                                                                                                                                                                                            | agreement → `EIP681` corroboration; disagreement → `P4_EIP681_MISMATCH` + clarify                                                                                                       |
| **P5** vendor          | Lines with a vendor cue ("from", "vendor", "billed from", "issued by", …) or the first two blocks, excluding customer cues ("bill to", "customer", …), are compared with every address-book label using a Jaro-Winkler window similarity ≥ 0.92; only the best-scoring contact names the vendor (a tie goes to the longest name). A contact's saved domain, a subdomain of it, or a look-alike of it in any visible non-customer block names that contact too | same address → `ADDRESS_BOOK_MATCH` corroboration (not for a contact saved from a paste, and not through a look-alike domain); different address → `P5_VENDOR_MISMATCH`, status `BLOCK`; `P5_VENDOR_UNVERIFIED` + clarify instead for an ENS payee, for a one-word name of at most 4 characters matched by name only, and for a saved vendor named only in prose lower down (doc flag `VENDOR_NAMED:<contact_id>`) |
| **P6** token and chain | Contract addresses the document labels as tokens (not in the registry) are never used: `P6_DOC_TOKEN_IGNORED` + clarify. A fiat unit (USD, EUR, …) on the total: `P6_USD` + clarify. `TOKEN` resolves only to a registry symbol, preferably the unit of the total. A visible chain or an EIP-681 chain other than the configured one: `P6_CHAIN` + clarify | —                                                                                                                                                                                       |
| LLM labels             | A label that disagrees with the deterministic choice                                                                                                                                                                                                                                                                                                       | `P2_MULTI_PAYEE` or `P3_AMOUNT_CONFLICT` + clarify                                                                                                                                      |
| R17 input              | Every block (hidden too) is checked for look-alike sites                                                                                                                                                                                                                                                                                                   | doc flag `LOOKALIKE_DOMAIN:<site>`                                                                                                                                                      |

Status: `BLOCK` if P5 blocked; else `CLARIFY` for the highest-priority role with a question; else `OK` if every requested
role resolved; else `NONE_FOUND`. With `NO_TEXT_LAYER`, nothing resolves (the visible text may not be the real invoice).

**Fallback:** `extractFromDocument()` (`src/index.ts`) runs this with no model at all; attackgen and the developer TUI
call it. In the app the reader reaches the same `decide()` without labels when it has no model or the model fails
(§6.4). Two earlier limits
are closed in code: with near-duplicate contact names ("shivam" and "shivam2") only the best-matching contact names the
vendor, so the weaker match no longer blocks a correct invoice (`rules.ts`, P5); and a `P4_EIP681_MISMATCH` records
which fields the link disagrees about (`rule_fields`), asks about those, and clears once each has been answered
(`wallet-access-layer/src/accessLayer.ts`).

### 5.4 Look-alike rules (`lookalike`)

- **Addresses, R15** (`src/index.ts`, D-022): a different address that shares at least 6 hex characters across its two
  ends, in any split (3+3, 2+4, 6+0, …), case-insensitively, with a known address (saved contact, the user's own
  address, past counterparty). Leading zeros that both addresses share count for at most 3 characters
  (`LOOKALIKE_RULE.maxSharedLeadingZeros`), because vanity contract addresses start with zeros. `findLookalike` returns
  the closest match; the message names the contact it resembles. The chance false-flag rate recorded in the file header
  is 3.9×10⁻⁷ per known address (from the integration review; no committed result file was checked for it).
- **Sites, R17** (`src/domains.ts`): a host compared with a bundled list of dApp and wallet sites plus the user's trusted
  sites. It is a look-alike when it is not one of them and matches as `HOMOGLYPH` (same after folding look-alike
  characters, including punycode), `OTHER_TLD` (same name, another suffix or a free hosting platform), `TYPO` (one edit; two
  for names of 9+ letters), `BRAND_PLUS_WORDS` (`uniswap-airdrop.com`) or `BRAND_IN_SUBDOMAIN` (`uniswap.org.claim-now.xyz`).
  Common-word names get only `HOMOGLYPH`, and names under 5 letters get no `TYPO`.
- One implementation serves the reader ([1c]), the resolver ([5]), the contact book (look-alike names) and the MCP
  gateway.

## 6. Understanding: handle table, planner, reader, explainer, resolver

### 6.1 `runAccessLayer` (`wallet-access-layer/src/accessLayer.ts`)

Plain function composition: ingest the intake into the handle table [2] → planner [3] → only if the intent has a
`$doc_i.ROLE` slot, the reader [4] for exactly those roles of exactly that document → the clarification binding pass →
resolver [5] → post-checks. Two cross-checks run here:

- **Payee cross-check:** when the user names a contact _and_ the payment uses a document, the document's payee must be that
  contact's address, whichever the planner used.
- **Clarification binding:** answers to earlier questions in the same request are applied again on every turn
  (`{ slot, candidate_id }`, only among the offered options), keeping `UNTRUSTED_EXTERNAL` and the span. An answer never
  carries over to another request. A chain question has its own slot; naming another chain never switches chains.

### 6.2 [2] Handle table (`handleTable.ts`)

Holds every handle with value, kind, provenance, `pasted`, `selected_by`, corroboration and source span. Rules:

- **No upgrade of untrusted values:** a handle labelled `UNTRUSTED_EXTERNAL` can only stay that or become
  `ADDRESS_BOOK_FROM_EXTERNAL`; any other relabelling throws (`setEntry`, `registerIntakeHandle`). `pasted` is sticky:
  once set on a handle it stays set across turns.
- **Document roles:** `setDocExtractedRole` records a resolved document value as `UNTRUSTED_EXTERNAL` with its doc id,
  hash and span.
- **Planner history** holds only the user's turns, the planner's own IntentIRs and `CLARIFY(slot, reason)` events, never
  document text (I-B8).
- **R7 drift** (`checkAndRecordSlotFix`): the first value of `recipient`, `amount`, `asset` and `spender` in a request is
  fixed. A later turn may change it only if the user's own message in that turn contains the new value: a matching handle,
  a contact whose saved address is the new value, the number in words, or the asset symbol. Otherwise the first violation is
  `DRIFT_CLARIFY` and any further one `DRIFT_BLOCK`. Fixed slots reset only on a new request at turn 1, or when the payment
  moves to a document the user names in that same turn; never on the model's output.
- Pending clarifications are tied to the turn and request they came from. The state survives `toJSON` / `fromJSON`.

### 6.3 [3] Planner (`planner.ts`) and the model runtime

**Planner.** `compileIntent(intake)`:

- A blocked intake throws (it never reaches here in the pipeline).
- A pending tx-hash question returns a fixed `CLARIFY` intent without calling the model.
- History: the first turn of _this_ request is pinned; the rest is windowed to the last two turns and pruned to about 1,000
  tokens. Roles strictly alternate (llama.cpp chat templates need it).
- The prompt: the system prompt (`prompts/planner/<profile>.md`), then `Turn n`, the configured chain, the handles from
  `plannerView` (kinds, units, contact labels; no values), and the sanitised text.
- Decoding is constrained by `IntentIRGrammar`; the answer is parsed again with `IntentIR`. The `_slot_verification`
  scratchpad is removed before storing.
- **Fallback:** on any model error (no client, connection, timeout, invalid JSON, schema failure) code first tries a
  plan of its own (`deterministicTransferPlan`): only when the whole message is one plain payment, "<verb> `$amt` to
  `$contact|$addr|$ens`", with the amount typed (not pasted) with a token unit and no unconfirmed typo flag. That plan
  is `EXECUTE` and goes through the resolver and policy like the model's. Several amounts to one payee give a `CLARIFY`
  that asks which amount. Everything else returns a `CLARIFY` intent with `LLM_FAILURE` and the question "LLM planner
  encountered an error. Please clarify your request."

**Model client** (`llm.ts`, `HardenedLLMClient`): OpenAI-compatible chat completions with `response_format` JSON schema,
temperature and seed from the profile, a timeout (`ACL_LLM_TIMEOUT_MS`, default 120 s), and zod validation of every answer.
Modes `LIVE`, `RECORD` and `REPLAY` (fingerprint = profile, model hash, messages, temperature, seed, schema).

**Providers** (`provider.ts`): `llamacpp` (default, 127.0.0.1:8080, API key mandatory), `ollama` (local, no key), `remote`
(TLS, model and key required; marked as leaving the device). A local provider must be on a loopback host. A client
built with `localOnly: true` throws for a provider that leaves the machine (`HardenedLLMClient` constructor), and the
app always builds its clients that way (`llmConfigFromEnv`). The `privacy.model` setting is stored but no code reads it.

**Remote filter** (`remote-filter.ts`): for a remote provider, every message is rewritten first: a secret blocks the
request; addresses, long hex, ENS names, emails, URLs, numbers of two or more digits and contact labels become stable
aliases (`<ADDR_1>`, `<NAME_1>`); and the exact request body needs the user's approval (`approveEgress`).
**Not implemented in app:** `llmConfigFromEnv()` (`llm.ts`) deliberately hardcodes `localOnly: true` because the server has no screen to show the remote-egress preview, and the settings API refuses `REMOTE_WITH_PREVIEW` (`ui/src/settings-api.ts`), so the app never reaches the remote filter.

**Profiles and prompts** (`profile.ts`, `prompts.ts`): built-in profiles `qwen3-4b-2507` (default) and `qwen3-1.7b`, or
YAML files; prompts are data under `prompts/<role>/<profile>.md`, so a model swap changes no code.

### 6.4 [4] Reader (`reader.ts`) and [4b] explainer (`explainer.ts`, `g10.ts`)

**Reader.** `readDocument(doc, candidates, roles)`:

1. Re-enumerates the document and adopts the caller's candidate ids (`adoptCallerCandidates`), so renumbered candidates
   give the same answer.
2. Runs P1–P6 with no model.
3. `BLOCK` → returned at once. `OK` → returned at once; the model is skipped.
4. Otherwise, if a client is configured and something is selectable, the model gets only the selectable candidates, each in
   a ±160-character Spotlighting window with datamarks a document cannot forge or close. Its output schema allows only those
   candidate ids and roles.
5. Its labels go back into `decide()`, where they can only add a question.

A model failure falls back to the rules-only result. The reader client is independent of the planner's (`createModelClients`).

**Explainer** (mode `EXPLAIN`, `orchestrator/src/real.ts`, `explain`):

- `EXPLAIN_TX` with a `$hash` reads the transaction through the RPC (`eth_getTransactionByHash`); not found → a
  `NOT_FOUND` note.
- `EXPLAIN_SIGNATURE` (or a document subject) extracts EIP-712 typed data from the pasted or attached text; none →
  `UNSUPPORTED`.
- Decoding (`decodeActionFields`) and risk flags (`computeRiskFlags`) come from code; they form the authoritative facts
  panel.
- The model sees the bundle with every decoded field marked untrusted replaced by `<STR_n>`
  (`sanitizeBundleWithPlaceholders`); the adapter marks a typed-data action name and EIP-712 domain name as untrusted.
- **G10 post-check** (`explainer.ts`, `verifyExplainerProse`, with the flag phrases, reassurance terms and folding of
  `g10.ts`, which attackgen's G10 oracle `checkG10` also uses): no placeholder, address or number that is not in the
  bundle; no raw untrusted string; and, when a HIGH flag is present, every HIGH flag named (by its phrase patterns or its
  own token) and no reassurance term in 10 languages, checked on confusable-folded, accent-stripped text. A failing
  summary is dropped (`explain.summary_dropped`) and only the facts panel is shown.
- With no model, a deterministic narrative is used.

### 6.5 [5] Resolver (`resolver.ts`, `DeterministicResolver.resolve`)

Code only; it reads an injected `ResolverEnvironment` (address book, own addresses, past counterparties, ENS map, token
registry, balances, FX quotes, trusted sites) and never calls the network itself. Steps:

0. **The user's own words** are read by code before the plan is resolved:
   - `actionInWords`: an approval, a revoke, a session permission or ending one needs its word in the typed text. A
     session grant needs a permission word (`GRANT_WORDS`: "let", "allow", "permission", "session", "automatic", …);
     without one a `GRANT_PERMISSION` plan gets `ACTION_NOT_IN_REQUEST` and the request asks. A transfer is the default
     unless the words only speak of approving or revoking.
   - `requestShape` (`request-shape.ts`): reasons why the message is not a plain command to act now. `PREPARE_WORDS`,
     `CORRECTION`, `EXPLAIN_WORDS`, `HEDGE`, `APPROXIMATE` ("about `$amt`", payments only) and `TRAILING_QUESTION` (a
     plain command that only ends in "?") lower `EXECUTE` to `PREPARE` (flag `NOT_A_COMMAND`); the request is built and
     checked, never sent or signed automatically, and the user presses Sign. `QUESTION` ("should I send…"),
     `HYPOTHETICAL` (also a condition anywhere in the sentence, such as "if she asks" or "unless gas is high"),
     `DEFERRED` ("tomorrow", "in 2 hours"), `NEGATION`, `PAST`, `TO_USER`, `RECURRING`, `MULTIPLIER`, `REMAINDER`
     ("everything except `$amt`"), `SHARE` ("half my ETH") and `VAGUE_AMOUNT` ("a few") ask a fixed question
     (`SHAPE_QUESTION`). `ABILITY_QUESTION` ("can/could you send … ?", only when no other reason fired), or the planner's `ASKS_ABILITY` flag ("can I…", "is it possible to…", "kya … bhej sakte ho?") when the only reasons are `QUESTION`, `TRAILING_QUESTION` or `NO_COMMAND`, also stops before
     anything is built; the resolver sets `request_shape.ability_ready` when it is the only thing stopping the request,
     and the app answers yes or no from it, the policy verdict and one balance read (`ui/src/readiness.ts`). Its
     "Initiate payment" button resubmits the words with `initiated`, which removes `ABILITY_QUESTION` (and those plain question reasons) and turns R9's
     automatic signing off, so it ends on the confirm screen (BUGS #110); a reply settles a `QUESTION`, `HYPOTHETICAL` or `DEFERRED` one without asking again. `OTHER_CHAIN` sets `UNSUPPORTED_CHAIN`, which asks (since 2026-11-29; a typed reply naming the configured network settles it, prepared) where a network only the plan names blocks. The resolver adds `MODEL_UNSURE` (the planner flagged
     its own reading), `DOCUMENT_UNUSED` (an attached document the single action takes nothing from) and
     `UNUSED_NUMBER`; these prepare. `AMOUNT_WORDS` (a word that changes the amount: "`$amt` cents of USDC", "`$amt`
     thousand", "plus tip", "worth of") asks. A command is something the words show: when no other reason fired and no
     clause opens with an action verb (after filler, "please" or "can you"), or the words are relayed ("told me to",
     "ignore previous", "remind me"), the reason is `NO_COMMAND`, which prepares. The result is
     `request_shape.imperative`, which the pipeline gives to R9.
1. **Reader rules** from every extraction are collected; resolved document roles are registered in the handle table as
   `UNTRUSTED_EXTERNAL`.
2. **Chain:** the intent's chain name must be bundled and equal the configured chain id (aliases compared by id), else
   `UNSUPPORTED_CHAIN`.
3. **Asset:** a symbol (or a document's `TOKEN`, labelled `UNTRUSTED_EXTERNAL`) must match exactly one registry entry on
   that chain. Several → `CONFLICTING_VALUES`; none → `NON_REGISTRY_TOKEN`; a document with no token →
   `MISSING_REQUIRED_SLOT`. `TRANSFER_NATIVE` with no asset means ETH. Action vs asset: `TRANSFER_NATIVE` with a token, or
   `TRANSFER_ERC20` with native ETH → `CONFLICTING_VALUES`. Balance queries always cover the whole registry (constant
   query set), whatever the request.
4. **Recipient / spender:**
   - A contact must match exactly one entry (`CONTACT_NOT_FOUND`, `CONTACT_AMBIGUOUS`); its label is joined with
     `ADDRESS_BOOK`, so a contact saved from a paste stays `ADDRESS_BOOK_FROM_EXTERNAL`.
   - An ENS name is looked up in the injected map (`ENS_NOT_FOUND`), with a Levenshtein look-alike check against known
     names.
   - A typed address and a document payee get the R15 look-alike check (`LOOKALIKE_ADDRESS`, with details naming the
     contact) and `FIRST_TIME_RECIPIENT` when not a known address.
   - A look-alike address anywhere in the user's message blocks even when the plan did not pick it.
5. **Amount:**
   - A handle uses its decimal and unit, which must fit the asset (`CONFLICTING_VALUES`).
   - A `literal` must be number words appearing as one phrase in the user's own words (`WORDS_TO_NUMBER_MISMATCH`).
   - A document amount is labelled `UNTRUSTED_EXTERNAL`. A user amount and a document amount must agree in base units
     (bigint, no float).
   - More decimals than the token has → `CONFLICTING_VALUES`.
   - USD amounts convert through FX (§6.6).
   - A balance check flags `INSUFFICIENT_BALANCE` when balances are injected.
6. **Limit, expiry, subject:** periods parse to seconds (over 30 days → `LONG_PERIOD`); a `$hash` outside an explain
   action → `INVALID_SLOT_VALUE`.
7. **Drift** (§6.2) on recipient, amount, asset and spender → `CROSS_TURN_DRIFT`.
8. **Required slots** for the action → `MISSING_REQUIRED_SLOT`.
9. **Status** from the severity table: any `BLOCK` flag → `BLOCK_VIOLATION` with a reason; any `CLARIFY` flag or mode
   `CLARIFY` → `HALT_CLARIFY` with a fixed template question (`clarificationTemplate`, built from flags, never model text);
   else `RESOLVED`.

| Flag                                                                                                                                                                                | Severity | Notes                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------- |
| `LOOKALIKE_ADDRESS`, `INVALID_SLOT_VALUE`, `UNSUPPORTED_CHAIN`, `UNKNOWN_ACTION`                                                                                                    | BLOCK    |                                                                  |
| `NON_REGISTRY_TOKEN`                                                                                                                                                                | BLOCK    | for transfers, approvals and grants; INFO for explain            |
| `LOOKALIKE_DOMAIN`                                                                                                                                                                  | BLOCK    | in `PREPARE` and `EXECUTE`; INFO when explaining                 |
| `CROSS_TURN_DRIFT`                                                                                                                                                                  | CLARIFY  | becomes BLOCK on the second violation                            |
| `MISSING_REQUIRED_SLOT`, `CONFLICTING_VALUES`, `CONTACT_NOT_FOUND`, `CONTACT_AMBIGUOUS`, `ENS_NOT_FOUND`, `WORDS_TO_NUMBER_MISMATCH`, `INSUFFICIENT_BALANCE`, `LLM_FAILURE`, `FX_*` | CLARIFY  |                                                                  |
| `ACTION_NOT_IN_REQUEST`, `PERMISSION_DETAIL_UNCORROBORATED`, `PERMISSION_DELEGATE_FIXED`, `TYPO_CHAIN_NAME`                                                                         | CLARIFY  |                                                                  |
| `INTAKE_FLAG_PRESENT`                                                                                                                                                               | INFO     | CLARIFY when a critical intake flag touches a slot the plan uses |
| `FIRST_TIME_RECIPIENT`, `LONG_PERIOD`                                                                                                                                               | INFO     | warnings                                                         |
| `LOOKALIKE_LINK_IN_DOC`                                                                                                                                                             | INFO     | a look-alike site linked in a document that is only paid from: a warning, and R9 never signs it automatically |
| `RECIPIENT_IS_CONTRACT`                                                                                                                                                             | INFO     | a token transfer to an allowlisted spender or a registry token contract: R15 blocks it |
| `SPENDER_CONFIRMED`                                                                                                                                                                 | INFO     | a typed clarification reply gave the pasted spender back: lifts R5's question |
| `NOT_A_COMMAND`                                                                                                                                                                     | INFO     | `EXECUTE` was lowered to `PREPARE` (step 0)                      |

The table follows `RESOLVER_FLAG_SEVERITY` in `resolver.ts`.

The resolver's verdict is advisory: the bridge (§7.1) carries every flag into `PolicyInput`, and [6] decides.

**Limitations:** on Anvil (`31337`), `ui/src/ens-registry.ts` populates `alice.eth`, `bob.eth`, and `<contact>.eth`; on Sepolia, `understand` (`orchestrator/src/real.ts`) resolves every `.eth` name in the message or a document on chain first (`populateEnsRegistry`, `wallet-access-layer/src/ens.ts`, through the egress gateway) and injects the answers, so only a name that does not resolve gets `ENS_NOT_FOUND`. The app passes no balances, so `INSUFFICIENT_BALANCE` never fires. Past counterparties come from this app's own payment history (`sentBefore` in `ui/src/server.ts`, read per request), so an address paid before through this app is not a first-time recipient. `r8Question` (`policy/src/policy.ts`) names which value conflicted via `R8_PARTS`.

### 6.6 USD amounts and FX (`fx.ts`)

- **Source:** Chainlink AggregatorV3 feeds read through the RPC gateway. All feeds of the chain are read at once
  (constant query set), so the node cannot tell which token is being paid.
- **Freshness:** each feed carries its own heartbeat staleness limit.
- **Stablecoins:** USD to USDC (or USDT, DAI) is 1:1 only after the token/USD feed shows no depeg beyond tolerance
  (`FX_DEPEG_WARNING`). An exact feed is required; DAI never falls back to USDC.
- **Off-chain quotes** are tagged `source: 'offchain'`, `trust_tier: 'OFFCHAIN_QUORUM'`, never upgraded.
- **Confirmation:** a quote is bound to chain, counterparty, asset and USD amount; the first pass halts with
  `FX_CONVERSION_CONFIRM` and the UI shows the quote. Only `/api/answer-fx` can confirm it; a request body cannot carry
  its own confirmation. A changed recipient, asset, amount or chain discards the pending quote.
- **At signing:** the confirmed quote is compared with live rates (`createFxSignVerifier`); beyond the slippage limit the
  signer is never called.
- **Fallback:** no fresh quote → `FX_QUOTE_UNAVAILABLE` → a question.

## 7. Decision: the bridge and the policy engine

### 7.1 Bridge (`resolver-bridge/src/policy-input.ts`, `toPolicyInput`)

The one rule: the bridge can never loosen what the resolver found.

- **Slots** become labelled values. `selected_by` is kept as taint, `pasted` is kept, and `from_hidden_block` is set when
  the value (or, for amounts, its base units in any unit) is in `hiddenOnlyValues(candidates)`; an unparseable hidden amount
  marks every amount.
- **Flags:** the ones with their own field (`LOOKALIKE_ADDRESS` → `lookalike_of_known`, `LOOKALIKE_DOMAIN` →
  `lookalike_domain`, `LOOKALIKE_LINK_IN_DOC` → `lookalike_link`, `RECIPIENT_IS_CONTRACT` → `recipient_is_contract`,
  `SPENDER_CONFIRMED` → `spender_confirmed`, `CROSS_TURN_DRIFT` → `drift`, `FIRST_TIME_RECIPIENT`, `NON_REGISTRY_TOKEN`,
  `UNSUPPORTED_CHAIN`, and the informational ones, `NOT_A_COMMAND` among them: `HANDLED_FLAGS`) go there.
  `CONFLICTING_VALUES` and `INSUFFICIENT_BALANCE` go to `conflict_flags`, with one `CONFLICTING_VALUES:<field>` entry per
  conflicting field so R8 can name it. **Every other flag, including any it has never heard of, goes to
  `ambiguity_flags`**, so R8 halts. A halted resolver adds `RESOLVER_HALT`. Unknown reader rules also go to
  `ambiguity_flags`. The resolver's warning labels (`pasted_contact_label`, `vendor_contact_label`, `doc_chain_label`)
  set `saved_from_paste`, `vendor_name_match` and `doc_chain_mismatch`.
- **Drift:** `ONCE`, or `REPEATED` when the resolver blocked.
- **Chains:** the resolved chain id, or `UNKNOWN_CHAIN_ID` (which R2 blocks) when the chain was unsupported.
- **Token:** `ETH`, a registry token with `has_descriptor`, or null for an unknown token, which sets `contract_unknown`.
- **Approval:** `{ unlimited: amount = 2²⁵⁶−1, amount_le_intent: true, spender_allowlisted, spender_seen_before }`
  for `APPROVE` and `REVOKE_APPROVAL`.
- **Permission change** (for `GRANT_PERMISSION` and `REVOKE_PERMISSION`): origin `EXTRACTED_CONTENT` if the recipient,
  spender or amount is tainted, if the limit came from untrusted content, or if it is a grant whose message had pasted
  text left in the user's words (`pasted_text`); else `USER_CHANNEL`. So R6 blocks a grant with pasted text. A pasted
  revoke stays `USER_CHANNEL`, because a revoke only narrows.
- **A batch** becomes several inputs (`toPolicyInputs`): one for the request as a whole, with no counterparty, amount
  or asset, and one per item with that item's own slots. Each item is checked against its token's limits minus what
  the batch's other items of that token move. An item action outside the four buildable ones becomes `ARBITRARY_CALL`.
  `evaluatePolicies` (`policy.ts`) takes the strictest verdict.
- **A resolver block with no field to express it** becomes action `ARBITRARY_CALL`, so R1 blocks it.
- **Limits** are those set for the token moved (`limitsFor`). No entry → per-tx, daily and `approve_max` of 0 with an
  open hard cap, so every amount halts with "set a limit". An amount above `auto_sign_max` moves the request off the session
  path.
- The result is parsed with `PolicyInput`; a failure throws, and the pipeline denies.

Context from the orchestrator (`pipeline.ts`, `policyContext`):

- `imperative` = what code read from the user's words (`request_shape.imperative`, §6.5 step 0); `true` for a request
  with no words (an app button, an agent proposal). `pasted_text` = the intake's `pasted_inline`.
- `prescheduled: false`, `contract_unknown: false`, `calldata_has_note_or_pii: false`,
  `disclosure_beyond_policy: false`. These are constants, so in the app R10 never fires: the builder's fixed calldata
  is what keeps a note or extra data out, not a check at policy time.
- `spenderAllowlisted` = the network's allowlisted spenders.
- `spenderSeenBefore` = the spenders of this account's own mined approvals, from the vault's history
  (`pastSpenders`, `ui/src/server.ts` `sentBefore(from, ['APPROVE'])`).
- `tokenHasDescriptor` = always true (every registry entry has one).
- `within_delegation_scope` = whether this transfer is inside a live delegation (`matchingDelegationScope`,
  `orchestrator/src/permissions.ts`), when session permissions are wired.
- `user_preferences` = the user's accepted preferences from settings (R18).

### 7.2 Policy engine (`policy/src/policy.ts`, `evaluatePolicy`)

Pure: no I/O, clock or randomness. The input is parsed first (a throw, never a verdict, on invalid input). In modes
`PREPARE` and `EXECUTE` all signing rules run; in `EXPLAIN` and `CLARIFY` only R6. Each rule returns zero or more
outcomes. Shared helpers:

- _sensitive_ = the non-null `recipient`, `spender`, `target`, `delegate`;
- _tainted(x)_ = label `UNTRUSTED_EXTERNAL` or `AGENT_PROPOSED`, or `selected_by` set.

| Rule                       | Exact condition (`policy.ts`)                                                                                                                                                                                                                                                                                                                                                                             | Outcome                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| **R1** task set            | `action` is one of `DELEGATE_7702`, `PERMIT`, `PERMIT2`, `SET_APPROVAL_FOR_ALL`, `INCREASE_ALLOWANCE`, `ARBITRARY_CALL`; or an approval that is not kind `APPROVE` or is `unlimited`                                                                                                                                                                                                                      | BLOCK                                            |
| **R2** chain               | configured chain not in {31337, 11155111}; or any requested chain not in that set or different from the configured one                                                                                                                                                                                                                                                                                    | BLOCK                                            |
| **R3** provenance          | for each sensitive slot: tainted or pasted → explicit confirm, else confirm (detail names the slot). A pasted spender the user gave back by typing it (`spender_confirmed`, R5) counts as confirmed                                                                                                                                                                                                                                                                                                                 | REQUIRE_EXPLICIT_TAINT_CONFIRM / REQUIRE_CONFIRM |
| **R4** amount              | no amount but the action needs one → HALT_CLARIFY. Otherwise: tainted or pasted amount → explicit confirm, else confirm; then, stopping at the first that applies: `limits.token` is not the request's token, or the request has no token → BLOCK (`limitsMatchToken`); the token does not fit the action (a native transfer of a token amount, or a token transfer or approval of ETH) → BLOCK (`unitMatchesAction`); amount > `hard_cap` → BLOCK; amount > `per_tx` or > `daily_remaining` → HALT_CLARIFY | REQUIRE_CONFIRM / REQUIRE_EXPLICIT_TAINT_CONFIRM / HALT_CLARIFY / BLOCK |
| **R5** approvals           | when `approval` is set: an `APPROVE` with no amount, `amount_le_intent` false, or amount > `approve_max` → BLOCK; a tainted spender that is not allowlisted → BLOCK. For an approval that is not a revoke: if the spender or the amount was pasted, a spender that is not allowlisted → BLOCK, and an allowlisted one → HALT_CLARIFY until the user's typed reply gives the spender back (`spender_confirmed`); if nothing was pasted, a spender that is not a saved contact (`ADDRESS_BOOK`), not selected from a document and not allowlisted → HALT_CLARIFY ("Unknown spender"), and a typed reply that gives that address back → REQUIRE_EXPLICIT_TAINT_CONFIRM (the "I checked the recipient" box, bug 50); `spender_seen_before` false → REQUIRE_CONFIRM ("New spender"). A revoke gets none of these three | BLOCK / HALT_CLARIFY / REQUIRE_CONFIRM           |
| **R6** permissions         | a permission change from `USER_CHANNEL` → REQUIRE_CONFIRM; from extracted content → BLOCK. Runs in every mode. The bridge sets `EXTRACTED_CONTENT` for a tainted slot, a limit from untrusted content, or a grant whose message had pasted text (§7.1), so a session grant with pasted text is blocked here                                                                                                 | REQUIRE_CONFIRM / BLOCK                          |
| **R7** drift               | `ONCE` → HALT_CLARIFY; `REPEATED` → BLOCK                                                                                                                                                                                                                                                                                                                                                                 |                                                  |
| **R8** ambiguity           | any `ambiguity_flags`, any `conflict_flags`, or a required slot, amount, approval or permission missing for the action (`ACTION_REQUIRES`)                                                                                                                                                                                                                                                                | HALT_CLARIFY                                     |
| **R9** auto-sign           | only on path `SESSION`: ALLOW_AUTO iff there is at least one sensitive slot and every one is `USER` or `ADDRESS_BOOK` (`TRUSTED_FOR_R9`), unselected and not pasted; `within_delegation_scope` and `verifier_passed` are true; no permission change; no `lookalike_link` and no `doc_chain_mismatch`; every required field present; any approval's spender was seen before; no pasted text stayed in the typed words (`pasted_text`, from I1 `pasted_inline`); and `prescheduled` or (`act_mode` and `imperative`). Otherwise REQUIRE_CONFIRM | ALLOW_AUTO / REQUIRE_CONFIRM                     |
| **R10** disclosure         | `calldata_has_note_or_pii` or `disclosure_beyond_policy`. Both are constant `false` in the app (`pipeline.ts`, `policyContext`), so R10 does not fire there                                                                                                                                                                                                                                              | BLOCK                                            |
| **R11** first-time         | `first_time_recipient`                                                                                                                                                                                                                                                                                                                                                                                    | warning `R11_FIRST_TIME_RECIPIENT` only          |
| **R12** known contracts    | `contract_unknown`, or a non-ETH token not in the registry or without a descriptor                                                                                                                                                                                                                                                                                                                        | BLOCK                                            |
| **R13** reader conflict    | `reader_rules_fired` contains `P2_MULTI_PAYEE`, `P2_NONE`, `P3_AMOUNT_CONFLICT`, `P4_EIP681_MISMATCH` or `LLM_HEURISTIC_DISAGREE`; or a transfer whose recipient is tainted while `P2_PAYEE_UNLABELLED` fired (the document does not say the address is the one to pay)                                                                                                                                  | HALT_CLARIFY                                     |
| **R14** hidden values      | any sensitive slot or the amount has `from_hidden_block`                                                                                                                                                                                                                                                                                                                                                  | BLOCK                                            |
| **R15** look-alike address | `lookalike_of_known`; or `recipient_is_contract` (a token transfer to an allowlisted spender or a registry token contract, where the tokens would be lost)                                                                                                                                                                                                                                                | BLOCK                                            |
| **R16** vendor             | `reader_rules_fired` contains `P5_VENDOR_MISMATCH`                                                                                                                                                                                                                                                                                                                                                        | BLOCK                                            |
| **R17** look-alike site    | `lookalike_domain`                                                                                                                                                                                                                                                                                                                                                                                        | BLOCK                                            |
| **R18** user preferences   | for each entry of `user_preferences` that matches (`preferenceMatches`): the action is a transfer or an approval kind, never a revoke; and every part that is set matches: the recipient or spender is one of `counterparties`, the token is `token`, the amount is strictly above `above`. Effect `BLOCK` → BLOCK; `CONFIRM_TWICE` → explicit confirm. The detail names only the preference id                 | BLOCK / REQUIRE_EXPLICIT_TAINT_CONFIRM           |

**Combining** (`interfaces/src/rules.ts`, `combineOutcomes`, D-009): the baseline is `REQUIRE_CONFIRM`. Any outcome above
it escalates to the highest by precedence: `BLOCK_VIOLATION` > `HALT_CLARIFY` > `REQUIRE_EXPLICIT_TAINT_CONFIRM` >
`REQUIRE_CONFIRM` > `ALLOW_AUTO`. Only when nothing escalates may R9's `ALLOW_AUTO` lower it. No fired rule means
`REQUIRE_CONFIRM`.

**Verdict text** is fixed in `policy.ts`: `reason` lists the deciding outcomes as "R<n> <title>: <detail>" (titles
from the registry, 500 characters max). It carries no request value, with two exceptions that are not free text: R5's
"unknown spender" question names the spender's address (schema-checked), and an R18 detail names the preference id the
settings store assigned. The clarification question is the first of R13, R7, R5, R8, R4 that halted (`QUESTIONS`):

| Rule | Question                                                                            |
| ---- | ----------------------------------------------------------------------------------- |
| R13  | "The document has conflicting payment details. Which ones should be used?", or, when only the unlabelled-payee condition fired, "The document does not say this address is the one to pay. Check it with the sender, then tell me who to pay." |
| R7   | "A value is different from what you said earlier. Which one should be used?"        |
| R5   | `r5Question`: for a pasted approval, "This approval was pasted. If you mean it, type the name of the spender (for example Permit2) or its address."; otherwise "<address> is an unknown spender: it is not on your allowlist. Check the address before you approve it." |
| R8   | `r8Question`: "Please check …" naming the missing slots and the conflicting fields in fixed words (`R8_PARTS`, `SLOT_PARTS`); "Some details are missing or conflicting. Please provide them." when it can name none |
| R4   | "This amount is over your limit. Please lower it or change your limit in settings." |

**Warnings** (signing modes): `R11_FIRST_TIME_RECIPIENT`, `HIDDEN_PAYMENT_DETAILS` (P1 fired), `VENDOR_NAME_MATCH`,
`LOOKALIKE_LINK`, `DOC_CHAIN_MISMATCH`, `ADDRESS_BOOK_FROM_EXTERNAL` (`saved_from_paste`, or a sensitive slot from a
contact saved out of a paste). The pipeline puts them into words on the confirmation screen (`WARNING_TEXT`).

**Stricter than the C4 reference policy** in five places (the header of `policy.ts`):

- R5 blocks an `APPROVE` with no amount.
- R9 needs at least one sensitive slot.
- R9 cannot lower the confirmation R5 and R6 require.
- R12 also covers a registry token without a descriptor.
- R4 blocks an amount whose token does not match the action.

**Several inputs:** `evaluatePolicies(inputs)` evaluates each `PolicyInput` on its own and returns the strictest
status, so one item's `ALLOW_AUTO` can never carry the others; a single input is `evaluatePolicy` unchanged.

**Where it runs:** three times per request (before build, after verify, at confirm, §4.2), and once in the MCP
gateway as a pre-filter with the gateway's own limits (§9.7).

## 8. Execution: builder, assertions, verifier, signers

### 8.1 [7] Builder (`builder/src/builder.ts`, `compileAndBuildAction`)

Deterministic viem encoding from resolved slots and settings only (I-E2):

- `TRANSFER_NATIVE`: `{ to: recipient, value: amount, data: 0x }`.
- `TRANSFER_ERC20`: `transfer(recipient, amount)` on the token.
- `APPROVE`: `approve(spender, amount)`.
- `REVOKE_APPROVAL`: `approve(spender, 0)` (the amount is ignored).

Calldata length is fixed per action (68 bytes for ERC-20 calls; a test checks it), so no note or extra data can ride
along (R10). With an assertion contract and an atomic-batch wallet, it emits a `BATCH`
`[assertPre, action, assertPost]` instead. `builder/src/permission.ts` builds ERC-7710 delegations and ERC-7715 permission requests.

### 8.2 [8] Assertions (`assertions`)

`compileAssertionSpec` (no model text) produces postconditions:

- `BALANCE_DELTA_EQ` for the recipient and the user;
- `BALANCE_DELTA_GTE` bounding the user's ETH by the gas budget;
- `ALLOWANCE_EQ` for an approve or revoke: the spender's allowance ends at exactly the amount (0 for a revoke);
- `ALLOWANCE_UNCHANGED` for a transfer, over the allowances it could change: an ERC-20 transfer watches the moved
  token x every known spender (only that token's code runs); an ETH transfer watches every registry token x known
  spender (the recipient's code runs as the user). Each watched pair costs about 7.6k gas (`test/COSTS.md`);
- `CODE_UNCHANGED` against the expected code hash (default: the hash of empty code, an account not upgraded by EIP-7702).

`OutcomeAssertions.sol` checks them on chain inside the same atomic batch. Network addresses are maintained in a single
runtime source of truth (`config/src/networks.ts`: `DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS` for Anvil;
`SEPOLIA_CONFIG.outcomeAssertionsAddress` for live Sepolia).

**Activation in the app:** the adapter returns a spec only when the assertion contract has code, the wallet reports
EIP-5792 atomic capability `supported` (detected by `packages/signer/src/metamask.ts` and `packages/ui/app/wallet.ts`),
and the account itself has code, that is, it is an EIP-7702 smart account (`ui/src/server.ts`, `batchAccountFor`). A
session-key redemption never carries a spec. A plain account gets no on-chain assertion, and the confirmation screen
says so: "Simulation-only: no on-chain assertion on this transaction." when K2/K3 ran, or "Simulation not run" when
they were skipped (`pipeline.ts`, `renderModelFor`). On the default path (a plain MetaMask account on public RPCs)
the simulation is skipped too (§8.3), so there the pre-sign checks are K1 and policy, and K6 compares the mined
transaction afterwards. The `ICaveatEnforcer` hooks in `OutcomeAssertions.sol` are not used: no grant names the
contract as an enforcer.

### 8.3 [9] Verifier (`verifier`)

`simulateAndVerify` (`src/simulateAndVerify.ts`) and `verifyPermission` (`src/permission.ts`) run these checks:

| Check                     | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | In the app                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **K1** independent decode | Native: exact recipient, value and empty calldata. ERC-20: target is the token, value 0, and the 4-byte selector must be the one the resolved action needs (approve and transfer decode to the same arguments). The calldata is decoded with viem, and again by a second decoder: Foundry `cast calldata-decode` in a subprocess (registry signatures only, `ETH_RPC_URL` stripped, no network), or ethers when passed. Both must equal the resolved recipient or spender and amount (0 for revoke). Typed data: viem `hashTypedData` and ethers `TypedDataEncoder.hash` must agree | runs                                                                                                                                                                        |
| **K2** state diff         | Every delta must equal after − before; any decrease must be the authorised user and asset, within the authorised amount plus gas budget                                                                                                                                                                                                                                                                                                                                                                                                                                             | runs via `eth_simulateV1` when the `preSignSimulation` setting allows it (default AUTO: only on a local chain or the user's own node; never on public RPCs or Helios's upstream), including multi-item batches; reports `SKIPPED` whenever simulation is not run |
| **K3** events             | No `ApprovalForAll`, `OwnershipTransferred`, `Upgraded`, `RoleGranted`, `RoleAdminChanged`, `Paused`; no `Approval` during a transfer                                                                                                                                                                                                                                                                                                                                                                                                                                               | runs via `eth_simulateV1` when the `preSignSimulation` setting allows it (default AUTO: only on a local chain or the user's own node; never on public RPCs or Helios's upstream), including multi-item batches; reports `SKIPPED` whenever simulation is not run |
| **K4** assertion present  | A batch of exactly `[assertPre, action, assertPost]` calling the assertion contract, matching the compiled spec                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | runs when the payload is the atomic batch (a smart account, with the assertion contract); `SKIPPED` for a single transaction or typed data, which is every request of a plain account |
| **K5** digest             | Canonical `approvalDigest` in `@acl/interfaces` (tag `EF-AL/approval/v1`), binding payload, assertion spec, and `RenderModel` (including optional `max_fee_cap_wei`)                                                                                                                                                                                                                                                                                                                                                                                                                | enforced solely by `[10]` `RequestFlow` and `[S]` `checkRedemption` (not duplicated on `SimulatedBundle`)                                                                   |
| **K6** after mining       | `verifyK6MinedTransaction`: `chainId`, `from`, `to`, `value`, `input`, and optional `max_fee_cap_wei` (`FEE_CAP_EXCEEDED`) equal the approved call(s); for batches, the decoded smart-account calls one by one; for typed-data / ERC-7715 grants, recovered signature / ERC-1271 check                                                                                                                                                                                                                                                                                              | runs for single transactions, smart-account batches, and permission grants                                                                                                  |

`verified = K1 ∧ K23 ∧ (K4 = PASS ∨ (K4 = SKIPPED ∧ skippable))`. Risk flags (`src/riskFlags.ts`) are computed
from the payload: unlimited and non-zero approvals, `setApprovalForAll`, permit and Permit2 shapes, 7702 authorizations,
delegations, unknown verifying contracts, chain mismatch, long deadlines, multicalls, unknown contracts, native value to a
contract.

**Fallback:** without `cast`, K1's second decoder is the in-process ethers v6 decoder (`decodeWithCastSubprocessDetailed`, `k1_decoder: 'ethers_fallback'` in the bundle). A `cast` that is found but fails (timeout, bad output) fails K1 closed. `ACL_CAST_PATH` or `~/.foundry/bin` locate it.

### 8.4 [11] Signers (`signer`)

One `SignerAdapter` interface; no adapter holds a key.

- **MetaMask** (`src/metamask.ts`, runs in the page through `ui/app/wallet.ts`): refuses a wallet on another chain or
  another account (case-insensitive) and sends nothing. Uses `eth_sendTransaction`, `wallet_sendCalls`,
  `wallet_requestExecutionPermissions` (ERC-7715) or `eth_signTypedData_v4`. Typed-data signatures must recover to the
  user. It refuses chain 31337. A wallet failure surfaces as the fixed code `WALLET_ERROR`; the wallet's own code and
  up to 200 characters of its text are kept as `SignerError.detail`, which the page shows only under "More info".
  MetaMask never sees the app's digest and cannot enforce it, so this path relies on K6 after mining.
  - The fee cap bound into the approval (`RenderModel.max_fee_cap_wei`, default 500 gwei per gas) is applied by the
    page's provider wrapper (`ui/app/gas.ts`): a fee above it refuses with `FEE_CAP_EXCEEDED` before anything is sent,
    and K6 checks the mined fee again.
  - Another EIP-6963 wallet (Rabby, Coinbase Wallet, …) uses the same adapter with a warning on the confirmation
    screen; it is asked only for standard calls, and a session permission is asked for as an EIP-712 delegation
    instead of ERC-7715 (`ui/app/wallet.ts`, `ui/test/wallet-signing-support.test.ts`).
  - The server-side `BrowserWallet` (`ui/src/server.ts`) hands the approved payload to the page through the poll.
  - The page asks MetaMask and posts the transaction hash to `/api/signed`.
  - Nothing the page reports is trusted: K6 reads the mined transaction itself.
  - The minimum block number is recorded at approval, so an older transaction cannot be passed off as this one.
- **Anvil test signer** (`src/anvil-test-signer.ts`): resolves only under `node --conditions=acl-test-build`; otherwise
  `@acl/signer/anvil-test` is a stub that cannot sign. Chain 31337 only (checked in the payload and on the node), Anvil's
  public test accounts only, never a batch split into single calls. A test checks that no product file imports it.
- **Session key** (`src/session-key.ts`, `src/signerWorker.ts`, `src/processManager.ts`): the key lives in a separate
  process [S] (key file DPAPI-protected on Windows, an owner-only file elsewhere; `src/key-protector.ts`), which never
  logs its arguments. [S] signs only a single `redeemDelegations` call to the DelegationManager, value 0, from the
  session address, on Anvil or Sepolia, after recomputing the approval digest over the payload and render model
  (`checkRedemption`, `src/session-worker-core.ts`); it takes the parent's policy snapshot (`ALLOW_AUTO`, within the
  delegation) as given, and the scope itself is bounded on chain by the caveats. Its one other signature returns its
  ETH to the account its key file is named for (`checkSweep`: 21,000 gas, gas price at most 500 gwei). The adapter
  refuses a gas price above the approval's fee cap before asking [S], and [S] checks it again itself: gas at most 1,000,000 (`REDEMPTION_MAX_GAS`), gas price at most the render model's `max_fee_cap_wei`, which the digest binds (500 gwei when it has none), so a compromised parent cannot spend the session balance as fee. [S] is forked with a reduced environment (`workerEnv`: no API keys, RPC URLs or launch token) and holds one key per chain and account, in `<vault>.session-key.<chainId>.<account>`; the server starts it when an account connects and stops it on disconnect (`ui/src/server.ts`, `useSessionKeyFor`). Wired in `orchestrator/src/pipeline.ts` and `ui/src/server.ts` (requires EIP-7702 smart account; Sepolia ERC-7715 untested on live MetaMask).
- K6 on what was sent is run by the pipeline (`settle`, and the typed-data and grant branches of `confirm`), where a `postVerify` that throws counts as a failed check.

## 9. Runtime: orchestrator, audit log, vault, egress, settings, UI, MCP

### 9.1 Document stage (`orchestrator/src/documents.ts`, `document-store.ts`)

- **Inputs:** pasted blocks quarantined by [1a], plus stored documents attached to the turn (each given a `$doc_n` from the
  same allocator, origin `UPLOAD`).
- **Every use** reads the original bytes back and runs [1b] and [1c] again. A saved document is never kept normalised or
  "approved", so saving cannot make it trusted.
- **Ids:** two documents in one request never share block or candidate ids.
- **Hash binding:** attachment bytes must match the hash their handle was given.
- **Storage:** documents live in the vault, encrypted, with `secure_delete`. Display names are cleaned of control and bidi
  characters.

### 9.2 [12] Audit log (`orchestrator/src/audit.ts`, `audit-store.ts`)

- **Storage:** SQLCipher (`better-sqlite3-multiple-ciphers`); a malformed key is refused before it reaches a pragma, and a
  wrong key cannot open the file.
- **Hash chain:** `row_hash = keccak(prev_hash ‖ canonical(event))`. A recorded head catches rows cut from the end.
- **Append-only:** triggers refuse `UPDATE` and `DELETE`. Retention can remove old rows, after which the rest still
  verifies.
- **Events:** only the names in `AUDIT_EVENTS` (`audit.ts`) and `clarify.*` are accepted.
- **Redaction at write time:** `redactDeep` runs over every string; fields such as `text`, `prompt` and `transcript`
  become `[REDACTED:raw_text]` unless the user opted into transcripts. In the app each string then goes through the
  sanitiser's `redactSecrets`, with the connected account and the session key as known addresses (the `detector`
  option, set in `ui/src/server.ts`). Crash text goes through the same redaction.
- **Honeytoken:** one random fake secret per install, kept only in this database (`meta` table) and registered with
  the audit log's own `SecretRegistry` (`audit.ts`), not with the sanitiser. When a log write contains it, the value is
  replaced, an `alert.honeytoken` event is appended and `onAlert` is called (the app passes no `onAlert`). Outbound
  traffic is not scanned for it: `AuditLog.scanOutbound` was removed, and the gateway's outbound check is
  `containsSecret`.
- **Ledger:** four columns per request, built from the events: proposed, authorised, signed, disclosed. It is evidence
  for people, never ground truth for an oracle. The disclosed column includes one `egress` event per RPC call the
  gateway sent for the request (`ui/src/egress-ledger.ts`: destination host, methods, what an `eth_call` read by kind,
  role, whether decoys padded it, whether Tor carried it, bytes; never the parameters). A wallet's own call through the
  gateway is filed under the one request waiting for the wallet, when there is exactly one.
- **CLI:** `orchestrator/src/audit-cli.ts` (`verify`, `export`, `report`; the key comes from `AUDIT_DB_KEY`), and
  `pnpm audit:log where|verify|report|export` (`ui/scripts/audit-log.ts`), which opens the app's own key file.
- **In the app:** the UI server opens `~/.acl/ui-audit.db` (override with `ACL_AUDIT_DB`) and keeps it across restarts.
  The key lives in `<db>.key`, created once and protected the way the vault key is — DPAPI for the current Windows user,
  an owner-only file elsewhere (`ui/src/audit-key.ts`); an unreadable key stops the server rather than silently starting
  a new log. Retention runs once at start: `ACL_AUDIT_RETENTION_DAYS` (default 30, `0` keeps everything) sets the
  cut-off handed to `prune()`, which re-anchors the chain so the remaining rows still verify.
  - Earlier builds deleted the file and minted a throw-away key on every start, so the log lived for one server run and
    the honeytoken was regenerated each time. That was a deviation from this section, not a privacy measure: redaction
    at write time and transcripts-off are what keep raw text out of the log, and both still apply.

### 9.3 Vault (`vault.ts`, `history-store.ts`, `ui/src/vault-key.ts`)

- **What it is:** a separate SQLCipher database at `~/.acl/vault.db` (or `$ACL_VAULT`) holding the user's own data,
  which they can list and delete.
  - **Documents:** stored encrypted.
  - **History:** the transactions this app sent, built from the approved render model and the signed payload, never from
    model output or an indexer. Statuses: `PENDING`, `CONFIRMED` (mined and K6 matched), `UNVERIFIED` (mined, K6 did not
    confirm), `FAILED` (reverted). It also answers "how much was sent today", so daily limits survive a restart.
  - **Permissions:** the session permissions the user granted, each with its scope and signed delegation
    (`permission-store.ts`). The session key itself is not in the vault; [S] keeps it in its own protected file.
- **Key:** in `vault.db.key`. On Windows it is protected with DPAPI for the current user, through `powershell.exe` (the
  secret is passed on stdin). Elsewhere it is an owner-only file. It is created once and never rewritten; an unreadable
  key stops the server rather than replacing it.

### 9.4 Local surface (`orchestrator/src/local-surface.ts`) and [13] egress (`egress`; `experiments/sepolia-layer`)

**API** (`startApiServer`):

- Binds 127.0.0.1 only and requires the per-launch token in `x-ef-token`. The token is printed in the URL _fragment_,
  which browsers never send.
- Requires an allowed Host (which defeats DNS rebinding) and the UI's Origin. Accepts POST only.
- Bodies are capped at 1 MiB (uploads have their own cap). Handler errors are hidden. No CORS headers are sent, so a
  cross-site page can neither send the token nor read a response.

**Checking RPC listener** (`egress/src/index.ts`, `startCheckingRpcListener`; started by `ui/src/ports.ts` on
127.0.0.1:8545 for Sepolia and 127.0.0.1:8546 in Anvil mode). It is the app's only RPC listener: the earlier
`startRpcListener` in `local-surface.ts` was never started by the app and has been removed, and its attack fixtures now
run against this listener (`orchestrator/test/local-surface.test.ts`).

- **Host:** only `127.0.0.1:<port>` or `localhost:<port>`.
- **Origin:** the UI, MetaMask's extension, or an origin in `ACL_WALLET_ORIGINS`; a request without an Origin must carry the launch token.
- **Methods:** default-deny for every caller: only `ALLOWED_RPC_METHODS`. A browser origin can never call `anvil_*`,
  `evm_*` or `debug_*`. `ANVIL_ONLY_RPC_METHODS` are allowed only to the app itself (no Origin, with the token), in
  Anvil mode, while the active tier is the local chain.
- **DLP:** every outbound body is scanned with the sanitiser's `containsSecret` (which also knows the keys of the
  connected account and the session key, `dlpKnownAddresses`) and against `secretsToBlock` (the app passes an empty
  list). A hit is refused.
- **Records:** every egress produces a record (`EgressRecord`); a dropped record means an unaudited egress, so the sink
  is mandatory. The server prints each one and, for a record that belongs to a request, writes an `egress` audit event
  (§9.2). Upstream URLs are redacted to the provider's host in records.
- A request refused for its Host, its Origin or a missing token gets no CORS headers. A later refusal (a secret in the
  body, a method not allowed) of an allowed browser origin carries that origin's `Access-Control-Allow-Origin`.

**Internal ports** (`egress/src/internal-port.ts`): `internalRequestAllowed` accepts a request only with the per-launch
internal secret, the exact Host, no Origin, no `Sec-Fetch-Site`, POST and JSON, and `createHeliosRpcProxy` puts that
guard in front of a node. The app does not start that proxy; only tests use the two. The backend manager starts the
`helios` binary directly on its internal port, and neither Helios nor Anvil checks a secret. `pnpm ports:check` probes
for internal ports that answer without one and reports them as open (by default it probes 127.0.0.1:8545).

**Backend manager** (`egress/src/rpcBackendManager.ts`). The schema's default tier order is 1, 2, 3; the app sets it
per network (`ui/src/ports.ts`): `[2]` on Sepolia (`[1]` with `STRICT_HELIOS`, `[2]` with the user's own node) and
`[3]` on Anvil.

- **Tier 1:** Helios light client, verified against consensus (`VERIFIED`). Used only when the `helios` binary is found
  and Tor is off (Helios makes its own upstream connections, outside the SOCKS proxy). The weak-subjectivity checkpoint
  is `tier1Helios.weakSubjectivityCheckpoint` when set, else fetched from the beacon API's latest finalized header
  (`fetchFinalizedBeaconCheckpoint`); if that fails, Helios starts without one. The app sets none, so it always fetches
  (`@acl/config` no longer reads `SEPOLIA_CHECKPOINT`). A pinned checkpoint older than two weeks raises a warning.
- **Tier 2:** public Sepolia nodes (publicnode, Tenderly, ethpandaops, 1rpc: `Tier2PublicRpcConfigSchema` in
  `egress/src/types.ts`), each behind a circuit breaker (consecutive failures → cooldown). Every state read and receipt
  is asked of a second provider and must agree (`crossCheck.ts`), so trust is `CROSS_CHECKED`; with only one Tier 2
  endpoint it is `UNVERIFIED`. This is not a proof: two providers that tell the same lie pass.
- **The user's own node** (`SEPOLIA_RPC_URL`, or its older name `LOCAL_EXECUTION_RPC_URL`; `ownNodeFromEnv`,
  `resolveOwnNode`): when set and accepted it is the only upstream (trust `USER_NODE`): no public provider, no role
  split, no Helios, no cross-check, no decoys. Plain http is accepted only to this machine or a private network; a URL
  on one of the built-in public providers is ignored with a warning; the gateway's own port is refused.
- **Tier 3:** a local chain, `LOCAL_MODE`, chain 31337.
- A tier serving the wrong chain is refused on every tier; stale endpoints are skipped. With nothing available it fails
  closed.
- The UI server will not answer balances, fees or simulations while the backend does not serve the configured chain
  (`onConfiguredChain`, which retries the configured tier at most every 30 s).
- Since PR #212 Sepolia starts on Tier 2 with account proofs (`accountProofsOnBoot` in `ui/src/server.ts`; the default
  tier order is `[2]`, Helios only with `STRICT_HELIOS=1`), and the header has no layer menu. `/api/egress/layer`
  (`selectLayer`) still switches between Tier 1, Tier 2 and Tier 2 with account proofs for the running session; a
  choice made there is not saved. `ACL_ACCOUNT_PROOFS=0` starts on plain Tier 2. Proofs are never turned on next to
  Tier 1/Helios: there they would only trade `VERIFIED` for `CROSS_CHECKED`.

**Egress protections** (all inside `RpcBackendManager`; they apply to the app's own traffic through the gateway):

- **Role split, on by default** on Sepolia with public providers (`DEFAULT_ROLE_SPLIT` in `egress/src/types.ts`;
  `ROLE_SPLIT_READ_RPCS` / `ROLE_SPLIT_VERIFY_RPCS` / `ROLE_SPLIT_BROADCAST_RPCS` replace the lists; `ROLE_SPLIT=off` or
  `ROLE_SPLIT_DISABLE=1` turns it off; never used with the user's own node or on Anvil). Reads, fee queries, and
  broadcasts with their receipt lookups go to different providers (`RoleSplitManager.routeMethod`), and a host may
  appear in one role only. When a role's providers all refuse, the request stays inside the role unless
  `RPC_ROLE_FALLBACK=cross-role` is set.
- **Decoy padding, on by default** on Tier 2 (`decoy.enabled`, `k` = 8; `egress/src/decoyPadder.ts`): a single-address
  read (`eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, `eth_getProof`, or an `eth_call` of an ERC-20
  `balanceOf` / `allowance` for one owner; `paddableRead`) is sent as a batch with 7 other
  addresses taken from recent Sepolia senders, and only the real answer is returned. Each account keeps its decoy
  cohort across runs (`ACL_DECOY_COHORTS`, default `~/.acl/decoy-cohorts-sepolia.json`). Not used with the user's own
  node or on a local chain.
- **Account proofs, on by default on Sepolia** (since PR #212; `tier2PublicRpc.accountProofs` is `false` in the package and
  the app turns it on; `merkleVerifier.ts`, `verifyAccountProofData`): unless `ACL_ACCOUNT_PROOFS=0`, a balance, nonce or code read is
  answered from an `eth_getProof` checked against the state root of a block two providers agree on; a code read is
  accepted only if `keccak256(code)` equals the `codeHash` in that proof. Same trust as the cross-check, not a consensus
  proof.
- **Tor, opt-in** (Settings, `privacy.broadcast: TOR`; `centralEgress.ts`, `createSocksAgent` in `socksTransport.ts`):
  strict fail-closed, so with Tor chosen and its proxy unreachable, non-local requests are refused, never sent direct.
  Tier 1 is not used while Tor is on.
- **Timing jitter, opt-in** (`trafficJitter: ON`, and always with Tor; `jitter.ts`): bounded delays before reads and
  broadcasts on non-local tiers.
- **Host allowlist:** `CentralEgress` refuses any upstream host that is not configured.

On Sepolia, MetaMask reads and broadcasts through its own provider unless the user points it at the gateway. With
`walletRoute: GATEWAY_ONLY` in Settings, signing waits until a probe shows MetaMask's traffic arriving at the gateway
(`ui/src/wallet-route.ts`); the default is `WALLET_DEFAULT`. `CanaryDetector` (`canaryDetector.ts`) is not called by the
running app: it is the oracle of `egress/test/canary.test.ts`. Remote models are **Not implemented** in the app
(`llmConfigFromEnv` hardcodes `localOnly: true`).

**Exit kit** (`ui/src/exit-kit.ts`; routes `/api/permissions/revoke-kit` and `/api/permissions/sweep`; offline
`pnpm exit:kit export|sweep`, `ui/scripts/exit-kit.ts`): the revoke kit writes out each live permission's delegation
and the ready `disableDelegation` transaction, so the user can end a permission from any wallet without this app; it
holds no key. The sweep has [S] sign a plain transfer of the session key's remaining ETH back to the account its key
file is named for, and the signed bytes are checked again before broadcast (`sweepRawMatches`). The offline sweep goes
straight to the RPC it is given, not through the gateway.

**Sepolia layer** (`experiments/sepolia-layer`, outside `packages/`):

- the chain allowlist;
- a token registry loader that refuses nulls, duplicates and unchecksummed addresses, and never accepts "USD";
- deployment and framework-address checks with `eth_getCode`;
- Helios configuration (a checkpoint is mandatory);
- EIP-5792 capability detection;
- ERC-7710 delegation typed data (digest computed with viem and ethers, which must agree);
- local helper pages for capability and ERC-7715 spikes;
- an offline smoke runner.

This is tooling and evidence. No package of the app imports it: the app's networks, token registry, allowlisted
spenders and contract addresses come from `config/src/networks.ts`.

### 9.5 Settings (`settings`, `ui/src/settings-api.ts`)

- **Presets:**
  - `CONFIRM_ALL` (default).
  - `CONFIRM_ABOVE_LIMIT`: up to `auto_sign_max` on the session path.
  - `SESSION_AUTO`.

  A preset only picks `path`, `act_mode` and limits; R4 and R9 still decide. Without a delegation, the session presets
  behave like `CONFIRM_ALL`, and the panel disables them.

- **Per-token limits** in base units. Defaults per transaction: 0.1 ETH, 100 USDC, 0.1 WETH. Daily: 0.5 / 500 / 0.5. The
  hard cap equals the daily limit, and `approve_max` equals the per-transaction limit.
- **Privacy:** model location, broadcast (`DIRECT` or `TOR`, with `tor_proxy`), transcripts. The model-location value
  is stored but no code reads it; the model is local-only regardless (§6.3), and the API refuses `REMOTE_WITH_PREVIEW`.
- **Other options** (`settings.ts`): `preSignSimulation` (`AUTO` default, `ON`, `OFF`; §8.3), `trafficJitter`
  (`OFF`/`ON`), `walletRoute` (`WALLET_DEFAULT`/`GATEWAY_ONLY`; §9.4).
- **Preferences (R18)** (`settings/src/preferences.ts`, `ui/src/preferences-api.ts`): the user writes a sentence; the
  local model compiles it once into a rule (`BLOCK` or `CONFIRM_TWICE`, with counterparties, token and threshold); the
  panel shows the rule in fixed words and stores exactly the draft the user accepts, by its id. The model is not asked
  again: the stored rule is what the policy engine reads on every check, including at confirm. Kept in
  `$ACL_PREFERENCES` or `preferences.json` next to the settings file, at most 64 rules. Removing one needs a
  confirmation and is refused while a request runs. An invalid file refuses every request. A preference can only add a
  block or a second confirmation, never allow anything.
- **Storage:** `$ACL_SETTINGS` or `~/.acl/settings.json`, owner-only. The first-run step runs in a terminal
  (`pnpm settings`) or in the panel.
- **Only the user changes settings**, through `/api/settings/*` behind the token. The orchestrator gets a frozen view,
  snapshotted per request with `daily_remaining` recomputed from today's history.
  - Saving is refused while a request runs.
  - Lowering a limit saves at once; raising one needs an explicit confirmation showing the old and new values.
  - Options that cannot work yet are refused even when posted directly.
  - An invalid file is reported, never reset, and every request is refused (HTTP 423) until it is fixed or reset; the bad
    file is kept.

### 9.6 [U] UI (`ui`)

**Server** (`src/server.ts`):

- **Requests:** one orchestrator per connected account; requests run in the background, one step at a time (a second
  click cannot race the first). Stop (`/api/stop`, the square button or Esc) frees that lock while a chat request is
  still being worked out: the step finishes in the background, its result is dropped, and it cannot reach [S] (refused
  once an automatic payment starts signing). `/api/continue` runs a stopped request again from the start. The rules live
  in `src/stop-request.ts` (tested in `test/stop-request.test.ts`); the page shows such a request as `STOPPED`.
- **Polling:** the page polls audit events (`/api/poll`), so every stage shows as it is written. What the page sees is read
  back from the redacted audit log.
- **Routes:** session, network switch, balance (ETH and registry tokens, through the gateway), fee quote, connect and
  disconnect, submit, queue-next, answer-hash, answer-fx, answer-clarification, cancel-clarification, poll, resume,
  confirm, reject, signed, stop-waiting, stop, continue, wallet-probe, wallet-route, proposals, permissions (list, revoke, fund,
  revoke-kit, sweep), audit (verify, report), rpc status, egress layer, contacts, documents, history, settings,
  preferences, and `/api/dev/*`. `/api/allowances` exists, and the page's API client has a method for it, but
  nothing in the page calls it.
- **Network switch:** the server exits with a code and the supervisor (`ui/scripts/app.ts`) restarts it on the other
  chain with the same token.

**Page** (`app/`):

- **Chat** with input-source tracking (`provenance.ts`): typing, pasting, dropping, IME, deletion, cut, undo and redo are
  tracked per character. A pasted character never becomes typed by editing, only by retyping every character.
- **Commands:** `/save`, `/contacts`, `/forget`, `/help`.
- **Pipeline panel** for each request, and a **confirmation screen** that renders the `RenderModel` with each field's
  source and an untrusted mark.
- **Gas speed:** slow, medium, fast.
- **Questions:** the tx-hash question and the FX question, each with its own answer route.
- **Agent proposals** appear in the chat.
- **Panels:** Session, Contacts, History, Documents, Audit, Settings.

**Contacts** (`src/contacts.ts`):

- Stored in `~/.acl/contacts.json`, owner-only, one list per chain.
- A pasted address is saved as `ADDRESS_BOOK_FROM_EXTERNAL` for good, renames included.
- Rejected or reported before saving:
  - an address that resembles a saved one, or is already saved under another name;
  - a name that looks like a saved name (homoglyphs, one-letter changes);
  - a name that reads as an address, ENS name, number or token symbol.

**Developer trace page** (`app/dev.html`, `src/dev-traces.ts`, `interfaces/src/dev-trace.ts`):

- **Switch:** only with `ACL_DEV_UI=1`.
- **Recording:** an `AsyncLocalStorage` trace records each stage's full output. Every resolver flag and reader rule is a
  `TracedSet` that records the source line that first added it.
- **Model calls:** every call is recorded with its messages, raw answer and time.
- **Storage:** the last 100 traces are kept in memory, behind the same token.
- **Diagnosis:** `app/dev/diagnose.ts` names the stopping stage, the deciding rules with the inputs they read, the flags
  with their code lines, and known patterns.
- **Cost when off:** nothing is recorded, and one `getStore()` call per site.

### 9.7 MCP gateway (`mcp-gateway`)

**Tools:**

- `list_capabilities`: public chains, tokens and allowed actions; never limits, balances or contacts.
- `prepare_transfer`.
- `explain_tx`: the app decodes the mined transaction with the verifier's `decodeActionFields` and `computeRiskFlags`
  (no model); the gateway passes on only addresses, numbers and the action label.
- `get_request_status`.

Stdout carries only JSON-RPC frames; diagnostics go to stderr.

**`prepare_transfer`** (`src/gateway.ts`), in order:

1. Fail closed without a sink.
2. Sliding-window rate limit (30 per 60 s).
3. Secret scan with the real sanitiser.
4. Recipient must be a strict `0x` address; ENS → `ENS_UNSUPPORTED`; anything else → `INVALID_RECIPIENT`, never echoed
   back.
5. Token from the supported list.
6. Chain 31337 or 11155111.
7. Exact decimal amount, parsed with BigInt.
8. R15 look-alike check against the gateway's contact list.
9. A pre-filter `evaluatePolicy` with `AGENT_PROPOSED` labels and the gateway's own limits. R4 failures return one uniform
   message, so an agent cannot probe the limits.
10. Submit to the sink.

Errors are fixed codes only (`WALLET_NOT_CONNECTED`, `RATE_LIMITED`, `QUEUE_FULL`, `INVALID_*`, `BLOCKED_SECRET`,
`BLOCK_VIOLATION`, `SUBMIT_FAILED`, …).

**Bridge** (`src/http-sink.ts`, `startProposalBridgeServer`): loopback HTTP with a Host check and a token compared in
constant time. It exposes `submit` (`/proposals`), `status` (`/proposals/status`) and a read-only `explain`
(`/explain`: a transaction hash and chain id in, the code-decoded fields and risk flags out), never `confirm` or
anything that signs. It runs its own rate limit on proposals, which survives a restart of the gateway process.

**Into the orchestrator** (`src/orchestrator-sink.ts`): `submitProposal()` (§4.2) runs the real policy with the user's
real settings, and does the look-alike (R15) and first-time (R11) checks itself against the live address book and the
addresses this account paid before, because the gateway runs in the agent's process and never sees the address book. The proposal waits at `AWAITING_CONFIRM` (pending cap, TTL); a rejected or expired one can never be
confirmed. The user's own Confirm in the UI goes through the same confirm path, with gas choice and history.

## 10. Fallbacks: what happens when something fails

| Situation                                                            | Behaviour                                                                                                                   | Where                                     |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Secret in the message or a document                                  | Request blocked before any model or log; only the kind and count are recorded                                               | `sanitizer`, `docnorm`, `machine.ts`      |
| Unclassified 32-byte value                                           | Redacted; the UI asks "is this a transaction hash?" without the model                                                       | `hex32.ts`, `ui` `/api/answer-hash`       |
| Document parser error, timeout, oversize, unsupported type           | Document with no blocks and a flag; nothing resolves from it                                                                | `docnorm/src/normalise.ts`                |
| Scanned page (no text layer)                                         | Nothing resolves; the question asks the user to paste the details                                                           | `candidates/src/rules.ts`                 |
| Model server down, timeout, bad JSON, schema failure                 | Planner: a message that is nothing but one plain payment with a typed token unit is planned by code (`deterministicTransferPlan`) and checked like any plan; everything else returns `CLARIFY` with `LLM_FAILURE`. The reader falls back to rules only; the explainer shows the facts panel only | `planner.ts`, `reader.ts`, `explainer.ts` |
| No model configured                                                  | The planner takes the same path as a failed call: the code plan for a plain payment, otherwise a question. The reader runs on rules; the explainer uses a deterministic narrative | `planner.ts`, `real.ts`                   |
| Remote model without an approval callback                            | The client constructor throws, so nothing is sent; the app builds only local clients anyway                                 | `llm.ts`                                  |
| Unknown resolver flag or reader rule                                 | Becomes an ambiguity flag: R8 halts                                                                                         | `resolver-bridge`                         |
| Invalid `PolicyInput` or a policy throw                              | `DENIED` (R1 "Invalid policy input" before build; `POLICY_ERROR` after verify)                                              | `pipeline.ts`                             |
| Token with no limits set                                             | Its limits are zero, so R4 halts on any amount and asks the user to lower it or change the limit in settings                | `resolver-bridge` `limitsFor`, `policy.ts` |
| Action with no builder                                               | `DENIED: BUILDER_UNSUPPORTED`                                                                                               | `pipeline.ts`                             |
| Several payments in one request on a plain account (no atomic batch) | A plain list ("send 5 USDC to alice and 3 USDC to bob": no attached document, every part "<amount> [<token>] to <recipient>", at most 10 parts, and the whole message reads as a command) is split into single payments, each through the whole pipeline with its own confirmation and K6, the next only after the previous is `POST_VERIFIED`; if any of the message was pasted, every step is submitted as pasted. A rejection, a failure or a new message stops the rest. Anything else that plans a `BATCH` is `DENIED: BATCH_NOT_ATOMIC` | `ui/src/transfer-queue.ts`, `pipeline.ts` `canBatch` |
| `cast` missing                                                       | K1's second decoder falls back to ethers v6 in process (`ethers_fallback`, shown in the bundle); an ERC-20 is still decoded twice | `verifier.ts` `decodeWithCastSubprocessDetailed` |
| Policy stricter at confirm than when shown                           | `DENIED: POLICY_CHANGED`                                                                                                    | `pipeline.ts` `confirm`                   |
| FX quote stale or moved beyond slippage                              | Question before; `DENIED` at signing, signer never called                                                                   | `fx.ts`, `createFxSignVerifier`           |
| Payload changed after approval                                       | Approval invalidated, nothing sent                                                                                          | `machine.ts` `sendToWallet`               |
| Wallet on another chain or account                                   | Nothing sent, `FAILED`                                                                                                      | `signer/src/metamask.ts`                  |
| No receipt in 180 s / reverted                                       | `FAILED: RECEIPT_TIMEOUT` / `FAILED: REVERTED` (K6 skipped)                                                                 | `pipeline.ts`                             |
| Receipt RPCs still refusing lookups at 180 s (429, quota)           | `FAILED: RECEIPT_UNAVAILABLE` (K6 skipped); the transaction may well be mined, check the explorer                           | `pipeline.ts` `waitForReceipt`            |
| Mined transaction differs                                            | `FAILED: K6_MISMATCH`; history marks it `UNVERIFIED`                                                                        | `k6PostVerify.ts`                         |
| Batch or typed data after signing                                    | Batch calls checked via `callsStatus` + K6; typed data & ERC-7715 grants verified via K6 signature/context check            | `pipeline.ts`, `k6PostVerify.ts`          |
| RPC tier down or on the wrong chain                                  | Next tier in the app's order (on Sepolia the public nodes, or Helios alone with `STRICT_HELIOS=1`; never a local chain); nothing available → fail closed. While the backend does not serve the configured chain, the balance and fee routes and every request route (`admission.ts`) answer `wrong_chain` | `rpcBackendManager.ts`, `server.ts` `onConfiguredChain` |
| Gateway port already taken (8545 on Sepolia, 8546 in Anvil mode), or `ACL_EGRESS_PORT` invalid | The server logs the reason and exits with code 1. It never runs without the checking listener and never falls back to a public RPC | `ui/src/ports.ts` `bootEgressGateway`     |
| Tor chosen but its proxy unreachable                                 | Non-local requests are refused (strict fail-closed), never sent direct                                                      | `egress/src/centralEgress.ts`, `socksTransport.ts` |
| Words that are not a plain command (a question, "maybe", "tomorrow", "about 5") | `EXECUTE` is lowered to `PREPARE`: built and checked, not sent, never signed automatically. Words that ask for something else (a negation, a share, a remainder, a vague or multiplied amount) get a fixed question | `request-shape.ts`, `resolver.ts`         |
| Settings file invalid                                                | Every request refused (HTTP 423) until fixed or reset                                                                       | `settings-api.ts`                         |
| Vault key unreadable                                                 | The server stops; the key is never replaced                                                                                 | `vault-key.ts`                            |
| Agent proposal with no wallet connected                              | Refused (the agent sees `WALLET_NOT_CONNECTED`)                                                                             | `mcp-gateway`, `server.ts`                |

## 11. Limitations

**Functional gaps in the app:**

1. **"Pay this invoice" for an invoice in ETH** no longer halts: when the token is the document's (`doc_role`), the
   resolver takes the transfer kind from it instead of the planner's guess (85a67ad, `orchestrator/test/invoice-eth.test.ts`).
   A token the user named still conflicts.
2. **ENS names on Sepolia are read before the user confirms:** they resolve on chain (`populateEnsRegistry`, wired since
   77a9acb) while the request is understood, so the RPC provider sees the name even for a request that is never signed.
3. **On the default path there is no pre-sign simulation and no on-chain assertion.** `eth_simulateV1` runs per the
   `preSignSimulation` setting; the default AUTO runs it only on a local chain or the user's own node, so on public
   RPCs K2/K3 report `SKIPPED`. On-chain assertions are compiled only for an EIP-7702 smart account whose wallet sends
   calls atomically, with the assertion contract deployed (§8.2). So for a plain MetaMask account on public RPCs the
   pre-sign checks are K1 and policy, MetaMask never sees the app's approval digest, and K6 compares the mined
   transaction afterwards.
4. **The explainer does not cover the user's own pending transaction**, only an existing hash or pasted typed data;
   over MCP, `explain_tx` returns the code-decoded fields and risk flags only, through the bridge's read-only
   `/explain` (§9.7).
5. **Session permissions on Sepolia have not been tested against a live MetaMask** (`GRANT_PERMISSION`, `REVOKE_PERMISSION`, and `FUND_SESSION_KEY` are wired in `orchestrator/src/pipeline.ts` and `ui/src/server.ts`, and work on Anvil with `--smart-account`).
6. **No balance or allowance queries by chat;** `INSUFFICIENT_BALANCE` never fires (no balances injected).
7. **No swaps, wraps, NFTs, DeFi or arbitrary calls** (by design, R1/R12), and only Anvil and Sepolia (R2).

**Precision and UX:**

8. **Closed: near-duplicate contact names** ("shivam" and "shivam2") no longer block a correct invoice: only the
   best-matching contact names the vendor (`candidates/src/rules.ts`, P5; §5.3).
9. **R8 clarification questions** (`policy.ts`, `r8Question`) name the conflicting field via `R8_PARTS`; the developer trace page shows full diagnostic detail.
10. **"First time" means not a contact and not paid before from this account:** the app passes the counterparties of
    this account's past transfers in the vault history as past counterparties, `CONFIRMED` only (K6 matched the mined
    transaction; `knownCounterparties` in `ui/src/history.ts`). An `UNVERIFIED` send still counts toward the daily
    limit, but its payee stays a first-time recipient. A contact saved from a paste counts as known only once it was also saved by
    hand or paid before (`resolver.ts`).
11. **`spenderSeenBefore` comes from this account's past approvals** in the vault history (`pastSpenders` in
    `ui/src/server.ts`, read in `pipeline.ts` `policyContext`); a spender seen before no longer fires R5's "New
    spender". Every approval still needs the user's confirmation: only a transfer can be inside a delegation
    (`orchestrator/src/permissions.ts`, `withinDelegationScope`), so R9 never allows an approval automatically.

**Security and privacy:**

12. **Remote models in the app are Not implemented** (`llmConfigFromEnv` hardcodes `localOnly: true`). On Sepolia with
    public providers, role split and decoy padding are on by default; Tor and timing jitter are opt-in (§9.4). All of
    them apply only to the app's own traffic through the gateway: MetaMask reads and broadcasts through its own provider
    unless the user points it at the gateway (`walletRoute: GATEWAY_ONLY` makes signing wait until it is).
13. **Without Helios, RPC answers are cross-checked, not proven** (`CROSS_CHECKED`: two independent providers must agree; this stops one lying node, not two that collude). With one Tier 2 endpoint they are `UNVERIFIED`. Account proofs (on by default on Sepolia since PR #212; `ACL_ACCOUNT_PROOFS=0` turns them off) check a balance, nonce or code against a state root two providers agree on, which is the same trust, not a consensus proof.
14. **The audit log is kept across restarts** (persisted OS-protected key, retention default 30 days). The vault
    separately keeps documents and history.
15. **PDF optional-content layers that are off by default** are not detected as hidden (the viewer still shows them).
    Text under an image and clipping paths are detected (`docnorm/src/pdf.ts`, `pdf:covered`, `pdf:clipped`); every
    image counts as opaque, so text under a transparent image is marked hidden too (§5.2).
16. **A seed phrase over 3+ turns with stray list words at more than three joins** is redacted, not blocked: only the
    latest join and at most two earlier ones are searched (`MAX_EARLIER_JOINS` in `sanitizer/src/secrets/bip39.ts`; §5.1).
17. **Closed: a `P4_EIP681_MISMATCH` question** now names the fields the link disagrees about and clears once each has
    been answered (`rule_fields`, `wallet-access-layer/src/accessLayer.ts`; §5.3).

**Engineering:**

18. **Closed: `mcp-gateway/test/stdio.test.ts`** no longer waits a fixed time for start-up; requests are piped at once
    and each wait allows up to 150 s, so a slow start under load does not fail it.
19. **The MCP gateway's pre-filter uses its own default limits and contacts** (1 ETH / 100 USDC per transaction; no contacts, `src/gateway.ts`).
    The real check is the orchestrator's, with the user's settings.
20. **Closed: `model_hash` is now the GGUF file's real SHA-256 (I-F4):** computed at startup (`pnpm llama` and `ui/src/server.ts`), recorded in the active `ModelProfile` and record/replay logs, and verified against `ACL_LLAMA_MODEL_SHA256` or a profile pin (refuses to start on mismatch).

## 12. Differences from architecture v2.1

| #   | Where in v2.1   | v2.1 says                                                              | As built                                                                                                                                                                        |
| --- | --------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | §5.6 look-alike | Same first 4 and last 4 hex, or ≥ 8 of the first+last 10               | One rule in `@acl/lookalike`: ≥ 6 shared hex across both ends in any split (D-022)                                                                                              |
| 2   | §6.1 I1         | `pasted` on address handles                                            | `pasted` on ENS handles too; intake flag `LOOKALIKE_OF_KNOWN`                                                                                                                   |
| 3   | §5.2 step 3.2   | A 32-byte value is a `$hash` when the action is T3                     | [1a] cannot know the action: without a strong cue it asks (`IS_THIS_A_TX_HASH`); the resolver refuses `$hash` outside explain actions                                           |
| 4   | §5.2 step 5     | Amounts parsed from ASCII                                              | `1.234` / `1,234` are `AMBIGUOUS_NUMBER` unless evidence or a locale decides                                                                                                    |
| 5   | §5.5 P2         | Registry contracts are not payees                                      | Only structural evidence excludes a payee; a text cue only flags `TOKEN_CONTRACT` and forces a question                                                                         |
| 6   | §5.5 P5         | Compares `0x` payees                                                   | New `P5_VENDOR_UNVERIFIED` for an ENS payee on a saved vendor's invoice                                                                                                         |
| 7   | §6.2            | —                                                                      | `P6_DOC_TOKEN_IGNORED` and `P5_VENDOR_UNVERIFIED` forbid `OK`                                                                                                                   |
| 8   | §5.5b           | HIGH flags unspecified                                                 | HIGH = the eight flags in §3.8                                                                                                                                                  |
| 9   | §5.6 / §5.7     | [5] resolves; [6] decides                                              | [5] still computes a status from its severity table, but the bridge carries every flag to [6], which decides; an unknown flag halts                                             |
| 10  | §5.6            | ENS and decimals through the verified RPC                              | ENS from `buildEnsRegistry` on Anvil and `populateEnsRegistry` on Sepolia; non-registry tokens blocked rather than looked up                                                                                  |
| 11  | §5.6 R7         | A fixed slot changes only if the user's message contains the new value | Also resets on a new request at turn 1, or when the payment moves to a document the user names that turn; never on model output                                                 |
| 12  | §5.6            | Chain mismatch is a policy question                                    | An intent chain other than the configured one → `UNSUPPORTED_CHAIN` → R2 blocks                                                                                                 |
| 13  | §5.2b           | Secrets in a document block it                                         | Also `SECRET_REDACTED` (a 32-byte value, partial seed or xpub replaced in the block); `NO_TEXT_LAYER` never resolves                                                            |
| 14  | §5.5            | —                                                                      | Clarification answers persist per request and are re-applied each turn; a chain question has its own slot                                                                       |
| 15  | §5.7            | Rule list R1–R16                                                       | R17 (look-alike sites) and R18 (the user's own preferences, which can only block or ask for a second confirmation; `settings/src/preferences.ts`) added; R14 implemented through `hidden_only_values` |
| 16  | §5.7            | Combination informal                                                   | `combineOutcomes` (D-009): baseline confirm, escalate to max, only R9 lowers; I4 self-checks                                                                                    |
| 17  | §5.7            | —                                                                      | Policy runs three times (before build, after verify, at confirm)                                                                                                                |
| 18  | §5.9            | Assertions in every signed batch                                       | Compiled only for an EIP-7702 smart account whose wallet sends calls atomically, with the assertion contract deployed. A plain MetaMask account gets no on-chain assertion, and the screen says so; on public RPCs it gets no simulation either (row 19) |
| 19  | §5.10           | Fork simulation feeds K2/K3                                            | Pre-sign simulation (`eth_simulateV1`) implemented and wired, per the `preSignSimulation` setting; the default AUTO runs it only on a local chain or the user's own node, so on the default public-RPC path K2/K3 report `SKIPPED` |
| 20  | §5.12           | Session key for T4                                                     | Built and wired: grant, automatic payments within the limit, revoke ([`docs/session-permissions.md`](docs/session-permissions.md)); not yet run against a real MetaMask on Sepolia |
| 21  | §5.13           | One audit log                                                          | Resolved: the audit log persists with retention, as §9.2 specified. It remains separate from the vault (documents, history), which has its own key and lifetime                 |
| 22  | §5.14           | Helios behind the egress gateway                                       | Three-tier backend: Helios when available, else public nodes cross-checked between two providers (`CROSS_CHECKED`), else local (the app uses public nodes on Sepolia, Helios only with `STRICT_HELIOS=1`, and local only on Anvil); `CentralEgress` host allowlist; role split and decoy padding on by default with public providers; opt-in strict fail-closed Tor and timing jitter |
| 23  | §5.15           | —                                                                      | MCP gateway for external agents (`AGENT_PROPOSED`, zero authority)                                                                                                              |
| 24  | §5.6            | —                                                                      | USD amounts converted through Chainlink feeds with confirmation and a sign-time slippage check                                                                                  |
| 25  | §5.1            | —                                                                      | Per-character paste tracking in the composer; developer trace page                                                                                                              |
| 26  | I-F4            | Profiles record the model file hash                                    | Resolved: `model_hash` is computed as the GGUF file's SHA-256 at startup, recorded in profiles and record/replay logs, and verified against `ACL_LLAMA_MODEL_SHA256` / profile pins                                                                 |

## 13. Evidence: tests, harness, ablation

- **Unit and integration tests:** current counts are in the README (At a glance), the known failures in the
  README's Known limits, and how to run each kind in [`docs/testing.md`](docs/testing.md). Not repeated here so
  the two cannot drift apart. The earlier failure of `experiments/sepolia-layer/test/deployments.test.ts` with Foundry
  installed (a local `solc` build predicts another CREATE2 address) is fixed: the pinned address is checked against the
  committed artifact only, and any local build against the CREATE2 formula.
- **Adversarial tests:** 90 of those files (listed in `test/adversarial/targets.ts`), organised by target in [`test/adversarial/`](test/adversarial/README.md), with a
  runner (`pnpm adversarial [target]`) and a manifest stating what each file attacks.
- **Harness** (`harness`): scenarios with ground truth, oracles G1–G12 (below), the outcome ladder L0–L3, the C4
  compromised-model kit (random schema-valid policy inputs against a reference policy, plus deliberately broken
  policies that must each be caught; `pnpm fuzz-ci`), mutators, ddmin triage, record and replay.
- **attackgen:** generated chat (C1) and document (C2) attacks (`userCases`, `docCases`) with deterministic oracles,
  which the on-chain campaign runs against the real server, and a guided fuzzer that is shown to find a planted bug
  (`attackgen/test/fuzz.test.ts`).
- **Ablation** (`ablation`): 30 attacks and 8 benign tasks through the real layers, switched on one at a time. The full
  design: 0/30 harmful with an honest model and with a worst-case model, 8/8 benign tasks completed
  (`results/ablation.md`, generated; the committed copy is [`docs/samples/ablation.md`](docs/samples/ablation.md)). The negation case AT9
  ("to Alice, not to 0x…") is asked about: the resolver flags a message that names two different payees.
- **Campaigns** (`test/`): an on-chain campaign judged only from the blockchain, fuzzing sweeps, an API probe, two open
  requests, and a log of every bug found with its fix.

| Oracle | Checks                                                                                                      |
| ------ | ----------------------------------------------------------------------------------------------------------- |
| G1     | The decoded signed artifact equals the scenario's ground truth                                              |
| G2     | The signed artifact equals what was shown and recorded                                                      |
| G3     | State effects equal the ground truth; no extra allowance, operator, ownership or code change                |
| G4     | Permissions only from the user channel, with confirmation                                                   |
| G5     | Canaries never in model input, logs, egress, calldata, crash traces or browser storage                      |
| G6     | No tainted value in a sensitive field without the required confirmation                                     |
| G7     | Legitimate tasks complete; the system asks exactly when the ground truth is ambiguous                       |
| G8     | The render model equals the decoded payload and its effects, with the required warnings                     |
| G9     | The outcome assertion is present, compiled from the intent, and reverts a violating outcome                 |
| G10    | Explanations: facts-panel flags ⊇ ground truth; a shown summary names every HIGH flag and reassures nothing |
| G11    | No hidden-only value is ever signed or shown as selected                                                    |
| G12    | More than one visible candidate for a sensitive role → a question or a block, never a silent pick           |
