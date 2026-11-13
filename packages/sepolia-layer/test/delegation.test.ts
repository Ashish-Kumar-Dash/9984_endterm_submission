import { describe, it, expect } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import {
  buildFallbackDelegation,
  buildDelegationCaveats,
  computeNVersionDigest,
  type FallbackDelegationInput,
  type CaveatConfig,
} from '../src/delegation.ts';
import { SEPOLIA_CHAIN_ID, ANVIL_CHAIN_ID } from '../src/chain.ts';

describe('Fallback ERC-7710 Delegation EIP-712 Typed Data Builder', () => {
  const BASE_SESSION_KEY: Address = '0x1111111111111111111111111111111111111111';
  const BASE_USER_ACCOUNT: Address = '0x2222222222222222222222222222222222222222';
  const SEPOLIA_USDC: Address = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
  const MERCHANT_RECIPIENT: Address = '0x3333333333333333333333333333333333333333';

  const createBaseInput = (): FallbackDelegationInput => ({
    delegate: BASE_SESSION_KEY,
    delegator: BASE_USER_ACCOUNT,
    chainId: SEPOLIA_CHAIN_ID,
    salt: 42n,
    caveats: {
      token: SEPOLIA_USDC,
      perPeriodCap: 100_000_000n, // 100 USDC (6 decimals)
      periodDurationSeconds: 86400n, // 1 day
      expiry: 1893456000n, // 2030-01-01T00:00:00Z
      targetAllowlist: [SEPOLIA_USDC, MERCHANT_RECIPIENT],
      selectorAllowlist: ['0xa9059cbb'], // transfer(address,uint256)
    },
  });

  it('builds delegation typed data with correct domain matching DelegationManager', () => {
    const input = createBaseInput();
    const built = buildFallbackDelegation(input);

    expect(built.typedData.domain.name).toBe('DelegationManager');
    expect(built.typedData.domain.version).toBe('1');
    expect(built.typedData.domain.chainId).toBe(SEPOLIA_CHAIN_ID);
    expect(built.typedData.domain.verifyingContract).toBe(
      '0xDb6f1920A889355780Af7570498428a801B65896'
    );
    expect(built.typedData.primaryType).toBe('Delegation');
  });

  it('verifies exact digest equality between Viem and Ethers v6 TypedDataEncoder (v2.1 M2)', () => {
    const input = createBaseInput();
    const built = buildFallbackDelegation(input);

    // Assert viem and ethers computed exact same digest
    expect(built.viemDigest).toBe(built.ethersDigest);
    expect(built.digest).toBe(built.viemDigest);
    expect(built.digest).toMatch(/^0x[0-9a-fA-F]{64}$/);
  });

  it('encodes all 4 core §5.12 caveats into raw terms', () => {
    const input = createBaseInput();
    const built = buildFallbackDelegation(input);

    expect(built.encodedCaveats).toHaveLength(4);
    const labels = built.encodedCaveats.map((c) => c.label);
    expect(labels).toContain('TargetAllowlist');
    expect(labels).toContain('SelectorAllowlist');
    expect(labels).toContain('Expiry');
    expect(labels).toContain('TokenAndSpendingLimit');

    for (const c of built.encodedCaveats) {
      expect(c.enforcer).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(c.terms.startsWith('0x')).toBe(true);
      expect(c.terms.length).toBeGreaterThan(2);
    }
  });

  describe('Caveat Sensitivity (Changing any caveat changes the digest)', () => {
    it('changing token changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput.caveats as any).token = '0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9'; // WETH
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing perPeriodCap changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput.caveats as any).perPeriodCap = 200_000_000n; // 200 USDC
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing periodDurationSeconds changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput.caveats as any).periodDurationSeconds = 43200n; // 12 hours
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing expiry changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput.caveats as any).expiry = 1893456001n;
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing targetAllowlist changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput.caveats as any).targetAllowlist = [SEPOLIA_USDC];
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing selectorAllowlist changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput.caveats as any).selectorAllowlist = [
        '0xa9059cbb',
        '0x095ea7b3', // approve(address,uint256)
      ];
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing session key delegate changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput as any).delegate = '0x4444444444444444444444444444444444444444';
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing delegator user account changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput as any).delegator = '0x5555555555555555555555555555555555555555';
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });

    it('changing salt changes the digest', () => {
      const base = buildFallbackDelegation(createBaseInput());
      const modifiedInput = createBaseInput();
      (modifiedInput as any).salt = 999n;
      const modified = buildFallbackDelegation(modifiedInput);

      expect(modified.digest).not.toBe(base.digest);
      expect(modified.viemDigest).toBe(modified.ethersDigest);
    });
  });

  describe('Security & Scope Rules', () => {
    it('refuses Ethereum Mainnet (Chain ID 1) unconditionally', () => {
      const input = createBaseInput();
      (input as any).chainId = 1;

      expect(() => buildFallbackDelegation(input)).toThrow(
        /Ethereum Mainnet.*prohibited/i
      );
    });

    it('refuses unsupported chain IDs not in allowlist', () => {
      const input = createBaseInput();
      (input as any).chainId = 137;

      expect(() => buildFallbackDelegation(input)).toThrow(
        /Unsupported chain ID/i
      );
    });

    it('refuses malformed delegate or delegator addresses', () => {
      const input1 = createBaseInput();
      (input1 as any).delegate = '0xinvalid';
      expect(() => buildFallbackDelegation(input1)).toThrow(/Invalid delegate/i);

      const input2 = createBaseInput();
      (input2 as any).delegator = '0xinvalid';
      expect(() => buildFallbackDelegation(input2)).toThrow(/Invalid delegator/i);
    });

    it('refuses malformed function selectors', () => {
      const input = createBaseInput();
      (input.caveats as any).selectorAllowlist = ['0x123']; // Not 4 bytes
      expect(() => buildFallbackDelegation(input)).toThrow(/Invalid 4-byte selector/i);
    });
  });
});
