import { describe, expect, it } from 'vitest';
import { Sanitizer } from '@acl/sanitizer';
import { CLARIFY_TEXT, HandleTable, HardenedLLMClient, SanitizedIntake, amountSum, runAccessLayer, type IntentIR } from '../src/index.ts';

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

describe('Arithmetic on amounts for one payee: code asks one total or one transfer each', () => {
  const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const env = {
    addressBook: [{ contact_id: 'alice', label: 'Alice', address: RECIPIENT, provenance: 'ADDRESS_BOOK' }],
    tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 11155111 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
  } as any;
  const amt = (n: number, decimal: string, unit?: string) => ({ id: `$amt_${n}`, kind: 'AMOUNT', raw: unit ? `${decimal} ${unit}` : decimal, decimal, ...(unit ? { unit } : {}), label: 'USER' });
  const intake = (id: string, op: string, a: ReturnType<typeof amt>, b: ReturnType<typeof amt>) => SanitizedIntake.parse({
    version: 'I1.v2', request_id: id, turn: 1, text: `send $amt_1 ${op} $amt_2 to $contact_1`, flags: [], pending_questions: [],
    handles: [a, b, { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' }],
  });
  const to = (amount: string, sym = 'ETH') => ({ action: sym === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20', recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'handle', value: amount }, asset: { kind: 'symbol', value: sym }, spender: null });
  // What the old prompt made of it: one batch item per amount. The plan must not decide; code asks first.
  const batchPlan = (syms = ['ETH', 'ETH']) => planner({ recipient: null, amount: null, asset: null, batch: [to('$amt_1', syms[0]), to('$amt_2', syms[1])] } as never);
  const singlePlan = planner({ recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } });
  const ask = (i: SanitizedIntake, table: HandleTable, plannerClient = batchPlan()) => runAccessLayer(i, [], [], 1, { handleTable: table, plannerClient, resolverEnv: env });
  const answer = (i: SanitizedIntake, table: HandleTable, plannerClient: HardenedLLMClient, candidate_id: string) =>
    runAccessLayer(i, [], [], 2, { handleTable: table, plannerClient, resolverEnv: env, clarifications: [{ slot: 'amount', candidate_id }] });

  it.each([
    ['+', amt(1, '0.1'), amt(2, '0.2', 'ETH')],
    ['plus', amt(1, '0.1'), amt(2, '0.2', 'ETH')],
    ['and', amt(1, '0.1'), amt(2, '0.2', 'ETH')],
    ['&', amt(1, '0.1', 'ETH'), amt(2, '0.2', 'ETH')],
    ['+', amt(1, '0.1', 'ETH'), amt(2, '0.2', 'ETH')],
  ])('"0.1 %s 0.2 ETH" asks, and each answer is done exactly', async (op, a, b) => {
    const t1 = new HandleTable(`sum-${op}`);
    const r1 = await ask(intake('sum', op, a, b), t1);
    expect(r1.status).toBe('HALT_CLARIFY');
    expect(r1.clarification_question).toBe('One combined transfer of 0.3 ETH, or two transfers (0.1 ETH and 0.2 ETH) to Alice?');
    expect(r1.pending_clarification?.options.map((o) => o.label)).toEqual(['One transfer of 0.3 ETH', 'Two transfers: 0.1 ETH and 0.2 ETH']);
    const combined = await answer(intake('sum', op, a, b), t1, singlePlan, 'amount:sum');
    expect(combined.status).toBe('RESOLVED');
    expect(combined.slots.amount?.value).toBe(300000000000000000n);

    const t2 = new HandleTable(`split-${op}`);
    await ask(intake('split', op, a, b), t2);
    const split = await answer(intake('split', op, a, b), t2, batchPlan(), 'amount:split');
    expect(split.status).toBe('RESOLVED');
    expect(split.action).toBe('BATCH');
    expect(split.slots.batch?.map((x) => [x.recipient?.value, x.amount?.value])).toEqual([[RECIPIENT, 100000000000000000n], [RECIPIENT, 200000000000000000n]]);
  });

  it('"two transfers" after a plan of one is a choice the user made, not a value that drifted (live test, Anvil)', async () => {
    const t = new HandleTable('split-drift');
    const i = intake('split-drift', '+', amt(1, '0.1'), amt(2, '0.2', 'ETH'));
    await ask(i, t, singlePlan);
    const r = await answer(i, t, batchPlan(), 'amount:split');
    expect(r.resolver_flags).not.toContain('CROSS_TURN_DRIFT');
    expect(r.status).toBe('RESOLVED');
    expect(r.action).toBe('BATCH');
  });

  it('"0.5 - 0.2 ETH" offers only the difference, as one transfer', async () => {
    const t = new HandleTable('diff');
    const i = intake('diff', '-', amt(1, '0.5'), amt(2, '0.2', 'ETH'));
    const r1 = await ask(i, t, singlePlan);
    expect(r1.clarification_question).toBe('Send one transfer of 0.3 ETH (0.5 ETH minus 0.2 ETH) to Alice?');
    expect(r1.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['amount:sum']);
    const r2 = await answer(i, t, singlePlan, 'amount:sum');
    expect(r2.status).toBe('RESOLVED');
    expect(r2.slots.amount?.value).toBe(300000000000000000n);
  });

  it('"0.5 - 0.2 ETH" answered "two transfers", an option it never offered, is refused', async () => {
    const t = new HandleTable('diff-split');
    const i = intake('diff-split', '-', amt(1, '0.5'), amt(2, '0.2', 'ETH'));
    await ask(i, t, singlePlan);
    await expect(answer(i, t, batchPlan(), 'amount:split')).rejects.toThrow(/not in pending clarify\.options/);
  });

  it.each([['0.1', 'AMOUNT_ZERO'], ['0.2', 'AMOUNT_NEGATIVE']] as const)('"0.1 - %s ETH" is refused (%s)', async (b, flag) => {
    const r = await ask(intake(`neg-${b}`, 'minus', amt(1, '0.1'), amt(2, b, 'ETH')), new HandleTable(`neg-${b}`), singlePlan);
    expect(r.status).toBe('BLOCK_VIOLATION');
    expect(r.resolver_flags).toContain(flag);
    expect(r.block_reason).toBe(CLARIFY_TEXT[flag]);
  });

  it('"0.1 ETH + 5 USDC" are always two transfers, still confirmed', async () => {
    const t = new HandleTable('mixed');
    const i = intake('mixed', '+', amt(1, '0.1', 'ETH'), amt(2, '5', 'USDC'));
    const r1 = await ask(i, t, batchPlan(['ETH', 'USDC']));
    expect(r1.clarification_question).toBe('Send two separate transfers (0.1 ETH and 5 USDC) to Alice? Different tokens cannot be added into one.');
    expect(r1.pending_clarification?.options.map((o) => o.label)).toEqual(['Two transfers: 0.1 ETH and 5 USDC']);
    const r2 = await answer(i, t, batchPlan(['ETH', 'USDC']), 'amount:split');
    expect(r2.status).toBe('RESOLVED');
    expect(r2.slots.batch?.map((x) => [x.action, x.amount?.value])).toEqual([['TRANSFER_NATIVE', 100000000000000000n], ['TRANSFER_ERC20', 5000000n]]);
  });

  it('a reply that names only the payee still gets the question and its checks', async () => {
    const reply = (i: SanitizedIntake) => SanitizedIntake.parse({ ...i, answer: { handles: ['$contact_1'], flags: [] } });
    const r1 = await ask(reply(intake('reply-sum', '+', amt(1, '0.1'), amt(2, '0.2', 'ETH'))), new HandleTable('reply-sum'), singlePlan);
    expect(r1.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['amount:sum', 'amount:split']);
    const r2 = await ask(reply(intake('reply-zero', '-', amt(1, '0.5'), amt(2, '0.5', 'ETH'))), new HandleTable('reply-zero'), singlePlan);
    expect(r2.status).toBe('BLOCK_VIOLATION');
    expect(r2.resolver_flags).toContain('AMOUNT_ZERO');
  });

  it('a second amount of the same value is never dropped, joined or not ("0.1 ETH, then 0.1 ETH")', async () => {
    const r = await ask(intake('same', ', then', amt(1, '0.1', 'ETH'), amt(2, '0.1', 'ETH')), new HandleTable('same'), singlePlan);
    expect(r.status).toBe('HALT_CLARIFY');
  });

  it('an amount finer than its token can hold is unreadable, with nothing to pick', async () => {
    const r = await ask(intake('fine', '+', amt(1, '0.1'), amt(2, '0.0000001', 'USDC')), new HandleTable('fine'), singlePlan);
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toBe(CLARIFY_TEXT.AMOUNT_UNREADABLE);
    expect(r.pending_clarification).toBeUndefined();
  });

  it('the sanitiser reads "0.5 - 0.2 eth" as a subtraction, not a negative amount', () => {
    const { intake: i } = new Sanitizer().sanitize({ request_id: 's', turn: 1, text: `send 0.5 - 0.2 eth to ${RECIPIENT}` });
    expect(i.flags).not.toContain('AMBIGUOUS_NUMBER');
    expect(amountSum(i)?.total).toBe('0.3');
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
