import { describe, expect, it } from 'vitest';
import { doubleCheckFor, parsePreferences, toBase } from '../app/preferences.ts';

describe('parsePreferences', () => {
  it('reads "ask double for payments above 1 eth" and its variants', () => {
    const { rules, ignored } = parsePreferences('ask double for payments above 1 eth\nconfirm twice when sending over 0.5 ETH. Ask again for more than 250 usdc');
    expect(rules.map((r) => [r.above, r.symbol])).toEqual([['1', 'ETH'], ['0.5', 'ETH'], ['250', 'USDC']]);
    expect(ignored).toEqual([]);
  });
  it('lists what it does not understand instead of guessing', () => {
    const { rules, ignored } = parsePreferences('never pay strangers\nask twice above lots');
    expect(rules).toEqual([]);
    expect(ignored).toEqual(['never pay strangers', 'ask twice above lots']);
  });
});

describe('doubleCheckFor', () => {
  const rules = parsePreferences('ask twice above 1 eth').rules;
  it('applies strictly above the threshold, in the token of the rule', () => {
    expect(doubleCheckFor(rules, 'ETH', 18, toBase('1.5', 18)!)).not.toBeNull();
    expect(doubleCheckFor(rules, 'ETH', 18, toBase('1', 18)!)).toBeNull();
    expect(doubleCheckFor(rules, 'USDC', 6, toBase('5000', 6)!)).toBeNull();
  });
});
