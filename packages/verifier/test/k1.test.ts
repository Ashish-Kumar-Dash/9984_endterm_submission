import { encodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import { ERC20_ABI } from '../../builder/src/builder.ts';
import { decodeWithEthers, verifyK1Calldata, type SecondDecoder } from '../src/verifier.ts';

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

  it('with the in-process ethers decoder, passes a matching ERC-20 transfer and refuses a different recipient', async () => {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, 50_000_000n] });
    const ok = await verifyK1Calldata({ to: TOKEN, value: 0n, data }, 'TRANSFER_ERC20', TOKEN, ALICE, 50_000_000n, decodeWithEthers);
    expect(ok).toMatchObject({ k1Pass: true, castDecodeMatch: true, decoder: 'ethers_fallback' });
    const other = await verifyK1Calldata({ to: TOKEN, value: 0n, data }, 'TRANSFER_ERC20', TOKEN, TOKEN, 50_000_000n, decodeWithEthers);
    expect(other.k1Pass).toBe(false);
  });

  it('reports decoder: ethers_fallback when cast binary is unavailable (ENOENT)', async () => {
    const prev = process.env.ACL_CAST_PATH;
    process.env.ACL_CAST_PATH = '/nonexistent/cast-binary-for-test';
    try {
      const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, 50_000_000n] });
      const ok = await verifyK1Calldata({ to: TOKEN, value: 0n, data }, 'TRANSFER_ERC20', TOKEN, ALICE, 50_000_000n);
      expect(ok).toMatchObject({ k1Pass: true, castDecodeMatch: true, decoder: 'ethers_fallback' });
    } finally {
      if (prev === undefined) delete process.env.ACL_CAST_PATH;
      else process.env.ACL_CAST_PATH = prev;
    }
  });

  it('fails when the second decoder disagrees with viem', async () => {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, 50_000_000n] });
    const lying: SecondDecoder = async () => [ALICE, '1'];
    const r = await verifyK1Calldata({ to: TOKEN, value: 0n, data }, 'TRANSFER_ERC20', TOKEN, ALICE, 50_000_000n, lying);
    expect(r).toMatchObject({ k1Pass: false, castDecodeMatch: false });
  });
});
