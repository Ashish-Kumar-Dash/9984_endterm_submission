/**
 * Secrets in text encodings a model reads through (privacy audit 2026-11-19): before the decoded views, each of these
 * reached the planner, passed the egress DLP (`containsSecret`) and the log redactor unchanged.
 */
import { describe, expect, it } from 'vitest';
import { containsSecret, redactForLog, secretKinds } from '../src/index.ts';
import { TEST_KEY, TX_HASH, makeSanitizer, mnemonic12, mnemonic24, run } from './helpers.ts';

const SEED = mnemonic12();
const hex = (s: string) => Buffer.from(s).toString('hex');
const BS = String.fromCharCode(92);
const escaped = (s: string) => [...s].map((c) => `${BS}u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
const rot13 = (s: string) => s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));
/** `transfer`-shaped calldata whose second argument is an ABI string. */
const abiString = (s: string) => {
  const b = Buffer.from(s);
  return `0xa9059cbb${'20'.padStart(64, '0')}${b.length.toString(16).padStart(64, '0')}${b.toString('hex').padEnd(Math.ceil(b.length / 32) * 64, '0')}`;
};
const rpcBody = (data: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', data }, 'latest'] });

const ENCODED: Record<string, string> = {
  'URL-encoded': encodeURIComponent(SEED),
  'URL-encoded twice': encodeURIComponent(encodeURIComponent(SEED)),
  'hex of UTF-8': `0x${hex(SEED)}`,
  'hex of UTF-8, no 0x': hex(SEED),
  'hex inside an ABI string argument': abiString(SEED),
  'URL-encoded hex': encodeURIComponent(`0x${hex(SEED)}`),
  'HTML entities': [...SEED].map((c) => `&#${c.charCodeAt(0)};`).join(''),
  'hex HTML entities': [...SEED].map((c) => `&#x${c.charCodeAt(0).toString(16)};`).join(''),
  'JSON / JS escapes': escaped(SEED),
  'reversed': [...SEED].reverse().join(''),
  'words reversed': SEED.split(' ').reverse().join(' '),
  'ROT13': rot13(SEED),
};

describe('a seed phrase in an encoding a model reads through', () => {
  for (const [name, enc] of Object.entries(ENCODED)) {
    it(`${name}: blocked at intake, caught by the DLP, redacted in logs`, () => {
      expect(run(makeSanitizer(), `send 1 eth to bob. ${enc}`).intake.blocked?.kind).toBe('BIP39');
      expect(containsSecret(rpcBody(enc))).toBe(true);
      expect(redactForLog(`step failed: ${enc}`)).not.toContain(enc);
    });
  }

  it('a 24-word phrase URL-encoded with "+" for spaces (form encoding)', () => {
    expect(run(makeSanitizer(), mnemonic24().split(' ').join('+')).intake.blocked?.kind).toBe('BIP39');
  });

  it('8 words of a phrase, hex-encoded, block too: 4 missing words are ~2^44 guesses', () => {
    const part = SEED.split(' ').slice(0, 8).join(' ');
    expect(secretKinds(`0x${hex(part)}`)).toContain('BIP39');
  });

  it('a private key written as the hex of its hex digits is a key', () => {
    expect(run(makeSanitizer(), `here: ${hex(TEST_KEY)}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
    expect(containsSecret(rpcBody(`0x${hex(TEST_KEY)}`))).toBe(true);
  });
});

describe('ordinary encoded content is left alone', () => {
  const prose = 'Please send the payment to my friend before the end of the month because the rent is due and the landlord asked again.';
  const LEGIT: Record<string, string> = {
    'a URL with an English query': `https://example.com/search?q=${encodeURIComponent(prose)}`,
    'HTML with entities': prose.replace(/ /g, '&#32;'),
    'escaped JSON prose': escaped(prose),
    'an ABI revert string': `0x08c379a0${'20'.padStart(64, '0')}${Buffer.from(prose).length.toString(16).padStart(64, '0')}${hex(prose)}`,
    'a tx hash in URL-encoded text': `explain%20tx%200x${TX_HASH}`,
    'ERC-20 calldata': `0xa9059cbb000000000000000000000000${'5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'}0000000000000000000000000000000000000000000000000de0b6b3a7640000`,
    'a 65-byte signature': `0x${'1b'.repeat(65)}`,
  };
  for (const [name, text] of Object.entries(LEGIT)) {
    it(name, () => {
      expect(secretKinds(text)).toEqual([]);
      expect(run(makeSanitizer(), text).intake.blocked).toBeUndefined();
    });
  }
  it('a tx hash that survives percent-decoding unchanged is not a "new" key', () => {
    expect(containsSecret(rpcBody(`0x${TX_HASH}`).replace(/"/g, '%22'))).toBe(false);
  });
});

describe('a number too long for an amount handle', () => {
  // Every AMOUNT handle's raw text is at most 64 characters (I1). A longer number threw a ZodError out of sanitize().
  for (const text of [`send 1.${'0'.repeat(70)} ETH to bob`, `send ${'1'.repeat(65)} wei to bob`, `send 1 eth to ${'7'.repeat(70)}`]) {
    it(`asks instead of throwing: ${text.slice(0, 24)}…`, () => {
      const r = run(makeSanitizer(), text);
      expect(r.intake.flags).toContain('AMBIGUOUS_NUMBER');
      expect(r.intake.handles.every((h) => h.kind !== 'AMOUNT' || h.raw.length <= 64)).toBe(true);
    });
  }
});
