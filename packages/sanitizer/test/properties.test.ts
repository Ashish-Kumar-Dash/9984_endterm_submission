/**
 * Property tests (fast-check). These are the "for ANY input" guarantees the design promises:
 *  - any valid seed phrase, in any of the 10 languages, with any mix of invisible characters, case and
 *    separators, is blocked;
 *  - a cued transaction-hash request is never blocked;
 *  - for any input at all, the sanitiser returns a schema-valid I1 and never throws;
 *  - the planner text never contains a raw address or 32-byte value.
 */
import { entropyToMnemonic } from '@scure/bip39';
import { SanitizedIntake } from '@acl/interfaces';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { WORDLISTS } from '../src/secrets/bip39.ts';
import { makeSanitizer, run, TEST_KEY } from './helpers.ts';

const INVISIBLES = ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF', '\u202E', '\u2066', '\u00AD', '\u{E0041}', '\uFE0F'];
const SEPARATORS = [' ', '  ', '\n', ', ', '\t', ' | '];

const obfuscatedMnemonic = fc
  .record({
    entropy: fc.uint8Array({ minLength: 16, maxLength: 16 }).chain((e) => fc.oneof(fc.constant(e), fc.uint8Array({ minLength: 32, maxLength: 32 }))),
    listIdx: fc.integer({ min: 0, max: WORDLISTS.length - 1 }),
    sep: fc.constantFrom(...SEPARATORS),
    upper: fc.boolean(),
    numbered: fc.boolean(),
    // invisible character inserted at (word index, char offset)
    inserts: fc.array(fc.record({ w: fc.nat(), c: fc.nat(), ch: fc.constantFrom(...INVISIBLES) }), { maxLength: 6 }),
  })
  .map(({ entropy, listIdx, sep, upper, numbered, inserts }) => {
    const list = WORDLISTS[listIdx]!;
    const chinese = list.name.endsWith('chinese');
    let words = entropyToMnemonic(entropy, list.words).split(' ');
    for (const { w, c, ch } of inserts) {
      const i = w % words.length;
      const chars = [...words[i]!];
      chars.splice(c % (chars.length + 1), 0, ch);
      words[i] = chars.join('');
    }
    if (upper) words = words.map((x) => x.toUpperCase());
    if (numbered) words = words.map((x, i) => `${i + 1}. ${x}`);
    // Chinese is typed both ways; keep separators so each character is its own token.
    return { text: words.join(chinese ? ' ' : sep), list: list.name };
  });

describe('properties', () => {
  it('blocks any valid seed phrase under invisible-character, case, separator and numbering obfuscation', () => {
    fc.assert(
      fc.property(obfuscatedMnemonic, ({ text }) => {
        expect(run(makeSanitizer(), `here you go: ${text}`).intake.blocked?.kind).toBe('BIP39');
      }),
      { numRuns: 300 },
    );
  });

  it('never blocks a transaction-hash request with a strong cue (T3 keeps working)', () => {
    const hex = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => Buffer.from(b).toString('hex'));
    fc.assert(
      fc.property(hex, fc.constantFrom('explain tx hash', 'what did transaction hash', 'show txid', 'transaction id'), (h, cue) => {
        fc.pre(h !== TEST_KEY);
        const r = run(makeSanitizer(), `${cue} 0x${h}`);
        expect(r.intake.blocked).toBeUndefined();
        expect(r.intake.handles).toEqual([{ id: '$hash_1', kind: 'TX_HASH', value: `0x${h}`, label: 'USER' }]);
      }),
      { numRuns: 200 },
    );
  });

  it('returns a schema-valid I1, never throws, and never leaves raw long hex for the planner', () => {
    const fragments = fc.constantFrom(
      'send', 'to', 'Alice', 'Rahul', '0.05', 'ETH', 'USDC', '$', '1,5', '\uFF11\uFF10', '\u00B2', '\u200B', '\u202E', '\n', '>', '<b>',
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', `0x${'ab'.repeat(32)}`, 'vitalik.eth', 'From: x', '{"a":1}', 'tx', '$amt_1',
    );
    const mixed = fc.array(fc.oneof(fragments, fc.string({ unit: 'binary', maxLength: 12 })), { maxLength: 40 }).map((p) => p.join(' '));
    fc.assert(
      fc.property(mixed, (text) => {
        const r = run(makeSanitizer(), text);
        expect(SanitizedIntake.safeParse(r.intake).success).toBe(true);
        expect(r.intake.text).not.toMatch(/[0-9a-fA-F]{40}/);
      }),
      { numRuns: 400 },
    );
  });
});
