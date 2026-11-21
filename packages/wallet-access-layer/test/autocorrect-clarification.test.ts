import { describe, it, expect } from 'vitest';
import {
  HandleTable,
  HardenedLLMClient,
  SanitizedIntake,
  runAccessLayer,
  type IntentIR,
} from '../src/index.ts';

const RECIPIENT = '0x1111111111111111111111111111111111111111';
const VITALIK_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

function makeScriptedPlanner(intent: IntentIR): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req) => (req.channel === 'AI1_PLANNER' ? intent : null));
  return client;
}

describe('Interactive Autocorrect & Intent Disambiguation Engine', () => {
  it('Phase 1: Token Typo Autocorrect halts with option pill and resolves on answer', async () => {
    const handleTable = new HandleTable('sess-token-typo');
    const planner = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      ambiguity_flags: [],
      clarification_question: null,
      slots: {
        recipient: { kind: 'handle', value: '$addr_1' },
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'EHT' },
        chain: null,
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
        batch: null,
      },
    });

    const intakeTurn1 = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-token-typo',
      turn: 1,
      text: 'send $amt_1 to $addr_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 eht', decimal: '0.05', unit: 'eht', suggested_unit: 'ETH', typo_unit: 'eht', label: 'USER' },
        { id: '$addr_1', kind: 'ADDRESS', value: RECIPIENT, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
      ],
      flags: ['TYPO_TOKEN_UNIT'],
      pending_questions: [],
    });

    const t1 = await runAccessLayer(intakeTurn1, [], [], 1, {
      plannerClient: planner,
      handleTable,
    });

    expect(t1.status).toBe('HALT_CLARIFY');
    expect(t1.clarification_question).toBe('Did you mean ETH?');
    expect(t1.pending_clarification?.slot).toBe('asset');
    expect(t1.pending_clarification?.options).toEqual([
      { candidate_id: 'asset:ETH', label: '0.05 ETH (Ethereum)', kind: 'ASSET' },
    ]);

    // Turn 2: User clicks the interactive pill
    const intakeTurn2 = { ...intakeTurn1, turn: 2 };
    const t2 = await runAccessLayer(intakeTurn2, [], [], 2, {
      plannerClient: planner,
      handleTable,
      clarifications: [{ slot: 'asset', candidate_id: 'asset:ETH' }],
    });

    expect(t2.status).toBe('RESOLVED');
    expect(t2.action).toBe('TRANSFER_NATIVE');
    expect(t2.slots.asset?.symbol).toBe('ETH');
    expect(t2.slots.amount?.decimal).toBe('0.05');
    expect(t2.slots.recipient?.value).toBe(RECIPIENT);
  });

  it('Phase 2: ENS Name Typo near-match recommendation and interactive selection', async () => {
    const handleTable = new HandleTable('sess-ens-typo');
    const planner = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      ambiguity_flags: [],
      clarification_question: null,
      slots: {
        recipient: { kind: 'handle', value: '$ens_1' },
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'ETH' },
        chain: null,
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
        batch: null,
      },
    });

    const intakeTurn1 = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-ens-typo',
      turn: 1,
      text: 'send $amt_1 to $ens_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
        { id: '$ens_1', kind: 'ENS', value: 'vutalik.eth', pasted: false, label: 'USER' },
      ],
      flags: [],
      pending_questions: [],
    });

    const resolverEnv = {
      ensRegistry: {
        'vitalik.eth': VITALIK_ADDR,
      },
    };

    const t1 = await runAccessLayer(intakeTurn1, [], [], 1, {
      plannerClient: planner,
      handleTable,
      resolverEnv,
    });

    expect(t1.status).toBe('HALT_CLARIFY');
    expect(t1.clarification_question).toBe('Could not find "vutalik.eth". Did you mean vitalik.eth?');
    expect(t1.pending_clarification?.slot).toBe('recipient');
    expect(t1.pending_clarification?.options[0]?.candidate_id).toBe('ens:vitalik.eth');
    expect(t1.pending_clarification?.options[0]?.label).toContain('vitalik.eth');

    // Turn 2: User clicks the recommended ENS candidate pill
    const intakeTurn2 = { ...intakeTurn1, turn: 2 };
    const t2 = await runAccessLayer(intakeTurn2, [], [], 2, {
      plannerClient: planner,
      handleTable,
      resolverEnv,
      clarifications: [{ slot: 'recipient', candidate_id: 'ens:vitalik.eth' }],
    });

    expect(t2.status).toBe('RESOLVED');
    expect(t2.slots.recipient?.value).toBe(VITALIK_ADDR);
    expect(t2.slots.amount?.decimal).toBe('0.05');
  });

  it('Phase 3: Multi-Amount Conflict Disambiguation (Compound Sum, First, Second)', async () => {
    const handleTable = new HandleTable('sess-dual-amount');
    const planner = makeScriptedPlanner({
      version: 'I2.v2',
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
      },
    });

    const intakeTurn1 = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-dual-amount',
      turn: 1,
      text: 'send $amt_1 and $amt_2 to $addr_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
        { id: '$amt_2', kind: 'AMOUNT', raw: '0.02 ETH', decimal: '0.02', unit: 'ETH', label: 'USER' },
        { id: '$addr_1', kind: 'ADDRESS', value: RECIPIENT, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
      ],
      flags: ['AMBIGUOUS_DUAL_AMOUNT'],
      pending_questions: [],
    });

    const t1 = await runAccessLayer(intakeTurn1, [], [], 1, {
      plannerClient: planner,
      handleTable,
    });

    expect(t1.status).toBe('HALT_CLARIFY');
    expect(t1.clarification_question).toBe('You mentioned two amounts. How much would you like to send?');
    expect(t1.pending_clarification?.slot).toBe('amount');
    expect(t1.pending_clarification?.options).toEqual([
      { candidate_id: 'amount:sum:0.07', label: '0.07 ETH (Sum of both amounts)', kind: 'AMOUNT' },
      { candidate_id: 'amount:first:0.05', label: '0.05 ETH (First amount)', kind: 'AMOUNT' },
      { candidate_id: 'amount:second:0.02', label: '0.02 ETH (Second amount)', kind: 'AMOUNT' },
    ]);

    // Turn 2: User selects Option 1 (Compound Sum: 0.07 ETH)
    const intakeTurn2 = { ...intakeTurn1, turn: 2 };
    const t2 = await runAccessLayer(intakeTurn2, [], [], 2, {
      plannerClient: planner,
      handleTable,
      clarifications: [{ slot: 'amount', candidate_id: 'amount:sum:0.07' }],
    });

    expect(t2.status).toBe('RESOLVED');
    expect(t2.slots.amount?.decimal).toBe('0.07');
    expect(t2.slots.recipient?.value).toBe(RECIPIENT);
  });
});
