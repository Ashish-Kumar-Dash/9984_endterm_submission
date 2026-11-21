# `OutcomeAssertions` Sepolia Deployment Verification

**Target Address:** `0x1495188052DeeF78c8772e438173419c7534bD21` (`SEPOLIA_CONFIG.outcomeAssertionsAddress`)  
**Sepolia RPC Checked:** `https://1rpc.io/sepolia`  
**Local Build:** `forge inspect OutcomeAssertions deployedBytecode` (`packages/assertions`, Solc `0.8.38`)

## Comparison Result
- **On-chain deployed bytecode length:** `6,834` hex chars (`3,416` bytes, excluding `0x`), CBOR metadata `solc` version `0x000825` (`0.8.37`).
- **Local `forge inspect` bytecode length:** `6,852` hex chars (`3,425` bytes, excluding `0x`), CBOR metadata `solc` version `0x000826` (`0.8.38`).
- **Match:** **No** (`first_diff_char: 15`, `same_length: false`, `tail_only: false`).

## Interpretation
The contract deployed at `0x1495188052DeeF78c8772e438173419c7534bD21` on Sepolia has live code (`3,416` bytes) and was compiled with Solc `0.8.37`, whereas the current local `OutcomeAssertions.sol` compiled with Solc `0.8.38` produces `3,425` bytes and differs starting at hex char 15 (9 bytes difference in bytecode, not just the metadata tail). Per Hard Rule 5, `packages/assertions/contracts/*.sol` was not edited.
