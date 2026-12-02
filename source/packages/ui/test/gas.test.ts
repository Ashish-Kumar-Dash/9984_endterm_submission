import { describe, expect, it } from 'vitest';
import { feesFor, withGas, withGasPrice } from '../app/gas.ts';

const gwei = (n: number) => BigInt(Math.round(n * 1e9));
const hex = (n: bigint) => `0x${n.toString(16)}`;

/** A node whose last blocks paid 1 / 3 / 8 gwei tips at the 10th/50th/90th percentile, next base fee 20 gwei. */
const history = { baseFeePerGas: [gwei(18), gwei(19), gwei(20)].map(hex), reward: [[gwei(1), gwei(3), gwei(8)].map(hex), [gwei(1), gwei(3), gwei(8)].map(hex)] };

function node(feeHistory: unknown = history) {
  const calls: Array<{ method: string; params?: unknown }> = [];
  return {
    calls,
    request: async (a: { method: string; params?: unknown }) => {
      calls.push(a);
      if (a.method === 'eth_feeHistory') {
        if (feeHistory instanceof Error) throw feeHistory;
        return feeHistory;
      }
      if (a.method === 'eth_sendTransaction') return '0xhash';
      if (a.method === 'eth_gasPrice') return '0x1';
      throw new Error(`unexpected ${a.method}`);
    },
  };
}

describe('feesFor', () => {
  it('picks the percentile tip and a base-fee headroom per speed, slow < medium < fast', async () => {
    const n = node();
    const slow = await feesFor(n.request, 'slow');
    const medium = await feesFor(n.request, 'medium');
    const fast = await feesFor(n.request, 'fast');
    expect(medium.maxPriorityFeePerGas).toBe(gwei(3));
    expect(medium.maxFeePerGas).toBe(gwei(40) + gwei(3)); // 2x next base fee + tip
    expect(slow.maxPriorityFeePerGas).toBe(gwei(1));
    expect(fast.maxPriorityFeePerGas).toBe(gwei(8));
    expect(slow.maxFeePerGas < medium.maxFeePerGas && medium.maxFeePerGas < fast.maxFeePerGas).toBe(true);
  });

  it('applies a tip floor when blocks are empty (zero tips)', async () => {
    const n = node({ baseFeePerGas: [hex(7n)], reward: [['0x0', '0x0', '0x0']] });
    expect((await feesFor(n.request, 'slow')).maxPriorityFeePerGas).toBe(gwei(0.1));
    expect((await feesFor(n.request, 'medium')).maxPriorityFeePerGas).toBe(gwei(1));
  });
});

describe('withGas', () => {
  it('adds fees to eth_sendTransaction and leaves to/value/data alone', async () => {
    const n = node();
    const tx = { from: '0xa', to: '0xb', value: '0x5', data: '0x' };
    await withGas(n, 'fast').request({ method: 'eth_sendTransaction', params: [tx] });
    const sent = n.calls.find((c) => c.method === 'eth_sendTransaction')!.params as Array<Record<string, string>>;
    expect(sent[0]).toEqual({ ...tx, maxPriorityFeePerGas: hex(gwei(8)), maxFeePerGas: hex(gwei(60) + gwei(8)) });
  });

  it('sends without fees when they cannot be read, and never sends twice', async () => {
    const n = node(new Error('method not allowed'));
    await withGas(n, 'medium').request({ method: 'eth_sendTransaction', params: [{ to: '0xb' }] });
    const sends = n.calls.filter((c) => c.method === 'eth_sendTransaction');
    expect(sends).toHaveLength(1);
    expect(sends[0]!.params).toEqual([{ to: '0xb' }]);
  });

  it('does not retry a send the wallet rejected', async () => {
    let sends = 0;
    const p = { request: async (a: { method: string }) => { if (a.method === 'eth_feeHistory') return history; sends++; throw Object.assign(new Error('rejected'), { code: 4001 }); } };
    await expect(withGas(p, 'medium').request({ method: 'eth_sendTransaction', params: [{}] })).rejects.toMatchObject({ code: 4001 });
    expect(sends).toBe(1);
  });
});

describe('withGasPrice', () => {
  it('answers eth_gasPrice with the max fee, or the node price if fees cannot be read', async () => {
    expect(await withGasPrice(node(), 'medium').request({ method: 'eth_gasPrice' })).toBe(hex(gwei(43)));
    expect(await withGasPrice(node(new Error('x')), 'medium').request({ method: 'eth_gasPrice' })).toBe('0x1');
  });
});

// The approval binds a fee cap (RenderModel max_fee_cap_wei). A speed whose fee per gas is above it refuses with the
// fixed code FEE_CAP_EXCEEDED before anything is sent, so the page says why instead of a generic wallet error.
describe('the approved fee cap', () => {
  it('withGas: refuses above the cap without sending, sends with the chosen fees at or below it', async () => {
    const over = node();
    await expect(withGas(over, 'medium', gwei(42)).request({ method: 'eth_sendTransaction', params: [{ to: '0xb' }] })).rejects.toMatchObject({ code: 'FEE_CAP_EXCEEDED' });
    expect(over.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);

    const under = node();
    await withGas(under, 'medium', gwei(43)).request({ method: 'eth_sendTransaction', params: [{ to: '0xb' }] });
    expect(under.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('withGasPrice: refuses above the cap with the same code', async () => {
    await expect(withGasPrice(node(), 'fast', gwei(43)).request({ method: 'eth_gasPrice' })).rejects.toMatchObject({ code: 'FEE_CAP_EXCEEDED' });
    expect(await withGasPrice(node(), 'medium', gwei(43)).request({ method: 'eth_gasPrice' })).toBe(hex(gwei(43)));
  });
});
