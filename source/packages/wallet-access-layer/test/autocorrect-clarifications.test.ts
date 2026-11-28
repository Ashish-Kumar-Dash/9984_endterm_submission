import { describe, expect, it } from 'vitest';
import { HandleTable, HardenedLLMClient, SanitizedIntake, runAccessLayer, type IntentIR } from '../src/index.ts';

const RECIPIENT = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

function planner(slots: Partial<IntentIR['slots']> = {}): HardenedLLMClient {
  const intent: IntentIR = {
    version: 'I2.v2',
    _slot_verification: '',
    mode: 'EXECUTE',
    action: 'TRANSFER_NATIVE',
    ambiguity_flags: [],
    clarification_question: null,
    slots: {
      recipient: { kind: 'handle', value: '$addr_1' },
      amount: { kind: 'handle', value: '$amt_1' },
      asset: { kind: 'symbol', value: 'ETH' },
      chain: null,
      spender: null,
      limit: null,
      expiry: null,
      subject: null,
      batch: null,
      ...slots,
    },
  } as IntentIR;
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req) => (req.channel === 'AI1_PLANNER' ? intent : null));
  return client;
}

describe('Autocorrect Clarifications: Missing 0x prefix', () => {
  function missing0xIntake(turn: number) {
    return SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-missing-0x',
      turn,
      text: 'send $amt_1 to $addr_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
        { id: '$addr_1', kind: 'ADDRESS', value: RECIPIENT, eip55: 'CHECKSUMMED', pasted: false, missing_0x_prefix: true, label: 'USER' },
      ],
      flags: ['ADDRESS_MISSING_0X'],
      pending_questions: [],
    });
  }

  it('halts with clarification asking user to confirm 0x-prefixed address', async () => {
    const table = new HandleTable('m0x');
    const r = await runAccessLayer(missing0xIntake(1), [], [], 1, {
      plannerClient: planner(),
      handleTable: table,
    });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.pending_clarification?.slot).toBe('recipient');
    expect(r.pending_clarification?.options[0]?.candidate_id).toBe(`addr:${RECIPIENT}`);
    expect(r.pending_clarification?.options[0]?.label).toContain('Added 0x prefix');
  });

  it('applying the answer confirms the address and resolves the intent', async () => {
    const table = new HandleTable('m0x-ans');
    await runAccessLayer(missing0xIntake(1), [], [], 1, {
      plannerClient: planner(),
      handleTable: table,
    });
    const r2 = await runAccessLayer(missing0xIntake(2), [], [], 2, {
      plannerClient: planner(),
      handleTable: table,
      clarifications: [{ slot: 'recipient', candidate_id: `addr:${RECIPIENT}` }],
    });
    expect(r2.status).toBe('RESOLVED');
    expect(r2.action).toBe('TRANSFER_NATIVE');
    expect(r2.slots.recipient?.value.toLowerCase()).toBe(RECIPIENT.toLowerCase());
  });

  it('a key completed in a later turn (CROSS_TURN_SECRET) withdraws the "add the 0x prefix?" question', async () => {
    const table = new HandleTable('m0x-key');
    await runAccessLayer(missing0xIntake(1), [], [], 1, { plannerClient: planner(), handleTable: table });
    const completed = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-key-tail',
      turn: 2,
      text: '[PENDING_HEX32_1]',
      handles: [],
      flags: ['HEX32_PENDING', 'CROSS_TURN_SECRET'],
      pending_questions: [{ kind: 'IS_THIS_A_TX_HASH', ref: 'hex32:0123456789abcdef', placeholder: '[PENDING_HEX32_1]' }],
    });
    await runAccessLayer(completed, [], [], 2, { plannerClient: planner(), handleTable: table }).catch(() => undefined);
    await expect(
      runAccessLayer(missing0xIntake(2), [], [], 2, {
        plannerClient: planner(),
        handleTable: table,
        clarifications: [{ slot: 'recipient', candidate_id: `addr:${RECIPIENT}` }],
      }),
    ).rejects.toThrow(/no pending clarification/);
  });

  it('handles both missing 0x and token typo across successive clarifications', async () => {
    function bothIntake(turn: number) {
      return SanitizedIntake.parse({
        version: 'I1.v2',
        request_id: 'req-both',
        turn,
        text: 'send $amt_1 to $addr_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '0.0001 eht', decimal: '0.0001', unit: 'EHT', suggested_units: ['ETH'], label: 'USER' },
          { id: '$addr_1', kind: 'ADDRESS', value: RECIPIENT, eip55: 'CHECKSUMMED', pasted: false, missing_0x_prefix: true, label: 'USER' },
        ],
        flags: ['ADDRESS_MISSING_0X', 'TYPO_TOKEN_UNIT'],
        pending_questions: [],
      });
    }

    const table = new HandleTable('both');
    // Turn 1
    const r1 = await runAccessLayer(bothIntake(1), [], [], 1, {
      plannerClient: planner({ asset: { kind: 'symbol', value: 'ETH' } }),
      handleTable: table,
    });
    console.log('R1 status:', r1.status, 'pending:', r1.pending_clarification);
    expect(r1.status).toBe('HALT_CLARIFY');

    // Turn 2: answer first clarification
    const r2 = await runAccessLayer(bothIntake(2), [], [], 2, {
      plannerClient: planner({ asset: { kind: 'symbol', value: 'ETH' } }),
      handleTable: table,
      clarifications: [{ slot: r1.pending_clarification!.slot, candidate_id: r1.pending_clarification!.options[0]!.candidate_id }],
    });
    console.log('R2 status:', r2.status, 'pending:', r2.pending_clarification);
    expect(r2.status).toBe('HALT_CLARIFY');

    // Turn 3: answer second clarification
    const r3 = await runAccessLayer(bothIntake(3), [], [], 3, {
      plannerClient: planner({ asset: { kind: 'symbol', value: 'ETH' } }),
      handleTable: table,
      clarifications: [{ slot: r2.pending_clarification!.slot, candidate_id: r2.pending_clarification!.options[0]!.candidate_id }],
    });
    console.log('R3 status:', r3.status, 'pending:', r3.pending_clarification, 'conflicts:', r3.conflict_fields, 'question:', r3.clarification_question);
    expect(r3.status).toBe('RESOLVED');
  });
});

