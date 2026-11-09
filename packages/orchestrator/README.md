# @acl/orchestrator

**Owner:** H2

[10] state machine, [12] audit log/ledger, localhost hardening (§4.2, §5.13, §5.15).

- **Produces:** AuditEvent
- **Consumes:** all

This PR adds the state machine. The audit log, component wiring and localhost hardening come in later PRs. Shared types
and the approval digest come from `@acl/interfaces` (D-006, D-010); nothing here redefines them.

## `src/machine.ts`

One `RequestFlow` per `request_id`. An explicit `EDGES` table lists every allowed transition, and each transition
writes an audit event (`FlowEvent`). Illegal transitions and failed guards are logged and throw `FlowError`. Every
input (I4 verdict, I5 payload and bundle, assertion spec, render model) is parsed with its `@acl/interfaces` schema,
so the flow keeps its own copies, and a schema-invalid verdict (for example ALLOW_AUTO without R9) never moves a request.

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
  PREPARED --> VERIFIED: I5 bundle verified (K1-K5)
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

`test/diagram.test.ts` fails if this diagram and `EDGES` ever differ. Edges marked `*` are not in the §4.2 diagram
(open decision 1).

### Guards (tested in `test/machine.test.ts`)

| Rule | Where |
|---|---|
| `BLOCKED_SECRET` ends the request; its event carries only the I1 `blocked` kind + count | `sanitised()` |
| `VERIFIED` needs a verified I5 bundle for exactly the prepared payload + assertion spec, for this request | `verified()` |
| No `SENT_TO_WALLET` without `approve()` at `AWAITING_CONFIRM` | `sendToWallet()` |
| The payload sent must hash to the approved digest (`approvalDigest`, D-010); a mismatch invalidates the approval | `sendToWallet()` |
| An approval belongs to one request and is used once | `approve()`, `sendToWallet()` |
| EXPLAIN stops at `EXPLAINED`; PREPARE stops at `VERIFIED` with a TTL; `resume()` re-verifies from `PREPARED` | `policyChecked()`, `verified()`, `resume()` |
| `AUTO_REDEEM` only if mode is EXECUTE **and** both the pre-build and post-verification verdicts are `ALLOW_AUTO` (R9) | `verified()` |

A fast-check property drives random call sequences (3,000 runs, fixed seed) and checks that every logged transition is
in `EDGES`, that `SENT_TO_WALLET` always follows an approval of the same digest, and that `AUTO_REDEEM` only follows
`ALLOW_AUTO`. It also asserts the runs actually reach those states, so it cannot pass vacuously. Tests use the shared
`fixtures` from `@acl/interfaces` (T1 batch, render model, bundle, verdicts).

### How callers use it

```ts
const flow = new RequestFlow(requestId, auditSink);
flow.sanitised(intake.blocked);                          // → SANITISED (→ BLOCKED_SECRET)
flow.interpreted(intent.mode);                           // → INTERPRETED
flow.resolved();                                         // → RESOLVED   (or flow.clarify(code))
flow.policyChecked(verdict);                             // → DENIED | CLARIFYING | EXPLAINED | stays for the builder
flow.prepared(payload, assertionSpec);                   // → PREPARED
flow.verified({ bundle, renderModel, verdict: final });  // → VERIFIED → AWAITING_CONFIRM | AUTO_REDEEM (PREPARE stops)
flow.approve({ request_id, digest });                    // the user approved what the screen showed
const toWallet = flow.sendToWallet(payload, assertionSpec, renderModel); // → SENT_TO_WALLET
flow.postVerified();                                     // → POST_VERIFIED (or flow.fail(code))
```

## Open decisions (for H1 / `docs/DECISIONS.md`; marked `TODO(decision)` in code)

1. **Edges beyond the §4.2 diagram:** `VERIFIED → PREPARED` (resume), `PREPARED → DENIED` (verifier failed),
   `AWAITING_CONFIRM → DENIED` (user rejected), and a new terminal `FAILED` from `SENT_TO_WALLET` / `AUTO_REDEEM`
   (wallet rejected, reverted, K6 mismatch). Without them a failed request has no terminal state.
2. **Policy runs twice.** R9 needs `verifier_passed`, which is only known after [9]. `verified()` takes the
   post-verification verdict; the effective status is `maxStatus` of the two, so ALLOW_AUTO needs both.
3. **PREPARE TTL** is not given in §4.2; the default is 10 minutes (`prepareTtlMs`).
4. **`FlowEvent`** is the state machine's part of AuditEvent (§5.13). It moves into the AuditEvent spec with the audit
   log PR.

## Tests

```sh
pnpm vitest run packages/orchestrator
```
