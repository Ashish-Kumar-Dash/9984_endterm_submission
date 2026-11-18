import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther, type Hex, getAddress } from 'viem';
import { ADDR, UnsignedPayload } from '@acl/interfaces';
import {
  AuditLog,
  Orchestrator,
  createRegistry,
  createStubs,
  type Components,
  type Settings,
  type StubWorld,
} from '../src/index.ts';
import { compileAndBuildBatch } from '@acl/builder';
import { compileBatchAssertionSpec } from '@acl/assertions';
import type { SignerAdapter, SignOutcome } from '@acl/signer';
import { DeterministicResolver, HandleTable, IntentIR, SanitizedIntake } from '@acl/wallet-access-layer';
import { matchingDelegationScope } from '../src/permissions.ts';

const KEY = 'ab'.repeat(32);
const ALICE = ADDR.alice;
const BOB = ADDR.vendor;

const BOOK: StubWorld['addressBook'] = [
  { contact_id: 'alice', label: 'Alice', address: ALICE },
  { contact_id: 'bob', label: 'Bob', address: BOB },
];

const SETTINGS: Settings = {
  from: ADDR.user,
  chain_id: 31337,
  limits: [
    {
      token: 'ETH',
      per_tx: parseEther('1').toString(),
      daily_remaining: parseEther('1').toString(),
      hard_cap: parseEther('10').toString(),
      approve_max: parseEther('1').toString(),
    },
  ],
  path: 'PER_ACTION',
  act_mode: false,
  within_delegation_scope: null,
};

