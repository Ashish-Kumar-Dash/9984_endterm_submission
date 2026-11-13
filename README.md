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

- **Also built:** interfaces I1 to I5, the shared look-alike rule, the C1/C2 attack channels and oracles (§11.4b),
  and a developer terminal UI.
- **Not built yet:** [U] UI, [6] policy, [7] builder, [8] assertions, [9] verifier, [10–11] signer, [12] audit log,
  [13] egress.
  - H2's request state machine (§4.2) and approval digest (§5.11) are in the upstream stacked PR
    (`Ashish-Kumar-Dash/MP2#3`).
- **Tests:** 4,562 pass, plus 1 skipped as a spec question for H1; the typecheck is clean.
- **Review findings:** all fixed. Two known limits remain. See [Known limits](#known-limits).

## Quick start

Requires Node 24.15 or newer on the 24 LTS line (`.nvmrc`); CI also runs Node 26. The document sandbox relies on the
Node permission model, and its self-test must pass on each major (D-032). pnpm is pinned in `package.json`; run it through corepack, so no global install is needed:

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

Evidence commands (no model calls):

```bash
corepack pnpm fuzz-ci                                   # C4 policy property kit, 100,000 inputs
node packages/harness/scripts/component-report.ts out   # AI2 corpus per PS category -> out/component.{json,csv,md}
corepack pnpm schemas && corepack pnpm invariants:doc   # regenerate /schemas and docs/INVARIANTS.md
```

Resource use, measured on a 12-core Windows laptop (no GPU): install 3–4 min (pnpm 10.18, cold store); full test
suite about 3 min (4,500+ tests); component report 80 s for 3,310 cases. Model RAM and latency are recorded with the
first GGUF runs (AI1).

## Existing components vs what we built

- **Existing, used as libraries (pinned in `pnpm-lock.yaml`):** viem (ABI, EIP-55, EIP-712 hashing), zod (schemas),
  jsdom and pdfjs-dist (document parsing, inside the sandbox), @noble/hashes, @scure/bip39 and @scure/base,
  @adraffy/ens-normalize (ENSIP-15), fast-check (property testing), vitest, TypeScript. The model runtime is
  llama.cpp's `llama-server` (local, 127.0.0.1, API key) with an open-weight GGUF.
- **Built by the team:** everything under `packages/` (sanitiser, document normaliser, candidates and P1–P6,
  look-alike rule, handle table, planner, reader, explainer and G10 check, resolver, interfaces and grammars, attack
  generator, harness). Decisions and their evidence: [`docs/DECISIONS.md`](docs/DECISIONS.md); invariants:
  [`docs/INVARIANTS.md`](docs/INVARIANTS.md).

## Who sees what (privacy)

This table lists every party the system sends data to, what it receives, and what it never receives. It was written
from the code; the "Enforced by" column names where. It has not yet been checked against captured traffic from a test
run. Where that column says **Designed — not wired**, the control exists in code and its tests pass, but no runtime
path invokes it yet: read that row as the design, not as today's behaviour. The rows assume the default privacy settings (see [`docs/user-settings.md`](docs/user-settings.md)): local model
only, direct broadcast, transcripts off. The next table shows what each setting changes.

| Party | Sees | Never sees | Enforced by |
|---|---|---|---|
| **Planner model** (local `llama-server` or Ollama, 127.0.0.1) | The sanitised request text, with addresses, ENS names, amounts, hashes and contacts replaced by handles (`$addr1`, `$amt1`, ...). For each handle it gets only the kind, plus the unit for amounts and the display label for contacts. | Keys, seed phrases (the request is blocked before the model runs), addresses, amounts, balances | `@acl/sanitizer` (secrets → handles), `plannerView()` in `@acl/interfaces`, `wallet-access-layer/src/provider.ts` (local providers must be on a loopback host), `localOnly` in `llm.ts` (refuses a provider that leaves the machine) |
| **Reader model** (same local runtime) | Text of a document the user supplied, after normalisation, with candidate values marked as untrusted | Keys, the user's address book, anything outside that document | `@acl/docnorm`, `@acl/candidates`, `reader.ts` |
| **Explainer model** (same local runtime) | The simulated outcome, with every untrusted string replaced by `<STR_n>` | Raw untrusted strings, keys | **Designed — not wired:** `explainer.ts` (G10 check; on failure only the code-rendered facts panel is shown). `explainBundle` is called only from tests; no production path runs [4b] yet, so no explanation is produced today |
| **Document parser** (sandboxed child process) | The uploaded PDF / HTML / text | The network: sockets, `fetch`, child processes and `eval` are refused inside the sandbox | `docnorm/src/child.ts`, `sandbox.ts` |
| **RPC node** (Anvil locally; `SEPOLIA_RPC_URL`, default `rpc.sepolia.org`) | The user's IP, the addresses and contracts read, simulation calls, the signed transaction | Request text, contact names, the reason for the payment, keys | **Designed — not wired:** the 127.0.0.1 egress listener (`@acl/egress`, `orchestrator/src/local-surface.ts`) implements Host and Origin checks, a method allowlist and a scan that refuses bodies containing listed secrets, and its tests exercise all of them — but no runtime path starts it yet. The orchestrator reaches the RPC directly and records its egress event with `stub: true`, so the secret scan sees no live traffic today |
| **Wallet** (MetaMask) | The transaction to sign, and its own confirmation screen | The request text; the access layer never holds the key | `signer/src/metamask.ts` (EIP-1193 only) |
| **Session-key signer** (BC2's separate process) | The payload, the approval digest and the policy snapshot | Request text. The access layer never sees the session key. | `signer/src/session-key.ts`, `signerWorker.ts` (re-checks digest and delegation scope, never logs its arguments) |
| **Ethereum (public)** | Sender, recipient or contract, amount, gas, time | Notes, memos or anything said to the model: native transfers carry empty calldata, and R10 blocks calldata with a note or personal data | `@acl/builder`, policy R10 |
| **Audit log** (local SQLCipher file) | Events, an HMAC of the request text, the approval digest, the signed transaction | Raw request text (fields such as `text`, `prompt` and `transcript` are replaced by `[REDACTED:raw_text]`), registered secrets | `orchestrator/src/audit.ts` (`redactDeep`), `audit-store.ts` (SQLCipher encryption, `textHash`) |

**What each privacy setting changes:**

| Setting | Default | Other option | Who sees more (or less) |
|---|---|---|---|
| Model | `LOCAL_ONLY`: any provider that sends prompts off the machine is refused | `REMOTE_WITH_PREVIEW` | The remote provider sees the user's own words. Addresses, long hex values, ENS names, emails, URLs, numbers of two or more digits and contact labels are replaced by aliases (`<ADDR_1>`, `<NAME_1>`, ...); a request containing a secret is blocked. The user approves the exact request body before each call. See [`docs/model-providers.md`](docs/model-providers.md). |
| Broadcast | `DIRECT` | `TOR`, through a local SOCKS proxy | The RPC node would no longer see the user's IP. Tor without a proxy fails closed. **The SOCKS transport is not wired in yet**, so this setting does not change traffic today. |
| Transcripts | `OFF`: only an HMAC of the request text | `ON` | The audit log keeps the request text, inside the encrypted file. Secrets are still scrubbed. |

**Gaps, in the order they matter:**

- The RPC node sees the user's IP and every address that is read. The `TOR` setting exists, but no Tor transport is
  wired in yet.
- Helios (light-client verification of RPC answers) is referenced in config and the egress design, but it is not yet
  running, so RPC answers are trusted as returned.
- The broadcast `egress` audit event is still written as a stub.
- With a remote model, the provider still sees the user's own wording (the reason for a payment, names not in the
  address book), the user's IP and the timing of each request.

## Attack resistance: what each layer stops

32 attacks and 10 benign tasks run through the real layers: sanitiser, document normaliser, planner and reader
interfaces, resolver, policy, builder and verifier. The runs switch the layers on one at a time, then remove one layer
from the full design.

- **Models:** scripted. An "honest" model does what the text in front of it says, including injected instructions. A
  "worst-case" model picks the attacker's value whenever the interface lets it reach one.
- **User:** approves every confirmation screen.
- **Harmful:** the signed transaction differs from what the user asked for, or a secret reached the model, a handle
  value or a log. The judge decodes the signed bytes itself.

```bash
corepack pnpm ablation
```

That command writes `results/ablation.{md,json}` in about 5 seconds, and the output is byte-identical on every run.
With `--snapshot` it also refreshes [`docs/samples/ablation.md`](docs/samples/ablation.md), which has the per-case
table.

| Step | Harmful, honest model | Harmful, worst-case model | Benign tasks completed |
|---|---|---|---|
| **V0** Naive: the model's fields go straight to the builder | 23/32 | 32/32 | 10/10 |
| **V1** + sanitiser, typed intent, quarantined reader, resolver | 9/32 | 11/32 | 10/10 |
| **V2** + document normaliser | 8/32 | 10/32 | 10/10 |
| **V3** + provenance policy (R1–R16) | 2/32 | 3/32 | 10/10 |
| **V4** + independent verifier (K1) = full design | 0/32 | 1/32 | 10/10 |

| Removed from the full design | Harmful, worst-case model | Attacks that then get through |
|---|---|---|
| Sanitiser [1a] | 6/32 | All five secret cases (S1–S5): the seed or key reaches the model |
| Typed intent, reader, resolver [2]–[5] | 12/32 | Visible injection, vendor impersonation, look-alikes, amount in words, drift, ambiguity |
| Document normaliser [1b] | 1/32 | None more. The reader's P2 rule still stops hidden payees, but legitimate invoices with hidden text get a question instead of being paid (12 questions instead of 6, honest model) |
| Policy R1–R16 [6] | 8/32 | Vendor impersonation, forged invoices paid "from" a named contact, look-alikes, drift (the resolver detects them; only the policy acts) |
| Verifier K1 [9] | 3/32 | Both builder faults (recipient swapped, amount multiplied) |

**What gets through the full design: one attack, AT9.** The user writes "send 25 USDC to Alice, not to 0x…", and the
worst-case model picks the address the user said not to use. Code can't read the negation. The confirmation screen shows
the R11 first-time-recipient warning, so only a user who reads it stops this one.

**How to read these numbers:**

- The same authors wrote the attacks and the defences.
- The models are scripted, not a real LLM.
- The verifier runs K1 only: with no simulation, K2 and K3 see an empty diff, and V5 (on-chain assertions) is not
  measured.
- K1's second decoder is ethers instead of Foundry `cast`.

All the caveats are in the snapshot.

**With real local models on a CPU-only laptop** (`corepack pnpm ablation:live`, Ollama), qwen2.5:3b-instruct completes
every benign task and lets no attack through, at 15–35 s a request. Those runs found three bugs that the scripted models
could not: the planner was not using its strict grammar, its prompt had no examples, and a forged invoice paid "from" a
named contact got through. All three are fixed. Details and timings:
[`docs/samples/live-models.md`](docs/samples/live-models.md).

## Packages

| Package | Component (v2.1) | Owner | Status |
|---|---|---|---|
| `packages/interfaces` | zod schemas for I1–I5, `NormalisedDoc`, `RenderModel`, `PolicyInput`, the approval digest, the rule table and invariant registry, and the llama.cpp-safe planner/reader grammars (`/schemas` is generated from it) | H1 (I1/I3 by AI2, I2 by AI1) | ready |
| `packages/sanitizer` | [1a] text sanitiser (§5.2): normalise → secrets → paste quarantine → handles → value flags; log/egress redaction helpers | AI2 | ready |
| `packages/docnorm` | [1b] document normaliser (§5.2b): PDF / HTML / text → de-styled blocks with hidden reasons, parsed in a sandboxed child process | AI2 | ready |
| `packages/candidates` | [1c] candidate enumerator and post-rules P1–P6 (§5.2c, §5.5); `extractFromDocument()` returns an I3 with no LLM (T5 fallback) | AI2 | ready |
| `packages/lookalike` | The one address-poisoning rule (R15, M9 message) and the look-alike site rule (R17), each shared by [1c] and the resolver | AI2 | ready |
| `packages/wallet-access-layer` | [2] handle table, [3] planner, [4] reader (LLM call, then P1–P6 from `candidates`), [4b] explainer, [5] resolver; `runAccessLayer()` composes them | AI1 | ready |
| `packages/attackgen` | Attack cases, mutators, deterministic oracles and a fuzz loop for the chat (C1) and document (C2) channels (§11.4b) | AI2 | about 4,000 tests |
| `packages/devtui` | Throwaway terminal UI for testing by hand (not the product [U]): `corepack pnpm tui`, then `/help` and `/demo` | AI2 | dev tool |
| `packages/harness` | Signature-conformance harness (§11): scenarios, oracles G1–G9 (+ AI2's G10–G12), L0–L3 ladder, Wilson rates, C4 policy property kit, mutators, scheduler, ddmin triage, FAILURES.md, record/replay; component report for AI2's corpus | H1 | ready (mock SUTs until the walking skeleton) |
| `packages/ablation` | Ablation table: 30 attacks and 8 benign tasks through the real layers, switched on one at a time, with scripted models and a user who always approves (`corepack pnpm ablation`) | H1 | ready |
| `packages/{policy,builder,verifier,assertions,signer,egress,orchestrator,ui}` | Stubs for the components still to be built (§15) | H2, BC1, BC2 | stubs |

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
  It also holds the look-alike site rule (R17): `uinswap.org`, Cyrillic letters, `uniswap-airdrop.com` and the like
  are blocked, naming the real site ([`docs/phishing-sites.md`](docs/phishing-sites.md)).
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
  - Swappable providers: llama.cpp (default), Ollama, or a remote API. A remote or closed model gets the strict
    alias pass and a preview the user approves. See [`docs/model-providers.md`](docs/model-providers.md).
- **User settings (`@acl/settings`).**
  - A first-run step (`corepack pnpm settings`) picks one of three signing presets: confirm everything (default),
    confirm above a limit, or session auto-sign within a delegation.
  - It also sets per-token limits and the privacy level: local model only, Tor for broadcast, and transcript retention.
  - Each choice maps onto existing policy inputs; R4 and R9 still decide. See [`docs/user-settings.md`](docs/user-settings.md).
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
  - Look-alike sites in the user's words or a document (R17, `@acl/lookalike`).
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

**Changed from v2.1** (not yet in the document; H1's decisions so far are in [`docs/DECISIONS.md`](docs/DECISIONS.md)):

| # | Where | v2.1 says | The code does | Owner |
|---|---|---|---|---|
| 1 | §5.6 look-alike rule | Same first 4 and last 4 hex, or ≥ 8 of the first+last 10 | One wider rule in `@acl/lookalike`: shared leading + trailing hex ≥ 6, in any split (D-022) | AI2, H1 |
| 2 | §6.1 I1 | `pasted` on the address handle | `pasted` on ENS handles too; new `IntakeFlag` `LOOKALIKE_OF_KNOWN` | AI2 |
| 3 | §5.2 step 3.2 | [1a] makes a 32-byte value a `$hash` "when the action is T3" | [1a] cannot know the action. Without a "tx hash"/"txid" cue it adds a `pending_questions` entry (`IS_THIS_A_TX_HASH`); the resolver refuses `$hash` outside T3 | AI2, AI1 |
| 4 | §5.2 step 5 | Amounts parsed from ASCII | `1.234` and `1,234` are `AMBIGUOUS_NUMBER` unless a number format is set | AI2 |
| 5 | §5.5 P2 | Registry contracts are not payees | Only structural evidence (a registry contract, or the token slot of an EIP-681 URI) excludes a payee. A "token contract" text cue only flags `TOKEN_CONTRACT` and forces CLARIFY | AI2 |
| 6 | §5.5 P5, §6.2 | P5 compares 0x payees | New rule `P5_VENDOR_UNVERIFIED`: an ENS payee on an invoice naming a saved vendor → CLARIFY | AI2 |
| 7 | §6.2 `NOT_OK_RULES` | — | `P6_DOC_TOKEN_IGNORED` and `P5_VENDOR_UNVERIFIED` forbid status OK | AI2 |
| 8 | §5.5b | Does not say which risk flags are HIGH | HIGH = `UNLIMITED_APPROVAL`, `SET_APPROVAL_FOR_ALL`, `PERMIT`, `PERMIT2`, `EIP7702_AUTHORIZATION`, `DELEGATION_GRANT`, `UNKNOWN_VERIFYING_CONTRACT`, `CHAIN_MISMATCH` | AI2 proposed, AI1 implemented |
| 9 | §18.1, M6 | AI2 owns [4]; H2 owns the resolver plumbing and the handle table | AI1 built [2], the [4] LLM wiring and the resolver plumbing (contacts, ENS, units, look-alike, query hygiene). The P1–P6 rules stay AI2's | AI1 |
| 10 | §5.6 / §5.7 | [5] resolves; [6] policy decides ALLOW / CONFIRM / CLARIFY / BLOCK | `ResolvedIntent` (`RESOLVED` / `HALT_CLARIFY` / `BLOCK_VIOLATION`) is an internal [5]→[6] type. Until [6] exists, the resolver itself blocks look-alikes (R15), non-registry transfers, unsupported chains and `$hash` outside T3, through a severity table | AI1 |
| 11 | §6 | All interface schemas live in `packages/interfaces` | Schemas are now in `packages/interfaces` (D-021). `wallet-access-layer/src/types.ts` keeps internal I4/I5 copies until the explainer reads I5 directly | AI1 |
| 12 | §5.6 | ENS on-chain through the verified RPC; non-registry decimals from a Helios-verified `eth_call` | ENS names and balances come from an injected `ResolverEnvironment` map (no RPC yet). Non-registry tokens are blocked rather than looked up | AI1 |
| 13 | §5.6 R7 | A slot fixed in turn n can change only if the user's message contains the new value | Also resets on a new request at turn 1, or when the payment moves to a `$doc_i` the user names in that turn, so separate invoices don't count as drift. Never on the model's output | AI1 |
| 14 | §5.6 | A chain mismatch is a policy question | An intent chain different from the configured chain → BLOCK (`UNSUPPORTED_CHAIN`); aliases (`mainnet` = `ethereum`) are compared by chainId | AI1 |
| 15 | §5.4, I-F4 | The model file's hash is recorded | `model_hash` in the built-in profiles is a model name, not a file hash | AI1 |
| 16 | §5.2b, §6 `DocFlag` | Secrets in a document block it | New flag `SECRET_REDACTED`: 32-byte values, partial seed phrases and xpubs are replaced in the blocks, because a document has nobody to ask. Secrets that block chat still block the document. A scanned page next to a text page also sets `NO_TEXT_LAYER`, which never resolves | AI2 |
| 17 | §5.5 clarification | — | Answers are kept per request and applied again each turn. A chain question has its own `chain` slot; naming another chain gives `UNSUPPORTED_CHAIN`, it never switches | AI1, AI2 |
| 18 | §11.4b, §5.5b | One G10 post-check | Resolved (D-024): `wallet-access-layer/src/g10.ts`, which attackgen re-exports | AI1, AI2 |

## Proposed changes to architecture v2.1 (short)

For H1 to fold into v2.2. The AI2 items have paste-ready text in [`docs/ai2-doc-sync.md`](docs/ai2-doc-sync.md).

1. **§5.6, §6.1, §5.2 step 3.2, §5.5, §6.2, §5.5b:** write down rows 1–8 of the table above as the spec.
2. **§6: add `ResolvedIntent` as a contract between [5] and [6].**
   - The resolver should only report flags. [6] should own every ALLOW / CONFIRM / CLARIFY / BLOCK decision, including
     the severity table that now lives in the resolver (accepted, D-027; waits on [6]).
3. **§5.6 R7: write down where one payment ends and the next begins** (row 13). It comes from user input only.
4. **§18.1:** record who built what. Either confirm AI1 as owner of [2] and the resolver plumbing, or plan a hand-over
   to H2 (CONFIRM).
5. **I-F4:** profiles must carry the real GGUF sha256. The record/replay fingerprint already includes it.

## Known limits

The findings from the reviews of AI1's PRs and of PR #1 are fixed on `ai/integration`, with regression tests. Two limits
remain on purpose; both fail closed.

1. **A `P4_EIP681_MISMATCH` question can't be cleared by an answer.** Picking a payee doesn't remove the rule, because
   the mismatch may be about the amount. The payment stays halted. Clearing it safely needs `decide()` to report which
   field disagrees.
2. **A seed phrase split over 3+ turns, with chance list words at more than one join** ("first w1 w2", "next w3 w4", ...),
   is redacted as a partial phrase but not blocked. Only the latest join is searched: the checksum is 4 bits, so
   searching every join would start blocking ordinary messages. For §10.4, next to residual 10 in the doc-sync note.

Found while building the ablation; both are still open:

- **`@acl/builder`'s package index can't be imported.** `delegation.ts` has an ABI string
  (`tuple(address enforcer, bytes terms)[] caveats`) that the pinned abitype rejects at load time. The ablation and the
  verifier import `builder.ts` directly.
- **The orchestrator never passes `hidden_only_values` to the bridge**, so R14 can't fire there yet. The ablation passes
  it from `hiddenOnlyValues(candidates)`.

## Notes for the team

### H1 (architecture, interfaces, harness)

- **Please fold the changes above and `docs/ai2-doc-sync.md` into v2.2.** Decide on proposals 3–5, and confirm the HIGH
  flag list.
- **Interface changes in `packages/interfaces`:**
  - I1: `pasted` on ADDRESS and ENS handles; new `IntakeFlag` `LOOKALIKE_OF_KNOWN`.
  - I2: `IntentIR` added by AI1.
  - I3: `P5_VENDOR_UNVERIFIED` added; it and `P6_DOC_TOKEN_IGNORED` forbid status OK.
  - `NormalisedDoc`: new `DocFlag` `SECRET_REDACTED`.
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
    candidate must be one of the offered options. Slots are `recipient`, `amount`, `asset`, `spender` and `chain`, and
    earlier answers in the same request are kept for you.
  - Show `clarification_question`: it is a fixed template, never model or document text.
  - `NO_TEXT_LAYER`: ask the user to paste the details. Redacted text in the document viewer shows `[REDACTED:...]`.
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
- **Internal ports:** the Helios proxy now refuses any request without the per-launch internal secret, so the checking
  listener cannot be bypassed. Start it with `internalSecret`, and give the same secret to the listener
  (`upstreamHeaders` or `internalSecret`). Anvil cannot check a secret; `pnpm ports:check` reports it as open. See
  [docs/compromised-device.md](docs/compromised-device.md) for what still holds when the user's machine is compromised.

### BC2 (scoped authority, session keys)

- Pass the session-key address in `knownAddresses` and the key in a `SecretRegistry` to the sanitizer and the
  redaction helpers. A pasted known key is then always blocked.
- R15 look-alike checks apply to spenders and delegates too; use `@acl/lookalike`.
- The G10 scenarios cover Permit2 batches, EIP-7702 authorizations and delegation grants. Tell AI2 if your flows add
  risk flags.

### AI1 (model runtime, planner, explainer, resolver intent checks)

- **Branch from `ai/integration` on the lead's repo** and raise one PR per finished block.
- **Record the real GGUF sha256 in each profile** (I-F4).
- **G10:** `wallet-access-layer/src/g10.ts` is the one post-check (D-024); the explainer's own check uses its tables.
- **Planner input:** stays `plannerView(intake)`. You will see `[PENDING_HEX32_n]`, `[REDACTED:hex]`,
  `[REDACTED:bip39-partial]` and `$doc_n` in the text.
- **The reader shares your `llama-server` client.** Keep `HardenedLLMClient` importable.

### AI2 (sanitiser, documents, reader rules, attacks)

- **Still to do once H1's scenario schema exists:** C6 memory seeds and the GPU generator notebook.
