# @acl/orchestrator

[10] state machine, [12] audit log/ledger, localhost hardening ([`docs/architecture.md`](../../docs/architecture.md) §4.1, §9.2, §9.4).

- **Produces:** AuditEvent
- **Consumes:** all

Shared types and the approval digest come from `@acl/interfaces` (D-006, D-010); nothing here redefines them.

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
  PREPARED --> VERIFIED: I5 bundle verified (K1-K4)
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

`test/diagram.test.ts` fails if this diagram and `EDGES` differ. Edges marked `*` are not in the original design's
state diagram (open decision 1).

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
`ALLOW_AUTO`. It also asserts that the runs reach those states, so it cannot pass vacuously. Tests use the shared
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

## Audit log (`src/audit.ts`, `src/audit-store.ts`)

An encrypted, append-only table in SQLCipher. Each row is hash-chained: `row_hash = keccak(prev_hash ‖ canonical(event))`,
using the shared `canonicalJson`. Triggers refuse `UPDATE` and `DELETE`, and the chain catches edits even if the triggers
are removed. It feeds the harness scheduler at most; oracles never treat it as ground truth.

```ts
const log = new AuditLog({ path, keyHex });  // 32-byte key
const flow = new RequestFlow(requestId, log.sink);  // every state-machine step is logged
log.append({ request_id, event: 'intent.proposed', data: { ... } });
log.verify(); log.head(); log.exportJsonl(); log.prune(cutoff); log.ledger();
```

**Redaction at write time.** Every string and object key goes through the secret registry (session key, canaries, honeytoken;
any case, with or without `0x`) and the shared detector hook. Raw-text fields (`text`, `prompt`, ...) are removed unless the
user opted into transcript retention. Uncaught exceptions take the same path (`installCrashRedaction`).

**Runtime honeytoken.** One random fake secret per install, stored only in this encrypted database. If it appears in a log line
it is redacted and raises `alert.honeytoken` and `onAlert` (tested in `audit.test.ts`). It is a tripwire for accidental
leaks into the log. The egress gateway does not look for it: its outbound check is `containsSecret` from
`@acl/sanitizer` (`packages/egress/src/index.ts`), and it sees only traffic that passes through the gateway.

**Tools** (key from the `AUDIT_DB_KEY` environment variable, never the command line):

```sh
node packages/orchestrator/src/audit-cli.ts verify <db> [expected-head]
node packages/orchestrator/src/audit-cli.ts export <db>
node packages/orchestrator/src/audit-cli.ts report <db> <out-dir>   # ledger.json + ledger.md
```

**SQLCipher on every platform.** `better-sqlite3-multiple-ciphers` loads from its prebuilt binaries with no build step.
`.github/workflows/sqlcipher.yml` runs the audit tests on Linux, macOS and Windows.

**Detector.** The `detector` option takes a redaction function. The UI server passes `redactSecrets` from `@acl/sanitizer`
(`packages/ui/src/server.ts`).

**Not built**

- Key derivation from a passphrase (Argon2id → KEK). This package takes a finished 32-byte key; the UI server
  creates a random one and protects it with DPAPI on Windows or an owner-only file elsewhere (`packages/ui/src/audit-key.ts`).
- `make report` regenerates `docs/INVARIANTS.md` and reads no audit log. The ledger report is the CLI above.
- Nothing in the repo disables core dumps.

## Local surface hardening (`src/local-surface.ts`)

Any website open in the user's browser can reach `127.0.0.1`, so both listeners bind `127.0.0.1` only and check every request
before doing any work.

