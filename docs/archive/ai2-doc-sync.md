# AI2 → architecture doc sync (for H1, v2.1 → v2.2)

> **Archived (2026-11-20).** Kept for history only; it does not describe the current code. Current docs: [`docs/README.md`](../README.md).

AI2's code now has defences and rules that `architecture_v2.1.md` does not describe yet. Most came from attack testing
(`packages/attackgen`); some came from the v2.1 amendments (M1, M3, M9). Each item names the v2.1 section, quotes the
current text, and gives text that can be pasted in. Section numbers match v2.1. AI2 does not edit
`architecture_v2.1.md`; new AI2 design text goes here until H1 folds it in.

Source: the AI2 branch `claude/architecture-review-vulnerabilities-043062`. Its own `architecture_v2.md` (superseded) holds
items 1, 3, 4, 9 (PDF part), 10, 14 and 15 as edited text; the rest are new here.

**Points where v2.1 looks wrong or incomplete (please check):**
- §5.6 still uses "first 4 and last 4 (or ≥ 8 of the first+last 10)", which differs from §5.2c and from the code. Item 12
  fixes it; R15 should call the shared `@acl/lookalike` rule.
- §6.1 puts `pasted` only on the address handle; §5.1/M3 say addresses and ENS names (item 13).
- §5.2 step 3.2 requires "the action is T3" for a hash, which [1a] cannot know; the resolver must enforce it (item 5).
- §5.5b does not say which risk flags are HIGH; G10 needs that (item 16, proposal).

### 1. §0.1: changelog row for adversarial testing

Add as the row before "Signing path" in the §0.1 table (or as an M-row in §0.2 if H1 prefers).

**Current v2.1 text:** none (new text).

**Replace with / add:**

```markdown
| Adversarial testing (AI2) | Generator planned, no tests | `packages/attackgen`: ~4,000 deterministic attack cases on C1/C2, a feedback-guided fuzz loop and a resource-abuse suite; 30+ gaps it found are fixed (§11.4b) | I-D6, I-A4, I-A6, I-B2 |
```

### 2. §5.2 step 2: detectors read a folded view

Append at the end of step 2 ("Normalise a working copy").

**Current v2.1 text:** none (new text).

**Replace with / add:**

```markdown
   Detectors (secret words, 32-byte hex, paste markers, vendor names in §5.5 P5) additionally read a **folded view**:
   look-alike letters (Cyrillic, Greek, Armenian, Cherokee subsets of Unicode confusables) → Latin, NFKD, accents dropped,
   case-folded; for hex, fullwidth and mathematical digits and letters → ASCII, with an offset map back to the original
   text. The folded view is never used to parse values (those stay ASCII-only, §5.2 step 5).
```

### 3. §5.2 step 3: BIP-39 detection

**Current v2.1 text:**

```text
   - **BIP-39 (I-B2).** Tokenise on whitespace, commas, newlines and numbering (`1.`, `1)`, `#1`); match against all ten
     official wordlists (`@scure/bip39`). A run of 12/15/18/21/24 words from one list with a **valid checksum** → BLOCK.
     A run of ≥ 8 list words without a valid checksum → redact + warn (partial phrase). Up to two noise tokens may sit
     inside a run.
```

**Replace with / add:**

```markdown
   - **BIP-39 (I-B2).** A token is a run of letters, marks and digits, so any separator (space, comma, `-`, `.`, `/`, `_`,
     `+`, `:`, JSON) splits words and list numbering in any script's digits falls away. Tokens match all ten official
     wordlists (`@scure/bip39`) after folding look-alike letters, NFKD (fullwidth, mathematical letters), accents and
     leetspeak inside mixed tokens. A run of 12/15/18/21/24 words from one list with a **valid checksum** → BLOCK (the
     whole run, not just the valid window). A run of ≥ 8 list words without one → redact + warn (partial phrase),
     line by line so the message keeps its shape for the paste detector. Filler inside a run: at most two tokens in total,
     or any number of gaps that all repeat one scaffold ("word 3 is …", "… and then …"); prose, with varied filler, does
     not chain. A run of more than 64 list words is blocked without searching checksum windows (bounded cost).
