# @acl/signer

**Owner:** H2 (adapters) + BC2 (signer process)

[10-11] signer adapters (Sec. 5.12). One interface, three signers, so the same pipeline runs in the demo, CI and the harness.

- **Produces:** signed artifacts
- **Consumes:** I5 payload, approval digest

Shared types come from `@acl/interfaces`. Pass in the payload that `RequestFlow.sendToWallet` returned, because that one has been
checked against the approved digest.

```ts
const outcome = await adapter.sign({ request_id, payload, approval_digest });
// or, to run K6 on anything sent on-chain:
const { outcome, post_verified } = await signAndVerify(adapter, request, k6FromBC1);
```

| Adapter | Where it runs | Key | Signs with |
|---|---|---|---|
| `MetaMaskAdapter` | The UI, through EIP-1193 | In MetaMask; never enters our code | `eth_sendTransaction`, `wallet_sendCalls`, `eth_signTypedData_v4` |
| `SessionKeyAdapter` | Orchestrator, as a client | In BC2's signer process | `signRedemption(payload, approval_digest, policy_snapshot)`, then broadcasts |
| `AnvilTestSigner` | Tests and harness only | Anvil's public test accounts | Locally, chain 31337 only |

## Outcomes

`sign()` returns `SUBMITTED`, `SIGNED`, `REJECTED` (the user declined) or `ATOMIC_UNSUPPORTED`. Anything else throws `SignerError`
with a fixed code. Wallet error text is untrusted, so it is never passed on.

**`ATOMIC_UNSUPPORTED`:** the wallet cannot run the batch atomically, so nothing was sent. The adapter never drops the assertions by
itself, because that would change what was approved. The orchestrator rebuilds in simulation-only mode, re-verifies, asks the user
again, and records the fallback (Sec. 5.9).

## Guards

- **All paths:** refuse when the provider is on a different chain than the payload.
- **MetaMask batch:** `atomicRequired: true`, only after `wallet_getCapabilities` reports `supported` or `ready`.
- **MetaMask typed data:** the signature must recover to the user's address (Sec. 5.11).
- **Session key:** needs `ALLOW_AUTO` within scope before contacting the signer, and will not broadcast signed bytes that differ from
  the payload.

## AnvilTestSigner (I-E5)

Test builds only. It refuses any chain but 31337, checking both the payload and the connected node, and any account outside Anvil's
ten public test accounts. It never sends a batch one call at a time.

There is no build step (D-004), so the test-build flag is a Node export condition:

```sh
node --conditions=acl-test-build ...   # @acl/signer/anvil-test is the real signer
node ...                              # @acl/signer/anvil-test cannot be constructed
```

A bundler without that condition, such as the product UI build, picks `anvil-test-disabled.ts`, so the real file and the public
mnemonic never reach the bundle. The main entry does not export it.

## Open items

- **BC2:** the real signer process behind `SignerProcessClient`, and the fields of `PolicySnapshot`. The session path handles single
  redemption transactions for now.
- **BC2:** `AnvilTestSigner` refuses batches until MetaMask's delegator is deployed on the local chain (Sec. 5.9, v2.1 M5).
- **BC1:** the K6 check passed to `signAndVerify`. `MetaMaskAdapter.callsStatus` gives the mined hashes for batches.
- **Not tested:** a real MetaMask. The adapter runs against a fake EIP-1193 wallet; what MetaMask reports for atomic support on each
  chain is a Sec. 18.3 spike.

## Tests

```sh
pnpm vitest run packages/signer
```

The T1 test on a real Anvil skips when Foundry is not installed, as on CI (D-015).
