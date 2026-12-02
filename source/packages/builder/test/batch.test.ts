import { describe, it, expect } from 'vitest';
import { compileAndBuildBatch, type BatchActionItem } from '../src/index.ts';
import { decodeFunctionData } from 'viem';
import { OUTCOME_ASSERTIONS_ABI, ERC20_ABI } from '../src/builder.ts';

describe('Batch Builder (@acl/builder)', () => {
  const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
  const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
  const ASSERTION_CONTRACT = '0x8888888888888888888888888888888888888888';
  const CODE_HASH = '0x' + '11'.repeat(32);

  const items: BatchActionItem[] = [
    {
      action: 'TRANSFER_NATIVE',
      tokenAddress: '0x0000000000000000000000000000000000000000',
      recipientOrSpender: ALICE,
      amountBaseUnits: 50000000000000000n, // 0.05 ETH
    },
    {
      action: 'TRANSFER_ERC20',
      tokenAddress: USDC,
      recipientOrSpender: BOB,
      amountBaseUnits: 100000000n, // 100 USDC
    },
    {
      action: 'REVOKE_APPROVAL',
      tokenAddress: USDC,
      recipientOrSpender: BOB,
      amountBaseUnits: 999999n, // Should become 0n
    },
  ];

  it('builds atomic triads [assertPre, action, assertPost] for each item when atomicSupported is true', () => {
    const res = compileAndBuildBatch({
      user: USER,
      assertionContractAddress: ASSERTION_CONTRACT,
      registryTokens: [USDC],
      knownSpenders: [BOB],
      atomicSupported: true,
      expectedUserCodeHash: CODE_HASH as `0x${string}`,
      ethGasBudgetWei: 1000000000000000n,
      items,
    });

    expect(res.atomicRequired).toBe(true);
    expect(res.simulationMode).toBe(false);
    expect(res.calls).toHaveLength(9); // 3 items * 3 calls per triad
    expect(res.assertionSpecs).toHaveLength(3);

    // First triad: Native ETH transfer to Alice
    const pre0 = decodeFunctionData({ abi: OUTCOME_ASSERTIONS_ABI, data: res.calls[0]!.data });
    expect(pre0.functionName).toBe('assertPre');
    expect(res.calls[1]!.to).toBe(ALICE);
    expect(res.calls[1]!.value).toBe(50000000000000000n);
    expect(res.calls[1]!.data).toBe('0x');
    const post0 = decodeFunctionData({ abi: OUTCOME_ASSERTIONS_ABI, data: res.calls[2]!.data });
    expect(post0.functionName).toBe('assertPost');

    // Second triad: ERC20 transfer of 100 USDC to Bob
    const pre1 = decodeFunctionData({ abi: OUTCOME_ASSERTIONS_ABI, data: res.calls[3]!.data });
    expect(pre1.functionName).toBe('assertPre');
    expect(res.calls[4]!.to).toBe(USDC);
    const decodedAction1 = decodeFunctionData({ abi: ERC20_ABI, data: res.calls[4]!.data });
    expect(decodedAction1.functionName).toBe('transfer');
    expect(decodedAction1.args).toEqual([BOB, 100000000n]);
    const post1 = decodeFunctionData({ abi: OUTCOME_ASSERTIONS_ABI, data: res.calls[5]!.data });
    expect(post1.functionName).toBe('assertPost');

    // Third triad: Revoke approval (amount 0)
    expect(res.assertionSpecs[2]!.expectedAmount).toBe(0n);
    const decodedAction2 = decodeFunctionData({ abi: ERC20_ABI, data: res.calls[7]!.data });
    expect(decodedAction2.functionName).toBe('approve');
    expect(decodedAction2.args).toEqual([BOB, 0n]);
  });

  it('builds direct calls in simulationMode when atomicSupported is false', () => {
    const res = compileAndBuildBatch({
      user: USER,
      assertionContractAddress: ASSERTION_CONTRACT,
      registryTokens: [USDC],
      knownSpenders: [BOB],
      atomicSupported: false,
      expectedUserCodeHash: CODE_HASH as `0x${string}`,
      ethGasBudgetWei: 1000000000000000n,
      items,
    });

    expect(res.atomicRequired).toBe(false);
    expect(res.simulationMode).toBe(true);
    expect(res.calls).toHaveLength(3); // 3 items without triads
    expect(res.calls[0]!.to).toBe(ALICE);
    expect(res.calls[1]!.to).toBe(USDC);
    expect(res.calls[2]!.to).toBe(USDC);
  });
});
