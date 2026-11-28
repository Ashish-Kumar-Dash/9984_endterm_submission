import { describe, expect, it } from 'vitest';
import { HandleTable, HardenedLLMClient, SanitizedIntake, runAccessLayer, type IntentIR } from '../src/index.ts';

// "send 0.05 eht to 0x…": the sanitiser keeps EHT and suggests ETH (TYPO_TOKEN_UNIT). The resolver asks "Did you mean
// ETH?" with that one button, whatever the planner made of the unit; only the user's answer changes it.
const RECIPIENT = '0x1111111111111111111111111111111111111111';

function planner(asset: string | null): HardenedLLMClient {
  const intent: IntentIR = {
    version: 'I2.v2',
    _slot_verification: '',
    mode: 'EXECUTE',
    action: asset === 'ETH' || asset === null ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20',
    ambiguity_flags: [],
    clarification_question: null,
    slots: {
      recipient: { kind: 'handle', value: '$addr_1' },
      amount: { kind: 'handle', value: '$amt_1' },
      asset: asset ? { kind: 'symbol', value: asset } : null,
      chain: null,
      spender: null,
      limit: null,
      expiry: null,
      subject: null,
      batch: null,
    },
  } as IntentIR;
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req) => (req.channel === 'AI1_PLANNER' ? intent : null));
  return client;
}

