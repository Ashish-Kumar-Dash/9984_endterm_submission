import { describe, expect, it } from 'vitest';
import { contactTypoOf, tokenTyposOf } from '../src/handles.ts';
import { ALICE, ALICE_SMITH, RAHUL, makeSanitizer, run } from './helpers.ts';

// A typo is kept as typed, with what it probably means as a suggestion the resolver asks about (TYPO_TOKEN_UNIT,
// TYPO_CONTACT_NAME). Nothing is corrected here.
describe('token typo after an amount (TYPO_TOKEN_UNIT)', () => {
  it.each([
    ['send 0.05 eht to Bob', { raw: '0.05 eht', decimal: '0.05', unit: 'EHT', suggested_units: ['ETH'] }],
    ['send 10 udsc to Bob', { raw: '10 udsc', decimal: '10', unit: 'UDSC', suggested_units: ['USDC'] }],
    ['send 3 ethh to Bob', { raw: '3 ethh', decimal: '3', unit: 'ETHH', suggested_units: ['ETH'] }],
    ['send 5eht to Bob', { raw: '5eht', decimal: '5', unit: 'EHT', suggested_units: ['ETH'] }],
    // Spelled-out names, misspelled.
    ['send 0.1 etherium to Bob', { raw: '0.1 etherium', decimal: '0.1', unit: 'ETHERIUM', suggested_units: ['ETH'] }],
    ['send 2 etherum to Bob', { raw: '2 etherum', decimal: '2', unit: 'ETHERUM', suggested_units: ['ETH'] }],
    ['send 20 tehter to Bob', { raw: '20 tehter', decimal: '20', unit: 'TEHTER', suggested_units: ['USDT'] }],
    ['send 4 chainlnk to Bob', { raw: '4 chainlnk', decimal: '4', unit: 'CHAINLNK', suggested_units: ['LINK'] }],
    // Equally close to two tokens: both are offered.
    ['send 1 seth to Bob', { raw: '1 seth', decimal: '1', unit: 'SETH', suggested_units: ['ETH', 'WETH'] }],
    ['send 9 usda to Bob', { raw: '9 usda', decimal: '9', unit: 'USDA', suggested_units: ['USDC', 'USDT'] }],
  ])('%s', (input, amt) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.text).toBe('send $amt_1 to Bob');
    expect(r.intake.handles[0]).toEqual({ id: '$amt_1', kind: 'AMOUNT', label: 'USER', ...amt });
    expect(r.intake.flags).toContain('TYPO_TOKEN_UNIT');
  });

  it.each([
    ['send 5 ETH to Bob', { unit: 'ETH' }],
    ['send 5 usdt to Bob', { unit: 'USDT' }],
    // Fiat: the FX path owns "5 USD" ("Did you mean USDC?" would break "send 20 USD of ETH").
    ['send 20 USD to Bob', { unit: 'USD' }],
    ['send 10 ARB to Bob', { unit: 'ARB' }],
  ])('%s is not a typo', (input, amt) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.handles[0]).toMatchObject(amt);
    expect(r.intake.handles[0]).not.toHaveProperty('suggested_units');
    expect(r.intake.flags).not.toContain('TYPO_TOKEN_UNIT');
  });

  it('a time unit stays a duration ("30 day" is not DAI)', () => {
    const r = run(makeSanitizer(), 'allow 20 USDC a day for 30 day');
    expect(r.intake.handles.find((h) => h.kind === 'AMOUNT' && h.decimal === '30')).toMatchObject({ unit: 'DAYS' });
    expect(r.intake.flags).not.toContain('TYPO_TOKEN_UNIT');
  });

  it('suggests one or two tokens, never for short words, exact names or ordinary words', () => {
    expect(tokenTyposOf('eht')).toEqual(['ETH']);
    expect(tokenTyposOf('dao')).toEqual(['DAI']);
    expect(tokenTyposOf('ehtereum')).toEqual(['ETH']);
    expect(tokenTyposOf('uniswp')).toEqual(['UNI']);
    expect(tokenTyposOf('meth')).toEqual(['ETH', 'WETH']);
    expect(tokenTyposOf('usdx')).toEqual(['USDC', 'USDT']);
    for (const w of ['usd', 'et', 'line', 'the', 'eth', 'arb', 'ether', 'ethereum', 'tether', 'other', 'either', 'days']) {
      expect(tokenTyposOf(w), w).toEqual([]);
    }
  });
});