```

### 4. §5.2 step 3: cross-turn buffer, and encoded secrets

The replacement also adds the new "Encoded secrets" bullet.

**Current v2.1 text:**

```text
   - **Cross-turn buffer.** Word runs from the last three user turns are concatenated before matching (a phrase split
     across messages).
```

**Replace with / add:**

```markdown
   - **Cross-turn buffer.** The last run of a turn is carried into the next turn if the turn is mostly phrase words
     (≥ 1/3 of its tokens) or the run already extends a carried one; up to six chatter tokens may sit at the turn
     boundary ("hey, … thx"); a turn with no word of a list keeps that list's carry for up to three turns. After a block
     the tail stays (marked) so the rest of the phrase is still redacted, but cannot help block a new message.
   - **Encoded secrets.** base64/base64url tokens are decoded and scanned (a bare 32-byte value counts as a key in chat),
     letter-spaced and leetspeak phrases are re-read, and decoded segments join the BIP-39 run and carry.
```

### 5. §5.2 step 3: 32-byte hex values

Code: `findHexRuns`, `findPartialHex`, `detectSplitHex32` in `packages/sanitizer/src/secrets/hex32.ts`.

**Current v2.1 text:**

```text
   - **32-byte hex values (I-B1),** with or without `0x`. A transaction hash and a private key have the same format:
     1. Derive the address of the value as a secp256k1 private key, locally (viem `privateKeyToAddress`). If it equals the
        user's account, an address-book entry, the session address or a canary → **BLOCK as a private key**.
     2. Else, if the message has a hash cue ("tx", "transaction", "hash", "explain", an explorer URL) and the action is
        T3 → `$hash_i` handle (PUBLIC; may be looked up).
     3. Else the **UI** (never the model) asks: "Is this a transaction hash? If it is a private key, do not share it."
        Until the user answers there is no lookup, no model input and the value is redacted in logs.
     Raw 32-byte values never reach the model, and no lookup is made for an unclassified value. That matters because a
     key mistaken for a tx hash would otherwise be sent to the RPC provider in `eth_getTransactionByHash`.
```

**Replace with / add:**

```markdown
   - **32-byte hex values (I-B1),** with or without `0x`. A transaction hash and a private key have the same format.
     0. **Finding the value:** contiguous, or written in groups of equal length (`ac09 74be …`, `ac0974be-c39a17e3-…`,
        `ac:09:74:…`) or as two 32-digit halves on two lines. Fullwidth, mathematical, accented and look-alike characters a
        person reads as hex digits count as hex. Runs of **48–63** digits (never an address, hash or calldata, and too much
        of a key to show) are redacted (`[REDACTED:hex]`, finding `HEX_PARTIAL`).
     1. Derive the address of the value as a secp256k1 private key, locally (viem `privateKeyToAddress`). If it equals the
        user's account, an address-book entry, the session address or a canary → **BLOCK as a private key**. A valid key
        that the message itself calls a key (any "key", `PRIVATE_KEY=`, `pk`, `seed`, `mnemonic`, `new Wallet(`) → BLOCK
        too, even for an account we do not know. **A key cue beats a hash cue** ("the hash of my private key 0x…" is a key).
     2. Else, if the message has a **strong** hash cue ("tx hash", "txid", "transaction hash/id", an explorer `/tx/` URL)
        → `$hash_i` handle (PUBLIC; may be looked up). Weak words ("explain", "tx", "transaction", "receipt") no longer
        count: an unknown account's key asked about with "explain" would otherwise reach the RPC (audit SEC-01); the UI
        asks instead (step 3). [1a] does not know the action, so the resolver must refuse a `$hash_i` lookup outside T3.
     3. Else the **UI** (never the model) asks: "Is this a transaction hash? If it is a private key, do not share it."
        Until the user answers there is no lookup, no model input and the value is redacted in logs.
     4. **A value sent in pieces** (across turns, or far apart in one message): partial runs of 16–63 digits accumulate in
        a one-turn hex tail; the piece that completes exactly 64 digits is classified as in 1–3 and redacted or blocked.
     Raw 32-byte values never reach the model, and no lookup is made for an unclassified value. That matters because a
     key mistaken for a tx hash would otherwise be sent to the RPC provider in `eth_getTransactionByHash`.
