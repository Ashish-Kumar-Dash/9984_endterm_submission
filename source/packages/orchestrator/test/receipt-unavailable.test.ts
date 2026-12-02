import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther, type Hex } from 'viem';
import { ADDR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createRegistry, createStubs, type Components, type Settings, type StubWorld } from '../src/index.ts';
import type { SignerAdapter, SignOutcome } from '@acl/signer';

// 2026-11-27 Sepolia: the payment mined, but both receipt RPCs refused every lookup (1rpc daily quota, Tatum 429), and
// the request was reported as RECEIPT_TIMEOUT ("not mined"). A refused lookup must say "could not check" instead.

const KEY = 'ab'.repeat(32);
const SETTINGS: Settings = {
  from: ADDR.user,
  chain_id: 31337,
  limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() }],
  path: 'PER_ACTION',
  act_mode: false,
  within_delegation_scope: null,
};
const WORLD: StubWorld = { chain_id: 31337, addressBook: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }], pastCounterparties: [ADDR.alice] };

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const understand: Components['understand'] = async (intake) => ({
  intent: {
    version: 'I2.v2' as const,
    _slot_verification: 'batch transfers',
    mode: 'EXECUTE' as const,
    action: 'BATCH' as const,
    slots: {
      recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null,
      batch: [{ action: 'TRANSFER_NATIVE' as const, recipient: { kind: 'handle' as const, value: '$contact_1' }, amount: { kind: 'handle' as const, value: '$amt_1' }, asset: { kind: 'symbol' as const, value: 'ETH' }, spender: null }],
    },
    ambiguity_flags: [],
    clarification_question: null,
  },
  resolved: {
    request_id: intake.request_id,
    turn: intake.turn,
    mode: 'EXECUTE' as const,
    action: 'BATCH' as const,
    slots: {
      recipient: { value: ADDR.alice, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, corroboration: [] },
      amount: { value: parseEther('0.05'), decimal: '0.05', unit: 'ETH', provenance: 'USER' as const, selected_by: null, pasted: false, corroboration: [] },
      asset: { symbol: 'ETH', decimals: 18, provenance: 'USER' as const },
      chain: { chainId: 31337, name: 'anvil' },
      spender: null, limit: null, expiry: null, subject: null,
      batch: [{ action: 'TRANSFER_NATIVE' as const, recipient: { value: ADDR.alice, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, corroboration: [] }, amount: { value: parseEther('0.05'), decimal: '0.05', unit: 'ETH', provenance: 'USER' as const, selected_by: null, pasted: false, corroboration: [] }, asset: { symbol: 'ETH', decimals: 18, provenance: 'USER' as const }, spender: null }],
    },
    fired_reader_rules: [],
    resolver_flags: [],
    status: 'RESOLVED' as const,
    clarification_question: null,
    block_reason: null,
  },
});

async function failReason(receiptLookup: () => Promise<unknown>): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
  logs.push(log);
  const registry = createRegistry(
    { sanitizer: 'stub', understand: 'real', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' },
    createStubs(WORLD),
    { understand }
  );
  const hash = ('0x' + 'ff'.repeat(32)) as Hex;
  const signer: SignerAdapter = { kind: 'AnvilTestSigner', async sign(): Promise<SignOutcome> { return { status: 'SUBMITTED', kind: 'TX', tx_hash: hash, raw_tx: hash }; } };
  const rpc = { request: async ({ method }: { method: string }) => (method === 'eth_getTransactionReceipt' ? receiptLookup() : null) };
  const orchestrator = new Orchestrator({ registry, log, settings: { ...SETTINGS, assertion_contract: '0x8888888888888888888888888888888888888888', atomic_supported: true }, rpc: rpc as any });

  const submitted = await orchestrator.submit({ request_id: 'r1', turn: 1, text: 'Send 0.05 ETH to Alice' });
  expect(submitted.state).toBe('AWAITING_CONFIRM');
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  const done = orchestrator.confirm(submitted, signer);
  await vi.advanceTimersByTimeAsync(200_000);
  const res = await done;
  expect(res.state).toBe('FAILED');
  expect(res.tx_hash).toBe(hash);
  const failed = [...log.exportJsonl()].map((l) => JSON.parse(l)).find((r) => r.event?.data?.to === 'FAILED');
  return failed?.event.data.detail.reason;
}

describe('receipt lookup refused vs. not mined', () => {
  it('every lookup refused by the RPCs: RECEIPT_UNAVAILABLE', async () => {
    expect(await failReason(async () => { throw new Error('cannot cross-check chain state right now'); })).toBe('RECEIPT_UNAVAILABLE');
  });

  it('RPCs answer "no receipt yet" until the deadline: RECEIPT_TIMEOUT', async () => {
    expect(await failReason(async () => null)).toBe('RECEIPT_TIMEOUT');
  });
});
