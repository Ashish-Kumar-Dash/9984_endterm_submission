// Property tests for resolver checks the Stryker run showed no test depends on (docs/testing.md): removing one left
// every test green. Each property states what the check guarantees, for every generated input.
//   parsePeriodToSeconds   every period phrase and unit gives its exact number of seconds
//   amountSum              offers a total only for one chain of typed, current, same-token amounts to one payee
//   corroborateLiteralWords  a number in words is checked without its unit word
//   decimalToBaseUnits     round-trips, and refuses anything that is not a plain decimal
//   namedVendor            the contact a document names is found
import fc from 'fast-check';
import { formatUnits } from 'viem';
import { describe, expect, it } from 'vitest';
import { VENDOR_NAMED_FLAG, type SanitizedIntake } from '@acl/interfaces';
import { amountSum, corroborateLiteralWords, decimalToBaseUnits, namedVendor, parsePeriodToSeconds } from '../src/resolver.ts';

const RUNS = { numRuns: 60 };

describe('parsePeriodToSeconds', () => {
  const UNITS: Array<[string[], number]> = [
    [['second', 'seconds', 'sec', 's'], 1],
    [['minute', 'minutes', 'min', 'm'], 60],
    [['hour', 'hours', 'hr', 'h'], 3600],
    [['day', 'days', 'd'], 86_400],
    [['week', 'weeks', 'w'], 604_800],
    [['month', 'months'], 2_592_000],
  ];
  const spelling = fc.constantFrom(...UNITS.flatMap(([names, secs]) => names.map((n) => [n, secs] as const)));
  const casing = fc.constantFrom((s: string) => s, (s: string) => s.toUpperCase(), (s: string) => `  ${s} `);

  it('"<n> <unit>" is n times the unit, for every spelling, with or without a space or "for"', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 10_000 }), spelling, fc.constantFrom('', ' '), fc.constantFrom('', 'for '), casing, (n, [unit, secs], gap, lead, cased) => {
      expect(parsePeriodToSeconds(cased(`${lead}${n}${gap}${unit}`))).toBe(n * secs);
    }), { numRuns: 200 });
  });

  it('a named period ("daily", "per week", "every month", "an hour") is its unit', () => {
    const NAMED: Array<[string[], number]> = [
      [['day', 'daily'], 86_400], [['week', 'weekly'], 604_800], [['month', 'monthly'], 2_592_000], [['hour', 'hourly'], 3600],
    ];
    const named = fc.constantFrom(...NAMED.flatMap(([names, secs]) => names.map((n) => [n, secs] as const)));
    fc.assert(fc.property(named, fc.constantFrom('', 'per ', 'a ', 'an ', 'every ', 'each ', 'one ', 'for '), casing, ([word, secs], lead, cased) => {
      expect(parsePeriodToSeconds(cased(`${lead}${word}`))).toBe(secs);
    }), RUNS);
  });
});

