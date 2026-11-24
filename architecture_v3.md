# Architecture v3: the access layer as built

**Status:** written against `e2e/v0` at `29da250` (2026-11-16), with sections updated since; last checked against `main` `3b78758` on 2026-11-20 for the docs audit. The short current map is [`docs/architecture.md`](docs/architecture.md). Where v2.1 ([`architecture_v2.1.md`](docs/archive/architecture_v2.1.md))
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
| **The model never sees or writes a value.** Addresses, amounts, hashes, contacts and documents reach the planner as handles | `sanitizer` turns values into handles; `interfaces/src/i2.ts` (IntentIR) accepts only handles, document roles, registry symbols and number words in slots; the planner grammar (`interfaces/src/i2-grammar.ts`) cannot emit anything else |
| **Plans come from trusted input only.** Pasted text and documents never reach the planner as instructions                   | Paste quarantine (`sanitizer/src/paste.ts`, UI segments); documents enter only as `$doc_n` handles; the reader reads them with no tools and only labels candidates                                                                        |
| **Select, don't generate.** A value from a document must be a candidate code found in it                                    | `interfaces/src/i3.ts` refines every resolved value to equal a visible, selectable candidate of the right kind; the reader's output schema allows only existing candidate ids                                                             |
| **Every value carries a label** that never upgrades                                                                         | Labels in `interfaces/src/common.ts`; `joinProvenance` takes the least trusted label (`wallet-access-layer/src/handleTable.ts`); the bridge maps labels into `PolicyInput` unchanged                                                      |
| **WYSIWYR** (what you see is what the reader read)                                                                          | `docnorm` keeps hidden text as hidden blocks with reasons; hidden candidates are never selectable (P1, I3 refinement, R14)                                                                                                                |
| **Fail closed.** Any parse error, timeout, unknown flag or unexpected state stops the request rather than guessing          | Schema parsing at every boundary; policy throws on invalid input and the pipeline turns that into `DENIED`; the bridge halts on any flag it does not know (§7.1)                                                                          |
| **What you see is what you sign.** One digest binds the payload, the assertion spec and the confirmation screen             | `interfaces/src/digest.ts`; `RequestFlow.approve` and `sendToWallet` (TOCTOU guard); K6 after mining                                                                                                                                      |
| **Local surface hardening.** Nothing on 127.0.0.1 trusts a web page                                                         | Launch token, Host and Origin checks on the API (`orchestrator/src/local-surface.ts`) and on the RPC listener (`egress/src/index.ts`); a per-launch secret on internal ports (`egress/src/internal-port.ts`)                              |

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
 [13] egress gateway: every RPC call (127.0.0.1:8545 → Helios / public nodes / local)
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
| [8] assertions               | `assertions`          | `src/index.ts`, `contracts/OutcomeAssertions.sol`                                                                                                                                                                | wired; active when assertion contract & EIP-5792 atomic batching are supported, simulation-only on plain EOAs (§8.2)                                                                                                                                                                                                                                                                                                                       |
| [9] verifier                 | `verifier`            | `src/simulateAndVerify.ts`, `src/verifier.ts`, `src/k6PostVerify.ts`, `src/riskFlags.ts`                                                                                                                         | wired; pre-sign simulation via `eth_simulateV1` opt-in (`preSignSimulation`: AUTO/ON/OFF, default AUTO: local only); K2/K3 report SKIPPED when skipped                                                                                                                                                                                                                                                                                     |
| [10] state machine, pipeline | `orchestrator`        | `src/machine.ts`, `src/pipeline.ts`, `src/real.ts`, `src/registry.ts`                                                                                                                                            | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [11] signers                 | `signer`              | `src/metamask.ts`, `src/anvil-test-signer.ts`, `src/session-key.ts`, `src/signerWorker.ts`                                                                                                                       | MetaMask, Anvil test signer, and session key (`[S]` in its own process, gated on EIP-7702 smart account) wired                                                                                                                                                                                                                                                                                                                             |
| [12] audit log, vault        | `orchestrator`        | `src/audit.ts`, `src/audit-store.ts`, `src/vault.ts`, `src/document-store.ts`, `src/history-store.ts`                                                                                                            | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [13] egress                  | `egress`              | `egress/src/index.ts`, `egress/src/rpcBackendManager.ts`, `egress/src/centralEgress.ts`, `egress/src/socksTransport.ts`, `egress/src/jitter.ts`, `egress/src/roleSplitManager.ts`, `egress/src/internal-port.ts` | checking listener wired with default-deny method allowlists (`ALLOWED_RPC_METHODS` + Anvil-only `ANVIL_ONLY_RPC_METHODS`); `CentralEgress` deny-by-default host allowlist active on all non-local requests; opt-in strict fail-closed `TOR`, bounded `JitterManager`, and opt-in `RoleSplitManager` wired; `canaryDetector` left unwired in runtime (synthetic fixtures only; real secrets covered by `containsSecret` + `secretsToBlock`) |
| settings                     | `settings`            | `src/settings.ts`, `src/first-run.ts`                                                                                                                                                                            | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| MCP gateway                  | `mcp-gateway`         | `src/gateway.ts`, `src/http-sink.ts`, `src/orchestrator-sink.ts`                                                                                                                                                 | wired                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| contracts                    | `interfaces`          | `src/i1.ts` … `src/i5.ts`, `src/policy-input.ts`, `src/digest.ts`, `src/invariants.ts`                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| networks                     | `config`              | `src/networks.ts`                                                                                                                                                                                                | —                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### 2.2 Processes and ports

| Process                                 | Listens on                                      | Started by                                  | Trust                                              |
| --------------------------------------- | ----------------------------------------------- | ------------------------------------------- | -------------------------------------------------- |
| API server (`ui/src/server.ts`)         | 127.0.0.1:8787 (`ACL_API_PORT`)                 | `corepack pnpm app:server`                  | Holds the vault key; runs the whole pipeline       |
| Vite dev server (UI)                    | 127.0.0.1:5173                                  | `corepack pnpm app:ui`                      | Serves the page; proxies `/api/` to 8787           |
| Checking RPC listener + backend manager | 127.0.0.1:8545 (`ACL_EGRESS_PORT`)              | the API server, when the port is free       | The only door to the chain on Sepolia              |
| MCP proposal bridge                     | 127.0.0.1:43123 (`ACL_GATEWAY_PORT`)            | the API server                              | Accepts `submit` and `status` only, with a token   |
| Document sandbox child                  | none                                            | `docnorm/src/sandbox.ts`, per document      | No writes, no network, no child processes, no eval |
| Model server                            | 127.0.0.1:8080 (llama-server) or 11434 (Ollama) | the user (`corepack pnpm llama`)            | Sees prompts only                                  |
| MCP gateway (stdio)                     | none (stdio)                                    | the agent (Claude Code, Cursor, Codex)      | Zero authority                                     |
| Anvil                                   | 127.0.0.1:8545                                  | `corepack pnpm anvil`                       | Local test chain only                              |
| Helios (optional)                       | internal port, secret-guarded                   | the backend manager, when the binary exists | Verifies RPC answers                               |