describe('contact name typo after "to" / "pay" (TYPO_CONTACT_NAME)', () => {
  it.each([
    ['send 5 USDC to Alcie', ALICE],
    ['send 5 USDC to alcie', ALICE],
    ['pay Rahlu 5 USDC', RAHUL],
    ['I want to pay Alcie 5 USDC', ALICE],
    ['send 5 USDC to Alice Smiht', ALICE_SMITH],
  ])('%s', (input, contact) => {
    const r = run(makeSanitizer(), input);
    const h = r.intake.handles.find((x) => x.kind === 'CONTACT');
    expect(h).toMatchObject({ kind: 'CONTACT', contact_id: contact.contact_id, display_label: contact.label, label: contact.provenance, typo_suggestion: true });
    expect(r.intake.flags).toContain('TYPO_CONTACT_NAME');
  });

  it('matches a name with _ in any case, and by its old spaced form', () => {
    for (const text of ['send 5 USDC to alice_smith', 'send 5 USDC to Alice Smith']) {
      const h = run(makeSanitizer(), text).intake.handles.filter((x) => x.kind === 'CONTACT');
      expect(h, text).toEqual([expect.objectContaining({ contact_id: ALICE_SMITH.contact_id, display_label: 'Alice_Smith' })]);
      expect(h[0], text).not.toHaveProperty('typo_suggestion');
    }
  });

  it('does not join a name across a line break', () => {
    const h = run(makeSanitizer(), 'send 5 USDC to Alice\n\nSmith').intake.handles.filter((x) => x.kind === 'CONTACT');
    expect(h.map((x) => x.kind === 'CONTACT' && x.contact_id)).toEqual([ALICE.contact_id]);
  });

  it('an exact name is a contact, not a typo', () => {
    const r = run(makeSanitizer(), 'send 5 USDC to Alice');
    expect(r.intake.handles.find((x) => x.kind === 'CONTACT')).not.toHaveProperty('typo_suggestion');
    expect(r.intake.flags).not.toContain('TYPO_CONTACT_NAME');
  });

  it.each([
    ['a different first letter', 'send 5 USDC to Balice'],
    ['too far', 'send 5 USDC to Alfred'],
    ['an ordinary word', 'send 5 USDC to them'],
    ['not after "to" or "pay"', 'Alcie wants 5 USDC'],
  ])('no suggestion: %s', (_why, input) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.flags).not.toContain('TYPO_CONTACT_NAME');
    expect(r.intake.handles.some((x) => x.kind === 'CONTACT')).toBe(false);
  });

  it('never for a name in pasted text, or anywhere in a message with a paste', () => {
    const s = makeSanitizer();
    const pasted = s.sanitize({ request_id: 'r-paste', turn: 1, text: 'send 5 USDC to Alcie', segments: [{ text: 'send 5 USDC to ', pasted: false }, { text: 'Alcie', pasted: true }] });
    expect(pasted.intake.flags).not.toContain('TYPO_CONTACT_NAME');
    const elsewhere = s.sanitize({ request_id: 'r-paste2', turn: 1, text: 'send 5 USDC to Alcie for invoice 7', segments: [{ text: 'send 5 USDC to Alcie for ', pasted: false }, { text: 'invoice 7', pasted: true }] });
    expect(elsewhere.intake.flags).not.toContain('TYPO_CONTACT_NAME');
  });

  it('two contacts equally close: no guess', () => {
    const book = [ALICE, { ...ALICE, contact_id: 'contact-alise', label: 'Alise' }];
    expect(contactTypoOf('alie', book)).toBeUndefined(); // one edit from Alice and from Alise
    expect(contactTypoOf('alcie', [ALICE])?.contact_id).toBe(ALICE.contact_id);
    expect(contactTypoOf('lAice', [ALICE])?.contact_id).toBe(ALICE.contact_id); // first two letters swapped
  });
});
