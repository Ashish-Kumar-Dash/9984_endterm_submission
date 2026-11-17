# Proposed interface changes

Proposals for the interface owner. Nothing here is implemented until the owner accepts it.

## PolicyInput (`@acl/interfaces`, owner H1), raised by H2

### 1. Add `pasted` to sensitive slots

- **Status.** Implemented on `feat/user-settings`, together with `limits.token` for per-token limits (see
  [`user-settings.md`](user-settings.md)). Kept here until H1 accepts it.

- **Problem.** §5.7 R9 and v2.1 M3 say a pasted address or ENS name is never eligible for ALLOW_AUTO, because copying
  from transaction history is the main address-poisoning path. `PolicyInput` has no field for this, so the policy engine
  cannot see it, and the C4 kit cannot test it. A pasted address with label `USER` can reach ALLOW_AUTO today.
- **Proposal.** Add `pasted: z.boolean()` to `Labelled`. R9 requires `pasted === false` on every sensitive slot. Add a
  `pasted` perturbation and an R9 clause to the C4 kit. The resolver sets it from the I1 handle.
- **Impact.** `policy-input.ts`, `reference-policy.ts`, `c4/arbitraries.ts`, `c4/properties.ts`, and one line in `@acl/policy`.
- **Must land before** the resolver produces real inputs.

### 2. Carry the look-alike match

- **Problem.** v2.1 M9 says the R15 message must name the known address it resembles and link the address-book screen.
  `PolicyInput.lookalike_of_known` is a boolean, so the engine can only say "looks like a known address".
- **Proposal.** Replace it with `lookalike: z.strictObject({ slot: z.enum(['recipient', 'spender']), known_address: Address, contact_label: z.string().nullable() }).nullable()`.
  The label is the user's own address-book text, so it is safe to show.
- **Impact.** The same files as above, and I4 if the UI should receive it as a structured field instead of in `reason`.

## I5 UnsignedPayload and SignOutcome (owner BC1/BC2), raised for session permissions

### 1. `PERMISSION_REQUEST` payload and `GRANTED` outcome

- **Status.** Implemented on `feat/session-permissions` ([`session-permissions.md`](session-permissions.md), Decision 3).
- **Problem.** MetaMask refuses `eth_signTypedData_v4` for a `Delegation` from a dApp when the delegator is one of its
  own accounts, so the ERC-7710 typed data the builder makes cannot be signed there. MetaMask supports ERC-7715
  `wallet_requestExecutionPermissions`, where the wallet builds and signs the delegation itself. That request, not
  typed data, is what the user approves on the MetaMask path.
- **Change.** `UnsignedPayload` gains `{ kind: 'PERMISSION_REQUEST', chain_id, from, request, recipient }`. `request`
  is the ERC-7715 request (`PermissionRequest`: periodic ERC-20 or native only, `isAdjustmentAllowed: false`, one expiry
  rule, chain and account equal to the payload's). `recipient` is a recurring allowance's payee, which ERC-7715 cannot
  express; this app binds it off chain (the within-scope check before R9). The approval digest's core for this kind is
  `canonical(chainId, from, permissionRequest, recipient)`. `SignOutcome` gains
  `{ status: 'GRANTED', kind: 'PERMISSION', context, delegation_manager }`; K6 decodes `context` and requires it to be
  inside the approved scope. `hasCalls(payload)` narrows to TX and BATCH for the code that reads `calls`.
- **Impact.** `i5.ts`, `digest.ts`, `schemas/`, the MetaMask adapter, `riskFlags.ts` (DELEGATION_GRANT),
  `simulateAndVerify.ts` (refuses this kind; `verifyPermission` checks it), harness G2.