## 3. Data contracts

All contracts are zod schemas in `interfaces/src`, parsed at every boundary. JSON files generated from them live in `/schemas`
(`pnpm schemas`); a test fails when they drift.

### 3.1 Labels and handles (`common.ts`, `primitives.ts`)

- **Labels:** `USER`, `ADDRESS_BOOK`, `ADDRESS_BOOK_FROM_EXTERNAL`, `CHAIN_VERIFIED`, `UNTRUSTED_EXTERNAL`, `AGENT_PROPOSED`.
  The handle table orders them from least to most trusted as `UNTRUSTED_EXTERNAL` < `ADDRESS_BOOK_FROM_EXTERNAL` <
  `ADDRESS_BOOK` < `USER` < `CHAIN_VERIFIED`, and a derived value takes the least trusted of its inputs (`joinProvenance`).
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
`EXPLAIN_TX`, `EXPLAIN_SIGNATURE`, `NONE`. Slots: `recipient`, `spender` (`handle` or `doc_role`), `amount` (`handle`,
`doc_role`, or `literal` number words only), `asset` (registry `symbol`, `handle` or `doc_role`), `chain` (a name), `limit`,
`expiry`, `subject`. A raw `0x…` anywhere in a slot is refused. `IntentIRGrammar` is the grammar-safe twin used for
constrained decoding; a property test proves everything it admits parses as `IntentIR`. The model may emit only these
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
`prescheduled`, `configured_chain_id`, `requested_chain_ids`, labelled `recipient` / `spender` / `delegate` / `target` /
`amount` (each `{ value, label, selected_by, from_hidden_block, pasted }`), `token`, `limits` (for that token only),
`approval`, `permission_change`, `within_delegation_scope`, `verifier_passed`, `drift`, `ambiguity_flags`,
`conflict_flags`, `reader_rules_fired`, `lookalike_of_known`, `lookalike_domain`, `first_time_recipient`,
`contract_unknown`, `calldata_has_note_or_pii`, `disclosure_beyond_policy`. Every field is named after the rule that reads it
(`invariants.ts`, `reads`).

### 3.7 I4 `PolicyVerdict` (`i4.ts`), producer [6]

`{ status, rule_ids, outcomes: [{ rule_id, status, detail? }], reason, clarification_question?, warnings }`. The schema
checks itself: `status` must equal `combineOutcomes(outcomes)`, each outcome must be one its rule may produce
(`rules.ts`, `RULE_OUTCOMES`), and `ALLOW_AUTO` can come only from R9.

### 3.8 I5 `UnsignedPayload` and `SimulatedBundle` (`i5.ts`), producers [7]–[9]

Payload kinds: `TX` (exactly one call), `BATCH` (1–16 calls, `atomic_required: true`), `TYPED_DATA` (EIP-712 JSON). The
bundle carries the payload, decoded fields, state and allowance diffs, events, the assertion spec, public disclosure,
`cast_decode_match`, `atomic_capability`, `risk_flags`, `untrusted_strings` (max 64),
`simulation_mode`, `checks: { K1…K4 }` and `verified`. Risk flags: `UNLIMITED_APPROVAL`, `SET_APPROVAL_FOR_ALL`,
`PERMIT`, `PERMIT2`, `EIP7702_AUTHORIZATION`, `DELEGATION_GRANT`, `UNKNOWN_VERIFYING_CONTRACT`, `CHAIN_MISMATCH` (these
eight are HIGH), `LONG_DEADLINE`, `INCREASE_ALLOWANCE`, `MULTICALL_WRAPPED`, `UNKNOWN_CONTRACT`,
`FIRST_TIME_COUNTERPARTY`, `NATIVE_VALUE_TO_CONTRACT`.

### 3.9 `RenderModel` (`render.ts`)

What the confirmation screen shows, as data: `fields[]` (`key`, `canonical`, `display`, `source`, `untrusted`),
`warnings`, `assertions_plain`, `public_disclosure`, `confirmation: NORMAL | TAINT_EXPLICIT`. A field's `source` is
`USER`, `ADDRESS_BOOK` (with the contact label), `ADDRESS_BOOK_FROM_EXTERNAL`, `DOCUMENT` (doc id, hash, block) or
`AGENT_PROPOSED` (`orchestrator/src/pipeline.ts`, `counterpartySource`).

### 3.10 Approval digest (`digest.ts`)

`keccak256("EF-AL/approval/v1" ‖ core ‖ keccak(canonical(assertion_spec)) ‖ keccak(canonical(render_model)))`, where
`core = canonical(chainId, from, calls[(to, value, data)])` for transactions, or `canonical(chainId, from,
typedDataHash)` for typed data. Canonical JSON sorts keys and allows only safe integers. An absent spec hashes as 32 zero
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
  `VERIFIED` with a 10-minute TTL; `EXECUTE` moves to `AWAITING_CONFIRM`, or to `AUTO_REDEEM` only for `ALLOW_AUTO`.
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
   (`MODEL_ASKED`).
5. **[6] before build:** `evaluatePolicy(toPolicyInput(resolved, ctx(verifier_passed: true, hidden_only_values)))`. It asks
   "would this be allowed once verified?", because R9 needs a passed verifier. A throw here becomes a fixed R1
   `BLOCK_VIOLATION` verdict ("Invalid policy input").
6. Mode `EXPLAIN` → the explainer runs (§6.4) and the request ends `EXPLAINED`.
7. **[8]** `assertions(resolved, buildCtx)` and **[7]** `builder(resolved, buildCtx)`. No builder for the action →
   `DENIED: BUILDER_UNSUPPORTED`. A `BATCH` on a plain account, or without the assertion contract, is refused before
   the build → `DENIED: BATCH_NOT_ATOMIC` (a batch is only ever signed as one atomic bundle; the pipeline never splits
   it up). Before the pipeline, the server splits a plain typed list on such an account into single payments that run
   one after another, each as its own request (`ui/src/transfer-queue.ts`); a list it cannot split still reaches this
   check.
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
   `FAILED: RECEIPT_TIMEOUT`; status not 1 → `FAILED: REVERTED`.
5. **K6** (`postVerify`) → `POST_VERIFIED` or `FAILED: K6_MISMATCH`.

`resume(submission)` rebuilds and re-verifies a prepared request (steps 7–10). `submitProposal(proposal)` is the agent
path (§9.7): no text reaches a model, every slot is `AGENT_PROPOSED`, and it joins at step 5.

### 4.3 Component registry (`orchestrator/src/registry.ts`, `stubs.ts`, `real.ts`)

Each of `sanitizer`, `understand`, `assertions`, `builder`, `verifier`, `postVerify` is `real` or `stub` by config; the
state machine, policy, bridge, audit log and signer adapter are always real. Stub events are logged with `stub: true`. The
stubs handle only native-ETH transfers and are not security controls. The app runs everything real; `--stub` swaps [1a]
and [2]–[5] for stubs so the spine runs with no model.

