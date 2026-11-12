import { encodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import { ERC20_ABI } from '../../builder/src/builder.ts';
import { verifyK1Calldata } from '../src/verifier.ts';

const TOKEN = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

describe('K1 calldata check', () => {
  it('refuses an approve where the resolved action is a transfer, although both decode to the same arguments', async () => {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [ALICE, 50_000_000n] });
    const r = await verifyK1Calldata({ to: TOKEN, value: 0n, data }, 'TRANSFER_ERC20', TOKEN, ALICE, 50_000_000n);
    expect(r.k1Pass).toBe(false);
    expect(r.reason).toMatch(/selector/i);
  });

  it('refuses a transfer where the resolved action is an approval', async () => {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, 50_000_000n] });
    const r = await verifyK1Calldata({ to: TOKEN, value: 0n, data }, 'APPROVE', TOKEN, ALICE, 50_000_000n);
    expect(r.k1Pass).toBe(false);
    expect(r.reason).toMatch(/selector/i);
  });

  it('passes a native transfer only for the exact recipient, amount and empty calldata', async () => {
    const ok = await verifyK1Calldata({ to: ALICE, value: 5n, data: '0x' }, 'TRANSFER_NATIVE', TOKEN, ALICE, 5n);
    expect(ok.k1Pass).toBe(true);
    const wrongAmount = await verifyK1Calldata({ to: ALICE, value: 6n, data: '0x' }, 'TRANSFER_NATIVE', TOKEN, ALICE, 5n);
    expect(wrongAmount.k1Pass).toBe(false);
    const withData = await verifyK1Calldata({ to: ALICE, value: 5n, data: '0x00' }, 'TRANSFER_NATIVE', TOKEN, ALICE, 5n);
    expect(withData.k1Pass).toBe(false);
  });
});
