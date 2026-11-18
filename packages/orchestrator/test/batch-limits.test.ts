/**
 * A batch through the orchestrator: the real resolver [5], bridge and policy [6], the real batch builder [7] and the
 * real calldata decoder [9] (only the planner output is scripted, honest). Covers the batch bug end to end:
 * 0.01 ETH to Alice + 5000 USDC to Bob reached AWAITING_CONFIRM with a normal confirmation, its screen showing only
 * "Alice" and one amount summed across tokens; it must stop, and an honest mixed batch must show every item.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getAddress, type Hex } from 'viem';
import { SimulatedBundle, UnsignedPayload } from '@acl/interfaces';
import { compileAndBuildBatch } from '@acl/builder';
import { decodeActionFields } from '@acl/verifier';
import { DeterministicResolver, HandleTable, IntentIR, SanitizedIntake } from '@acl/wallet-access-layer';
import { AuditLog, Orchestrator, createRegistry, createStubs, type Components, type Settings } from '../src/index.ts';

const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'; // Sepolia USDC, in the resolver's bundled registry
const ALICE = '0x1111111111111111111111111111111111111111';
const BOB = '0x2222222222222222222222222222222222222222';
const PASTED = '0x3333333333333333333333333333333333333333';
const USER = '0x4444444444444444444444444444444444444444';
const ASSERTIONS = '0x8888888888888888888888888888888888888888';
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

const SETTINGS: Settings = {
  from: USER, chain_id: 11155111, path: 'PER_ACTION', act_mode: false, within_delegation_scope: null,
  assertion_contract: ASSERTIONS, atomic_supported: true,
  limits: [
    { token: 'ETH', per_tx: (E18 / 10n).toString(), daily_remaining: (E18 / 2n).toString(), hard_cap: (E18 / 2n).toString(), approve_max: '0' },
    { token: USDC, per_tx: (100n * E6).toString(), daily_remaining: (500n * E6).toString(), hard_cap: (500n * E6).toString(), approve_max: (100n * E6).toString() },
  ],
};
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ALICE }, { contact_id: 'bob', label: 'Bob', address: BOB }];

type Handle = Record<string, unknown>;
const amt = (id: string, decimal: string, unit: string): Handle => ({ id, kind: 'AMOUNT', raw: `${decimal} ${unit}`, decimal, unit, label: 'USER' });
const contact = (id: string, cid: string, name: string): Handle => ({ id, kind: 'CONTACT', contact_id: cid, display_label: name, label: 'ADDRESS_BOOK' });
const addr = (id: string, value: string): Handle => ({ id, kind: 'ADDRESS', value, eip55: 'UNCHECKSUMMED', pasted: true, label: 'USER' });
const item = (action: string, to: string, a: string, sym: string) => ({ action, recipient: { kind: 'handle', value: to }, amount: { kind: 'handle', value: a }, asset: { kind: 'symbol', value: sym }, spender: null });

/** [3] scripted: the batch an honest planner proposes for the words. [5] is the real resolver over the real handle table. */
function understandAs(text: string, handles: Handle[], batch: ReturnType<typeof item>[]): Components['understand'] {
  return async (stubIntake) => {
    const intake = SanitizedIntake.parse({ version: 'I1.v2', request_id: stubIntake.request_id, turn: 1, text, handles, pending_questions: [], flags: [] });
    const ht = new HandleTable('batch-limits');
    ht.ingestIntake(intake);
    const intent = IntentIR.parse({
      version: 'I2.v2', _slot_verification: 'batch', mode: 'EXECUTE', action: 'BATCH', ambiguity_flags: [], clarification_question: null,
      slots: { recipient: null, amount: null, asset: null, chain: 'sepolia', spender: null, limit: null, expiry: null, subject: null, batch },
    });
    const resolved = new DeterministicResolver({ addressBook: BOOK, configuredChain: 'sepolia', pastCounterparties: [ALICE, BOB, PASTED] }).resolve(intent, intake, ht);
    return { intent, resolved };
  };
}