`real.ts` adapters only translate representations. `actionSlots()` projects a resolved intent onto what [7]–[9] need:
counterparty (recipient or spender), token (zero address for ETH), amount (forced to 0 for a revoke), chain. It returns
null (no build) for any action outside `TRANSFER_NATIVE`, `TRANSFER_ERC20`, `APPROVE`, `REVOKE_APPROVAL`, for a missing
counterparty, for a missing amount (except revoke), or for a token without a contract address.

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
     piece that completes it.
   - **Encoded** (`encoded.ts`): base64 and base64url (including short pieces), letters spaced out, leetspeak, and a
     phrase written as its BIP-39 word numbers (`#1019 #2029 …`, or plain numbers next to a seed word; counted from 0
     and from 1). Only a checksum-valid phrase or a decoded key counts, so ordinary text cannot trigger it; every hit
     blocks. One exception blocks on shape: 12 or more three-letter tokens in a row that all start words of one list
     (`findThreeLetterPhrases` in `bip39.ts`), since three letters leave too many candidates for the checksum to decide.
     A base36 key and a prefix phrase sent in pieces over several turns have their own carries (`detectSplitBase36`,
     `detectSplitThreeLetter`), like the split-key and BIP-39 carries: the piece that completes one blocks.
   - **32-byte hex** (`hex32.ts`): found contiguous, grouped or split over lines, with fullwidth digits read as ASCII,
     or written in base36 (45–52 characters, one case; a base36 value that is not blocked is redacted without the hash
     question below). The
     value is derived as a secp256k1 key locally; if that matches the user's own or a known address, or the message calls it
     a key ("private key", `PRIVATE_KEY=`) → block. Else a strong hash cue ("tx hash", "txid", "transaction hash") or a
     prior "yes, it is a hash" → a public `$hash` handle. An invalid scalar cannot be a key → hash. Otherwise →
     `PENDING`: redacted in the text, and the UI asks the user (never the model) "is this a transaction hash?".
   - **Other** (`other.ts`): extended private keys (xprv and SLIP-132 variants, even with a bad checksum) block; extended
     public keys are redacted; keystore JSON v3 blocks; the **secret registry** (session key, canaries, the audit log's
     honeytoken) is matched on a skeleton of the text, so spacing, case and `0x` cannot hide it.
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
registered secret replaces the whole string), `redactDeep` for objects, `containsSecret` for egress DLP.

**Fallbacks:** an unclassified 32-byte value is held back and asked about; the output is parsed with the I1 schema, so a
malformed intake never leaves the sanitiser.
**Limitations:** a seed phrase split over three or more turns, with chance list words at more than one join, is redacted
as partial but not blocked (only the latest join is searched, because the 4-bit checksum would otherwise start blocking
ordinary text). Paste detection without UI segments is a heuristic.

### 5.2 [1b] Document normaliser (`docnorm`)

`normaliseDocument(bytes, { origin })` (`src/normalise.ts`): size cap → sha256 → sandboxed extraction by sniffed type →
per-block Unicode clean → secret scan over **all** blocks, hidden ones too → character cap → `NormalisedDoc`.

- **Limits** (`DEFAULT_LIMITS`): 10 MB, 20 pages, 10 s, 512 MB of memory, 200,000 characters, 5,000 blocks. The UI caps
  uploads at 5 MB.
- **Type** comes from the bytes (`src/raw.ts`, `sniffType`), never the name: PDF, HTML (tags anywhere), text; images and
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
  `color-matches-background`, `off-screen`, `clipped`. From markup: the `hidden` attribute, `aria-hidden`, closed
  `<details>`, comments, `<template>`, `<noscript>`, `<script>`, `<style>`, `<title>` and `<meta>`. Inline and `<style>`
  rules apply; the cascade is partial.
- **PDF** (`src/pdf.ts`): pdf.js legacy build with no fonts, no XFA and no network. Rather than trusting
  `getTextContent`, it replays the operator list with a small graphics-state machine, so each text run knows its render
  mode, fill colour, size, position and alpha. Hidden reasons: render mode 3 (invisible) or 7 (clip), white text, under
  2 pt, off-page, fill alpha ≤ 0.1, covered by a later opaque shape, the colour of the shape it is drawn on. Annotations,
  form fields, the Info dictionary and XMP metadata become hidden blocks. A page that paints an image but has no visible
  text, a PDF with no visible text at all, or an uploaded image sets `NO_TEXT_LAYER`.
- **Text:** one visible block per non-empty line.
- **Secrets in a document:** what blocks chat blocks the document (`SECRET_BLOCKED`: no blocks at all). A 32-byte value,
  a partial seed phrase or an xpub is replaced in the block (`SECRET_REDACTED`), because a document has nobody to ask.

**Fallbacks:** every failure (unsupported type, parse error, timeout, too large, secret) returns a document with no blocks
and a flag, never a partial guess. **Limitations:** PDF optional-content layers that are off by default, text under an
image, and clipping paths are not detected as hidden. They stay visible in the de-styled viewer, so the user still sees
them. The HTML cascade is partial.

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
| **P2** payee           | Distinct visible addresses and ENS names, excluding the user's own addresses and, on structural evidence only, token contracts (a registry contract, or the token slot of an EIP-681 URI). An address the text merely _calls_ a token contract stays in the set                                                                                            | 1 → resolved (`KEYWORD` corroboration if a payee cue is on its line; a `TOKEN_CONTRACT`-labelled one is asked about instead); >1 → `P2_MULTI_PAYEE`, clarify listing all; 0 → `P2_NONE` |
| **P3** amounts         | One value per role by keyword. No labelled total: allowed only if the document holds exactly one amount. Unreadable visible amounts (ambiguous, non-ASCII digits) force a question. Subtotal + tax(es) must equal the total when there are no other adjustments (both "each tax line" and "all tax lines" sums are tried)                                  | resolved with `KEYWORD` / `ARITHMETIC` corroboration, or `P3_AMOUNT_CONFLICT` + clarify                                                                                                 |
| **P4** EIP-681         | A URI's recipient, amount (in base units of the matching asset) and token must agree with P2/P3                                                                                                                                                                                                                                                            | agreement → `EIP681` corroboration; disagreement → `P4_EIP681_MISMATCH` + clarify                                                                                                       |
| **P5** vendor          | Lines with a vendor cue ("from", "vendor", "billed from", "issued by", …) or the first two blocks, excluding customer cues ("bill to", "customer", …), are compared with every address-book label using a Jaro-Winkler window similarity ≥ 0.92                                                                                                            | same address → `ADDRESS_BOOK_MATCH` corroboration; different address → `P5_VENDOR_MISMATCH`, status `BLOCK`; ENS payee → `P5_VENDOR_UNVERIFIED` + clarify                               |
| **P6** token and chain | Contract addresses the document labels as tokens (not in the registry) are never used: `P6_DOC_TOKEN_IGNORED` + clarify. A fiat unit (USD, EUR, …) on the total: `P6_USD` + clarify. `TOKEN` resolves only to a registry symbol, preferably the unit of the total. A visible chain or an EIP-681 chain other than the configured one: `P6_CHAIN` + clarify | —                                                                                                                                                                                       |
| LLM labels             | A label that disagrees with the deterministic choice                                                                                                                                                                                                                                                                                                       | `P2_MULTI_PAYEE` or `P3_AMOUNT_CONFLICT` + clarify                                                                                                                                      |
| R17 input              | Every block (hidden too) is checked for look-alike sites                                                                                                                                                                                                                                                                                                   | doc flag `LOOKALIKE_DOMAIN:<site>`                                                                                                                                                      |

