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
const key = randomBytes(32);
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

  it('leaves shorter or longer base64 and the address alone', () => {
    const doc = `Pay ${ALICE}\nid ${randomBytes(16).toString('base64')} sig ${randomBytes(48).toString('base64')}`;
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
