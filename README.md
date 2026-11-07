# MP2: user-controlled AI access layer for Ethereum wallets

Inter IIT Tech Meet 15.0, Ethereum Foundation problem statement.

The design baseline is [`architecture_v2.1.md`](architecture_v2.1.md) (v2 plus the amendments M1–M10 in its §0.2).
The older [`architecture_v2.md`](architecture_v2.md) is kept for history; section numbers below refer to v2.1.

## Status at a glance

- **Built in this repo:** 8 of the 16 runtime components in v2.1 §4.1. These are the whole intake and understanding
  side, from the user's text and documents to a resolved intent:

  | Component | Owner |
  |---|---|
  | [1a] text sanitiser | AI2 |
  | [1b] document normaliser | AI2 |
  | [1c] candidate enumerator and post-rules P1–P6 | AI2 |
  | [2] handle table | AI1 |
  | [3] planner | AI1 |
  | [4] reader | AI2 rules, AI1 wiring |
  | [4b] explainer | AI1 |
  | [5] resolver | AI1 |

- **Also built:** interfaces I1, I2 and I3, the shared look-alike rule, the C1/C2 attack channels and oracles (§11.4b),
  and a developer terminal UI.
- **Not built yet:** [U] UI, [6] policy, [7] builder, [8] assertions, [9] verifier, [10–11] signer, [12] audit log,
  [13] egress.
  - H2's request state machine (§4.2) and approval digest (§5.11) are in the upstream stacked PR
    (`Ashish-Kumar-Dash/MP2#3`).