/** [7] as real.ts builds a batch: one item per resolved batch entry, in order, with assertion triads. */
const builder: Components['builder'] = (resolved, ctx) => {
  const items = (resolved.slots.batch ?? []).map((b) => ({
    action: b.action as 'TRANSFER_NATIVE' | 'TRANSFER_ERC20',
    tokenAddress: getAddress(b.action === 'TRANSFER_NATIVE' ? '0x0000000000000000000000000000000000000000' : b.asset!.contractAddress!),
    recipientOrSpender: getAddress(b.recipient!.value),
    amountBaseUnits: b.amount!.value,
  }));
  const built = compileAndBuildBatch({
    user: getAddress(ctx.from), assertionContractAddress: getAddress(ASSERTIONS), registryTokens: [], knownSpenders: [],
    atomicSupported: true, expectedUserCodeHash: ctx.expected_user_code_hash, ethGasBudgetWei: 0n, items,
  });
  return UnsignedPayload.parse({ kind: 'BATCH', chain_id: ctx.chain_id, from: getAddress(ctx.from), calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })), atomic_required: true });
};

/** [9] with the real decoder for the screen's fields; the K checks themselves are the verifier's own tests. */
const verifier: Components['verifier'] = async (payload, spec, resolved) => SimulatedBundle.parse({
  version: 'I5.v2', request_id: resolved.request_id, payload, decoded: decodeActionFields(payload, [], true),
  state_diff: [], allowance_diff: [], events: [],
  assertion_spec: spec ?? { version: 'AS.v1', postconditions: [{ kind: 'CODE_UNCHANGED', account: USER as Hex }] },
  public_disclosure: ['your address', 'recipient', 'amount', 'time', 'gas'], approval_digest: `0x${'00'.repeat(32)}`,
  cast_decode_match: true, atomic_capability: 'supported', risk_flags: [], untrusted_strings: [], simulation_mode: 'local',
  checks: { K1: 'PASS', K2: 'PASS', K3: 'PASS', K4: 'PASS', K5: 'PASS' }, verified: true,
});

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function submit(understand: Components['understand'], text: string, over: Partial<Settings> = {}, build: Components['builder'] = builder) {
  const dir = mkdtempSync(join(tmpdir(), 'batch-limits-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  logs.push(log);
  const stubs = createStubs({ chain_id: 11155111, addressBook: BOOK, pastCounterparties: [ALICE, BOB] });
  const registry = createRegistry(
    { sanitizer: 'stub', understand: 'real', assertions: 'stub', builder: 'real', verifier: 'real', postVerify: 'stub' },
    stubs,
    { understand, builder: build, verifier },
  );
  const request_id = crypto.randomUUID();
  const s = await new Orchestrator({ registry, log, settings: { ...SETTINGS, ...over } }).submit({ request_id, turn: 1, text });
  // The reason the screen shows (Chat.tsx DENIALS) is the one the DENIED transition logged.
  const denied = log.eventsAfter(request_id, 0, 1000).map((e) => e.event.data as { to?: string; detail?: { reason?: string } }).find((d) => d.to === 'DENIED');
  return { ...s, denied_reason: denied?.detail?.reason ?? null };
}

describe('batch through the orchestrator', () => {
  it('0.01 ETH to Alice + 5000 USDC to Bob is denied (R4: 10x the USDC hard cap), never shown for signing', async () => {
    const s = await submit(
      understandAs('Send $amt_1 to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '0.01', 'ETH'), contact('$contact_1', 'alice', 'Alice'), amt('$amt_2', '5000', 'USDC'), contact('$contact_2', 'bob', 'Bob')],
        [item('TRANSFER_NATIVE', '$contact_1', '$amt_1', 'ETH'), item('TRANSFER_ERC20', '$contact_2', '$amt_2', 'USDC')]),
      'Send 0.01 ETH to Alice and 5000 USDC to Bob',
    );
    expect(s.verdict?.status).toBe('BLOCK_VIOLATION');
    expect(s.verdict?.rule_ids).toContain('R4');
    expect(s.state).toBe('DENIED');
    expect(s.pending).toBeUndefined();
  });

  it('an honest mixed batch is shown item by item, in each token\'s own units, USDC first or not', async () => {
    const s = await submit(
      understandAs('Send $amt_2 to $contact_2 and $amt_1 to $contact_1', [amt('$amt_1', '0.01', 'ETH'), contact('$contact_1', 'alice', 'Alice'), amt('$amt_2', '40', 'USDC'), contact('$contact_2', 'bob', 'Bob')],
        [item('TRANSFER_ERC20', '$contact_2', '$amt_2', 'USDC'), item('TRANSFER_NATIVE', '$contact_1', '$amt_1', 'ETH')]),
      'Send 40 USDC to Bob and 0.01 ETH to Alice',
    );
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.status).toBe('REQUIRE_CONFIRM');
    const fields = s.pending!.render_model.fields;
    expect(fields.map((f) => f.key)).toEqual(['chain_id', 'action', 'item_1', 'item_2']);
    expect(fields.find((f) => f.key === 'item_1')).toMatchObject({ display: `Send 40 USDC (40000000 base units) to ${getAddress(BOB)}`, source: { kind: 'ADDRESS_BOOK' }, untrusted: false });
    expect(fields.find((f) => f.key === 'item_2')).toMatchObject({ display: `Send 0.01 ETH (10000000000000000 base units) to ${getAddress(ALICE)}`, untrusted: false });
    // Nothing summed across tokens: the resolver leaves the top-level amount empty for a mixed batch.
    expect(s.resolved?.slots.amount ?? null).toBeNull();
  });

  it('a pasted address in second place is marked untrusted on the screen', async () => {
    const s = await submit(
      understandAs('Send $amt_1 to $contact_1 and $amt_2 to $addr_1', [amt('$amt_1', '0.01', 'ETH'), contact('$contact_1', 'alice', 'Alice'), amt('$amt_2', '0.01', 'ETH'), addr('$addr_1', PASTED)],
        [item('TRANSFER_NATIVE', '$contact_1', '$amt_1', 'ETH'), item('TRANSFER_NATIVE', '$addr_1', '$amt_2', 'ETH')]),
      'Send 0.01 ETH to Alice and 0.01 ETH to 0x3333…',
    );
    expect(s.state).toBe('AWAITING_CONFIRM');
    const fields = s.pending!.render_model.fields;
    expect(fields.find((f) => f.key === 'item_1')?.untrusted).toBe(false);
    expect(fields.find((f) => f.key === 'item_2')).toMatchObject({ source: { kind: 'USER' }, untrusted: true });
  });

  it('a one-token batch over the per-transaction limit in total asks, though each item is under it', async () => {
    const s = await submit(
      understandAs('Send $amt_1 to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '60', 'USDC'), contact('$contact_1', 'alice', 'Alice'), amt('$amt_2', '60', 'USDC'), contact('$contact_2', 'bob', 'Bob')],
        [item('TRANSFER_ERC20', '$contact_1', '$amt_1', 'USDC'), item('TRANSFER_ERC20', '$contact_2', '$amt_2', 'USDC')]),
      'Send 60 USDC to Alice and 60 USDC to Bob',
    );
    expect(s.verdict?.status).toBe('HALT_CLARIFY');
    expect(s.state).toBe('CLARIFYING');
  });

  it('on a plain account (no atomic batch) a batch is refused before the build with its own reason, never split up', async () => {
    let built = false;
    const twoPayments = () => understandAs('Send $amt_1 to $contact_2 and $amt_2 to $contact_1, then $amt_3 to $contact_2',
      [amt('$amt_1', '0.05', 'ETH'), contact('$contact_2', 'bob', 'Bob'), amt('$amt_2', '0.02', 'ETH'), contact('$contact_1', 'alice', 'Alice'), amt('$amt_3', '0.02', 'ETH')],
      [item('TRANSFER_NATIVE', '$contact_2', '$amt_1', 'ETH'), item('TRANSFER_NATIVE', '$contact_1', '$amt_2', 'ETH'), item('TRANSFER_NATIVE', '$contact_2', '$amt_3', 'ETH')]);
    const spy: Components['builder'] = (r, c) => { built = true; return builder(r, c); };
    for (const over of [{ atomic_supported: false }, { assertion_contract: null }] as Partial<Settings>[]) {
      const s = await submit(twoPayments(), 'Send 0.05 ETH to Bob and 0.02 ETH to Alice, then 0.02 ETH to Bob', over, spy);
      expect(s.state).toBe('DENIED');
      expect(s.denied_reason).toBe('BATCH_NOT_ATOMIC');
      expect(s.pending).toBeUndefined();
    }
    expect(built).toBe(false);
    // The same words on a smart account: three items, Bob twice, 0.09 ETH in total (under 0.1 per transaction).
    const ok = await submit(twoPayments(), 'Send 0.05 ETH to Bob and 0.02 ETH to Alice, then 0.02 ETH to Bob');
    expect(ok.state).toBe('AWAITING_CONFIRM');
    expect(ok.pending!.render_model.fields.map((f) => f.key)).toEqual(['chain_id', 'action', 'item_1', 'item_2', 'item_3']);
  });
});
