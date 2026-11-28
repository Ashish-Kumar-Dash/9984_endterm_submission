import { describe, expect, it } from 'vitest';
import { foldConfusables } from '../src/unicode.ts';
import { makeSanitizer, run } from './helpers.ts';

const ch = (cp: number) => String.fromCodePoint(cp);
const CYR_A = ch(0x430);
const DIAERESIS = ch(0x308);
const CIRCUMFLEX = ch(0x302);

// attackgen `fuzz user 2000 296`: a known account's key in 8-digit groups, its first "a" a Cyrillic look-alike with
// two combining marks. NFC composes Cyrillic a + diaeresis into one letter (U+04D3), which was not folded, so the hex
// reader saw 63 digits behind a non-hex letter and the key reached the planner.
describe('look-alike letters composed with a mark', () => {
  it('fold like their base letter', () => {
    expect(foldConfusables(ch(0x4d3))).toBe('a'); // Cyrillic a with diaeresis
    expect(foldConfusables(ch(0x451))).toBe('e'); // Cyrillic io (e with diaeresis)
    expect(foldConfusables(`x${ch(0x4d3)}y`)).toHaveLength(3);
  });

  it('a known key starting with Cyrillic a + two marks is blocked (seed 296)', () => {
    const key = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    const s = makeSanitizer({ knownAddresses: ['0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'] });
    run(s, 'key: 0x ', 1);
    const text = [`${CYR_A}${DIAERESIS}${CIRCUMFLEX}${key.slice(1, 8)}`, ...key.slice(8).match(/.{8}/g)!].join(' ');
    expect(run(s, text, 2).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });
});
