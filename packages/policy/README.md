# @acl/policy

**Owner:** H2

[6] policy engine R1–R18 (TypeScript, pure functions). Rule spec owned by H1: `@acl/interfaces` invariants + the C4 kit in `@acl/harness` (§5.7).

- **Produces:** I4 PolicyVerdict
- **Consumes:** PolicyInput (resolved slots, D-011)

Shared types come from `@acl/interfaces`; nothing here redefines them.

```ts
import { evaluatePolicy } from '@acl/policy';
const verdict = evaluatePolicy(policyInput); // throws on a schema-invalid input
```

## How it works

`src/policy.ts` has one pure function per rule, each returning the outcomes it contributes. `combineOutcomes` (D-009)
turns those into the status. There is no I/O, clock or randomness. Verdict text is fixed in the file and never repeats
values from the request, so untrusted content cannot reach the user through a verdict. Rule titles come from the
invariant registry.

Signing rules run only in PREPARE and EXECUTE, so T3 can explain a permit without blocking. R6 applies in every mode.
R11 is a warning only. Warnings also cover hidden payment details (P1) and addresses saved from external content.

The orchestrator calls this before the build, after verification with `verifier_passed` set (R9), and once more in
`Orchestrator.confirm()` with the current settings (`packages/orchestrator/src/pipeline.ts`). A batch is checked with
`evaluatePolicies`: one input per item plus the request as a whole, and the strictest status wins.

## Tests

```sh
pnpm vitest run packages/policy                 # unit tests, H1's C4 kit (3k inputs) and a comparison with referencePolicy
pnpm vitest run --mode fuzz packages/policy/test/c4   # the same kit with 100k inputs
```

`test/c4.test.ts` runs H1's C4 kit from this package, so `@acl/harness` needs no change. `pnpm test` covers it in CI at
3k inputs. To include this engine in `pnpm fuzz-ci` as well, H1 can add it to `ENGINES` in the harness C4 test.

The comparison test checks that this engine is never looser than `referencePolicy`, and that status and rule ids match
outside the five cases below.

## Questions for H1 (`TODO(decision)` in code)

Here this engine is stricter than `referencePolicy`. D-008 makes the kit the definition, and the kit allows all five.

1. **R5:** an `APPROVE` with no amount is blocked, because it cannot be shown to be bounded.
2. **R9, empty slots:** "all sensitive slots trusted" must not pass when there are no sensitive slots.
3. **R9 over R5/R6:** D-009 lets R9's ALLOW_AUTO replace any REQUIRE_CONFIRM, including R5's "new spender → confirm" and
   R6's "permission change + explicit confirm". Here R9 falls back to REQUIRE_CONFIRM in those cases.
4. **R12:** also blocks a non-native token outside the registry or without a descriptor (§5.6, I-E2). The invariant
   registry lists `token` as read by R12, but `referencePolicy` only reads `contract_unknown`.
5. **R4, unit vs action:** blocks an amount whose token does not match the action: a `TRANSFER_NATIVE` must move ETH,
   a `TRANSFER_ERC20` or `APPROVE` a token. The builder sends a native transfer's amount as wei, so 1000 DAI checked
   against DAI limits would otherwise send 1000 ETH. The resolver already flags this (`CONFLICTING_VALUES`); this is
   the policy's own check. Found by the Z3 proof of bounded authority.

`docs/INTERFACE_CHANGES.md` records the `PolicyInput` changes. `pasted` and `pasted_text` are now in `PolicyInput` (R9,
v2.1 M3). One gap is open: R15 cannot name the known address, because `lookalike_of_known` is a boolean (v2.1 M9).
