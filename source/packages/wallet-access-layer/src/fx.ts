/**
 * USD-to-Token FX Conversion & Chainlink Oracle Fetcher (§5.6, threat model).
 *
 * 1. Primary source: on-chain Chainlink AggregatorV3 feeds queried via the existing
 *    RPC/egress layer using a constant query set (all feeds for the active chain).
 * 2. Stablecoin shortcut: USD -> USDC/USDT/DAI uses 1:1 peg only after verifying
 *    the Chainlink USDC/USD (or token/USD) feed has not depegged beyond tolerance.
 * 3. Non-silent off-chain fallback: any off-chain quote is explicitly tagged
 *    `source: 'offchain'` with `trust_tier: 'OFFCHAIN_QUORUM'`, never silently upgraded.
 * 4. Quote binding & slippage: confirmed quotes are bound by rate, feed address,
 *    round ID, and updatedAt, and re-checked against live rates within slippage bounds.
 */
import { formatUnits, type Address } from 'viem';
import type { FxQuote } from './types.ts';

export const STABLECOINS = new Set(['USDC', 'USDT', 'DAI']);

export const DEFAULT_FX_MAX_STALE_SEC = 3600;
export const DEFAULT_FX_MAX_SLIPPAGE_BPS = 100; // 1.00%
export const DEFAULT_DEPEG_TOLERANCE_BPS = 200; // 2.00%

export interface ChainlinkFeedEntry {
  symbol: string;
  address: Address;
  decimals: number;
  heartbeatSec: number;
  maxStaleSec: number;
}

/**
 * Constant-query-set Chainlink AggregatorV3 feeds per chain (TOKEN/USD).
 * Every feed in the active chain's list is queried together so an RPC observer
 * cannot infer which token the user is paying with.
 * Each feed carries its own heartbeat + margin staleness limit.
 */
