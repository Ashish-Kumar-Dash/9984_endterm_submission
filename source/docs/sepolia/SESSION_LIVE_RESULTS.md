# Session permissions with a real MetaMask on Sepolia: results (2026-12-02/03)

The run described in [`SESSION_LIVE_TEST.md`](SESSION_LIVE_TEST.md): the user clicking in the app and in MetaMask, the
app on Sepolia (`pnpm --filter @acl/ui app sepolia`, Qwen3-4B on Ollama), the checks read back from the chain by
`packages/ui/scripts/verify-session-live.ts`. Failures are listed as they happened; each bug found has a test and a fix.

| | |
|---|---|
| Wallet | MetaMask extension (stable, 13.23.0 or later; no Flask, no Snap) |
| User account | `0xBfD2Ea0248ad1E29f108949757628668b72e47D1`, a MetaMask smart account (code `0xef0100` + `EIP7702StatelessDeleGatorImpl` `0x63c0…E32B`) |
| Session key ([S]) | `0x7Cbc2dE1F7C5B90a1042D1772526AC03A8a8f07a`, funded with 0.005 ETH from the app's *Send it 0.005 ETH for gas* |
| Recipient | contact *soham* `0x9FE20917295041A2162915bB07d901895aCbf402` (saved from a paste: `ADDRESS_BOOK_FROM_EXTERNAL`) |
| Other recipient | contact *shivam* `0x5310e083cc907bCCfbe06710606E9D853F95947e` |
| Token | ETH (the account held no Sepolia USDC) |
| DelegationManager | v1.3.0 `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` |

## What happened, step by step

