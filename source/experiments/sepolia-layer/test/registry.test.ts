import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TokenEntrySchema,
  loadTokenRegistry,
  isEIP55Checksummed,
  toBaseUnits,
  fromBaseUnits,
  type TokenEntry,
} from '../src/registry.ts';
import { CHAIN_ID_SEPOLIA, CHAIN_ID_ANVIL } from '../src/chain.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Standard verified Sepolia test addresses with valid EIP-55 checksums
const VALID_SEPOLIA_USDC: TokenEntry = {
  symbol: 'USDC',
  address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
  decimals: 6,
  chainId: CHAIN_ID_SEPOLIA,
  sourceNote: 'Circle official Sepolia USDC',
};

const VALID_SEPOLIA_WETH: TokenEntry = {
  symbol: 'WETH',
  address: '0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9',
  decimals: 18,
  chainId: CHAIN_ID_SEPOLIA,
  sourceNote: 'Canonical Sepolia WETH9 contract',
};

describe('Token Registry & Validation (§src/registry.ts)', () => {
  describe('Valid registration', () => {
    it('successfully loads a valid token registry with checksummed entries', () => {
      const data = {
        chainId: CHAIN_ID_SEPOLIA,
        tokens: [VALID_SEPOLIA_USDC, VALID_SEPOLIA_WETH],
      };

      const registry = loadTokenRegistry(data, CHAIN_ID_SEPOLIA);
      expect(registry.chainId).toBe(CHAIN_ID_SEPOLIA);
      expect(registry.has('USDC')).toBe(true);
      expect(registry.has('WETH')).toBe(true);
      expect(registry.get('USDC')?.address).toBe('0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238');
      expect(registry.get('WETH')?.decimals).toBe(18);
      expect(registry.toArray()).toHaveLength(2);
    });

    it('supports array input format directly', () => {
      const registry = loadTokenRegistry([VALID_SEPOLIA_USDC], CHAIN_ID_SEPOLIA);
      expect(registry.has('USDC')).toBe(true);
      expect(registry.toArray()).toHaveLength(1);
    });
  });

  describe('Null and missing fields handling', () => {
    it('refuses entry with null address', () => {
      const invalidEntry = {
        symbol: 'USDC',
        address: null,
        decimals: 6,
        chainId: CHAIN_ID_SEPOLIA,
        sourceNote: 'Unverified template',
      };

      expect(() => loadTokenRegistry([invalidEntry], CHAIN_ID_SEPOLIA)).toThrow(
        /Address is required and cannot be null/i
      );
    });

    it('refuses entry with missing address field', () => {
      const invalidEntry = {
        symbol: 'USDC',
        decimals: 6,
        chainId: CHAIN_ID_SEPOLIA,
        sourceNote: 'Missing address',
      };

      expect(() => loadTokenRegistry([invalidEntry], CHAIN_ID_SEPOLIA)).toThrow(
        /Address is required/i
      );
    });

    it('refuses entry with null decimals or null symbol', () => {
      expect(() =>
        loadTokenRegistry(
          [{ ...VALID_SEPOLIA_USDC, decimals: null as any }],
          CHAIN_ID_SEPOLIA
        )
      ).toThrow(/Decimals must be a number/i);

      expect(() =>
        loadTokenRegistry(
          [{ ...VALID_SEPOLIA_USDC, symbol: null as any }],
          CHAIN_ID_SEPOLIA
        )
      ).toThrow(/Symbol must be a string/i);
    });

    it('strictly refuses the shipped data/sepolia.tokens.template.json due to null addresses', () => {
      const templatePath = path.resolve(__dirname, '../data/sepolia.tokens.template.json');
      const rawContent = fs.readFileSync(templatePath, 'utf-8');
      const templateData = JSON.parse(rawContent);

      expect(() => loadTokenRegistry(templateData, CHAIN_ID_SEPOLIA)).toThrow(
        /Address is required and cannot be null/i
      );
    });
  });

  describe('Duplicate entries handling', () => {
    it('refuses registry with duplicate token symbols', () => {
      const duplicateSymbolData = [
        VALID_SEPOLIA_USDC,
        {
          ...VALID_SEPOLIA_USDC,
          address: '0x000000000022D473030F116dDEE9F6B43aC78BA3', // Different address, same symbol
        },
      ];

      expect(() => loadTokenRegistry(duplicateSymbolData, CHAIN_ID_SEPOLIA)).toThrow(
        /Duplicate token symbol detected: "USDC"/i
      );
    });

    it('refuses registry with duplicate token addresses', () => {
      const duplicateAddressData = [
        VALID_SEPOLIA_USDC,
        {
          symbol: 'USD2',
          address: VALID_SEPOLIA_USDC.address, // Same address, different symbol
          decimals: 6,
          chainId: CHAIN_ID_SEPOLIA,
          sourceNote: 'Duplicate address collision',
        },
      ];

      expect(() => loadTokenRegistry(duplicateAddressData, CHAIN_ID_SEPOLIA)).toThrow(
        /Duplicate token address detected/i
      );
    });
  });

  describe('EIP-55 checksum validation', () => {
    it('verifies valid checksum addresses accurately', () => {
      expect(isEIP55Checksummed('0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238')).toBe(true);
      expect(isEIP55Checksummed('0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9')).toBe(true);
      expect(isEIP55Checksummed('0x000000000022D473030F116dDEE9F6B43aC78BA3')).toBe(true);
    });

    it('refuses non-checksummed (all-lowercase) address', () => {
      const lowercaseAddr = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
      expect(isEIP55Checksummed(lowercaseAddr)).toBe(false);

      const invalidEntry = {
        ...VALID_SEPOLIA_USDC,
        address: lowercaseAddr,
      };

      expect(() => loadTokenRegistry([invalidEntry], CHAIN_ID_SEPOLIA)).toThrow(
        /Address must be a valid EIP-55 checksummed/i
      );
    });

    it('refuses corrupted checksum address with wrong capitalization', () => {
      const corruptedAddr = '0x1C7D4B196Cb0C7B01d743Fbc6116a902379C7238'; // Changed 'c' to 'C'
      expect(isEIP55Checksummed(corruptedAddr)).toBe(false);

      const invalidEntry = {
        ...VALID_SEPOLIA_USDC,
        address: corruptedAddr,
      };

      expect(() => loadTokenRegistry([invalidEntry], CHAIN_ID_SEPOLIA)).toThrow(
        /Address must be a valid EIP-55 checksummed/i
      );
    });
  });

  describe('Chain ID mismatch & security rules', () => {
    it('refuses entry with chainId mismatch against expectedChainId', () => {
      const anvilToken: TokenEntry = {
        ...VALID_SEPOLIA_USDC,
        chainId: CHAIN_ID_ANVIL, // 31337
      };

      expect(() => loadTokenRegistry([anvilToken], CHAIN_ID_SEPOLIA)).toThrow(
        /Chain ID mismatch for token USDC: expected 11155111, got 31337/i
      );
    });

    it('strictly forbids Ethereum Mainnet (Chain ID 1)', () => {
      expect(() => loadTokenRegistry([VALID_SEPOLIA_USDC], 1)).toThrow(
        /Mainnet.*forbidden/i
      );

      const mainnetToken = {
        ...VALID_SEPOLIA_USDC,
        chainId: 1,
      };
      expect(() => TokenEntrySchema.parse(mainnetToken)).toThrow(
        /Mainnet.*forbidden/i
      );
    });
  });

  describe('"USD" symbol rejection', () => {
    it('strictly refuses "USD" as a token registry symbol', () => {
      const usdEntry = {
        symbol: 'USD',
        address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
        decimals: 6,
        chainId: CHAIN_ID_SEPOLIA,
        sourceNote: 'Fiat USD attempt',
      };

      expect(() => TokenEntrySchema.parse(usdEntry)).toThrow(
        /USD is a fiat denomination/i
      );

      expect(() => loadTokenRegistry([usdEntry], CHAIN_ID_SEPOLIA)).toThrow(
        /USD is a fiat denomination/i
      );
    });
  });

  describe('6-decimals conversion round-trip', () => {
    it('performs exact round-trip conversion for standard 6-decimals USDC amounts', () => {
      const testCases = [
        { human: '1', base: 1_000_000n, formatted: '1' },
        { human: '10.5', base: 10_500_000n, formatted: '10.5' },
        { human: '0.000001', base: 1n, formatted: '0.000001' },
        { human: '1234567.890123', base: 1234567890123n, formatted: '1234567.890123' },
        { human: '0', base: 0n, formatted: '0' },
      ];

      for (const tc of testCases) {
        const baseUnits = toBaseUnits(tc.human, 6);
        expect(baseUnits).toBe(tc.base);

        const humanUnits = fromBaseUnits(baseUnits, 6);
        expect(humanUnits).toBe(tc.formatted);

        // Complete round-trip identity
        const roundTrip = fromBaseUnits(toBaseUnits(tc.human, 6), 6);
        expect(roundTrip).toBe(tc.formatted);
      }
    });

    it('supports numeric input for toBaseUnits', () => {
      expect(toBaseUnits(50, 6)).toBe(50_000_000n);
      expect(fromBaseUnits(50_000_000n, 6)).toBe('50');
    });

    it('rejects invalid amounts or excessive decimal places', () => {
      // 7 decimal places for 6-decimal token
      expect(() => toBaseUnits('1.1234567', 6)).toThrow();
      expect(() => toBaseUnits('', 6)).toThrow(/cannot be empty/i);
    });
  });
});
