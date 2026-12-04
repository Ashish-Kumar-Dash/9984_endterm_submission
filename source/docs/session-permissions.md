# Session permissions: design note

Status: **built** (2026-11-17). The user chose the recommended option for every decision below (DPAPI key file;
the enforcers in the table; both grant paths; Settings gated on a live delegation; the app offers to fund the session
key). Closes README "Known limits" item 2. What was built, and what running it found, is at the end.

## Goal

The user can grant and revoke a scoped permission from the chat, and the automatic-signing presets work inside it:

- **Recurring allowance**: "let the session pay up to 50 USDC a month to 0xMerchant until March". Bound token,
  recipient, amount per period, expiry.
- **Agent spending limit**: "let automatic signing spend up to 20 USDC a day". Bound token, amount per period,
  expiry; any recipient that passes policy.

Same pipeline as everything else: the model labels, code resolves the scope, policy (R6) decides, the builder makes
the payload, the verifier decodes it twice, the user approves one digest, K6 checks the result. Automatic signing then
uses the session key only where R9 says `ALLOW_AUTO`, and the chain's caveat enforcers cap the damage if the session
key leaks.

## What exists today (checked 2026-11-20)

| Piece | Where | State |
|---|---|---|
| ERC-7710 delegation typed data, ERC-7715 request, redemption and `disableDelegation` calls. Caveats: amount per period, expiry, and the recipient where the grant names one | `packages/builder/src/permission.ts` | Built and wired: grant, automatic payment and revoke run from the app. `permission.ts` replaced the earlier `delegation.ts` (which had `OutcomeAssertions` as a caveat) and the `sepolia-layer` caveat encoder; both are removed |
| Session key signer process `[S]`, which re-checks the redemption and the digest | `packages/signer/src/signerWorker.ts`, `session-worker-core.ts`, `processManager.ts`, `session-key.ts` | Built and wired. `[S]` generates the key and keeps it in a DPAPI-protected file (owner-only elsewhere), per Decision 1 A. It gets an allowlisted environment (`workerEnv`). The request carries nonce, gas and fees, and the parent compares the signed bytes with the payload |
| R6 (permission change: confirm; from extracted content: block), R9 (auto only within scope) | `packages/policy/src/policy.ts` | Built. `within_delegation_scope` comes from the live delegation (`orchestrator/src/pipeline.ts`, the `within` value passed into the policy input). A grant counts as extracted content when its limit, recipient or amount came from a document, or when the message had pasted text left in it (`grantPasted` in `packages/resolver-bridge/src/policy-input.ts`) |
| `AUTO_REDEEM` state | `packages/orchestrator/src/machine.ts` | Reached when R9 answers `ALLOW_AUTO` and the transfer is within a live delegation (`redeem` in `pipeline.ts`) |
| K6 for typed data | `verifyK6TypedDataSignature`, `pipeline.ts` | Built |
| Presets `CONFIRM_ABOVE_LIMIT`, `SESSION_AUTO` | `packages/ui/src/settings-api.ts` | Offered while a delegation is live; without one a saved preset acts as `CONFIRM_ALL`, and the panel says why |
| `GRANT_PERMISSION` / `REVOKE_PERMISSION` | `interfaces/src/invariants.ts`, `orchestrator/src/pipeline.ts` | Built. No model slots (`slots: []`): code builds the scope from the request (`grantScope`), and the builder makes the payload |

## What is on Sepolia (checked 2026-11-17)

Addresses from `documents/Deployments.md` in MetaMask's Delegation Framework repository (not in this repo; v1.3.0, deterministic CREATE2, Sepolia
listed). Each was then checked with `eth_getCode` against `ethereum-sepolia-rpc.publicnode.com`:

