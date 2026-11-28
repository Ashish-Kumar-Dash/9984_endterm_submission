import { describe, it, expect } from 'vitest';
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, type Address, type Hex } from 'viem';
import { decodeMinedBatchCalls, verifyK6MinedTransaction } from '../src/k6PostVerify.ts';

const ERC7579_BATCH_ABI = parseAbi([
  'struct Execution { address target; uint256 value; bytes callData; }',
  'function execute(bytes32 mode, bytes executionCalldata)',
]);

const MULTICALL_ABI = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) returns ((bool success, bytes returnData)[])',
]);

describe('K6 Post-Verification and Smart Account Batch Call Decoding', () => {
  const alice: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const bob: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

  it('decodes ERC-7579 batch execution calldata', () => {
    const executions = [
      { target: alice, value: 1000n, callData: '0x1234' as Hex },
      { target: bob, value: 2000n, callData: '0x5678' as Hex },
    ];
    const executionCalldata = encodeAbiParameters(
      parseAbiParameters('(address target, uint256 value, bytes callData)[]'),
      [executions]
    );
    const mode = '0x0100000000000000000000000000000000000000000000000000000000000000' as Hex;
    const input = encodeFunctionData({
      abi: ERC7579_BATCH_ABI,
      functionName: 'execute',
      args: [mode, executionCalldata],
    });

    const decoded = decodeMinedBatchCalls(input);
    expect(decoded).toBeDefined();
    expect(decoded).toHaveLength(2);
    expect(decoded![0]!.to.toLowerCase()).toBe(alice.toLowerCase());
    expect(decoded![0]!.value).toBe(1000n);
    expect(decoded![0]!.data).toBe('0x1234');
    expect(decoded![1]!.to.toLowerCase()).toBe(bob.toLowerCase());
    expect(decoded![1]!.value).toBe(2000n);
    expect(decoded![1]!.data).toBe('0x5678');
  });

  it('decodes ERC-7579 single execution packed calldata', () => {
    const targetHex = alice.slice(2).toLowerCase();
    const valueHex = (5000n).toString(16).padStart(64, '0');
    const callDataHex = 'abcdef';
    const executionCalldata = ('0x' + targetHex + valueHex + callDataHex) as Hex;
    const mode = '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex;

    const input = encodeFunctionData({
      abi: ERC7579_BATCH_ABI,
      functionName: 'execute',
      args: [mode, executionCalldata],
    });

    const decoded = decodeMinedBatchCalls(input);
    expect(decoded).toBeDefined();
    expect(decoded).toHaveLength(1);
    expect(decoded![0]!.to.toLowerCase()).toBe(alice.toLowerCase());
    expect(decoded![0]!.value).toBe(5000n);
    expect(decoded![0]!.data).toBe('0xabcdef');
  });

  it('decodes Multicall3 aggregate3 execution calldata', () => {
    const calls = [
      { target: alice, allowFailure: false, callData: '0xaaaa' as Hex },
      { target: bob, allowFailure: false, callData: '0xbbbb' as Hex },
    ];
    const input = encodeFunctionData({
      abi: MULTICALL_ABI,
      functionName: 'aggregate3',
      args: [calls],
    });

    const decoded = decodeMinedBatchCalls(input);
    expect(decoded).toBeDefined();
    expect(decoded).toHaveLength(2);
    expect(decoded![0]!.to.toLowerCase()).toBe(alice.toLowerCase());
    expect(decoded![0]!.data).toBe('0xaaaa');
  });

  it('verifies mined smart account batch transaction matching verified payload', () => {
    const executions = [
      { target: alice, value: 100n, callData: '0x11' as Hex },
      { target: bob, value: 200n, callData: '0x22' as Hex },
    ];
    const executionCalldata = encodeAbiParameters(
      parseAbiParameters('(address target, uint256 value, bytes callData)[]'),
      [executions]
    );
    const mode = '0x0100000000000000000000000000000000000000000000000000000000000000' as Hex;
    const input = encodeFunctionData({
      abi: ERC7579_BATCH_ABI,
      functionName: 'execute',
      args: [mode, executionCalldata],
    });

    const minedTx = {
      chainId: 31337,
      to: '0x90F79bf6EB2c4f870365E785982E1f101E93b906' as Address,
      value: 0n,
      input,
    };

    const expectedCalls = [
      { to: alice, value: 100n, data: '0x11' as Hex },
      { to: bob, value: 200n, data: '0x22' as Hex },
    ];

    const result = verifyK6MinedTransaction(minedTx, 31337, expectedCalls);
    expect(result.k6Pass).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it('rejects mined transaction with chainId mismatch', () => {
    const minedTx = {
      chainId: 1, // Mainnet instead of 31337
      to: alice,
      value: 100n,
      input: '0x' as Hex,
    };
    const expectedCalls = [{ to: alice, value: 100n, data: '0x' as Hex }];
    const result = verifyK6MinedTransaction(minedTx, 31337, expectedCalls);
    expect(result.k6Pass).toBe(false);
    expect(result.reason).toBe('Mined chainId mismatch');
  });

  it('rejects mined transaction if calldata or values deviated', () => {
    const minedTx = {
      chainId: 31337,
      to: alice,
      value: 999n, // Tampered value!
      input: '0x' as Hex,
    };
    const expectedCalls = [{ to: alice, value: 100n, data: '0x' as Hex }];
    const result = verifyK6MinedTransaction(minedTx, 31337, expectedCalls);
    expect(result.k6Pass).toBe(false);
    expect(result.reason).toContain('security fields mismatch');
  });
});
