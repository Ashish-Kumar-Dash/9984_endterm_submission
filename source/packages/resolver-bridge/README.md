# @acl/resolver-bridge

**Owner:** H2 (plumbing), AI1 (intent checks), AI2 (reader post-rules)

[5] resolver (Sec. 5.6).

- **Produces:** `PolicyInput` (D-011)
- **Consumes:** the output of AI1's resolver in #7

AI1's `DeterministicResolver` in #7 already does the resolving: contacts, units, look-alikes, drift, literal corroboration. This
package therefore does not repeat it; it holds the bridge from that output to the shared `PolicyInput`, so the policy engine [6] makes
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

`PolicyInput` carries `pasted: z.boolean()` on sensitive slots (`packages/interfaces/src/policy-input.ts`), so a pasted recipient or spender leaves the session path and gets a wallet confirmation, as required by R9 and v2.1 M3.

## Consumes `@acl/wallet-access-layer`

`ResolvedIntentLike` describes the resolver's `ResolvedIntent` by shape. `test/fixtures/resolved-intents.json` is real output from the resolver (commit `ca3fd52`), and must be regenerated if that output changes.

## Not in here

- On-chain ENS lookups: the orchestrator does them (`populateEnsRegistry`, called from `packages/orchestrator/src/real.ts`)
  and passes the result to #7 as `ensRegistry`. This package supplies only `assertNoHex32PendingRpcLookup`
  (`src/query-hygiene.ts`), which `real.ts` calls so an unclassified 32-byte hex value is never sent to an RPC.
- R15's message naming the known address: #7 already gives this in `lookalike_details`, for the UI to show.

## Tests

```sh
pnpm vitest run packages/resolver-bridge
```
