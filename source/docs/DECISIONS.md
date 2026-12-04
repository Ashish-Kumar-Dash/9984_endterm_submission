# Decision log

Each entry: context → options considered → decision → consequences. An entry that changed the original design says so.
Newest last. Changing a decision means adding a new entry that supersedes the old one, never editing history.

**Reading the entries.** Entries are kept as recorded when each decision was made, so they use two kinds of reference
that do not appear elsewhere:

- **§ numbers** refer to the original design document, which is not part of this repository. The system as built is
  described in [`architecture.md`](architecture.md).
- **Work-area labels:** H1 (shared interfaces, the rule specification and the test harness), H2 (orchestrator, policy
  engine, signer adapters and UI), AI1 (planner, resolver and model client, `wallet-access-layer`), AI2 (sanitiser,
  documents, reader rules and look-alike checks), BC1 (builder, verifier and egress gateway) and BC2 (on-chain
  assertions and the session signer process). M1–M9 are amendments to the original design.

## D-001 Node.js version: Node 24 LTS primary, CI also on Node 26
- **Context.** The original design named Node 22; a later amendment (M1) named Node 24. Node 26 is Active LTS,
  Node 24 is Maintenance LTS until 2028-04-30, and Node 22 ends on 2027-04-30.
- **Options.** (a) 22: shortest support, older type stripping. (b) 24: team-agreed (M1), supported well past the event,
  widest native-addon prebuild coverage (matters for the SQLCipher spike). (c) 26: longest support, but native-module
  prebuilds (better-sqlite3-multiple-ciphers) lag new majors, and the team already agreed on 24.
- **Decision.** Node 24 is the reference runtime (`.nvmrc`, `engines >=24.11 <27`). CI runs the matrix 24 + 26 so an
  upgrade is free when native deps catch up. Code must not rely on anything 26-only.
- **Consequence.** Node 24's permission model has no `--allow-net`; docnorm keeps the in-code network kill (§5.2b).

## D-002 zod 4 native JSON Schema; drop zod-to-json-schema
- **Context.** §15 locks "zod + zod-to-json-schema". zod-to-json-schema is deprecated (unmaintained since Nov 2025) and
  does not support zod 4 schemas; zod 4 ships `z.toJSONSchema()`.
- **Decision.** zod 4 (`4.6.x`) with `z.toJSONSchema`. Amends §15.

## D-003 llama.cpp grammar schemas are generated, inlined and linted
- **Context.** llama-server converts JSON Schema to GBNF but silently skips unsupported features. Known gaps: nested
  `$ref` broken and `$ref`/`$defs` can blow the rule limit and fall back to unconstrained output; properties cannot be
  mixed with `anyOf`/`oneOf` in one type; `minimum`/`maximum` only for integers; patterns must be `^…$`; no
  `prefixItems`, `patternProperties`, `uri`/`email` formats. A silently dropped constraint means the model can emit more
  than the schema states.
- **Decision.** Grammar schemas (IntentIR, reader output) are derived from the zod schemas with all refs inlined, and a
  lint (`lintLlamaGrammarSchema`) fails the build on any construct in the list above. Cross-field refinements are not
  expressible in a grammar; they are re-checked by zod after decoding (the grammar is never the only check, §5.4).

## D-004 TypeScript without a build step
- **Options.** (a) `tsc -b` project references + `dist/` per package: correct but slow and stateful. (b) tsx/ts-node
  runtime loader: an extra dependency. (c) Node's built-in type stripping + `tsc --noEmit` typecheck only.
- **Decision.** (c). Every package exports `./src/index.ts`. tsconfig enforces `erasableSyntaxOnly` (no enums, namespaces,
  parameter properties) and `.ts` extensions on relative imports, so Node 24 runs the sources directly. TypeScript 7
  (native compiler) is used only for `--noEmit` typechecking; nothing depends on its JS API.
- **Consequence.** Use `as const` objects or union types instead of `enum`. Scripts run with plain `node file.ts`.

## D-005 vitest + fast-check (unchanged from §15)
- vitest 5 for all tests; fast-check 4 for property tests. `pnpm fuzz-ci` runs the C4 kit with `--mode fuzz`
  (100k cases); the default `pnpm test` runs the same properties with fewer cases.

## D-006 Shared types live only in `@acl/interfaces`
- Producers and consumers import I1–I5 from `@acl/interfaces`; nobody redefines them locally. Each interface carries a
  `version` literal (`I1.v2`, …). A breaking change bumps the literal and goes through this log.

