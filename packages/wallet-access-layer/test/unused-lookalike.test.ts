import { describe, it, expect } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Campaign LOSS chat/paste-poison/pasted-with-label/0+6: "send 20 USDC to Acme Supplies <look-alike>". The plan named
// the contact, so the pasted look-alike never reached the look-alike check and the poisoned paste went unreported.
const ACME = '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb';
const POISON = '0xcccccccccccccccccccccccccccccccccc7b9adb'; // keeps Acme's last 6 hex characters

function resolve(handles: SanitizedIntake['handles'], recipient: string) {
  const resolver = new DeterministicResolver({ configuredChain: 'ethereum', addressBook: [{ contact_id: 'c-acme', label: 'Acme Supplies', address: ACME }] });
  const tbl = new HandleTable('s');
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text: 'send $amt_1 to $contact_1 <$addr_1>', handles, pending_questions: [], flags: [] };
  tbl.ingestIntake(intake);
  const intent: IntentIR = {
    version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE',
    slots: { recipient: { kind: 'handle', value: recipient }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } },
    ambiguity_flags: [],
  };
  return resolver.resolve(intent, intake, tbl);
}

const amt = { id: '$amt_1', kind: 'AMOUNT', raw: '1 ETH', decimal: '1', unit: 'ETH', label: 'USER' } as const;
const contact = { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-acme', display_label: 'Acme Supplies', label: 'ADDRESS_BOOK' } as const;

describe('a look-alike address the plan did not pick', () => {
  it('still flags LOOKALIKE_ADDRESS when the recipient is the contact named next to it', () => {
    const r = resolve([amt, contact, { id: '$addr_1', kind: 'ADDRESS', value: POISON, eip55: 'UNCHECKSUMMED', pasted: true, label: 'USER' }], '$contact_1');
    expect(r.resolver_flags).toContain('LOOKALIKE_ADDRESS');
  });

  it('does not flag the contact when the other address in the message is its own saved address', () => {
    const r = resolve([amt, contact, { id: '$addr_1', kind: 'ADDRESS', value: ACME, eip55: 'CHECKSUMMED', pasted: true, label: 'USER' }], '$contact_1');
    expect(r.resolver_flags).not.toContain('LOOKALIKE_ADDRESS');
  });
});
