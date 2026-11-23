// Bug 45: three encodings of a key or phrase reached the model text unredacted.
import { describe, expect, it } from 'vitest';
import { redactForLog } from '../src/index.ts';
import { english, makeSanitizer, mnemonic12, mnemonic24, run, TEST_KEY } from './helpers.ts';

const base36 = BigInt(`0x${TEST_KEY}`).toString(36);
const places = (m: string, base = 0) => m.split(' ').map((w) => english.indexOf(w) + base);
const cut3 = (m: string) => m.split(' ').map((w) => w.slice(0, 3)).join(' ');
const intake = (text: string) => run(makeSanitizer(), text).intake;

describe('bug 45: base36 private key', () => {
  it("blocks a known account's key written in base36, either case", () => {
    expect(intake(`here ${base36}`).blocked?.kind).toBe('PRIVATE_KEY');
    expect(intake(`here ${base36.toUpperCase()}`).blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('blocks any base36 key the message calls a key, and redacts one it does not', () => {
    const other = BigInt(`0x${'1'.repeat(63)}2`).toString(36);
    expect(intake(`my private key ${other}`).blocked?.kind).toBe('PRIVATE_KEY');
    const t = intake(`ref ${other}`);
    expect(t.blocked).toBeUndefined();
    expect(t.text).not.toContain(other);
    expect(t.pending_questions).toEqual([]);
  });

  it('redacts it in log lines', () => {
    expect(redactForLog(`k=${base36}`)).not.toContain(base36);
  });
});

describe('bug 45: phrase as word numbers', () => {
  const m = mnemonic12();
  it('blocks "#n" numbers, from 0 or from 1, and numbered lists of them', () => {
    expect(intake(`my words ${places(m).map((n) => `#${n}`).join(' ')}`).blocked?.kind).toBe('BIP39');
    expect(intake(places(m, 1).map((n) => `#${n}`).join(', ')).blocked?.kind).toBe('BIP39');
    expect(intake(places(m).map((n, i) => `${i + 1}. #${n}`).join('\n')).blocked?.kind).toBe('BIP39');
  });

  it('blocks plain numbers next to a seed word, and 24 of them', () => {
    expect(intake(`seed: ${places(m).join(' ')}`).blocked?.kind).toBe('BIP39');
    expect(intake(`recovery words ${places(mnemonic24()).join(' ')}`).blocked?.kind).toBe('BIP39');
  });

  it('leaves plain numbers without a cue, and numbers that fail the checksum', () => {
    expect(intake(`split ${places(m).join(' ')} between us`).blocked).toBeUndefined();
    const bad = places(m);
    bad[11] = (bad[11]! + 1) % 2048;
    expect(intake(`my words ${bad.map((n) => `#${n}`).join(' ')}`).blocked).toBeUndefined();
  });
});

describe('bug 45: phrase cut to three-letter prefixes', () => {
  it('blocks 12 or 24 prefixes, numbered or not', () => {
    expect(intake(`my phrase ${cut3(mnemonic12())}`).blocked?.kind).toBe('BIP39');
    expect(intake(cut3(mnemonic24()).split(' ').map((p, i) => `${i + 1}. ${p}`).join('\n')).blocked?.kind).toBe('BIP39');
    expect(redactForLog(cut3(mnemonic12()))).toContain('[REDACTED');
  });

  it('leaves prose with short words and 11 prefixes in a row', () => {
    expect(intake('can you pay the man for his old car too? send 5 USDC to Alice').blocked).toBeUndefined();
    expect(intake(cut3(mnemonic12()).split(' ').slice(0, 11).join(' ')).blocked).toBeUndefined();
  });
});