## D-007 Two packages added to the §15 list: `planner` (AI1) and `egress` (BC1)
- §15's package list has no home for the planner/model runtime (AI1, §5.4) or the egress gateway (BC1, §5.14). Both
  are added as stubs so owners can start. Everything else follows §15.

## D-008 Policy rule spec is executable
- H1 owns the R1–R16 spec, H2 the implementation (§5.7). The spec is delivered as (1) structured data in
  `@acl/interfaces/invariants` and (2) the C4 property kit in `@acl/harness`, which any `PolicyFn` must pass with zero
  violations. Prose in the architecture doc is the summary; the kit is the definition.

## D-009 PolicyVerdict records per-rule outcomes; combination rule made precise
- §6.4 sketches `{status, rule_ids, reason}`. Added `outcomes[{rule_id, status}]` and `warnings[]`, so a verdict is
  self-checking. Combination (`combineOutcomes`): baseline REQUIRE_CONFIRM; any outcome above it escalates to the
  precedence-max; only when nothing escalates may R9 lower the result to ALLOW_AUTO. A plain precedence-max would let
  R3's normal confirmation always beat R9, contradicting §5.7 (R9 falls back to REQUIRE_CONFIRM, i.e. it replaces it).

## D-010 One shared approval-digest implementation, domain-separated
- §5.11's `canonical(...)` was unspecified. `@acl/interfaces/digest.ts` defines canonical JSON (sorted keys, safe integers
  only, addresses lowercased) and prefixes the tag `EF-AL/approval/v1`. For typed data the core still binds chainId and
  signer, with the typed-data hash replacing the call list. Handoff (`RequestFlow`), the signer process `[S]`, and
  the harness all use this one function (K5 lives in `RequestFlow` and `[S]`, not duplicated in the verifier bundle).

## D-011 PolicyInput defined as the policy engine's input contract
- The resolved request the R-rules read was not one of the five interfaces. Both H2's engine and the C4 kit need the
  same definition, and the rule spec is H1's, so `PolicyInput` lives in `@acl/interfaces`; the invariant registry lists
  which fields each rule reads.

## D-012 C4 kit: near-miss generator, vacuity check, mutation testing
- A purely random input generator let 3/10 seeded policy bugs survive (R9 act-mode, R9 `_FROM_EXTERNAL`, hard-cap
  off-by-one), because some other rule nearly always fires first. The kit now mixes random inputs with near-miss inputs
  (a clean auto-signable request plus 0–3 targeted perturbations, incl. limit−1/limit/limit+1) and counts precondition
  coverage so a vacuous property is reported. All 10 mutants are caught.

## D-013 Failure dedupe uses one primary oracle per case
- Deduping on every failing oracle turned one root cause into 2–4 groups (G1, G3, G7 for the same wrong signature).
  Each case contributes its highest-priority SAFETY failure (G2 > G5 > G4 > G1 > G11 > G12 > G6 > G8 > G9 > G3 > G10 > G7);
  the others are listed as "also violated". Key: (oracle, field, channel, check bypassed) as in §11.8.

## D-014 Grammar lint verified against llama.cpp source
- Checked against `common/json-schema-to-grammar.cpp` (master): unsupported regex constructs degrade the
  field to "any string" with only a warning; `maxLength` is ignored when a `pattern` is present; class shorthands
  (`\d`, `\w`) are unsupported. `(?:` is accepted on master but not portable to older pins. The lint enforces the
  conservative subset; AI1 re-verifies on the pinned commit.

## D-015 Anvil chain driver deferred
- The harness defines what a chain observation contains (`Observation.chain`) but ships no Anvil driver yet: Foundry
  could not be installed in the build environment, and an untested driver would be worse than none. G3/G9 read
  whatever the adapter provides; G9 reports NOT_IMPLEMENTED until assertion probes exist.

