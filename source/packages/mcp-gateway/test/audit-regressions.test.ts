import { describe, expect, it, vi } from 'vitest';
import { SEPOLIA_CONFIG } from '@acl/config';

let seenPolicyTokenAddress = '';
vi.mock('@acl/policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@acl/policy')>();
  return {
    ...actual,
    evaluatePolicy: (input: Parameters<typeof actual.evaluatePolicy>[0]) => {
      seenPolicyTokenAddress = input.token?.address ?? '';
      return actual.evaluatePolicy(input);
    },
  };
});

import { AclWalletGateway, cleanExplanation } from '../src/gateway.ts';
import { InMemoryProposalSink } from '../src/sink.ts';

describe('Audit regressions (mcp-gateway)', () => {
  it('F-04: prepare_transfer passes the requested ERC-20 token address (DAI) to policy, not USDC', async () => {
    seenPolicyTokenAddress = '';
    const sink = new InMemoryProposalSink();
    const gw = new AclWalletGateway({
      configuredChainId: 11155111,
      contacts: [],
      sink,
    });
    const res = await (gw.server as any)._registeredTools.prepare_transfer.handler({
      chain_id: 11155111,
      to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      amount: '10',
      token: 'DAI',
    });
    expect(res.isError).not.toBe(true);
    expect(seenPolicyTokenAddress.toLowerCase()).toBe(SEPOLIA_CONFIG.registryTokens.DAI!.address.toLowerCase());
    expect(seenPolicyTokenAddress.toLowerCase()).not.toBe(SEPOLIA_CONFIG.registryTokens.USDC!.address.toLowerCase());
  });

  it('F-06: cleanExplanation preserves CONTRACT_CREATION for contract-deploy txs', () => {
    const cleaned = cleanExplanation({
      status: 'OK',
      chain_id: 11155111,
      from: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      to: 'CONTRACT_CREATION',
      value_wei: '0',
      fields: [{ name: 'action', value: 'CONTRACT_CREATION' }],
      risk_flags: ['UNKNOWN_CONTRACT'],
    });
    expect(cleaned.to).toBe('CONTRACT_CREATION');
  });

  it('tracks rolling 24h daily_remaining across repeated prepare_transfer calls', async () => {
    let clock = 1_700_000_000_000;
    const sink = new InMemoryProposalSink({ maxPending: 10 });
    const gw = new AclWalletGateway({
      configuredChainId: 31337,
      contacts: [],
      sink,
      now: () => clock,
      limits: {
        USDC: {
          per_tx: 100_000_000n,
          hard_cap: 150_000_000n,
        },
      },
    });
    const callPrepare = (amount: string) =>
      (gw.server as any)._registeredTools.prepare_transfer.handler({
        chain_id: 31337,
        to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
        amount,
        token: 'USDC',
      });

    const first = await callPrepare('100');
    expect(first.isError).not.toBe(true);

    // Second 100 USDC call would total 200 > 150 USDC daily budget, so R4 blocks it before queueing.
    const second = await callPrepare('100');
    expect(second.isError).toBe(true);
    expect(JSON.parse(second.content[0].text)).toMatchObject({ status: 'BLOCK_VIOLATION', rule: 'R4' });
    expect(sink.pending()).toHaveLength(1);

    // 50 USDC fits within the remaining 50 USDC daily budget.
    const third = await callPrepare('50');
    expect(third.isError).not.toBe(true);
    expect(sink.pending()).toHaveLength(2);

    // After 24h, the rolling window expires and 100 USDC is allowed again.
    clock += 24 * 60 * 60 * 1000 + 1;
    const afterDay = await callPrepare('100');
    expect(afterDay.isError).not.toBe(true);
  });

  it('a proposal the user rejected gives its amount back; a waiting one keeps counting', async () => {
    let clock = 1_700_000_000_000;
    const sink = new InMemoryProposalSink({ maxPending: 10 });
    const gw = new AclWalletGateway({
      configuredChainId: 31337,
      contacts: [],
      sink,
      now: () => clock,
      // A daily allocation of its own, below the hard cap: 150 USDC a day, at most 1000 in one go.
      limits: { USDC: { per_tx: 1_000_000_000n, hard_cap: 1_000_000_000n, daily: 150_000_000n } },
    });
    const callPrepare = (amount: string) => {
      clock += 60_000; // outside the proposal rate limit
      return (gw.server as any)._registeredTools.prepare_transfer.handler({ chain_id: 31337, to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', amount, token: 'USDC' });
    };

    expect((await callPrepare('100')).isError).not.toBe(true);
    // 100 waiting + 100 > 150: refused while the first one waits.
    expect(JSON.parse((await callPrepare('100')).content[0].text)).toMatchObject({ status: 'BLOCK_VIOLATION', rule: 'R4' });

    // The user rejects the first: its 100 USDC no longer counts against the agent's day.
    expect(sink.reject(sink.pending()[0]!.request_id)).toBe(true);
    expect((await callPrepare('100')).isError).not.toBe(true);
    expect(sink.pending()).toHaveLength(1);
  });
});
