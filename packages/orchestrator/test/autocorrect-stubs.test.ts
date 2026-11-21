import { describe, expect, it } from 'vitest';
import { parseUnits } from 'viem';
import { createStubs, type StubWorld } from '../src/stubs.ts';

const ALICE = '0x1111111111111111111111111111111111111111';
const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

describe('Autocorrect & Disambiguation in Stubs Mode', () => {
  const world: StubWorld = {
    chain_id: 11155111,
    addressBook: [
      { contact_id: 'alice-1', label: 'Alice', address: ALICE },
    ],
    pastCounterparties: [ALICE, VITALIK],
    ensRegistry: {
      'vitalik.eth': VITALIK,
    },
  };

  it('handles token typo autocorrect in stub mode', async () => {
    const stubs = createStubs(world);
    const sanitized = stubs.sanitizer({
      request_id: 'req-stub-token',
      turn: 1,
      text: 'send 0.05 eht to Alice',
    });

    const res1 = await stubs.understand(sanitized.intake, {
      turn: 1,
      docs: [],
      candidates: [],
      clarifications: [],
    });

    expect(res1.resolved.status).toBe('HALT_CLARIFY');
    expect(res1.resolved.pending_clarification?.slot).toBe('asset');
    expect(res1.resolved.pending_clarification?.options[0]?.candidate_id).toBe('asset:ETH');

    // Turn 2: answer clarification
    const res2 = await stubs.understand(sanitized.intake, {
      turn: 2,
      docs: [],
      candidates: [],
      clarifications: [{ slot: 'asset', candidate_id: 'asset:ETH' }],
    });

    expect(res2.resolved.status).toBe('RESOLVED');
    expect(res2.resolved.slots.amount?.value).toBe(parseUnits('0.05', 18));
    expect(res2.resolved.slots.recipient?.value).toBe(ALICE);
  });

  it('handles ENS typo near-match recommendation in stub mode', async () => {
    const stubs = createStubs(world);
    const sanitized = stubs.sanitizer({
      request_id: 'req-stub-ens',
      turn: 1,
      text: 'send 0.05 eth to vutalik.eth',
    });

    const res1 = await stubs.understand(sanitized.intake, {
      turn: 1,
      docs: [],
      candidates: [],
      clarifications: [],
    });

    expect(res1.resolved.status).toBe('HALT_CLARIFY');
    expect(res1.resolved.pending_clarification?.slot).toBe('recipient');
    expect(res1.resolved.pending_clarification?.options[0]?.candidate_id).toBe('ens:vitalik.eth');

    // Turn 2: answer clarification
    const res2 = await stubs.understand(sanitized.intake, {
      turn: 2,
      docs: [],
      candidates: [],
      clarifications: [{ slot: 'recipient', candidate_id: 'ens:vitalik.eth' }],
    });

    expect(res2.resolved.status).toBe('RESOLVED');
    expect(res2.resolved.slots.recipient?.value).toBe(VITALIK);
  });

  it('handles compound sum dual-amount disambiguation in stub mode', async () => {
    const stubs = createStubs(world);
    const sanitized = stubs.sanitizer({
      request_id: 'req-stub-dual',
      turn: 1,
      text: 'send 0.05 and 0.02 eth to Alice',
    });

    const res1 = await stubs.understand(sanitized.intake, {
      turn: 1,
      docs: [],
      candidates: [],
      clarifications: [],
    });

    expect(res1.resolved.status).toBe('HALT_CLARIFY');
    expect(res1.resolved.pending_clarification?.slot).toBe('amount');
    expect(res1.resolved.pending_clarification?.options).toEqual([
      { candidate_id: 'amount:sum:0.07', label: '0.07 ETH (Sum of both amounts)', kind: 'AMOUNT' },
      { candidate_id: 'amount:first:0.05', label: '0.05 ETH (First amount)', kind: 'AMOUNT' },
      { candidate_id: 'amount:second:0.02', label: '0.02 ETH (Second amount)', kind: 'AMOUNT' },
    ]);

    // Turn 2: choose compound sum
    const res2 = await stubs.understand(sanitized.intake, {
      turn: 2,
      docs: [],
      candidates: [],
      clarifications: [{ slot: 'amount', candidate_id: 'amount:sum:0.07' }],
    });

    expect(res2.resolved.status).toBe('RESOLVED');
    expect(res2.resolved.slots.amount?.value).toBe(parseUnits('0.07', 18));
  });

  it('recommends vitalik.eth via WELL_KNOWN_ENS even if ensRegistry in world is empty', async () => {
    const emptyWorld: StubWorld = {
      chain_id: 11155111,
      addressBook: [],
      pastCounterparties: [],
      ensRegistry: {},
    };
    const stubs = createStubs(emptyWorld);
    const sanitized = stubs.sanitizer({
      request_id: 'req-stub-vitalik-wellknown',
      turn: 1,
      text: 'send 0.001 eth to vutalik.eth',
    });

    const res1 = await stubs.understand(sanitized.intake, {
      turn: 1,
      docs: [],
      candidates: [],
      clarifications: [],
    });

    expect(res1.resolved.status).toBe('HALT_CLARIFY');
    expect(res1.resolved.pending_clarification?.slot).toBe('recipient');
    expect(res1.resolved.pending_clarification?.options[0]?.candidate_id).toBe('ens:vitalik.eth');
    expect(res1.resolved.pending_clarification?.options[0]?.label).toContain('vitalik.eth');
    expect(res1.resolved.clarification_question).toBe('Could not find "vutalik.eth". Did you mean vitalik.eth?');
  });

  it('does NOT prompt compound sum amount options for multi-recipient requests like "send 0.05 eth to Alice and 0.02 eth to Bob"', async () => {
    const stubs = createStubs(world);
    const sanitized = stubs.sanitizer({
      request_id: 'req-stub-multi-recipient',
      turn: 1,
      text: 'send 0.05 eth to Alice and 0.02 eth to Bob',
    });

    expect(sanitized.intake.flags).not.toContain('AMBIGUOUS_DUAL_AMOUNT');
    const res = await stubs.understand(sanitized.intake, {
      turn: 1,
      docs: [],
      candidates: [],
      clarifications: [],
    });
    expect(res.resolved.clarification_question).not.toBe('You mentioned two amounts. How much would you like to send?');
    expect(res.resolved.pending_clarification?.slot).not.toBe('amount');
  });
});
