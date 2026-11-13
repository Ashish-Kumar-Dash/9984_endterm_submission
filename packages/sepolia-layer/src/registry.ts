/**
 * Token Registry Schema and Validation
 *
 * Requirements:
 * - Zod schema: symbol, address (EIP-55 checksummed), decimals, chainId, sourceNote.
 * - Loader refuses any entry with null/missing fields, duplicate symbols,
 *   non-checksummed addresses, or chainId mismatch.
 * - MUST NEVER treat "USD" as a registry symbol.
 * - 6-decimals conversion round-trip helpers.
 */

import { z } from 'zod';
import { getAddress, parseUnits, formatUnits } from 'viem';
import {
  isSupportedChainId,
  FORBIDDEN_MAINNET_CHAIN_ID,
  CHAIN_ID_ANVIL,
  CHAIN_ID_SEPOLIA,
  type SupportedChainId,
} from './chain.ts';

/**
 * Checks if a string is a strictly valid EIP-55 checksummed address.
 */
export function isEIP55Checksummed(address: string): boolean {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return false;
  }
  try {
    return getAddress(address) === address;
  } catch {
    return false;
  }
}

/**
 * Token Registry Entry Zod Schema.
 */
export const TokenEntrySchema = z.object({
  symbol: z
    .string()
    .min(1, 'Symbol cannot be empty')
    .regex(/^[A-Z0-9]+$/, 'Symbol must be uppercase alphanumeric')
    .refine((sym) => sym !== 'USD', {
      message: 'USD is a fiat denomination, not a valid token registry symbol',
    }),

  address: z
    .string()
    .refine((addr) => isEIP55Checksummed(addr), {
      message: 'Address must be a valid EIP-55 checksummed Ethereum address',
    }),

  decimals: z
    .number()
    .int('Decimals must be an integer')
    .min(0, 'Decimals must be >= 0')
    .max(18, 'Decimals must be <= 18'),

  chainId: z
    .number()
    .refine((id) => id !== FORBIDDEN_MAINNET_CHAIN_ID, {
      message: 'Chain ID 1 (Ethereum Mainnet) is strictly forbidden',
    })
    .refine((id) => isSupportedChainId(id), {
      message: `Unsupported chain ID. Allowed chain IDs are ${CHAIN_ID_ANVIL} (Anvil) and ${CHAIN_ID_SEPOLIA} (Sepolia)`,
    }),

  sourceNote: z
    .string()
    .min(1, 'sourceNote must not be empty'),
});

export type TokenEntry = z.infer<typeof TokenEntrySchema>;

/**
 * Container schema for token registry data files.
 */
export const TokenRegistryContainerSchema = z.object({
  chainId: z.number().int(),
  tokens: z.array(z.unknown()),
});

/**
 * Validated in-memory Token Registry interface.
 */
export interface TokenRegistry {
  readonly chainId: SupportedChainId;
  readonly tokens: ReadonlyMap<string, TokenEntry>;
  get(symbol: string): TokenEntry | undefined;
  getByAddress(address: string): TokenEntry | undefined;
  has(symbol: string): boolean;
  toArray(): TokenEntry[];
}

/**
 * Loads and strictly validates a token registry from parsed JSON or raw objects.
 *
 * @throws {Error} if any entry has null/missing fields, duplicate symbols,
 *                 bad EIP-55 checksums, symbol === "USD", or chainId mismatch.
 */
