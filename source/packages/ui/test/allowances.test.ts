import { describe, expect, it, vi } from 'vitest';
import { fetchAllowances } from '../src/allowances.ts';
import type { TokenMetadata, SpenderMetadata } from '@acl/config';
import type { Hex } from 'viem';

const OWNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Hex;

const TOKENS: TokenMetadata[] = [
  { symbol: 'USDC', address: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0', decimals: 6 },
  { symbol: 'WETH', address: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9', decimals: 18 },
  { symbol: 'DAI', address: '0xa513E6E4b8f2a923D98304ec87F64353C4D5C853', decimals: 18 },
];

const SPENDERS: SpenderMetadata[] = [
  { label: 'Canonical Permit2', address: '0x000000000022D473030F116dDEE9F6B43aC78BA3' },
  { label: 'Uniswap Router', address: '0x5FC8d32690cc91D4c39d9d3abcBD16989F875707' },
];

describe('fetchAllowances', () => {
  it('returns empty array when there are no tokens or spenders', async () => {
    const mockClient = { readContract: vi.fn() };
    expect(await fetchAllowances(mockClient, OWNER, [], SPENDERS)).toEqual([]);
    expect(await fetchAllowances(mockClient, OWNER, TOKENS, [])).toEqual([]);
    expect(mockClient.readContract).not.toHaveBeenCalled();
  });

  it('reads all token-spender allowances concurrently and maps fields correctly', async () => {
    const mockClient = {
      readContract: vi.fn().mockImplementation(async ({ address, args }: any) => {
        if (address === TOKENS[0]!.address && args[1] === SPENDERS[0]!.address) {
          return 500_000_000n; // 500 USDC
        }
        if (address === TOKENS[1]!.address && args[1] === SPENDERS[1]!.address) {
          return 10n ** 18n; // 1 WETH
        }
        return 0n;
      }),
    };

    const results = await fetchAllowances(mockClient, OWNER, TOKENS, SPENDERS);

    expect(results).toHaveLength(6);
    expect(mockClient.readContract).toHaveBeenCalledTimes(6);

    const usdcPermit2 = results.find(
      (r) => r.token === 'USDC' && r.spender === 'Canonical Permit2',
    );
    expect(usdcPermit2).toEqual({
      token: 'USDC',
      tokenAddress: TOKENS[0]!.address,
      spender: 'Canonical Permit2',
      spenderAddress: SPENDERS[0]!.address,
      allowance: '500000000',
    });

    const wethRouter = results.find(
      (r) => r.token === 'WETH' && r.spender === 'Uniswap Router',
    );
    expect(wethRouter).toEqual({
      token: 'WETH',
      tokenAddress: TOKENS[1]!.address,
      spender: 'Uniswap Router',
      spenderAddress: SPENDERS[1]!.address,
      allowance: (10n ** 18n).toString(),
    });
  });

  it('handles max uint256 without precision loss', async () => {
    const maxUint256 = (1n << 256n) - 1n;
    const mockClient = {
      readContract: vi.fn().mockResolvedValue(maxUint256),
    };

    const results = await fetchAllowances(
      mockClient,
      OWNER,
      [TOKENS[0]!],
      [SPENDERS[0]!],
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.allowance).toBe(
      '115792089237316195423570985008687907853269984665640564039457584007913129639935',
    );
  });

  it('gracefully tolerates individual contract failures without crashing', async () => {
    const mockClient = {
      readContract: vi.fn().mockImplementation(async ({ address }: any) => {
        if (address === TOKENS[2]!.address) {
          throw new Error('execution reverted: contract not deployed');
        }
        return 12345n;
      }),
    };

    const results = await fetchAllowances(mockClient, OWNER, TOKENS, SPENDERS);

    // 3 tokens x 2 spenders = 6 pairs. Token 2 has 2 pairs which fail, so 4 succeed.
    expect(results).toHaveLength(4);
    expect(results.some((r) => r.token === 'DAI')).toBe(false);
    expect(results.filter((r) => r.token === 'USDC')).toHaveLength(2);
    expect(results.filter((r) => r.token === 'WETH')).toHaveLength(2);
  });
});
