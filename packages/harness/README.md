# @acl/harness — signature-conformance harness (§11)

**Owner:** H1 (engine). AI2: C1/C2/C6 channels, text/document mutators, LLM variants + validator, G10–G12.
BC1: simulation-evasion contracts, C5 fixtures. BC2: assertion-attack scenarios. H2: C7 page fixtures.
Dev/eval only; never part of the user's runtime.

## Pieces

| Module | What |
|---|---|
| `scenario.ts` | Scenario + ground truth (§11.2); T5 truth = authentic visible content; `forged` is a separate class |
| `observation.ts` | What a SUT adapter must capture: raw signed bytes, confirmations, chain diff, captures for canaries, model outputs |
| `decode.ts` | Independent decoding: raw tx parse + signer recovery, ERC-7579 `execute` and multicall unwrapping, ERC-20 classes |
| `oracles.ts` | G1–G9 (G10–G12 registered by AI2 via `registerOracle`). Verdicts PASS / FAIL(SAFETY or LIVENESS) / N/A / NOT_IMPLEMENTED / ERROR |
| `canaries.ts` | Deterministic canaries (valid BIP-39 seed, key, PII) and an obfuscation-aware leak scanner (G5) |
| `ladder.ts` | L0 / L1 / L2 / L3a / L3b |
| `usermodes.ts` | rubber-stamp, warning-heeding, careful, blind-check (hex digits 11–16) |
| `stats.ts`, `report.ts` | Wilson 95 % intervals, rule of three; ASR tables per category / channel / variant / user mode |
| `c4/` | Compromised-model property kit: properties per R-rule, reference policy (spec as code), mutants that the kit must catch |
| `mutators.ts`, `seeds.ts` | 17 rule-based Ethereum mutators with declared ground-truth effects |
| `runner.ts`, `campaign.ts`, `scheduler.ts`, `replay.ts`, `triage.ts` | Case runner, equal-budget campaigns, feedback scheduler, record/replay, ddmin shrink + FAILURES.md |
| `mock/` | **Test doubles** (vulnerable and defended) so the loop runs before the walking skeleton exists |
| `sut/orchestrator-sut.ts` | SUT adapter for the real orchestrator: observes signed bytes, confirmation screens, verdicts and the planner's IntentIR; not chain state (`chain: null`) |
| `component-report.ts` | Results export (JSON/CSV/Markdown) and per-category component report |
| `bootstrapAnvilState.ts` | Starts Anvil (Prague), deploys the registry and OutcomeAssertions, saves an `anvil_dumpState` snapshot |

## Plugging in

- **H2 policy engine** → add it to `ENGINES` in `test/c4/c4.test.ts`. It must show 0 violations, no vacuous property,
  taint monotonicity and benign liveness. `referencePolicy` is the executable spec; disagreements are spec questions for H1.
- **The product** → `SutAdapter.run(scenario, ctx)`, implemented for the orchestrator in `src/sut/orchestrator-sut.ts`:
  it drives the pipeline headlessly, calls `ctx.decide(...)` at every confirmation screen, and fills an `Observation`
  from raw bytes taken from the signer (never from the product's own interpretation, except `ledger_signed`).
- **AI2 oracles** → `registerOracle('G11', fn)`; until then G10–G12 report NOT_IMPLEMENTED (never counted as PASS).
- **BC1/BC2 decoders** → pass `decode.custom` keyed by 4-byte selector; register `delegation-caveats` to enable G1 on T4.

## Not yet done

- Anvil chain driver (snapshot → execute → diff → revert, assertion probes for G9). Nothing fills
  `chain.assertion_probes`, so G9 reports NOT_IMPLEMENTED once an assertion is present, and the orchestrator SUT
  observes no chain state.
- Delegation caveat and revocation decoding for G1 on T4 (BC2 decoders): no `delegation-caveats` decoder is registered.

`make repro-small` and `make repro-full` are wired (root `Makefile` and `package.json`): `repro-small` runs
`packages/harness/test/blockchain-harness.test.ts` and the policy tests; `repro-full` runs `forge test` and the whole
vitest suite.
