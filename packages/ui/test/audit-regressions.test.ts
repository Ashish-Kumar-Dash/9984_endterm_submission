import { describe, expect, it } from 'vitest';
import { withGas } from '../app/gas.ts';

const gwei = (n: number) => BigInt(Math.round(n * 1e9));
const hex = (n: bigint) => `0x${n.toString(16)}`;
const history = {
  baseFeePerGas: [gwei(18), gwei(19), gwei(20)].map(hex),
  reward: [
    [gwei(1), gwei(3), gwei(8)].map(hex),
    [gwei(1), gwei(3), gwei(8)].map(hex),
  ],
};

describe('Audit regressions (ui)', () => {
  it('F-05: withGas refuses to send when computed maxFeePerGas exceeds maxFeeCapWei', async () => {
    let sent = 0;
    const provider = {
      request: async (a: { method: string }) => {
        if (a.method === 'eth_feeHistory') return history;
        if (a.method === 'eth_sendTransaction') {
          sent++;
          return '0xhash';
        }
        throw new Error(`unexpected ${a.method}`);
      },
    };

    await expect(
      (withGas as any)(provider, 'fast', 1n).request({
        method: 'eth_sendTransaction',
        params: [{ from: '0xa', to: '0xb', value: '0x5', data: '0x' }],
      }),
    ).rejects.toThrow(/FEE_CAP|cap/i);
    expect(sent).toBe(0);
  });
});
