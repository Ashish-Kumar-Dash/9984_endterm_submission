# Proposed interface changes

Proposed changes to the shared interfaces (`@acl/interfaces` and the API between the UI and the orchestrator). A
proposal is implemented only after it is accepted; each entry states its current status.

## PolicyInput (`@acl/interfaces`)

### 1. Add `pasted` to sensitive slots

- **Status.** Accepted and implemented on `main` (`pasted` and `limits.token` in `packages/interfaces/src/policy-input.ts`).

- **Problem.** R9 requires that a pasted address or ENS name is never eligible for ALLOW_AUTO, because copying
  from transaction history is the main address-poisoning path. `PolicyInput` has no field for this, so the policy engine
  cannot see it, and the C4 kit cannot test it. A pasted address with label `USER` could reach ALLOW_AUTO when this was raised.
- **Proposal.** Add `pasted: z.boolean()` to `Labelled`. R9 requires `pasted === false` on every sensitive slot. Add a
  `pasted` perturbation and an R9 clause to the C4 kit. The resolver sets it from the I1 handle.
- **Impact.** `policy-input.ts`, and in `packages/harness/src/c4/`: `reference-policy.ts`, `arbitraries.ts`, `properties.ts`;
  plus one line in `@acl/policy`.
- **Must land before** the resolver produces real inputs.

### 2. Carry the look-alike match

- **Status.** Not implemented: `lookalike_of_known` is still a boolean in `policy-input.ts`.
- **Problem.** The R15 message should name the known address it resembles and link the address-book screen.
  `PolicyInput.lookalike_of_known` is a boolean, so the engine can only say "looks like a known address".
- **Proposal.** Replace it with `lookalike: z.strictObject({ slot: z.enum(['recipient', 'spender']), known_address: Address, contact_label: z.string().nullable() }).nullable()`.
  The label is the user's own address-book text, so it is safe to show.
- **Impact.** The same files as above, and I4 if the UI should receive it as a structured field instead of in `reason`.

### 3. Pasted text left in the typed words (`pasted_text`, I1 `pasted_inline`)

- **Status.** Implemented on `main` (bug 56). Both fields are optional, so existing producers are unchanged.
- **Problem.** A short paste with no paste signal stays in the user's words. The planner reads it as theirs, and only
  addresses, ENS names and amounts in it are marked `pasted`: a saved contact name is not. A pasted "send 0.05 ETH to
  Alice" therefore passed every R9 slot check and could be signed by the session key with no prompt.
- **Change.** I1 `SanitizedIntake.pasted_inline: z.literal(true).optional()`, set by the sanitizer when a pasted span
  is not moved into a `$doc`. The pipeline passes it to the bridge, which sets `PolicyInput.pasted_text:
  z.boolean().optional()`. R9 requires it to be absent or false. R3/R4 also treat a `pasted` slot as tainted (explicit
  confirmation), except a pasted spender the user typed back (`spender_confirmed`, R5).
- **Impact.** `interfaces` (i1.ts, policy-input.ts, invariants.ts R3/R4/R9), `sanitizer`, `orchestrator` (pipeline,
  stub), `resolver-bridge`, `policy`, the C4 reference policy and arbitraries; schemas and INVARIANTS.md regenerated.

### 4. Let R15 ask for the explicit confirmation (near look-alike tier)

