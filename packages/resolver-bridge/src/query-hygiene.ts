/**
 * Resolver Query Hygiene (§5.6, I-E8, I-B1).
 *
 * 1. Constant query set: balance lookups always query the fixed query set (all bundled registry tokens
 *    for the chain, not just the single token in the intent), preventing traffic-analysis side channels.
 * 2. Disabled CCIP-Read: ENS resolution runs strictly on-chain with gatewayUrls: [] to prevent
 *    off-chain gateway tracking / IP exfiltration.
 * 3. Zero lookups for unclassified 32-byte hex values (HEX32_PENDING).
 * 4. Local in-memory caching for decimals() and on-chain ENS resolution results.
 */

export interface QueryRecord {
  type: 'ENS' | 'BALANCE' | 'ALLOWANCE' | 'NONCE' | 'DECIMALS';
  target: string;
  timestamp: number;
}

// In-memory cache for decimals and ENS (§5.6)
const decimalsCache = new Map<string, number>();
const ensCache = new Map<string, string>();

/**
 * Returns viem ENS resolution parameters with off-chain CCIP-read gateways disabled (§5.6).
 */
export function getEnsResolutionConfig() {
  return {
    gatewayUrls: [], // Disable off-chain CCIP-Read gateways
  };
}

/**
 * Resolves cached or stores cached ENS address.
 */
export function getCachedEns(name: string): string | undefined {
  return ensCache.get(name.toLowerCase());
}

export function setCachedEns(name: string, address: string): void {
  ensCache.set(name.toLowerCase(), address);
}

/**
 * Resolves cached or stores cached decimals.
 */
export function getCachedDecimals(tokenAddress: string, chainId: number): number | undefined {
  return decimalsCache.get(`${chainId}:${tokenAddress.toLowerCase()}`);
}

export function setCachedDecimals(tokenAddress: string, chainId: number, decimals: number): void {
  decimalsCache.set(`${chainId}:${tokenAddress.toLowerCase()}`, decimals);
}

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

/**
 * Verifies that balance lookups query the constant query set of all bundled registry tokens for the target chain (§5.6, I-E8).
 */
export function verifyConstantQuerySet(
  queriedTokenAddresses: string[],
  bundledRegistryAddresses: string[]
): boolean {
  const queriedSet = new Set(queriedTokenAddresses.map((a) => a.toLowerCase()));
  for (const bundled of bundledRegistryAddresses) {
    if (!queriedSet.has(bundled.toLowerCase())) {
      return false;
    }
  }
  return true;
}

