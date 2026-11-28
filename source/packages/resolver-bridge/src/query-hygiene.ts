/**
 * Resolver query hygiene (§5.6, I-E8, I-B1): no RPC lookup of an unclassified 32-byte hex value (HEX32_PENDING),
 * which may be a private key the user has not yet said is a hash. orchestrator/src/real.ts calls it before an ENS
 * lookup.
 */

/**
 * Verifies that an unclassified 32-byte hex value (HEX32_PENDING, I-B1) is never sent to the network.
 */
export function assertNoHex32PendingRpcLookup(target: string): void {
  if (/^0x[0-9a-fA-F]{64}$/.test(target.trim())) {
    throw new Error(
      `QUERY_HYGIENE_VIOLATION (I-B1): Unclassified 32-byte hex value '${target}' cannot be queried against an RPC`
    );
  }
}

