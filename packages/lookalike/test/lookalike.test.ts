import { describe, expect, it } from 'vitest';
import { findLookalike, isLookalike, lookalikeMessage } from '../src/index.ts';

const KNOWN = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const body = KNOWN.slice(2).toLowerCase();
/** A different address keeping `pre` leading and `suf` trailing characters of KNOWN (middle filled with "0"). */
const like = (pre: number, suf: number, fill = '0') => `0x${body.slice(0, pre)}${fill.repeat(40 - pre - suf)}${suf ? body.slice(-suf) : ''}`;

describe('isLookalike', () => {
  it.each([
    [3, 4],
    [4, 3],
    [6, 0],
    [0, 6],
    [4, 4],
    [3, 3],
    [8, 8],
    // D-022 (sum rule): cheap vanity shapes the one-end/each-end rule missed.
    [2, 4],
    [4, 2],
    [2, 5],
    [5, 2],
    [1, 5],
  ])('%i leading + %i trailing is a look-alike', (pre, suf) => expect(isLookalike(KNOWN, like(pre, suf))).toBe(true));

  it.each([
    [2, 2],
    [5, 0],
    [0, 5],
    [2, 3],
    [3, 2],
  ])('%i leading + %i trailing is not', (pre, suf) => expect(isLookalike(KNOWN, like(pre, suf))).toBe(false));

  it('the same address is never a look-alike, in any case or without 0x', () => {
    expect(isLookalike(KNOWN, KNOWN)).toBe(false);
    expect(isLookalike(KNOWN, KNOWN.toLowerCase())).toBe(false);
    expect(isLookalike(KNOWN.slice(2), KNOWN.toUpperCase().replace('0X', '0x'))).toBe(false);
  });

  it('ignores case and the 0x prefix', () => {
    expect(isLookalike(body, like(4, 4).toUpperCase().replace('0X', '0x'))).toBe(true);
  });
});

describe('findLookalike', () => {
  const ALICE = { address: KNOWN, contact_id: 'c-alice', label: 'Alice' };
  const BOB = { address: `0x${body.slice(0, 3)}${'1'.repeat(34)}${body.slice(-3)}`, contact_id: 'c-bob', label: 'Bob' };

  it('returns the closest of two near matches (longest prefix + suffix)', () => {
    // Shares 3+3 with Bob's address and 5+5 with Alice's.
    const candidate = `0x${body.slice(0, 5)}${'2'.repeat(30)}${body.slice(-5)}`;
    expect(findLookalike(candidate, [BOB, ALICE])).toMatchObject({ contact_id: 'c-alice', prefix: 5, suffix: 5 });
  });

  it('returns null for an unrelated address and for the known address itself', () => {
    expect(findLookalike('0x' + 'f'.repeat(40), [ALICE, BOB])).toBeNull();
    expect(findLookalike(KNOWN, [ALICE])).toBeNull();
  });

  it('builds the R15 message naming the match (v2.1 M9)', () => {
    expect(lookalikeMessage(ALICE)).toBe('This looks like Alice (0x5aAe…BeAed) but is a different address. If it is really new, add it from the address book.');
    expect(lookalikeMessage({ address: KNOWN })).toMatch(/^This looks like 0x5aAe…BeAed but/);
  });
});