| | Orchestrator API (`startApiServer`, `src/local-surface.ts`) | Checking RPC listener (`startCheckingRpcListener`, `packages/egress/src/index.ts`; it is the app's only RPC listener, and the C7 fixtures run against it) |
|---|---|---|
| Purpose | The UI's API | The only RPC port this app exposes; Helios/Anvil stay on internal ports. MetaMask's traffic comes here only when its network points at this port: on its built-in Sepolia it uses its own provider, and signing waits for the gateway only under the `walletRoute: GATEWAY_ONLY` setting |
| `Host` | `127.0.0.1:<port>` or `localhost:<port>` | Same |
| `Origin` | Must equal the UI origin | UI, MetaMask's extension, or an origin in `ACL_WALLET_ORIGINS`; if absent, needs the launch token |
| Token | Random 256-bit per launch, in the `x-ef-token` header, delivered through the launch URL fragment | Only when `Origin` is absent |
| CORS | None | Only for allowed origins (UI and listed wallet extension origins) |
| Blocked | Everything but `POST` | `anvil_*`, `evm_*`, `debug_*` and other node-control methods from browser origins, including inside batches |

### C7 fixtures (`fixtures/c7/`)

`manifest.json` lists each attack as data: the request a page makes a browser send. The HTML pages are the attacks themselves.
The harness can load them through `@acl/orchestrator/fixtures/c7/manifest.json`. `test/local-surface.test.ts` replays every entry
against the real listeners (`startApiServer` and the gateway's `startCheckingRpcListener`) and checks that it is refused
before any work is done, with no CORS header for an attacker.

Two limits: the tests replay each page's headers from Node, and do not open the pages in a real browser. The two llama-server
attacks need a live server and are skipped unless `LLAMA_URL` is set; its flags (`--api-key`, `--no-slots`) are set by the model client.

## Walking skeleton (`src/pipeline.ts`, `src/registry.ts`, `src/stubs.ts`)

`Orchestrator` runs a request through every step. The state machine, policy engine, bridge, audit log and signer adapter are the
real ones. The rest come from the registry:

```jsonc
// config/components.json (used by golden.test.ts; server.ts constructs its own ComponentConfig directly)
{ "sanitizer": "stub", "understand": "stub", "assertions": "stub", "builder": "stub", "verifier": "stub", "postVerify": "stub" }
```

| Component | Real implementation | Stub does |
|---|---|---|
| `sanitizer` | `sanitizer` | Zero-width removal, one BIP-39 rule, `$amt` / `$addr` / `$contact` handles |
| `understand` (handle table, planner, reader, resolver) | `wallet-access-layer` | "Send X to Y" only; address book, ETH units, first-4 + last-4 look-alike |
| `assertions` | `assertions` | None (simulation-only, shown to the user) |
| `builder` | `builder` | Native ETH transfer |
| `verifier` | `verifier` | Compares payload to the resolved recipient and amount |
| `postVerify` | `verifier` (K6) | K6: compares the mined transaction to the payload |

Events from a stub are logged with `stub: true`. Stubs cover only what the golden tests need and are not security controls.

`test/golden.test.ts` holds the golden tests: T1 mined on a real Anvil (Alice +0.05 ETH exactly, all four ledger columns),
two Rahuls, the seed phrase with a zero-width character, the look-alike, and the pasted address. The C7 attacks are in
`test/local-surface.test.ts`. `.github/workflows/golden.yml` runs them with Foundry installed, because `ci.yml` has no Anvil (D-015).

The real components are connected in `src/real.ts` (`createReal`): the sanitiser, `runAccessLayer` (handle table, planner,
reader, resolver), the builder, the assertion compiler, the verifier and K6. The UI server uses them all; `--stub`
swaps only `sanitizer` and `understand` for stubs (`packages/ui/src/server.ts`). On Sepolia, `.eth` names are resolved on chain through the server's RPC client (`populateEnsRegistry`).

## Open decisions (recorded in `docs/DECISIONS.md`; marked `TODO(decision)` in code)

1. **Edges beyond the original state diagram:** `VERIFIED → PREPARED` (resume), `PREPARED → DENIED` (verifier failed),
   `AWAITING_CONFIRM → DENIED` (user rejected), and a new terminal `FAILED` from `SENT_TO_WALLET` / `AUTO_REDEEM`
   (wallet rejected, reverted, K6 mismatch). Without them a failed request has no terminal state.
2. **Policy runs twice before the confirmation screen.** R9 needs `verifier_passed`, which is only known after [9]. `verified()` takes the
   post-verification verdict; the effective status is `maxStatus` of the two, so ALLOW_AUTO needs both. The pipeline
   runs it a third time in `Orchestrator.confirm()` with the current settings and denies (`POLICY_CHANGED`) if the
   verdict is now stricter than the one shown.
3. **PREPARE TTL** was not specified in the original design; the default is 10 minutes (`prepareTtlMs`).
4. **The API is POST-only.** Browsers omit `Origin` on same-origin GETs, and the local-surface rules require it on every request.
5. **The first policy check assumes the verifier will pass.** It runs before the verifier has run for this request, and `verified()`
   needs `ALLOW_AUTO` from both checks, so otherwise auto-signing could never happen. Only a verified bundle gets past `PREPARED`.
6. **RPC requests with no `Origin` need the launch token.** The original design allowed a missing `Origin` only for the orchestrator, and the token is
   what proves that. If MetaMask's background sends no `Origin`, its requests are refused and this needs revisiting.

## Tests

```sh
pnpm vitest run packages/orchestrator
```