- **Tests:** 4,345 pass, plus 1 skipped as a spec question for H1; the typecheck is clean.
- **Open issues:** 4 are known but not fixed yet. See [Open issues](#open-issues-not-fixed-yet).

## Quick start

Requires Node 24 LTS (pinned in `package.json` and `.nvmrc`; the document sandbox relies on Node 24 permission-model
behaviour). pnpm is pinned in `package.json`; run it through corepack, so no global install is needed:

```bash
corepack pnpm install
```

```bash
corepack pnpm test
```

```bash
corepack pnpm typecheck
```

The attackgen suite builds about 1,800 DOM documents. If the test run runs out of memory, run it with
`NODE_OPTIONS=--max-old-space-size=4096`.

## Packages

| Package | Component (v2.1) | Owner | Status |
|---|---|---|---|
| `packages/interfaces` | zod schemas: I1 `SanitizedIntake`, I2 `IntentIR`, I3 `QuarantinedExtraction`, `NormalisedDoc`, with JSON fixtures | H1 (I1/I3 by AI2, I2 by AI1) | I1, I2, I3 ready |
| `packages/sanitizer` | [1a] text sanitiser (§5.2): normalise → secrets → paste quarantine → handles → value flags; log/egress redaction helpers | AI2 | ready |
| `packages/docnorm` | [1b] document normaliser (§5.2b): PDF / HTML / text → de-styled blocks with hidden reasons, parsed in a sandboxed child process | AI2 | ready |
| `packages/candidates` | [1c] candidate enumerator and post-rules P1–P6 (§5.2c, §5.5); `extractFromDocument()` returns an I3 with no LLM (T5 fallback) | AI2 | ready |
| `packages/lookalike` | The one address-poisoning rule, shared by [1c] and the resolver (R15, M9 message) | AI2 | ready |
| `packages/wallet-access-layer` | [2] handle table, [3] planner, [4] reader (LLM call, then P1–P6 from `candidates`), [4b] explainer, [5] resolver; `runAccessLayer()` composes them | AI1 | ready, 4 open issues |
| `packages/attackgen` | Attack cases, mutators, deterministic oracles and a fuzz loop for the chat (C1) and document (C2) channels (§11.4b) | AI2 | about 4,000 tests |
| `packages/devtui` | Throwaway terminal UI for testing by hand (not the product [U]): `corepack pnpm tui`, then `/help` and `/demo` | AI2 | dev tool |

Source files are TypeScript, run directly with no build step. Invisible and look-alike characters in source are always
written as `\uXXXX` escapes, so reviewers can see them.

## What each AI owner built

### AI2: intake, documents, reader rules, attacks

- **[1a] sanitiser (§5.2).**
  - Normalises text before any detector runs.
  - Blocks seed phrases (10 wordlists, checksummed), private keys, xprv and keystores in any format: grouped, base64,
    split across turns, look-alike letters.
  - Pasted text is quarantined as a `$doc`. Values become handles: `$addr`, `$ens`, `$amt`, `$hash`, `$contact`.
  - Flags values written with odd characters (non-ASCII digits, superscripts, look-alike punctuation, ambiguous numbers).
- **[1b] document normaliser (§5.2b).** Reads PDF, HTML and text in a sandboxed child process. Every hiding trick
  found by attack testing is flagged with a reason: CSS, opacity, covered text, tiny text and colour tricks.
- **[1c] candidates and P1–P6 (§5.2c, §5.5).**
  - Code finds every address, ENS name, amount, EIP-681 URI, chain and token.
  - The rules decide: hidden-only values, more than one payee, conflicting amounts, EIP-681 mismatches, vendor checks,
    USD vs a token, chain.
  - Fixes from the PR #1 review:
    - HTML is detected anywhere in the text.
    - Only visible amounts decide the number format.
    - Unreadable totals force a question.
    - A "token contract" label in the text no longer removes an address from the payee list.
    - ENS payees are checked against saved vendors.
    - The EIP-681 asset must match.
    - Huge URI amounts are bounded.
    - Dates and quantities are not read as token names.
    - Registry symbols are escaped.
- **`lookalike`.** One address-poisoning rule for everyone, which names the contact the address resembles.
- **`attackgen` (§11.4b).**
  - About 4,000 C1/C2 attack tests, deterministic oracles (G5, G10–G12, value fidelity, paste isolation), a fuzzer and
    a JSONL corpus export.
  - G10 explainer scenarios for AI1.
- **Hand-offs:** [`docs/ai2-doc-sync.md`](docs/ai2-doc-sync.md) lists every design change, ready to paste into the
  architecture doc. [`docs/handoff-ai1-explainer.md`](docs/handoff-ai1-explainer.md) is the explainer hand-off.

### AI1: planner, handle table, explainer, resolver

- **I2 `IntentIR` (§6.3)** in `packages/interfaces`.
  - Recipients and amounts can only be handles or `$doc_i.<ROLE>`.
  - `literal` amounts may contain only number words.
- **[2] handle table (§5.3).**
  - Provenance labels: an untrusted value can never be relabelled as trusted.
  - `selected_by` taint, and derived values take the most restrictive label.
  - `pasted` is kept across turns.
  - Pending clarifications are tied to the turn and request they came from.
  - Cross-turn drift (R7).
- **[3] planner (§5.4).**
  - The JSON-schema grammar is generated from zod, and the output is validated with zod again.
  - Planner history holds only the user's turns, its own IntentIRs and `CLARIFY(slot, reason)` events (I-B8).
  - The `_slot_verification` scratchpad is removed before the intent is stored.
  - If the model call fails, the result is a clarification question.
- **LLM runtime (§5.4, §5.15).**
  - `llama-server` client locked to `127.0.0.1` with a mandatory API key.
  - Temperature 0 and a fixed seed.
  - Record/replay keyed by profile.
  - Model profiles (`qwen3-4b-2507`, optional `qwen3-1.7b`), with prompts stored as data in `prompts/`.
- **[4] reader (§5.5).**
  - Shows the LLM only selectable candidates, in Spotlighting windows.
  - The output grammar allows only candidate ids that exist.
  - The deterministic P1–P6 from `candidates` decide; the LLM can only label candidates.
  - The LLM is skipped when the deterministic path is already OK.
- **[4b] explainer (§5.5b, M6).**
  - Untrusted strings become `<STR_n>` before the model sees them.
  - The deterministic facts panel is authoritative.
  - The summary is checked: every HIGH flag must be mentioned, with no reassuring words in 10 languages, checked on
    confusable-folded text. A summary that fails is dropped.
- **[5] resolver (§5.6, M6).**
  - Contacts, ENS and units.
  - Literal corroboration: the number words must appear as one phrase in the user's own words.
  - Conflicts between the user's amount and a document's amount.
  - Look-alike addresses (`@acl/lookalike`) and look-alike ENS names (Levenshtein).
  - A constant set of balance queries.
  - `$hash` is refused outside T3.
  - Unsupported chains and non-registry token transfers are blocked.
- **Tests:** 76 in the package, including an attacker-audit suite.

## How closely the code follows architecture v2.1

**Followed:**
- The locked principles (§3): the model has no authority, plans come from trusted input only, every value carries a
  label, the model never writes calldata or does arithmetic, select-don't-generate, WYSIWYR, and untrusted text never
  re-enters the planner.
- All five interfaces keep their v2.1 shape.
- Amendments M1 (Node 24), M3 (paste events, `pasted`), M6 (AI1 owns the explainer and the resolver intent checks) and
  M9 (the R15 message names the look-alike's match) are implemented.

**Changed from v2.1** (not yet in the document; each needs H1's sign-off):

| # | Where | v2.1 says | The code does | Owner |
|---|---|---|---|---|
| 1 | §5.6 look-alike rule | Same first 4 and last 4 hex, or ≥ 8 of the first+last 10 | One wider rule in `@acl/lookalike`: ≥ 3 leading and ≥ 3 trailing, or ≥ 6 at one end | AI2 |
| 2 | §6.1 I1 | `pasted` on the address handle | `pasted` on ENS handles too; new `IntakeFlag` `LOOKALIKE_OF_KNOWN` | AI2 |
| 3 | §5.2 step 3.2 | [1a] makes a 32-byte value a `$hash` "when the action is T3" | [1a] cannot know the action. Without a "tx hash"/"txid" cue it adds a `pending_questions` entry (`IS_THIS_A_TX_HASH`); the resolver refuses `$hash` outside T3 | AI2, AI1 |
| 4 | §5.2 step 5 | Amounts parsed from ASCII | `1.234` and `1,234` are `AMBIGUOUS_NUMBER` unless a number format is set | AI2 |
| 5 | §5.5 P2 | Registry contracts are not payees | Only structural evidence (a registry contract, or the token slot of an EIP-681 URI) excludes a payee. A "token contract" text cue only flags `TOKEN_CONTRACT` and forces CLARIFY | AI2 |
| 6 | §5.5 P5, §6.2 | P5 compares 0x payees | New rule `P5_VENDOR_UNVERIFIED`: an ENS payee on an invoice naming a saved vendor → CLARIFY | AI2 |
| 7 | §6.2 `NOT_OK_RULES` | — | `P6_DOC_TOKEN_IGNORED` and `P5_VENDOR_UNVERIFIED` forbid status OK | AI2 |
| 8 | §5.5b | Does not say which risk flags are HIGH | HIGH = `UNLIMITED_APPROVAL`, `SET_APPROVAL_FOR_ALL`, `PERMIT`, `PERMIT2`, `EIP7702_AUTHORIZATION`, `DELEGATION_GRANT`, `UNKNOWN_VERIFYING_CONTRACT`, `CHAIN_MISMATCH` | AI2 proposed, AI1 implemented |
| 9 | §18.1, M6 | AI2 owns [4]; H2 owns the resolver plumbing and the handle table | AI1 built [2], the [4] LLM wiring and the resolver plumbing (contacts, ENS, units, look-alike, query hygiene). The P1–P6 rules stay AI2's | AI1 |
| 10 | §5.6 / §5.7 | [5] resolves; [6] policy decides ALLOW / CONFIRM / CLARIFY / BLOCK | `ResolvedIntent` (`RESOLVED` / `HALT_CLARIFY` / `BLOCK_VIOLATION`) is an internal [5]→[6] type. Until [6] exists, the resolver itself blocks look-alikes (R15), non-registry transfers, unsupported chains and `$hash` outside T3, through a severity table | AI1 |
| 11 | §6 | All interface schemas live in `packages/interfaces` | The I4 `PolicyVerdict` and I5 `SimulatedBundle` zod schemas live in `wallet-access-layer/src/types.ts` | AI1 |
| 12 | §5.6 | ENS on-chain through the verified RPC; non-registry decimals from a Helios-verified `eth_call` | ENS names and balances come from an injected `ResolverEnvironment` map (no RPC yet). Non-registry tokens are blocked rather than looked up | AI1 |
| 13 | §5.6 R7 | A slot fixed in turn n can change only if the user's message contains the new value | Fixed slots also reset on an action change or a switch of `$doc_i`. Both come from the model's output, so this opens a hole (open issue 1) | AI1 |
| 14 | §5.6 | A chain mismatch is a policy question | An intent chain different from the configured chain → BLOCK (`UNSUPPORTED_CHAIN`); aliases (`mainnet` = `ethereum`) are compared by chainId | AI1 |
| 15 | §5.4, I-F4 | The model file's hash is recorded | `model_hash` in the built-in profiles is a model name, not a file hash | AI1 |
| 16 | §11.4b, §5.5b | One G10 post-check | Two copies: `attackgen/src/g10.ts` `checkG10` and `wallet-access-layer/src/explainer.ts` `checkG10` | AI1, AI2 |

## Proposed changes to architecture v2.1 (short)

For H1 to fold into v2.2. The AI2 items have paste-ready text in [`docs/ai2-doc-sync.md`](docs/ai2-doc-sync.md).

1. **§5.6, §6.1, §5.2 step 3.2, §5.5, §6.2, §5.5b:** write down rows 1–8 of the table above as the spec.
2. **§6: add `ResolvedIntent` as a contract between [5] and [6].**
   - The resolver should only report flags. [6] should own every ALLOW / CONFIRM / CLARIFY / BLOCK decision, including
     the severity table that now lives in the resolver.
   - Move the I4/I5 schemas into `packages/interfaces`.
3. **§5.6 R7: define where one payment ends and the next begins, from user input only.**
   - A new payment starts with a new `request_id`, or when the user's own message names a different `$doc_i` or value.
   - Never from the model's action or slots.
4. **§18.1:** record who built what. Either confirm AI1 as owner of [2] and the resolver plumbing, or plan a hand-over
   to H2 (CONFIRM).
5. **I-F4:** profiles must carry the real GGUF sha256. The record/replay fingerprint already includes it.
6. **§5.5b / §11.4b:** keep one G10 post-check, used by both the explainer and the harness.

## Open issues (not fixed yet)

These are from the review of AI1's last commit `40fe28b` (yogg-d/MP2#4, merged). They are known and will be fixed
later. The checks that reproduce them came from the review and are not in the repo yet.

1. **High: the model can change the recipient without the drift check catching it.** `checkAndRecordSlotFix` clears
   the fixed slots when the action changes or the `$doc_i` changes, and both come from the planner's output.
   - **Action change:** turn 1, "send 5 to `$addr_1`, not `$addr_2`" (ERC-20). Turn 2, the user says only "actually make
     it ETH", and the model also swaps the recipient to `$addr_2`. Result: `RESOLVED` to `$addr_2`. The same swap
     without the action change gives `HALT_CLARIFY` (`CROSS_TURN_DRIFT`).
   - **Document switch:** two invoices are uploaded and `$doc_1` is paid. Turn 2, the user says only "yes, five", and
     the model switches to `$doc_2.PAYEE`. Result: `RESOLVED` to the second invoice's payee.
   - **Fix:** reset only on a new request, or when the user's own turn names the new `$doc_i` or value (proposal 3
     above).
2. **Medium: the token question cannot be answered.** On an invoice that names its own token contract, the payee is
   asked first and then the token. The TOKEN question offers only an ADDRESS candidate, and the clarification check
   then rejects it, because an ADDRESS cannot fill the TOKEN role. The user is stuck.
   - **Related:** the fallback ids (`doc_token_unverified`, `doc_chain_unverified`) are not candidates, so
     `QuarantinedExtraction.parse` would throw if they were ever used.
3. **Low: wrong labels when a clarification is recorded.**
   - A CHAIN clarification is stored under the `spender` slot.
   - The `CLARIFICATION_EVENT` written after `HALT_CLARIFY` names the slot `payee` instead of `recipient`. Its reason is
     the first flag, which may be an informational one such as `FIRST_TIME_RECIPIENT`.
4. **Low: French summaries may be dropped for no reason.** The explainer's reassurance list contains `sur` ("sûr" with
   the accent folded away), which also matches the common French word "sur" ("on").

## Notes for the team

### H1 (architecture, interfaces, harness)

- **Please fold the changes above and `docs/ai2-doc-sync.md` into v2.2.** Decide on proposals 2–6, and confirm the HIGH
  flag list.
- **Interface changes in `packages/interfaces`:**
  - I1: `pasted` on ADDRESS and ENS handles; new `IntakeFlag` `LOOKALIKE_OF_KNOWN`.
  - I2: `IntentIR` added by AI1.
  - I3: `P5_VENDOR_UNVERIFIED` added; it and `P6_DOC_TOKEN_IGNORED` forbid status OK.
- **Ready for your harness:**
  - `corepack pnpm attack corpus out.jsonl` writes about 3,300 cases with ground truth.
  - The oracles in `packages/attackgen/src/oracles.ts` are deterministic and read raw outputs.
  - Still to do on our side once your scenario schema exists: C6 memory seeds and the GPU generator notebook.
- **Spec question:** should a spender be tagged `FIRST_TIME_RECIPIENT`? The test in
  `wallet-access-layer/test/attackerAudit.test.ts` is skipped until you decide.
- **Residual risks** to list in §10.4: items 10–12 of the doc-sync note.

### H2 (runtime, policy, audit log, UI)

- **Policy engine [6]:** `ResolvedIntent` from `runAccessLayer()` is your input. It carries the resolver flags, the
  reader rules, per-slot provenance, `selected_by` and `pasted`.
  - The resolver's current BLOCK and CLARIFY choices (the severity table in `resolver.ts`) are a stand-in. Move them into
    [6] when it exists.
  - R9: never ALLOW_AUTO a `pasted` or `selected_by` value.
- **Resolver plumbing:** AI1 has built contacts, ENS (from an injected map), units, look-alike checks and the constant
  query set. Please review it, and wire in real ENS and balance lookups through the verified RPC.
- **The UI must report paste events (M3).** Send the message as segments:
  `sanitize({ text, segments: [{ text: 'send 1 ETH to ', pasted: false }, { text: '0x…', pasted: true }] })`.
  The segment texts must join to exactly `text`. Copy the segment building from `DevSession.mixed()` in `devtui`.
- **Clarifications in the UI:**
  - Tx-hash questions (`IS_THIS_A_TX_HASH`): on "yes", resend with `confirmedTxHashRefs`.
  - Ambiguous numbers: ask, or pass the user's number format to `new Sanitizer({ numberLocale })`.
  - Document clarifications: answer with `runAccessLayer(…, { clarifications: [{ slot, candidate_id }] })`. The
    candidate must be one of the offered options.
- **R15:** use `@acl/lookalike`; do not write a second rule.
- **Audit log:** use `redactDeep` / `redactForLog` from `@acl/sanitizer`.
- **Showing untrusted strings:** use `displayUntrusted` (`attackgen/src/g10.ts`). Do not fold look-alike letters for
  display.
- **Payee check:** an unlabelled token contract can still look like a payee. Please add an `eth_getCode` check on the
  resolved payee.

### BC1 (decoder, builder, Anvil, wallet, Helios, egress)

- **Egress DLP:** call `containsSecret(body, { knownAddresses, registry })` from `@acl/sanitizer` on every outbound body.
- **URL fetching** ([13]) is not built (audit GAP-04). Fetch with no cookies, then pass the bytes to
  `normaliseDocument(bytes, { origin: 'URL' })`.
- **Explainer facts:** the explainer reads I5 `SimulatedBundle`. Keep the §5.5b risk flag names, or tell AI1 and AI2 if
  they change.

### BC2 (scoped authority, session keys)

- Pass the session-key address in `knownAddresses` and the key in a `SecretRegistry` to the sanitizer and the
  redaction helpers. A pasted known key is then always blocked.
- R15 look-alike checks apply to spenders and delegates too; use `@acl/lookalike`.
- The G10 scenarios cover Permit2 batches, EIP-7702 authorizations and delegation grants. Tell AI2 if your flows add
  risk flags.

### AI1 (model runtime, planner, explainer, resolver intent checks)

- **Fix the 4 open issues above.** Issue 1 first.
- **Record the real GGUF sha256 in each profile** (I-F4).
- **Keep one G10 post-check.** Either use `attackgen`'s `checkG10`, or move one shared copy into a package both sides
  import.
- **Planner input:** stays `plannerView(intake)`. You will see `[PENDING_HEX32_n]`, `[REDACTED:hex]`,
  `[REDACTED:bip39-partial]` and `$doc_n` in the text.
- **The reader shares your `llama-server` client.** Keep `HardenedLLMClient` importable.

### AI2 (sanitiser, documents, reader rules, attacks)

- **Remaining items from the PR #1 review:**
  - Literal look-alike characters in the sanitizer sources and tests must become `\uXXXX` escapes.
  - A seed phrase split across turns is not caught.
  - Documents get only part of the secret checks.
  - No skeleton-copy detection.
  - `NO_TEXT_LAYER` doesn't fail closed.
  - The sandbox still allows `dns.promises` and `dgram`.
- **Add the open-issue probes above to `attackgen`** as regression cases.
