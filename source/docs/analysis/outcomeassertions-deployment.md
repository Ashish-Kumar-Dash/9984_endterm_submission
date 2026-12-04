# `OutcomeAssertions` Sepolia deployment verification

**Current deployment:** `0x8a1141408359B0418B464Da748Ed9560CD9aBcF3` (`SEPOLIA_CONFIG.outcomeAssertionsAddress`). Its
on-chain code equals the local build byte for byte (see [Redeployed, and it matches](#redeployed-and-it-matches)).

The sections before that one record why the earlier deployment, `0x1495188052DeeF78c8772e438173419c7534bD21`, was
replaced. It was checked against the local build as follows:

- **Sepolia RPC checked:** `https://1rpc.io/sepolia`
- **Local build:** `forge inspect OutcomeAssertions deployedBytecode` (`packages/assertions`, Solc `0.8.38`)

## Comparison result (earlier deployment)
- **On-chain deployed bytecode length:** `6,834` hex chars (`3,416` bytes, excluding `0x`), CBOR metadata `solc` version `0x000825` (`0.8.37`).
- **Local `forge inspect` bytecode length:** `6,852` hex chars (`3,425` bytes, excluding `0x`), CBOR metadata `solc` version `0x000826` (`0.8.38`).
- **Match:** **No** (`first_diff_char: 15`, `same_length: false`, `tail_only: false`).

## Interpretation
The contract deployed at `0x1495188052DeeF78c8772e438173419c7534bD21` on Sepolia has live code (`3,416` bytes) and was compiled with Solc `0.8.37`, whereas the current local `OutcomeAssertions.sol` compiled with Solc `0.8.38` produces `3,425` bytes and differs starting at hex char 15 (9 bytes difference in bytecode, not just the metadata tail). The contract source (`packages/assertions/contracts/*.sol`) was not edited for this check.

## The compiler is not the only difference

`forge inspect --use 0.8.37 OutcomeAssertions deployedBytecode` on the current source gives `6,852` hex chars (`3,426` bytes),
still not the `3,416` bytes on chain. So the deployed code was built from the source before the `UnknownTaskKind` revert
(7a23384), not only with an older compiler, and no compiler pin can make it verify. `foundry.toml` now pins
`solc_version = "0.8.38"` so local builds agree with each other; the deployed contract needs a redeploy from the pinned
build, then `SEPOLIA_CONFIG.outcomeAssertionsAddress` updated to the new CREATE2 address.

## Redeployed, and it matches

Redeployed through the CREATE2 factory from the pinned build (solc 0.8.38, via-IR, 200 runs, cancun) in [`0xa0c28d11…`](https://sepolia.etherscan.io/tx/0xa0c28d11df3a9c56933d288a38683244e8badd95f7697e57e2bcc847930d2b9a).
The address is `0x8a1141408359B0418B464Da748Ed9560CD9aBcF3`, and `SEPOLIA_CONFIG.outcomeAssertionsAddress` now points there. The on-chain code is
3,425 bytes, equal to `forge inspect OutcomeAssertions deployedBytecode` byte for byte (`node packages/assertions/scripts/check-deployment.ts`).
The source is verified on [Sourcify](https://repo.sourcify.dev/11155111/0x8a1141408359B0418B464Da748Ed9560CD9aBcF3). A dry run on a Sepolia fork first showed that `forge script` runs out
of gas: its local simulation estimates about 0.85M, while Sepolia (Amsterdam) needs about 5.5M for this creation.