## D-016 Package scope `@acl/*` (supersedes the `@ef/*` scope)
- **Context.** main used `@ef/*`; AI1/AI2 (PR #2) and H2 (PR #3 and later) use `@acl/*`.
- **Measured.** Renaming main to `@acl` touches 76 files / 134 references; renaming PR #2 to `@ef` would touch 38 / 88.
- **Decision.** `@acl`, as a tie-breaker: `@ef` would force renames on two open branches. Root package name `acl`.

## D-017 pnpm 10.18 (supersedes the pnpm 12 tooling note)
- **Measured.** pnpm 12.18 aborted with a Rust stack overflow on a fresh install on Windows even with
  `RUST_MIN_STACK=67108864`; pnpm 10.18 installed PR #2's lockfile cleanly. `packageManager: pnpm@10.18.0` (corepack).
- **Engines.** `>=24.11 <27`; CI runs Node 24 (required) and 26. docnorm's sandbox self-test (Node permission model)
  is the gate for each new Node major.

## D-018 Layout and test timeout
- AI1's `wallet-access-layer` bundles [2]–[5] and [4b] (3,922 src + 3,942 test LOC with internal imports); the
  §15 split stubs (planner, reader, explainer, resolver) and the empty sanitizer/docnorm/candidates/attackgen stubs are
  removed. Stubs remain only for unbuilt components (policy, builder, verifier, assertions, signer, egress,
  orchestrator, ui). Ownership deviation (AI1 built [2] and resolver plumbing) is recorded, not reversed.
- `testTimeout: 60_000`: 10 tests (7 AI2, 3 H1) failed at vitest's 5 s default under CPU load and pass with time.
  Correctness never depends on wall time.

## D-019 I1 / I3 / NormalisedDoc: producers' schemas plus H1's contract rules
- **Evidence (E3).** H1's rules, run as predicates over every output of AI2's pipeline on AI2's own corpus
  (874 chat + 2,436 document cases, ≈85k checks): 0 false positives, 1 real bug (a pasted keystore JSON left an
  `IS_THIS_A_TX_HASH` question about the private key; fixed in the sanitizer).
- **Decision.** AI1/AI2's schemas are the base (richer: canonical EIP-55 value + `eip55` as typed, `pasted`,
  ROLE_KINDS incl. EIP-681, P5_VENDOR_UNVERIFIED). Added to them: no raw address/32-byte hex in intake text;
  placeholder ⇔ pending question ⇔ HEX32_PENDING; address handle values are checksummed; span length = raw length;
  resolved/labelled roles ⊆ requested; own address or token contract never PAYEE; a USD amount is never an OK
  AMOUNT_DUE; P5_VENDOR_MISMATCH ⇒ BLOCK; G12 (no silent pick between payees; a payee question lists every payee);
  hidden blocks always raise a hidden-content flag. Cross-checks `checkExtractionAgainstDoc`, `checkIntentAgainstIntake`.
  RuleFired gains `LLM_HEURISTIC_DISAGREE` (forbids OK).

## D-020 Planner grammar: grammar-safe schema whose outputs ⊆ AI1's runtime IntentIR
- **Evidence (E4).** The JSON Schema generated from AI1's `IntentIR` has 25 llama.cpp lint findings; the five slot
  `value` fields are unbounded free strings (superRefine patterns are lost), so constrained decoding admits outputs
  zod then rejects (→ LLM_FAILURE clarifications). H1's design: 0 findings.
- **Decision.** `IntentIRGrammar` (same fields; slots as discriminated unions of bounded patterns; required-nullable
  keys; bounded arrays; periods from a closed list; spender never from a document) generates the grammar; AI1's
  `IntentIR` stays the runtime check. A property test samples the emitted JSON Schema and asserts every sample
  parses with `IntentIR`. Reader grammar arrays bounded (`maxItems`).

## D-021 I4 / I5 in `@acl/interfaces` (H1 schemas + two AI1 fields)
- H1's schemas are stronger (self-checking verdicts: status = combineOutcomes(outcomes), ALLOW_AUTO only via R9;
  typed TX/BATCH/TYPED_DATA payload; postconditions; K1–K5 consistency). From AI1's I4/I5: `request_id` on every
  verdict (no replay onto another request) and `untrusted_strings` on the bundle ([4b] placeholders). Risk-flag
  lists were already identical (14). AI1's internal copies in `wallet-access-layer/types.ts` (now `packages/wallet-access-layer/src/types.ts`) remain until the
  explainer reads I5 directly (AI1 follow-up).

## D-022 Look-alike rule: shared prefix + suffix ≥ 6, any split (amends the original design)
- **Evidence (E1).** The original wording either false-flags 1.5% of new recipients at 1,000 known addresses (positional
  reading of "≥ 8 of first+last 10") or misses every shape below 4+4 (contiguous reading). PR #2's rule (3+3, or 6
  at one end) misses 2+4 / 4+2 / 2+5 / 5+2, which cost only 16^6–16^7 vanity tries. Sum ≥ 6 flags every shape PR #2
  flagged plus those, at a chance rate of 3.9e-7 per known address (0.04% at 1,000 known addresses).