| Contract | Address | Code on Sepolia |
|---|---|---|
| DelegationManager v1.3.0 | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | yes (11,503 bytes) |
| EIP7702StatelessDeleGatorImpl | `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` | yes |
| ERC20PeriodTransferEnforcer | `0x474e3Ae7E169e940607cC624Da8A15Eb120139aB` | yes |
| NativeTokenPeriodTransferEnforcer | `0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9` | yes |
| ERC20TransferAmountEnforcer (total, not per period) | `0xf100b0819427117EcF76Ed94B358B1A5b5C6D2Fc` | yes |
| TimestampEnforcer (expiry) | `0x1046bb45C8d673d4ea75321280DB34899413c069` | yes |
| AllowedCalldataEnforcer (recipient binding) | `0xc2b0d624c1c4319760C96503BA27C347F3260f55` | yes |
| AllowedTargetsEnforcer | `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB` | yes |
| AllowedMethodsEnforcer | `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5` | yes |
| ExactCalldataEnforcer | `0x99F2e9bF15ce5eC84685604836F71aB835DBBdED` | yes |
| RedeemerEnforcer | `0xE144b0b2618071B4E56f746313528a669c7E65c5` | yes |
| LimitedCallsEnforcer | `0x04658B29F6b82ed55274221a06Fc97D318E25416` | yes |
| ValueLteEnforcer | `0x92Bf12322527cAA612fd31a0e810472BBB106A8F` | yes |
| *Second DelegationManager once listed in `config/src/networks.ts` (removed)* | `0xDb6f1920A889355780Af7570498428a801B65896` | **no code** |

So the enforcers do exist on Sepolia. The second DelegationManager address was wrong and is gone: the repo has one
address (v1.3.0, `DELEGATION_FRAMEWORK` in `packages/builder/src/permission.ts` and `networks.ts`).

**Anvil** has none of this by itself. The runtime bytecode of the contracts above was copied from Sepolia and is
committed as a fixture (`packages/builder/fixtures/delegation-framework-v1.3.0.json`);
`packages/builder/scripts/anvil-framework.ts` writes it into Anvil at the same addresses (`anvil_setCode`), and
`pnpm anvil:smart-account` (`packages/ui/scripts/anvil-smart-account.ts`) runs that next to `OutcomeAssertions`. That
runs the real enforcers locally with no fork and no network at test time. DelegationManager's storage starts empty:
no owner and not paused, as required.

Two facts from the framework that shape the decisions:

