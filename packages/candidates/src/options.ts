/** What the enumerator and post-rules need to know about the user's world. All local data. */

export interface TokenInfo {
  symbol: string;
  address: string;
  decimals: number;
  chainId: number;
}

export interface ContactRef {
  contact_id: string;
  label: string;
  address: string;
}

export interface CandidateOptions {
  /** The user's own addresses (never a payee). */
  userAddresses: readonly string[];
  addressBook: readonly ContactRef[];
  /** Bundled token registry. Only these tokens can be paid (I-A8). */
  registry: readonly TokenInfo[];
  /** The configured network. */
  chainId: number;
}

/** Well-known chain names -> chain id. Ambiguous English words ("base") need context, see enumerate.ts. */
export const CHAIN_NAMES: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bethereum\s+mainnet\b|\bmainnet\b/i, 1],
  [/\bsepolia\b/i, 11155111],
  [/\bholesky\b/i, 17000],
  [/\bhoodi\b/i, 560048],
  [/\bBase(?=\s+(?:mainnet|network|chain|L2)\b)|\bon\s+Base\b/, 8453],
  [/\barbitrum(?:\s+one)?\b/i, 42161],
  [/\bOptimism\b|\bOP\s+mainnet\b/, 10],
  [/\bPolygon\b/, 137],
  [/\bBNB\s+(?:smart\s+)?chain\b|\bBSC\b/, 56],
  [/\bAvalanche\b/, 43114],
];

export const NATIVE_SYMBOL = 'ETH';
export const NATIVE_DECIMALS = 18;
export const FIAT = new Set(['USD', 'EUR', 'INR', 'GBP']);
