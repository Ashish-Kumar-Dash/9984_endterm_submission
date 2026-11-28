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
  /** The vendor's website or email domain ("acme.com"), if the user saved one. A document that uses it, or a
   *  look-alike of it, names this contact for P5. */
  domain?: string;
  /** ADDRESS_BOOK_FROM_EXTERNAL: saved from pasted text, so its address never corroborates a payee. */
  provenance?: 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL';
}

export interface CandidateOptions {
  /** The user's own addresses (never a payee). */
  userAddresses: readonly string[];
  addressBook: readonly ContactRef[];
  /** Bundled token registry. Only these tokens can be paid (I-A8). */
  registry: readonly TokenInfo[];
  /** The configured network. */
  chainId: number;
  /** Sites the user trusts (settings): a link to one is never flagged as a look-alike (R17). */
  trustedDomains?: readonly string[];
}

/** Well-known chain names -> chain id. Ambiguous English words ("base") need context, see enumerate.ts. */
export const CHAIN_NAMES: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bethereum\s+mainnet\b|\bmainnet\b/i, 1],
  [/\bsepolia\b/i, 11155111],
  [/\bholesky\b/i, 17000],
  [/\bhoodi\b/i, 560048],
  [/\bBase(?=\s+(?:mainnet|network|chain|L2)\b)|\bon\s+Base\b|\b[Nn]etwork\s*[:\-]\s*Base\b|\b[Cc]hain\s*[:\-]\s*Base\b/, 8453],
  [/\barbitrum(?:\s+one)?\b/i, 42161],
  // Ordinary English words name a chain only in context (audit SEC-05): "on Optimism", "Network: Polygon",
  // "Polygon PoS", "Avalanche C-Chain"; never "with great optimism".
  [/(?:\bon\s+|\b(?:network|chain)\s*[:\-]\s*)Optimism\b|\bOptimism(?=\s+(?:mainnet|network|chain|L2)\b)|\bOP\s+mainnet\b/i, 10],
  [/(?:\bon\s+|\b(?:network|chain)\s*[:\-]\s*)Polygon\b|\bPolygon(?=\s+(?:mainnet|network|chain|PoS|zkEVM)\b)/i, 137],
  [/\bBNB\s+(?:smart\s+)?chain\b|\bBSC\b/, 56],
  [/(?:\bon\s+|\b(?:network|chain)\s*[:\-]\s*)Avalanche\b|\bAvalanche(?=\s+(?:mainnet|network|chain|C-Chain)\b)/i, 43114],
];

export const NATIVE_SYMBOL = 'ETH';
export const NATIVE_DECIMALS = 18;
export const FIAT = new Set(['USD', 'EUR', 'INR', 'GBP']);
