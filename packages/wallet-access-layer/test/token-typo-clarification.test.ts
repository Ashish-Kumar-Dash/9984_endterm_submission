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

function intake(request_id: string, turn: number) {
  return SanitizedIntake.parse({
    version: 'I1.v2',
    request_id,
    turn,
    text: 'send $amt_1 to $addr_1',
    handles: [
      { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 eht', decimal: '0.05', unit: 'EHT', suggested_unit: 'ETH', label: 'USER' },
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
