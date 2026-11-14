import { getCreate2Address, type Address, type Hex } from 'viem';

export const IMMUTABLE_CREATE2_FACTORY: Address =
  '0x4e59b44847b379578588920cA78FbF26c0B4956C';

export const OUTCOME_ASSERTIONS_SALT: Hex =
  '0x0000000000000000000000000000000000000000000000000000000000000000';

/**
 * Pinned deterministic CREATE2 address for OutcomeAssertions across all EVM networks (§5.9.8).
 */
export const DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS: Address =
  '0x29aa2FF7484548305307182604EE39985A1C2928';

/**
 * Computes the deterministic CREATE2 address given the creation bytecode of OutcomeAssertions.
 */
export function computeCreate2OutcomeAssertionsAddress(creationBytecode: Hex): Address {
  return getCreate2Address({
    from: IMMUTABLE_CREATE2_FACTORY,
    salt: OUTCOME_ASSERTIONS_SALT,
    bytecode: creationBytecode,
  });
}

