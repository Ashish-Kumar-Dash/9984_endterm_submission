import { describe, expect, it } from 'vitest';
import { ANVIL_CONFIG, SEPOLIA_CONFIG } from '../../config/src/networks.ts';
import { tokenChoices } from '../../settings/src/tokens.ts';
import {
  DeterministicResolver,
  HandleTable,
  BUNDLED_TOKEN_REGISTRY,
  type IntentIR,
  type SanitizedIntake,
} from '../src/index.ts';
import { compileAndBuildAction } from '../../builder/src/builder.ts';
import { decodeFunctionData, parseAbi, type Address, type Hex } from 'viem';

const ERC20_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
]);

describe('Supported ERC-20 Tokens Suite (Anvil & Sepolia)', () => {
  const TOKENS = [
    { symbol: 'USDC', decimals: 6, anvilAddr: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0' as Address, sepoliaAddr: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' as Address },
    { symbol: 'WETH', decimals: 18, anvilAddr: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9' as Address, sepoliaAddr: '0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9' as Address },
    { symbol: 'USDT', decimals: 6, anvilAddr: '0x0165878A594ca255338adfa4d48449f69242Eb8F' as Address, sepoliaAddr: '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0' as Address },
    { symbol: 'DAI', decimals: 18, anvilAddr: '0xa513E6E4b8f2a923D98304ec87F64353C4D5C853' as Address, sepoliaAddr: '0x68194a729C2450ad26072b3D33ADaCbcef39D574' as Address },
    { symbol: 'LINK', decimals: 18, anvilAddr: '0x2279B7a0A67E3424514797733643AB599749223a' as Address, sepoliaAddr: '0x779877A7B0D9E8603169DdbD7836e478b4624789' as Address },
    { symbol: 'UNI', decimals: 18, anvilAddr: '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318' as Address, sepoliaAddr: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984' as Address },
  ] as const;

  const BOB: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const SENDER: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const ZERO_BYTES32: Hex = '0x0000000000000000000000000000000000000000000000000000000000000000';

  function makeMockIntake(text: string, amount: string, symbol: string): SanitizedIntake {
    return {
      version: 'I1.v2',
      request_id: 'req-test',
      turn: 1,
      text,
      handles: [
        {
          id: '$amt_1',
          kind: 'AMOUNT',
          raw: `${amount} ${symbol}`,
          decimal: amount,
          unit: symbol,
          label: 'USER',
        },
        {
          id: '$contact_1',
          kind: 'CONTACT',
          contact_id: 'c_bob',
          display_label: 'Bob',
          label: 'ADDRESS_BOOK_FROM_EXTERNAL',
        },
      ],
      flags: [],
      pending_questions: [],
    };
  }

  describe('Registry Consistency across Config & Resolver', () => {
    it('contains all 6 tokens in ANVIL_CONFIG.registryTokens with correct metadata', () => {
      for (const t of TOKENS) {
        const meta = ANVIL_CONFIG.registryTokens[t.symbol];
        expect(meta).toBeDefined();
        expect(meta?.address.toLowerCase()).toBe(t.anvilAddr.toLowerCase());
        expect(meta?.decimals).toBe(t.decimals);
        expect(meta?.symbol).toBe(t.symbol);
      }
    });

    it('contains all 6 tokens in SEPOLIA_CONFIG.registryTokens with correct metadata', () => {
      for (const t of TOKENS) {
        const meta = SEPOLIA_CONFIG.registryTokens[t.symbol];
        expect(meta).toBeDefined();
        expect(meta?.address.toLowerCase()).toBe(t.sepoliaAddr.toLowerCase());
        expect(meta?.decimals).toBe(t.decimals);
        expect(meta?.symbol).toBe(t.symbol);
      }
    });

    it('has bundled token entries for each token on both Anvil (31337) and Sepolia (11155111)', () => {
      for (const t of TOKENS) {
        const anvilEntry = BUNDLED_TOKEN_REGISTRY.find(
          (e) => e.chainId === 31337 && e.symbol === t.symbol
        );
        expect(anvilEntry).toBeDefined();
        expect(anvilEntry?.address.toLowerCase()).toBe(t.anvilAddr.toLowerCase());
        expect(anvilEntry?.decimals).toBe(t.decimals);

        const sepoliaEntry = BUNDLED_TOKEN_REGISTRY.find(
          (e) => e.chainId === 11155111 && e.symbol === t.symbol
        );
        expect(sepoliaEntry).toBeDefined();
        expect(sepoliaEntry?.address.toLowerCase()).toBe(t.sepoliaAddr.toLowerCase());
        expect(sepoliaEntry?.decimals).toBe(t.decimals);
      }
    });

    it('includes default limits for all 6 tokens in settings', () => {
      const choices = tokenChoices(ANVIL_CONFIG);
      for (const t of TOKENS) {
        const choice = choices.find((c) => c.symbol === t.symbol);
        expect(choice).toBeDefined();
        expect(choice?.decimals).toBe(t.decimals);
        expect(Number(choice?.default_per_tx)).toBeGreaterThan(0);
        expect(Number(choice?.default_daily)).toBeGreaterThan(0);
      }
    });
  });

  describe('DeterministicResolver resolution on Anvil (chainId: 31337)', () => {
    for (const t of TOKENS) {
      it(`resolves ${t.symbol} transfer correctly on Anvil`, () => {
        const intake = makeMockIntake(`Send 5 ${t.symbol} to Bob`, '5', t.symbol);
        const table = new HandleTable();
        table.ingestIntake(intake);

        const resolver = new DeterministicResolver({
          configuredChain: 'anvil',
          addressBook: [{ contact_id: 'c_bob', label: 'Bob', address: BOB }],
        });

        const intent: IntentIR = {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: t.symbol },
            amount: { kind: 'handle', value: '$amt_1' },
          },
          ambiguity_flags: [],
        };

        const resolved = resolver.resolve(intent, intake, table);
        expect(resolved.status).toBe('RESOLVED');
        expect(resolved.slots.recipient?.value.toLowerCase()).toBe(BOB.toLowerCase());
        expect(resolved.slots.asset?.contractAddress?.toLowerCase()).toBe(t.anvilAddr.toLowerCase());
        expect(resolved.slots.asset?.symbol).toBe(t.symbol);
        expect(resolved.slots.asset?.decimals).toBe(t.decimals);
      });
    }
  });

  describe('DeterministicResolver resolution on Sepolia (chainId: 11155111)', () => {
    for (const t of TOKENS) {
      it(`resolves ${t.symbol} transfer correctly on Sepolia`, () => {
        const intake = makeMockIntake(`Send 10 ${t.symbol} to Bob`, '10', t.symbol);
        const table = new HandleTable();
        table.ingestIntake(intake);

        const resolver = new DeterministicResolver({
          configuredChain: 'sepolia',
          addressBook: [{ contact_id: 'c_bob', label: 'Bob', address: BOB }],
        });

        const intent: IntentIR = {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: t.symbol },
            amount: { kind: 'handle', value: '$amt_1' },
          },
          ambiguity_flags: [],
        };

        const resolved = resolver.resolve(intent, intake, table);
        expect(resolved.status).toBe('RESOLVED');
        expect(resolved.slots.recipient?.value.toLowerCase()).toBe(BOB.toLowerCase());
        expect(resolved.slots.asset?.contractAddress?.toLowerCase()).toBe(t.sepoliaAddr.toLowerCase());
        expect(resolved.slots.asset?.symbol).toBe(t.symbol);
        expect(resolved.slots.asset?.decimals).toBe(t.decimals);
      });
    }
  });

  describe('Builder Execution Payload Generation for all tokens', () => {
    for (const t of TOKENS) {
      it(`builds valid ERC-20 transfer calldata for ${t.symbol}`, () => {
        const expectedBaseUnits = t.decimals === 6 ? 2500000n : 2500000000000000000n;

        const built = compileAndBuildAction({
          action: 'TRANSFER_ERC20',
          user: SENDER,
          tokenAddress: t.anvilAddr,
          recipientOrSpender: BOB,
          amountBaseUnits: expectedBaseUnits,
          ethGasBudgetWei: 0n,
          expectedUserCodeHash: ZERO_BYTES32,
          assertionContractAddress: ANVIL_CONFIG.outcomeAssertionsAddress,
          registryTokens: Object.values(ANVIL_CONFIG.registryTokens).map(
            (x: { address: Address }) => x.address
          ),
          knownSpenders: [],
          atomicSupported: false,
        });

        expect(built.calls.length).toBe(1);
        const call = built.calls[0]!;
        expect(call.to.toLowerCase()).toBe(t.anvilAddr.toLowerCase());
        expect(call.data.startsWith('0xa9059cbb')).toBe(true);

        const decoded = decodeFunctionData({
          abi: ERC20_ABI,
          data: call.data,
        });

        expect(decoded.functionName).toBe('transfer');
        expect(decoded.args[0].toLowerCase()).toBe(BOB.toLowerCase());
        expect(decoded.args[1]).toBe(expectedBaseUnits);
      });
    }
  });

  describe('ENS resolution in DeterministicResolver (Task #1)', () => {
    it('resolves alice.eth to Alice address via ensRegistry', () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-ens',
        turn: 1,
        text: 'Send 0.05 ETH to alice.eth',
        handles: [
          {
            id: '$amt_1',
            kind: 'AMOUNT',
            raw: '0.05 ETH',
            decimal: '0.05',
            unit: 'ETH',
            label: 'USER',
          },
          {
            id: '$ens_1',
            kind: 'ENS',
            value: 'alice.eth',
            pasted: false,
            label: 'USER',
          },
        ],
        flags: [],
        pending_questions: [],
      };
      const table = new HandleTable();
      table.ingestIntake(intake);

      const resolver = new DeterministicResolver({
        configuredChain: 'anvil',
        ensRegistry: { 'alice.eth': BOB },
      });

      const intent: IntentIR = {
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: '$ens_1' },
          asset: { kind: 'symbol', value: 'ETH' },
          amount: { kind: 'handle', value: '$amt_1' },
        },
        ambiguity_flags: [],
      };

      const resolved = resolver.resolve(intent, intake, table);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.slots.recipient?.value.toLowerCase()).toBe(BOB.toLowerCase());
    });
  });
});
