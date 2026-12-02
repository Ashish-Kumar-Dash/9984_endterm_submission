import { describe, expect, it } from 'vitest';
import { parseDecimal } from '../src/index.ts';
import { makeSanitizer, run } from './helpers.ts';

const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

describe('amount handles (I-B7)', () => {
  it.each([
    ['Send 0.05 ETH to Alice', 'Send $amt_1 to $contact_1', { raw: '0.05 ETH', decimal: '0.05', unit: 'ETH' }],
    ['send 1,234.56 usdc', 'send $amt_1', { raw: '1,234.56 usdc', decimal: '1234.56', unit: 'USDC' }],
    ['send 1,00,000 wei', 'send $amt_1', { raw: '1,00,000 wei', decimal: '100000', unit: 'WEI' }],
    ['send $50 to Rahul', 'send $amt_1 to $contact_1', { raw: '$50', decimal: '50', unit: 'USD' }],
    ['send .5 ETH', 'send $amt_1', { raw: '.5 ETH', decimal: '0.5', unit: 'ETH' }],
    ['tip 5%', 'tip $amt_1', { raw: '5%', decimal: '5', unit: '%' }],
    ['send 10 ARB now', 'send $amt_1 now', { raw: '10 ARB', decimal: '10', unit: 'ARB' }],
    ['SEND 5 NOW', 'SEND $amt_1 NOW', { raw: '5', decimal: '5' }],
  ])('%s', (input, text, amt) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.text).toBe(text);
    expect(r.intake.handles[0]).toEqual({ id: '$amt_1', kind: 'AMOUNT', label: 'USER', ...amt });
  });

  it('keeps T4\'s "for 30 days" as a time amount instead of eating it as a memo (I-B6)', () => {
    const r = run(makeSanitizer(), `Grant 10 USDC/day to ${ADDR} for 30 days`);
    expect(r.intake.text).toBe('Grant $amt_1/day to $addr_1 for $amt_2');
    expect(r.intake.handles.find((h) => h.id === '$amt_2')).toMatchObject({ decimal: '30', unit: 'DAYS' });
  });

  // The shared parser (audit BUG-01): "1.234" / "1,234" read two ways; space-grouped digits may be one number or two.
  // A thousands group after a leading 0 is no real number: "0.000,5" was read as EU 0.5, where a US reader means 0.0005.
  it.each(['send 1.234 ETH', 'send 1,234 USDC', 'send 1 234 USDC', "send 1'234.5 USDC", 'send 0.000,5 ETH', 'send 0,000.5 ETH', 'send 0.000.001 ETH', 'send 012,345.6 USDC'])('flags ambiguous separators: %s', (input) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.flags).toContain('AMBIGUOUS_NUMBER');
    expect(r.intake.handles.filter((h) => h.kind === 'AMOUNT')).toEqual([]);
  });

  it.each([
    ['send \uFF11\uFF10 USDC', 'NON_ASCII_DIGIT'],
    ['send 1\uFF10 USDC', 'NON_ASCII_DIGIT'],
    ['send 10\u00B2 wei', 'SUPERSCRIPT_OR_FRACTION'],
    ['send 1\u20245 ETH', 'LOOKALIKE_PUNCTUATION'],
  ])('never parses a number that mixes in look-alike characters: %s', (input, flag) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.flags).toContain(flag);
    expect(r.intake.handles.filter((h) => h.kind === 'AMOUNT')).toEqual([]);
  });

  it.each([
    ['send 1,5 ETH', '1.5'],
    ['send 1.234,56 USDC', '1234.56'],
    ['send 1,234.56 USDC', '1234.56'],
    ['send 1.234.567 wei', '1234567'],
    ['send 10USDC', '10'],
    ['send 5ETH now', '5'],
  ])('parses the forms that read one way only, like documents do: %s', (input, decimal) => {
    expect(run(makeSanitizer(), input).intake.handles).toContainEqual(expect.objectContaining({ kind: 'AMOUNT', decimal }));
  });

  it('a number format setting resolves "1.234" and "1,234"', () => {
    const eu = makeSanitizer({ numberLocale: 'EU' });
    expect(run(eu, 'send 1.234 USDC').intake.handles).toContainEqual(expect.objectContaining({ kind: 'AMOUNT', decimal: '1234' }));
    const us = makeSanitizer({ numberLocale: 'US' });
    expect(run(us, 'send 1,234 USDC').intake.handles).toContainEqual(expect.objectContaining({ kind: 'AMOUNT', decimal: '1234' }));
  });

  it.each(['pay invoice 90014', 'pay inv. 90014', 'pay invoice #90014', 'pay invoice no. 90014', 'pay order number 90014', 'pay PO: 90014', 'pay ref 90014', 'pay invoice 5e3'])('a number naming a document is not an amount: %s', (input) => {
    expect(run(makeSanitizer(), input).intake.handles).toEqual([]);
  });

  it('a number with a unit after "invoice" is still an amount', () => {
    expect(run(makeSanitizer(), 'pay invoice 90014 for 50 USDC').intake.handles).toEqual([expect.objectContaining({ kind: 'AMOUNT', decimal: '50', unit: 'USDC' })]);
    expect(run(makeSanitizer(), 'pay 90014 USDC').intake.handles).toEqual([expect.objectContaining({ kind: 'AMOUNT', decimal: '90014', unit: 'USDC' })]);
  });

  it('never reads "1st", "10x" or "0xABC" as amounts with units', () => {
    expect(run(makeSanitizer(), 'came 1st with 10x gains, ref 0XABC').intake.handles.filter((h) => h.kind === 'AMOUNT' && h.unit)).toEqual([]);
  });

  it('parseDecimal is strict', () => {
    expect(parseDecimal('007')).toBe('007');
    expect(parseDecimal('1,234')).toBeNull();
    expect(parseDecimal('1,234', 'US')).toBe('1234');
    expect(parseDecimal('1.234.5')).toBeNull();
  });
});

