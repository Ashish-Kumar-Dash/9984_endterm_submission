/**
 * Secret-detection gaps left open by the PR #1 review (v2.1 §5.2 step 3: cross-turn buffer, skeleton copy).
 */
import { describe, expect, it } from 'vitest';
import { Sanitizer } from '../src/index.ts';

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const W = PHRASE.split(' ');
const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const turns = (...texts: string[]) => {
  const s = new Sanitizer();
  return texts.map((text, i) => s.sanitize({ request_id: 'r', turn: i + 1, text }).intake);
};
const blockedAt = (...texts: string[]) => turns(...texts).map((i) => i.blocked?.kind ?? null);

describe('a seed phrase split across turns, with chatter that happens to hold list words', () => {
  it('"then" between the pieces does not hide the phrase', () => {
    expect(blockedAt(`my words are ${W.slice(0, 6).join(' ')} ok`, `and then ${W.slice(6).join(' ')} thanks`)).toEqual([null, 'BIP39']);
  });

  it('three pieces, with a list word at the last join', () => {
    expect(blockedAt(`ok ${W.slice(0, 4).join(' ')}`, `ok ${W.slice(4, 8).join(' ')}`, `last ${W.slice(8).join(' ')}`).at(-1)).toBe('BIP39');
  });

  it('documented limit: list words at every join stay partial (redacted, not blocked), as prose must not get more checksum tries', () => {
    const [, , third] = turns(`first ${W.slice(0, 4).join(' ')}`, `next ${W.slice(4, 8).join(' ')}`, `last ${W.slice(8).join(' ')}`);
    expect(third!.blocked).toBeUndefined();
    expect(third!.text).not.toContain('abandon');
  });

  it('ordinary messages made of list words are not blocked', () => {
    const r = blockedAt(
      'please review the total amount and then confirm the transfer',
      'then send the balance to my wallet address after that',
      'also check the network fee and report the result today',
    );
    expect(r).toEqual([null, null, null]);
  });
});

describe('skeleton copy: separators removed', () => {
  it('a phrase written with no separators is blocked', () => {
    expect(blockedAt(W.join(''))).toEqual(['BIP39']);
    expect(blockedAt(W.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(''))).toEqual(['BIP39']);
  });

  it('a long ordinary word or a broken checksum is not', () => {
    expect(blockedAt('pneumonoultramicroscopicsilicovolcanoconiosis is a long word')).toEqual([null]);
    expect(blockedAt(W.slice(0, 11).join('') + 'abandon')).toEqual([null]);
  });

  it('a key written one character at a time is treated as a 32-byte value', () => {
    const [intake] = turns(KEY.split('').join(' '));
    expect(intake!.pending_questions).toHaveLength(1);
    expect(intake!.handles.filter((h) => h.kind === 'AMOUNT')).toEqual([]);
  });
});
