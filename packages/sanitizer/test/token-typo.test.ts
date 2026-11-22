import { describe, expect, it } from 'vitest';
import { tokenTypoOf } from '../src/handles.ts';
import { makeSanitizer, run } from './helpers.ts';

// A unit one edit from a registry token is kept as typed, with the token as a suggestion the resolver asks about
// (TYPO_TOKEN_UNIT). Nothing is corrected here.
describe('token typo after an amount (TYPO_TOKEN_UNIT)', () => {
  it.each([
    ['send 0.05 eht to Alice', { raw: '0.05 eht', decimal: '0.05', unit: 'EHT', suggested_unit: 'ETH' }],
    ['send 10 udsc to Alice', { raw: '10 udsc', decimal: '10', unit: 'UDSC', suggested_unit: 'USDC' }],
    ['send 3 ethh to Alice', { raw: '3 ethh', decimal: '3', unit: 'ETHH', suggested_unit: 'ETH' }],
    ['send 5eht to Alice', { raw: '5eht', decimal: '5', unit: 'EHT', suggested_unit: 'ETH' }],
  ])('%s', (input, amt) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.text).toBe('send $amt_1 to $contact_1');
    expect(r.intake.handles[0]).toEqual({ id: '$amt_1', kind: 'AMOUNT', label: 'USER', ...amt });
    expect(r.intake.flags).toContain('TYPO_TOKEN_UNIT');
  });

  it.each([
    ['send 5 ETH to Alice', { unit: 'ETH' }],
    ['send 5 usdt to Alice', { unit: 'USDT' }],
    // Fiat: the FX path owns "5 USD" ("Did you mean USDC?" would break "send 20 USD of ETH").
    ['send 20 USD to Alice', { unit: 'USD' }],
    ['send 10 ARB to Alice', { unit: 'ARB' }],
  ])('%s is not a typo', (input, amt) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.handles[0]).toMatchObject(amt);
    expect(r.intake.handles[0]).not.toHaveProperty('suggested_unit');
    expect(r.intake.flags).not.toContain('TYPO_TOKEN_UNIT');
  });

  it('a time unit stays a duration ("30 day" is not DAI)', () => {
    const r = run(makeSanitizer(), 'allow 20 USDC a day for 30 day');
    expect(r.intake.handles.find((h) => h.kind === 'AMOUNT' && h.decimal === '30')).toMatchObject({ unit: 'DAYS' });
    expect(r.intake.flags).not.toContain('TYPO_TOKEN_UNIT');
  });

  it('suggests only when exactly one token is one edit away, and never for short or ordinary words', () => {
    expect(tokenTypoOf('eht')).toBe('ETH');
    expect(tokenTypoOf('dao')).toBe('DAI');
    expect(tokenTypoOf('usdx')).toBeNull(); // as close to USDC as to USDT
    expect(tokenTypoOf('usd')).toBeNull();
    expect(tokenTypoOf('et')).toBeNull();
    expect(tokenTypoOf('line')).toBeNull();
    expect(tokenTypoOf('the')).toBeNull();
    expect(tokenTypoOf('eth')).toBeNull();
    expect(tokenTypoOf('arb')).toBeNull();
  });
});
