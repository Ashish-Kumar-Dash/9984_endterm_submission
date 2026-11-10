# @acl/resolver-bridge

**Owner:** H2 (plumbing), AI1 (intent checks), AI2 (reader post-rules)

[5] resolver (Sec. 5.6).

- **Produces:** `PolicyInput` (D-011)
- **Consumes:** the output of AI1's resolver in #7

AI1's `DeterministicResolver` in #7 already does the resolving: contacts, units, look-alikes, drift, literal corroboration. So
this package does not repeat it. It holds the bridge from that output to the shared `PolicyInput`, so the policy engine [6] makes
the decision.

```ts
import { toPolicyInput, hiddenOnlyValues } from '@acl/resolver-bridge';
const input = toPolicyInput(resolvedIntent, context);   // throws if the result is not a valid PolicyInput
const verdict = evaluatePolicy(input);
```

`context` holds what the resolver cannot know: signing path, act mode, limits, verifier result, and spender and token checks.

## The rule

The bridge can never loosen what the resolver found.

| Resolver said | Becomes |
|---|---|
| `LOOKALIKE_ADDRESS` | `lookalike_of_known` (R15) |
| `UNSUPPORTED_CHAIN` | The chain id, or `UNKNOWN_CHAIN_ID` if it could not be identified (R2) |
| `NON_REGISTRY_TOKEN` | `contract_unknown` (R12) |
| `CROSS_TURN_DRIFT` | `drift`: once, or repeated if the resolver blocked (R7) |
| A clarify flag | `ambiguity_flags` or `conflict_flags` (R8) |
| A flag or reader rule this file does not know | `ambiguity_flags` (R8) |
| Any `HALT_CLARIFY` | Always adds `RESOLVER_HALT` (R8) |
| A `BLOCK_VIOLATION` with no field to carry it | An action outside the task set (R1) |

## A pasted address never auto-signs

`PolicyInput` has no `pasted` field yet, but #7's output does. So a pasted recipient or spender leaves the session path and gets a
wallet confirmation, which is what R9 and v2.1 M3 require. `TODO(decision)`: replace this with the real field if H1 accepts the
proposal in #9.

## Assumes #7 is merged

`ResolvedIntentLike` describes #7's `ResolvedIntent` by shape, so this works whatever name #7 lands under; switch to importing the
real type once it is in. `test/fixtures/resolved-intents.json` is real output from #7's resolver (commit `ca3fd52`), so regenerate
it if that output changes.

## Not in here

- On-chain ENS and fetching the constant query set: #7 takes these as prefetched `ensRegistry` / `accountBalances` values. The
  fetching comes with the walking skeleton, when there is a chain to read.
- R15's message naming the known address: #7 already gives this in `lookalike_details`, for the UI to show.

## Tests

```sh
pnpm vitest run packages/resolver-bridge
```
