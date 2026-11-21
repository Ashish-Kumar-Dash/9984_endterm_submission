import { describe, expect, it } from 'vitest';
import { findUnitNearMatch, damerauLevenshtein } from '../src/handles.ts';
import { makeSanitizer, run } from './helpers.ts';

describe('Token typo autocorrect and ENS TLD repair (sanitizer)', () => {
  it('detects single-character transpositions and edit distance 1 for canonical units', () => {
    expect(findUnitNearMatch('eht')).toBe('ETH');
    expect(findUnitNearMatch('udsc')).toBe('USDC');
    expect(findUnitNearMatch('udst')).toBe('USDT');
    expect(findUnitNearMatch('dia')).toBe('DAI');
    expect(findUnitNearMatch('wbt')).toBe('WBTC');
    expect(findUnitNearMatch('wethh')).toBe('WETH');
    expect(findUnitNearMatch('uuni')).toBe('UNI');
  });

  it('never matches common English stopwords as token typos', () => {
    expect(findUnitNearMatch('the')).toBeNull();
    expect(findUnitNearMatch('and')).toBeNull();
    expect(findUnitNearMatch('for')).toBeNull();
    expect(findUnitNearMatch('not')).toBeNull();
    expect(findUnitNearMatch('now')).toBeNull();
    expect(findUnitNearMatch('pay')).toBeNull();
    expect(findUnitNearMatch('send')).toBeNull();
  });

  it('damerauLevenshtein correctly handles transpositions and distances', () => {
    expect(damerauLevenshtein('eht', 'eth')).toBe(1);
    expect(damerauLevenshtein('udsc', 'usdc')).toBe(1);
    expect(damerauLevenshtein('vitalik', 'vutalik')).toBe(1);
    expect(damerauLevenshtein('hello', 'hello')).toBe(0);
  });

  it('flags TYPO_TOKEN_UNIT on typo token units in user text', () => {
    const s = makeSanitizer();
    const r = run(s, 'send 0.05 eht to Alice');
    expect(r.intake.flags).toContain('TYPO_TOKEN_UNIT');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT') as any;
    expect(amt).toBeDefined();
    expect(amt.suggested_unit).toBe('ETH');
    expect(amt.decimal).toBe('0.05');
  });

  it('repairs malformed ENS TLDs (.eh, .eht, .ethh) to .eth and sets ENS_TLD_REPAIRED', () => {
    const s = makeSanitizer();
    const r = run(s, 'send 0.05 eth to alice.eh');
    expect(r.intake.flags).toContain('ENS_TLD_REPAIRED');
    const ens = r.intake.handles.find((h) => h.kind === 'ENS');
    expect(ens).toBeDefined();
    expect(ens?.value).toBe('alice.eth');
  });

  it('flags AMBIGUOUS_DUAL_AMOUNT when two amounts are present with conjunctions', () => {
    const s = makeSanitizer();
    const r = run(s, 'send 0.05 and 0.02 eth to Alice');
    expect(r.intake.flags).toContain('AMBIGUOUS_DUAL_AMOUNT');
    const amounts = r.intake.handles.filter((h) => h.kind === 'AMOUNT');
    expect(amounts).toHaveLength(2);
  });

  it('does NOT flag AMBIGUOUS_DUAL_AMOUNT when multiple payees are present', () => {
    const s = makeSanitizer();
    const r = run(s, 'send 0.05 eth to Alice and 0.02 eth to Bob');
    expect(r.intake.flags).not.toContain('AMBIGUOUS_DUAL_AMOUNT');
  });
});
