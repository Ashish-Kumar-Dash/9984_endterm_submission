# @acl/assertions

**Owner:** BC2

[8] assertion compiler + OutcomeAssertions contract (Solidity) (§5.9).

- **Produces:** assertion spec
- **Consumes:** resolved intent

Spec: `architecture_v2.md`. Shared types come from `@acl/interfaces`; never redefine them locally.

## Symbolic proofs (Halmos)

`test/OutcomeAssertions.halmos.t.sol` proves, for every value of every argument, that if `assertPost` does not revert:

| Check | Property |
|---|---|
| `check_tokenTransferIsExact` | token transfer: recipient gained exactly `expectedAmount`, user lost exactly `expectedAmount` |
| `check_nativeTransferIsBounded` | native transfer: recipient gained exactly `expectedAmount`, user lost at most `expectedAmount + ethGasBudgetWei` |
| `check_approveIsExact` | approve/revoke: allowance is exactly `expectedAmount` |
| `check_unknownTaskKindNeverPasses` | a `taskKind` other than 1 or 2 never passes |
| `check_postWithoutPreReverts` | no `assertPost` without an `assertPre` in the same transaction |
| `check_postCannotReplay` | a second `assertPost` for the same spec reverts |

Balances and allowances come from a puppet token that the test sets before `assertPre` and again before `assertPost`,
so the proofs hold whatever the batch in between did. Not covered: the watched-allowance loop (`watchedAllowances` is
empty), and whether the builder writes the right spec.

```sh
FOUNDRY_DYNAMIC_TEST_LINKING=false halmos --contract OutcomeAssertionsProof --storage-layout generic
```

The generic storage layout is needed because transient storage is keyed by a hash of the spec. Dynamic test linking
must be off because Halmos does not support the `deployCode` cheatcode it emits. On Windows, `pip install halmos` fails
building `safe-pysha3`; install `halmos --no-deps`, then its dependencies with `eth_hash[pycryptodome]` instead of
`eth_hash[pysha3]`. Tested with Halmos 0.3.3 and forge 1.8.4.