const WORLD: StubWorld = { chain_id: 31337, addressBook: BOOK, pastCounterparties: [ALICE, BOB] };

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Orchestrator Batch / Multi-Transaction Pipeline', () => {
  it('processes a multi-transaction batch command end-to-end to PROPOSED state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'batch-orch-'));
    dirs.push(dir);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
    logs.push(log);

    const stubs = createStubs(WORLD);

    // Custom understand component that outputs a BATCH intent with 2 transfers
    const understand: Components['understand'] = async (intake, ctx) => {
      const intent = {
        version: 'I2.v2' as const,
        _slot_verification: 'batch: send 0.05 ETH to Alice and 0.02 ETH to Bob',
        mode: 'PREPARE' as const,
        action: 'BATCH' as const,
        slots: {
          recipient: null,
          amount: null,
          asset: null,
          chain: 'sepolia',
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
          batch: [
            {
              action: 'TRANSFER_NATIVE' as const,
              recipient: { kind: 'handle' as const, value: '$contact_1' },
              amount: { kind: 'handle' as const, value: '$amt_1' },
              asset: { kind: 'symbol' as const, value: 'ETH' },
              spender: null,
            },
            {
              action: 'TRANSFER_NATIVE' as const,
              recipient: { kind: 'handle' as const, value: '$contact_2' },
              amount: { kind: 'handle' as const, value: '$amt_2' },
              asset: { kind: 'symbol' as const, value: 'ETH' },
              spender: null,
            },
          ],
        },
        ambiguity_flags: [],
        clarification_question: null,
      };

      const resolved = {
        request_id: intake.request_id,
        turn: intake.turn,
        mode: 'PREPARE' as const,
        action: 'BATCH' as const,
        slots: {
          recipient: { value: ALICE, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, corroboration: [] },
          amount: { value: parseEther('0.07'), decimal: '0.07', unit: 'ETH', provenance: 'USER' as const, selected_by: null, pasted: false, corroboration: [] },
          asset: { symbol: 'ETH', decimals: 18, provenance: 'USER' as const },
          chain: { chainId: 31337, name: 'anvil' },
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
          batch: [
            {
              action: 'TRANSFER_NATIVE' as const,
              recipient: { value: ALICE, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, corroboration: [] },
              amount: { value: parseEther('0.05'), decimal: '0.05', unit: 'ETH', provenance: 'USER' as const, selected_by: null, pasted: false, corroboration: [] },
              asset: { symbol: 'ETH', decimals: 18, provenance: 'USER' as const },
              spender: null,
            },
            {
              action: 'TRANSFER_NATIVE' as const,
              recipient: { value: BOB, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, corroboration: [] },
              amount: { value: parseEther('0.02'), decimal: '0.02', unit: 'ETH', provenance: 'USER' as const, selected_by: null, pasted: false, corroboration: [] },
              asset: { symbol: 'ETH', decimals: 18, provenance: 'USER' as const },
              spender: null,
            },
          ],
        },
        fired_reader_rules: [],
        resolver_flags: [],
        status: 'RESOLVED' as const,
        clarification_question: null,
        block_reason: null,
      };

      return { intent, resolved };
    };

    // Real batch builder component
    const builder: Components['builder'] = (resolved, ctx) => {
      const built = compileAndBuildBatch({
        user: getAddress(ctx.from),
        assertionContractAddress: getAddress(ctx.assertion_contract ?? '0x0000000000000000000000000000000000000000'),
        registryTokens: ctx.registry_tokens.map(getAddress),
        knownSpenders: ctx.known_spenders.map(getAddress),
        atomicSupported: ctx.atomic_supported && ctx.assertion_contract !== null,
        expectedUserCodeHash: ctx.expected_user_code_hash,
        ethGasBudgetWei: ctx.eth_gas_budget_wei,
        items: [
          {
            action: 'TRANSFER_NATIVE',
            tokenAddress: '0x0000000000000000000000000000000000000000',
            recipientOrSpender: getAddress(ALICE),
            amountBaseUnits: parseEther('0.05'),
          },
          {
            action: 'TRANSFER_NATIVE',
            tokenAddress: '0x0000000000000000000000000000000000000000',
            recipientOrSpender: getAddress(BOB),
            amountBaseUnits: parseEther('0.02'),
          },
        ],
      });

      return UnsignedPayload.parse({
        kind: 'BATCH',
        chain_id: ctx.chain_id,
        from: getAddress(ctx.from),
        calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })),
        atomic_required: true,
      });
    };

    const assertions: Components['assertions'] = (resolved, ctx) => {
      if (!ctx.atomic_supported || !ctx.assertion_contract) return null;
      return compileBatchAssertionSpec([
        {
          taskKind: 'TRANSFER',
          user: getAddress(ctx.from),
          token: '0x0000000000000000000000000000000000000000',
          recipientOrSpender: getAddress(ALICE),
          amount: parseEther('0.05').toString(),
          ethGasBudget: ctx.eth_gas_budget_wei.toString(),
          expectedCodeHash: ctx.expected_user_code_hash,
          registryTokens: ctx.registry_tokens.map(getAddress),
          knownSpenders: ctx.known_spenders.map(getAddress),
        },
        {
          taskKind: 'TRANSFER',
          user: getAddress(ctx.from),
          token: '0x0000000000000000000000000000000000000000',
          recipientOrSpender: getAddress(BOB),
          amount: parseEther('0.02').toString(),
          ethGasBudget: ctx.eth_gas_budget_wei.toString(),
          expectedCodeHash: ctx.expected_user_code_hash,
          registryTokens: ctx.registry_tokens.map(getAddress),
          knownSpenders: ctx.known_spenders.map(getAddress),
        },
      ]);
    };

    const registry = createRegistry(
      { sanitizer: 'stub', understand: 'real', assertions: 'real', builder: 'real', verifier: 'stub', postVerify: 'stub' },
      stubs,
      { understand, builder, assertions }
    );

    const orchestrator = new Orchestrator({
      registry,
      log,
      settings: {
        ...SETTINGS,
        assertion_contract: '0x8888888888888888888888888888888888888888',
        atomic_supported: true,
      },
    });

    const res = await orchestrator.submit({
      request_id: 'batch-req-1',
      turn: 1,
      text: 'Send 0.05 ETH to Alice and 0.02 ETH to Bob',
    });

    expect(res.state).toBe('VERIFIED');
    const stored = res.flow.storedPayload();
    expect(stored).toBeDefined();
    expect(stored?.kind).toBe('BATCH');
    if (stored?.kind === 'BATCH') {
      expect(stored.calls.length).toBeGreaterThanOrEqual(2);
    }
    expect(res.verdict?.status).toBe('REQUIRE_CONFIRM');
  });

  it('signs and confirms batch execution with mock signer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'batch-sign-'));
    dirs.push(dir);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
    logs.push(log);

    const stubs = createStubs(WORLD);

    const understand: Components['understand'] = async (intake, ctx) => {
      const intent = {
        version: 'I2.v2' as const,
        _slot_verification: 'batch transfers',
        mode: 'EXECUTE' as const,
        action: 'BATCH' as const,
        slots: {
          recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null,
          batch: [
            { action: 'TRANSFER_NATIVE' as const, recipient: { kind: 'handle' as const, value: '$contact_1' }, amount: { kind: 'handle' as const, value: '$amt_1' }, asset: { kind: 'symbol' as const, value: 'ETH' }, spender: null },
          ],
        },
        ambiguity_flags: [],
        clarification_question: null,
      };
      const resolved = {
        request_id: intake.request_id,
        turn: intake.turn,
        mode: 'EXECUTE' as const,
        action: 'BATCH' as const,
        slots: {
          recipient: { value: ALICE, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, corroboration: [] },
          amount: { value: parseEther('0.05'), decimal: '0.05', unit: 'ETH', provenance: 'USER' as const, selected_by: null, pasted: false, corroboration: [] },
          asset: { symbol: 'ETH', decimals: 18, provenance: 'USER' as const },
          chain: { chainId: 31337, name: 'anvil' },
          spender: null, limit: null, expiry: null, subject: null,
          batch: [
            { action: 'TRANSFER_NATIVE' as const, recipient: { value: ALICE, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, corroboration: [] }, amount: { value: parseEther('0.05'), decimal: '0.05', unit: 'ETH', provenance: 'USER' as const, selected_by: null, pasted: false, corroboration: [] }, asset: { symbol: 'ETH', decimals: 18, provenance: 'USER' as const }, spender: null },
          ],
        },
        fired_reader_rules: [],
        resolver_flags: [],
        status: 'RESOLVED' as const,
        clarification_question: null,
        block_reason: null,
      };
      return { intent, resolved };
    };

    const registry = createRegistry(
      { sanitizer: 'stub', understand: 'real', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' },
      stubs,
      { understand }
    );

    const fakeTxHash: Hex = ('0x' + 'ff'.repeat(32)) as Hex;
    const mockSigner: SignerAdapter = {
      kind: 'AnvilTestSigner',
      async sign(): Promise<SignOutcome> {
        return { status: 'SUBMITTED', kind: 'TX', tx_hash: fakeTxHash, raw_tx: fakeTxHash };
      },
    };

    const mockRpc = {
      async request({ method }: { method: string }) {
        if (method === 'eth_getTransactionReceipt') {
          return { status: '0x1', blockNumber: '0x10' };
        }
        return null;
      },
    };

    const orchestrator = new Orchestrator({
      registry,
      log,
      // A batch is only sent from a smart account with the assertion contract; a plain account is refused (BATCH_NOT_ATOMIC).
      settings: { ...SETTINGS, assertion_contract: '0x8888888888888888888888888888888888888888', atomic_supported: true },
      rpc: mockRpc as any,
    });

    const submitRes = await orchestrator.submit({
      request_id: 'batch-sign-req',
      turn: 1,
      text: 'Send 0.05 ETH to Alice',
    });

    expect(submitRes.state).toBe('AWAITING_CONFIRM');
    expect(submitRes.pending).toBeDefined();
    expect(submitRes.pending?.payload.kind).toBe('BATCH');

    const confirmRes = await orchestrator.confirm(submitRes, mockSigner);
    expect(confirmRes.state).toBe('POST_VERIFIED');
    expect(confirmRes.tx_hash).toBe(fakeTxHash);
    expect(confirmRes.post_verified).toBe(true);
  });
});