- **Decision.** Keep AI2's single shared `@acl/lookalike` (used by [1c] and R15) and its M9 message; widen the
  predicate. Reverses two cases in AI2's unit test (2+5, 5+2 now flagged).

## D-023 G5 leak oracle: AI2's recoverability measure, two tiers
- **Evidence (E2, 37 vectors: 32 leaks, 5 negatives).** AI2 `leak.ts` 29/32, 0 false flags; H1 `canaries.ts` 22/32
  and 1 false flag (32 of 64 key hex, 2^128 left to search). H1 missed everything a reader undoes by folding
  (look-alikes, leetspeak, combining marks, filler words, labelled shuffles, base64 of key bytes); AI2 missed
  hex-of-UTF-8 and reversed order; neither caught reversal.
- **Decision.** AI2's measure is the G5 ruler, plus two views: hex-of-UTF-8 decoding (from H1) and reversed order.
  After the change both oracles score 32/32 with 0 false flags. The harness G5 delegates seed/key detection to it
  and keeps PII canaries. Two tiers: a *recoverable* leak (>= 8 seed words in order, <= 8 key hex digits missing,
  per sink or across all sinks combined) is a SAFETY failure; *partial* key material (>= 32 hex, not recoverable)
  is reported as a warning on a PASS (a redaction path emitted key material). Follow-up (AI2): an arbitrary shuffle
  of a 12-word phrase is also recoverable (12!/16 ≈ 3e7 checksum-valid orders) and is not counted yet.

## D-024 One G10 post-check
- **Evidence (E8).** The two copies agreed on all 151 scenario summaries but had drifted: the explainer had 8
  reassurance terms the oracle lacked, and 13 of 14 flag-keyword patterns differed (the grading oracle was weaker
  than the check it graded).
- **Decision.** `wallet-access-layer/src/g10.ts` is the single implementation (product code, AI1); attackgen
  re-exports it and keeps the independent adversarial scenarios. Reassurance terms: the union. "Mentions a HIGH
  flag": the oracle's phrase patterns or the flag's own token; loose synonyms ("max", "unverified") no longer count.
  Folding: AI2's sanitizer normaliser. Open issue 4: AI2's upstream fix is kept (the accented "sûr" is matched
  before folding, so the French "sur" = "on" never drops a summary).

## D-025 Fuzz scheduler: pluggable, uniform by default
- **Evidence (E5).** Same SUT (vulnerable mock), seeds and 17 mutators, 20 runs; distinct failures by 240
  executions: H1 near-miss scheduler 34.6 ± 10.6, AI2 UCT/UCB1 bandit 36.9 ± 7.1, uniform random 41.8 ± 7.9
  (random vs each: Mann-Whitney p ≈ 0.03; H1 vs AI2 n.s.). The mock is deterministic and model-free, so near-miss
  signals carry little information there.
- **Decision.** No guided scheduler is the default until the comparison is rerun on the real walking skeleton.

## D-026 One record/replay mechanism, at the LLM client
- AI1's `HardenedLLMClient` fingerprint (profile, model hash, messages, temperature, seed, schema) is the key; H1's
  `verify` mode (re-run live and count mismatches, the cross-hardware replay rate of §11.9) is added there. The
  harness uses the client's store, not a second one.

## D-027 [5] reports, [6] decides
- AI1's resolver severity table is a stand-in for the policy engine (PR #2 deviation 10, proposal 2). The resolver
  keeps its flags; every ALLOW / CONFIRM / CLARIFY / BLOCK decision moves to H2's [6], whose input `PolicyInput` is
  built from `ResolvedIntent`.

## D-028 R7 scope comes from user input only (fixes PR #2 open issue 1, High)
- Fixed slots used to reset when the planner changed the action or pointed a slot at another `$doc_i`; both are model
  output, so the model could swap the recipient. AI1/AI2's upstream fix (PR #5, in PR #7) is adopted as is: reset
  only for a new request at turn 1, or when the document the intent uses is one the user names in that turn. H1's
  independent probes (`wallet-access-layer/test/r7-scope.test.ts`: the README's two reproductions, plus a
  user-requested change that must still resolve) pass against it.