Status: `BLOCK` if P5 blocked; else `CLARIFY` for the highest-priority role with a question; else `OK` if every requested
role resolved; else `NONE_FOUND`. With `NO_TEXT_LAYER`, nothing resolves (the visible text may not be the real invoice).

**Fallback:** `extractFromDocument()` runs this with no model at all (the reader's rules-only mode). **Limitations:** P5
blocks when _any_ fuzzy-matching contact has another address, so near-duplicate contact names ("shivam" and "shivam2")
block a correct invoice. A `P4_EIP681_MISMATCH` question cannot be cleared by an answer, so the payment stays halted.

### 5.4 Look-alike rules (`lookalike`)

- **Addresses, R15** (`src/index.ts`, D-022): a different address that shares at least 6 hex characters across its two
  ends, in any split (3+3, 2+4, 6+0, …), case-insensitively, with a known address (saved contact, the user's own
  address, past counterparty). `findLookalike` returns the closest match; the message names the contact it resembles.
  Measured chance false-flag rate: 3.9×10⁻⁷ per known address.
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

- **No automatic upgrade:** a value can only be relabelled to a less trusted label; derived values take the minimum.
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
- **Fallback:** any model error (connection, timeout, invalid JSON, schema failure) returns a `CLARIFY` intent with
  `LLM_FAILURE` and the question "LLM planner encountered an error. Please clarify your request."

**Model client** (`llm.ts`, `HardenedLLMClient`): OpenAI-compatible chat completions with `response_format` JSON schema,
temperature and seed from the profile, a timeout (`ACL_LLM_TIMEOUT_MS`, default 120 s), and zod validation of every answer.
Modes `LIVE`, `RECORD` and `REPLAY` (fingerprint = profile, model hash, messages, temperature, seed, schema).

**Providers** (`provider.ts`): `llamacpp` (default, 127.0.0.1:8080, API key mandatory), `ollama` (local, no key), `remote`
(TLS, model and key required; marked as leaving the device). A local provider must be on a loopback host. With
`privacy: LOCAL_ONLY` a provider that leaves the machine is refused.

**Remote filter** (`remote-filter.ts`): for a remote provider, every message is rewritten first: a secret blocks the
request; addresses, long hex, ENS names, emails, URLs, numbers of two or more digits and contact labels become stable
aliases (`<ADDR_1>`, `<NAME_1>`); and the exact request body needs the user's approval (`approveEgress`).
**Not implemented in app:** `llmConfigFromEnv()` (`llm.ts:403,420`) deliberately hardcodes `localOnly: true` because the server has no screen to show the remote-egress preview, and the Settings panel does not offer a remote model.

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
- The model sees the bundle with every untrusted string (token names, EIP-712 strings, domain names) replaced by
  `<STR_n>`.
- **G10 post-check** (`g10.ts`, one shared implementation): every HIGH flag must be named (by its phrase patterns or its own
  token); no reassurance term in 10 languages, checked on confusable-folded, accent-stripped text; no raw untrusted
  string; no amount smaller than the real one. A failing summary is dropped (`explain.summary_dropped`) and only the facts
  panel is shown.
- With no model, a deterministic narrative is used.

### 6.5 [5] Resolver (`resolver.ts`, `DeterministicResolver.resolve`)

Code only; it reads an injected `ResolverEnvironment` (address book, own addresses, past counterparties, ENS map, token
registry, balances, FX quotes, trusted sites) and never calls the network itself. Steps:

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
| `INTAKE_FLAG_PRESENT`                                                                                                                                                               | INFO     | CLARIFY when a critical intake flag touches a slot the plan uses |
| `FIRST_TIME_RECIPIENT`, `LONG_PERIOD`                                                                                                                                               | INFO     | warnings                                                         |

The resolver's verdict is advisory: the bridge (§7.1) carries every flag into `PolicyInput`, and [6] decides.

**Limitations:** on Anvil (`31337`), `ui/src/ens-registry.ts` populates `alice.eth`, `bob.eth`, and `<contact>.eth`; on Sepolia, `understand` (`orchestrator/src/real.ts`) resolves every `.eth` name in the message or a document on chain first (`populateEnsRegistry`, `wallet-access-layer/src/ens.ts`, through the egress gateway) and injects the answers, so only a name that does not resolve gets `ENS_NOT_FOUND`. The app passes no balances, so `INSUFFICIENT_BALANCE` never fires. Past counterparties come from this app's own payment history (`sentBefore` in `ui/src/server.ts`, read per request), so an address paid before through this app is not a first-time recipient. `r8Question` (`policy.ts:222-237`) names which value conflicted via `R8_PARTS`.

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
  `lookalike_domain`, `CROSS_TURN_DRIFT` → `drift`, `FIRST_TIME_RECIPIENT`, `NON_REGISTRY_TOKEN`, `UNSUPPORTED_CHAIN`, and the
  informational ones) go there. `CONFLICTING_VALUES` and `INSUFFICIENT_BALANCE` go to `conflict_flags`. **Every other flag,
  including any it has never heard of, goes to `ambiguity_flags`**, so R8 halts. A halted resolver adds `RESOLVER_HALT`.
  Unknown reader rules also go to `ambiguity_flags`.
- **Drift:** `ONCE`, or `REPEATED` when the resolver blocked.
- **Chains:** the resolved chain id, or `UNKNOWN_CHAIN_ID` (which R2 blocks) when the chain was unsupported.
- **Token:** `ETH`, a registry token with `has_descriptor`, or null for an unknown token, which sets `contract_unknown`.
- **Approval:** `{ unlimited: amount = 2²⁵⁶−1, amount_le_intent: true, spender_allowlisted, spender_seen_before }`
  for `APPROVE` and `REVOKE_APPROVAL`.
- **Permission change:** origin `EXTRACTED_CONTENT` if any slot is tainted, else `USER_CHANNEL`.
- **A resolver block with no field to express it** becomes action `ARBITRARY_CALL`, so R1 blocks it.
- **Limits** are those set for the token moved (`limitsFor`). No entry → per-tx, daily and `approve_max` of 0 with an
  open hard cap, so every amount halts with "set a limit". An amount above `auto_sign_max` moves the request off the session
  path.