| Step | What the user did | What the screens showed | Result |
|---|---|---|---|
| ERC-7715 support | Called by the app at grant time | MetaMask stable answered `wallet_requestExecutionPermissions` with its own permission screen | **Pass**: no Flask or Snap needed |
| Grant, pasted text | Pasted "let the session pay soham up to 0.001 ETH a day for 7 days" (also dictated once) | App: blocked, "Permission changes can never come from extracted content" | **Pass** (R6): a grant with pasted text is blocked. Typing it is required, by design |
| a. Grant, typed (1st) | Typed the same; confirmed in the app; approved in MetaMask | App: confirm screen with the scope from code; MetaMask: its permission screen; then the app: failed, `K6_MISMATCH` | **Fail → bug 106**: MetaMask's delegation carries a `NonceEnforcer` caveat the app did not know, so the app refused a grant MetaMask had made. Nothing was stored; MetaMask kept the grant (see Clean up) |
| a. Grant, typed (2nd, after the fix) | Same | App: granted; Settings > Session permissions: "Up to 0.001 ETH per day, only to 0x9FE2…f402 … The recipient is enforced by this app only" | **Pass**: delegation `0x6f3e1e03…c724`, ERC7715, decoded and checked (scope, DelegationManager, ERC-1271 signature) before it was stored |
| b. Inside the limit (0.0005 ETH to soham) | Saved *Sign automatically within my limits*; typed `pay soham 0.0005 ETH` | MetaMask opened | **Not automatic**: R9 answered REQUIRE_CONFIRM. The developer trace shows every R9 condition held (`within_delegation_scope: true`, act mode, imperative, verifier passed, no pasted text) except one: the contact soham was saved from a paste (`ADDRESS_BOOK_FROM_EXTERNAL`), which R9 never signs automatically (address-book laundering). The user signed it in MetaMask: tx [`0x70931cd9…4817`](https://sepolia.etherscan.io/tx/0x70931cd91cf6d7f0f2e26464e631a5209d2b6301df3239304878cce14ca64817), K6 passed. A narrow change (#108: automatic only to the grant's own confirmed recipient) is pending; see below |
| c. Over the limit (0.002 ETH to soham) | Typed `pay soham 0.002 ETH` | MetaMask opened; the user rejected | **Pass**: `within_delegation_scope: false` (above the 0.001 cap). On chain, a forced redemption of 0.001000000000000001 ETH by the session key reverts with `NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded` (simulated at block 12261157) |
| d. Another recipient (0.0005 ETH to shivam) | Typed `pay shivam 0.0005 ETH` | MetaMask opened; the user rejected | **Pass in the app**: `within_delegation_scope: false`. **On chain the recipient is not bound**: ERC-7715's `native-token-periodic` has no recipient field, so a forced redemption to shivam inside the cap succeeds (simulated, 1 wei). This is the documented limit of the ERC-7715 path |
| e. Revoke | Settings > Session permissions > Revoke; confirmed in the app and in MetaMask | MetaMask: a transaction to the DelegationManager; app: failed, `K6_MISMATCH`, permission still listed | **Fail → bug 109**: the revoke worked on chain (tx [`0xbfcb684f…5a35`](https://sepolia.etherscan.io/tx/0xbfcb684fe04a769d53344e9b9a854648b13e9a28dfea2f448f78c20bda165a35), block 12261158, `disabledDelegations = true`), but the app's single read right after the receipt came from a lagging provider. After the fix, pressing Revoke again: "already revoked on chain … Nothing was sent", permission REVOKED, no transaction |
| After the revoke (0.0005 ETH to soham) | Typed `pay soham 0.0005 ETH` | MetaMask opened; the user rejected | **Pass**: no live permission, so no session path (R9 not even evaluated) |

**Second grant, after bug 108's fix** (R9 may sign automatically for a contact saved from a paste only when it is exactly
the recipient of the grant the user confirmed). Same account, session key and contacts; app on `a1d69c6`.

| Step | What the user did | What the screens showed | Result |
|---|---|---|---|
| a. Grant (typed) | Typed `let the session pay soham up to 0.001 ETH a day for 7 days`; confirmed in the app; approved in MetaMask | App: confirm screen ("Enforced on chain by MetaMask's Delegation Framework (v1.3.0) …"); MetaMask: its permission screen; app: granted | **Pass**: delegation `0x7c69b95e…07b8ce`, ERC7715, request `5b83c13f` |
| b. Inside the limit (0.0005 ETH to soham) | Typed `pay soham 0.0005 ETH` | **No MetaMask window.** App: sent automatically | **Pass**: R9 `ALLOW_AUTO`, state `AUTO_REDEEM`; the session key sent `redeemDelegations`, tx [`0xdecc4b25…010f`](https://sepolia.etherscan.io/tx/0xdecc4b25a8b3b66e5e80bd0158e44d2a0357d2c959abc2853128cc85b38b010f) (block 12262349), K6 passed. Request `ad70aa86` |
| e. Revoke | Settings > Session permissions > Revoke; confirmed in the app and in MetaMask | MetaMask: a transaction to the DelegationManager; app: revoked, permission gone from the list | **Pass** (bug 109 fixed): tx [`0xc8b4aba6…031c`](https://sepolia.etherscan.io/tx/0xc8b4aba6718982b7f03efc9725a2bbc02b8d95b884d8db00d2cce7fa0282031c), block 12262355; the app's check passed 2 s after the receipt |
| After the revoke (0.0005 ETH to soham) | Typed `pay soham 0.0005 ETH` | App: confirm screen with the pasted-contact warning (`REQUIRE_EXPLICIT_TAINT_CONFIRM`); MetaMask opened; the user approved it this time | **Pass**: not automatic. It went through the user's own MetaMask batch with the on-chain assertions, tx [`0x8290112e…8783`](https://sepolia.etherscan.io/tx/0x8290112e433942d92d203aa884552d25b407affe7c8a615e54b4b0b900bd8783), not the session key. Request `c87c83c9` |

## From the chain

`verify-session-live.ts` on the second grant, its automatic payment and its revoke
([`exports/session-live-grant2-verify.txt`](exports/session-live-grant2-verify.txt)):

```
PASS  grant decoded: 0x7c69b95e…07b8ce: ETH 0.001 per 86400 s, expiry 2026-12-10T09:42:24Z, delegate 0x7Cbc…f07a, recipient none on chain, extra caveats [NonceEnforcer]
PASS  grant signature: the delegator account accepts the delegation signature (ERC-1271)
PASS  grant caveats: NativeTokenPeriodTransferEnforcer, ExactCalldataEnforcer, TimestampEnforcer, NonceEnforcer
PASS  in-limit payment 0xdecc4b25…010f: success, sent by the session key, 0.0005 ETH to 0x9fe2…f402, cap 0.001
PASS  revoke 0xc8b4aba6…031c: success, disableDelegation from the user in block 12262355
PASS  disabled now
PASS  control: 1 wei redemption succeeds at block 12262354
PASS  forced over-limit redemption: reverts (NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded)
INFO  recipient not on chain: 1 wei to 0x5310…947e succeeds (the app's binding to soham is app-only)
PASS  period cap held: 1 redemption under this grant; most in one period 0.0005 ETH, cap 0.001
PASS  nothing after revoke
ALL PASS
```

The first grant (no automatic payment), on its revoke kit and revoke
([`exports/session-live-grant1-verify.txt`](exports/session-live-grant1-verify.txt)):

```
PASS  grant decoded: ETH 0.001 per 86400 s, expiry 2026-12-09T20:24:00Z, delegate 0x7Cbc…f07a, recipient none on chain, extra caveats [NonceEnforcer]
PASS  grant signature: the delegator account accepts the delegation signature (ERC-1271)
PASS  grant caveats: NativeTokenPeriodTransferEnforcer, ExactCalldataEnforcer, TimestampEnforcer, NonceEnforcer
PASS  revoke 0xbfcb684f…5a35: success, disableDelegation from the user in block 12261158
PASS  disabled now
PASS  control: 1 wei redemption succeeds at block 12261157
PASS  forced over-limit redemption: reverts (NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded)
INFO  recipient not on chain: 1 wei to 0x5310…947e succeeds (the app's binding to soham is app-only)
PASS  period cap held: 0 redemptions under this grant
PASS  nothing after revoke
ALL PASS
```

## Bugs found

| # | What | Fix |
|---|---|---|
| 106 | Every MetaMask ERC-7715 grant refused (unknown `NonceEnforcer` caveat) | `2a96eac`, test on the real grant |
| 107 | A grant revoked by a raised nonce still counted as live; an unreadable chain read as "not disabled" | `2a96eac` |
| 108 | A contact saved from a paste was never paid automatically, even as the grant's own confirmed recipient | `f031503` (by another session; merged here) |
| 109 | A mined revoke failed the app's check (lagging provider), and could not be cleared | `f55089a` |

Details in [`test/BUGS.md`](../../test/BUGS.md).

## Not shown

- **USDC (`erc20-token-periodic`)**: the account held no Sepolia USDC, so only the ETH path ran live. The ERC-20 path is
  covered by the Anvil test on the real contracts (`session-permissions-anvil.test.ts`).
- **The recipient on chain**: by design of ERC-7715's periodic types, not a gap in this run (step d).

## Clean up

- The first grant (refused by the app, bug 106) is still live in MetaMask until it expires on 2026-12-09. The app never
  stored it, so the session key never redeems it.
- The session key holds what is left of its 0.005 ETH gas (Settings > *Return its ETH to my account*).
- Both grants the app stored are revoked on chain.
