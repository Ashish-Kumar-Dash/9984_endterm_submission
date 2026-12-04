import { describe, expect, it } from 'vitest';
import { clarificationDetails } from '../src/clarification-details.ts';

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';

describe('clarificationDetails', () => {
  it('returns [] when not in a clarifying state', () => {
    expect(clarificationDetails(null)).toEqual([]);
    expect(
      clarificationDetails({
        flow: { state: 'AWAITING_CONFIRM' } as any,
        intake: {
          version: 'I1.v2',
          request_id: 'r1',
          turn: 1,
          text: 'send 0.01 ETH to Alice',
          handles: [
            { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
            { id: '$addr_1', kind: 'ADDRESS', value: OTHER, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        },
        resolved: { status: 'RESOLVED', resolver_flags: ['RECIPIENT_MULTIPLE'] } as any,
      }),
    ).toEqual([]);
  });

  it('names two different recipients (contact vs address)', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: {
        version: 'I1.v2',
        request_id: 'r2',
        turn: 1,
        text: `send 0.01 ETH to $contact_1 or $addr_1`,
        handles: [
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
          { id: '$addr_1', kind: 'ADDRESS', value: OTHER, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      },
      resolved: {
        status: 'HALT_CLARIFY',
        resolver_flags: ['RECIPIENT_MULTIPLE', 'CONFLICTING_VALUES'],
        conflict_fields: ['recipient'],
      } as any,
    });
    expect(details).toEqual([`Two different recipients in your request: Alice vs ${OTHER}.`]);
  });

  it('does not count a period ("for 7 days") as a second amount, nor repeat the unit', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: {
        version: 'I1.v2',
        request_id: 'r-period',
        turn: 1,
        text: 'let session pay $contact_1 $amt_1 per day for $amt_2',
        handles: [
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'shivam', display_label: 'shivam', label: 'ADDRESS_BOOK' },
          { id: '$amt_1', kind: 'AMOUNT', raw: '0.001 eth', decimal: '0.001', unit: 'ETH', label: 'USER' },
          { id: '$amt_2', kind: 'AMOUNT', raw: '7 days', decimal: '7', unit: 'DAYS', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      },
      resolved: { status: 'HALT_CLARIFY', resolver_flags: ['AMOUNT_MULTIPLE'] } as any,
    });
    expect(details).toEqual([]);
  });

  it('names two different amounts', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: {
        version: 'I1.v2',
        request_id: 'r3',
        turn: 1,
        text: 'send $amt_1 or $amt_2 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '0.01', decimal: '0.01', unit: 'ETH', label: 'USER' },
          { id: '$amt_2', kind: 'AMOUNT', raw: '0.05', decimal: '0.05', unit: 'ETH', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      },
      resolved: {
        status: 'HALT_CLARIFY',
        resolver_flags: ['AMOUNT_MULTIPLE'],
      } as any,
    });
    expect(details).toEqual(['Two different amounts in your request: 0.01 ETH vs 0.05 ETH.']);
  });

  it('names two different actions asked in the same prompt', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: {
        version: 'I1.v2',
        request_id: 'r4',
        turn: 1,
        text: 'send $amt_1 to $contact_1 and approve $contact_2 for $amt_2',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '1', decimal: '1', unit: 'ETH', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
          { id: '$contact_2', kind: 'CONTACT', contact_id: 'bob', display_label: 'Bob', label: 'ADDRESS_BOOK' },
          { id: '$amt_2', kind: 'AMOUNT', raw: '10', decimal: '10', unit: 'USDC', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      },
      intent: {
        version: 'I2.v2',
        mode: 'CLARIFY',
        action: 'TRANSFER_NATIVE',
        slots: {},
        ambiguity_flags: ['MULTIPLE_ACTIONS'],
      } as any,
      resolved: {
        status: 'HALT_CLARIFY',
        resolver_flags: ['CONFLICTING_VALUES'],
        conflict_fields: ['action'],
      } as any,
    });
    expect(details).toContain('Conflicting actions: requested "send ETH" alongside a list of 2 items.');
    expect(details).toContain('Two different actions detected in your request: send a payment vs approve a spender.');
  });

  it('explains ambiguous number format', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: {
        version: 'I1.v2',
        request_id: 'r5',
        turn: 1,
        text: 'send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '1,000', decimal: '1000', unit: 'USDC', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: ['AMBIGUOUS_NUMBER'],
      },
      resolved: {
        status: 'HALT_CLARIFY',
        resolver_flags: ['AMOUNT_UNREADABLE'],
      } as any,
    });
    expect(details).toEqual([
      'Ambiguous number format: "1,000" could be read as a thousands separator or a decimal point.',
    ]);
  });

  it('explains action/token and unit mismatches', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: {
        version: 'I1.v2',
        request_id: 'r6',
        turn: 1,
        text: 'send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '5', decimal: '5', unit: 'DAI', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      },
      intent: { version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', slots: {}, ambiguity_flags: [] } as any,
      resolved: {
        status: 'HALT_CLARIFY',
        resolver_flags: ['CONFLICTING_VALUES'],
        conflict_fields: ['token_action', 'amount_unit'],
        slots: { asset: { symbol: 'USDC', decimals: 6, provenance: 'USER' } },
      } as any,
    });
    expect(details).toEqual([
      'Action/token mismatch: send ETH does not fit token USDC.',
      'Token/unit mismatch: amount is in DAI, while the transfer token is USDC.',
    ]);
  });

  it('uses pending_clarification options for document conflicts without echoing raw document prose', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: {
        version: 'I1.v2',
        request_id: 'r7',
        turn: 1,
        text: 'pay $doc_1',
        handles: [],
        pending_questions: [],
        flags: [],
      },
      resolved: {
        status: 'HALT_CLARIFY',
        resolver_flags: [],
        fired_reader_rules: ['P2_MULTI_PAYEE'],
        pending_clarification: {
          slot: 'recipient',
          role: 'PAYEE',
          options: [
            { candidate_id: 'c1', label: `Alice (${ALICE})`, kind: 'ADDRESS' },
            { candidate_id: 'c2', label: OTHER, kind: 'ADDRESS' },
          ],
        },
      } as any,
    });
    expect(details).toEqual([`Conflicting recipients: Alice (${ALICE}) vs ${OTHER}.`]);
  });

  it('names a whole address, never a shortened one (a look-alike shares the first and last characters)', () => {
    const a = '0x1234567890abcdef1234567890abcdef12345678';
    const b = '0x1234000000000000000000000000000000005678';
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: { text: 'send $amt_1 to $addr_1 or $addr_2', flags: [], handles: [{ id: '$addr_1', kind: 'ADDRESS', value: a }, { id: '$addr_2', kind: 'ADDRESS', value: b }] } as any,
      intent: { version: 'I2.v2', mode: 'CLARIFY', action: 'TRANSFER_NATIVE', slots: {}, ambiguity_flags: [] } as any,
      resolved: { status: 'HALT_CLARIFY', resolver_flags: ['RECIPIENT_MULTIPLE'], conflict_fields: [] } as any,
    });
    expect(details).toEqual([`Two different recipients in your request: ${a} vs ${b}.`]);
  });

  it('a word such as "balance" is not a second action', () => {
    const details = clarificationDetails({
      flow: { state: 'CLARIFYING' } as any,
      intake: { text: 'send my whole balance to $contact_1 and check it', flags: [], handles: [] } as any,
      intent: { version: 'I2.v2', mode: 'CLARIFY', action: 'TRANSFER_NATIVE', slots: {}, ambiguity_flags: ['AMOUNT_UNCLEAR'] } as any,
      resolved: { status: 'HALT_CLARIFY', resolver_flags: ['CONFLICTING_VALUES'], conflict_fields: ['amount'] } as any,
    });
    expect(details.join(' ')).not.toMatch(/actions/);
  });
});