function intake(request_id: string, turn: number, suggested: string[] = ['ETH']) {
  return SanitizedIntake.parse({
    version: 'I1.v2',
    request_id,
    turn,
    text: 'send $amt_1 to $addr_1',
    handles: [
      { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 eht', decimal: '0.05', unit: 'EHT', suggested_units: suggested, label: 'USER' },
      { id: '$addr_1', kind: 'ADDRESS', value: RECIPIENT, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
    ],
    flags: ['TYPO_TOKEN_UNIT'],
    pending_questions: [],
  });
}

describe('token typo: ask, then apply only the answer', () => {
  // The planner may echo the typo (EHT, a non-registry token that would BLOCK), guess ETH, or leave the asset out.
  it.each([['EHT'], ['ETH'], [null]])('planner asset %s: asks "Did you mean ETH?" with one button', async (asset) => {
    const r = await runAccessLayer(intake(`req-typo-${asset}`, 1), [], [], 1, { plannerClient: planner(asset), handleTable: new HandleTable('s') });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toBe('Did you mean ETH? The unit after the amount is not a token this wallet knows.');
    expect(r.pending_clarification).toEqual({
      slot: 'asset',
      role: 'TOKEN',
      options: [{ candidate_id: 'asset:ETH', label: '0.05 ETH', kind: 'TOKEN_SYMBOL' }],
    });
  });

  it('the answer makes it "0.05 ETH" as if typed, and resolves', async () => {
    const table = new HandleTable('s-answer');
    await runAccessLayer(intake('req-typo-answer', 1), [], [], 1, { plannerClient: planner('EHT'), handleTable: table });
    const r = await runAccessLayer(intake('req-typo-answer', 2), [], [], 2, {
      plannerClient: planner('ETH'),
      handleTable: table,
      clarifications: [{ slot: 'asset', candidate_id: 'asset:ETH' }],
    });
    expect(r.status).toBe('RESOLVED');
    expect(r.action).toBe('TRANSFER_NATIVE');
    expect(r.slots.asset?.symbol).toBe('ETH');
    expect(r.slots.amount).toMatchObject({ decimal: '0.05', unit: 'ETH' });
    expect(r.slots.recipient?.value.toLowerCase()).toBe(RECIPIENT);
  });

  it('only the offered token can be chosen', async () => {
    const table = new HandleTable('s-other');
    await runAccessLayer(intake('req-typo-other', 1), [], [], 1, { plannerClient: planner('EHT'), handleTable: table });
    await expect(
      runAccessLayer(intake('req-typo-other', 2), [], [], 2, {
        plannerClient: planner('USDC'),
        handleTable: table,
        clarifications: [{ slot: 'asset', candidate_id: 'asset:USDC' }],
      }),
    ).rejects.toThrow(/not in pending clarify.options/);
  });

  it('without an answer, a later turn asks again rather than guessing', async () => {
    const table = new HandleTable('s-again');
    await runAccessLayer(intake('req-typo-again', 1), [], [], 1, { plannerClient: planner('ETH'), handleTable: table });
    const r = await runAccessLayer(intake('req-typo-again', 2), [], [], 2, { plannerClient: planner('ETH'), handleTable: table });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['asset:ETH']);
  });
});

describe('token typo close to two tokens', () => {
  it('"1 seth" asks "ETH or WETH?" with both buttons, and only those', async () => {
    const r = await runAccessLayer(intake('req-typo-two', 1, ['ETH', 'WETH']), [], [], 1, { plannerClient: planner('ETH'), handleTable: new HandleTable('s2') });
    expect(r.clarification_question).toBe('Did you mean ETH or WETH? The unit after the amount is not a token this wallet knows.');
    expect(r.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['asset:ETH', 'asset:WETH']);
  });
});

// "send 0.05 ETH to Alcie": the sanitiser mints a CONTACT handle for Alice marked typo_suggestion (TYPO_CONTACT_NAME).
// Nothing is paid to Alice until the user says that is who they meant; the answer pays her as if her name was typed.
describe('contact name typo: ask, then pay the saved contact', () => {
  const ALICE = { contact_id: 'c-alice', label: 'Alice', address: '0x2222222222222222222222222222222222222222', provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' as const };

  function namePlanner(): HardenedLLMClient {
    const client = new HardenedLLMClient({ apiKey: 'test' });
    client.setC4Override((req) =>
      req.channel === 'AI1_PLANNER'
        ? ({
            version: 'I2.v2',
            _slot_verification: '',
            mode: 'EXECUTE',
            action: 'TRANSFER_NATIVE',
            ambiguity_flags: [],
            clarification_question: null,
            slots: {
              recipient: { kind: 'handle', value: '$contact_1' },
              amount: { kind: 'handle', value: '$amt_1' },
              asset: { kind: 'symbol', value: 'ETH' },
              chain: null, spender: null, limit: null, expiry: null, subject: null, batch: null,
            },
          } as IntentIR)
        : null,
    );
    return client;
  }

  const nameIntake = (request_id: string, turn: number) =>
    SanitizedIntake.parse({
      version: 'I1.v2',
      request_id,
      turn,
      text: 'send $amt_1 ETH to $contact_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: ALICE.contact_id, display_label: 'Alice', label: ALICE.provenance, typo_suggestion: true },
      ],
      flags: ['TYPO_CONTACT_NAME'],
      pending_questions: [],
    });
  const env = { addressBook: [ALICE] };

  it('asks "Did you mean your contact Alice?" even though the planner already used her', async () => {
    const r = await runAccessLayer(nameIntake('req-name-1', 1), [], [], 1, { plannerClient: namePlanner(), handleTable: new HandleTable('n1'), resolverEnv: env });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toBe('Did you mean your contact Alice? No saved contact has the name you typed.');
    expect(r.pending_clarification).toEqual({
      slot: 'recipient',
      role: 'PAYEE',
      options: [{ candidate_id: 'typo-contact:c-alice', label: `Alice (${ALICE.address})`, kind: 'ADDRESS' }],
    });
  });

  it('"yes" pays Alice, keeping the provenance of her contact (saved from a paste: still untrusted)', async () => {
    const table = new HandleTable('n2');
    await runAccessLayer(nameIntake('req-name-2', 1), [], [], 1, { plannerClient: namePlanner(), handleTable: table, resolverEnv: env });
    const r = await runAccessLayer(nameIntake('req-name-2', 2), [], [], 2, {
      plannerClient: namePlanner(),
      handleTable: table,
      resolverEnv: env,
      clarifications: [{ slot: 'recipient', candidate_id: 'typo-contact:c-alice' }],
    });
    expect(r.resolver_flags).not.toContain('CONFLICTING_VALUES');
    expect(r.slots.recipient).toMatchObject({ value: ALICE.address, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' });
  });

  it('no answer, no payment: a later turn asks again', async () => {
    const table = new HandleTable('n3');
    await runAccessLayer(nameIntake('req-name-3', 1), [], [], 1, { plannerClient: namePlanner(), handleTable: table, resolverEnv: env });
    const r = await runAccessLayer(nameIntake('req-name-3', 2), [], [], 2, { plannerClient: namePlanner(), handleTable: table, resolverEnv: env });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.pending_clarification?.slot).toBe('recipient');
  });
});
