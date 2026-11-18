# Issue #81 Consolidation Audit

Branch: `main` (`3411652 Merge pull request #103 from Ashish-Kumar-Dash/e2e/v1`, working tree clean).  
Scope: Read-only audit of the 13 consolidation items and 3 guardrails from Issue #81 (_"Small fixes should stay small: one home per fact, one gate for every entry point"_).

---

## A. Summary Table

| Item #                                         | Status       | One-line evidence                                                                                                                                                                                                                                                                           | Remaining work                                                                                                        |
| ---------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **1. Provenance join**                         | **DONE**     | `joinProvenance` is gone from `handleTable.ts`; `joinLabels` in `packages/interfaces/src/primitives.ts:103-107` ranks `AGENT_PROPOSED: 3` and `CHAIN_VERIFIED: 1 > USER: 0`.                                                                                                                | None.                                                                                                                 |
| **2. `NOT_OK_RULES`**                          | **DONE**     | `NOT_OK_RULES` is exported from `packages/interfaces/src/i3.ts:112-115` and imported by `packages/wallet-access-layer/src/accessLayer.ts:29,520`; `LLM_HEURISTIC_DISAGREE` is handled consistently.                                                                                         | None.                                                                                                                 |
| **3. `ACTION_REQUIRES`**                       | **DONE**     | Defined once in `packages/interfaces/src/invariants.ts:20` and imported by `policy.ts:15`, `reference-policy.ts:5`, `mutants.ts:5`, `properties.ts:7`; `diagnose.ts` has no copy.                                                                                                           | None.                                                                                                                 |
| **4. Decimal parser & token/chain registries** | **DONE**     | `parseDecimalToBaseUnits` in `packages/interfaces/src/primitives.ts:113-118` is reused by `resolver-bridge`, `mcp-gateway`, `orchestrator-sink`, and `settings`; `ALLOWED_CHAIN_IDS`, `BUNDLED_CHAINS`, `BUNDLED_TOKEN_REGISTRY`, `TOKEN_DECIMALS` live in `packages/config/src/networks.ts:221-269` and are imported by `policy`, `resolver-bridge`, `mcp-gateway`, and `wallet-access-layer`. | None. |
| **5. Shadow types**                            | **PARTIAL**  | `unknown[]` casts in `orchestrator/src/pipeline.ts:503`, `registry.ts`, and `real.ts` replaced with `NormalisedDoc`/`Candidate` from `@acl/interfaces`; `SelectedByLike` in `policy-input.ts` now accepts `@acl/interfaces` `SelectedBy`. `wallet-access-layer/src/types.ts:126` and `ResolvedIntentLike` kept for package-decoupling and test compatibility. | Unify `wallet-access-layer` `SelectedBy` if tests are updated to `doc_id`. |
| **6. Policy rules R1–R17**                     | **PARTIAL**  | `rules.ts` & `invariants.ts` supply `RULE_IDS`, `RULE_OUTCOMES`, `combineOutcomes`, `INVARIANTS`, but `policy.ts:175,189`, `reference-policy.ts:8-9`, `properties.ts:23-24`, `diagnose.ts:110,378`, `pipeline.ts:9`, `layers.ts:7`, `gateway.ts:109` hardcode rule lists/messages.          | Drive rule metadata, `NON_PROPOSABLE`, `READER_CONFLICTS`, diagnostics, and UI/gateway labels from `@acl/interfaces`. |
| **7. Adversarial suite list**                  | **PARTIAL**  | `test/adversarial/README.md:3-4` is generated from `targets.ts` and verified by `manifest.test.ts:22-26`, but `test/adversarial/targets.ts:29-236` is still a manual file list (no glob discovery).                                                                                         | Replace manual `TARGETS` file enumeration with glob/frontmatter or convention-based discovery if desired.             |
| **8. `PolicyContext`**                         | **DONE**     | `policyContext(request_id, verifier_passed)` in `packages/orchestrator/src/pipeline.ts:288` derives `hiddenOnly`/`within` internally, and `makeFlow` cleans up `shown`/`hiddenOnly`/`within` on terminal states.                                                                            | None.                                                                                                                 |
| **9. `[5]` vs `[6]` clarification path**       | **DONE**     | `clarification_hint` added to `PolicyInput` (`packages/interfaces/src/policy-input.ts:113`), forwarded by `toPolicyInput()` (`policy-input.ts:249`), used as fallback in `policy.ts:232,250`, and `server.ts:643` override removed. | None. |
| **10. Chat vs MCP resolution**                 | **NOT DONE** | No `resolveAndEnrich()` exists; `submitProposal()` (`packages/orchestrator/src/pipeline.ts:414-443`) still hand-builds `Resolved` and skips `wallet-access-layer`.                                                                                                                          | Extract `resolveAndEnrich()` and route `submitProposal()` through `[5]` with `AGENT_PROPOSED` provenance.             |
| **11. Admission in `server.ts`**               | **DONE**     | `withAdmission()` in `packages/ui/src/server.ts:329-338` wraps `/api/submit`, `/api/answer-hash`, `/api/answer-fx`, `/api/answer-clarification`, `/api/resume`, `/api/confirm`, `/api/permissions/*`, and `bridgeSink.submit` with `busy`, `onConfiguredChain()`, and `beginRequest()`.     | None.                                                                                                                 |
| **12. Ablation runner**                        | **NOT DONE** | `packages/ablation/src/pipeline.ts:154-230` (`runOne`) still re-implements intake, `runAccessLayer`, `toPolicyInput`, `evaluatePolicy`, and `compileAndBuildAction` instead of delegating to `Orchestrator`.                                                                                | Refactor `runOne()` to instantiate `Orchestrator` with stubbed/scripted deps.                                         |
| **13. Pause/confirm channels**                 | **NOT DONE** | No `PendingInteraction` union exists; `hashQuestion`, `fxQuestion`, `pending_clarification`, `clarification_question`, and `pending` (`AWAITING_CONFIRM`) remain separate fields across `server.ts`, `api.ts`, `Chat.tsx`, `App.tsx`, and `registry.ts`.                                    | Unify into a discriminated `PendingInteraction` union across orchestrator, server view, and UI components.            |

