import { describe, expect, it } from 'vitest';
import { parseNumberWords } from '../src/handles.ts';
import { makeSanitizer, run } from './helpers.ts';

// Amounts typed in English words, and ether with a metric prefix. A word number counts only with a token unit right
// after it; words that are not one clear number, and prefixes that cannot be applied, are asked about.
describe('number words', () => {
  it.each([
    ['one', '1'], ['ten', '10'], ['nineteen', '19'], ['twenty-five', '25'], ['twenty five', '25'], ['a hundred', '100'],
    ['one hundred and twenty', '120'], ['two hundred fifty', '250'], ['twelve hundred', '1200'], ['a thousand', '1000'],
    ['one thousand two hundred', '1200'], ['three million', '3000000'], ['one hundred thousand', '100000'],
    ['one point five', '1.5'], ['point zero five', '0.05'], ['zero point one', '0.1'], ['two point five zero', '2.5'],
  ])('%s = %s', (words, value) => expect(parseNumberWords(words)).toBe(value));

  it.each(['one two', 'twenty thirty', 'hundred', 'thousand', 'five twenty', 'twenty hundred', 'one and two', 'zero one',
    'one point', 'one point twelve', 'thousand million', 'one thousand two thousand', 'twenty and one'])('%s is not a number', (words) => {
    expect(parseNumberWords(words)).toBeNull();
  });
});

describe('amounts in words', () => {
  it.each([
    ['send one ETH to Bob', 'one ETH', '1', 'ETH'],
    ['send two hundred fifty USDC to Bob', 'two hundred fifty USDC', '250', 'USDC'],
    ['send twenty-five usdt to Bob', 'twenty-five usdt', '25', 'USDT'],
    ['send a hundred DAI to Bob', 'a hundred DAI', '100', 'DAI'],
    ['send one point five eth to Bob', 'one point five eth', '1.5', 'ETH'],
    ['send ONE ETH to Bob', 'ONE ETH', '1', 'ETH'],
    ['send one ether to Bob', 'one ether', '1', 'ETH'],
    // The report that started this: no amount was found and the generic question was asked.
    ['send one milli ether to Bob', 'one milli ether', '0.001', 'ETH'],
  ])('%s', (input, raw, decimal, unit) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.text).toBe('send $amt_1 to Bob');
    expect(r.intake.handles[0]).toMatchObject({ kind: 'AMOUNT', raw, decimal, unit });
    expect(r.intake.flags).not.toContain('AMBIGUOUS_NUMBER');
  });

  it.each([
    'send one to Bob', 'no one should pay 5 ETH', 'wait one second, then send 5 ETH to Bob', 'send Bob a USDC payment',
    'send it in two days', 'someone sent ten', 'I need ten percent',
    // Shouted words are not tickers after a number word: the command check must still read "in two parts" (shape-fuzz).
    'PAY BOB 1 ETH IN TWO PARTS', 'walk two kilometres', 'wait two milliseconds',
  ])('%s: no word amount', (input) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.handles.filter((h) => h.kind === 'AMOUNT' && /^\p{L}/u.test(h.raw))).toEqual([]);
    expect(r.intake.flags).not.toContain('AMBIGUOUS_NUMBER');
  });

  it.each(['send one two ETH to Bob', 'send twenty thirty USDC to Bob', 'send minus one ETH to Bob', 'send one dot five ETH to Bob',
    'send one milli USDC to Bob'])('%s is asked about', (input) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.flags).toContain('AMBIGUOUS_NUMBER');
    expect(r.intake.handles.filter((h) => h.kind === 'AMOUNT')).toEqual([]);
  });

  it('a mistyped unit after words is suggested, as after digits', () => {
    const r = run(makeSanitizer(), 'send one eht to Bob');
    expect(r.intake.handles[0]).toMatchObject({ raw: 'one eht', decimal: '1', unit: 'EHT', suggested_units: ['ETH'] });
    expect(r.intake.flags).toContain('TYPO_TOKEN_UNIT');
  });
});

describe('ether with a metric prefix', () => {
  it.each([
    ['send 1 milli ether to Bob', '1 milli ether', '0.001'],
    ['send 5 milliether to Bob', '5 milliether', '0.005'],
    ['send 2 milli-eth to Bob', '2 milli-eth', '0.002'],
    ['send 3 centi ether to Bob', '3 centi ether', '0.03'],
    ['send 4 deci ether to Bob', '4 deci ether', '0.4'],
    ['send 7 micro ether to Bob', '7 micro ether', '0.000007'],
    ['send 2 finney to Bob', '2 finney', '0.002'],
    ['send 1.5 milli ether to Bob', '1.5 milli ether', '0.0015'],
    ['send 0.5 ether to Bob', '0.5 ether', '0.5'],
  ])('%s', (input, raw, decimal) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.text).toBe('send $amt_1 to Bob');
    expect(r.intake.handles[0]).toMatchObject({ kind: 'AMOUNT', raw, decimal, unit: 'ETH' });
  });

  // Before, "1 milli USDC" became a unitless 1 next to the word USDC: a 1000x larger payment if read as 1 USDC.
  it.each(['send 1 milli USDC to Bob', 'send 5 million USDC to Bob', 'send 3 kilo eth to Bob'])('%s is asked about', (input) => {
    const r = run(makeSanitizer(), input);
    expect(r.intake.flags).toContain('AMBIGUOUS_NUMBER');
    expect(r.intake.handles.filter((h) => h.kind === 'AMOUNT')).toEqual([]);
  });
});
