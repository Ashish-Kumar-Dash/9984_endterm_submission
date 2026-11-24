# What is novel in MP2

**MP2 — a user-controlled AI access layer for an Ethereum wallet**
Inter IIT Tech Meet 15.0 · Ethereum Foundation problem statement

Every claim below points at the code that implements it, and §17 lists the test that proves it. Anything with no
passing check behind it is marked as code-only instead of being written as if it were verified — a novelty document
that overclaims is worth less than one that is precise.

**The thesis in one sentence:** the model never writes a transaction. It returns *references* into a table that only
deterministic code can read, every value that reaches a signature is injected by that code, and the origin of each
value is an authorisation input rather than a footnote.

Around that spine sit five second-order choices that are just as load-bearing: the built transaction is decoded twice
by independent implementations (§6), a document is judged by how it renders rather than by its text (§7), a read can
be checked against a state root two providers agreed on (§9; off by default), the session key sits in another process
that signs exactly one shape of transaction (§10), and the log still verifies after retention deletes its beginning
(§13).

**What runs where.** Three of the pieces below are not on the path a first-time user gets (a plain MetaMask account on
a public RPC), and each section says so: the on-chain outcome assertion (§5) is built only for an account that sends
its calls atomically (an EIP-7702 smart account); account proofs (§9) are a setting that is off by default; and the
signer process (§10) holds the session key only, which exists once the user grants a session permission. On the
default path the checks before a signature are the handle-only plan, the three policy runs, the two decoders and the
digest; the wallet's own signature is the user's, and the mined transaction is compared with the approved one
afterwards (K6).

---

## The claim set in numbers

| Quantity | Value | Where |
|---|---|---|
| Policy rules / verdict levels | 18 (`R1`–`R18`) / 5, highest wins | `interfaces/src/invariants.ts`, `rules.ts:6` |
| Policy evaluations per request | 3, the last inside `confirm()` | `pipeline.ts:617,754,799` |
| Independent calldata decoders | 2, plus ethers as a third fallback | `verifier.ts:58,67-99` |
| Things inside the approval hash | 3: the call, the spec, the screen | `digest.ts:64` |
| Tools an agent can reach | 4, none of which signs | `gateway.ts` |
| Fee ceiling bound into the digest | 500 gwei | `pipeline.ts:58` |
| Decoy cohort | `k = 8`, sticky across reads | `decoyPadder.ts:255-264` |
| Queued payments for a plain EOA | at most 10 | `transfer-queue.ts:26` |
| Attacks in the ablation | 30, plus 8 benign tasks | `ablation/src/cases.ts` |
| Tests behind this file | 940 across 63 files, 0 failed | measured (§17) |

## Contents

