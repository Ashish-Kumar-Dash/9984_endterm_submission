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

/** Sends `turns` on one sanitizer, returns each turn's intake. */
const turns = (...texts: string[]) => {
  const s = makeSanitizer();
  return texts.map((t, i) => run(s, t, i + 1).intake);
};

describe('bug 45: sent in pieces', () => {
  const p3 = cut3(mnemonic12()).split(' ');

  it('blocks the base36 piece that completes a known key, after chatter turns too', () => {
    expect(turns(`first part ${base36.slice(0, 25)}`, `rest ${base36.slice(25)}`)[1]!.blocked?.kind).toBe('PRIVATE_KEY');
    expect(turns(base36.slice(0, 15), 'wait', base36.slice(15, 32), base36.slice(32)).map((t) => t.blocked?.kind)).toEqual([undefined, undefined, undefined, 'PRIVATE_KEY']);
  });

  it('blocks the prefix piece that completes a phrase, in 2 or 3 pieces with chatter', () => {
    expect(turns(`words ${p3.slice(0, 6).join(' ')}`, `more ${p3.slice(6).join(' ')}`)[1]!.blocked?.kind).toBe('BIP39');
    const r = turns(p3.slice(0, 4).join(' '), 'hold on', `next: ${p3.slice(4, 8).join(' ')}`, `${p3.slice(8).join(' ')} thx`);
    expect(r.map((t) => t.blocked?.kind)).toEqual([undefined, undefined, undefined, 'BIP39']);
  });

  it('leaves ordinary turns alone', () => {
    const r = turns('can you pay the man', 'for his old car too?', 'send 5 USDC to Alice', 'order inv2024abc9 and ref9x8y7z6w5v');
    expect(r.every((t) => t.blocked === undefined)).toBe(true);
    expect(r.map((t) => t.text).join(' ')).not.toContain('[REDACTED');
  });

  it('never adds up one- and two-word replies into a phrase', () => {
    // Twelve "yes" (a 3-letter prefix: Spanish "yeso") blocked the twelfth as a phrase; "now" likewise.
    for (const reply of ['yes', 'now', 'ok add', 'yes now']) {
      expect(turns(...Array<string>(14).fill(reply)).map((t) => t.blocked?.kind), reply).toEqual(Array(14).fill(undefined));
    }
    // A phrase in pieces of three still blocks.
    const r = turns(p3.slice(0, 3).join(' '), p3.slice(3, 6).join(' '), p3.slice(6, 9).join(' '), p3.slice(9).join(' '));
    expect(r.map((t) => t.blocked?.kind)).toEqual([undefined, undefined, undefined, 'BIP39']);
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
