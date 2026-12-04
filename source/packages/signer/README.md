# @acl/signer

[10-11] signer adapters ([`docs/architecture.md`](../../docs/architecture.md) §8.4). One interface, three signers, so the same pipeline runs in the demo, CI and the harness.

- **Produces:** signed artifacts
- **Consumes:** I5 payload, approval digest

Shared types come from `@acl/interfaces`. Pass in the payload that `RequestFlow.sendToWallet` returned, because that one has been
checked against the approved digest.

```ts
const outcome = await adapter.sign({ request_id, payload, approval_digest });
```

K6 is not run here: the orchestrator runs it after `sign()` returns (`packages/orchestrator/src/pipeline.ts`, with the
`postVerify` component from `packages/orchestrator/src/real.ts`, which calls `verifyK6MinedTransaction` in `@acl/verifier`).

| Adapter | Where it runs | Key | Signs with |
|---|---|---|---|
| `MetaMaskAdapter` | The UI page (`packages/ui/app/wallet.ts`), through EIP-1193 | In MetaMask; never enters Heimdall code | `eth_sendTransaction`, `wallet_sendCalls`, `eth_signTypedData_v4`, `wallet_requestExecutionPermissions` (ERC-7715 grant) |
| `SessionKeyAdapter` | Orchestrator, as a client | In the separate signer process [S] | `signRedemption({ payload, approval_digest, policy_snapshot, render_model, tx })`, then broadcasts |
| `AnvilTestSigner` | Tests and harness only | Anvil's public test accounts | Locally, chain 31337 only |

## Outcomes

`sign()` returns `SUBMITTED`, `SIGNED`, `GRANTED` (an ERC-7715 permission), `REJECTED` (the user declined) or
`ATOMIC_UNSUPPORTED`. Anything else throws `SignerError` with a fixed code. Wallet error text is untrusted: it is kept in
`SignerError.detail` for the user's "More info" and never used in logic.

**`ATOMIC_UNSUPPORTED`:** the wallet cannot run the batch atomically, so nothing was sent. The adapter never drops the assertions by
itself, because that would change what was approved. The orchestrator ends the request as `FAILED` with that code
(`Orchestrator.confirm` in `packages/orchestrator/src/pipeline.ts`). Rebuilding without assertions and asking the user again
is not built.

## Guards

- **All paths:** refuse when the provider is on a different chain than the payload.
- **MetaMask batch:** `atomicRequired: true`, only after `wallet_getCapabilities` reports `supported` or `ready`.
- **MetaMask typed data:** the signature must recover to the user's address.
- **Session key:** needs `ALLOW_AUTO` within scope before contacting the signer, refuses when the gas price is above the
  approved fee cap (`FEE_CAP_EXCEEDED`), and will not broadcast signed bytes that differ from the payload.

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

## Status & open items

- **Built:** `SessionSignerProcess` (`processManager.ts`) implements `SignerProcessClient` with `PolicySnapshot` (`adapter.ts`), `AnvilTestSigner` supports `BATCH` (`execute`), and `MetaMaskAdapter.callsStatus` reads batch receipts. The session path handles single redemption transactions.
- **Not tested here:** a real MetaMask. The adapter's tests use a fake EIP-1193 wallet. The ERC-7715 grant path was run once against a real MetaMask on Sepolia, ETH only ([`docs/sepolia/SESSION_LIVE_RESULTS.md`](../../docs/sepolia/SESSION_LIVE_RESULTS.md)). What MetaMask reports for atomic support on each chain has not been surveyed.

## Tests

```sh
pnpm vitest run packages/signer
```

The T1 test on a real Anvil skips when Foundry is not installed, as on CI (D-015).
