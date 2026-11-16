# @acl/policy

**Owner:** H2

[6] policy engine R1–R16 (TypeScript, pure functions). Rule spec owned by H1: `@acl/interfaces` invariants + the C4 kit in `@acl/harness` (§5.7).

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

The state machine calls this twice: before the build, and after verification with `verifier_passed` set (R9).

## Tests

```sh
pnpm vitest run packages/policy                 # unit tests, H1's C4 kit (3k inputs) and a comparison with referencePolicy
pnpm vitest run --mode fuzz packages/policy/test/c4   # the same kit with 100k inputs
```

`test/c4.test.ts` runs H1's C4 kit from this package, so `@acl/harness` needs no change. `pnpm test` covers it in CI at
3k inputs. To include this engine in `pnpm fuzz-ci` as well, H1 can add it to `ENGINES` in the harness C4 test.

The comparison test checks that this engine is never looser than `referencePolicy`, and that status and rule ids match
outside the five cases below.

## Bounded authority proof (`test/smt.test.ts`)

Fuzzing says "we found no bypass". This says "there is none", for the amount and approval rules.

**Claim.** If a PREPARE or EXECUTE request gets a verdict that can lead to a signature (ALLOW_AUTO, REQUIRE_CONFIRM,
REQUIRE_EXPLICIT_TAINT_CONFIRM), then it is inside the user's authority: a proposable action, an amount within
`per_tx`, `daily_remaining` and `hard_cap` in the limits' own token, an amount whose token fits the action, and for an
approval a bounded `APPROVE` within `approve_max` whose untrusted spender is allowlisted.

**How.**

1. *Proof.* `MODEL` restates R1, R4, R5 and R8. Z3 checks `MODEL ∧ ¬AUTHORITY` over 256-bit amounts and limits and every
   mode, action, token and approval shape. `unsat` means no input breaks the claim. `sat` prints the input and replays
   it through the real `evaluatePolicy`.
2. *Conformance.* The proof is about `MODEL`, so the test also pins `policy.ts` to it. The rules read amounts only
   through `>` against the four limits, so the sweep covers every combination of those comparisons, at a = limit and
   a = limit + 1, near 0 and near 2^256, for every mode, action, token and approval shape (673,200 inputs). Each real
   verdict must match `MODEL` and satisfy `AUTHORITY`.

`MODEL` and `AUTHORITY` are written once over a small algebra and run both on Z3 terms and on plain values, so the proof
and the sweep use the same definitions.

**What a failure looks like.** A bug in `policy.ts`, such as dropping the hard-cap check, fails the sweep with the exact
input that now gets signed. A rule removed from `MODEL` fails the proof with Z3's counterexample.

**Not covered.** Only the amount and approval rules are modelled. The other rules only add escalations, so they are held
at their quietest, the worst case for this claim (`combineOutcomes` never lowers a status, D-009). Whether `PolicyInput`
describes the real request (sanitizer, resolver, builder) is outside this proof. The daily limit is only as fresh as
the `daily_remaining` it is given.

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

Two interface gaps are written up in `docs/INTERFACE_CHANGES.md`: `pasted` is not in `PolicyInput` (R9, v2.1 M3), and
R15 cannot name the known address (v2.1 M9).
