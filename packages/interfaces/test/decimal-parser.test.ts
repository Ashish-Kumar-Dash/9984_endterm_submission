import { describe, expect, it } from 'vitest';
import { parseDecimalToBaseUnits } from '../src/index.ts';

describe('parseDecimalToBaseUnits', () => {
  const cases: Array<[string, number, bigint | null]> = [
    ['1', 6, 1_000_000n],
    ['1', 8, 100_000_000n],
    ['1', 18, 1_000_000_000_000_000_000n],
    ['1.0', 6, 1_000_000n],
    ['1.0', 8, 100_000_000n],
    ['1.0', 18, 1_000_000_000_000_000_000n],
    ['0', 6, 0n],
    ['0.0', 18, 0n],
    [' 1 ', 6, 1_000_000n],
    ['1 ', 6, 1_000_000n],
    ['99999999999999999999999999999999', 18, 99999999999999999999999999999999_000_000_000_000_000_000n],
    // Strict rejections (never silently truncate or coerce)
    ['.5', 6, null],
    ['5.', 6, null],
    ['', 6, null],
    ['-1', 6, null],
    ['+1', 6, null],
    ['1e3', 6, null],
    ['1,000', 6, null],
    ['0x10', 6, null],
    ['1.123456789012345678901', 6, null],
    ['1.123456789012345678901', 8, null],
    ['1.123456789012345678901', 18, null],
    ['1', -1, null],
  ];

  it.each(cases)('parseDecimalToBaseUnits(%j, %i) === %s', (input, decimals, expected) => {
    expect(parseDecimalToBaseUnits(input, decimals)).toBe(expected);
  });
});