export function loadTokenRegistry(data: unknown, expectedChainId: number): TokenRegistry {
  if (expectedChainId === FORBIDDEN_MAINNET_CHAIN_ID) {
    throw new Error('Chain ID 1 (Ethereum Mainnet) is strictly forbidden for token registry.');
  }

  if (!isSupportedChainId(expectedChainId)) {
    throw new Error(
      `Unsupported expectedChainId: ${expectedChainId}. Allowed chain IDs are ${CHAIN_ID_ANVIL} and ${CHAIN_ID_SEPOLIA}.`
    );
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Registry data must be a non-null object or array.');
  }

  let rawList: unknown[];

  if (Array.isArray(data)) {
    rawList = data;
  } else {
    const containerResult = TokenRegistryContainerSchema.safeParse(data);
    if (!containerResult.success) {
      throw new Error(`Invalid registry container format: ${containerResult.error.message}`);
    }
    if (containerResult.data.chainId !== expectedChainId) {
      throw new Error(
        `Registry container chainId mismatch: expected ${expectedChainId}, got ${containerResult.data.chainId}.`
      );
    }
    rawList = containerResult.data.tokens;
  }

  const tokenMap = new Map<string, TokenEntry>();
  const addressMap = new Map<string, TokenEntry>();

  for (let i = 0; i < rawList.length; i++) {
    const rawEntry = rawList[i];

    // Check for null/missing fields before zod parse to provide clear, exact errors
    if (!rawEntry || typeof rawEntry !== 'object') {
      throw new Error(`Entry at index ${i} is null or not an object.`);
    }

    const entryObj = rawEntry as Record<string, unknown>;

    if (entryObj.address === null || entryObj.address === undefined) {
      throw new Error(
        `Registry validation failed for entry at index ${i} (${entryObj.symbol || 'unknown'}): Address is required and cannot be null or missing.`
      );
    }
    if (typeof entryObj.address !== 'string') {
      throw new Error(
        `Registry validation failed for entry at index ${i} (${entryObj.symbol || 'unknown'}): Address must be a string.`
      );
    }
    if (entryObj.symbol === null || entryObj.symbol === undefined || typeof entryObj.symbol !== 'string' || entryObj.symbol === '') {
      throw new Error(
        `Registry validation failed for entry at index ${i}: Symbol must be a string and cannot be null or empty.`
      );
    }
    if (entryObj.decimals === null || entryObj.decimals === undefined || typeof entryObj.decimals !== 'number') {
      throw new Error(
        `Registry validation failed for entry at index ${i} (${entryObj.symbol}): Decimals must be a number.`
      );
    }
    if (entryObj.chainId === null || entryObj.chainId === undefined) {
      throw new Error(
        `Registry validation failed for entry at index ${i} (${entryObj.symbol}): Chain ID is required and cannot be null.`
      );
    }
    if (entryObj.sourceNote === null || entryObj.sourceNote === undefined || entryObj.sourceNote === '') {
      throw new Error(
        `Registry validation failed for entry at index ${i} (${entryObj.symbol}): sourceNote is required and cannot be null or empty.`
      );
    }

    const parseResult = TokenEntrySchema.safeParse(rawEntry);
    if (!parseResult.success) {
      const issue = parseResult.error.issues[0];
      throw new Error(
        `Registry validation failed at entry index ${i} (${entryObj.symbol || 'unknown'}): ${issue?.message}`
      );
    }

    const entry = parseResult.data;

    // Verify chainId matches expectedChainId
    if (entry.chainId !== expectedChainId) {
      throw new Error(
        `Chain ID mismatch for token ${entry.symbol}: expected ${expectedChainId}, got ${entry.chainId}.`
      );
    }

    // Refuse duplicate symbols
    if (tokenMap.has(entry.symbol)) {
      throw new Error(`Duplicate token symbol detected: "${entry.symbol}" appears more than once.`);
    }

    // Refuse duplicate addresses
    if (addressMap.has(entry.address.toLowerCase())) {
      throw new Error(
        `Duplicate token address detected: address "${entry.address}" is used by multiple tokens.`
      );
    }

    tokenMap.set(entry.symbol, entry);
    addressMap.set(entry.address.toLowerCase(), entry);
  }

  return {
    chainId: expectedChainId as SupportedChainId,
    tokens: tokenMap,
    get(symbol: string): TokenEntry | undefined {
      return tokenMap.get(symbol.toUpperCase());
    },
    getByAddress(address: string): TokenEntry | undefined {
      return addressMap.get(address.toLowerCase());
    },
    has(symbol: string): boolean {
      return tokenMap.has(symbol.toUpperCase());
    },
    toArray(): TokenEntry[] {
      return Array.from(tokenMap.values());
    },
  };
}

/**
 * Converts a human-readable token amount to base units (bigint) based on decimals.
 * Safe for 6-decimals tokens (e.g. USDC) and 18-decimals tokens (e.g. WETH).
 */
export function toBaseUnits(amount: string | number, decimals: number): bigint {
  if (decimals < 0 || decimals > 18 || !Number.isInteger(decimals)) {
    throw new Error(`Invalid decimals: ${decimals}. Must be integer between 0 and 18.`);
  }

  const strAmount = typeof amount === 'number' ? amount.toString() : amount.trim();
  if (!strAmount || strAmount === '') {
    throw new Error('Amount cannot be empty');
  }

  if (!/^-?\d+(\.\d+)?$/.test(strAmount)) {
    throw new Error(`Invalid numeric amount format: "${strAmount}"`);
  }

  const parts = strAmount.split('.');
  if (parts[1] && parts[1].length > decimals) {
    throw new Error(
      `Fractional component has ${parts[1].length} decimals, exceeding maximum allowed precision of ${decimals}`
    );
  }

  return parseUnits(strAmount, decimals);
}

/**
 * Converts base units (bigint) back to a human-readable token amount string based on decimals.
 */
export function fromBaseUnits(baseUnits: bigint, decimals: number): string {
  if (decimals < 0 || decimals > 18 || !Number.isInteger(decimals)) {
    throw new Error(`Invalid decimals: ${decimals}. Must be integer between 0 and 18.`);
  }

  return formatUnits(baseUnits, decimals);
}