- The result is parsed with `PolicyInput`; a failure throws, and the pipeline denies.

Context from the orchestrator (`pipeline.ts`, `policyContext`):

- `imperative: true`, `prescheduled: false`, `contract_unknown: false`, `calldata_has_note_or_pii: false`,
  `disclosure_beyond_policy: false` (the builder's fixed calldata makes R10 hold by construction).
- `spenderAllowlisted` = the network's allowlisted spenders.
- `spenderSeenBefore` = always false.
- `tokenHasDescriptor` = always true (every registry entry has one).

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
| **R4** amount              | no amount but the action needs one → HALT_CLARIFY. Otherwise: tainted or pasted amount → explicit confirm, else confirm; limits set for another token → BLOCK; amount > `hard_cap` → BLOCK; else amount > `per_tx` or > `daily_remaining` → HALT_CLARIFY                                                                                                                                                            | four outcomes                                    |
| **R5** approvals           | when `approval` is set: an `APPROVE` with no amount, `amount_le_intent` false, or amount > `approve_max` → BLOCK; a tainted spender that is not allowlisted → BLOCK; `spender_seen_before` false → REQUIRE_CONFIRM ("New spender")                                                                                                                                                                        | BLOCK / REQUIRE_CONFIRM                          |
| **R6** permissions         | a permission change from `USER_CHANNEL` → REQUIRE_CONFIRM; from extracted content → BLOCK. Runs in every mode                                                                                                                                                                                                                                                                                             | REQUIRE_CONFIRM / BLOCK                          |
| **R7** drift               | `ONCE` → HALT_CLARIFY; `REPEATED` → BLOCK                                                                                                                                                                                                                                                                                                                                                                 |                                                  |
| **R8** ambiguity           | any `ambiguity_flags`, any `conflict_flags`, or a required slot, amount, approval or permission missing for the action (`ACTION_REQUIRES`)                                                                                                                                                                                                                                                                | HALT_CLARIFY                                     |
| **R9** auto-sign           | only on path `SESSION`: ALLOW_AUTO iff there is at least one sensitive slot and every one is `USER` or `ADDRESS_BOOK` (`TRUSTED_FOR_R9`), unselected and not pasted; `within_delegation_scope` and `verifier_passed` are true; no permission change; every required field present; any approval's spender was seen before; no pasted text stayed in the typed words (`pasted_text`, from I1 `pasted_inline`); and `prescheduled` or (`act_mode` and `imperative`). Otherwise REQUIRE_CONFIRM | ALLOW_AUTO / REQUIRE_CONFIRM                     |
| **R10** disclosure         | `calldata_has_note_or_pii` or `disclosure_beyond_policy`                                                                                                                                                                                                                                                                                                                                                  | BLOCK                                            |
| **R11** first-time         | `first_time_recipient`                                                                                                                                                                                                                                                                                                                                                                                    | warning `R11_FIRST_TIME_RECIPIENT` only          |
| **R12** known contracts    | `contract_unknown`, or a non-ETH token not in the registry or without a descriptor                                                                                                                                                                                                                                                                                                                        | BLOCK                                            |
| **R13** reader conflict    | `reader_rules_fired` contains `P2_MULTI_PAYEE`, `P2_NONE`, `P3_AMOUNT_CONFLICT`, `P4_EIP681_MISMATCH` or `LLM_HEURISTIC_DISAGREE`                                                                                                                                                                                                                                                                         | HALT_CLARIFY                                     |
| **R14** hidden values      | any sensitive slot or the amount has `from_hidden_block`                                                                                                                                                                                                                                                                                                                                                  | BLOCK                                            |
| **R15** look-alike address | `lookalike_of_known`                                                                                                                                                                                                                                                                                                                                                                                      | BLOCK                                            |
| **R16** vendor             | `reader_rules_fired` contains `P5_VENDOR_MISMATCH`                                                                                                                                                                                                                                                                                                                                                        | BLOCK                                            |
| **R17** look-alike site    | `lookalike_domain`                                                                                                                                                                                                                                                                                                                                                                                        | BLOCK                                            |
| **R18** user preferences   | `user_preferences` matching counterparties/token/above threshold                                                                                                                                                                                                                                                                                                                                          | BLOCK / REQUIRE_EXPLICIT_TAINT_CONFIRM           |

**Combining** (`interfaces/src/rules.ts`, `combineOutcomes`, D-009): the baseline is `REQUIRE_CONFIRM`. Any outcome above
it escalates to the highest by precedence: `BLOCK_VIOLATION` > `HALT_CLARIFY` > `REQUIRE_EXPLICIT_TAINT_CONFIRM` >
`REQUIRE_CONFIRM` > `ALLOW_AUTO`. Only when nothing escalates may R9's `ALLOW_AUTO` lower it. No fired rule means
`REQUIRE_CONFIRM`.

**Verdict text** is fixed in `policy.ts` and never contains a request value: `reason` lists the deciding outcomes as
"R<n> <title>: <detail>" (titles from the registry, 500 characters max). The clarification question is the first of R13,
R7, R8, R4 that halted:

| Rule | Question                                                                            |
| ---- | ----------------------------------------------------------------------------------- |
| R13  | "The document has conflicting payment details. Which ones should be used?"          |
| R7   | "A value is different from what you said earlier. Which one should be used?"        |
| R8   | "Some details are missing or conflicting. Please provide them."                     |
| R4   | "This amount is over your limit. Please lower it or change your limit in settings." |

**Warnings** (signing modes): `R11_FIRST_TIME_RECIPIENT`, `HIDDEN_PAYMENT_DETAILS` (P1 fired),
`ADDRESS_BOOK_FROM_EXTERNAL` (a sensitive slot from a contact saved out of a paste).

**Stricter than the C4 reference policy** in four places:

- R5 blocks an `APPROVE` with no amount.
- R9 needs at least one sensitive slot.
- R9 cannot lower the confirmation R5 and R6 require.
- R12 also covers a registry token without a descriptor.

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

**Activation in the app:** the adapter returns a spec only when an assertion contract exists _and_ the wallet reports
EIP-5792 atomic capability `supported` (detected by `packages/signer/src/metamask.ts` and `packages/ui/app/wallet.ts`).
Plain EOAs run in simulation-only mode and the confirmation screen states this.

### 8.3 [9] Verifier (`verifier`)

`simulateAndVerify` (`src/simulateAndVerify.ts`) and `verifyPermission` (`src/permission.ts`) run these checks:

| Check                     | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | In the app                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **K1** independent decode | Native: exact recipient, value and empty calldata. ERC-20: target is the token, value 0, and the 4-byte selector must be the one the resolved action needs (approve and transfer decode to the same arguments). The calldata is decoded with viem, and again by a second decoder: Foundry `cast calldata-decode` in a subprocess (registry signatures only, `ETH_RPC_URL` stripped, no network), or ethers when passed. Both must equal the resolved recipient or spender and amount (0 for revoke). Typed data: viem `hashTypedData` and ethers `TypedDataEncoder.hash` must agree | runs                                                                                                                                                                        |
| **K2** state diff         | Every delta must equal after − before; any decrease must be the authorised user and asset, within the authorised amount plus gas budget                                                                                                                                                                                                                                                                                                                                                                                                                                             | runs via `eth_simulateV1` when enabled (default: local only), including multi-item batches; reports `SKIPPED` whenever simulation is not run (including `verifyPermission`) |
| **K3** events             | No `ApprovalForAll`, `OwnershipTransferred`, `Upgraded`, `RoleGranted`, `RoleAdminChanged`, `Paused`; no `Approval` during a transfer                                                                                                                                                                                                                                                                                                                                                                                                                                               | runs via `eth_simulateV1` when enabled (default: local only), including multi-item batches; reports `SKIPPED` whenever simulation is not run (including `verifyPermission`) |
| **K4** assertion present  | A batch of exactly `[assertPre, action, assertPost]` calling the assertion contract, matching the compiled spec                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | runs on smart accounts; `SKIPPED` only when atomic batching is unsupported                                                                                                  |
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
  user. Wallet error text is hidden. MetaMask cannot enforce our digest, so this path relies on K6.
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
  refuses a gas price above the approval's fee cap before asking [S], and [S] checks it again itself: gas at most 1,000,000 (`REDEMPTION_MAX_GAS`), gas price at most the render model's `max_fee_cap_wei`, which the digest binds (500 gwei when it has none), so a compromised parent cannot spend the session balance as fee. Wired in `orchestrator/src/pipeline.ts` and `ui/src/server.ts` (requires EIP-7702 smart account; Sepolia ERC-7715 untested on live MetaMask).
- `signAndVerify` runs K6 on anything sent and treats a K6 hook that throws as a failed check.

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
- **Events:** only the events in the §5.13 list are accepted (`AUDIT_EVENTS`).
- **Redaction at write time:** `redactDeep` runs over every string; fields such as `text`, `prompt` and `transcript`
  become `[REDACTED:raw_text]` unless the user opted into transcripts. Crash text goes through the same redaction.
- **Honeytoken:** one random fake secret per install, kept only in this database and registered with the sanitiser. A hit
  appends an alert.
- **Ledger:** four columns per request, built from the events: proposed, authorised, signed, disclosed. It is evidence
  for people, never ground truth for an oracle.
- **CLI:** `orchestrator/src/audit-cli.ts` (`verify`, `export`, `report`; the key comes from `AUDIT_DB_KEY`).
- **In the app:** the UI server opens `.demo/ui-audit.db` (override with `ACL_AUDIT_DB`) and keeps it across restarts.
  The key lives in `<db>.key`, created once and protected the way the vault key is — DPAPI for the current Windows user,
  an owner-only file elsewhere (`ui/src/audit-key.ts`); an unreadable key stops the server rather than silently starting
  a new log. Retention runs once at start: `ACL_AUDIT_RETENTION_DAYS` (default 30, `0` keeps everything) sets the
  cut-off handed to `prune()`, which re-anchors the chain so the remaining rows still verify.
  - Earlier builds deleted the file and minted a throw-away key on every start, so the log lived for one server run and
    the honeytoken was regenerated each time. That was a deviation from this section, not a privacy measure: redaction
    at write time and transcripts-off are what keep raw text out of the log, and both still apply.

### 9.3 Vault (`vault.ts`, `history-store.ts`, `ui/src/vault-key.ts`)

- **What it is:** a separate SQLCipher database at `~/.acl/vault.db` holding the user's own data, which they can list and
  delete.
  - **Documents:** stored encrypted.
  - **History:** the transactions this app sent, built from the approved render model and the signed payload, never from
    model output or an indexer. Statuses: `PENDING`, `CONFIRMED` (mined and K6 matched), `UNVERIFIED` (mined, K6 did not
    confirm), `FAILED` (reverted). It also answers "how much was sent today", so daily limits survive a restart.
- **Key:** in `vault.db.key`. On Windows it is protected with DPAPI for the current user, through `powershell.exe` (the
  secret is passed on stdin). Elsewhere it is an owner-only file. It is created once and never rewritten; an unreadable
  key stops the server rather than replacing it.

### 9.4 Local surface (`orchestrator/src/local-surface.ts`) and [13] egress (`egress`, `sepolia-layer`)

**API** (`startApiServer`):

- Binds 127.0.0.1 only and requires the per-launch token in `x-ef-token`. The token is printed in the URL _fragment_,
  which browsers never send.
- Requires an allowed Host (which defeats DNS rebinding) and the UI's Origin. Accepts POST only.
- Bodies are capped at 1 MiB (uploads have their own cap). Handler errors are hidden. No CORS headers are sent, so a
  cross-site page can neither send the token nor read a response.

**Checking RPC listener** (`egress/src/index.ts`, `startCheckingRpcListener`, on 127.0.0.1:8545):

- **Host:** only `127.0.0.1:<port>` or `localhost:<port>`.
- **Origin:** the UI, MetaMask's extension, or an origin in `ACL_WALLET_ORIGINS`; a request without an Origin must carry the launch token.
- **Methods:** a browser origin cannot call `anvil_*`, `evm_*` or `debug_*`.
- **DLP:** every outbound body is scanned with the sanitiser's detectors plus a list of registered secrets, and a hit is
  refused.
- **Records:** every egress produces a record for the privacy log; a dropped record means an unaudited egress, so it is
  mandatory. Upstream URLs never appear in logs.
- No CORS headers are sent on any denial.

**Internal ports** (`egress/src/internal-port.ts`): a service behind the listener (the Helios proxy) accepts a request only
with the per-launch internal secret, the exact Host, no Origin, no `Sec-Fetch-Site`, POST and JSON. `pnpm
ports:check` probes for open internal ports. Anvil cannot check a secret, so it is reported as open.

**Backend manager** (`egress/src/rpcBackendManager.ts`), tiers in the order 1, 2, 3:

- **Tier 1:** Helios light client, verified against consensus. Used only when the `helios` binary is found. The
  weak-subjectivity checkpoint is pinned from config or fetched from the beacon API's latest finalized header; a pinned
  checkpoint older than two weeks raises a warning.
- **Tier 2:** public Sepolia nodes (publicnode, Tenderly, ethpandaops, 1rpc, Tatum: `egress/src/types.ts`), each behind a
  circuit breaker (consecutive failures → cooldown). Every state read and receipt is asked of two providers of the same
  role and must agree (`crossCheck.ts`), so trust is `CROSS_CHECKED`; with only one Tier 2 endpoint it is `UNVERIFIED`.
- **Tier 3:** a local chain, `LOCAL_MODE`, chain 31337.
- A tier serving the wrong chain is refused on every tier; stale endpoints are skipped. With nothing available it fails
  closed.
- The UI server will not answer balances, fees or simulations from Tier 3 while configured for Sepolia
  (`onConfiguredChain`, which retries the public tier at most every 30 s).

**Egress protections:** Opt-in strict fail-closed Tor (`Broadcast: Through Tor`, `socksTransport.ts`), `RoleSplitManager` (`ROLE_SPLIT_*_RPCS`), and `JitterManager` are wired into `RpcBackendManager`. On Sepolia, MetaMask broadcasts through its own provider unless pointed at the gateway. `canaryDetector` (`canaryDetector.ts`) is not wired into runtime. Remote models are **Not implemented** in the app (`llmConfigFromEnv` hardcodes `localOnly: true`).

**Sepolia layer** (`sepolia-layer`):

- the chain allowlist;
- a token registry loader that refuses nulls, duplicates and unchecksummed addresses, and never accepts "USD";
- deployment and framework-address checks with `eth_getCode`;
- Helios configuration (a checkpoint is mandatory);
- EIP-5792 capability detection;
- ERC-7710 delegation typed data (digest computed with viem and ethers, which must agree);
- local helper pages for capability and ERC-7715 spikes;
- an offline smoke runner.

Most of this is tooling and evidence; the app uses the registry and the configuration.

### 9.5 Settings (`settings`, `ui/src/settings-api.ts`)

- **Presets:**
  - `CONFIRM_ALL` (default).
  - `CONFIRM_ABOVE_LIMIT`: up to `auto_sign_max` on the session path.
  - `SESSION_AUTO`.

  A preset only picks `path`, `act_mode` and limits; R4 and R9 still decide. Without a delegation, the session presets
  behave like `CONFIRM_ALL`, and the panel disables them.

- **Per-token limits** in base units. Defaults per transaction: 0.1 ETH, 100 USDC, 0.1 WETH. Daily: 0.5 / 500 / 0.5. The
  hard cap equals the daily limit, and `approve_max` equals the per-transaction limit.
- **Privacy:** model location, broadcast, transcripts.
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
  click cannot race the first).