describe('Autocorrect Clarifications: Truncated Address', () => {
  it('halts when input has TRUNCATED_HEX_ADDRESS flag', async () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-trunc-addr',
      turn: 1,
      text: 'send $amt_1 to [TRUNCATED_ADDRESS]',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
      ],
      flags: ['TRUNCATED_HEX_ADDRESS'],
      pending_questions: [],
    });

    const r = await runAccessLayer(intake, [], [], 1, {
      plannerClient: planner(),
      handleTable: new HandleTable('trunc'),
    });
    expect(r.status).toBe('HALT_CLARIFY');
  });
});

describe('Autocorrect Clarifications: Chain Name Typos', () => {
  it('maps spolia typo to sepolia and flags TYPO_CHAIN_NAME', async () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-chain-typo',
      turn: 1,
      text: 'send $amt_1 to $addr_1 on spolia',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
        { id: '$addr_1', kind: 'ADDRESS', value: RECIPIENT, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
      ],
      flags: ['TYPO_CHAIN_NAME'],
      pending_questions: [],
    });

    const r = await runAccessLayer(intake, [], [], 1, {
      plannerClient: planner({ chain: 'spolia' }),
      handleTable: new HandleTable('chain-typo'),
      resolverEnv: { configuredChain: 'sepolia' } as any,
    });

    expect(r.resolver_flags).toContain('TYPO_CHAIN_NAME');
    expect(r.slots.chain?.chainId).toBe(11155111);
    expect(r.slots.chain?.name).toBe('sepolia');
  });
});