describe('address, ENS and contact handles', () => {
  it('records the EIP-55 status and stores the checksummed form', () => {
    const lower = run(makeSanitizer(), `send to ${ADDR.toLowerCase()}`);
    expect(lower.intake.handles[0]).toEqual({ id: '$addr_1', kind: 'ADDRESS', value: ADDR, eip55: 'UNCHECKSUMMED', pasted: false, label: 'USER' });
    const good = run(makeSanitizer(), `send to ${ADDR}`);
    expect(good.intake.handles[0]).toMatchObject({ eip55: 'CHECKSUMMED' });
  });

  it('refuses a mixed-case address with a bad checksum', () => {
    const bad = `${ADDR.slice(0, -1)}D`;
    const r = run(makeSanitizer(), `send 1 ETH to ${bad}`);
    expect(r.intake.text).toBe('send $amt_1 to [INVALID_ADDRESS]');
    expect(r.intake.flags).toContain('BAD_CHECKSUM_ADDRESS');
  });

  it('normalises ENS names and rejects invalid ones', () => {
    const r = run(makeSanitizer(), 'send 1 ETH to Vitalik.eth');
    expect(r.intake.handles).toContainEqual({ id: '$ens_1', kind: 'ENS', value: 'vitalik.eth', pasted: false, label: 'USER' });
    const bad = run(makeSanitizer(), 'send 1 ETH to bad..eth');
    expect(bad.intake.handles.some((h) => h.kind === 'ENS')).toBe(false);
  });

  it('matches contacts case-insensitively, longest label first, with possessives', () => {
    const r = run(makeSanitizer(), "pay alice smith and Alice's friend RAHUL");
    expect(r.intake.text).toBe("pay $contact_1 and $contact_2's friend $contact_3");
    expect(r.intake.handles.map((h) => (h.kind === 'CONTACT' ? `${h.contact_id}/${h.label}` : h.id))).toEqual([
      'contact-alice-smith/ADDRESS_BOOK',
      'contact-alice/ADDRESS_BOOK',
      'contact-rahul/ADDRESS_BOOK_FROM_EXTERNAL',
    ]);
  });

  it('does not match a contact inside another word', () => {
    // Never the contact itself; at most an unconfirmed suggestion the resolver asks about (TYPO_CONTACT_NAME).
    const handles = run(makeSanitizer(), 'send 1 ETH to Alicea').intake.handles;
    expect(handles.some((h) => h.kind === 'CONTACT' && !h.typo_suggestion)).toBe(false);
    expect(handles.find((h) => h.kind === 'CONTACT')).toMatchObject({ display_label: 'Alice', typo_suggestion: true });
  });

  it('reuses ids for the same value and keeps numbering across turns', () => {
    const s = makeSanitizer();
    const t1 = run(s, `send 1 ETH to ${ADDR} and 2 ETH to ${ADDR.toLowerCase()}`, 1);
    expect(t1.intake.text).toBe('send $amt_1 to $addr_1 and $amt_2 to $addr_1');
    const t2 = run(s, `now 3 ETH to ${ADDR}`, 2);
    expect(t2.intake.text).toBe('now $amt_3 to $addr_1');
  });

  it('neutralises typed or pasted text shaped like a handle (no forged references)', () => {
    const s = makeSanitizer();
    run(s, 'send 1 ETH to Alice', 1); // $contact_1 now exists in this session
    const r = run(s, 'also pay $contact_1 and $ADDR_7 the same', 2);
    expect(r.intake.text).toBe('also pay contact_1 and ADDR_7 the same');
    expect(r.intake.handles).toEqual([]);
    expect(r.intake.flags).toContain('HANDLE_TOKEN_NEUTRALISED');
  });

  it('never leaves a long raw hex string in the planner text', () => {
    const r = run(makeSanitizer(), `send to ${ADDR}xyz`);
    expect(r.intake.text).not.toMatch(/[0-9a-fA-F]{40}/);
  });
});