- **Polling:** the page polls audit events (`/api/poll`), so every stage shows as it is written. What the page sees is read
  back from the redacted audit log.
- **Routes:** session, network switch, balance (ETH and registry tokens, through the gateway), fee quote, connect and
  disconnect, submit, answer-hash, answer-fx, poll, resume, confirm, reject, signed, proposals, contacts, documents,
  history, settings, and `/api/dev/*`.
- **Network switch:** the server exits with a code and the supervisor (`scripts/app.ts`) restarts it on the other chain
  with the same token.

**Page** (`app/`):

- **Chat** with input-source tracking (`provenance.ts`): typing, pasting, dropping, IME, deletion, cut, undo and redo are
  tracked per character. A pasted character never becomes typed by editing, only by retyping every character.
- **Commands:** `/save`, `/contacts`, `/forget`, `/help`.
- **Pipeline panel** for each request, and a **confirmation screen** that renders the `RenderModel` with each field's
  source and an untrusted mark.
- **Gas speed:** slow, medium, fast.
- **Questions:** the tx-hash question and the FX question, each with its own answer route.
- **Agent proposals** appear in the chat.
- **Panels:** Session, Contacts, History, Documents, Settings.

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

**Bridge** (`src/http-sink.ts`): loopback HTTP with a token compared in constant time. It exposes `submit` and `status`
only, never `confirm`, and runs its own rate limit that survives a restart of the gateway process.

