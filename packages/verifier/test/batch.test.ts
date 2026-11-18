import { describe, it, expect } from 'vitest';
import {
  checkK4AssertionPresent,
  simulateAndVerify,
  computeRiskFlags,
  decodeActionFields,
  batchActions,
  batchItemCanonical,
  parseBatchItemCanonical,
  type BatchVerifierItem,
} from '../src/index.ts';
import { compileAndBuildBatch, type BatchActionItem } from '@acl/builder';
import { UnsignedPayload, type AssertionSpec } from '@acl/interfaces';
import type { Address } from 'viem';

describe('Batch Verifier (@acl/verifier)', () => {
  const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
  const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address;
  const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' as Address;
  const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' as Address;
  const ASSERTION_CONTRACT = '0x8888888888888888888888888888888888888888' as Address;
  const CODE_HASH = ('0x' + '11'.repeat(32)) as `0x${string}`;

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
  ];

  it('checkK4AssertionPresent passes on multi-triad calls (6 calls for 2 actions)', () => {
    const built = compileAndBuildBatch({
      user: USER,
      assertionContractAddress: ASSERTION_CONTRACT,
      registryTokens: [USDC],
      knownSpenders: [BOB],
      atomicSupported: true,
      expectedUserCodeHash: CODE_HASH,
      ethGasBudgetWei: 1000000000000000n,
      items,
    });

    expect(built.calls).toHaveLength(6);
    const k4 = checkK4AssertionPresent(built.calls, ASSERTION_CONTRACT, 'supported');
    expect(k4).toBe('PASS');
  });

  it('computeRiskFlags does not trigger MULTICALL_WRAPPED for legitimate batch', () => {
    const built = compileAndBuildBatch({
      user: USER,
      assertionContractAddress: ASSERTION_CONTRACT,
      registryTokens: [USDC],
      knownSpenders: [BOB],
      atomicSupported: true,
      expectedUserCodeHash: CODE_HASH,
      ethGasBudgetWei: 1000000000000000n,
      items,
    });

    const payload = UnsignedPayload.parse({
      kind: 'BATCH',
      chain_id: 11155111,
      from: USER,
      calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })),
      atomic_required: true,
    });

    const flags = computeRiskFlags(payload, {
      configuredChainId: 11155111,
      knownContracts: [USDC, ASSERTION_CONTRACT],
      isBatch: true,
    });

    expect(flags).not.toContain('MULTICALL_WRAPPED');
  });

  it('decodeActionFields returns summary batch fields with unique keys', () => {
    const built = compileAndBuildBatch({
      user: USER,
      assertionContractAddress: ASSERTION_CONTRACT,
      registryTokens: [USDC],
      knownSpenders: [BOB],
      atomicSupported: true,
      expectedUserCodeHash: CODE_HASH,
      ethGasBudgetWei: 1000000000000000n,
      items,
    });

    const payload = UnsignedPayload.parse({
      kind: 'BATCH',
      chain_id: 11155111,
      from: USER,
      calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })),
      atomic_required: true,
    });

    const fields = decodeActionFields(payload, [USDC], true);
    const keys = fields.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length); // All unique keys

    const actionField = fields.find((f) => f.key === 'action');
    expect(actionField?.canonical).toBe('batch');
    expect(actionField?.display).toBe('Batch (2 actions)');
  });

  it('decodeActionFields shows every action of a batch: each counterparty, token and amount, none summed', () => {
    const built = compileAndBuildBatch({
      user: USER, assertionContractAddress: ASSERTION_CONTRACT, registryTokens: [USDC], knownSpenders: [BOB],
      atomicSupported: true, expectedUserCodeHash: CODE_HASH, ethGasBudgetWei: 1000000000000000n, items,
    });
    const payload = UnsignedPayload.parse({ kind: 'BATCH', chain_id: 11155111, from: USER, calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })), atomic_required: true });
    const fields = decodeActionFields(payload, [USDC], true);
    // Bob and his 100 USDC used to be hidden behind "first recipient: Alice" and one amount for the whole batch.
    expect(fields.map((f) => f.key)).toEqual(['chain_id', 'action', 'item_1', 'item_2']);
    expect(fields.find((f) => f.key === 'item_1')?.canonical).toBe(`transfer_native|eth|${ALICE.toLowerCase()}|50000000000000000`);
    expect(fields.find((f) => f.key === 'item_2')?.canonical).toBe(`transfer_erc20|${USDC.toLowerCase()}|${BOB.toLowerCase()}|100000000`);
    expect(fields.some((f) => f.key === 'recipient' || f.key === 'amount')).toBe(false);
  });

  it('batchActions leaves out assertion calls, lists anything else it cannot read, and round-trips its canonical form', () => {
    const built = compileAndBuildBatch({
      user: USER, assertionContractAddress: ASSERTION_CONTRACT, registryTokens: [USDC], knownSpenders: [BOB],
      atomicSupported: true, expectedUserCodeHash: CODE_HASH, ethGasBudgetWei: 0n, items,
    });
    const calls = built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data }));
    expect(batchActions(calls).map((a) => a.kind)).toEqual(['transfer_native', 'transfer_erc20']);
    // An address word with non-zero padding is not a clean transfer: it is listed as unknown, never dropped.
    const dirty = `0xa9059cbb${'ff'.repeat(12)}${BOB.slice(2).toLowerCase()}${(5n).toString(16).padStart(64, '0')}`;
    const odd = [{ to: USDC, value: '0', data: dirty }, { to: BOB, value: '7', data: '0xdeadbeef' }];
    expect(batchActions(odd)).toEqual([
      { kind: 'unknown', token: USDC.toLowerCase(), counterparty: USDC.toLowerCase(), amount: '0', selector: '0xa9059cbb' },
      { kind: 'unknown', token: BOB.toLowerCase(), counterparty: BOB.toLowerCase(), amount: '7', selector: '0xdeadbeef' },
    ]);
    for (const a of batchActions(calls)) expect(parseBatchItemCanonical(batchItemCanonical(a))).toEqual(a);
    expect(parseBatchItemCanonical('transfer_native|eth|0xabc')).toBeNull();
  });

  it('simulateAndVerify successfully verifies a multi-action batch bundle', async () => {
    const built = compileAndBuildBatch({
      user: USER,
      assertionContractAddress: ASSERTION_CONTRACT,
      registryTokens: [USDC],
      knownSpenders: [BOB],
      atomicSupported: true,
      expectedUserCodeHash: CODE_HASH,
      ethGasBudgetWei: 1000000000000000n,
      items,
    });

    const spec: AssertionSpec = {
      version: 'AS.v1',
      postconditions: [
        { kind: 'CODE_UNCHANGED', account: USER },
      ],
    };

    const payload = UnsignedPayload.parse({
      kind: 'BATCH',
      chain_id: 11155111,
      from: USER,
      calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })),
      atomic_required: true,
    });

    const batchVerifierItems: BatchVerifierItem[] = [
      {
        action: 'TRANSFER_NATIVE',
        token: '0x0000000000000000000000000000000000000000',
        target: ALICE,
        amount: 50000000000000000n,
        ethGasBudgetWei: 1000000000000000n,
      },
      {
        action: 'TRANSFER_ERC20',
        token: USDC,
        target: BOB,
        amount: 100000000n,
      },
    ];

    const bundle = await simulateAndVerify({
      requestId: 'req-verify-batch',
      payload,
      action: 'BATCH',
      user: USER,
      token: USDC,
      target: ALICE,
      amount: 50000000000000000n,
      assertionSpec: spec,
      assertionContractAddress: ASSERTION_CONTRACT,
      configuredChainId: 11155111,
      knownContracts: [USDC, ASSERTION_CONTRACT],
      atomicCapability: 'supported',
      renderModelJson: '',
      simulatedStateDiff: [],
      simulatedEvents: [],
      batchItems: batchVerifierItems,
    });

    expect(bundle.checks.K1).toBe('PASS');
    expect(bundle.checks.K2).toBe('PASS');
    expect(bundle.checks.K3).toBe('PASS');
    expect(bundle.checks.K4).toBe('PASS');
    expect(bundle.checks.K5).toBe('PASS');
    expect(bundle.verified).toBe(true);
  });
});
