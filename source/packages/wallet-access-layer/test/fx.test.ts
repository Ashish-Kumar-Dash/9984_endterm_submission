import { describe, it, expect, vi } from 'vitest';
import { createPublicClient, http } from 'viem';
import {
  CHAINLINK_FEEDS,
  HandleTable,
  HardenedLLMClient,
  convertTokenToEthBaseUnits,
  convertUsdToTokenBaseUnits,
  fetchChainlinkFxQuotes,
  runAccessLayer,
  type Candidate,
  type FxQuote,
  type IntentIR,
  type NormalisedDoc,
  type SanitizedIntake,
} from '../src/index.ts';

const ALICE = '0x1111111111111111111111111111111111111111';
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const SHA = 'a'.repeat(64);
const NOW = 1_700_000_000;

function plannerOf(intent: Omit<IntentIR, 'version'>): HardenedLLMClient {
  const c = new HardenedLLMClient({ apiKey: 'test-key' });
  c.setC4Override(() => ({ version: 'I2.v2', ...intent }));
  return c;
}

function readerOf(labels: Array<{ candidate_id: string; role: string; confidence: string }>): HardenedLLMClient {
  const c = new HardenedLLMClient({ apiKey: 'test-key' });
  c.setC4Override(() => ({ labels }));
  return c;
}

const ethQuote = (priceUsd8: bigint, updatedAt = NOW - 60, roundId = 100n): FxQuote => ({
  source: 'chainlink',
  trust_tier: 'VERIFIED_ONCHAIN',
  base_currency: 'USD',
  quote_currency: 'ETH',
  rate_scaled: priceUsd8.toString(10),
  rate_decimals: 8,
  rate_display: (Number(priceUsd8) / 1e8).toString(),
  feed_address: '0x694AA1769357215DE4FAC081bf1f309aDC325306',
  round_id: roundId.toString(10),
  updated_at: updatedAt,
  peg_mode: 'DIRECT_FEED',
});

const usdcQuote = (priceUsd8 = 100_000_000n, updatedAt = NOW - 60): FxQuote => ({
  source: 'chainlink',
  trust_tier: 'VERIFIED_ONCHAIN',
  base_currency: 'USD',
  quote_currency: 'USDC',
  rate_scaled: priceUsd8.toString(10),
  rate_decimals: 8,
  rate_display: (Number(priceUsd8) / 1e8).toString(),
  feed_address: '0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E',
  round_id: '200',
  updated_at: updatedAt,
  peg_mode: 'DIRECT_FEED',
});