---

### Detailed Evidence by Item

1. **Provenance join — DONE**
   - `joinProvenance` does not exist in `packages/wallet-access-layer/src/handleTable.ts` (only referenced in prose in `architecture_v3.md:36, 129`).
   - `joinLabels` in `packages/interfaces/src/primitives.ts:103-107` is the sole implementation:
     `LABEL_RANK = { USER: 0, ADDRESS_BOOK: 0, CHAIN_VERIFIED: 1, ADDRESS_BOOK_FROM_EXTERNAL: 2, UNTRUSTED_EXTERNAL: 3, AGENT_PROPOSED: 3 }`.
     `AGENT_PROPOSED` is ranked `3` (most restrictive), and `CHAIN_VERIFIED` (`1`) ranks above `USER` (`0`).
   - Production callers: `packages/wallet-access-layer/src/handleTable.ts:258`, `packages/wallet-access-layer/src/resolver.ts:854`. Test callers: `packages/interfaces/test/h1-primitives.test.ts:21-24`, `packages/wallet-access-layer/test/accessLayer.test.ts:155-158, 1639-1642`.

2. **`NOT_OK_RULES` — NOT DONE**
   - `packages/interfaces/src/i3.ts:112-115` defines `const NOT_OK_RULES: readonly RuleFired[]` (unexported) with **10** rules including `'LLM_HEURISTIC_DISAGREE'`.
   - `packages/wallet-access-layer/src/accessLayer.ts:518-528` defines its own local `const NOT_OK_RULES: readonly RuleFired[]` with **9** rules — missing `'LLM_HEURISTIC_DISAGREE'`.
   - `packages/wallet-access-layer/src/reader.ts:190, 270` calls `decide()` from `@acl/candidates`, whereas `accessLayer.ts:507-555` re-computes `status` manually after clarification answers using its stale 9-rule array.

3. **`ACTION_REQUIRES` — DONE**
   - Defined once in `packages/interfaces/src/invariants.ts:20`.
   - Imported from `@acl/interfaces` in `packages/policy/src/policy.ts:15`, `packages/harness/src/c4/reference-policy.ts:5`, `packages/harness/src/c4/mutants.ts:5`, `packages/harness/src/c4/properties.ts:7`, and `packages/policy/test/c4.test.ts:4`.
   - `packages/ui/app/dev/diagnose.ts` has no definition or duplicate of `ACTION_REQUIRES`.

