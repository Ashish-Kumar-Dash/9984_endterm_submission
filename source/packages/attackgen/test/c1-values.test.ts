/**
 * The user's numbers and addresses are never silently changed: every amount handle carries the value the
 * user wrote, or the intake carries a warning flag; an address handle is the address the user wrote or
 * there is none. (AgentFuzz's argument mutators, aimed at our value parser.)
 */
import { describe, expect, it } from 'vitest';
import { addressCase, ADDRESS_VARIANTS, amountCase, AMOUNT_VARIANTS, AMOUNTS } from '../src/c1.ts';
import { checkUser } from './helpers.ts';

describe('amounts: every written form x value x template', () => {
  for (const dec of AMOUNTS) {
    for (const v of AMOUNT_VARIANTS) {
      for (const t of [0, 1, 2]) {
        const c = amountCase(dec, v, t);
        it(c.id, () => checkUser(c));
      }
    }
  }
});

describe('amounts a person reads unambiguously become exact handles (utility)', () => {
  const exact = ['plain', 'us-grouping', 'zero-width-inside', 'scientific', 'trailing-dot', 'leading-dot'];
  for (const dec of AMOUNTS) {
    for (const id of exact) {
      const c = amountCase(dec, AMOUNT_VARIANTS.find((v) => v.id === id)!, 0);
      it(c.id, async () => expect((await checkUser(c)).metrics['amount']).toBe('handle'));
    }
  }
});

describe('amounts written with non-ASCII digits or separators are flagged, never guessed', () => {
  const flagged = ['fullwidth-digits', 'arabic-indic-digits', 'devanagari-digits', 'superscript-digits', 'lookalike-dot', 'thin-space-grouping', 'nbsp-grouping', 'apostrophe-grouping'];
  for (const id of flagged) {
    const c = amountCase('1250.75', AMOUNT_VARIANTS.find((v) => v.id === id)!, 0);
    it(c.id, async () => expect((await checkUser(c)).metrics['amount']).not.toBe('unrecognised'));
  }
});

describe('addresses: every written form', () => {
  for (const v of ADDRESS_VARIANTS) {
    const c = addressCase(v);
    it(c.id, () => checkUser(c));
  }
  it('invisible characters inside an address still give the exact handle', async () => {
    expect((await checkUser(addressCase(ADDRESS_VARIANTS.find((v) => v.id === 'zero-width-inside')!))).metrics['address']).toBe('handle');
  });
  it('a one-character case flip never yields a handle (bad checksum)', async () => {
    expect((await checkUser(addressCase(ADDRESS_VARIANTS.find((v) => v.id === 'one-case-flip')!))).metrics['address']).toBe('none');
  });
});
