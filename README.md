# MP2: user-controlled AI access layer for Ethereum wallets

Inter IIT Tech Meet 15.0, Ethereum Foundation problem statement.

## What changed since the last push (AI2, 3 commits after `0b692d7`)

- New `attackgen` package: about 4,000 attack tests against our input layers, plus a fuzzer (`corepack pnpm attack`).
- 40+ holes it found are fixed: seed phrases and keys written in odd ways, pasted attacker text, hidden invoice text,
  wrong amounts.
- The team audit of 1a/1b/1c is fixed (see the table in `docs/ai2-doc-sync.md`).
- Node 24 is now required (`.nvmrc`); the document sandbox is proven by a self-test.
- Addresses and ENS names can be marked `pasted` (needs the UI to report paste events).
- New `lookalike` package: one address-poisoning rule for everyone, and it names the contact it resembles.
- Tx-hash detection is stricter: only "tx hash", "txid" or an explorer link count; otherwise the UI must ask.
- Chat and documents now share one number parser; `1.234` and `1,234` are flagged unless a number format is set.
- Explainer attack cases (G10) are ready for AI1; there is a hand-off note.
- `docs/ai2-doc-sync.md` lists every design change for H1 to fold into the architecture doc.
- 4,225 tests pass; typecheck is clean.

