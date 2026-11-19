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
});
