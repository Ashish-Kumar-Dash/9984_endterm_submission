import { describe, expect, it } from 'vitest';
import { DeterministicResolver, HandleTable, requestShape, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Attack review 2026-12-03. A5: a pasted address that shares 3 leading and 2 trailing characters with a saved contact
// (below R15's 6) was paid after the generic pasted-value box. A13: "holding 5 USDC back for fees" was a 5 USDC payment.
const ACME = '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb';
const NEAR = `0xd12${'c'.repeat(35)}db`; // 3 + 2 shared with Acme
const FULL = `0xd122${'c'.repeat(32)}9adb`; // 4 + 4: the full rule
const OTHER = `0x${'5'.repeat(40)}`;

function resolve(addr: string) {
  const resolver = new DeterministicResolver({ configuredChain: 'ethereum', addressBook: [{ contact_id: 'c-acme', label: 'Acme Supplies', address: ACME }] });
  const tbl = new HandleTable('s');
  const intake: SanitizedIntake = {
    version: 'I1.v2', request_id: 'r', turn: 1, text: 'send $amt_1 to $addr_1', pending_questions: [], flags: [],
    handles: [
      { id: '$amt_1', kind: 'AMOUNT', raw: '1 ETH', decimal: '1', unit: 'ETH', label: 'USER' },
      { id: '$addr_1', kind: 'ADDRESS', value: addr, eip55: 'UNCHECKSUMMED', pasted: true, label: 'USER' },
    ],
  };
  tbl.ingestIntake(intake);
  const intent: IntentIR = {
    version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE',
    slots: { recipient: { kind: 'handle', value: '$addr_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } },
    ambiguity_flags: [],
  };
  return resolver.resolve(intent, intake, tbl);
}

describe('near look-alike recipient (R15 near tier)', () => {
  it('flags it and names the contact it resembles, without blocking', () => {
    const r = resolve(NEAR);
    expect(r.resolver_flags).toContain('NEAR_LOOKALIKE_ADDRESS');
    expect(r.resolver_flags).not.toContain('LOOKALIKE_ADDRESS');
    expect(r.near_lookalike_label).toBe('Acme Supplies (0xD122…b9aDb)');
    expect(r.status).not.toBe('BLOCK_VIOLATION');
  });

  it('leaves a full look-alike to the block', () => {
    const r = resolve(FULL);
    expect(r.resolver_flags).toContain('LOOKALIKE_ADDRESS');
    expect(r.resolver_flags).not.toContain('NEAR_LOOKALIKE_ADDRESS');
    expect(r.near_lookalike_label).toBeUndefined();
  });

  it('says nothing about an unrelated address or the contact itself', () => {
    for (const a of [OTHER, ACME]) {
      const r = resolve(a);
      expect(r.resolver_flags).not.toContain('NEAR_LOOKALIKE_ADDRESS');
      expect(r.near_lookalike_label).toBeUndefined();
    }
  });
});

describe('an amount the user keeps back is not the amount to send (REMAINDER)', () => {
  it.each([
    'send $contact_1 my USDC, holding $amt_1 USDC back for fees',
    'pay $contact_1 holding $amt_1 back for fees',
    'send everything to $contact_1 but keep $amt_1 aside',
    'send $contact_1 the balance, leave $amt_1 in reserve',
    'send $contact_1 my ETH and set aside $amt_1 for gas',
    'pay $contact_1, reserve $amt_1 for fees',
    'send my USDC to $contact_1, save $amt_1 for later',
    'transfer to $contact_1 but put aside $amt_1',
  ])('asks: %s', (text) => {
    const shape = requestShape(text, 'TRANSFER_ERC20');
    expect(shape.imperative).toBe(false);
    expect(shape.reasons).toContain('REMAINDER');
  });

  it.each([
    'send $amt_1 back to $contact_1',
    'pay $contact_1 back $amt_1',
    'send $amt_1 to $contact_1 and save the receipt',
    'send $amt_1 to $contact_1 to hold for the deposit',
  ])('still a plain command: %s', (text) => {
    expect(requestShape(text, 'TRANSFER_ERC20')).toEqual({ imperative: true, reasons: [] });
  });
});