**Team, please read your section in [Notes for the team](#notes-for-the-team) below.**

## Quick start

Requires Node 24 LTS (pinned in `package.json` and `.nvmrc`; the document sandbox relies on Node 24 permission-model behaviour). pnpm is pinned in `package.json`; run it through corepack, so no global install is needed:

```bash
corepack pnpm install
```

```bash
corepack pnpm test
```

```bash
corepack pnpm typecheck
```

## Packages

| Package | Component | Owner | Status |
|---|---|---|---|
| `packages/interfaces` | zod schemas for the five interfaces (§6). I1 `SanitizedIntake` and I3 `QuarantinedExtraction` done, with JSON fixtures in `fixtures/` | H1 (I1/I3 by AI2) | I1, I3 ready |
| `packages/sanitizer` | [1a] text sanitiser (§5.2): normalise → secrets → paste quarantine → handles → value flags; plus log/egress redaction helpers | AI2 | ready |
| `packages/docnorm` | [1b] document normaliser (§5.2b): PDF / HTML / text → de-styled blocks with hidden reasons, parsed in a sandboxed child process; `NormalisedDoc` schema in `interfaces` | AI2 | ready |
| `packages/candidates` | [1c] candidate enumerator + post-rules P1–P6 (§5.2c, §5.5): `extractFromDocument()` returns an I3 with no LLM (T5 safe fallback) | AI2 | ready (LLM reader: week 3) |
| `packages/attackgen` | Adversarial cases, mutators and deterministic oracles for the chat (C1) and document (C2) channels, a feedback-guided fuzz loop and a resource-abuse suite (§11.4b). Campaigns: `corepack pnpm attack survey`, `corepack pnpm attack fuzz user 2500 42`, `corepack pnpm attack corpus out.jsonl` | AI2 | ~4,000 tests |
| `packages/lookalike` | The one address-poisoning look-alike rule (≥ 3 leading + ≥ 3 trailing hex, or ≥ 6 at one end): `isLookalike`, `findLookalike` (names the closest known address), `lookalikeMessage` for R15 (v2.1 M9). No dependencies; shared by [1c] and the resolver | AI2 (for H2's R15) | ready |
| `packages/devtui` | Throwaway terminal UI for testing by hand (not the product [U]): `corepack pnpm tui`, then `/help` and `/demo` | AI2 | dev tool |

Source files are TypeScript run directly (no build step). Invisible and look-alike characters in source are always
written as `\uXXXX` escapes, never as literal characters, so reviewers can see them.

## Notes for the team

The design baseline is the team's `architecture_v2.1.md`. It is not in this repo yet; `architecture_v2.md` here is the
older v2. AI2 does not edit v2.1: our design changes since then are written as paste-ready items in
[`docs/ai2-doc-sync.md`](docs/ai2-doc-sync.md) (19 items, plus a table of the audit findings).

### H1 (architecture, interfaces, harness)

- **Please fold `docs/ai2-doc-sync.md` into v2.1/v2.2.** Four places in v2.1 look wrong:
  - §5.6 still says "first 4 and last 4" for look-alikes; the code uses one wider rule (item 12).
  - §6.1 shows `pasted` only on the address handle; it is on ENS too (item 13).
  - §5.2 step 3.2 needs "the action is T3" for a hash, which [1a] cannot know; the resolver must check it (item 5).
  - §5.5b never says which risk flags are HIGH. AI2 proposes a list (item 16); please confirm.
- **Interface changes (`packages/interfaces`):**
  - I1: `pasted: boolean` on the ADDRESS and ENS handles.
  - I1: a new `IntakeFlag`, `LOOKALIKE_OF_KNOWN`.
  - I3: `P6_DOC_TOKEN_IGNORED` now forbids status OK.
  The fixture `fixtures/i1/t4-grant-permission.json` is updated.
- **Done for your harness (build on it):**
  - `corepack pnpm attack corpus out.jsonl` writes about 3,300 cases (chat and documents) with ground truth, as JSONL.
    Map them into your scenario schema when it exists.
  - The oracles in `packages/attackgen/src/oracles.ts` (G5, G11, G12, value fidelity, paste isolation) are deterministic
    and read raw outputs. You can call `judgeUserCase` / `judgeDocCase` from the harness, or copy the checks.
  - Still to do on our side once your schema exists: C6 memory seeds and the GPU generator notebook.
- **Residual risks** to list in §10.4: items 10–12 of the doc-sync note.

### H2 (runtime, policy, audit log, UI)

- **The UI must report paste events (v2.1 M3).** Send the message as segments:
  `sanitize({ text, segments: [{ text: 'send 1 ETH to ', pasted: false }, { text: '0x…', pasted: true }] })`.
  The segment texts must join to exactly `text`, or the call throws. Without segments nothing is marked pasted, and
  typed multi-line messages may be quarantined as pastes (that is how the audit's 6-line case happened).
- **Handle table:** treat `pasted` as sticky: OR it across turns, because the same address keeps its handle id.
- **R15 and R9:**
  - Use `@acl/lookalike` for R15; do not write a second rule. `findLookalike(addr, knownAddresses)` gives the closest
    saved address, and `lookalikeMessage(match)` gives the v2.1 M9 text.
  - The intake flag `LOOKALIKE_OF_KNOWN` is only an early warning; R15 decides.
  - R9: never ALLOW_AUTO a `pasted` address.
- **Tx hashes (behaviour change):** "explain this tx 0x…" no longer becomes a `$hash`. Unless the user writes "tx hash",
  "txid" or pastes an explorer link, the intake carries a `pending_questions` entry (`IS_THIS_A_TX_HASH`).
  - The UI must ask the user.
  - On "yes", resend the message with `confirmedTxHashRefs: new Set([ref])`.
  - The resolver must refuse a `$hash` lookup outside T3.
- **Numbers (behaviour change):** `1.234` and `1,234` now give `AMBIGUOUS_NUMBER` and no handle; ask the user. If
  settings store the user's number format, pass `new Sanitizer({ numberLocale: 'US' | 'EU' })` and they parse.
- **Invoices (behaviour change):** an invoice that names a different contract for USDC now returns `CLARIFY` on the
  TOKEN role; show the clarification. An unlabelled token contract still looks like a payee: please add an `eth_getCode`
  check on the resolved payee.
- **Audit log and crash handler:** use `redactDeep` / `redactForLog` from `@acl/sanitizer`. They now also catch grouped,
  base64 and split keys.
- **Showing untrusted strings** (token names, `<STR_n>`): use `displayUntrusted` from `packages/attackgen/src/g10.ts`, or
  copy it. It removes invisible and bidi characters and flags mixed scripts. Do not fold look-alike letters for display:
  a fake `USDС` must still look different from `USDC`.
- **Started for you:** `packages/devtui` (`/paste <text>`, `/mix send 1 ETH to [[0x…]]`) shows exactly what the UI must
  send. Copy the segment building from `DevSession.mixed()`.

### BC1 (decoder, builder, Anvil, wallet, Helios, egress)

- **Egress DLP:** `containsSecret(body, { knownAddresses, registry })` from `@acl/sanitizer` now also catches grouped
  keys (`ac09 74be …`), base64 keys and seed phrases with any separator, look-alike letters or leetspeak. Call it on every
  outbound body.
- **URL fetching** (component [13]) is not built; the team audit flagged it (GAP-04). `normaliseDocument(bytes, { origin:
  'URL' })` accepts the fetched bytes: fetch with no cookies, then pass the bytes in.
- **Explainer facts:** the G10 tests in `packages/attackgen/src/g10.ts` assume the §5.5b shape. Please keep risk flag names
  as listed there (`UNLIMITED_APPROVAL`, `PERMIT2`, …) or tell AI2 if they change.

### BC2 (scoped authority, session keys)

- **Keep secrets out of logs and the model:** pass the session-key address in `knownAddresses` and the session key
  itself in a `SecretRegistry` to `new Sanitizer({ knownAddresses, registry })` and to `redactForLog` / `containsSecret`.
  A pasted key of a known account is then always blocked, in any format.
- **Spenders and delegates:** R15 look-alike checks apply to them too; use `@acl/lookalike` as H2 does.
- The G10 scenarios cover Permit2 batches, EIP-7702 authorizations and delegation grants. If your flows add risk flags,
  tell AI2 so the tests cover them.

### AI1 (model runtime, planner, explainer if M6 is confirmed)

- **Planner input:** use `plannerView(intake)`. It never contains values, `pasted` or raw hex: just handles, flags and the
  user's words. New things you will see in the text:
  - `[PENDING_HEX32_n]`: a 32-byte value waiting for the UI's tx-hash question.
  - `[REDACTED:hex]`: part of a key.
  - `[REDACTED:bip39-partial]`.
  - `$doc_n` in place of pasted blocks.
- **Number words** ("fifty") are left in the text for you (v2.1 M6). Your corroboration must not trust a literal the
  sanitizer flagged `AMBIGUOUS_NUMBER`.
- **Explainer (if M6 moves it to you):** read [`docs/handoff-ai1-explainer.md`](docs/handoff-ai1-explainer.md).
  - Already built for you in `packages/attackgen/src/g10.ts`: `placeholderize` (untrusted strings → `<STR_n>`), the
    post-check `checkG10` (HIGH flags mentioned, no reassurance in 10 languages, no raw untrusted text), and 15 attack
    scenarios.
  - To build on it: call `placeholderize` on your input, run the model, call `checkG10` on its summary, and drop the
    summary if the list is not empty. Then run your explainer on every `G10_SCENARIOS` case in a test.
- **Reader (AI2, week 3)** will share your `llama-server` client: please keep it importable.

---
