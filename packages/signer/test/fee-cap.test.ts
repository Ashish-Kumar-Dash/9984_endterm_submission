/**
 * The approval binds a fee cap (RenderModel `max_fee_cap_wei`). When the node's gas price is above it, the session-key
 * path refuses with FEE_CAP_EXCEEDED before [S] is asked to sign: the code must survive the adapter's catch-all for
 * eth_estimateGas reverts (which answers WALLET_ERROR), so the page can say why nothing was sent.
 */
import { describe, expect, it, vi } from 'vitest';
import { fixtures, type UnsignedPayload } from '@acl/interfaces';
import { SessionKeyAdapter, SignerError, type Eip1193 } from '../src/index.ts';

const payload = {
  kind: 'TX',
  chain_id: 31337,
  from: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  calls: [{ to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', value: '0', data: '0x' }],
} as unknown as UnsignedPayload;

function node(gasPriceWei: bigint): Eip1193 {
  return {
    request: async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_getTransactionCount') return '0x1';
      if (method === 'eth_estimateGas') return '0x5208';
      if (method === 'eth_gasPrice') return `0x${gasPriceWei.toString(16)}`;
      throw new Error(`unexpected ${method}`);
    },
  } as Eip1193;
}

describe('session key: the approved fee cap', () => {
  it('refuses with FEE_CAP_EXCEEDED, not WALLET_ERROR, and never asks [S] to sign', async () => {
    const signRedemption = vi.fn();
    const adapter = new SessionKeyAdapter({ signRedemption }, node(600n * 10n ** 9n));
    const render_model = { ...fixtures.renderT1(), max_fee_cap_wei: (500n * 10n ** 9n).toString() };
    const refusal = await adapter
      .sign({ request_id: 'r', payload, approval_digest: `0x${'ab'.repeat(32)}`, render_model, policy_snapshot: { status: 'ALLOW_AUTO', within_delegation_scope: true } as never })
      .catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(SignerError);
    expect((refusal as SignerError).code).toBe('FEE_CAP_EXCEEDED');
    expect(signRedemption).not.toHaveBeenCalled();
  });
});