1. **The delegator must be a smart account.** `redeemDelegations` calls `executeFromExecutor` on the delegator. A
   plain EOA has no such function, so a delegation from a plain EOA can be signed but never redeemed. The user's
   account must be an EIP-7702 account delegated to `EIP7702StatelessDeleGatorImpl` (MetaMask's smart account), which
   is what #94 already detects at connect (`batchAccountFor`, EIP-5792 `atomic: supported` plus code on chain).
2. **The session key pays gas.** The redeemer sends the transaction, so the session address needs Sepolia ETH.

## Decision 1: where the session key lives, and who may use it

The private key never enters the UI server, the orchestrator or the model processes. Only the signer process `[S]`
(`signerWorker.ts`, forked by `processManager.ts`) decrypts and uses it. The UI server knows the session **address**
only.

| Option | How | For | Against |
|---|---|---|---|
| **A. DPAPI key file (recommended)** | `<vault>.session-key.<chain>.<account>` (as built), 32 bytes protected with DPAPI for the current Windows user (`raw:` 0600 elsewhere), same `KeyProtector` as `vault-key.ts`. `[S]` reads the file itself; the path is the only thing passed to it | Starts unattended, so a prescheduled recurring payment can run; same protection as the vault already relies on | Any program running as the same Windows user can decrypt it. Bounded by the on-chain caveats: the worst case is one period's allowance until the user revokes |
| B. Passphrase (scrypt KEK, as an earlier `signerWorker.ts` had) | User types a passphrase at each start; `[S]` derives the KEK | Malware running as the user also needs the passphrase | New unlock screen; nothing automatic runs until the user unlocks after every restart |
| C. Inside the SQLCipher vault | A row in the vault | One store | The vault is opened by the UI server, so the key would pass through the process that must not see it |

Either way: one session key per (chain, user account), generated inside `[S]`, never exported, never logged; `[S]` is
forked with an allowlisted environment (`workerEnv` in `processManager.ts`). A revoked or expired delegation does not
delete the key. There is no "Forget session key" button yet: the key file (`<vault>.session-key.<chain>.<account>`)
stays until it is deleted by hand. The ETH on the session address is not stranded: Settings > *Return its ETH to my
account* has [S] sign a plain transfer of the balance, less the fee, to the account the key file is named for
(`checkSweep` in `session-worker-core.ts`: recipient from the file name, never from the request; 21,000 gas; gas price
at most 500 gwei). It is the only thing besides a redemption that [S] signs.

**The signed delegation itself** (not secret, but its integrity matters) goes in the vault: a new `permissions` table
with the delegation struct and signature (or the ERC-7715 context), its hash, the scope as code decoded it, status
(`ACTIVE`, `REVOKED`, `EXPIRED`) and the grant and revoke transaction hashes.

**Decision 1:** A (DPAPI, unattended), or B (passphrase at every start)? **Decided: A**, as built (`session-worker-core.ts`
`loadOrCreateSessionKey`, `key-protector.ts`).

## Decision 2: which enforcers bound the delegation

All from the table above, all on Sepolia. Proposed caveats, built only from resolved slots:

| Scope | ERC-20 | ETH |
|---|---|---|
| Amount per period | `ERC20PeriodTransferEnforcer` (token, amount, period seconds, start). It also pins the call to `token.transfer` with no ETH value | `NativeTokenPeriodTransferEnforcer` (amount, period seconds, start) |
| Expiry | `TimestampEnforcer` (before = expiry) | same |
| Recipient (recurring allowance only) | `AllowedCalldataEnforcer`: bytes 4..36 of the calldata == the recipient | `AllowedTargetsEnforcer` (recipient) plus `ExactCalldataEnforcer` (`0x`, no calldata) |
| Only the app's session key redeems | not needed: the delegate is the session address and the authority is root | same |

Dropped: the `OutcomeAssertions` caveat in the old `buildT4MerchantDelegationCaveats` (since removed; not a caveat enforcer; the
pre/post assertions keep running in the batch, not in the delegation).

The terms encoding is taken from the enforcer contracts, and every caveat is tested against the real bytecode on
Anvil (a transfer inside the limit succeeds, one wei over reverts, the wrong recipient reverts, after expiry reverts),
so an encoding mistake fails a test instead of shipping.

**Decision 2:** the user was asked to confirm these caveats, in particular an agent spending limit without a recipient
binding (the session can pay anyone R9 allows, up to the period cap) and the period choices offered (day, week, month =
30 days). **Decided:** as proposed. The resolver also accepts an hourly period (`parsePeriodToSeconds` in
`packages/wallet-access-layer/src/resolver.ts`); its daily total is bounded as described in *Differences from the plan*.

## Decision 3: how the user signs the grant

| Option | What MetaMask does | For | Against |
|---|---|---|---|
| A. `eth_signTypedData_v4` of the ERC-7710 `Delegation` (what `delegationTypedData` in `permission.ts` makes) | **Refuses.** MetaMask's signature controller rejects a `Delegation` signature request from an external origin when the delegator is a MetaMask account ([MetaMask/core#7917](https://github.com/MetaMask/core/issues/7917); MetaMask's docs say regular delegations cannot be signed through the extension) | The app's own code builds every byte; existing K6 for typed data applies as is | Does not work with MetaMask on Sepolia. Works only with the Anvil test signer |
| **B. ERC-7715 `wallet_requestExecutionPermissions` (recommended for MetaMask)** | MetaMask ("Advanced Permissions", production >= 13.23.0 for `erc20-token-periodic` / `native-token-periodic`) shows its own scope screen, builds and signs the delegation, returns `context` (the encoded delegation) and `delegationManager` | The supported path; MetaMask shows the scope too, so the user sees it twice from two sources | MetaMask builds the delegation, so code must decode what comes back and compare it with what was asked. The standard periodic types have no recipient field, so a recurring allowance's recipient is bound by this app (the within-scope check before R9), not on chain |
| C. Both | Typed data on Anvil (and any wallet that signs delegations), ERC-7715 with MetaMask | Anvil tests cover the full on-chain path with the app's caveats; Sepolia uses what MetaMask supports | Two grant paths to keep equal |