- [The claim set in numbers](#the-claim-set-in-numbers) · [How to read this file](#how-to-read-this-file) ·
  [The whole pipeline in one picture](#the-whole-pipeline-in-one-picture)
- **The spine** — [1. Handles, not values](#1-the-planner-cannot-name-a-value-a-handle-only-intent-ir) ·
  [2. Provenance as authorisation](#2-provenance-is-an-authorisation-input) ·
  [3. Three policy passes](#3-policy-runs-three-times-including-at-the-moment-of-signature) ·
  [4. One digest, three things](#4-one-digest-binds-the-call-list-the-intended-outcome-and-the-screen)
- **What the chain enforces** — [5. Outcome assertions](#5-the-chain-enforces-the-outcome-in-the-same-atomic-batch)
- **What the code verifies** — [6. Two decoders](#6-the-built-transaction-is-decoded-twice-by-different-implementations) ·
  [7. Render-state documents](#7-what-the-page-shows-is-what-the-user-reviews) ·
  [8. Look-alikes](#8-look-alikes-at-any-split-with-vanity-zeros-capped)
- **What leaves the machine** — [9. Egress and proved reads](#9-privacy-as-an-auditable-egress-budget-and-reads-that-carry-proofs) ·
  [10. The separate signer](#10-the-signer-is-another-process-and-it-re-checks-the-bytes)
- **What reaches the model** — [11. Intake](#11-normalise-without-corrupting-and-catch-the-secret-split-across-turns) ·
  [12. Ambiguity](#12-ambiguity-becomes-a-question-never-a-guess) ·
  [14. Agent surface](#14-a-four-verb-capability-surface)
- **What survives time** — [13. Retention](#13-tamper-evidence-that-survives-retention)
- **The argument** — [15. Ours vs assembled](#15-what-is-ours-and-what-is-assembled) ·
  [What we refused](#what-we-deliberately-refused-to-do) ·
  [16. The measurement](#16-the-measurement-that-backs-the-design-argument) ·
  [Attack coverage](#what-each-novelty-is-actually-aimed-at) ·
  [Subsystem index](#where-each-novelty-lives-in-the-code) ·
  [Assumptions and limits](#assumptions-and-where-this-stops) ·
  [17. Claim → proof](#17-each-claim-and-what-proves-it) ·
  [18. The 60-second answer](#18-the-60-second-answer)

---

## How to read this file

Three words carry weight here, and they are used consistently:

- **Test** — a committed test that passes in this working copy.
- **Checked** — a check I ran directly against the working copy (a rig run, `forge test`, a focused run).
- **Code-only** — behaviour that is in the code but has no dedicated test. Nothing in this file is presented as
  verified unless one of the first two applies, and the three exceptions are named in §17.

| Term | What it means here |
|---|---|
| IR | Intermediate representation — specifically the model's handle-only reply (`IntentIR`). |
| Handle | A validated reference such as `$addr_1` or `$amt_1`. It *names* a slot and cannot carry its value. |
| Provenance | The recorded origin of a populated slot — what makes §2 an authorisation input rather than a comment. |
| Taint | A predicate over provenance (`UNTRUSTED_EXTERNAL`, `AGENT_PROPOSED`, or any `selected_by`) that changes the verdict. |
| TOCTOU | Time-of-check to time-of-use: the state checked at approval is not the state at signature. |
| K1 | The verifier's calldata-decode check (§6). |
| `[S]` | The isolated signer child process (§10). |
| WYSIWYR | "What you see is what you review" — the §7 property. |
| EOA | Externally owned account, with no native atomic batching — which is why §12 has a queue at all. |
| MPT | Merkle Patricia Trie, the structure an `eth_getProof` is checked against (§9). |

---

## The whole pipeline in one picture

This is the order the code actually runs in. Each arrow is a place where the request can be stopped, and every stop is a
named code rather than an exception that might be swallowed.

```
 user words / uploaded document / agent proposal
        |
        v
 sanitizer ...... NFC normalise; strip bidi, tag and zero-width chars; cross-turn BIP-39 carry
        |         a hit ends the request at BLOCKED_SECRET - nothing reaches a model
        v
 docnorm ........ render-state parse (PDF operator replay, CSS cascade) in a Node permission sandbox
        |         hidden text is quarantined with its reasons, never silently deleted
        v
 grounding ...... plannerView() strips every value; the model returns handles only
        |         a number-word amount is re-read from the user's own text or resolves to nothing
        v
 lookalike ...... shared ends >= 6 in any split, leading zeros capped at 3
        |
        v
 policy #1 ...... provenance taint => REQUIRE_EXPLICIT_TAINT_CONFIRM, its own screen
        |
        v
 clarify ........ sum / option chips built from the user's own handles
        |         a plain EOA gets a sequential queue instead of a batch
        v
 builder ........ [assertPre, action, assertPost], atomicRequired
        |
        v
 verifier K1 .... viem vs Foundry cast over the exact bytes; selector bound; EIP-712 hashed twice
        |
        v
 policy #2 ...... re-evaluated over the transaction that will actually be signed
        |
        v
 digest ......... keccak(TAG || core || keccak(spec) || keccak(render model))
        |
        v
 policy #3 ...... at confirm(); stricter now => POLICY_CHANGED, and the signer is never called
        |
        v
 signer [S] ..... another process, DPAPI-sealed key, one accepted transaction shape, 7702 refused
        |
        v
 egress ......... auditable ledger, sticky k=8 cohort; opt-in: two-provider root + in-process MPT proof
        |
        v
 chain .......... smart-account batch: assertPost reverts it if the outcome is not the approved one
                  plain account: the mined transaction is compared with the approved one (K6)
```

---

## 1. The planner cannot name a value: a handle-only intent IR

**`packages/interfaces/src/i1.ts:267`** (`plannerView`), **`packages/interfaces/src/i2.ts:130`** (`IntentIR`).

`plannerView()` projects the typed intake into what the model is allowed to see. It keeps the user's own words and, per
slot, only `{ id, kind }` — plus a unit for amounts, a display label for contacts, a doc origin for documents. It never
carries an address, a transaction hash, a document body or an amount. If the intake was blocked it **throws** instead
of degrading to a permissive view, so no code path hands a halted request to a model.

`IntentIR` is the model's return type, and every slot is a reference with a validated shape: `$addr_1`, `$contact_2`,
`$ens_1`, `$amt_1`, `$doc_1.PAYEE`, `$doc_1.LINE_3.AMOUNT_DUE` (`i2.ts:28-31`). `z.strictObject` means an unknown key is
a parse error — there is no field a model can stuff an arbitrary address into.

**The one exception is deliberate, and it is the sharpest part of the design.** An amount may be given as
`{ kind: 'literal' }`, but only in **number words, never digits** (`i2.ts:60-61`, `WORD_LITERAL_RE`). The resolver does
not take that at face value: `corroborateLiteralWords(slot.value, intake.text, intake.flags)`
(`packages/wallet-access-layer/src/resolver.ts:1504`) re-parses the words and requires them to appear in the **user's
own** text. On any mismatch it raises `WORDS_TO_NUMBER_MISMATCH` and resolves **no amount at all**, and a corroborated
literal is stamped `provenance: 'USER', selected_by: null` (`resolver.ts:1514-1521`) — the user's value, not the
model's.

So the model can say "fifty" only when the user wrote "fifty". It cannot introduce a number, and it cannot convert one.

---

## 2. Provenance is an authorisation input

**`packages/policy/src/policy.ts:28,44`** (R3), **`:173`** (R18), **`packages/interfaces/src/rules.ts`**.

Every populated slot carries where it came from, and the set is closed rather than free text (`Provenance` in
`packages/interfaces/src/primitives.ts:86-99`): `USER`, `ADDRESS_BOOK`, `ADDRESS_BOOK_FROM_EXTERNAL`, `CHAIN_VERIFIED`,
`AGENT_PROPOSED`, or a document source (`UNTRUSTED_EXTERNAL` with `doc_id`, `sha256`, `block_id` and a character span).
`policy.ts:28` turns that into a predicate — a slot is tainted if its label is untrusted, if the agent proposed it, or
if it has *any* `selected_by`, which is how a trusted value that a document *chose* is still caught — and R3 (`:44`)
turns the predicate into a verdict. Two requests with the same recipient and the same amount get different outcomes
depending on provenance alone.

The label is also a capability, not a decoration: `TRUSTED_FOR_R3` admits `USER`, `ADDRESS_BOOK` and
`ADDRESS_BOOK_FROM_EXTERNAL` to a normal confirmation, while `TRUSTED_FOR_R9` — the auto-approve path — admits only
`USER` and `ADDRESS_BOOK` (`primitives.ts:66-69`). A contact imported from an external source is therefore allowed to be
*paid* after a click and is still not allowed to be paid *automatically*. Derived values take the worst label of their
inputs (`joinLabels`, `LABEL_RANK` at `primitives.ts:103`), so provenance cannot be laundered by computing on it.

We gave it its own verdict level, `REQUIRE_EXPLICIT_TAINT_CONFIRM` (`rules.ts:6`), rather than folding it into
"confirm". It renders as a different screen (`packages/orchestrator/src/pipeline.ts:303`,
`confirmation: 'TAINT_EXPLICIT'`) because "this address came from a web page" is different information from "this
transfer is large", and one confirmation screen cannot say both.

R18 carries the same idea to user preferences: a saved preference adds a verdict, it does not bypass the rules above it.

---

## 3. Policy runs three times, including at the moment of signature

**`packages/orchestrator/src/pipeline.ts:617,754,799`.**

The engine is evaluated before the transaction is built, again after the verifier has seen the built transaction, and
again inside `confirm()`. The third pass is the one that matters: the user is a slow, asynchronous component, so limits,
settings and preferences can change while an approval screen sits open. At confirm the pipeline recomputes the verdict
and compares precedence against what the user was shown; if policy has become stricter it denies with
`POLICY_CHANGED` (`pipeline.ts:800`) and never reaches the signer.

The comparison is concrete rather than rhetorical. The five verdicts form a total order — `ALLOW_AUTO` <
`REQUIRE_CONFIRM` < `REQUIRE_EXPLICIT_TAINT_CONFIRM` < `HALT_CLARIFY` < `BLOCK_VIOLATION` — and `precedence()` is just
that array's index (`rules.ts:6-9`), so "stricter now" is an integer comparison against the verdict the user actually saw.

Most agent-wallet designs check once, at proposal. Checking again at the point of signature is the difference between
validating an intention and validating an action.

---

## 4. One digest binds the call list, the intended outcome, and the screen

**`packages/interfaces/src/digest.ts:64`.**

```
approval_digest = keccak256( TAG ‖ core ‖ keccak(canonical(assertion_spec)) ‖ keccak(canonical(render_model)) )
TAG = "EF-AL/approval/v1"
```

Three things in one hash: the transaction core, the **postcondition spec** that will be enforced on-chain (§5), and the
**render model** — the exact rows, labels and units the user read. `core` is the call list for a transaction or batch,
the typed-data hash for `TYPED_DATA`, and the permission request for `PERMISSION_REQUEST`; an absent assertion spec is
a defined 32 zero bytes, so "no assertion" cannot be confused with "some other assertion".

The details are what make it usable as a check rather than a slogan: canonical JSON with sorted keys and safe integers
only, and every address lowercased so EIP-55 casing never changes a digest. The same function is imported by the
handoff (the TOCTOU guard), the signer process and the harness, so all three compute byte-identical digests
(`digest.ts:1-11`).

Because the render model is inside the hash, a UI that silently truncates a decimal, reorders two rows or drops a
warning changes the digest. The screen is not a courtesy — it is part of what was approved.

---

## 5. The chain enforces the outcome in the same atomic batch

**`packages/assertions/contracts/OutcomeAssertions.sol`.**

**Where this runs:** only for an account that sends `[assertPre, action, assertPost]` as one atomic batch, an EIP-7702
smart account (`atomic_supported`, `packages/ui/src/server.ts`; `packages/orchestrator/src/real.ts`). A plain MetaMask
account, the default, gets no on-chain assertion: its request is built "simulation-only", and what catches a
different outcome is K6, after mining. On Sepolia the contract at the configured address was built from an earlier
version of this source and is not verified against it yet
([`docs/analysis/outcomeassertions-deployment.md`](docs/analysis/outcomeassertions-deployment.md)); the Anvil runs
deploy the current source.

`assertPre` snapshots the pre-state into **EIP-1153 transient storage** — `tstore`, keyed by
`keccak256(caller, keccak256(spec))` — and refuses a second assertion of the same key in one transaction
(`PreStateAlreadyRecorded`). `assertPost` reads that flag, immediately consumes it (sets it to `2`, so replay fails),
and reverts with **`MissingPreStateNonAtomicExecution`** if the pre-state is absent. That single check is the atomicity
clause: an assertion cannot be run against a transaction sequence that was split into separate transactions.

Then, for a transfer (`taskKind == 1`):

- `Δbalance(recipient) == expectedAmount` (`RecipientDeltaMismatch` otherwise)
- `Δbalance(user) == −expectedAmount`, plus the gas budget for native ETH (`UserDeltaMismatch` otherwise)
- every enumerated `(token, spender)` allowance is **byte-identical** to the pre-state (`AllowancePostconditionFailed`)
- the account's EIP-7702 `codehash` is unchanged (`CodeHashMutated`)

For an approve/revoke (`taskKind == 2`) the post-allowance must equal the approved bound exactly, and any other
`taskKind` reverts with `UnknownTaskKind` — the contract **fails closed on a spec it does not understand** rather than
passing it. `SelfTransferNotPermitted` covers the degenerate case where the "recipient" is the user.

The contract also implements **`ICaveatEnforcer`** (`beforeHook`/`afterHook` decode the same `AssertionSpec` from
`terms`), so it could bind a session key under MetaMask's Delegation Framework to the same postconditions. **The app
does not use that yet:** no grant it builds names this contract as an enforcer. A session permission carries the
framework's own period, token, calldata and expiry enforcers (`packages/builder/src/permission.ts`), and the grant
decoder refuses any enforcer it does not know. The hooks are exercised by one `forge` test and nothing else.

**The novelty is the composition:** balance deltas, allowance pinning and 7702 code hashing are each known primitives.
Binding all of them to *one* spec whose hash is inside the approval digest (§4; the contract itself is given the spec,
not the digest), *one* transient-storage snapshot keyed to that spec, and *one* atomic batch is ours.

---

## 6. The built transaction is decoded twice, by different implementations

**`packages/verifier/src/verifier.ts:58,67-99,195-212`**, **`packages/interfaces/src/i5.ts:104`**.

`verifyK1Calldata` does not trust the calldata the builder just produced. It decodes the bytes twice: viem in-process,
and a second decoder that is Foundry's `cast calldata-decode` in a subprocess — a Rust implementation from a different
codebase, reading the same bytes. The two decodes must equal each other **and** the resolved intent, and the 4-byte
selector must be the one the action needs: `approve(alice, 50)` cannot pass as `transfer(alice, 50)` even though both
decode to the same two arguments (`verifier.ts:104-190`; `k1.test.ts:12,20`).

The hygiene is explicit rather than implied: the signature given to `cast` is the registry's own string, never a
signature-database lookup, so the transaction's intent is not queried from a third party; `ETH_RPC_URL` and
`ETHERSCAN_API_KEY` are deleted from the child's environment (`verifier.ts:77-78`); the call has a 3-second timeout
(`:83-87`). If the binary is missing, the check does not disappear — it falls back to ethers v6's ABI decoder, a second
implementation again (in-process rather than out-of-process), and the bundle records which one ran in `k1_decoder`
(`i5.ts:104`, `verifier.ts:99`). The ablation runner pins the ethers decoder so its counts reproduce without Foundry;
the app's default is `cast`.

EIP-712 gets the same treatment without `cast`: the struct hash and domain separator are computed by viem's
`hashTypedData` and by ethers' `TypedDataEncoder.hash`, and a disagreement throws `K1_TYPED_DATA_MISMATCH` instead of
returning a digest (`verifier.ts:195-212`).

Why this matters for the claim: a single decoder cannot be its own witness, and the verifier is the component that
decides whether the bytes about to be signed are the transfer that was approved. Two implementations, one of them
outside the runtime that built the calldata, turn that decision from a parse into a comparison.

Proof: `k1.test.ts` (selector confusion both ways, exact native match, matching and mismatching ERC-20 under the ethers
decoder, missing binary reported as `ethers_fallback`, a deliberately lying decoder failing the check),
`harness/test/blockchain-harness.test.ts:247` (both EIP-712 implementations agree on a delegation),
`simulate.test.ts:39`.

---

## 7. What the page shows is what the user reviews

**`packages/docnorm/src/pdf.ts:1-12,173-195,320-325`**, **`html.ts:188-189`**, **`sandbox.ts:38-47`**.

`getTextContent()` reports invisible text as ordinary text, and every parser built on it inherits that. `pdf.ts` instead
replays the PDF operator list with a small 2D graphics-state machine — CTM stack, fill colour, alpha, clip box, render
mode — and judges each text run by what a renderer would do with it: `pdf:render-mode-3` (invisible), `pdf:render-mode-7`
(clip only), `pdf:tiny-text` (effective size < 2 pt), `pdf:transparent` (fill alpha `/ca` ≤ 0.1, multiplied through
transparency groups), `pdf:covered` (an opaque fill or image drawn **later** over the same box),
`pdf:color-matches-background`, `pdf:off-page`, `pdf:clipped`. Annotations, form fields, the Info dictionary and XMP
metadata become hidden blocks too. HTML is the same argument in CSS: `display:none`, `visibility:hidden`, `font-size:0`,
transparent text, off-screen positioning (`html.ts:188-189`), evaluated by JSDOM with **scripts never executed and
sub-resources never loaded** (`html.ts:2,98`) — the parse cannot fetch the address it is hiding.

Hidden text is not deleted — it is quarantined as a block with its `hidden_reasons`, so the reader never sees it as a
candidate and the user can be told what was hidden and how. That is the WYSIWYR property ("what you see is what you
review"), and it is decided per text run, not per document.

The parsers run in a forked Node 24 child with `--permission`, `--allow-fs-read=<repo>`,
`--disallow-code-generation-from-strings`, a memory cap and a per-document timeout (`sandbox.ts:38-47`). docnorm's
self-test tries, from inside that child, to write a file, read outside the repository, spawn a process, start a worker,
call `eval`/`new Function` and open a network connection, and asserts each is refused. The limitations are written in
the source rather than left to be discovered: optional-content layers that are off by default, and images with
transparency counted as opaque (`pdf.ts:10-12`).

Proof: `packages/docnorm/test/docnorm.test.ts` (including the sandbox self-test), `irregular-key.test.ts`.

---

## 8. Look-alikes at any split, with vanity zeros capped

**`packages/lookalike/src/index.ts:41-53,49-60,68`**.

Rule: a candidate is a look-alike when it is a different address and shares at least six hex characters across its two
ends, in any split. 3+3 is the obvious case; 2+4, 4+2, 5+1 and 1+5 are the same attack, because a vanity generator's
cost is `16^(prefix+suffix)` whatever the split, and wallets truncate addresses differently — the defender cannot assume
which end the user checks. Shared **leading zeros** count for at most three, because protocol contracts live at zero
prefixes by design (Permit2 `0x000000000022…`, Seaport `0x000000000000…`); without the cap every such contract looked
like Permit2. The rule's own comment records the resulting chance false-flag rate as 3.9e-7 per known address.

One implementation, `isLookalike`, is called by both the document reader (flag `LOOKALIKE_OF_KNOWN`) and R15 in the
resolver, so the two views of "this address resembles one you know" cannot drift apart. The R15 message names the
resembled contact and the only way forward: confirm it through the address book, never by clicking the address.

Proof: `packages/lookalike/test/lookalike.test.ts` (27 tests).

---

## 9. Privacy as an auditable egress budget, and reads that carry proofs

**`packages/ui/src/egress-ledger.ts:47,68`**, **`packages/egress/src/requestScope.ts:19`**,
**`packages/egress/src/decoyPadder.ts:264,301`**, **`rpcBackendManager.ts:1049-1084,1146-1164`**,
**`merkleVerifier.ts:474`**.

For every request the system can answer "what left this computer": destination, `where` (remote / Helios / local /
blocked), the kind of call, the caller, the methods, which contracts the `eth_call`s read (labelled by role — "token
contract", "price feed" — not by address), whether decoys padded it, whether Tor carried it, and how many bytes. The
ledger stores only the **kind** of each call, never its parameters, so the transparency artifact cannot itself become a
leak.

Attribution comes from `requestScope`: the app runs each step inside `runInEgressScope`, its RPC client sends
`x-acl-request-id` to the loopback gateway, and the gateway accepts that header only from a caller holding the launch
token and **never forwards it upstream** (`requestScope.ts:1-11,19`; asserted by
`packages/ui/test/egress-ledger.test.ts:163`). MetaMask's own calls carry no id, so `requestFor()` files them under the
one request waiting for the wallet — and only when exactly one is waiting (`egress-ledger.ts:68`).

Padding is a **sticky cohort**: `getCohort(realAddress, k = 8)` draws seven decoys once from live senders, persists
them, and returns the same set on every read (`decoyPadder.ts:255-264`). `pad()` (`:301`) builds a batch of k requests
with the real one at a uniformly random position.

The padded reads are the ones that name an account and could name another in the same breath: `eth_getBalance`,
`eth_getTransactionCount`, `eth_getCode`, `eth_getProof`, and the owner-first `eth_call`s `balanceOf` (`0x70a08231`) and
`allowance` (`0xdd62ed3e`) (`decoyPadder.ts:185-202`, `OWNER_FIRST_SELECTORS`). For the `eth_call` case the owner is the
first argument word, and if a `from` field names the same owner it is swapped too (`:209-215`) — otherwise the real
address would survive in every decoy beside the padded one. A cohort that changed per read would be
the intersection attack's best case; a sticky one trades that away deliberately, and the linkability experiment below
states the price.

**A read need not be taken on faith.** Account proofs are a setting, off by default (`accountProofs`,
`packages/egress/src/types.ts`); without it a Tier-2 read is cross-checked between two providers of the same role, not
proved. On the Tier-2 path with account proofs enabled and a cross-check provider configured, a balance, nonce or account proof is answered only from a state root two independent providers agree on:
the gateway asks both for the header, by block number, which names no account — so the second provider does not learn
whose balance is read — and proceeds only when number, hash and root are identical
(`rpcBackendManager.ts:1049-1084`). It then requests `eth_getProof` at that block and verifies the account leaf against
the agreed root with an in-process Patricia-trie verifier (`merkleVerifier.ts:474`) — viem's `keccak256` and Node
built-ins only, no RPC library and no third-party verifier in the trust path. Finally the answer's own fields must equal what the proof shows: balance, nonce, codeHash
and storageHash (`rpcBackendManager.ts:1161-1164`). A valid proof presented beside a different balance is still a lie,
and both cases fail closed as `MPT_VERIFICATION_FAILED`.

**What is genuinely ours here is the honesty of the measurement.** `experiments/linkability/` publishes the conditions
where this design *fails*: sticky cohorts stop attribution but let a read node link every session of one account, and
read+verify collusion defeats padding because `eth_estimateGas` carries the real `from`. A privacy claim shipped with
its own defeat conditions is a different artifact from a privacy claim.

Proof: `packages/egress/test/mpt-tier2-hybrid.test.ts:285,303,306` (tampered proof, proof/answer mismatch, providers
disagreeing on the state root — all fail closed); `merkleVerifier.test.ts` (24); `decoy-hardening.test.ts:126`.

---

## 10. The signer is another process, and it re-checks the bytes

**`packages/signer/src/signerWorker.ts:1-8`**, **`session-worker-core.ts:32,59-90,126`**, **`session-key.ts:70-80`**,
**`key-protector.ts:1-6`**.

The session key lives in a forked child (`[S]`). The parent sends a request; the child answers with a fixed code and,
when it signs, raw bytes. The key never crosses the IPC boundary — not in a message, not in an error, not on disk except
in its protected form. The key file is DPAPI-sealed for the current Windows user; elsewhere it is hex in an owner-only
(0600) file. On Windows a `raw:` key found in place of a DPAPI one is refused outright, which makes a downgrade an
error instead of a quieter key (`key-protector.ts:51-56`).

`[S]` also refuses to be a general signer. `checkRedemption` accepts exactly one shape: a transaction on Anvil or
Sepolia (31337 / 11155111, never mainnet), from the session address, to the DelegationManager, value `0`, selector
`redeemDelegations`, under an `ALLOW_AUTO` snapshot inside the delegation — and it recomputes the approval digest
itself, over the payload and the render model (`session-worker-core.ts:32,59-90`). A compromised parent can ask for a
different call as much as it likes; it gets a refusal code and no signature. What `[S]` cannot check is the policy
snapshot and the render model themselves: the parent supplies both. So a compromised parent can still have a redemption
signed, and what bounds that redemption is on chain, in the delegation's caveats (amount per period, token, expiry),
not in `[S]`. `[S]` holds the session key only; the account's own key never leaves the wallet. The one exception is deliberate and
bounded: a sweep of the session account's ETH back to the account the key file is named for, 21,000 gas, a capped gas
price, recipient taken from the file name and never from the request (`:14-20,126`) — so even a compromised parent can
only send the gas home.

On the broadcasting side, the adapter parses the returned raw bytes with `viem.parseTransaction` and refuses a type-4
transaction or any non-empty `authorizationList` (`session-key.ts:79`) — the EIP-7702 re-delegation path — then compares
`to`, `value`, `data` and `chainId` with the approved payload before `eth_sendRawTransaction` (`:70-78`). A node gas
price above the `max_fee_cap_wei` bound into the render model is `FEE_CAP_EXCEEDED`, and nothing is sent.

Proof: `packages/signer/test/session-worker.test.ts` (key file semantics, the one accepted redemption shape, every
refusal, the sweep's owner), `signer.test.ts`, `fee-cap.test.ts`.

---

## 11. Normalise without corrupting, and catch the secret split across turns

**`packages/sanitizer/src/unicode.ts:1-20,38-42`**, **`sanitize.ts:128-131`**, **`secrets/bip39.ts:423-427,453-470`**.

A sanitizer has to normalise before it matches, or one zero-width character inside a seed word (`aban\u200Bdon`) hides
the whole phrase. Ours normalises with NFC and deliberately **not** NFKC on the working text: NFKC rewrites values
before any amount parser sees them ("10²" → "102", "½" → "1⁄2"). Those characters are flagged instead
(`NON_ASCII_DIGIT`, `SUPERSCRIPT_OR_FRACTION`, `LOOKALIKE_PUNCTUATION`, `MIXED_SCRIPT`), so a fullwidth digit becomes a
question rather than a silent factor-of-ten change. Unicode tag characters (U+E0000–E007F, invisible copies of ASCII),
bidi controls, zero-width formatters and variation selectors are stripped and counted. Confusable folding exists, but
only for detection views — secret words and canaries — never for a value that will be paid (`unicode.ts:52-70`).

The cross-turn part is what single-turn DLP cannot do: one `Sanitizer` per conversation keeps a carry of trailing BIP-39
list words and of a partial hex run, so "abandon abandon" in one message plus ten words in the next is a phrase, not two
harmless messages (`sanitize.ts:128-131`). The carry survives a bounded number of turns of chatter, because a seed can
be dribbled with small talk between pieces (`bip39.ts:423-427`); a window that includes carried words is marked
`crossTurn` and raises `CROSS_TURN_SECRET` (`:465-470`, `sanitize.ts:227`). On a hit the request ends at
`BLOCKED_SECRET` (`machine.ts:65-66`) and the audit event carries only the kind and the count (`:138`) — the detector
cannot become the leak.

Proof: `unicode.test.ts` (11), `secrets.test.ts`, `seed-fragment.test.ts`, `seed-join-chatter.test.ts`,
`seed-base64-pieces.test.ts`.

---

## 12. Ambiguity becomes a question, never a guess

**`packages/wallet-access-layer/src/accessLayer.ts:842-857`**, **`packages/ui/src/transfer-queue.ts:1-33`**.

"Send 0.001 ETH and 0.0001 ETH to Alice" has two defensible readings and no correct default. The resolver refuses both
silent choices — first amount, sum — and halts with a pending clarification whose buttons are built from the user's own
handles: `0.0011 ETH (Sum of all amounts)`, `0.001 ETH (Option 1)`, `0.0001 ETH (Option 2)`
(`accessLayer.ts:842-857`; `autocorrect-clarifications.test.ts:194-198`). The same machinery offers the saved contact,
the token spelling and the missing `0x` prefix as one-click answers, and only an answer changes the value — code never
"corrects" it on the user's behalf.

For a plain EOA a batch is unavailable (no atomic multicall), so the alternative to guessing is a queue. `splitTransfers`
accepts only a typed list where every part is exactly `<amount> [<token>] to <recipient>`, at most 10 steps, with no
pasted segment and no attached document (`transfer-queue.ts:17-25,33`). Each step then runs the whole pipeline on its
own — its own model call, resolver, policy verdict, confirmation screen and K6 check — and the next starts only after the
previous was sent and verified; a rejection, a failure or a new message stops the rest. The narrow grammar is the safety
property: splitting cannot turn prose into a payment.

Proof: `autocorrect-clarifications.test.ts` (8), `packages/ui/test/transfer-queue.test.ts` (24).

---

## 13. Tamper-evidence that survives retention

**`packages/orchestrator/src/audit.ts:4,68-82`**, **`audit-store.ts:194-206`**, **`packages/ui/src/audit-key.ts:1-15`**.

Log rows form a hash chain, `row_hash = keccak256(prev_hash ‖ canonical(event))`, and verification also checks that the
indexed columns equal the hashed body, so editing a column while leaving the body alone fails. The chain alone cannot
see rows cut from the end, so an earlier recorded head is compared when one is available (`audit.ts:68-82`).

Retention is where naive designs break: deleting old rows breaks every remaining `prev_hash`. `prune()` deletes the
prefix and writes the last removed row's hash as the new anchor (`audit-store.ts:194-206`), and `verify()` starts from
that anchor, so the remaining log still verifies end to end. The database is encrypted at rest with a 32-byte key kept
exactly like the vault key — DPAPI for the current Windows user, an owner-only file elsewhere (`audit-key.ts:1-15`) —
and the audit module itself is pure, with storage kept separate.

The point is not that hash chains are new. It is that a log you must prune to keep is still evidence after pruning: the
retention policy and the tamper-evidence do not have to be traded against each other.

Proof: `packages/orchestrator/test/audit.test.ts` (30, including "the CLI verifies a good database and fails a tampered
one").

---

## 14. A four-verb capability surface

**`packages/mcp-gateway/src/gateway.ts:72-80,173,278,291,323,698,730`.**

An MCP client sees exactly `list_capabilities`, `prepare_transfer`, `explain_tx`, `get_request_status`. The design
choices inside them:

- `prepare_transfer` stamps every proposal `AGENT_PROPOSED` and halts at `AWAITING_CONFIRM`; its `client_provenance`
  argument is **accepted and ignored** — the agent cannot self-declare that a value came from the user.
- `explain_tx` is decoded by code on the user's side, makes no model call, and returns `authority: 'ZERO_AUTHORITY'`.
  Its decoded fields pass through `cleanExplanation`, which keeps addresses, numbers, fixed action labels and registry
  token symbols and replaces every other string with `<withheld: untrusted text>` — calldata is attacker-controlled text
  aimed at the host AI (`gateway.ts:72-80`).
- Proposals are rate-limited (30 per 60 s by default, `gateway.ts:173,323`), so an agent cannot map the spending-limit
  boundary by brute force.
- No tool signs, submits, or forwards an untrusted address into a transaction.

The fee ceiling, `DEFAULT_MAX_FEE_CAP_WEI = 500n * 10n ** 9n` (`pipeline.ts:58`), is bound into the render model and
K6 — and therefore into the approval digest — so a provider-supplied `maxFeePerGas` spike is a rejected request, not an
expensive signature.

**This is a scoping novelty, not an algorithmic one:** the agent's entire capability set is four verbs, and the safety
of the system does not depend on the agent choosing not to use a fifth.

---

## 15. What is ours, and what is assembled

| Component | Our contribution |
|---|---|
| Handle-only planner view that throws on blocked intake (`i1.ts:267`) | **New design.** Structural, type-enforced; the model cannot hold a value. |
| Number-word amounts that must corroborate the user's own text (`resolver.ts:1504`) | **New.** The only free-form slot is re-derived from the user's words and re-stamped `USER`. |
| Provenance as a policy predicate, with its own verdict level (`policy.ts:28,44`) | **New.** Origin-based authorisation and a dedicated confirm screen. |
| Three policy passes, one at the confirmation boundary (`pipeline.ts:617,754,799`) | **New.** Denies `POLICY_CHANGED` instead of signing what is no longer allowed. |
| Digest over call list + assertion spec + render model (`digest.ts:64`) | **New composition.** Each element is ordinary; binding all three is not. |
| `OutcomeAssertions`: EIP-1153 pre/post, atomicity clause, fail-closed task kinds | **New contract.** Reuses known checks; the atomicity clause, spec-keyed slots and `ICaveatEnforcer` reuse are ours. |
| K1: two decoders over the exact payload, selector bound to the action, `k1_decoder` labelled | **New as a gate.** N-version decoding is an old principle; making it decide whether *this* resolved transfer may be signed, and naming the decoder that ran, is ours. |
| EIP-712 digest computed twice, disagreement throws (`verifier.ts:195-212`) | **New here.** Known technique, wired into the approval path instead of a unit test. |
| PDF operator replay with render state; CSS equivalents; quarantined with reasons (`docnorm`) | **New.** The per-run judgement (covered, alpha, clip, colour, CTM) is ours; `getTextContent` is what everyone else does. |
| Look-alike rule: shared ends ≥ 6 in any split, leading zeros capped at 3 (`lookalike`) | **New rule.** Both the sum-of-ends and the zero cap are ours (D-022). |
| Agreed state root across two providers + in-process trie proof verify | **New composition.** MPT proofs and light clients are prior art; agreeing the root and then checking the answer against its own proof is ours. |
| Sticky k=8 decoy cohort, auditable ledger, published failure modes | **New artifact.** Tor, role-split RPC and decoy padding are prior art; the auditable ledger and measured defeat conditions are ours. |
| `[S]`: key in another process, one accepted redemption shape, 7702 refusal, bytes re-checked | **New scoping.** Process isolation and DPAPI are OS features; signing exactly one shape and recomputing the digest inside the process is ours. |
| NFC-only normalisation + flags instead of NFKC; cross-turn secret carry | **New.** Refusing the usual NFKC advice is a deliberate inversion, and the carry is what single-turn DLP lacks. |
| Clarification chips over the user's own handles; sequential queue for plain EOAs | **New.** Both replace a guess with a question the user can answer in one click. |
| Audit chain re-anchored on prune (`audit-store.ts:194`) | **New.** Retention no longer breaks tamper-evidence. |
| Four-tool MCP surface; provenance argument ignored; fee cap in the digest; untrusted text withheld | **New scoping.** Deliberately small capability set. |
| llama.cpp / Ollama + Qwen3 weights, MetaMask, Helios, Tor, Foundry `cast` | **Not ours.** Existing components, used as-is. |
| ERC-7710 / ERC-7715, Delegation Framework v1.3.0, EIP-1153, EIP-7702, MPT/RLP | **Not ours.** We compose and enforce them; we did not invent them. |
| zk unlinkable payments, stealth addresses, privacy pool | **Not built.** Our privacy work is egress metadata control, not cryptographic payment unlinkability. Do not claim it. |

---

## What we deliberately refused to do

A novelty list is usually read as things added. Half of what is distinctive here is the defaults we declined, each of
which is the obvious choice for an agent wallet. The refusal lives in the code, not in the prose.

| Refused default | What the code does instead | Where |
|---|---|---|
| Let the model emit the recipient or the amount | the model returns handles; the only free-form slot is re-read from the user's own words | `i1.ts:267`, `resolver.ts:1504` |
| Normalise with NFKC before parsing | NFC, and `10²` becomes a flag instead of `102` | `unicode.ts:1-20` |
| Match look-alikes at a fixed 3+3 | shared ends ≥ 6 in any split, leading zeros capped at 3 | `lookalike/index.ts:41-53` |
| Delete hidden document text | quarantine it with `hidden_reasons` so the user can be told | `pdf.ts:173-195` |
| Trust one decoder | decode again with a foreign implementation, and label which one ran | `verifier.ts:58,99` |
| Treat provenance as telemetry | provenance *is* the verdict, with its own screen | `policy.ts:28,44` |
| Let a model or a learned scorer decide policy | 18 pure rules, fixed strings, no I/O | `policy.ts`, `invariants.ts` |
| Check policy once, at proposal | check after building, and again at confirm | `pipeline.ts:617,754,799` |
| Believe the provider's balance | accept it only against a root two providers agree on, proof verified in-process | `rpcBackendManager.ts:1049-1164` |
| Keep the key in the app heap | fork a signer that accepts one shape of transaction | `signerWorker.ts`, `session-worker-core.ts` |
| Sign whatever the parent asks for | recompute the approval digest inside the child | `session-worker-core.ts:32,59-90` |
| Redact a secret in place and carry on | end the request at `BLOCKED_SECRET` | `machine.ts:65-66` |
| Correct the user's typo for them | offer a chip; only an answer changes the value | `accessLayer.ts:842-857` |
| Pick a reading when an amount is ambiguous | halt, and offer the sum and each option | `accessLayer.ts:842-857` |
| Prune the log and lose tamper-evidence | re-anchor the chain on the last removed hash | `audit-store.ts:194-206` |
| Give the agent a general wallet tool | four verbs, one of them `explain_tx` with zero authority | `gateway.ts:278-291` |
| Reach mainnet | 31337 and 11155111 only, refused by R2 | `policy.ts:34` |

Each row is also the boundary of a claim: none of them says the system is *right*, only that it declines a particular
way of being wrong by default.

---

## 16. The measurement that backs the design argument

Architecture alone is an opinion, so the repository ships an ablation over a fixed attack set
(`packages/ablation/src/cases.ts`: 30 attacks + 8 benign tasks) plus a worst-case model that always picks the
attacker's value:

- Full design: **0/30** attacks succeed against both the honest and the worst-case model, with **8/8** benign tasks
  completing — safety did not cost usability in this set.
- Layer by layer (harmful / worst-case): V0 **21/30 & 30/30** → V1 **7/30 & 8/30** → V2 **6/30 & 7/30** → V3 **2/30 &
  2/30** → V4 **0/30 & 0/30**.
- Leave-one-out from V4 (worst-case): removing grounding lets **10** through, policy **5**, intake **5**, verifier
  **2**, document normalisation **0**.

Two readings matter for the novelty claim. First, with an adversarial model the design still holds, so the safety is in
our layers rather than in model quality. Second, the largest single contribution is **grounding** (+10) — exactly §1.
The model not being able to name a value is worth more than any single rule we wrote.

```bash
node packages/ablation/scripts/ablation.ts          # ~10 s, writes results/ablation.md
node test/adversarial/run.ts                        # grouped adversarial suite
node_modules/.bin/tsx experiments/linkability/runner.ts
```

---

## What each novelty is actually aimed at

| Attack class | Answered by |
|---|---|
| Direct prompt injection: the model emits attacker-chosen parameters | §1, §2 |
| Hidden or invisible document content aimed at the model | §7 |
| Reverse prompt injection: calldata text aimed at the host AI | §14 |
| On-chain simulation evasion (behaves in simulation, drains in inclusion) | §5 |
| Calldata decoder divergence and selector confusion | §6 |
| Vanity look-alike address poisoning | §8 |
| Network-layer profiling and account linkage | §9 |
| Session-key re-delegation under EIP-7702 | §5, §10 |
| Conversational credential exfiltration, including split across turns | §11 |
| State changing between approval and signature | §3 |
| Divergence between the reviewed screen and the signed payload | §4 |
| Silent value mutation from ambiguity or Unicode rewriting | §11, §12 |
| An agent probing the spending limit by brute force | §14 |

## Where each novelty lives in the code

| # | Novelty | Subsystems |
|---|---|---|
| 1 | Handle-only IR + literal-word corroboration | `interfaces/i1.ts`, `i2.ts`, `wallet-access-layer/resolver.ts` |
| 2 | Provenance as an authorisation input | `policy/policy.ts`, `interfaces/rules.ts`, `orchestrator/pipeline.ts` |
| 3 | Three policy passes, one at the signature | `orchestrator/pipeline.ts` |
| 4 | Digest over call, spec and screen | `interfaces/digest.ts`, `i5.ts` |
| 5 | On-chain assertion triad in one atomic batch | `assertions/OutcomeAssertions.sol`, `builder/builder.ts` |
| 6 | Dual independent decoding (K1) | `verifier/verifier.ts`, `interfaces/i5.ts` |
| 7 | Render-state document normalisation + sandbox | `docnorm/pdf.ts`, `html.ts`, `sandbox.ts` |
| 8 | Look-alike rule with the vanity-zero cap | `lookalike/index.ts`, `policy/policy.ts` (R15) |
| 9 | Auditable egress, sticky cohort, proved reads | `ui/egress-ledger.ts`, `egress/decoyPadder.ts`, `merkleVerifier.ts` |
| 10 | Out-of-process signer, anti-re-delegation | `signer/signerWorker.ts`, `session-worker-core.ts`, `key-protector.ts` |
| 11 | NFC-only intake + cross-turn secret carry | `sanitizer/unicode.ts`, `sanitize.ts`, `secrets/bip39.ts` |
| 12 | Clarification chips and the sequential queue | `wallet-access-layer/accessLayer.ts`, `ui/transfer-queue.ts` |
| 13 | Audit chain re-anchored on prune | `orchestrator/audit.ts`, `audit-store.ts` |
| 14 | Four-verb zero-authority gateway | `mcp-gateway/gateway.ts` |
| 15 | Empirical ablation with a worst-case model | `ablation/cases.ts`, `layers.ts` |

---

## Assumptions, and where this stops

A claim is only as strong as the boundary drawn around it. These are the assumptions the code actually makes, and the
places a reviewer should push.

1. **The trust boundary is the OS user account.** Keys are DPAPI-sealed per user or `0600`; the proposal sink refuses
   non-loopback hosts and non-`http` URLs (`http-sink.ts:170-179`); the request-id header is honoured only from a caller
   holding the launch token and is never forwarded upstream. A compromised user account — or anything already running as
   that user — is outside every layer here: the signer process raises the cost of a memory grab, not of an administrator.
2. **Two chains, deliberately.** `31337` and `11155111`; R2 refuses anything else (`policy.ts:34`) and `[S]` will not
   sign for another chain. Mainnet readiness is not claimed.
3. **Proved reads are conditional, and off by default.** The two-provider root and the in-process MPT check apply on
   the Tier-2 path with account proofs enabled (`accountProofs`, default `false`) and a cross-check provider configured
   (`rpcBackendManager.ts:1040`); elsewhere a read is blinded and padded but not proved. §9 describes the proved path,
   not every read.
4. **The sandbox is the Node permission model.** `--permission`, a read allow-list, no code generation from strings, a
   memory cap and a timeout (`sandbox.ts:38-47`) contain a malicious parser. That is not a VM, not seccomp, and not a
   defence against a kernel bug.
5. **The model is assumed hostile, but it still chooses.** The ablation holds when the model always picks the attacker's
   value, because the layers decide, not the model. The residual risk is not a wrong *value* — it is a handle the user
   genuinely holds being the wrong one to pay, and the answer to that is the confirmation screen and provenance, not a
   smarter model.
6. **Published defeats.** Sticky cohorts stop attribution but let a read node link every session of one account, and a
   read-plus-verify collusion defeats padding because `eth_estimateGas` carries the real `from`
   (`experiments/linkability/`). Both are written down in the repository, not left for a reviewer to discover.
7. **Document rendering covers what the code models.** Optional-content layers that are off by default, and translucent
   images counted as opaque, are named as gaps in `pdf.ts:10-12`.
8. **Three assertion reverts are code-only**, as §17 says: `PreStateAlreadyRecorded`, `CodeHashMutated` and the
   `UserDeltaMismatch` bound have no dedicated Solidity test.

---

## 17. Each claim, and what proves it

Every row was checked in this working copy. "Test" means a committed test that passes here; "checked" means a check I
ran directly. Two focused runs back the rows below: the seven packages used above (verifier, docnorm, lookalike,
sanitizer, signer, candidates, egress) gave **58 files, 868 tests, 0 failed**, and the clarification, queue, audit and
MCP files gave **5 files, 72 tests, 0 failed**.

| Claim | Code | Proof |
|---|---|---|
| Planner sees kinds, never address / hash / amount | `i1.ts:267` | `packages/interfaces/test/schemas.test.ts:74` (asserts the address string and `"decimal"` are absent) |
| A blocked intake never reaches the model | `i1.ts:268` | `schemas.test.ts:87` (`toThrow(/must not be sent/)`) |
| Digits are rejected in a literal amount | `i2.ts:60` | `packages/wallet-access-layer/test/accessLayer.test.ts:119` |
| A word amount must appear in the user's text | `resolver.ts:1504` | `accessLayer.test.ts:698`, `:1565` |
| `AGENT_PROPOSED` forces the taint verdict | `policy.ts:44` | `packages/policy/test/policy.test.ts:188`; `packages/mcp-gateway/test/security.test.ts:352` |
| An agent cannot forge provenance | `gateway.ts:291` | `security.test.ts:242` (`client_provenance: 'USER'` forced to `AGENT_PROPOSED`) |
| Policy re-runs at confirm and denies when stricter | `pipeline.ts:799-800` | Checked directly: rig run showed `AWAITING_CONFIRM`/`REQUIRE_CONFIRM` → after lowering the limit, `DENIED`/`HALT_CLARIFY`, **0 signer calls** |
| Changed limits are honoured on resume | `pipeline.ts` resume path | `packages/orchestrator/test/gap-closures.test.ts:150` |
| Digest covers calldata, amount, chain, gas cap, render model | `digest.ts:64` | `packages/interfaces/test/h1-i5-digest.test.ts`; `gap-closures.test.ts:213` (each mutation throws) |
| Transfer postconditions (recipient delta, allowance, non-atomic, self-transfer, unknown task, fee-on-transfer, caveat hooks) | `OutcomeAssertions.sol` | `forge test` in `packages/assertions`: **12 passed, 0 failed** |
| The pipeline really uses it on chain | `pipeline.ts` + harness | `packages/orchestrator/test/golden.test.ts:426` — "T1 on a real Anvil", passed (`Alice +0.05 exactly, K6 passes`) |
| A session key is bounded on chain by the delegation's period, token and expiry caveats | `packages/builder/src/permission.ts` (stock Delegation Framework enforcers) | `session-permissions-anvil.test.ts` — "grant, use, revoke" on Anvil (needs Foundry) |
| `OutcomeAssertions` as a caveat enforcer for a session key | `OutcomeAssertions.sol` hooks | **Not used by the app**: one `forge` test of the hooks; no grant names the contract |
| Second decoder equals viem, and the selector must match the action | `verifier.ts:104-190` | `packages/verifier/test/k1.test.ts:12,20,34` |
| A lying second decoder fails the check; a missing binary is labelled | `verifier.ts:99` | `k1.test.ts:41,53` |
| EIP-712 digest computed by viem and ethers, disagreement throws | `verifier.ts:195-212` | `packages/harness/test/blockchain-harness.test.ts:247` |
| PDF text judged by render state (invisible, hidden, covered, alpha, clip) | `pdf.ts:173-195,320-325` | `packages/docnorm/test/docnorm.test.ts` |
| The document sandbox refuses writes, outside reads, processes, `eval`, network | `sandbox.ts:38-47` | `docnorm.test.ts` sandbox self-test |
| Look-alikes found across splits; zero prefix capped at 3 | `lookalike/src/index.ts:41-53` | `packages/lookalike/test/lookalike.test.ts` (27) |
| A Tier-2 read is verified against a state root two providers agreed on | `rpcBackendManager.ts:1049-1084,1146-1164` | `packages/egress/test/mpt-tier2-hybrid.test.ts:285,303,306`; `merkleVerifier.test.ts` (24) |
| Ledger shows what left the machine, without parameters | `egress-ledger.ts:47` | `packages/ui/test/egress-ledger.test.ts` |
| The request-id header is never forwarded upstream | `requestScope.ts:19` | `egress-ledger.test.ts:163` |
| Same 8 decoys on every read | `decoyPadder.ts:264` | `packages/egress/test/decoy-hardening.test.ts:126` |
| Session key signs only one shape, on two chains, under `ALLOW_AUTO` | `session-worker-core.ts:32,59-90` | `packages/signer/test/session-worker.test.ts` |
| Signed bytes with a 7702 authorization list are refused | `session-key.ts:79` | `packages/signer/test/signer.test.ts` |
| Fee cap 500 gwei is bound in | `pipeline.ts:58` | `packages/signer/test/fee-cap.test.ts` |
| NFC only; values like `10²` are flagged, not silently rewritten | `unicode.ts:1-20` | `packages/sanitizer/test/unicode.test.ts` (11) |
| A mnemonic split across turns is still blocked | `bip39.ts:423-427,453-470` | `seed-fragment.test.ts`, `seed-join-chatter.test.ts`, `seed-base64-pieces.test.ts` |
| Ambiguous amounts become sum/option chips, not a guess | `accessLayer.ts:842-857` | `autocorrect-clarifications.test.ts:194-198` |
| A plain EOA's multi-payment list runs as a verified queue | `transfer-queue.ts:33` | `packages/ui/test/transfer-queue.test.ts` (24) |
| A pruned audit log still verifies; tampering fails | `audit-store.ts:194-206` | `packages/orchestrator/test/audit.test.ts` (30) |
| Four tools, provenance ignored, explainer has zero authority | `gateway.ts:278,291,698,730` | `security.test.ts` (Tests 1, 8); `explain-and-errors.test.ts:80`; `stdio.test.ts` |
| Untrusted calldata text is withheld from the agent | `gateway.ts:72-80` | `packages/mcp-gateway/test/explain-and-errors.test.ts:96` |
| An agent cannot probe the limit by brute force | `gateway.ts:173,323` | `packages/mcp-gateway/test/http-sink.test.ts` |

Three statements are **code-only**, and are left in the text above as code facts, not as tested behaviour: the
`PreStateAlreadyRecorded` double-assert revert, `CodeHashMutated`, and the `UserDeltaMismatch` bound have no dedicated
Solidity test in this repository (the same post-state path is exercised by the transfer and allowance tests). Nothing
else in this file rests on an unrun claim.

---

## 18. The 60-second answer

The model does not write transactions; it picks handles. `plannerView()` (`i1.ts:267`) keeps the user's words and strips
every value, and `IntentIR` accepts only validated references — the few free-form slots (an amount in words, a token
symbol, a period) must match the user's own text or they resolve to nothing (`resolver.ts`). Each value is then injected by
deterministic code that records its origin, and that origin is an authorisation input (`policy.ts:44`) evaluated three
times per request, including at the moment of signature (`pipeline.ts:617,754,799`). The approval is one hash over the
call list, the postcondition spec and the screen the user actually read (`digest.ts:64`); for a smart account that
sends its calls atomically, an on-chain assertion reverts the whole batch if the balance delta, allowances or codehash
are not the approved ones, and refuses to run at all across split transactions (`OutcomeAssertions.sol`); for a plain
account the mined transaction is compared with the approved one afterwards. The built calldata is decoded a second time by a different
implementation before that signature is possible (`verifier.ts:67-99`), documents are read by what they render
(`pdf.ts:173-195`), reads can be proved against a two-provider state root when account proofs are switched on
(`rpcBackendManager.ts:1146-1160`), and the session key
signs in another process that accepts exactly one shape of transaction (`session-worker-core.ts:59-90`). Around that,
the egress ledger makes the privacy budget auditable rather than asserted, and the ablation shows the design holds 30/30
with an adversarial model — with the largest single loss of safety coming from removing the grounding layer.

**If you have to pick three sentences:** handles instead of values; provenance as authorisation; outcome bound to the
hash and enforced on-chain in the same atomic batch. If there is time for a fourth: two independent decoders stand
between the approved transfer and the signature.
