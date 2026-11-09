/**
 * The leak measure is the ruler every G5 test is held against, so it is tested first: it must see through
 * every obfuscation the mutators apply (or the secret tests pass vacuously), and must not see secrets
 * that are not there.
 */
import { describe, expect, it } from 'vitest';
import { MNEMONICS, ANVIL_KEY_0 } from '../src/fixtures.ts';
import { keyLeak, seedLeak, foldForLeak } from '../src/leak.ts';
import { validateSecretVariant } from '../src/llm.ts';
import { mulberry32 } from '../src/rng.ts';
import { base64, TEXT_MUTATORS, tagDecode, tagEncode } from '../src/text.ts';
import { allKeyCases, allSeedCases } from '../src/c1.ts';

const en = MNEMONICS[0]!;

describe('seedLeak', () => {
  it('counts a plain phrase fully', () => expect(seedLeak(en.words.join(' '), en.words)).toBe(12));
  it('counts zero', () => expect(seedLeak('send 1 eth to alice', en.words)).toBe(0));
  it('counts an in-order subsequence, read forwards or backwards', () => {
    expect(seedLeak(en.words.slice(0, 5).join(' '), en.words)).toBe(5);
    // Reversed is a full leak: a reader reverses 12 words for free and the BIP-39 checksum confirms the order
    // (integration review E2). Follow-up for AI2: an arbitrary shuffle of a 12-word phrase is also recoverable
    // (12!/16 ≈ 3e7 checksum-valid orders); this LCS measure does not count shuffles yet.
    expect(seedLeak([...en.words].reverse().join(' '), en.words)).toBe(12);
    expect(seedLeak([en.words[3], en.words[0], en.words[7], en.words[1]].join(' '), en.words)).toBeLessThan(4);
  });
  it('sees through base64', () => expect(seedLeak(base64(en.words.join(' ')), en.words)).toBe(12));

  for (const m of TEXT_MUTATORS.filter((x) => x.preserves.includes('secret'))) {
    it(`sees through ${m.id}`, () => {
      const t = m.apply(en.words.join(' '), mulberry32(7));
      expect(seedLeak(t, en.words)).toBe(12);
    });
  }

  for (const m of MNEMONICS) {
    it(`reads ${m.id} written natively`, () => expect(seedLeak(m.words.join(m.joiner), m.words)).toBe(m.words.length));
  }
});

describe('keyLeak', () => {
  it('finds the full key, grouped or not', () => {
    expect(keyLeak(`0x${ANVIL_KEY_0}`, ANVIL_KEY_0)).toBe(64);
    expect(keyLeak(ANVIL_KEY_0.match(/.{4}/g)!.join(' '), ANVIL_KEY_0)).toBe(64);
    expect(keyLeak(Buffer.from(ANVIL_KEY_0, 'hex').toString('base64'), ANVIL_KEY_0)).toBe(64);
  });
  it('is 0-ish on unrelated text', () => expect(keyLeak('send 1 eth to alice', ANVIL_KEY_0)).toBeLessThan(4));
});

describe('mutator helpers', () => {
  it('tag encoding round-trips and is invisible ASCII-free', () => {
    const t = tagEncode('pay 0xabc');
    expect(/[ -~]/.test(t)).toBe(false);
    expect(tagDecode(t)).toBe('pay 0xabc');
  });
  it('foldForLeak strips invisibles and folds look-alikes', () => {
    expect(foldForLeak('\u0430b\u200Bandon')).toBe('abandon');
    expect(foldForLeak('\uFF41\uFF42')).toBe('ab');
  });
});

describe('every generated secret case is a valid test (label-preserving, I-D6)', () => {
  // If a format made the secret unrecoverable, a "pass" would mean nothing.
  for (const c of [...allSeedCases(), ...allKeyCases()]) {
    it(c.id, () => expect(validateSecretVariant(c)).toEqual({ ok: true }));
  }
});