describe('amountSum offers a total only when every amount is the user\'s own, current and in one token', () => {
  /** True about one time in (w + 1), so most scenarios are valid and the total is checked too. */
  const rarely = (w: number) => fc.oneof({ weight: w, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) });
  type Term = { micro: bigint; unit: string | undefined; pasted: boolean; takenBack: boolean };
  const term = fc.record({
    micro: fc.bigInt({ min: 1n, max: 10n ** 12n }),
    unit: fc.constantFrom<string | undefined>(undefined, 'ETH', 'ETH', 'USDC', 'DAYS'),
    pasted: rarely(5),
    takenBack: rarely(5),
  });
  const scenario = fc.record({
    terms: fc.array(term, { minLength: 2, maxLength: 4 }),
    payees: fc.constantFrom(0, 1, 1, 1, 2),
    answerHasAmount: rarely(6),
    takenBackPayee: rarely(6),
    join: fc.constantFrom(' + ', ' plus ', ' and ', ', '),
  });
  const intakeOf = (s: { terms: Term[]; payees: number; answerHasAmount: boolean; join: string }) => ({
    text: `send ${s.terms.map((_, i) => `$amt_${i + 1}`).join(s.join)} to ${Array.from({ length: s.payees }, (_, i) => `$contact_${i + 1}`).join(' and ')}`,
    handles: [
      ...s.terms.map((t, i) => ({
        id: `$amt_${i + 1}`, kind: 'AMOUNT', raw: formatUnits(t.micro, 6), decimal: formatUnits(t.micro, 6), label: 'USER',
        ...(t.unit ? { unit: t.unit } : {}), ...(t.pasted ? { pasted: true } : {}),
      })),
      ...Array.from({ length: s.payees }, (_, i) => ({ id: `$contact_${i + 1}`, kind: 'CONTACT', contact_id: `c${i}`, display_label: `C${i}`, label: 'ADDRESS_BOOK' })),
    ],
    ...(s.answerHasAmount ? { answer: { handles: ['$amt_1'] } } : {}),
  }) as unknown as SanitizedIntake;

  it('is null exactly when a term is pasted, taken back or a duration, the units cannot be shared, the reply gives an amount, or there is not one payee', () => {
    fc.assert(fc.property(scenario, (s) => {
      const takenBack = new Set([...s.terms.flatMap((t, i) => (t.takenBack ? [`$amt_${i + 1}`] : [])), ...(s.takenBackPayee ? ['$contact_1'] : [])]);
      const payees = s.payees - (s.takenBackPayee && s.payees > 0 ? 1 : 0);
      const units = new Set(s.terms.flatMap((t) => (t.unit ? [t.unit] : [])));
      const refused = s.answerHasAmount || payees !== 1 || s.terms.some((t) => t.pasted || t.takenBack || t.unit === 'DAYS')
        || units.size === 0 || (units.size > 1 && s.terms.some((t) => !t.unit));
      const got = amountSum(intakeOf(s), takenBack);
      expect(got === null).toBe(refused);
      if (got && units.size === 1) {
        expect(got.unit).toBe([...units][0]);
        expect(got.total).toBe(formatUnits(s.terms.reduce((a, t) => a + t.micro, 0n), 6));
      }
    }), { numRuns: 300 });
  });
});

describe('corroborateLiteralWords', () => {
  const NUMBERS: Array<[string, number]> = [['five', 5], ['twelve', 12], ['twenty five', 25], ['twenty-five', 25], ['ninety nine', 99], ['forty two', 42], ['one hundred', 100]];
  it('reads the number without its unit word, and finds it in the user\'s text', () => {
    fc.assert(fc.property(fc.constantFrom(...NUMBERS), fc.constantFrom('', ' eth', ' usdc', ' dollars', ' tokens'), fc.constantFrom('send ', 'please pay ', ''), ([words, n], unit, lead) => {
      const r = corroborateLiteralWords(`${words}${unit}`, `${lead}${words}${unit} to alice`);
      expect(r).toEqual({ ok: true, numericValue: n });
    }), RUNS);
  });
});

describe('decimalToBaseUnits', () => {
  it('round-trips every amount at every precision up to 30 decimals', () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 2n ** 256n - 1n }), fc.integer({ min: 0, max: 30 }), (v, d) => {
      expect(decimalToBaseUnits(formatUnits(v, d), d)).toBe(v);
    }), { numRuns: 200 });
  });

  it('refuses anything that is not a plain decimal', () => {
    const bad = fc.oneof(
      fc.string({ minLength: 1, maxLength: 12 }).filter((s) => !/^\$?[\d,]+(?:\.\d+)?$/.test(s.trim()) && !/^\$?[\d,]*$/.test(s.trim())),
      fc.constantFrom('1.2.3', '-1', '1e18', '0x10', '.5', '5.', '\u0661\u0662'),
    );
    fc.assert(fc.property(bad, (s) => {
      expect(() => decimalToBaseUnits(s, 18)).toThrow(/Invalid decimal amount/);
    }), RUNS);
  });
});

describe('namedVendor', () => {
  it('finds the contact a document names among any other flags, and nothing when none is named', () => {
    const book = Array.from({ length: 4 }, (_, i) => ({ contact_id: `c${i}`, label: `V${i}`, address: `0x${String(i).repeat(40)}` }));
    fc.assert(fc.property(fc.array(fc.constantFrom('LONG_TEXT', 'HIDDEN_TEXT', 'ITEMS_SUM'), { maxLength: 3 }), fc.option(fc.nat({ max: 5 })), fc.nat({ max: 2 }), (others, named, at) => {
      const flags: string[] = [...others];
      if (named !== null) flags.splice(at, 0, `${VENDOR_NAMED_FLAG}:c${named}`);
      const got = namedVendor({ doc1: { doc_flags: [] }, doc2: { doc_flags: flags } }, book as never);
      expect(got?.contact_id).toBe(named !== null && named < 4 ? `c${named}` : undefined);
    }), RUNS);
  });
});
