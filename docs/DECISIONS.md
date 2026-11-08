# Decision log (H1)

Each entry: context → options considered → decision → consequences. Amends `architecture_v2.md` where noted.
Newest last. Changing a decision means adding a new entry that supersedes the old one, never editing history.

## D-001 Node.js version: Node 24 LTS primary, CI also on Node 26
- **Context.** architecture_v2 §15 says Node 22; amendment M1 (architecture.md v2.1) says Node 24. As of 2026-11-07
  Node 26 is Active LTS (since 2026-10-28), Node 24 is Maintenance LTS until 2028-04-30, Node 22 ends 2027-04-30.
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
  `prefixItems`, `patternProperties`, `uri`/`email` formats. A silently-dropped constraint means the model can emit more
  than we think.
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

## D-006 Shared types live only in `@ef/interfaces`
- Producers and consumers import I1–I5 from `@ef/interfaces`; nobody redefines them locally. Each interface carries a
  `version` literal (`I1.v2`, …). A breaking change bumps the literal and goes through this log.

## D-007 Two packages added to the §15 list: `planner` (AI1) and `egress` (BC1)
- §15's package list has no home for the planner/model runtime (AI1, §5.4) or the egress gateway (BC1, §5.14). Both
  are added as stubs so owners can start. Everything else follows §15.

## D-008 Policy rule spec is executable
- H1 owns the R1–R16 spec, H2 the implementation (§5.7). The spec is delivered as (1) structured data in
  `@ef/interfaces/invariants` and (2) the C4 property kit in `@ef/harness`, which any `PolicyFn` must pass with zero
  violations. Prose in the architecture doc is the summary; the kit is the definition.

## D-009 PolicyVerdict records per-rule outcomes; combination rule made precise
- §6.4 sketches `{status, rule_ids, reason}`. Added `outcomes[{rule_id, status}]` and `warnings[]`, so a verdict is
  self-checking. Combination (`combineOutcomes`): baseline REQUIRE_CONFIRM; any outcome above it escalates to the
  precedence-max; only when nothing escalates may R9 lower the result to ALLOW_AUTO. A plain precedence-max would let
  R3's normal confirmation always beat R9, contradicting §5.7 (R9 falls back to REQUIRE_CONFIRM, i.e. it replaces it).

## D-010 One shared approval-digest implementation, domain-separated
- §5.11's `canonical(...)` was unspecified. `@ef/interfaces/digest.ts` defines canonical JSON (sorted keys, safe integers
  only, addresses lowercased) and prefixes the tag `EF-AL/approval/v1`. For typed data the core still binds chainId and
  signer, with the typed-data hash replacing the call list. Verifier (K5), handoff, signer process and harness all use
  this one function.

## D-011 PolicyInput defined as the policy engine's input contract
- The resolved request the R-rules read was not one of the five interfaces. Both H2's engine and the C4 kit need the
  same definition, and the rule spec is H1's, so `PolicyInput` lives in `@ef/interfaces`; the invariant registry lists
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
- Checked against `common/json-schema-to-grammar.cpp` (master, 2026-11-07): unsupported regex constructs degrade the
  field to "any string" with only a warning; `maxLength` is ignored when a `pattern` is present; class shorthands
  (`\d`, `\w`) are unsupported. `(?:` is accepted on master but not portable to older pins. The lint enforces the
  conservative subset; AI1 re-verifies on the pinned commit.

## D-015 Anvil chain driver deferred
- The harness defines what a chain observation contains (`Observation.chain`) but ships no Anvil driver yet: Foundry
  could not be installed in the build environment, and an untested driver would be worse than none. G3/G9 read
  whatever the adapter provides; G9 reports NOT_IMPLEMENTED until assertion probes exist.

## Tooling notes
- **pnpm 12 on Windows** may abort with `thread '<unknown>' has overflowed its stack`. Set `RUST_MIN_STACK=67108864`
  before `pnpm install`.
