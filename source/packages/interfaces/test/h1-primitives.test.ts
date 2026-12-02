import { describe, expect, it } from 'vitest';
import { Int256Str, Uint256Str, eip55Status, joinLabels, UINT256_MAX, ADDR } from '../src/index.ts';
import { bad, ok } from './h1-helpers.ts';

describe('primitives', () => {
  it('EIP-55 status: checksummed, unchecksummed (lower and upper), bad', () => {
    expect(eip55Status(ADDR.vendor)).toBe('CHECKSUMMED');
    expect(eip55Status(ADDR.vendor.toLowerCase())).toBe('UNCHECKSUMMED');
    expect(eip55Status('0x' + ADDR.vendor.slice(2).toUpperCase())).toBe('UNCHECKSUMMED');
    const flipped = ADDR.vendor.slice(0, 3) + (ADDR.vendor[3] === 'C' ? 'c' : 'C') + ADDR.vendor.slice(4);
    expect(eip55Status(flipped)).toBe('BAD_CHECKSUM');
    expect(() => eip55Status('0x123')).toThrow();
  });
  it('uint256 / int256 strings: canonical form and range', () => {
    ok(Uint256Str, '0'); ok(Uint256Str, UINT256_MAX.toString());
    bad(Uint256Str, (UINT256_MAX + 1n).toString(), 'exceeds');
    bad(Uint256Str, '01'); bad(Uint256Str, '-1'); bad(Uint256Str, '1.0'); bad(Uint256Str, '\uFF11');
    ok(Int256Str, '-5'); bad(Int256Str, '-0'); bad(Int256Str, '+5'); bad(Int256Str, '1.5'); bad(Int256Str, '9'.repeat(200));
  });
  it('label join takes the most restrictive label', () => {
    expect(joinLabels(['USER', 'UNTRUSTED_EXTERNAL'])).toBe('UNTRUSTED_EXTERNAL');
    expect(joinLabels(['ADDRESS_BOOK', 'ADDRESS_BOOK_FROM_EXTERNAL'])).toBe('ADDRESS_BOOK_FROM_EXTERNAL');
    expect(joinLabels(['USER', 'CHAIN_VERIFIED'])).toBe('CHAIN_VERIFIED');
    expect(() => joinLabels([])).toThrow();
  });
});