export const CHAINLINK_FEEDS: Record<number, readonly ChainlinkFeedEntry[]> = {
  1: [
    { symbol: 'ETH', address: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', decimals: 8, heartbeatSec: 3600, maxStaleSec: 3900 },
    { symbol: 'USDC', address: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6', decimals: 8, heartbeatSec: 86400, maxStaleSec: 87000 },
    { symbol: 'USDT', address: '0x3E7d1eAB13ad0104d2750B8863b489D65364e32D', decimals: 8, heartbeatSec: 86400, maxStaleSec: 87000 },
    { symbol: 'DAI', address: '0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9', decimals: 8, heartbeatSec: 3600, maxStaleSec: 3900 },
  ],
  11155111: [
    { symbol: 'ETH', address: '0x694AA1769357215DE4FAC081bf1f309aDC325306', decimals: 8, heartbeatSec: 3600, maxStaleSec: 3900 },
    { symbol: 'USDC', address: '0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E', decimals: 8, heartbeatSec: 86400, maxStaleSec: 87000 },
  ],
  // Local Anvil (31337) reuses the Sepolia feed addresses so `pnpm anvil:setup` (or an Anvil fork of Sepolia)
  // serves AggregatorV3Interface.latestRoundData() at the same addresses; fails closed if nothing is etched.
  31337: [
    { symbol: 'ETH', address: '0x694AA1769357215DE4FAC081bf1f309aDC325306', decimals: 8, heartbeatSec: 3600, maxStaleSec: 3900 },
    { symbol: 'USDC', address: '0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E', decimals: 8, heartbeatSec: 86400, maxStaleSec: 87000 },
  ],
};

/**
 * Builds the canonical binding key for a pending/confirmed FX conversion quote.
 * Tied to chainId, counterparty (recipient/spender), target asset, and USD amount.
 */
export function makeFxQuoteKey(params: {
  chainId: number;
  party: string | undefined;
  assetSymbol: string;
  usdDecimal: string;
}): string {
  return [
    String(params.chainId),
    (params.party ?? '').toLowerCase(),
    params.assetSymbol.toUpperCase(),
    params.usdDecimal.trim(),
  ].join('|');
}

export const AGGREGATOR_V3_ABI = [
  {
    name: 'latestRoundData',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
  },
  {
    name: 'decimals',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
] as const;

export interface ChainlinkReadClient {
  readContract: (args: {
    address: Address;
    abi: typeof AGGREGATOR_V3_ABI;
    functionName: 'latestRoundData';
  }) => Promise<readonly [bigint, bigint, bigint, bigint, bigint]>;
}

export interface FetchChainlinkOptions {
  feeds?: readonly ChainlinkFeedEntry[];
  nowUnixSec?: number;
  maxStaleSec?: number;
}

/** Trim trailing fractional zeros after decimal point ("0.025000" -> "0.025", "50.00" -> "50"). */
export function trimDecimal(s: string): string {
  if (!s.includes('.')) return s;
  const trimmed = s.replace(/\.?0+$/, '');
  return trimmed === '' ? '0' : trimmed;
}

/**
 * Fetches all Chainlink TOKEN/USD feeds for `chainId` using a constant query set.
 * Invalid, incomplete, negative, or stale rounds are omitted rather than throwing.
 */
export async function fetchChainlinkFxQuotes(
  client: ChainlinkReadClient,
  chainId: number,
  options: FetchChainlinkOptions = {},
): Promise<Record<string, FxQuote>> {
  const feeds = options.feeds ?? CHAINLINK_FEEDS[chainId] ?? [];
  const nowSec = options.nowUnixSec ?? Math.floor(Date.now() / 1000);

  const results = await Promise.allSettled(
    feeds.map(async (feed) => {
      const feedMaxStale = options.maxStaleSec ?? feed.maxStaleSec;
      const [roundId, answer, , updatedAt, answeredInRound] = await client.readContract({
        address: feed.address,
        abi: AGGREGATOR_V3_ABI,
        functionName: 'latestRoundData',
      });
      if (answer <= 0n || updatedAt <= 0n || answeredInRound < roundId) {
        return null;
      }
      const updatedNum = Number(updatedAt);
      if (nowSec - updatedNum > feedMaxStale) {
        return null;
      }
      const quote: FxQuote = {
        source: 'chainlink',
        trust_tier: 'VERIFIED_ONCHAIN',
        base_currency: 'USD',
        quote_currency: feed.symbol,
        rate_scaled: answer.toString(10),
        rate_decimals: feed.decimals,
        rate_display: trimDecimal(formatUnits(answer, feed.decimals)),
        feed_address: feed.address,
        round_id: roundId.toString(10),
        updated_at: updatedNum,
        max_stale_sec: feedMaxStale,
        peg_mode: 'DIRECT_FEED',
      };
      return { symbol: feed.symbol, quote };
    }),
  );

  const quotes: Record<string, FxQuote> = {};
  for (const res of results) {
    if (res.status === 'fulfilled' && res.value) {
      quotes[res.value.symbol] = res.value.quote;
    }
  }
  return quotes;
}

export function isQuoteFresh(
  quote: FxQuote,
  nowUnixSec = Math.floor(Date.now() / 1000),
  overrideMaxStaleSec?: number,
): boolean {
  const rate = BigInt(quote.rate_scaled);
  if (rate <= 0n || quote.updated_at <= 0) return false;
  const limit = overrideMaxStaleSec ?? quote.max_stale_sec ?? DEFAULT_FX_MAX_STALE_SEC;
  return nowUnixSec - quote.updated_at <= limit;
}

/**
 * Checks whether a stablecoin's USD feed is within `depegToleranceBps` of 1.00 USD.
 */
export function checkStablecoinPeg(
  quote: FxQuote,
  depegToleranceBps = DEFAULT_DEPEG_TOLERANCE_BPS,
): { ok: boolean; deviationBps: number } {
  const rate = BigInt(quote.rate_scaled);
  if (rate <= 0n) return { ok: false, deviationBps: 10000 };
  const one = 10n ** BigInt(quote.rate_decimals);
  const diff = rate >= one ? rate - one : one - rate;
  const deviationBps = (diff * 10000n) / one;
  return { ok: deviationBps <= BigInt(depegToleranceBps), deviationBps: Number(deviationBps) };
}

/**
 * Parses a positive decimal string into `(scaledInt, scale)` without floating point.
 */
function parseDecimalParts(decimalStr: string): { scaledInt: bigint; scale: number } | null {
  const cleaned = decimalStr.trim().replace(/,/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const [intPart = '0', fracPart = ''] = cleaned.split('.');
  return { scaledInt: BigInt(`${intPart}${fracPart}`), scale: fracPart.length };
}

export type ConvertUsdResult =
  | { ok: true; value: bigint; decimal: string; effectiveQuote: FxQuote }
  | { ok: false; reason: 'INVALID_AMOUNT' | 'INVALID_RATE' | 'DEPEG' };

/**
 * Converts a USD decimal amount into target token base units using fixed-point BigInt math.
 * Always rounds DOWN (truncates toward zero) so the user never sends more than confirmed.
 * For stablecoins (`USDC`, `USDT`, `DAI`), applies the 1:1 peg shortcut after verifying
 * the feed has not depegged beyond `depegToleranceBps`.
 */
export function convertUsdToTokenBaseUnits(
  usdDecimalStr: string,
  targetSymbol: string,
  targetDecimals: number,
  quote: FxQuote,
  options: { depegToleranceBps?: number } = {},
): ConvertUsdResult {
  const parsed = parseDecimalParts(usdDecimalStr);
  if (!parsed || parsed.scaledInt <= 0n) {
    return { ok: false, reason: 'INVALID_AMOUNT' };
  }
  const rate = BigInt(quote.rate_scaled);
  if (rate <= 0n) {
    return { ok: false, reason: 'INVALID_RATE' };
  }

  const upperTarget = targetSymbol.toUpperCase();
  if (STABLECOINS.has(upperTarget)) {
    const peg = checkStablecoinPeg(quote, options.depegToleranceBps ?? DEFAULT_DEPEG_TOLERANCE_BPS);
    if (!peg.ok) {
      return { ok: false, reason: 'DEPEG' };
    }
    const denom = 10n ** BigInt(parsed.scale);
    const value = (parsed.scaledInt * 10n ** BigInt(targetDecimals)) / denom;
    return {
      ok: true,
      value,
      decimal: trimDecimal(formatUnits(value, targetDecimals)),
      effectiveQuote: { ...quote, quote_currency: upperTarget, peg_mode: 'STABLECOIN_1_TO_1' },
    };
  }

  const num = parsed.scaledInt * 10n ** BigInt(quote.rate_decimals) * 10n ** BigInt(targetDecimals);
  const den = rate * 10n ** BigInt(parsed.scale);
  const value = num / den;
  return {
    ok: true,
    value,
    decimal: trimDecimal(formatUnits(value, targetDecimals)),
    effectiveQuote: { ...quote, quote_currency: upperTarget, peg_mode: 'DIRECT_FEED' },
  };
}

export type ConvertToEthResult =
  | { ok: true; value: bigint; decimal: string; effectiveQuote: FxQuote }
  | { ok: false; reason: 'INVALID_AMOUNT' | 'INVALID_RATE' };

/**
 * Converts a token amount (e.g. USDC, USDT, DAI) into ETH (18 decimals) using
 * `<SOURCE>/USD` and `ETH/USD` Chainlink quotes in a single BigInt division,
 * always rounding DOWN (truncating toward zero) so the user never sends more than confirmed.
 */
export function convertTokenToEthBaseUnits(
  sourceDecimalStr: string,
  sourceSymbol: string,
  sourceQuote: FxQuote,
  ethQuote: FxQuote,
): ConvertToEthResult {
  const parsed = parseDecimalParts(sourceDecimalStr);
  if (!parsed || parsed.scaledInt <= 0n) {
    return { ok: false, reason: 'INVALID_AMOUNT' };
  }
  const srcRate = BigInt(sourceQuote.rate_scaled);
  const ethRate = BigInt(ethQuote.rate_scaled);
  if (srcRate <= 0n || ethRate <= 0n) {
    return { ok: false, reason: 'INVALID_RATE' };
  }

  const ETH_DECIMALS = 18;
  const num =
    parsed.scaledInt *
    srcRate *
    10n ** BigInt(ethQuote.rate_decimals) *
    10n ** BigInt(ETH_DECIMALS);
  const den =
    ethRate *
    10n ** BigInt(sourceQuote.rate_decimals) *
    10n ** BigInt(parsed.scale);
  const value = num / den;

  // Derived rate: 1 <SOURCE> in ETH, scaled to 18 decimals
  const rateDecimals = 18;
  const derivedRateScaled =
    (srcRate * 10n ** BigInt(ethQuote.rate_decimals) * 10n ** BigInt(rateDecimals)) /
    (ethRate * 10n ** BigInt(sourceQuote.rate_decimals));

  const effectiveSource =
    sourceQuote.source === 'offchain' || ethQuote.source === 'offchain' ? 'offchain' : 'chainlink';
  const effectiveTier =
    effectiveSource === 'offchain' ? 'OFFCHAIN_QUORUM' : 'VERIFIED_ONCHAIN';

  return {
    ok: true,
    value,
    decimal: trimDecimal(formatUnits(value, ETH_DECIMALS)),
    effectiveQuote: {
      source: effectiveSource,
      trust_tier: effectiveTier,
      base_currency: sourceSymbol.toUpperCase(),
      quote_currency: 'ETH',
      rate_scaled: derivedRateScaled.toString(10),
      rate_decimals: rateDecimals,
      rate_display: trimDecimal(formatUnits(derivedRateScaled, rateDecimals)),
      feed_address: [sourceQuote.feed_address, ethQuote.feed_address].filter(Boolean).join('+'),
      round_id: [sourceQuote.round_id, ethQuote.round_id].filter(Boolean).join('+'),
      updated_at: Math.min(sourceQuote.updated_at, ethQuote.updated_at),
      peg_mode: 'DIRECT_FEED',
    },
  };
}

/**
 * Checks whether a live FX quote has drifted from the user-confirmed quote beyond `maxSlippageBps`.
 */
export function checkQuoteSlippage(
  confirmedQuote: FxQuote,
  liveQuote: FxQuote,
  maxSlippageBps = DEFAULT_FX_MAX_SLIPPAGE_BPS,
): { ok: boolean; diffBps: number } {
  const maxDec = Math.max(confirmedQuote.rate_decimals, liveQuote.rate_decimals);
  const cRate = BigInt(confirmedQuote.rate_scaled) * 10n ** BigInt(maxDec - confirmedQuote.rate_decimals);
  const lRate = BigInt(liveQuote.rate_scaled) * 10n ** BigInt(maxDec - liveQuote.rate_decimals);
  if (cRate <= 0n || lRate <= 0n) return { ok: false, diffBps: 10000 };
  const diff = lRate >= cRate ? lRate - cRate : cRate - lRate;
  const diffBps = (diff * 10000n) / cRate;
  return { ok: diffBps <= BigInt(maxSlippageBps), diffBps: Number(diffBps) };
}

/**
 * Formats the mandatory user confirmation prompt for a currency/token-to-token conversion.
 */
export function formatConversionConfirmation(
  sourceAmount: string,
  targetSymbol: string,
  convertedDecimal: string,
  quote: FxQuote,
): string {
  const ts = new Date(quote.updated_at * 1000).toISOString();
  const srcTag = quote.source === 'offchain' ? '[OFF-CHAIN QUOTE - LOWER TRUST] ' : '';
  const feedInfo = quote.feed_address ? `${quote.source} ${quote.feed_address}` : quote.source;
  const roundInfo = quote.round_id ? `, round ${quote.round_id}` : '';
  const baseCur = quote.base_currency.toUpperCase();
  const rateText =
    quote.peg_mode === 'STABLECOIN_1_TO_1'
      ? `1:1 ${baseCur}/${targetSymbol} (peg check ${quote.rate_display} ${baseCur}/${quote.quote_currency})`
      : baseCur === 'USD'
        ? `${quote.rate_display} USD/${targetSymbol}`
        : `1 ${baseCur} = ${quote.rate_display} ${targetSymbol}`;
  return `${srcTag}I'll convert ${sourceAmount} ${baseCur} to ${convertedDecimal} ${targetSymbol} at rate ${rateText} (${feedInfo}${roundInfo}, updated ${ts}). Confirm?`;
}