- **Status.** Implemented (bug 103, review of PR #230): `RULE_OUTCOMES.R15` is `['REQUIRE_EXPLICIT_TAINT_CONFIRM',
  'BLOCK_VIOLATION']` and `@acl/policy` fires the near tier as R15; schemas and INVARIANTS.md regenerated.
- **Problem.** The near look-alike tier (bug 93: 4–5 hex characters shared across the ends) is R15's rule, and
  INVARIANTS.md describes it under R15. It is meant to give `REQUIRE_EXPLICIT_TAINT_CONFIRM`, but
  `RULE_OUTCOMES.R15` in `rules.ts` allows only `BLOCK_VIOLATION`. `RequestFlow` checks every verdict against I4, so
  each near look-alike threw `schema-invalid input for POLICY_CHECKED` in the pipeline, and no warning screen was shown.
- **Proposal.** `R15: ['REQUIRE_EXPLICIT_TAINT_CONFIRM', 'BLOCK_VIOLATION']`. `@acl/policy` then moves the near tier
  back from R3 to R15 (one line, `r15` in `policy.ts`).
- **Impact.** `rules.ts` and INVARIANTS.md regenerated (R15's outcome column). The C4 reference policy could add the
  near tier, with a property that `near_lookalike` is never ALLOW_AUTO.

## I5 UnsignedPayload and SignOutcome (for session permissions)

### 1. `PERMISSION_REQUEST` payload and `GRANTED` outcome

- **Status.** Implemented on `main` ([`session-permissions.md`](session-permissions.md), Decision 3).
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
  `simulateAndVerify.ts` (refuses this kind; `verifyPermission` checks it), harness G2 (`packages/harness/src/oracles.ts`).

### 3. User preferences (R18) (a `PolicyInput` change, listed here with the other proposals)

- **Status.** Accepted and implemented on `main` (see [`user-settings.md`](user-settings.md#your-preferences-r18)).
- **Problem.** The Settings panel had a "Your preferences" box, but a fixed regex in the browser read it, it understood
  one sentence shape ("ask twice above 1 ETH"), and it only delayed the Sign button. "Never pay Alice" was ignored, and
  nothing stopped a transaction on the server, an agent proposal, or a session-key path.
- **Proposal.** Add `user_preferences?: UserPreference[]` to `PolicyInput` and rule **R18** to the rule table:
  `{ id, effect: BLOCK | CONFIRM_TWICE, counterparties: Address[] | null, token: Address | 'ETH' | null, above: Uint256Str | null }`.
  R18 fires when every set part matches a value-moving action (transfers and approvals; never a revocation): BLOCK →
  `BLOCK_VIOLATION`, CONFIRM_TWICE → `REQUIRE_EXPLICIT_TAINT_CONFIRM` (which also rules out ALLOW_AUTO). The outcome
  detail is fixed text, `Preference <id>: …` (`PREFERENCE_DETAIL`), never request content.
- **Optional field.** Producers that know nothing about preferences, and the existing C4 arbitraries, are unchanged.
- **C4 kit** (`packages/harness/src/c4/`). The reference policy implements R18 independently. There is a perturbation that aims a preference at the
  generated request (its counterparty, token, and a threshold at the amount, ±1). There are properties for block,
  for ask-twice never auto-signing, and for R18 never blocking when no block preference matches. Two mutants must be
  caught: preferences ignored, and an inclusive threshold.
- **Impact.** `policy-input.ts`, `rules.ts`, `invariants.ts` (R18, docs regenerated), `@acl/policy`, the bridge's
  `PolicyContext.user_preferences`, the orchestrator's `Settings.preferences`, `schemas/policy.PolicyInput.schema.json`.

## PolicyInput `recipient_is_grant_recipient` (bug 108)

- **Status.** Implemented on `main` (`recipient_is_grant_recipient` in `packages/interfaces/src/policy-input.ts`).

- **Problem.** In the live MetaMask session test on Sepolia, R9 refused to auto-sign a payment inside the session
  grant only because its recipient was a contact saved from a paste (`ADDRESS_BOOK_FROM_EXTERNAL`). Yet the user had
  confirmed that exact address on the grant's own confirmation screen. `within_delegation_scope` is one boolean, also
  true for a grant without a recipient, so policy cannot tell "this is the grant's bound recipient".
- **Change.** One optional boolean, `recipient_is_grant_recipient` (absent = no). The orchestrator sets it only from an
  address compare with the active grant's recipient. R9 accepts an `ADDRESS_BOOK_FROM_EXTERNAL` recipient only when it
  is true and `within_delegation_scope` is true. Every other R9 condition is unchanged, and a grant without a
  recipient never sets it.
- **Rejected.** (1) Saving every pasted contact as `ADDRESS_BOOK`: it launders the address book (`ADDRESS_BOOK_LAUNDERING`)
  for every payment, not just this grant. (2) Relabelling the recipient as `ADDRESS_BOOK` inside the PolicyInput only:
  policy, audit and C4 could no longer see that it was pasted.
- **Impact.** `policy-input.ts`, `invariants.ts` (R9 text and inputs; `docs/INVARIANTS.md` regenerated),
  `schemas/policy.PolicyInput.schema.json`, `@acl/policy` R9, the bridge, the orchestrator. Optional, so existing
  producers and the C4 arbitraries are unchanged.

## Submit segments `quote` marker (UI → orchestrator)

- **Status.** Implemented on `main` (`quote` in the `/api/submit` schema, `packages/ui/src/server.ts`).
- **Problem.** The help route left out a quoted reply by guessing: any pasted segment whose lines all start with ">"
  counted as a quote, so a "> " email thread pasted from elsewhere was treated like the Quote button's text.
- **Change.** A segment may carry `quote: true` (`/api/submit` schema `z.literal(true).optional()`;
  `SubmissionInput.segments`). Only the UI's Quote button sets it (`ui/app/quote.ts` `markQuotes`, on pasted segments
  whose text it inserted). `withoutQuotes` in `orchestrator/src/pipeline.ts` reads the marker instead of the "> " guess.
  The marker never raises trust: a quoted segment stays `pasted: true`, and the planner still gets the whole message.
- **Impact.** `ui/app/provenance.ts` `Segment`, `ui/app/Composer.tsx`, `ui/src/server.ts`, `orchestrator/src/registry.ts`.
  Callers that send no marker get the cautious result: their pasted text is not removed from help questions.