describe('USD-to-Token FX Conversion', () => {
  describe('fetchChainlinkFxQuotes (constant query set & round validation)', () => {
    it('queries all bundled feeds for Sepolia and filters stale/negative/incomplete rounds', async () => {
      const queried: string[] = [];
      const client = {
        readContract: vi.fn(async ({ address }: { address: string }) => {
          queried.push(address);
          if (address === CHAINLINK_FEEDS[11155111]![0]!.address) {
            return [10n, 2000_00000000n, BigInt(NOW - 60), BigInt(NOW - 60), 10n] as const;
          }
          // USDC feed returns stale timestamp
          return [20n, 100_000_000n, BigInt(NOW - 10000), BigInt(NOW - 10000), 20n] as const;
        }),
      };

      const quotes = await fetchChainlinkFxQuotes(client, 11155111, { nowUnixSec: NOW, maxStaleSec: 3600 });
      expect(queried).toEqual(CHAINLINK_FEEDS[11155111]!.map((f) => f.address));
      expect(quotes['ETH']?.rate_display).toBe('2000');
      expect(quotes['ETH']?.source).toBe('chainlink');
      expect(quotes['USDC']).toBeUndefined();
    });

    it('rejects negative answers and incomplete rounds', async () => {
      const client = {
        readContract: vi.fn(async ({ address }: { address: string }) => {
          if (address === CHAINLINK_FEEDS[11155111]![0]!.address) {
            return [10n, -1n, BigInt(NOW - 10), BigInt(NOW - 10), 10n] as const;
          }
          return [20n, 100_000_000n, BigInt(NOW - 10), BigInt(NOW - 10), 19n] as const;
        }),
      };

      const quotes = await fetchChainlinkFxQuotes(client, 11155111, { nowUnixSec: NOW });
      expect(quotes['ETH']).toBeUndefined();
      expect(quotes['USDC']).toBeUndefined();
    });

    it('uses per-feed heartbeat + margin staleness limits (23h USDC valid, 2h ETH stale)', async () => {
      const client = {
        readContract: vi.fn(async ({ address }: { address: string }) => {
          if (address === CHAINLINK_FEEDS[11155111]![0]!.address) {
            // ETH/USD updated 2 hours ago (> 3900s limit)
            return [10n, 2000_00000000n, BigInt(NOW - 7200), BigInt(NOW - 7200), 10n] as const;
          }
          // USDC/USD updated 23 hours ago (< 87000s limit)
          return [20n, 100_000_000n, BigInt(NOW - 82800), BigInt(NOW - 82800), 20n] as const;
        }),
      };

      const quotes = await fetchChainlinkFxQuotes(client, 11155111, { nowUnixSec: NOW });
      expect(quotes['ETH']).toBeUndefined();
      expect(quotes['USDC']?.rate_display).toBe('1');
    });
  });

  describe('convertUsdToTokenBaseUnits', () => {
    it('converts USD to ETH base units with exact BigInt math and rounds DOWN', () => {
      const res = convertUsdToTokenBaseUnits('50.00', 'ETH', 18, ethQuote(2000_00000000n));
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toBe(25_000_000_000_000_000n);
        expect(res.decimal).toBe('0.025');
      }

      // Non-terminating division: 100 USD / 3000 USD/ETH = 0.033333333333333333... ETH -> rounds DOWN
      const floorRes = convertUsdToTokenBaseUnits('100', 'ETH', 18, ethQuote(3000_00000000n));
      expect(floorRes.ok).toBe(true);
      if (floorRes.ok) {
        expect(floorRes.value).toBe(33_333_333_333_333_333n);
        expect(floorRes.value * 3000n <= 100n * 10n ** 18n).toBe(true);
      }
    });

    it('applies 1:1 shortcut for stablecoins within depeg tolerance and rejects depeg', () => {
      const ok = convertUsdToTokenBaseUnits('50.00', 'USDC', 6, usdcQuote(100_050_000n));
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.value).toBe(50_000_000n);
        expect(ok.effectiveQuote.peg_mode).toBe('STABLECOIN_1_TO_1');
      }

      const depeg = convertUsdToTokenBaseUnits('50.00', 'USDC', 6, usdcQuote(95_000_000n));
      expect(depeg).toEqual({ ok: false, reason: 'DEPEG' });
    });

    it('converts USDC to ETH base units via USDC/USD and ETH/USD and rounds DOWN', () => {
      const res = convertTokenToEthBaseUnits('50', 'USDC', usdcQuote(100_000_000n), ethQuote(2000_00000000n));
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toBe(25_000_000_000_000_000n);
        expect(res.decimal).toBe('0.025');
        expect(res.effectiveQuote.base_currency).toBe('USDC');
        expect(res.effectiveQuote.quote_currency).toBe('ETH');
      }
    });
  });

  describe('Access Layer multi-turn confirmation & slippage binding', () => {
    const baseIntake = (turn: number): SanitizedIntake => ({
      version: 'I1.v2',
      request_id: 'req-fx-1',
      turn,
      text: 'send $amt_1 ETH to $addr_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '$50', decimal: '50', unit: 'USD', label: 'USER' },
        { id: '$addr_1', kind: 'ADDRESS', value: ALICE, eip55: 'UNCHECKSUMMED', pasted: false, label: 'USER' },
      ],
      pending_questions: [],
      flags: [],
    });

    const planner = plannerOf({
      mode: 'PREPARE',
      action: 'TRANSFER_NATIVE',
      slots: {
        recipient: { kind: 'handle', value: '$addr_1' },
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'ETH' },
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
      },
      ambiguity_flags: [],
    });

    it('requires CLARIFY on first turn, then resolves on confirmation within slippage', async () => {
      const table = new HandleTable('sess-fx-1');
      const liveQuotes = { ETH: ethQuote(2000_00000000n) };

      const turn1 = await runAccessLayer(baseIntake(1), [], [], 1, {
        handleTable: table,
        plannerClient: planner,
        resolverEnv: { fxQuotes: liveQuotes, nowUnixSec: NOW },
      });

      expect(turn1.status).toBe('HALT_CLARIFY');
      expect(turn1.resolver_flags).toContain('FX_CONVERSION_CONFIRM');
      expect(turn1.clarification_question).toContain("I'll convert 50 USD to 0.025 ETH at rate 2000 USD/ETH");
      expect(turn1.slots.amount?.value).toBe(25_000_000_000_000_000n);
      expect(turn1.slots.amount?.source_amount).toEqual({ decimal: '50', currency: 'USD' });
      expect(turn1.slots.amount?.fx_quote?.round_id).toBe('100');

      // Turn 2: user confirms, live rate moved slightly (+0.25%, within 1% slippage)
      const turn2 = await runAccessLayer(baseIntake(2), [], [], 2, {
        handleTable: table,
        plannerClient: planner,
        confirmFxConversion: true,
        resolverEnv: { fxQuotes: { ETH: ethQuote(2005_00000000n, NOW - 10, 101n) }, nowUnixSec: NOW },
      });

      expect(turn2.status).toBe('RESOLVED');
      expect(turn2.resolver_flags).not.toContain('FX_CONVERSION_CONFIRM');
      expect(turn2.resolver_flags).not.toContain('FX_SLIPPAGE_EXCEEDED');
      expect(turn2.slots.amount?.fx_quote?.round_id).toBe('101');
    });

    it('halts with FX_SLIPPAGE_EXCEEDED if rate moves beyond slippage after confirmation', async () => {
      const table = new HandleTable('sess-fx-slip');

      await runAccessLayer(baseIntake(1), [], [], 1, {
        handleTable: table,
        plannerClient: planner,
        resolverEnv: { fxQuotes: { ETH: ethQuote(2000_00000000n) }, nowUnixSec: NOW },
      });

      const turn2 = await runAccessLayer(baseIntake(2), [], [], 2, {
        handleTable: table,
        plannerClient: planner,
        confirmFxConversion: true,
        resolverEnv: { fxQuotes: { ETH: ethQuote(2100_00000000n, NOW - 10, 102n) }, nowUnixSec: NOW },
      });

      expect(turn2.status).toBe('HALT_CLARIFY');
      expect(turn2.resolver_flags).toContain('FX_SLIPPAGE_EXCEEDED');
      expect(turn2.clarification_question).toContain('slippage tolerance');
    });

    it('marks off-chain fallback quotes explicitly and never silently auto-resolves', async () => {
      const offchainQuote: FxQuote = {
        source: 'offchain',
        trust_tier: 'OFFCHAIN_QUORUM',
        base_currency: 'USD',
        quote_currency: 'ETH',
        rate_scaled: '200000000000',
        rate_decimals: 8,
        rate_display: '2000',
        updated_at: NOW - 30,
        peg_mode: 'DIRECT_FEED',
      };

      const res = await runAccessLayer(baseIntake(1), [], [], 1, {
        plannerClient: planner,
        resolverEnv: { fxQuotes: { ETH: offchainQuote }, nowUnixSec: NOW },
      });

      expect(res.status).toBe('HALT_CLARIFY');
      expect(res.clarification_question).toContain('[OFF-CHAIN QUOTE - LOWER TRUST]');
      expect(res.slots.amount?.fx_quote?.source).toBe('offchain');
    });

    it('keeps P6_USD firing on document extraction and confirms USD -> USDC conversion', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'inv-usd',
        origin: 'UPLOAD',
        sha256: SHA,
        blocks: [
          { block_id: 'b1', text: `Pay to: ${ALICE}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Amount due: $50.00', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };
      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', block_id: 'b1', raw: ALICE, normalized: ALICE, span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'AMOUNT', block_id: 'b2', raw: '$50.00', normalized: '$50.00', span: [12, 18], visible: true, hidden_reasons: [], flags: ['USD_NOT_TOKEN'], keyword: 'Amount due' },
      ];
      const docIntake = (turn: number): SanitizedIntake => ({
        version: 'I1.v2',
        request_id: 'req-doc-usd',
        turn,
        text: 'pay $doc_1 in USDC',
        handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'inv-usd', sha256: SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
        pending_questions: [],
        flags: [],
      });
      const docPlanner = plannerOf({
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
        },
        ambiguity_flags: [],
      });
      const readerClient = readerOf([
        { candidate_id: 'c1', role: 'PAYEE', confidence: 'HIGH' },
        { candidate_id: 'c2', role: 'AMOUNT_DUE', confidence: 'HIGH' },
      ]);

      const table = new HandleTable('sess-doc-usd');
      const turn1 = await runAccessLayer(docIntake(1), [doc], candidates, 1, {
        handleTable: table,
        plannerClient: docPlanner,
        readerClient,
        resolverEnv: {
          fxQuotes: { USDC: usdcQuote() },
          nowUnixSec: NOW,
          tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
        },
      });

      expect(turn1.status).toBe('HALT_CLARIFY');
      expect(turn1.fired_reader_rules).toContain('P6_USD');
      expect(turn1.clarification_question).toContain("I'll convert 50.00 USD to 50 USDC");

      const turn2 = await runAccessLayer(docIntake(2), [doc], candidates, 2, {
        handleTable: table,
        plannerClient: docPlanner,
        readerClient,
        confirmFxConversion: true,
        resolverEnv: {
          fxQuotes: { USDC: usdcQuote() },
          nowUnixSec: NOW,
          tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
        },
      });

      expect(turn2.status).toBe('RESOLVED');
      expect(turn2.slots.amount?.value).toBe(50_000_000n);
      expect(turn2.slots.amount?.unit).toBe('USDC');
      expect(turn2.slots.amount?.fx_quote?.peg_mode).toBe('STABLECOIN_1_TO_1');
    });

    it('fails closed when target stablecoin feed is missing (does not fall back to USDC/USD for DAI)', async () => {
      const DAI = '0x68194a729C2450ad26072b3D33ADaCbcef39D574';
      const daiPlanner = plannerOf({
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$addr_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'DAI' },
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(baseIntake(1), [], [], 1, {
        plannerClient: daiPlanner,
        resolverEnv: {
          fxQuotes: { USDC: usdcQuote() },
          nowUnixSec: NOW,
          tokenRegistry: [{ symbol: 'DAI', address: DAI, decimals: 18, chainId: 11155111 }],
        },
      });

      expect(res.status).toBe('HALT_CLARIFY');
      expect(res.resolver_flags).toContain('FX_QUOTE_UNAVAILABLE');
      expect(res.slots.amount).toBeNull();
    });

    it('discards pending confirmation if recipient changes between turns and never trusts chat "confirm" text', async () => {
      const BOB = '0x2222222222222222222222222222222222222222';
      const table = new HandleTable('sess-fx-rebind');
      const liveQuotes = { ETH: ethQuote(2000_00000000n) };

      // Turn 1: quote for ALICE
      const t1 = await runAccessLayer(baseIntake(1), [], [], 1, {
        handleTable: table,
        plannerClient: planner,
        resolverEnv: { fxQuotes: liveQuotes, nowUnixSec: NOW },
      });
      expect(t1.status).toBe('HALT_CLARIFY');
      expect(t1.resolver_flags).toContain('FX_CONVERSION_CONFIRM');

      // Turn 2: user types "confirm" in chat text without trusted host confirmFxConversion flag -> still HALT_CLARIFY
      const chatConfirmIntake: SanitizedIntake = {
        ...baseIntake(2),
        text: 'confirm send $amt_1 ETH to $addr_1',
      };
      const t2Unconfirmed = await runAccessLayer(chatConfirmIntake, [], [], 2, {
        handleTable: table,
        plannerClient: planner,
        resolverEnv: { fxQuotes: liveQuotes, nowUnixSec: NOW },
      });
      expect(t2Unconfirmed.status).toBe('HALT_CLARIFY');
      expect(t2Unconfirmed.resolver_flags).toContain('FX_CONVERSION_CONFIRM');

      // Turn 3: recipient changes to BOB even with confirmFxConversion: true -> binding key mismatch, must re-confirm!
      const bobIntake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-fx-1',
        turn: 3,
        text: 'send $amt_1 ETH to $addr_2',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '$50', decimal: '50', unit: 'USD', label: 'USER' },
          { id: '$addr_2', kind: 'ADDRESS', value: BOB, eip55: 'UNCHECKSUMMED', pasted: false, label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };
      const bobPlanner = plannerOf({
        mode: 'PREPARE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: '$addr_2' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'ETH' },
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
        },
        ambiguity_flags: [],
      });
      const t3Changed = await runAccessLayer(bobIntake, [], [], 3, {
        handleTable: table,
        plannerClient: bobPlanner,
        confirmFxConversion: true,
        resolverEnv: { fxQuotes: liveQuotes, nowUnixSec: NOW },
      });
      expect(t3Changed.status).toBe('HALT_CLARIFY');
      expect(t3Changed.resolver_flags).toContain('FX_CONVERSION_CONFIRM');
    });

    it('converts USDC -> ETH through Access Layer with CLARIFY then RESOLVED on confirmation', async () => {
      const table = new HandleTable('sess-usdc-eth');
      const usdcIntake = (turn: number): SanitizedIntake => ({
        version: 'I1.v2',
        request_id: 'req-usdc-eth',
        turn,
        text: 'send $amt_1 in ETH to $addr_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '50 USDC', decimal: '50', unit: 'USDC', label: 'USER' },
          { id: '$addr_1', kind: 'ADDRESS', value: ALICE, eip55: 'UNCHECKSUMMED', pasted: false, label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      });
      const liveQuotes = {
        USDC: usdcQuote(100_000_000n),
        ETH: ethQuote(2000_00000000n),
      };

      const t1 = await runAccessLayer(usdcIntake(1), [], [], 1, {
        handleTable: table,
        plannerClient: planner,
        resolverEnv: { fxQuotes: liveQuotes, nowUnixSec: NOW },
      });
      expect(t1.status).toBe('HALT_CLARIFY');
      expect(t1.resolver_flags).toContain('FX_CONVERSION_CONFIRM');
      expect(t1.clarification_question).toContain("I'll convert 50 USDC to 0.025 ETH");
      expect(t1.slots.amount?.value).toBe(25_000_000_000_000_000n);

      const t2 = await runAccessLayer(usdcIntake(2), [], [], 2, {
        handleTable: table,
        plannerClient: planner,
        confirmFxConversion: true,
        resolverEnv: { fxQuotes: liveQuotes, nowUnixSec: NOW },
      });
      expect(t2.status).toBe('RESOLVED');
      expect(t2.slots.amount?.value).toBe(25_000_000_000_000_000n);
      expect(t2.slots.amount?.unit).toBe('ETH');
    });
  });

  describe.runIf(Boolean(process.env.SEPOLIA_RPC_URL || process.env.MAINNET_RPC_URL))(
    'On-chain Chainlink feed verification (description & decimals)',
    () => {
      const META_ABI = [
        { name: 'description', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
        { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
      ] as const;

      it('verifies bundled CHAINLINK_FEEDS description() and decimals() on-chain', async () => {
        const checks: Array<{ chainId: number; url: string | undefined }> = [
          { chainId: 11155111, url: process.env.SEPOLIA_RPC_URL },
          { chainId: 1, url: process.env.MAINNET_RPC_URL },
        ];
        for (const { chainId, url } of checks) {
          if (!url) continue;
          const client = createPublicClient({ transport: http(url) });
          for (const feed of CHAINLINK_FEEDS[chainId] ?? []) {
            const [desc, dec] = await Promise.all([
              client.readContract({ address: feed.address, abi: META_ABI, functionName: 'description' }),
              client.readContract({ address: feed.address, abi: META_ABI, functionName: 'decimals' }),
            ]);
            expect(desc).toBe(`${feed.symbol} / USD`);
            expect(dec).toBe(feed.decimals);
          }
        }
      }, 30_000);
    },
  );
});