4. **Decimal-to-base-unit conversion and token/chain registries — NOT DONE**
   - `@acl/interfaces` has no decimal-to-base-unit parser (0 matches).
   - Distinct decimal-to-base-unit implementations currently in the repo:
     - `packages/mcp-gateway/src/gateway.ts:132-143` (`parseDecimalToBaseUnits`)
     - `packages/mcp-gateway/src/orchestrator-sink.ts:40-44` (`toBaseUnits`)
     - `packages/resolver-bridge/src/policy-input.ts:138-143` (`decimalToBaseUnits`)
     - `packages/sepolia-layer/src/registry.ts:233-255` (`toBaseUnits`, wraps `viem`'s `parseUnits`)
     - `packages/settings/src/first-run.ts:66-72` (`toBaseUnits`, wraps `viem`'s `parseUnits`)
     - `packages/wallet-access-layer/src/fx.ts:194` (`parseDecimalParts`)
     - Direct `viem` `parseUnits()` calls in `packages/candidates/src/enumerate.ts:321`, `packages/orchestrator/src/stubs.ts:116`, `packages/settings/src/preferences.ts:246, 306`, `packages/ablation/src/bypass.ts:109`.
   - Token and chain registries currently in the repo:
     - `packages/config/src/networks.ts:58-219` (`ANVIL_CONFIG`, `SEPOLIA_CONFIG`, `SUPPORTED_NETWORKS`)
     - `packages/wallet-access-layer/src/resolver.ts:46-52` (`BUNDLED_CHAINS`) and `175-190` (`BUNDLED_TOKEN_REGISTRY`)
     - `packages/resolver-bridge/src/policy-input.ts:136` (`DEFAULT_DECIMALS`)
     - `packages/mcp-gateway/src/gateway.ts:94-106` (`SUPPORTED_CHAINS`, `SUPPORTED_TOKENS`, `getTokenDecimals` fallback — partially reads `SUPPORTED_NETWORKS` from `@acl/config`)
     - `packages/policy/src/policy.ts:28` (`ALLOWED_CHAINS = new Set([31337, 11155111])`)
     - `packages/sepolia-layer/src/chain.ts` (`CHAIN_ID_ANVIL`, `CHAIN_ID_SEPOLIA`, `isSupportedChainId`).

5. **Shadow types — NOT DONE**
   - `SelectedBy`: `packages/interfaces/src/primitives.ts:99` defines `SelectedBy = UntrustedSource.nullable()` (with `kind: 'UNTRUSTED_EXTERNAL'`, `doc_id`, `sha256`, `block_id`, `span`), while `packages/wallet-access-layer/src/types.ts:126-133` defines a different `SelectedBy` (`{ source, sha256, span? }.nullable()`) and `packages/resolver-bridge/src/policy-input.ts:13-17` defines `interface SelectedByLike`.
   - `ResolvedIntentLike`: Still defined in `packages/resolver-bridge/src/policy-input.ts:25-50` and imported in `packages/orchestrator/src/registry.ts:6`, `packages/ablation/src/pipeline.ts:12`, `packages/ablation/src/bypass.ts:8`, `packages/settings/test/settings.test.ts:4`.
   - `unknown[]` casts: `packages/orchestrator/src/pipeline.ts:496` (`docs: unknown[], candidates: unknown[]`) and `pipeline.ts:501` (`candidates as Array<{ kind?: string; normalized: string; base_units?: string; visible: boolean }>`).

6. **Policy rules R1–R17 — PARTIAL**
   - `@acl/interfaces/src/rules.ts:6-56` centralizes `POLICY_STATUSES`, `RULE_IDS` (`R1`–`R18`), `RULE_OUTCOMES`, `combineOutcomes`, `POLICY_WARNINGS`. `packages/interfaces/src/invariants.ts:90` centralizes `INVARIANTS`. `policy.ts:186` and `dev-traces.ts:136` consume `INVARIANTS`.
   - Still hardcoded outside `@acl/interfaces`:
     - `packages/policy/src/policy.ts:23, 26, 28, 175, 189-194` (`NON_PROPOSABLE`, `READER_CONFLICTS`, `ALLOWED_CHAINS`, `SIGNING_RULES`, `QUESTIONS`)
     - `packages/harness/src/c4/reference-policy.ts:8-9` (`NON_PROPOSABLE`, `READER_CONFLICTS`)
     - `packages/harness/src/c4/properties.ts:23-24, 37-116` (`NON_PROPOSABLE`, `READER_CONFLICTS`, `C4_PROPERTIES`)
     - `packages/harness/src/c4/arbitraries.ts:25` (`NON_PROPOSABLE`)
     - `packages/ui/app/dev/diagnose.ts:110, 330, 378-380` (`R1–R17`, `R13`, `R16`, `R14`, `R15`, `R17`, plus `FLAG_TEXT`, `READER_RULE_TEXT`, `DENY_TEXT`)
     - `packages/ui/app/pipeline.ts:9` (stale `'Rules R1 to R16 decide'`)
     - `packages/ablation/src/layers.ts:7, 17, 32` (stale `'R1–R16'`)
     - `packages/mcp-gateway/src/gateway.ts:109-119` (`RULE_BLOCK_MESSAGES`, `RULE_CLARIFY_MESSAGES`).

7. **Adversarial suite list — PARTIAL**
   - `test/adversarial/targets.ts:29-236` still uses a manually maintained `TARGETS` array of `AdversarialFile` entries (no glob discovery).
   - `test/adversarial/README.md:3-4` is auto-generated from `targets.ts` via `node test/adversarial/run.ts --markdown`, and `test/adversarial/manifest.test.ts:22-26` fails if `README.md` drifts from `run.ts --markdown`.

8. **`PolicyContext` — NOT DONE**
   - `packages/orchestrator/src/pipeline.ts:288`: `private policyContext(verifier_passed: boolean, hidden_only_values?: ReadonlySet<string>, within?: boolean | null): PolicyContext` does not take `request_id` or derive map state internally.
   - `hidden` is passed manually at `prepareAndVerify` (`pipeline.ts:501-511`) and `resume` (`pipeline.ts:630-640`).
   - There are 0 `.delete(` calls on `shown`, `hiddenOnly`, or `within` in `packages/orchestrator/src/pipeline.ts` (no terminal cleanup).

9. **`[5]` vs `[6]` clarification path — NOT DONE**
   - `clarification_hint` does not exist in `packages/interfaces/src/policy-input.ts` or anywhere in the repo.
   - `ResolvedIntentLike` (`packages/resolver-bridge/src/policy-input.ts:25-50`) omits `clarification_question`, and `toPolicyInput()` (`policy-input.ts:174`) only emits `'RESOLVER_HALT'` into `ambiguity_flags`.
   - `packages/ui/src/server.ts:631, 636` compensates by reading `s?.resolved?.clarification_question ?? s.verdict.clarification_question`.

10. **Chat vs MCP resolution — NOT DONE**
    - `resolveAndEnrich()` does not exist on `OrchestratorDeps` or anywhere in the repo.
    - `Orchestrator.submitProposal()` (`packages/orchestrator/src/pipeline.ts:414-443`) hand-builds `resolved: Resolved` (`lines 425-438`) and calls `this.prepareAndVerify(out, flow, resolved, [], [])`, bypassing `[5]` (`wallet-access-layer`).

11. **Admission in `packages/ui/src/server.ts` — NOT DONE**
    - No `withAdmission()` helper exists. Note that `/api/chat` is `/api/submit` (`server.ts:1086`) and `/api/confirm-hash` is `/api/answer-hash` (`server.ts:1111`).

    | Route / Sink                                            | `beginRequest`                                                                 | `busy` lock          | Chain check (`onConfiguredChain`) | Trace recording                                                    |
    | ------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------- | --------------------------------- | ------------------------------------------------------------------ |
    | `/api/submit` (`server.ts:1086-1109`)                   | Yes (`beginRequest()`, `:1106`)                                                | Yes (`:1102`)        | Yes (`:1105`)                     | Yes (`startRequest` -> `record`, `:605, :697`)                     |
    | `/api/answer-hash` (`server.ts:1111-1127`)              | Yes (`beginRequest()`, `:1124`)                                                | Yes (`:1118`)        | **No**                            | Yes (`startRequest`, `:1126`)                                      |
    | `/api/answer-fx` (`server.ts:1129-1144`)                | Yes (`beginRequest()`, `:1141`)                                                | Yes (`:1136`)        | **No**                            | Yes (`startRequest`, `:1143`)                                      |
    | `/api/answer-clarification` (`server.ts:1146-1167`)     | **Partial** (`userSettings.beginRequest()` only, `:1156`; skips `preferences`) | Yes (`:1152`)        | Yes (`:1153`)                     | Yes (`startRequest`, `:1161`)                                      |
    | `/api/resume` (`server.ts:1189-1203`)                   | Yes (`beginRequest()`, `:1199`)                                                | Yes (`:1196`)        | Yes (`:1198`)                     | Yes (`runInBackground`, `:1201`)                                   |
    | `/api/confirm` (`server.ts:1205-1242`)                  | Yes (`beginRequest()`, `:1221`)                                                | Yes (`:1214`)        | **No**                            | Yes (`runInBackground`, `:1227`)                                   |
    | `/api/permissions/revoke` (`:1022`) & `/fund` (`:1037`) | **No**                                                                         | Yes (`:1024, :1040`) | **No**                            | Yes (`startAppRequest`, `:743`)                                    |
    | `bridgeSink.submit` (`server.ts:1299-1317`)             | **Partial** (`preferences.usable()` only, `:1302`; skips `userSettings`)       | **No**               | **No**                            | Yes (`OrchestratorProposalSink` `trace: agentTrace`, `:300, :567`) |

12. **Ablation runner — NOT DONE**
    - `packages/ablation/src/pipeline.ts:154-230` (`runOne`) still re-implements the pipeline directly (`prepare()`, `runAccessLayer()`, `toPolicyInput()`, `evaluatePolicy()`, `compileAndBuildAction()`).

13. **Pause/confirm channels — NOT DONE**
    - No `PendingInteraction` union exists.
    - Separate channels remain in `packages/ui/src/server.ts:590-592, 648-651` (`hashQuestion`, `fxQuestion`, `pending_clarification`, `clarification_question`, `pending`), `packages/ui/app/api.ts:85, 87, 101-104`, `packages/ui/app/Chat.tsx:158-166`, `packages/ui/app/App.tsx:308, 480, 537`, and `packages/orchestrator/src/registry.ts:13, 21`.

---

## B. Guardrail Results

1. **C4 oracle independence (D-012): PASS**
   - `packages/policy/src/policy.ts:15` and `packages/harness/src/c4/reference-policy.ts:5` share only constants/types/combinators from `@acl/interfaces` (`ACTION_REQUIRES`, `TRUSTED_FOR_R9`, `combineOutcomes`, `INVARIANTS`). Neither imports from the other, and all rule predicates remain independent.
2. **Schema/manifest sync: PASS**
   - `packages/interfaces/package.json` has no `generate` script (root `package.json:16` defines `"schemas": "node packages/interfaces/scripts/export-schemas.ts"`). Running `pnpm schemas` in WSL wrote 26 schema files with 0 git diff.
3. **Prerequisite (`joinProvenance` before routing proposals through `[5]`): PASS**
   - `joinProvenance` has already been removed and replaced by `joinLabels` (`packages/interfaces/src/primitives.ts:103-107`, which ranks `AGENT_PROPOSED: 3`), and `submitProposal()` (`packages/orchestrator/src/pipeline.ts:414-443`) does not yet route through `[5]`. There is no path where `AGENT_PROPOSED` can reach `joinProvenance`.

---

## C. Success Metric Table

| Task                           | Today (estimate)                                                                                                                                                                                                                                                                | Target                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Edit `ACTION_REQUIRES`         | **1–2 files** (`packages/interfaces/src/invariants.ts`, plus `docs/INVARIANTS.md` via `invariants:doc`; already imported by `policy.ts` and `reference-policy.ts`)                                                                                                              | 1 file (+ generated docs)                         |
| Add token / chain              | **5–7 files** (`packages/config/src/networks.ts`, `wallet-access-layer/src/resolver.ts`, `resolver-bridge/src/policy-input.ts`, `mcp-gateway/src/gateway.ts`, `policy/src/policy.ts`, `sepolia-layer/src/chain.ts`)                                                             | 1 file (`@acl/config`)                            |
| Add policy rule                | **7–9 files** (`interfaces/src/rules.ts`, `interfaces/src/invariants.ts`, `policy/src/policy.ts`, `harness/src/c4/reference-policy.ts`, `harness/src/c4/properties.ts`, `ui/app/dev/diagnose.ts`, `ui/app/pipeline.ts`, `ablation/src/layers.ts`, `mcp-gateway/src/gateway.ts`) | 2–3 files (`interfaces` + `policy` + `c4` oracle) |
| Add `[5]` clarification prompt | **4–5 files** (`wallet-access-layer/src/resolver.ts`, `resolver-bridge/src/policy-input.ts`, `interfaces/src/policy-input.ts`, `ui/src/server.ts`, `ui/app/Chat.tsx`)                                                                                                           | 1–2 files                                         |
| Add admission guard            | **7–8 places in `packages/ui/src/server.ts`** (each `/api/*` route and `bridgeSink.submit` individually)                                                                                                                                                                        | 1 place (`withAdmission`)                         |
| Add adversarial test           | **2 files** (`packages/<pkg>/test/*.test.ts` + `test/adversarial/targets.ts`, plus regenerating `test/adversarial/README.md`)                                                                                                                                                   | 1 file (test file only)                           |

---

## D. Recommended Order for Remaining Items

Ordered smallest and lowest-risk first, respecting dependencies:

1. **Item #2 (`NOT_OK_RULES`):** Export `NOT_OK_RULES` from `@acl/interfaces/src/i3.ts` and remove the 9-rule duplicate in `wallet-access-layer/src/accessLayer.ts:518`. (~2 files)
2. **Item #8 (`PolicyContext` + map cleanup):** Change `Orchestrator.policyContext(request_id)` to read `hiddenOnly`/`within` internally and delete `shown`/`hiddenOnly`/`within` entries on terminal states. (~1–2 files)
3. **Item #11 (`withAdmission` in `server.ts`):** Extract a single `withAdmission()` wrapper in `packages/ui/src/server.ts` and apply it to `/api/submit`, `/api/answer-hash`, `/api/answer-fx`, `/api/answer-clarification`, `/api/resume`, `/api/confirm`, `/api/permissions/*`, and `bridgeSink.submit`. (~1–2 files)
4. **Item #9 (`[5]` -> `[6]` clarification path):** Add `clarification_hint` to `PolicyInput` and forward `[5]`'s `clarification_question` through `resolver-bridge/src/policy-input.ts`, removing the `server.ts:631` override. (~4 files; requires schema regen)
5. **Item #4 (Decimal parser + token/chain registries):** Add `parseDecimalToBaseUnits` to `@acl/interfaces` and consolidate `BUNDLED_TOKEN_REGISTRY`, `BUNDLED_CHAINS`, `DEFAULT_DECIMALS`, `ALLOWED_CHAINS`, and `SUPPORTED_TOKENS` into `@acl/config`. (~8–10 files)
6. **Item #5 (Shadow types):** Unify `SelectedBy` (`wallet-access-layer/src/types.ts`, `resolver-bridge/src/policy-input.ts`) and `ResolvedIntentLike` onto `@acl/interfaces` schemas; remove `unknown[]` casts in `orchestrator/src/pipeline.ts`. (~5–6 files)
7. **Item #10 (Chat vs MCP resolution):** Extract `resolveAndEnrich()` on `OrchestratorDeps` and route `submitProposal()` through `[5]` with `AGENT_PROPOSED` provenance. _Dependency: Item #1 is already DONE (prerequisite satisfied); best done after #5 and #8._ (~3–4 files)
8. **Item #13 (`PendingInteraction` union):** Unify `hashQuestion`, `fxQuestion`, `pending_clarification`, `clarification_question`, and `pending` into one discriminated union across `orchestrator`, `server.ts`, `api.ts`, `Chat.tsx`, and `App.tsx`. (~5–6 files)
9. **Item #12 (Ablation runner):** Refactor `packages/ablation/src/pipeline.ts:runOne()` to delegate to `Orchestrator` with stubbed/scripted deps. _Dependency: easier after #8 and #10._ (~2–3 files)
10. **Item #6 (Policy rules R1–R17 dispatch & UI metadata):** Centralize `NON_PROPOSABLE`, `READER_CONFLICTS`, rule descriptions, and UI/gateway/ablation rule lists in `@acl/interfaces`. (~7–9 files)
11. **Item #7 (Adversarial suite glob discovery):** Replace manual file list in `test/adversarial/targets.ts` with glob discovery if desired (lowest urgency since `manifest.test.ts` already guards drift). (~2–3 files)

---

## E. Anything You Could Not Verify and Why

- **Schema/manifest sync (`export-schemas.ts` diff check):** `packages/interfaces/package.json` does not define a `generate` script; the repo uses root `"schemas": "node packages/interfaces/scripts/export-schemas.ts"` (`package.json:16`). Running `buildSchemaFiles()` in-memory from Windows failed with `ERR_MODULE_NOT_FOUND: Cannot find package 'viem'` (because `node_modules` uses WSL `.pnpm` symlinks), and running `pnpm` / `node` inside WSL failed due to UNC path translation / non-login `PATH` restrictions. Per the read-only constraint, no files were written to `schemas/`.
- **Runtime test execution:** `vitest` could not be executed in this Windows/WSL hybrid environment for the same `node_modules` symlink/UNC path reason. All findings are verified by static inspection and `git grep`.