Recommended: **C**. One `PermissionScope` (delegate, delegator, token, cap, period, start, expiry, recipient or none)
is resolved by code; the builder turns it into TYPED_DATA (Anvil) or a new `PERMISSION_REQUEST` payload (MetaMask,
an I5 interface change recorded in `docs/INTERFACE_CHANGES.md`). The verifier decodes both back to a
`PermissionScope`. After MetaMask answers, K6 for a grant decodes the returned `context` with the same code and
requires: delegator = the user, delegate = the app's session address, DelegationManager = v1.3.0, only enforcers from the
table, and every limit equal to or tighter than the approved scope (the request sets `isAdjustmentAllowed: false`). Anything
else is `K6_MISMATCH` and nothing is stored.

The user's account must already be a smart account (the #94 check). If it is not, the grant stops with a message that
says so; as with batching, the upgrade is the user's choice in MetaMask's own settings, never inside a grant.

Revoking is the same on both paths: `disableDelegation(delegation)` as a TX from the user's account
(`buildDisableCall`), confirmed in MetaMask like any transaction, then K6 checks on chain that
`disabledDelegations(hash)` is true. After a revoke is mined, K6 reads again for up to 30 s
(`waitUntilDisabled`), since a provider can be a block behind the receipt (bug 109, seen live). Revoking in MetaMask's
own permissions screen should also work for an ERC-7715 grant (not tried). MetaMask adds a `NonceEnforcer` caveat to
every ERC-7715 grant, so raising the user's nonce there revokes all of them at once; `isDisabledOnChain` checks both
`disabledDelegations(hash)` and that nonce (bugs 106, 107). A revoke made outside the app is noticed before the session
key signs: `autoRedeem` reads it on chain and stops the automatic payment, and an unreadable chain counts as disabled.
The permission is still *listed* as live here until the user presses Revoke in the app; for a delegation the chain
already has disabled, that marks it revoked and sends nothing (`ALREADY_REVOKED_ON_CHAIN`), since `disableDelegation`
would revert.

**Revoking without the app.** `disableDelegation` takes the whole delegation struct, not its hash, and the struct is
kept only in the encrypted vault, so a user could not build the call from what the app showed. Settings > *Save revoke
kit* (`packages/ui/src/exit-kit.ts`) writes, for each live permission, the struct and the exact transaction (`to` the
DelegationManager, value 0, `data`), plus a `cast send` line. Any wallet that sends hex data can send it from the user's
account, with or without this app. The kit holds no key: only the delegate (the session key, inside [S]) can redeem.
The same kit, and the return of the session key's ETH to its owner, are available without starting the app:
`pnpm exit:kit export --account <0x…>` and `pnpm exit:kit sweep --account <0x…> --rpc-url <url>`
(`packages/ui/scripts/exit-kit.ts`; Sepolia and Anvil only; it never creates a vault or a key). The sweep goes straight
to the RPC it is given, which sees the user's IP.

**Decision 3:** C (both), B only (MetaMask; Anvil tests then stub the wallet), or A only (Anvil only). **Decided: C**, as
built.

## Decision 4: when Settings offers the automatic presets

`NOT_AVAILABLE.permission` stops being a constant. `CONFIRM_ABOVE_LIMIT` and `SESSION_AUTO` are offered only while
there is a **live delegation** for the connected account on the active chain:

- stored as `ACTIVE` in the vault, not past its expiry,
- `disabledDelegations(hash)` is false on chain (read before the session key signs an automatic payment, and at the
  app's own revoke; the setting list itself still reads the vault only),
- the session key opens in `[S]`, and the session address has enough ETH for one redemption.

Per request, code sets `within_delegation_scope = true` only if the transfer is the delegation's token, to its
recipient when it has one, and the amount fits what is left this period (the enforcer's own view of what is
available, else sent-this-period from the vault) and the per-transaction limit. `auto_sign_max` can never be set
above the delegation's period cap.

When the delegation stops being live (expired, revoked anywhere, key missing, no gas), the saved preset is kept in the
file but acts as `CONFIRM_ALL`, and the panel says why. It fails closed; it never silently changes the user's file.

Then the auto path: R9 `ALLOW_AUTO` -> `AUTO_REDEEM` -> builder wraps the transfer in `redeemDelegations` -> `[S]`
checks the call (a `redeemDelegations` to the DelegationManager, value 0, from the session address), that the policy
snapshot it is handed says `ALLOW_AUTO` inside the delegation, the approval digest, gas at most 1,000,000 and the gas
price cap, then signs with the session key. [S] does not re-run policy or re-check the user's settings limits: it
trusts the snapshot from the app, and the caveats the user signed on chain are what bound a compromised app ->
broadcast -> K6 on the mined transaction (the user's balance moved by exactly the amount to the recipient, and the
transaction called the DelegationManager with the app's delegation).

**Decision 4:** **Decided:** as proposed (Settings gated on a live delegation).

## Decision 5: gas for the session key

The session address needs Sepolia ETH to redeem. Options: (A, recommended) the app shows the session address and its
balance next to the permission and offers a normal ETH transfer from the user's account, confirmed in MetaMask; (B)
the user funds it some other way. For `docs/PRIVACY.md`: funding the session address from the user's account
links the two on chain, and every automatic payment is sent from the session address.

**Decision 5:** A or B. **Decided: A** (the app offers to fund the session key).

## Build plan (after the decisions)

Each step test-first (the test fails before the change).

1. Fix the DelegationManager address (one v1.3.0 address, code check at start). Anvil fixture: framework bytecode,
   test user delegated to `EIP7702StatelessDeleGatorImpl`.
2. `GRANT_PERMISSION` / `REVOKE_PERMISSION` slots in `invariants.ts` (delegate, token, period cap, period, expiry,
   optional recipient; revoke: which permission). Resolver fills them from the user's words only; R6 blocks any from
   extracted content.
3. Builder [7]: grant -> TYPED_DATA or PERMISSION_REQUEST with the caveats above; revoke -> `disableDelegation` TX.
   The pipeline no longer stops at `BUILDER_UNSUPPORTED` for them.
4. Verifier [9]: decode both payload kinds back to a `PermissionScope` twice; render model shows delegate, token,
   limit, period, expiry, recipient, all from code.
5. After signing: K6 (typed data signature, or decoded ERC-7715 context); store in the vault; Permissions list in the
   UI with a Revoke button (which starts a `REVOKE_PERMISSION` request, confirmed like any other).
6. Session key in `[S]` per Decision 1; allowlisted environment; complete transaction fields.
7. Settings per Decision 4; `within_delegation_scope` from code.
8. `AUTO_REDEEM`: redemption via `buildRedeemCall`, `[S]` signs, K6 on the mined transaction.
9. Anvil end to end: grant, an automatic payment inside the limit, one over the limit asks the user, revoke, the next
   one asks again. Sepolia: the same by hand with MetaMask (needs the user's MetaMask, an upgraded account and the
   session address funded).
10. README known limit 2 removed; this note updated to "built".

## What was built

| Piece | Where |
|---|---|
| Scope, caveats, strict decode, typed data, context, redeem and `disableDelegation` calls, ERC-7715 request | `packages/builder/src/permission.ts` |
| Framework v1.3.0 bytecode from Sepolia, and the Anvil installer | `packages/builder/fixtures/`, `packages/builder/scripts/` |
| Resolver: limit from an amount handle, period from the user's words, expiry from a duration handle; no delegate slot | `packages/wallet-access-layer/src/resolver.ts` |
| `PERMISSION_REQUEST` payload, `GRANTED` outcome | `packages/interfaces/src/i5.ts`, `docs/INTERFACE_CHANGES.md` |
| [9]: grant, revoke and redemption decoded twice (builder code, and ethers against its own address table) | `packages/verifier/src/permission.ts` |
| Pipeline: precheck, within-scope per request (the enforcer's `getAvailableAmount`), K6 for both grant paths, revoke checked with `disabledDelegations`, `autoRedeem`, app-built Revoke and Fund | `packages/orchestrator/src/pipeline.ts`, `permissions.ts` |
| Vault: one live permission per account, chain, token and recipient | `packages/orchestrator/src/permission-store.ts` |
| [S]: key file (DPAPI), checks every redemption and every return of its ETH itself, allowlisted environment | `packages/signer/src/signerWorker.ts`, `session-worker-core.ts`, `processManager.ts` |
| Revoke kit and the return of the session ETH | `packages/ui/src/exit-kit.ts`, `server.ts` (`/api/permissions/revoke-kit`, `/api/permissions/sweep`), `app/Settings.tsx`; offline: `packages/ui/scripts/exit-kit.ts` (`pnpm exit:kit`) |
| Settings gating, Permissions panel with Revoke and Fund, result lines | `packages/ui/src/settings-api.ts`, `server.ts`, `app/Settings.tsx`, `app/Chat.tsx` |

Tests: `packages/builder/test/permission*.test.ts` (unit, and every caveat against the real bytecode on Anvil),
`packages/verifier/test/permission.test.ts`, `packages/orchestrator/test/session-permissions*.test.ts` (pipeline without
a chain, and grant, automatic payment, over-limit, revoke on Anvil with the real signer process),
`packages/signer/test/session-worker.test.ts`, `packages/wallet-access-layer/test/grant-permission.test.ts`,
`packages/ui/test/settings-api.test.ts`.

Differences from the plan above:

- **One live permission per token and recipient.** Several can be live at once: one per (token, recipient) pair, plus
  one open-recipient grant per token (`permissionPrecheck`, `permission-store.ts`). A second grant for the same pair is
  refused (`PERMISSION_ALREADY_ACTIVE`, revoke first). R9 matches a transfer against all of them, recipient-specific
  grants first (`matchingDelegationScope`), and the Revoke button names the one it revokes.
- **A grant's period cap is bounded by the user's limits.** The cap is what the chain lets the session key move at once
  with no prompt, so it may not exceed the hard cap the user set for that token (`GRANT_ABOVE_LIMIT`), and a token with
  no limit set cannot be granted at all (`GRANT_NO_LIMIT`). A grant has no `amount`, so R4 never saw the cap before.
  Nor may it add up to more than the user's daily limit in a day (`GRANT_ABOVE_DAILY_LIMIT`, `grantPerDay`): the cap
  times the periods that start in a day, 24 for an hourly grant, 1 for a daily or longer one. Before 2026-12-03 an hourly
  grant at the hard cap let the chain release 24 times the daily limit per day, which the app's own daily check never
  sees. Like the app's daily limit, this counts per calendar day, so a window across midnight can see two days' worth.
- **`auto_sign_max` is not clamped to the period cap.** The within-scope check already compares each amount with what
  the period enforcer says is left, so an amount above the cap is never inside the delegation.
- **Liveness: the vault lists it, the chain decides.** A permission is live when the vault has it as `ACTIVE`, it is
  not past its expiry, and its delegate is this account's session key (`delegation` in `packages/ui/src/server.ts`).
  Decision 4's chain read is built where it matters since 2026-11-27: `autoRedeem` asks `disabledDelegations(hash)`
  before the session key signs anything with no prompt, and stops the payment when it is true (an unreadable chain
  counts as disabled, so nothing is signed unchecked; `session-permissions-anvil.test.ts` step 6 disables a live
  delegation behind the app's back and checks that nothing is paid). What is still vault-only: the list of live permissions and the
  offer of the automatic presets, so a delegation revoked in MetaMask's own screen keeps appearing here until the user
  revokes it in the app. A session address with no ETH for gas is also still attempted: the request ends `FAILED` (a
  signer error or `REVERTED`) and nothing is paid.
- **What is left this period comes only from the enforcer.** `withinDelegationScope` asks the period enforcer's
  `getAvailableAmount`; when that cannot be read the transfer is outside the delegation and the wallet asks. There is
  no fallback to a sent-this-period figure from the vault. `autoRedeem` asks again just before [S] signs.
- **A grant needs a permission word in the user's own message** (added 2026-11-24). A plan of `GRANT_PERMISSION`
  is accepted only when the typed text has a word such as "let", "allow", "permission", "authorise", "grant",
  "session", "automatic" or "without asking", and no revoke word (`GRANT_WORDS`, `actionInWords` in
  `packages/wallet-access-layer/src/resolver.ts`). Otherwise the request stops with a question
  (`ACTION_NOT_IN_REQUEST`): "pay Alice 10 USDC a day" no longer becomes a 30-day permission. Ending one needs a
  revoke or stop word.
- **A grant whose message had pasted text is blocked** (added 2026-11-24, `test/BUGS.md` #64). A short paste stays in
  the user's words, so its cap, period and expiry were labelled as typed. The bridge now marks such a grant as coming
  from extracted content (`grantPasted` in `packages/resolver-bridge/src/policy-input.ts`), and R6 blocks it. A pasted
  revoke is still allowed, since it only narrows.
- **No new `ACTION_REQUIRES` slots.** The delegate is never a slot (code supplies the session key, and a planner that
  names one gets `PERMISSION_DELEGATE_FIXED`); the limit and expiry are checked in the resolver.

Found running the app on Anvil with Qwen3-4B (fixed, each with a test):

- The planner left `asset` and `expiry` out of "let the session spend up to 20 USDC a day for 30 days". The resolver
  now takes the token from the limit handle's unit and the expiry from the message's one duration handle, both
  extracted by [1a] from the user's words.
- Anvil mines nothing while idle, so a period start of "now minus 60 s" could be ahead of its latest block and the
  enforcer reported nothing available. The start is now no later than the latest block.
- With `SESSION_AUTO` saved, the settings API asked about the delegation before the server knew the account, and the
  server crashed at start. The first snapshot now fails closed.

Run live on Sepolia with a real MetaMask, ETH only (2026-12-02/03,
[`sepolia/SESSION_LIVE_RESULTS.md`](sepolia/SESSION_LIVE_RESULTS.md); runbook and the chain check
`packages/ui/scripts/verify-session-live.ts` in [`sepolia/SESSION_LIVE_TEST.md`](sepolia/SESSION_LIVE_TEST.md)): an
automatic payment by the session key with no MetaMask window ([`0xdecc4b25…`](https://sepolia.etherscan.io/tx/0xdecc4b25a8b3b66e5e80bd0158e44d2a0357d2c959abc2853128cc85b38b010f)), over-limit and other-recipient payments that asked, revoke. On the test laptop's CPU the 4B planner took 145 s for
"revoke the session permission", over the 120 s default timeout; the Settings Revoke button does not use the model.

What [S] can and cannot stop: it re-checks the payload's shape, the policy snapshot and the digest itself, which stops
a payload that changed after it was verified. It cannot tell a compromised UI server from an honest one, since that
process sends the digest and the render model too. The bound in that case, as for a leaked session key, is the chain:
for each live grant, its period cap in every period until expiry or revoke, only in that grant's token (and, for a
typed-data grant, only to its recipient). With several grants live, that is the sum over all of them; each cap is at
most the user's hard cap for its token. Such a server can also ask [S] to return the session key's ETH, which [S] sends only to
the account its key file is named for (`checkSweep`).