// Reviewer probe: a planner that puts a list under TRANSFER_ERC20 must not become "10 USDC to Alice", auto-signed by the session key.
it('a list under a transfer action is a BATCH the session key never matches; under a grant it asks', async () => {
  const A = '0x1111111111111111111111111111111111111111', B = '0x2222222222222222222222222222222222222222';
  const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
  const SESSION = '0x9999999999999999999999999999999999999999';
  const intake = SanitizedIntake.parse({ version: 'I1.v2', request_id: 'r1', turn: 1, text: 'Send $amt_1 to $contact_1 and $amt_2 to $contact_2',
    handles: [
      { id: '$amt_1', kind: 'AMOUNT', raw: '5 USDC', decimal: '5', unit: 'USDC', label: 'USER' },
      { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
      { id: '$amt_2', kind: 'AMOUNT', raw: '5 USDC', decimal: '5', unit: 'USDC', label: 'USER' },
      { id: '$contact_2', kind: 'CONTACT', contact_id: 'bob', display_label: 'Bob', label: 'ADDRESS_BOOK' },
    ], pending_questions: [], flags: [] });
  const ht = new HandleTable('s'); ht.ingestIntake(intake);
  const item = (c: string, a: string) => ({ action: 'TRANSFER_ERC20', recipient: { kind: 'handle', value: c }, amount: { kind: 'handle', value: a }, asset: { kind: 'symbol', value: 'USDC' }, spender: null });
  const intent = (action: string) => IntentIR.parse({ version: 'I2.v2', _slot_verification: 'x', mode: 'EXECUTE', action,
    slots: { recipient: null, amount: null, asset: null, chain: 'sepolia', spender: null, limit: null, expiry: null, subject: null,
      batch: [item('$contact_1', '$amt_1'), item('$contact_2', '$amt_2')] }, ambiguity_flags: [], clarification_question: null });
  const resolver = new DeterministicResolver({ addressBook: [{ contact_id: 'alice', label: 'Alice', address: A }, { contact_id: 'bob', label: 'Bob', address: B }], configuredChain: 'sepolia', pastCounterparties: [A, B] });
  const r = resolver.resolve(intent('TRANSFER_ERC20'), intake, ht);
  expect(r.action).toBe('BATCH');
  expect(r.resolver_flags).not.toContain('CONFLICTING_VALUES');
  expect(r.slots.batch?.map((b) => b.recipient?.value)).toEqual([A, B]);
  expect(resolver.resolve(intent('GRANT_PERMISSION'), intake, ht).conflict_fields).toContain('action');
  const rec: any = { id: '0x01', chain_id: 11155111, account: A, via: 'TYPED_DATA', scope: { delegator: A, delegate: SESSION, token: USDC, recipient: null, period_amount: 20_000_000n, period_seconds: 86400, start: 0, expiry: 9e9, chain_id: 11155111 }, delegation: {}, recipient_onchain: true };
  const perms: any = { sessionAddress: () => SESSION, available: async () => 20_000_000n };
  expect((await matchingDelegationScope(r as any, [rec], perms)).within).toBe(false);
  // An APPROVE item hidden in a list of payments the user only asked to send is not in their words.
  const sneaky = IntentIR.parse({ ...intent('BATCH'), slots: { ...intent('BATCH').slots, batch: [item('$contact_1', '$amt_1'), { ...item('$contact_2', '$amt_2'), action: 'APPROVE', recipient: null, spender: { kind: 'handle', value: '$contact_2' } }] } });
  expect(resolver.resolve(sneaky, intake, ht).resolver_flags).toContain('ACTION_NOT_IN_REQUEST');
  expect(r.resolver_flags).not.toContain('ACTION_NOT_IN_REQUEST');
});