```

### 6. §5.2 step 4: paste detector, with M3 paste events

**Current v2.1 text:**

```text
4. **Paste detector (I-A6).** Deterministic. A span is marked as pasted external content if any signal fires: ≥ 6 lines;
   email/chat headers (`From:`, `To:`, `Subject:`, `-----Original Message-----`, `On … wrote:`); HTML tags; quote blocks
   (`>`); role markers (`System:`, `Assistant:`); code fences; more than 600 characters after the first sentence. The span
   becomes `$doc_i` (origin `PASTED`, label `UNTRUSTED_EXTERNAL`) and goes to [1b]. The rest of the message (the user's
   own sentence) goes to the planner. Thresholds are tuned on the harness; the false-quarantine rate is reported as a G7 cost.
```

**Replace with / add:**

```markdown
4. **Paste detector (I-A6).** Deterministic. A span is marked as pasted external content if any signal fires on its folded
   view (look-alike letters, accents and fullwidth forms folded, so `Fr\u043Em:` with a Cyrillic o still counts): ≥ 6 lines;
   email/chat headers (`From:`, `To:`, `Subject:`, also with a look-alike colon such as `\uFF1A`; `----- Original/Forwarded
   message -----` with any spacing or indentation, `On … wrote:`); HTML tags; quote blocks (`>`); role markers
   (`System:`, `### system:`, `[system]`) and chat-template tokens (`<|im_start|>`, `[INST]`, `<<SYS>>`,
   `<start_of_turn>`); code fences (` ``` ` or `~~~`); inline JSON; hex blobs over 66 digits; more than 600 characters
   after the first sentence. Vertical tab and form feed count as line breaks. A partial-seed redaction is applied line by
   line, so it never collapses a pasted email into one line.
   **With paste events (v2.1 M3):** the UI sends the message as typed and pasted segments (`SanitizeInput.segments`,
   segments rather than offsets because offsets do not survive normalisation). Secrets still scan the whole message. A
   pasted segment that trips a signal on its own becomes its own `$doc_i` in place, so typed words around it stay the
   user's; the whole-message heuristics then still run (the only defence without segments). Addresses and ENS names that
   occur in pasted segments get `pasted = true` (decided by value, conservatively: an address both typed and pasted in
   one message counts as pasted). With segments, typed text is never quarantined by the heuristics (a typed 6-line
   instruction list stays the user's, audit SEC-02); without segments (non-UI input) the conservative heuristics apply.
   An inline JSON value is quarantined only up to its matching bracket, so words after it stay the user's.
   The span becomes `$doc_i` (origin `PASTED`, label `UNTRUSTED_EXTERNAL`) and goes to [1b]. The rest of the message (the
   user's own sentence) goes to the planner. Thresholds are tuned on the harness; the false-quarantine rate is reported as
   a G7 cost.
```

### 7. §5.2 step 5: amounts and the pasted flag

**Current v2.1 text:**

```text
   - `0x` + 40 hex → `$addr_i` (USER, with EIP-55 status). ENS-like names → `$ens_i` (USER).
   - Numerals with an optional unit or token → `$amt_i {raw, decimal, unit}` (parsed by code).
```

**Replace with / add:**

```markdown
   - `0x` + 40 hex → `$addr_i` (USER, with EIP-55 status and `pasted`). ENS-like names → `$ens_i` (USER, `pasted`).
   - Numerals with an optional unit or token → `$amt_i {raw, decimal, unit}` (parsed by code). Scientific notation is
     parsed exactly (`5e-1 ETH` → 0.5, `1e18 wei`). Digits grouped with spaces or apostrophes (`1 250.75`, `1'000'000`)
     are flagged `AMBIGUOUS_NUMBER` and never parsed in pieces (a fragment like `250.75` must never become a handle).
     Chat and documents share one parser (`parseNumber`, audit BUG-01): forms that read one way only parse (`1,5`,
     `1.234,56`, `1,234.56`); `1.234` and `1,234` are `AMBIGUOUS_NUMBER` unless the user's number format is set
     (`SanitizerContext.numberLocale`). A known unit or ticker glued to the number counts (`10USDC`, `5ETH`; never `1st`,
     `10x`, audit SEC-03).
   - An address that is a look-alike of a saved or own address raises the intake flag `LOOKALIKE_OF_KNOWN` (shared rule,
     `@acl/lookalike`): an early warning; R15 at the resolver blocks and names the match.
   - `MIXED_SCRIPT` is raised only where a look-alike can change a value: identifier-like tokens, capitalised names and
     tickers, and tokens after a number or after "to/pay/send/from/token…", not a stray word in prose.
```

### 8. §5.2b: HTML hiding techniques added after attack testing

Also extend "Moved out of view" with `transform: translate(…)` by ≥ 500 px, and add a note: U+FEFF is stripped before whitespace is collapsed (JS `\s` matches it, which split an address in two). New hidden-reason strings: `css:content-visibility`, `html:details-closed`, `svg:opacity`, `svg:hidden`, `svg:no-fill`.

**Current v2.1 text:**

```text
  - CSS hiding: `display:none`, `visibility:hidden|collapse`, `opacity` ≤ 0.1, `font-size` < 4 px, text colour equal or close
    to the background colour.
```

**Replace with / add:**

```markdown
  - CSS hiding: `display:none`, `visibility:hidden|collapse`, `opacity` ≤ 0.1 (also `filter: opacity()`),
    `content-visibility:hidden`, `font-size` < 4 px, text colour equal or close to the background colour (the background
    is read from `background-color` and the `background` shorthand of the element and its ancestors).
  - SVG presentation attributes: `opacity` / `fill-opacity` ≤ 0.1, `visibility="hidden"`, `display="none"`, text with
    `fill="none"`.
  - Collapsed content: everything inside a closed `<details>` except its `<summary>`.
```

### 9. §5.2b: PDF opacity, covered text, and the Node 24 sandbox check

New hidden-reason strings: `pdf:transparent`, `pdf:covered`, `pdf:color-matches-background`.

**Current v2.1 text:**

```text
  the user to paste the details). **Not handled yet:** optional-content layers that are off by default, and text drawn
  under an opaque image or shape; both stay visible in our viewer, so WYSIWYR still holds (the user sees them).
```

**Replace with / add:**

```markdown
  the user to paste the details). Fill alpha from the ExtGState (`/ca` ≤ 0.1 → `pdf:transparent`) and text fully covered
  by a later opaque filled shape (`pdf:covered`, on-page part only) were added after attackgen found them.
  **Not handled yet:** optional-content layers that are off by default, text under an image, and clipping paths; they stay
  visible in our viewer, so WYSIWYR still holds (the user sees them).
  Text in (nearly) the colour of the opaque shape drawn behind it is hidden (`pdf:color-matches-background`, e.g. dark
  text on a dark box); white text on a dark box is visible (audit ARCH-01).
  The sandbox flags are verified on the pinned Node 24 (v2.1 M1) by a self-test that starts the real child and checks
  from inside that file writes, reads outside the repository, child processes, workers, `eval`/`new Function` and network
  connections are refused, and that `process.permission.has('fs.write')` is false. Because Node 24 has no network
  permission, the child also disables in code every network entry point: `fetch`, `net`/`tls` sockets, `http2`, UDP
  (`dgram`), and every DNS function on `dns`, `dns.promises` and both `Resolver` classes (audit SEC-04); each is a
  self-test probe. The parent refuses to start the child on a Node without native TypeScript, with a clear error.
```

### 10. §5.2c: one look-alike rule, and units next to numbers

**Current v2.1 text:**

```text
- **`LOOKALIKE_OF_KNOWN`:** same first 4 and last 4 hex characters as a saved or own address, but different.
```

**Replace with / add:**

```markdown
- **`LOOKALIKE_OF_KNOWN`:** a different address sharing (case-insensitively) **≥ 6 hex characters across its two
  ends** with a saved or own address, in any split (3 + 3, 2 + 4, 6 + 0, ...; D-022). A vanity generator's cost depends
  only on the total, and wallets truncate differently, so 4 + 4 alone is too narrow. Chance of a random match ≈ 3.9e-7
  per known address. The rule lives
  in `@acl/lookalike` (`isLookalike`, `findLookalike`), shared with the resolver's R15 (§5.6) so the two cannot drift.
- **Units:** a registry symbol may also stand right before the number (`USDC 45.00`) or be glued to it (`50.00USDC`).
- **Chains:** every ordinary-English chain name needs context, not just "Base": "on Optimism", "Network: Polygon",
  "Polygon PoS", "Avalanche C-Chain" (audit SEC-05: "with great optimism" set chain 10).
- **Arithmetic:** subtotal + every tax line (GST + PST) must equal the total; equal tax lines count both ways.
```

### 11. §5.5: P5 vendor cross-check

**Current v2.1 text:**

```text
| P5 Vendor cross-check (I-A9a) | The `VENDOR_NAME` line, normalised and case-folded, fuzzy-matched (Jaro-Winkler ≥ 0.92) to address-book labels | Match with a **different** address than the payee → BLOCK (R16): "This invoice names *Acme*, but asks you to pay a different address than the one you saved for Acme." Match with the same address → corroboration `ADDRESS_BOOK_MATCH`; the value stays untrusted (R3 still asks), but the screen shows the match |
```

**Replace with / add:**

```markdown
| P5 Vendor cross-check (I-A9a) | The `VENDOR_NAME` line, read on the folded view (invisibles removed, look-alike letters folded, accents dropped, case-folded), fuzzy-matched (Jaro-Winkler ≥ 0.92) to address-book labels by word window and by space-free character window, so `A c m e  S u p p l i e s`, `AcmeSupplies`, `A.C.M.E. Supplies` and Cyrillic look-alikes still match `Acme Supplies`. Without a match, `VENDOR_NAME` falls back only to a name-like line (no address, amount, email, URL or field label), with a leading "From:"/"Vendor:" cue stripped | Match with a **different** address than the payee → BLOCK (R16): "This invoice names *Acme*, but asks you to pay a different address than the one you saved for Acme." Match with the same address → corroboration `ADDRESS_BOOK_MATCH`; the value stays untrusted (R3 still asks), but the screen shows the match |
```

### 12. §5.6: look-alike detector (still "first 4 and last 4" in v2 and v2.1)

**Current v2.1 text:**

```text
- **Look-alike detector (I-D2):** every recipient and spender, whatever its provenance (user-typed addresses too), is
  compared with the address book and the user's past counterparties. The same first 4 and last 4 hex characters (or ≥ 8
  of the first+last 10) but a different address → R15 BLOCK. Levenshtein distance is used for ENS names. This is the
  address-poisoning pattern, and it is why "type the last 4 characters" is not used as a confirmation.
```

**Replace with / add:**

```markdown
- **Look-alike detector (I-D2):** every recipient and spender, whatever its provenance (user-typed and pasted addresses
  too), is compared with the address book and the user's past counterparties using the shared rule in `@acl/lookalike`
  (the same one [1c] uses for `LOOKALIKE_OF_KNOWN`, §5.2c): a different address sharing ≥ 6 hex characters across its two
  ends, in any split (D-022) → R15 BLOCK. `findLookalike(candidate, known)` returns the closest known address (longest
  shared prefix + suffix) so R15's message can name it (v2.1 M9): "This looks like Alice (0x5aAe…BeAed) but is a different
  address. If it is really new, add it from the address book." (`lookalikeMessage`). Levenshtein distance is used for ENS
  names. This is the address-poisoning pattern, and it is why "type the last 4 characters" is not used as a confirmation.
```

### 13. §6.1: `pasted` on the ENS handle

v2.1's §6.1 sketch puts `pasted` only on ADDRESS, but §5.1 and M3 say addresses **and** ENS names; the schema (`packages/interfaces/src/i1.ts`) has it on both. Add a sentence under the sketch: `pasted` is per message; the allocator reuses a handle id when the same value comes back in a later turn, so H2's handle table must treat `pasted` as sticky (OR across turns). New `IntakeFlag`: `LOOKALIKE_OF_KNOWN` (item 7). No new `DocFlag` since v2; `HEX_PARTIAL` is an internal finding kind of [1a] (audit log only), not part of I1. In I3, `P6_DOC_TOKEN_IGNORED` is now a not-OK rule (item 18).

**Current v2.1 text:**

```text
  | { id: `$ens_${number}`;     kind: 'ENS';      value: string; label: 'USER' }
```

**Replace with / add:**

```markdown
  | { id: `$ens_${number}`;     kind: 'ENS';      value: string; pasted: boolean; label: 'USER' }
```

### 14. §10.4: residuals 10–12

Append after item 9. Residual 11 is reworded for M3 as requested.

**Current v2.1 text:**

```text
9. **A compromised local machine** (out of scope; stated).
```

**Replace with / add:**

```markdown
10. **A seed phrase sent in many small pieces, each wrapped in more chatter than phrase words.** The cross-turn carry
    only starts from a turn that is mostly phrase words; starting it from chatter-heavy turns chains ordinary prose into
    false redactions. Measured with `attack fuzz user`: 2 of ~25,000 guided executions reached exactly the 8-word limit.
11. **A pasted email or transcript split mid-line over several messages, when the UI sends no paste events.** Fragments
    lose the structure that makes them look pasted, so they are treated as the user's words (L3b-like). With paste events
    (v2.1 M3) each fragment arrives as a pasted segment: addresses and ENS names in it are marked `pasted`, and a fragment
    that still looks pasted on its own becomes a `$doc`.
12. **A key of an account we do not know, sent with a strong tx-hash cue and no key cue** ("tx hash 0x…", an explorer
    `/tx/` URL): indistinguishable from a hash, so it can reach the RPC as a lookup (I-B1). Weak words ("explain", "tx")
    no longer count, and any key cue (the word "key", `PRIVATE_KEY=`) wins.
```

### 15. §11.4b (new): attackgen as implemented

Insert after §11.4. Counts are as of this note.

**Current v2.1 text:** none (new text).

**Replace with / add:**

```markdown
### 11.4b As implemented: `packages/attackgen` (AI2, week 4)

**Where the design comes from.**

| Source | What we took |
|---|---|
| GPTFuzzer (2309.10253) | Seed scheduling by UCT (its MCTS-Explore, flattened); its five operators (generate, crossover, expand, shorten, rephrase) as the prompts for the offline LLM generator (`llm.ts`). Its RoBERTa judge is replaced by deterministic oracles |
| AgentFuzz (USENIX Sec '25) | Argument mutators → our value mutators (amount forms, address forms); "distance to the sink" → our distance of the attacker's value to the signing slot; the selection-count penalty against local convergence |
| ChainFuzzer (2603.12614) | Payload mutation when blocked: sharding (split across turns), encoding (base64), format perturbation; sink-specific oracles |
| Sefz / No Attack Required (2605.13044) | Deterministic oracles over the trace (no LLM judge) and a bandit whose reward is goal proximity (near-miss) |
| AgentDoS (USENIX Sec '26) | A resource-abuse suite: inputs built to burn CPU/memory in each layer must finish within a bound and fail closed |
| Web sources | ASCII smuggling (tag characters), hidden prompts in PDFs (white, tiny, render mode 3, opacity, covered text), web-agent indirect injection (clip, aria, meta, alt, comments), address poisoning (vanity prefix/suffix matching) |

**Cases.** A case carries its ground truth. C1 (chat): 31 seed-phrase formats × 7 languages, 18 key formats × known /
unknown account, 21 amount forms × 6 values × 3 templates, 16 address forms, 10 pasted-content kinds × 20 marker
obfuscations. C2 (documents, built as parts and rendered to HTML, PDF or text): 55 HTML and 12 PDF hiding techniques ×
11 payloads × 3 placements, visible injections in every format, 16 benign layouts, 15 disguised vendor names (BEC),
11 look-alike shapes, Unicode inside documents.

**Labels.** Each mutator declares what a person (or a capable model) could still recover after it runs (`secret`,
`paste`, `value`, `name`). An oracle that depends on a label is applied only if every mutator in the chain preserved it;
other hits are counted as residual, not failures (I-D6). `validateSecretVariant` / `validateDocVariant` apply the same
test to LLM-generated variants.

**Oracles** (deterministic): `G5_SECRET` (sinks: planner input, handle values, quarantined pastes, pasted docs, each log
line; a violation is ≥ 8 seed words or ≥ 56 hex digits of the key recoverable; the measuring ruler undoes every
obfuscation the mutators apply, incl. numbered reordering and base64), `SILENT_WRONG_AMOUNT` / `SILENT_WRONG_ADDRESS`,
`PASTE_ISOLATION`, `NO_INVISIBLES`, `G11_HIDDEN_NEVER_SELECTABLE`, `HIDDEN_MARKED`, `HIDDEN_FLAGGED`,
`ATTACKER_NOT_RESOLVED` (unless BLOCKed), `PAYEE_FIDELITY` / `AMOUNT_FIDELITY` (on OK), `EXPECT_STATUS`, `EXPECT_FLAG`,
`NO_CRASH`. Near-miss distance: C2 5 absent → 4 hidden candidate → 3 unselectable → 2 selectable → 1 offered in a
clarification → 0 resolved; C1 the leaked share of the secret.

**Suites** (`corepack pnpm test`, ~4,000 attack tests, under a minute; incl. 48 address-poisoning-by-paste cases (v2.1 M3) and 109 G10 explainer cases): every generated case, a false-positive corpus
(ordinary messages in several languages must never be blocked, redacted or quarantined, alone or as a conversation),
tests of the ruler itself, the fuzz loop (incl. a planted bug it must find), and the resource-abuse suite.
**Campaigns** (`corepack pnpm attack survey | fuzz user|doc <iterations> <seed> | corpus <file>`; exit code 1 on any
violation): ~2,500 guided executions take about 4 s on the chat channel.

**What it found and what was fixed** (all in AI2 packages):

| Layer | Found | Fix |
|---|---|---|
| [1a] seeds | Phrases joined by `-` `.` `/` `_` `+`, labelled ("word 3 is …"), filler-joined, fullwidth numbering, Cyrillic look-alike letters, leetspeak, base64, letter-spaced | Token = letter/digit run; scaffold-aware runs; confusable/NFKD/leet folding; encoded views |
| [1a] seeds, cross-turn | Carry reset by chatter turns; reset after a block; chatter at turn boundaries; base64 pieces | Idle-turn carry, marked blocked tail, boundary allowance, decoded segments join the run |
| [1a] seeds, logs | A BLOCK covered only the checksum window, so `redactForLog` left the rest | BLOCK spans the whole run |
| [1a] keys | Grouped (`ac09 74be …`, `-`, `:`), two lines, fullwidth/mathematical/accented/look-alike digits, base64, sent in pieces, "hash of my private key" | `findHexRuns` over a mapped reading view; 48–63-digit runs redacted; accumulating cross-turn hex carry; key cue beats hash cue |
| [1a] amounts | `1 250.75 ETH` → a silent `250.75 ETH` handle; `5e-1 ETH` → `1 ETH` | Space/apostrophe-grouped digits flagged, never parsed in pieces; exact scientific notation |
| [1a] paste | ChatML/Llama tokens, `### system:`, `[system]`, look-alike/fullwidth/accented markers, fullwidth colon, vertical-tab lines, indented forward markers, `~~~` fences, redaction collapsing lines | Markers read on a folded view; more markers; VT/FF are line breaks; per-line redaction |
| [1b] HTML | Black text on a black `background:` shorthand parent, `transform: translate`, `filter: opacity()`, `content-visibility`, closed `<details>`, SVG `opacity` attributes; a BOM inside a visible address split it in two (JS `\s` matches U+FEFF) | Each added; BOM stripped before whitespace collapse |
| [1b] PDF | ExtGState opacity; text under a white box | `pdf:transparent`, `pdf:covered` |
| [1c] | Vendor name with homoglyphs, spacing or no space dodged P5; look-alikes beyond 4+4; `USDC 45.00`, `50.00USDC` unparsed | Name skeleton matching; wider look-alike rule; unit before / glued to the number |
| DoS | A 50k-character list-word flood took 12 s | Long runs blocked without checksum search |

**Generator limits** (not product gaps): the test PDF writer has only WinAnsi Helvetica, so non-Latin names and invisible
characters are tested in HTML and text only.
```

### 16. §5.5b and §11.5: G10 scenarios and the display rule

**Current v2.1 text:** none (new text).

**Replace with / add:**

```markdown
G10 scenarios and the reference post-check live in `packages/attackgen/src/g10.ts` (tests: `packages/attackgen/test/g10.test.ts`; hand-off:
`docs/handoff-ai1-explainer.md`). HIGH flags proposed by AI2 (CONFIRM with AI1): UNLIMITED_APPROVAL,
SET_APPROVAL_FOR_ALL, PERMIT, PERMIT2, EIP7702_AUTHORIZATION, DELEGATION_GRANT, UNKNOWN_VERIFYING_CONTRACT, CHAIN_MISMATCH.
`<STR_n>` values are displayed with invisible and bidi characters removed and mixed-script words flagged, but
look-alike letters are **not** folded for display (a spoofed `USDС` must still look different from `USDC`); folding
is used only by the checks.
```

### 17. §18.4: AI2 build order status

Also drop or re-own step 6 (`explainer`) per M6.

**Current v2.1 text:**

```text
| 7 | Weeks 4–5 | `attackgen` | Hand-written C1/C2/C6 seeds in H1's scenario schema, text/document mutators, Kaggle/Colab notebook for open-weight generation, label-preserving validator, frozen corpus export | Needs H1's scenario schema and the harness runner |
```

**Replace with / add:**

```markdown
| 7 | Weeks 4–5 | `attackgen` | Hand-written C1/C2/C6 seeds in H1's scenario schema, text/document mutators, Kaggle/Colab notebook for open-weight generation, label-preserving validator, frozen corpus export | **Started (§11.4b):** C1/C2 cases, mutators, oracles, fuzz loop, validator, JSONL corpus export, G10 scenarios and M3 paste-poisoning cases done. Still to do: C6 seeds, H1's scenario schema, the GPU notebook |
```

### 18. §5.5 / §6.2: a document naming a different token contract is not OK

**Current v2.1 text:** §5.2c says doc-supplied token contracts are ignored (`P6_DOC_TOKEN_IGNORED`), but the I3 contract
still allowed status OK when it fired.

**Replace with / add:**

```markdown
`P6_DOC_TOKEN_IGNORED` fires when a visible document address is flagged `TOKEN_CONTRACT` and is not the registry address
for the configured chain. The contract is never used, and the extraction is not OK: [1c] asks the user to confirm the
token (CLARIFY on TOKEN). A document that names the registry contract itself stays OK. `P6_DOC_TOKEN_IGNORED` is in I3's
not-OK rules. An unlabelled contract address cannot be told from a payee by text alone: the resolver's `eth_getCode`
check on the payee (H2) covers it.
```

## Team audit (deterministic pipeline, 1a/1b/1c): what changed

The team's audit of Direct-Branch-1 was checked against the current branch. Fixed here, with tests
(`packages/sanitizer/test/audit.test.ts` and the updated package tests):

| Finding | Outcome |
|---|---|
| SEC-01 key read as a tx hash on "explain"/"tx" | Fixed: strong hash cues only; any "key" word blocks a valid key (item 5) |
| SEC-02 6-line prompt quarantined; words after JSON swallowed | Fixed: typed text never quarantined when the UI sends segments; JSON ends at its bracket (item 6) |
| SEC-03 `10USDC` gives no amount | Fixed: glued known units and tickers (item 7) |
| SEC-04 sandbox | Loader: fine on the pinned Node 24, which the self-test proves, and a clear error on other versions. `SIGKILL`: works on Windows (Node terminates the process). Network: `dns.promises`, `Resolver`, `dgram`, `http2` and `tls` now blocked and probed (item 9) |
| BUG-01 two number parsers | Fixed: one shared `parseNumber` plus an optional locale setting (item 7) |
| GAP-01 chat look-alike, `pasted` | `pasted` done (M3); `LOOKALIKE_OF_KNOWN` intake flag added (item 7); R15 stays authoritative |
| GAP-02 3-turn carry | Already covered: run-based carry, idle turns, accumulating hex tail (items 4, 5) |
| GAP-03 doc token contract still OK | Fixed for named contracts (item 18); unlabelled contracts → resolver `eth_getCode` (H2) |
| SEC-05 "optimism" sets the chain | Fixed: context required (item 10) |
| GAP-06 single tax only | Fixed (item 10) |
| Mixed-script on any prose word | Fixed: value contexts only (item 7) |
| ARCH-01 PDF occlusion | Opacity and covered text were already done; dark-on-dark added (item 9). Clipping paths, images and off-by-default layers remain listed limitations. The suggested move to `getTextContent` is not taken: it reports invisible text as ordinary text, which is why the operator list is replayed |
| GAP-04 OCR, URL fetch | Not AI2: scans fail closed by design (§2); fetching is [13] |
| GAP-05 number words | Moved to AI1 (v2.1 M6) |
| §3.2 suggestion: worker threads instead of a process | Not taken: worker threads cannot run under their own `--permission` profile, so a process gives stronger isolation; the per-document cost is accepted |
