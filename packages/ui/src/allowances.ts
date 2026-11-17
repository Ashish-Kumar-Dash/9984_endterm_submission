import { erc20Abi, type Address, type Hex } from 'viem';
import type { TokenMetadata, SpenderMetadata } from '@acl/config';

export interface AllowanceRecord {
  token: string;
  tokenAddress: Address;
  spender: string;
  spenderAddress: Address;
  allowance: string;
}

/**
 * Fetches token allowances concurrently across all (registryToken x allowlistedSpender) pairs.
 * If reading allowance for any specific token reverts or fails (e.g. non-contract or un-deployed on chain),
 * it fails gracefully and omits that pair without failing other valid allowances.
 */
export async function fetchAllowances(
  client: { readContract: (args: any) => Promise<any> },
  owner: Hex,
  registryTokens: TokenMetadata[],
  allowlistedSpenders: SpenderMetadata[],
): Promise<AllowanceRecord[]> {
  const pairs: Array<{ token: TokenMetadata; spender: SpenderMetadata }> = [];
  for (const t of registryTokens) {
    for (const s of allowlistedSpenders) {
      pairs.push({ token: t, spender: s });
    }
  }

  const results = await Promise.all(
    pairs.map(async ({ token: t, spender: s }) => {
      try {
        const val = await client.readContract({
          address: t.address as Hex,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [owner, s.address as Hex],
        });
        return {
          token: t.symbol,
          tokenAddress: t.address,
          spender: s.label,
          spenderAddress: s.address,
          allowance: (val as bigint).toString(),
        };
      } catch {
        return null;
      }
    }),
  );

  return results.filter((r): r is AllowanceRecord => r !== null);
}
