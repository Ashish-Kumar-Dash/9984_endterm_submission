import { encodeFunctionData, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { ERC20_ABI } from '../../builder/src/builder.ts';
import { decodeWithEthers, simulateAndVerify, type SimulateAndVerifyInput } from '../src/index.ts';

const TOKEN = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' as const;
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const;
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const base: Pick<SimulateAndVerifyInput, 'requestId' | 'user' | 'assertionSpec' | 'configuredChainId' | 'knownContracts' | 'atomicCapability' | 'renderModelJson' | 'secondDecoder'> = { requestId: 'r1', user: USER, assertionSpec: null, configuredChainId: 11155111, knownContracts: [TOKEN], atomicCapability: 'unsupported', renderModelJson: '{}', secondDecoder: decodeWithEthers };

describe('simulateAndVerify', () => {
  it('returns a schema-valid bundle (untrusted_strings is always set) and verifies a matching transfer', async () => {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, 5n] });
    const b = await simulateAndVerify({ ...base, payload: { kind: 'TX', chain_id: 11155111, from: USER, calls: [{ to: TOKEN, value: '0', data }] }, action: 'TRANSFER_ERC20', token: TOKEN, target: ALICE, amount: 5n });
    expect(b.untrusted_strings).toEqual([]);
    expect(b.verified).toBe(true);
  });

  it('does not verify a native transfer to someone other than the resolved recipient', async () => {
    const b = await simulateAndVerify({ ...base, payload: { kind: 'TX', chain_id: 11155111, from: USER, calls: [{ to: TOKEN, value: '5', data: '0x' }] }, action: 'TRANSFER_NATIVE', token: zeroAddress, target: ALICE, amount: 5n });
    expect(b.verified).toBe(false);
    expect(b.checks.K1).toBe('FAIL');
  });

  it('reports checks.K2 = "SKIPPED" and checks.K3 = "SKIPPED" when simulation was skipped per policy', async () => {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, 5n] });
    const b = await simulateAndVerify({
      ...base,
      simulationSkipped: true,
      payload: { kind: 'TX', chain_id: 11155111, from: USER, calls: [{ to: TOKEN, value: '0', data }] },
      action: 'TRANSFER_ERC20',
      token: TOKEN,
      target: ALICE,
      amount: 5n,
    });
    expect(b.checks.K2).toBe('SKIPPED');
    expect(b.checks.K3).toBe('SKIPPED');
    expect(b.simulation_mode).toBe('skipped');
    expect(b.k1_decoder).toBe('ethers_fallback');
    expect(b.verified).toBe(true);
  });

  it('reports checks.K2 = "FAIL" and checks.K3 = "FAIL" when simulation reverted', async () => {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, 5n] });
    const b = await simulateAndVerify({
      ...base,
      simulationReverted: true,
      payload: { kind: 'TX', chain_id: 11155111, from: USER, calls: [{ to: TOKEN, value: '0', data }] },
      action: 'TRANSFER_ERC20',
      token: TOKEN,
      target: ALICE,
      amount: 5n,
    });
    expect(b.checks.K2).toBe('FAIL');
    expect(b.checks.K3).toBe('FAIL');
    expect(b.verified).toBe(false);
  });
});