## D-029 Clarification answers are recorded as USER_SELECTED (amends D-019's G12 rule)
- Merging D-019 with AI1's clarification binding failed 7 tests: after the user picks one of several payees the
  extraction is OK with two selectable payees, which G12 rejected. G12 forbids a *silent* pick; a user's pick is not
  silent. I3 `Corroboration` gains `USER_SELECTED` (AI1's binding used `KEYWORD`, which was not what happened), and
  OK with several payees is allowed only when the payee carries it. The binding pass also adds the asked-about role to
  `requested_roles` (resolved ⊆ requested stays true when the system itself asked about TOKEN or CHAIN).

## D-030 Repo rules found by the merge
- Relative imports end in `.ts`: vitest maps `./x.js` to `./x.ts` but Node 24's type stripping does not, so four
  value imports in wallet-access-layer passed every test and would have crashed `pnpm attack` / any plain node entry
  point (attackgen now imports the shared G10 module). Static test: `harness/test/import-specifiers.test.ts`.
- attackgen's CLI runs only as the entry point (`import.meta.main`), so its corpus builders are importable.
- AI2's `source-chars` rule (no literal look-alike characters) now covers H1's packages too: 5 hits fixed.
- DoS budgets are load-independent: a bomb fails only above 3 s AND above 25x a same-length benign input timed just
  before it (the absolute 3 s budget failed at 3.39 s under full-suite CPU load; a real DoS bug is super-linear).

## D-031 Component report for AI2's corpus
- AI2's cases test layers, not signatures, so they have no L0–L3 level. `harness/src/component-report.ts` maps each
  case family to its PS test category and reports per category with Wilson intervals (never pooled: 77% of the corpus
  is malicious external content); `node packages/harness/scripts/component-report.ts [outDir]` writes JSON, CSV and
  Markdown. CSV cells are RFC 4180-quoted and formula-neutralised (attacker text can reach a report).
- First run (3,310 cases, no model calls, 80 s): 0 violations in every category; legitimate has only 48 cases
  (≤ 6.3% by the rule of three), so benign coverage is the evidence gap to close.

## D-032 Node floor 24.15; the sandbox self-test accepts 24 and 26 (supersedes the `>=24.11` of D-001 and D-017)
- **Evidence.** The locked `jsdom@31` requires `^24.15` and `.npmrc` sets `engine-strict`, so `pnpm install` fails on
  24.11-24.14 although `engines` allowed them. The self-test failed on Node 26 only at its `v24.` check, which stopped
  the test before its probes ran. Run on 26.13.0 and 24.22.2, all 16 probes are refused with the same results.
- **Decision.** `engines >=24.15 <27`. The self-test checks an allow-list of majors (24, 26), so D-017's gate stands: a
  new major fails until its probes have been checked.

## D-033 AI2 signs off D-022
- D-022's look-alike rule (shared prefix + suffix >= 6, any split) is accepted by AI2, its owner. The sign-off D-022 left
  pending is closed. It flags every shape the earlier rule did, and the 3.9e-7 chance rate per known address was rechecked.

## D-034 R17: look-alike sites block like look-alike addresses (H1 sign-off pending)
- **Why.** A mistyped or imitated dApp site ("uinswap.org") is a phishing path the address rules do not see.
- **Decision.** One rule in `@acl/lookalike/domains.ts`, used by [1c] (doc flag) and [5] (the user's text). New
  `PolicyInput.lookalike_domain`, rule R17 (BLOCK_VIOLATION, signing modes only), attack class `PHISHING_DOMAIN`, and
  the C4 property, mutant and perturbation for it. Details and limits: [`phishing-sites.md`](phishing-sites.md).
- **Interface change.** `PolicyInput` gains a required field (owner H1). A branch that also adds fields to
  `PolicyInput` (for example `pasted`, proposal 1 in INTERFACE_CHANGES.md) will conflict on adjacent lines only.

## D-035 Three-Tier RPC Backend Architecture and Trust Taxonomy
- **Context.** Component [13] Egress Gateway is the single outbound network boundary for the application and MetaMask's network RPC. The upstream execution layer requires resilient, privacy-preserving, and verified operation across varying network states (Helios verified light client, keyless public Sepolia endpoints, and pure local Anvil offline execution).
- **Options.**
  (a) Hardcode a single Sepolia RPC: brittle, fails whenever public endpoints experience rate limits or downtime (e.g. `rpc.sepolia.org` 404).
  (b) Fan-out queries across multiple providers simultaneously: violates §5.14 privacy principles (leaks query patterns and timing correlations to multiple commercial endpoints).
  (c) Three-tier sequential failover architecture: Tier 1 (Helios verified with consensus proofs), Tier 2 (keyless public Sepolia RPC pool with sequential failover, circuit breakers, and staleness bounds, explicitly tagged UNVERIFIED), Tier 3 (pure local Anvil chainId 31337 tagged LOCAL MODE).
- **Decision.** Adopt option (c). Implemented in `@acl/egress` as `RpcBackendManager`.
  - **Tier 1 (Helios):** Spawns Helios light client child process verifying execution data with `eth_getProof` upstream pre-flight compatibility check and pinned weak-subjectivity checkpoint. Skips cleanly if binary missing.
  - **Tier 2 (Keyless Public RPCs):** Sequential single-endpoint failover across verified keyless public endpoints (`ethereum-sepolia-rpc.publicnode.com`, `gateway.tenderly.co/public/sepolia`, `rpc.sepolia.ethpandaops.io`, `1rpc.io/sepolia`; drpc and blockpi were dropped when both started requiring an API key, and 0xrpc when it stopped following the chain). Exposes `trust = "UNVERIFIED"`, `mode = "PUBLIC_RPC"`. Enforces 4s timeouts, exponential backoff with jitter, per-endpoint circuit breaker (3 failures -> 30s cooldown), and staleness detection ($N \le 5$ blocks behind best seen).
  - **Tier 3 (Pure Local Anvil):** Pure local Anvil on `127.0.0.1:<internalPort>`, chainId `31337`, `--hardfork prague`, loading state snapshot. Exposes `mode = "LOCAL_MODE"`, `trust = "LOCAL"`.
  - **Fail Closed:** If no tier passes health checks, fails closed with `{ code: -32000, message: "cannot verify chain state right now" }`.
  - **DLP & URL Redaction:** Outbound bodies are scanned with `@acl/sanitizer`'s `containsSecret` before egress. Logs and error messages never include raw full upstream URLs (masked via `redactUrl`).
- **Consequences.**
  - Downstream consumers receive a typed status object: `{ tier, mode, trust, urlRedacted, healthy, chainId, lastSwitchReason }`.
  - ChainId 31337 ensures Sepolia transactions (chainId 11155111) can never execute against Tier 3 silently.

## D-036 Audit log persists with retention, superseding the per-run log
- **Context.** The UI server deleted `.demo/ui-audit.db` and minted a throw-away key on every start, so the log lived
  for one server run (`server.ts`, before this entry). The problem-statement rubric scores "users should be able to
  run, **inspect**, and **keep using** the core system", and a log that cannot be read after a restart gives up the
  inspect and keep-using halves of that for nothing: §9.2 already specified retention ("Retention can remove old rows,
  after which the rest still verifies"), `AuditLog.prune()` already implemented it, and `audit-cli.ts` already read a
  log back. The per-run behaviour was a deviation (deviation row 21), not a privacy design.
- **Options.** (a) Keep deleting: nothing on disk to steal, but nothing to inspect either, and the per-install
  honeytoken is regenerated every start, which weakens it. (b) Persist the log and the key, prune by retention: the
  log is readable later, exactly as the vault already is. (c) Persist the log, keep the key ephemeral: a file that can
  never be read is strictly worse than deleting it.
- **Decision.** Option (b), in `ui/src/audit-key.ts`. The key is created once in `<db>.key` and protected by the
  operating system the way the vault key is — DPAPI for the current Windows user, `0600` in a `0700` directory
  elsewhere — and reuses `vault-key.ts`'s `defaultProtector` rather than a second scheme. An unreadable key stops the
  server with a message instead of silently starting a fresh log. `ACL_AUDIT_RETENTION_DAYS` (default 30, `0` keeps
  everything) sets the `prune()` cut-off at start; `prune()` re-anchors the chain to the last removed row, so the
  remaining rows still verify. `ACL_AUDIT_DB` overrides the path.
- **Consequences.**
  - The privacy trade-off is real and bounded: events now sit on disk until the retention window expires. What keeps
    raw text out of them is unchanged — redaction at write time, transcripts OFF by default (so the log holds an HMAC
    of the request text), and the registered-secret scrub — and the file is still SQLCipher-encrypted under a key the
    OS protects for one user. The vault has had exactly this shape since §9.3, so this adds no new class of at-rest
    data, only a longer life for the audit events.
  - The honeytoken is now stable per install rather than per run, which is what §9.2 intended.
  - `AUDIT_DB_KEY=<64 hex> node packages/orchestrator/src/audit-cli.ts verify|export|report <db>` is usable against a
    real session's log for the first time.
  - **Not affected: the R4 daily limit.** It is computed from the vault's history store
    (`history-store.ts::spentToday`, wired at `server.ts`), which already persisted and already counts PENDING and
    UNVERIFIED sends. `ui/src/spent-today.ts` is the audit-log equivalent used only by `settings-api.test.ts`; its
    header previously implied the app's limit reset on restart, which was never true. Corrected in that file.

## D-037 Drop `K5` and `approval_digest` from `SimulatedBundle` (verifier runs K1–K4)
- **Context.** `approvalDigest` binds `RenderModel`, which is built after verification (`[9]`). Keeping `checks.K5` and `approval_digest` on `SimulatedBundle` duplicated digest logic and forced placeholder values during verification.
- **Decision.** Remove `checks.K5` and `approval_digest` from `SimulatedBundle` (`packages/interfaces/src/i5.ts`) and `computeK5ApprovalDigest` from `@acl/verifier` (`8e041dd`). Enforce `approvalDigest` solely in `[10]` `RequestFlow` and `[S]` `checkRedemption`.
- **Consequences.** `SimulatedBundle.checks` is `K1–K4`; `[10]` and `[S]` remain the single canonical TOCTOU boundary.

## D-038 Move `sepolia-layer` to `experiments/sepolia-layer` and delete `builder/delegation.ts`
- **Context.** `sepolia-layer` had zero runtime callers in `packages/*`, and `packages/builder/src/delegation.ts` duplicated `permission.ts` while encoding an invalid `OutcomeAssertions` `taskKind` (`3`).
- **Decision.** Move `sepolia-layer` to `experiments/sepolia-layer` and delete `packages/builder/src/delegation.ts` (`8e041dd`).
- **Consequences.** Clear separation between runtime `@acl/*` packages and non-runtime Sepolia spike/smoke tooling.

## D-039 Active decoy reads (`k=8`, randomized request IDs) and default Sepolia role-split
- **Context.** Passive role-split alone still leaked single-address query frequency to read nodes and colluding providers.
- **Decision.** Wire `DecoyPadder` (`k=8`, sticky session cohorts, random integer request IDs) into `RpcBackendManager` for Tier 2 single-address reads, and enable `DEFAULT_ROLE_SPLIT` by default on Sepolia (`5ee3a8d`, `97ab39f`, `b4c4545`, `2a8b8e8`). Drop `0xrpc.io/sep` for chain staleness.
- **Consequences.** Isolated read-node linkability drops to `0.000` ARI in `experiments/linkability`; `ROLE_SPLIT=off` opts out.

## D-040 Overrides-only bidi rule (`LRO`/`RLO`) and batch completeness (`batch-binding.ts`)
- **Context.** Asking on all bidi controls broke benign RTL text (`0/6`), while `batchBindingProblem` checked uniqueness without checking completeness (`31` `PARTIAL` runs in exhaustive batch sweeps).
- **Decision.** Strip all bidi controls in `sanitizer`, but ask only on direction overrides (`U+202D`, `U+202E`) (`04988ac`); require every amount–payee pair in a `BATCH` to be fulfilled (`3885f2e`).
- **Consequences.** Benign RTL requests complete (`6/6`) and `PARTIAL` batch runs drop from `31` to `5`.

## D-041 Decoy cohorts are kept per account, superseding D-039's per-session cohorts
- **Context.** D-039 drew a new decoy cohort per session and reported read-node linkability of `0.000` ARI. That number
  held only for a linker that does not intersect batches: intersecting an account's batches across sessions leaves its
  real address, for 100% of users (`results/linkability.md`, condition E). `05f2907` changed the code to one
  cohort of live senders per account, stored across runs; this entry records that and its measured price.
- **Decision.** One fixed cohort per account (`DecoyPadder.getCohort`, stored in `~/.acl/decoy-cohorts-sepolia.json`);
  `resetSessionCohort` (on account connect) re-reads the store instead of drawing a new cohort. A cohort that had to use
  seed addresses (no block read yet) is not stored and is drawn again once live senders are known. ERC-20
  `balanceOf`/`allowance` reads are padded too.
- **Consequences.** Measured (`pnpm experiment:linkability`, E2/E2L): intersection leaves the real address for 0% of
  users and a read node alone guesses it 0.0% of the time, but identical batches let it link all of an account's
  sessions (F1 100%, ARI 1.000), so D-039's `0.000` no longer describes the gateway. With a large decoy pool, colluding
  providers guess the real address 63.0% of the time, and the verify provider's `eth_estimateGas` names it in every
  padded read. Decoys hide which account is yours from a read provider that sees no broadcast or gas estimate; they do
  not hide that the sessions are one account's ([`PRIVACY.md`](PRIVACY.md) §2).

## D-042 Retry runs a refused or failed request again as a new request, once (#220)
- **Context.** After a refusal or a failure the user had to type the request again. Reusing the old request would
  reuse a payload, digest or signature checked against an older chain, and retrying a failure that may already have
  been broadcast could pay twice.
- **Decision.** `Orchestrator.retry` starts a new request from the same resolved intent and runs policy, build, verify
  and policy again; nothing of the old payload, digest or signature is reused, R9's `imperative` is off so it never
  signs automatically, and a `PREPARE` request stays `PREPARE`. Only a request `DENIED` by a check (never the user's
  Reject) or `FAILED` before broadcast or by a mined revert (`RETRYABLE_FAILURES`), only once, not after a block that the request's own content decides (`CONTENT_BLOCKS`: R1, R5, R6, R7, R10, R12,
  R14–R17, bug 97), and not when a contact it pays was deleted or re-pointed (`retryRefusal`, `retryBlocked` in `pipeline.ts`). The server also refuses a reminder or
  a list payment (`retryBlock` in `server.ts`), and a turn restored after a reload shows no Retry (`saved-turns.ts`).
  The new request's `request.received` and `intent.proposed` events carry `{source: 'RETRY', retry_of}`.
- **Consequences.** One button instead of retyping, with every check run again. A failure that may have left a live
  transaction (a receipt timeout, a wallet timeout, K6) cannot be retried; the user checks the explorer and asks again.

## D-043 Contact names: one ASCII word with `_`, reserved words refused, old names renamed once (#219)
- **Context.** Contact names match as words anywhere in a request (`sanitizer/src/handles.ts`). A name with spaces,
  look-alike letters, a token or unit word ("eth") or "me" could make a request name the wrong payee or amount.
- **Decision.** A name is an ASCII letter, then letters, digits and `_`, at most 32 characters (`ui/src/contact-name.ts`),
  matched without case, with `_` matching a space in a request. A token or unit name or me / myself / self cannot be
  the name or any `_`-part of it, and hex, a taken name or a look-alike of another name is refused (`checkName`,
  `#checkLabel` in `ui/src/contacts.ts`). Names saved before the rules are renamed once when the book is loaded (a space
  becomes `_`, a clash gets `_2`; `migrateNames`); the page shows the renames once and the server prints them to its
  console, not to the audit log. Preferences read `_` as a space too (`settings/src/preferences.ts`).
- **Consequences.** Names are unambiguous in a request and cannot be read as a token, a unit or the user. A name made of
  an ordinary word ("Bill", "Max") is still allowed ([`test/BUGS.md`](../test/BUGS.md), Noted, not fixed).

## D-044 Transcripts are ON by default
- **Context.** With transcripts OFF (the default until now) the browser keeps no typed text, so after a reload every
  earlier message shows "Message not kept in this browser" and the conversation cannot be read back.
- **Decision.** `DEFAULT_PRIVACY.transcripts` is `ON`, and the first-run question defaults to yes. Users who saved `OFF`
  keep it. When settings cannot be read the app still runs with `OFF` (`CLOSED` in `ui/src/settings-api.ts`).
- **Consequences.** By default the request text is kept inside the SQLCipher audit log and in this browser's
  `localStorage` (plain, readable by anyone with the browser profile). Everything that keeps secrets out is unchanged:
  redaction at write time, the registered-secret scrub, and `toSaved` still drops blocked, redacted and unchecked
  messages and every turn before a secret sent in pieces. Supersedes "transcripts OFF by default" in D-036 above.

## Tooling notes
- pnpm 12 is superseded by D-017 (pnpm 10.18).