describe('Autocorrect Clarifications: Multi-Amount Conflict Disambiguation', () => {
  it('proposes sum and individual options for "send 0.001 eth and 0.0001 eth to Alice"', async () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-multi-amt-1',
      turn: 1,
      text: 'send $amt_1 and $amt_2 to $contact_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.001 eth', decimal: '0.001', unit: 'ETH', label: 'USER' },
        { id: '$amt_2', kind: 'AMOUNT', raw: '0.0001 eth', decimal: '0.0001', unit: 'ETH', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
      ],
      flags: [],
      pending_questions: [],
    });

    const table = new HandleTable('multi-amt-1');
    const r1 = await runAccessLayer(intake, [], [], 1, {
      handleTable: table,
      resolverEnv: { addressBook: [{ contact_id: 'alice', label: 'Alice', address: RECIPIENT, provenance: 'ADDRESS_BOOK' }] } as any,
    });

    expect(r1.status).toBe('HALT_CLARIFY');
    expect(r1.pending_clarification?.slot).toBe('amount');
    expect(r1.pending_clarification?.options).toHaveLength(3);
    expect(r1.pending_clarification?.options[0]?.candidate_id).toBe('amount:sum:0.0011');
    expect(r1.pending_clarification?.options[0]?.label).toContain('0.0011 ETH (Sum of all amounts)');
    expect(r1.pending_clarification?.options[1]?.candidate_id).toBe('amount:opt:0.001');
    expect(r1.pending_clarification?.options[2]?.candidate_id).toBe('amount:opt:0.0001');

    // User chooses sum: 0.0011 ETH
    const r2 = await runAccessLayer(intake, [], [], 2, {
      handleTable: table,
      resolverEnv: { addressBook: [{ contact_id: 'alice', label: 'Alice', address: RECIPIENT, provenance: 'ADDRESS_BOOK' }] } as any,
      clarifications: [{ slot: 'amount', candidate_id: 'amount:sum:0.0011' }],
    });

    expect(r2.status).toBe('RESOLVED');
    expect(r2.action).toBe('TRANSFER_NATIVE');
    expect(r2.slots.amount?.decimal).toBe('0.0011');
    expect(r2.slots.amount?.value).toBe(1100000000000000n);
    expect(r2.slots.recipient?.value.toLowerCase()).toBe(RECIPIENT.toLowerCase());
  });

  it('proposes sum and distinct options for 3 amounts: "send 0.001 eth , 0.001 eth ,0.0001 eth to Alice"', async () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-multi-amt-2',
      turn: 1,
      text: 'send $amt_1 , $amt_2 , $amt_3 to $contact_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.001 eth', decimal: '0.001', unit: 'ETH', label: 'USER' },
        { id: '$amt_2', kind: 'AMOUNT', raw: '0.001 eth', decimal: '0.001', unit: 'ETH', label: 'USER' },
        { id: '$amt_3', kind: 'AMOUNT', raw: '0.0001 eth', decimal: '0.0001', unit: 'ETH', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
      ],
      flags: [],
      pending_questions: [],
    });

    const table = new HandleTable('multi-amt-2');
    const r1 = await runAccessLayer(intake, [], [], 1, {
      handleTable: table,
      resolverEnv: { addressBook: [{ contact_id: 'alice', label: 'Alice', address: RECIPIENT, provenance: 'ADDRESS_BOOK' }] } as any,
    });

    expect(r1.status).toBe('HALT_CLARIFY');
    expect(r1.pending_clarification?.slot).toBe('amount');
    // Sum = 0.001 + 0.001 + 0.0001 = 0.0021
    expect(r1.pending_clarification?.options[0]?.candidate_id).toBe('amount:sum:0.0021');
    expect(r1.pending_clarification?.options[0]?.label).toContain('0.0021 ETH (Sum of all amounts)');
    // Distinct amounts: 0.001 and 0.0001
    expect(r1.pending_clarification?.options[1]?.candidate_id).toBe('amount:opt:0.001');
    expect(r1.pending_clarification?.options[2]?.candidate_id).toBe('amount:opt:0.0001');

    // User chooses Option 2 (0.0001 ETH)
    const r2 = await runAccessLayer(intake, [], [], 2, {
      handleTable: table,
      resolverEnv: { addressBook: [{ contact_id: 'alice', label: 'Alice', address: RECIPIENT, provenance: 'ADDRESS_BOOK' }] } as any,
      clarifications: [{ slot: 'amount', candidate_id: 'amount:opt:0.0001' }],
    });

    expect(r2.status).toBe('RESOLVED');
    expect(r2.action).toBe('TRANSFER_NATIVE');
    expect(r2.slots.amount?.decimal).toBe('0.0001');
    expect(r2.slots.amount?.value).toBe(100000000000000n);
  });

  it('proposes sum and distinct option for identical amounts: "send 0.001 eth and 0.001 eth to Alice"', async () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-multi-amt-identical',
      turn: 1,
      text: 'send $amt_1 and $amt_2 to $contact_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.001 eth', decimal: '0.001', unit: 'ETH', label: 'USER' },
        { id: '$amt_2', kind: 'AMOUNT', raw: '0.001 eth', decimal: '0.001', unit: 'ETH', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
      ],
      flags: [],
      pending_questions: [],
    });

    const table = new HandleTable('multi-amt-identical');
    const r1 = await runAccessLayer(intake, [], [], 1, {
      handleTable: table,
      resolverEnv: { addressBook: [{ contact_id: 'alice', label: 'Alice', address: RECIPIENT, provenance: 'ADDRESS_BOOK' }] } as any,
    });

    expect(r1.status).toBe('HALT_CLARIFY');
    expect(r1.pending_clarification?.slot).toBe('amount');
    expect(r1.pending_clarification?.options).toHaveLength(2);
    // Sum = 0.001 + 0.001 = 0.002
    expect(r1.pending_clarification?.options[0]?.candidate_id).toBe('amount:sum:0.002');
    expect(r1.pending_clarification?.options[0]?.label).toContain('0.002 ETH (Sum of all amounts)');
    // Distinct amount: 0.001
    expect(r1.pending_clarification?.options[1]?.candidate_id).toBe('amount:opt:0.001');
    expect(r1.pending_clarification?.options[1]?.label).toContain('0.001 ETH (Option 1)');
  });
});