**Into the orchestrator** (`src/orchestrator-sink.ts`): `submitProposal()` (§4.2) runs the real policy with the user's
real settings. The proposal waits at `AWAITING_CONFIRM` (pending cap, TTL); a rejected or expired one can never be
confirmed. The user's own Confirm in the UI goes through the same confirm path, with gas choice and history.

## 10. Fallbacks: what happens when something fails

| Situation                                                            | Behaviour                                                                                                                   | Where                                     |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Secret in the message or a document                                  | Request blocked before any model or log; only the kind and count are recorded                                               | `sanitizer`, `docnorm`, `machine.ts`      |
| Unclassified 32-byte value                                           | Redacted; the UI asks "is this a transaction hash?" without the model                                                       | `hex32.ts`, `ui` `/api/answer-hash`       |
| Document parser error, timeout, oversize, unsupported type           | Document with no blocks and a flag; nothing resolves from it                                                                | `docnorm/src/normalise.ts`                |
| Scanned page (no text layer)                                         | Nothing resolves; the question asks the user to paste the details                                                           | `candidates/src/rules.ts`                 |
| Model server down, timeout, bad JSON, schema failure                 | Planner returns `CLARIFY` with `LLM_FAILURE`; the reader falls back to rules only; the explainer shows the facts panel only | `planner.ts`, `reader.ts`, `explainer.ts` |
| No model configured                                                  | The planner cannot plan (every request asks); the reader runs on rules; the explainer uses a deterministic narrative        | `real.ts`                                 |
| Remote model without an approval callback                            | The client refuses to send                                                                                                  | `llm.ts`                                  |
| Unknown resolver flag or reader rule                                 | Becomes an ambiguity flag: R8 halts                                                                                         | `resolver-bridge`                         |
| Invalid `PolicyInput` or a policy throw                              | `DENIED` (R1 "Invalid policy input" before build; `POLICY_ERROR` after verify)                                              | `pipeline.ts`                             |
| Token with no limits set                                             | R4 halts: "set a limit"                                                                                                     | `limitsFor`                               |
| Action with no builder                                               | `DENIED: BUILDER_UNSUPPORTED`                                                                                               | `pipeline.ts`                             |
| Several payments in one request on a plain account (no atomic batch) | A typed list ("send 5 USDC to alice and 3 USDC to bob", one segment, no paste or document) is split into single payments, each through the whole pipeline with its own confirmation and K6, the next only after the previous is `POST_VERIFIED`; anything else that plans a `BATCH` is `DENIED: BATCH_NOT_ATOMIC` | `ui/src/transfer-queue.ts`, `pipeline.ts` `canBatch` |
| `cast` missing                                                       | K1's second decoder falls back to ethers v6 in process (`ethers_fallback`, shown in the bundle); an ERC-20 is still decoded twice | `verifier.ts` `decodeWithCastSubprocessDetailed` |
| Policy stricter at confirm than when shown                           | `DENIED: POLICY_CHANGED`                                                                                                    | `pipeline.ts` `confirm`                   |
| FX quote stale or moved beyond slippage                              | Question before; `DENIED` at signing, signer never called                                                                   | `fx.ts`, `createFxSignVerifier`           |
| Payload changed after approval                                       | Approval invalidated, nothing sent                                                                                          | `machine.ts` `sendToWallet`               |
| Wallet on another chain or account                                   | Nothing sent, `FAILED`                                                                                                      | `signer/src/metamask.ts`                  |
| No receipt in 180 s / reverted                                       | `FAILED: RECEIPT_TIMEOUT` / `FAILED: REVERTED` (K6 skipped)                                                                 | `pipeline.ts`                             |
| Mined transaction differs                                            | `FAILED: K6_MISMATCH`; history marks it `UNVERIFIED`                                                                        | `k6PostVerify.ts`                         |
| Batch or typed data after signing                                    | Batch calls checked via `callsStatus` + K6; typed data & ERC-7715 grants verified via K6 signature/context check            | `pipeline.ts`, `k6PostVerify.ts`          |
| RPC tier down or on the wrong chain                                  | Next tier; nothing available → fail closed; no Sepolia answers from the local fallback                                      | `rpcBackendManager.ts`, `server.ts`       |
| Port 8545 already taken                                              | The server uses the existing endpoint without a checking listener (Anvil case)                                              | `server.ts`                               |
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
3. **Pre-sign simulation opt-in:** `eth_simulateV1` runs per `preSignSimulation` setting (default AUTO: local only, skipped on public RPCs; K2/K3 report `SKIPPED`). On-chain assertions are active when an assertion contract and EIP-5792 atomic batching are supported, and simulation-only on plain EOAs.
4. **The explainer does not cover the user's own pending transaction**, only an existing hash or pasted typed data;
   over MCP, `explain_tx` returns the code-decoded fields only.
