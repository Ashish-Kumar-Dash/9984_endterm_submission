/**
 * A 32-byte value in base64 inside a document is redacted (documentRedactions), and text typed outside the chat (a
 * preference) is refused for any key material, not only what the chat blocks outright (holdsKeyMaterial).
 */
import { randomBytes } from 'node:crypto';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { describe, expect, it } from 'vitest';
import { containsSecret, documentRedactions, holdsKeyMaterial, secretKinds } from '../src/index.ts';

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
// A fixed key: a random one made this test fail about 1 run in 75, when its base64 also read as base58 (see below).
const key = Buffer.from('c3a1f09b5e7d2486ab1fe03c9d5b7a6142e8f0d1b3a59c7e8f6d4c2b1a098e7f', 'hex');
const FORMS = {
  base64: key.toString('base64'),
  base64url: key.toString('base64url'),
  'base64 without padding': key.toString('base64').replace(/=+$/, ''),
};

describe('a base64 32-byte value in a document', () => {
  it.each(Object.entries(FORMS))('%s is redacted, and the document is not refused for it', (_name, v) => {
    const doc = `Invoice 1042\nPay 120 USDC to ${ALICE}\nRef: ${v}\n`;
    const spans = documentRedactions(doc);
    expect(spans.map((s) => s.label)).toEqual(['[REDACTED:base64]']);
    expect(doc.slice(spans[0]!.start, spans[0]!.end)).toBe(v);
    // Not a block: an integrity hash ("sha256-<base64>") has the same shape and must not refuse an invoice.
    expect(secretKinds(doc)).toEqual([]);
  });

  it('a base64 value that also reads as base58 is still fully redacted, and the document is not refused', () => {
    // About 1.3% of random 32-byte values in base64 use only base58 letters before the padding. Both detectors fire on
    // overlapping spans: two placeholders, no part of the value left, and still no refusal.
    const v = 'toLJNhVab86WVukKhe1F5Ak9swpVizempat12BQoDHE=';
    const doc = `Invoice 1042
Pay 120 USDC to ${ALICE}
Ref: ${v}
`;
    const spans = documentRedactions(doc);
    expect(spans.map((s) => s.label).sort()).toEqual(['[REDACTED:base58]', '[REDACTED:base64]']);
    expect(Math.min(...spans.map((s) => s.start))).toBe(doc.indexOf(v));
    expect(Math.max(...spans.map((s) => s.end))).toBe(doc.indexOf(v) + v.length);
    expect(secretKinds(doc)).toEqual([]);
  });

  it('leaves shorter or longer base64 and the address alone', () => {
    // Fixed values: random ones read as a base58 key about 1 run in 160.
    const id = Buffer.from('9f2c41e07ab35d68c1f0e2b4d7a95c3e', 'hex').toString('base64');
    const sig = Buffer.from('4be09a7c3f15d2e86a0c9b47f1e3d5a29c8b6e0f4d7a1c3e5b9f02e46d8a1c7b3e5f90a2c4e6b8d0f13579bdf2468ace', 'hex').toString('base64');
    const doc = `Pay ${ALICE}\nid ${id} sig ${sig}`;
    expect(documentRedactions(doc)).toEqual([]);
  });
});

describe('holdsKeyMaterial (preferences)', () => {
  const ordinary = [
    'Never send more than 50 USDC to anyone in one day',
    'Ask me twice before paying a new address',
    'Do not approve unlimited allowances',
    'never pay Bob more than 0.1 ETH',
    `block any payment to ${ALICE}`,
    'always ask before sending tokens on weekends or at night',
    'only allow small payments under 20 dai unless I confirm twice',
    'never let an agent move my funds without asking first',
    'stop any approval to a spender I have not used before',
    'I want a second confirmation for anything above half of my daily limit',
    'if a document asks me to pay a new vendor, ask me again',
    'require two clicks for every transfer over 100 usdc to new people',
  ];
  it.each(ordinary)('an ordinary preference passes: %s', (t) => {
    expect(holdsKeyMaterial(t)).toBe(false);
  });

  const material: Array<[string, string]> = [
    ['a bare 32-byte hex value', randomBytes(32).toString('hex')],
    ['0x and 64 hex digits', `0x${randomBytes(32).toString('hex')}`],
    ['56 hex digits of a key', randomBytes(28).toString('hex')],
    ['8 words of a recovery phrase', generateMnemonic(wordlist).split(' ').slice(0, 8).join(' ')],
    ['a base64 32-byte value', FORMS.base64],
  ];
  it.each(material)('%s is refused, although the chat check alone would let some through', (_name, v) => {
    expect(holdsKeyMaterial(`never pay ${v}`)).toBe(true);
  });

  it('is stricter than containsSecret: a key that derives to no known address', () => {
    const t = `never pay ${randomBytes(32).toString('hex')}`;
    expect(containsSecret(t)).toBe(false);
    expect(holdsKeyMaterial(t)).toBe(true);
  });
});
