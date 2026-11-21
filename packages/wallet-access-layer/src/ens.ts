/**
 * On-chain ENS (Ethereum Name Service) Name Resolution.
 *
 * Resolves .eth names via standard ENS Universal Resolver contract calls on Sepolia or Mainnet.
 * When integrated into the Access Layer pipeline, queries route through the hardened Egress Gateway
 * (with Tor SOCKS5 circuit isolation when Tor is enabled).
 *
 * Security & Zero-Trust Guarantees:
 * - RFC/ENSIP-15 normalization (safe parsing, returns null on malformed names).
 * - Fails closed: unresolvable or network-error names return null and trigger ENS_NOT_FOUND (clarification question).
 * - Lookalike and homoglyph detection (R15) still applies to every resolved ENS party.
 */

import { normalize } from 'viem/ens';
import { getAddress, type Address } from 'viem';

export interface EnsLookupClient {
  getEnsAddress: (args: { name: string; universalResolverAddress?: Address; gatewayUrls?: string[] }) => Promise<Address | null>;
}

export const SEPOLIA_UNIVERSAL_RESOLVER: Address = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';
export const MAINNET_UNIVERSAL_RESOLVER: Address = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';

export const WELL_KNOWN_ENS: Record<string, string> = {
  'vitalik.eth': '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
  'alice.eth': '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  'bob.eth': '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
};

/**
 * Resolves a single ENS name via the given client.
 * Returns the checksummed 0x address string, or null if unresolvable or error.
 */
export async function resolveEnsName(
  client: EnsLookupClient,
  rawName: string,
  chainId?: number,
): Promise<string | null> {
  const trimmed = rawName.trim().toLowerCase();
  if (!trimmed.endsWith('.eth')) return null;

  let normalized: string;
  try {
    normalized = normalize(trimmed);
  } catch {
    // Malformed Unicode / invalid ENS name format
    return null;
  }

  try {
    const universalResolverAddress =
      chainId === 11155111
        ? SEPOLIA_UNIVERSAL_RESOLVER
        : chainId === 1
          ? MAINNET_UNIVERSAL_RESOLVER
          : undefined;

    const resolved = await client.getEnsAddress({
      name: normalized,
      gatewayUrls: [], // Disable off-chain CCIP-Read gateways (§5.6 query hygiene)
      ...(universalResolverAddress ? { universalResolverAddress } : {}),
    });

    return resolved ? getAddress(resolved) : null;
  } catch {
    // Reverts or RPC network errors safely fail closed
    return null;
  }
}

/**
 * Resolves a batch of ENS names, caching them into the registry map.
 */
export async function populateEnsRegistry(
  client: EnsLookupClient,
  names: Iterable<string>,
  chainId?: number,
  existingRegistry: Record<string, string> = {},
): Promise<Record<string, string>> {
  const out: Record<string, string> = { ...existingRegistry };
  const pending: Promise<void>[] = [];

  for (const name of names) {
    const lower = name.toLowerCase().trim();
    if (out[lower] || !lower.endsWith('.eth')) continue;

    pending.push(
      (async () => {
        const addr = await resolveEnsName(client, lower, chainId);
        if (addr) {
          out[lower] = addr;
        }
      })(),
    );
  }

  if (pending.length > 0) {
    await Promise.all(pending);
  }

  return out;
}