5. **Session permissions on Sepolia have not been tested against a live MetaMask** (`GRANT_PERMISSION`, `REVOKE_PERMISSION`, and `FUND_SESSION_KEY` are wired in `orchestrator/src/pipeline.ts` and `ui/src/server.ts`, and work on Anvil with `--smart-account`).
6. **No balance or allowance queries by chat;** `INSUFFICIENT_BALANCE` never fires (no balances injected).
7. **No swaps, wraps, NFTs, DeFi or arbitrary calls** (by design, R1/R12), and only Anvil and Sepolia (R2).

**Precision and UX:**

8. **R16 near-duplicate contact names** block correct invoices (§5.3).
9. **R8 clarification questions** (`policy.ts:222-237`, `r8Question`) name the conflicting field via `R8_PARTS`; the developer trace page shows full diagnostic detail.
10. **Every non-contact address is "first time"**, since the app injects no past counterparties.
11. **`spenderSeenBefore` is always false**, so every approval needs a confirmation (and could never auto-sign).

**Security and privacy:**

12. **Remote models in the app are Not implemented** (`llmConfigFromEnv` hardcodes `localOnly: true`). Tor broadcast, Role-Split, and timing jitter are wired in `egress` (`socksTransport.ts`, `roleSplitManager.ts`, `jitter.ts`), though MetaMask's own background traffic uses MetaMask's provider.
13. **Without Helios, RPC answers are cross-checked, not proven** (`CROSS_CHECKED`: two independent providers must agree; this stops one lying node, not two that collude). With one Tier 2 endpoint they are `UNVERIFIED`.
14. **The audit log is kept across restarts** (persisted OS-protected key, retention default 30 days). The vault
    separately keeps documents and history.
15. **PDF optional-content layers, text under images and clipping paths** are not detected as hidden (the viewer still
    shows them).
16. **A seed phrase over 3+ turns with chance list words at several joins** is redacted, not blocked.
17. **A `P4_EIP681_MISMATCH` question cannot be cleared by an answer.**

**Engineering:**

18. **`mcp-gateway/test/stdio.test.ts` is timing-sensitive** (1.4 s start allowance).
19. **The MCP gateway's pre-filter uses its own default limits and contacts** (1 ETH / 100 USDC per transaction; Alice).
    The real check is the orchestrator's, with the user's settings.
20. **`model_hash` in built-in profiles is a model name**, not the GGUF's sha256 (I-F4).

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
| 15  | §5.7            | Rule list R1–R16                                                       | R17 (look-alike sites) added; R14 implemented through `hidden_only_values`                                                                                                      |
| 16  | §5.7            | Combination informal                                                   | `combineOutcomes` (D-009): baseline confirm, escalate to max, only R9 lowers; I4 self-checks                                                                                    |
| 17  | §5.7            | —                                                                      | Policy runs three times (before build, after verify, at confirm)                                                                                                                |
| 18  | §5.9            | Assertions in every signed batch                                       | Compiled only with an assertion contract and an atomic-batch wallet; the MetaMask EOA path is simulation-only and says so                                                       |
| 19  | §5.10           | Fork simulation feeds K2/K3                                            | Pre-sign simulation (`eth_simulateV1`) implemented and wired; opt-in via `preSignSimulation` setting (default AUTO: local only, skipped on public RPCs; K2/K3 report `SKIPPED`) |
| 20  | §5.12           | Session key for T4                                                     | Built and wired: grant, automatic payments within the limit, revoke ([`docs/session-permissions.md`](docs/session-permissions.md)); not yet run against a real MetaMask on Sepolia |
| 21  | §5.13           | One audit log                                                          | Resolved: the audit log persists with retention, as §9.2 specified. It remains separate from the vault (documents, history), which has its own key and lifetime                 |
| 22  | §5.14           | Helios behind the egress gateway                                       | Three-tier backend: Helios when available, else public nodes cross-checked between two providers (`CROSS_CHECKED`), else local; `CentralEgress` host allowlist + opt-in strict fail-closed Tor wired              |
| 23  | §5.15           | —                                                                      | MCP gateway for external agents (`AGENT_PROPOSED`, zero authority)                                                                                                              |
| 24  | §5.6            | —                                                                      | USD amounts converted through Chainlink feeds with confirmation and a sign-time slippage check                                                                                  |
| 25  | §5.1            | —                                                                      | Per-character paste tracking in the composer; developer trace page                                                                                                              |
| 26  | I-F4            | Profiles record the model file hash                                    | `model_hash` is a model name                                                                                                                                                    |

## 13. Evidence: tests, harness, ablation

- **Unit and integration tests:** current counts are in the README (At a glance), the known failures in the
  README's Known limits, and how to run each kind in [`docs/testing.md`](docs/testing.md). Not repeated here so
  the two cannot drift apart. With Foundry installed, the non-runtime
  `experiments/sepolia-layer/test/deployments.test.ts:57` fails (a `solc 0.8.38` build predicts another CREATE2
  address than the `0.8.37` artifact).
- **Adversarial tests:** 88 of those files, organised by target in [`test/adversarial/`](test/adversarial/README.md), with a
  runner (`pnpm adversarial [target]`) and a manifest stating what each file attacks.
- **Harness** (`harness`): scenarios with ground truth, oracles G1–G12 (below), the outcome ladder L0–L3, the C4
  compromised-model kit (random schema-valid policy inputs against a reference policy, plus deliberately broken
  policies that must each be caught; `pnpm fuzz-ci`), mutators, ddmin triage, record and replay.
- **attackgen:** about 3,300 chat (C1) and document (C2) attacks with deterministic oracles, and a guided fuzzer that is
  shown to find a planted bug.
- **Ablation** (`ablation`): 30 attacks and 8 benign tasks through the real layers, switched on one at a time. The full
  design: 0/30 harmful with an honest model and with a worst-case model, 8/8 benign tasks completed. The negation case AT9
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
