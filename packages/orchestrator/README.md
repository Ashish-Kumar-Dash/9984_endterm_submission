# @acl/orchestrator

Owner: **H2**. Access-layer runtime (architecture v2.1 §4.2, §5.11, §5.12). This first slice has two parts:

- `src/machine.ts`: the request state machine. One `RequestFlow` per `request_id`, an explicit `EDGES` table, and
  an audit event for every transition. Illegal transitions are logged and throw `FlowError`.
- `src/digest.ts`: `approvalDigest(payload, assertionSpec, renderModel)`, the shared §5.11 digest (K5; BC1 to
  review), plus `canonicalJson`.

Component wiring (registry, stubs), policy, resolver, audit storage and UI come in later PRs.

## States

Every edge here is in `EDGES`, and `test/diagram.test.ts` fails if the two ever differ. Edges marked `*` are added
beyond the §4.2 diagram (open decision 1 below).

```mermaid
stateDiagram-v2
  [*] --> RECEIVED
  RECEIVED --> SANITISED
  SANITISED --> BLOCKED_SECRET: secret detected
  SANITISED --> INTERPRETED
  INTERPRETED --> CLARIFYING: model / resolver asks
  CLARIFYING --> INTERPRETED: user answers
  INTERPRETED --> RESOLVED
  RESOLVED --> POLICY_CHECKED
  POLICY_CHECKED --> DENIED: BLOCK_VIOLATION
  POLICY_CHECKED --> CLARIFYING: HALT_CLARIFY
  POLICY_CHECKED --> EXPLAINED: mode EXPLAIN
  POLICY_CHECKED --> PREPARED: mode PREPARE / EXECUTE
  PREPARED --> VERIFIED: K1-K5 pass
  PREPARED --> DENIED: * verifier failed
  VERIFIED --> AWAITING_CONFIRM: REQUIRE_(EXPLICIT_TAINT_)CONFIRM
  VERIFIED --> AUTO_REDEEM: ALLOW_AUTO twice (R9)
  VERIFIED --> PREPARED: * resume (PREPARE mode, within TTL)
  AWAITING_CONFIRM --> SENT_TO_WALLET: approved digest == sent payload
  AWAITING_CONFIRM --> DENIED: * user rejected
  SENT_TO_WALLET --> POST_VERIFIED: mined, K6
  SENT_TO_WALLET --> FAILED: * rejected / reverted / K6 mismatch
  AUTO_REDEEM --> POST_VERIFIED: mined, K6
  AUTO_REDEEM --> FAILED: * reverted / K6 mismatch
  BLOCKED_SECRET --> [*]
  DENIED --> [*]
  EXPLAINED --> [*]
  POST_VERIFIED --> [*]
  FAILED --> [*]
```

## Guards (tested in `test/machine.test.ts`)

| Rule | Where |
|---|---|
| `BLOCKED_SECRET` ends the request; its event carries only kind + count | `sanitised()` |
| No `SENT_TO_WALLET` without `approve()` at `AWAITING_CONFIRM` | `sendToWallet()` |
| The payload sent must hash to the approved digest; a mismatch invalidates the approval | `sendToWallet()` |
| An approval belongs to one request and is used once | `approve()`, `sendToWallet()` |
| EXPLAIN stops at `EXPLAINED`; PREPARE stops at `VERIFIED` with a TTL; `resume()` re-verifies from `PREPARED` | `policyChecked()`, `verified()`, `resume()` |
| `AUTO_REDEEM` only if mode is EXECUTE **and** both the pre-build and post-verification verdicts are `ALLOW_AUTO` (R9) | `verified()` |

A fast-check property drives random call sequences (3,000 runs, fixed seed) and checks that every logged transition is in `EDGES`,
that `SENT_TO_WALLET` always follows an approval of the same digest, and that `AUTO_REDEEM` only follows `ALLOW_AUTO`.
It also asserts the runs actually reach those states, so it cannot pass vacuously.

## How callers use it

```ts
const flow = new RequestFlow(requestId, auditSink);
flow.sanitised(intake.blocked);            // → SANITISED (→ BLOCKED_SECRET)
flow.interpreted(intent.mode);             // → INTERPRETED
flow.resolved();                           // → RESOLVED   (or flow.clarify(code))
flow.policyChecked(verdict);               // → DENIED | CLARIFYING | EXPLAINED | stays for the builder
flow.prepared(payload, assertionSpec);     // → PREPARED
flow.verified(renderModel, finalVerdict);  // → VERIFIED → AWAITING_CONFIRM | AUTO_REDEEM (PREPARE mode stops)
flow.approve({ request_id, digest });      // user approved what the screen showed
const toWallet = flow.sendToWallet(payload, assertionSpec, renderModel); // → SENT_TO_WALLET
flow.postVerified();                       // → POST_VERIFIED (or flow.fail(code))
```

## Open decisions (for `DECISIONS.md`, marked `TODO(decision)` in code)

1. **Edges added beyond the §4.2 diagram:** `VERIFIED → PREPARED` (resume), `PREPARED → DENIED` (verifier failed),
   `AWAITING_CONFIRM → DENIED` (user rejected), and a new terminal `FAILED` from `SENT_TO_WALLET` / `AUTO_REDEEM`
   (wallet rejected, reverted, K6 mismatch). Without them a failed request has no terminal state. H1 to confirm.
2. **Policy runs twice.** R9 needs "verifier passed", but policy runs before the build. `verified()` takes a
   post-verification verdict, and the effective verdict is the stricter of the two.
3. **`canonical(...)` in §5.11** is the ABI encoding of `(uint256 chainId, address from, (address to, uint256 value,
   bytes data)[] calls)`, or `(uint256, address, bytes32 typedDataHash)` for EIP-712, and it is **hashed before**
   concatenation: `keccak(keccak(canonical) ‖ keccak(spec) ‖ keccak(render))`, a fixed 96-byte preimage. §5.11 writes
   it unhashed; this form is the one `computeK5ApprovalDigest` in PR #1 uses, and both give the same digest (checked
   against #1's code). The assertion spec and render model are hashed as sorted-key JSON (bigint as a decimal string).
   The shared test vector is `fixtures/digest-t1.json` (`@acl/orchestrator/fixtures/digest-t1.json`): the signer
   process (BC2) and the harness (H1) should load it in their own tests. BC1 to confirm.
4. **PREPARE TTL** is not given in §4.2; the default is 10 minutes (`prepareTtlMs`).

## Interfaces used before they exist

`Mode` (I2), `Verdict` / `VerdictStatus` (I4) and `Payload` (part of I5) are minimal local types. They move to
`@acl/interfaces` when I2, I4 and I5 are drafted there (next PR, after #2 merges).

## Tests

```bash
corepack pnpm vitest run packages/orchestrator
```