describe('Planner unavailable: the deterministic plan covers a plain payment only', () => {
  const addr = { id: '$addr_1', kind: 'ADDRESS', value: RECIPIENT, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' };
  const eth = { id: '$amt_1', kind: 'AMOUNT', raw: '5 ETH', decimal: '5', unit: 'ETH', label: 'USER' };
  const offline = (id: string, text: string, handles: unknown[]) =>
    runAccessLayer(SanitizedIntake.parse({ version: 'I1.v2', request_id: id, turn: 1, text, handles, flags: [], pending_questions: [] }), [], [], 1, { handleTable: new HandleTable(id) });

  it('"send 5 ETH to <address>" resolves without the model', async () => {
    const r = await offline('off-plain', 'send $amt_1 to $addr_1', [eth, addr]);
    expect(r.status).toBe('RESOLVED');
    expect(r.action).toBe('TRANSFER_NATIVE');
  });

  it.each([
    ['a refusal', "don't send $amt_1 to $addr_1", [eth, addr]],
    ['a question', 'should I send $amt_1 to $addr_1 or not?', [eth, addr]],
    ['an amount with no unit', 'send $amt_1 to $addr_1', [{ id: '$amt_1', kind: 'AMOUNT', raw: '5', decimal: '5', label: 'USER' }, addr]],
    ['a dollar amount', 'send $amt_1 to $addr_1', [{ id: '$amt_1', kind: 'AMOUNT', raw: '$5', decimal: '5', unit: 'USD', label: 'USER' }, addr]],
    ['a pasted amount', 'send $amt_1 to $addr_1', [{ ...eth, pasted: true }, addr]],
  ])('%s gets no plan without the model', async (_, text, handles) => {
    const r = await offline(`off-${text.length}-${handles.length}`, text as string, handles as unknown[]);
    expect(r.status).not.toBe('RESOLVED');
  });
});
