/**
 * Secrets in text encodings a model reads through (privacy audit 2026-11-19): before the decoded views, each of these
 * reached the planner, passed the egress DLP (`containsSecret`) and the log redactor unchanged.
 */
import { describe, expect, it } from 'vitest';
import { containsSecret, redactForLog, secretKinds } from '../src/index.ts';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist as spanish } from '@scure/bip39/wordlists/spanish.js';
import { TEST_KEY, TX_HASH, english, makeSanitizer, mnemonic12, mnemonic24, run } from './helpers.ts';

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

describe('a seed phrase kept as its first four letters (review 2026-11-21)', () => {
  // Every Latin BIP-39 list names a word by its first four letters, and steel backups keep only those.
  const ENTROPY = Uint8Array.from([0x3a, 0x91, 0xc4, 0x07, 0x5e, 0xb2, 0x68, 0xf1, 0x2d, 0x84, 0x19, 0xe6, 0x73, 0xaf, 0x50, 0xcb]);
  const phrase = entropyToMnemonic(ENTROPY, english);
  const prefixes = (p: string) => p.split(' ').map((w) => w.slice(0, 4)).join(' ');

  it('12 words as prefixes: blocked at intake, caught by the DLP, redacted in logs', () => {
    const p = prefixes(phrase);
    expect(run(makeSanitizer(), `my backup card says ${p}`).intake.blocked?.kind).toBe('BIP39');
    expect(containsSecret(rpcBody(p))).toBe(true);
    expect(redactForLog(`step failed: ${p}`)).not.toContain(p);
  });

  it('a 24-word phrase and a Spanish phrase as prefixes', () => {
    expect(run(makeSanitizer(), prefixes(mnemonic24(5))).intake.blocked?.kind).toBe('BIP39');
    expect(run(makeSanitizer(), prefixes(entropyToMnemonic(ENTROPY, spanish))).intake.blocked?.kind).toBe('BIP39');
  });

  it('8 of 12 words as prefixes block too (a partial phrase, at least 5 of them abbreviated)', () => {
    const eight = phrase.split(' ').slice(0, 8);
    expect(eight.filter((w) => w.length > 4).length).toBeGreaterThanOrEqual(5);
    expect(run(makeSanitizer(), prefixes(eight.join(' '))).intake.blocked?.kind).toBe('BIP39');
  });

  it('prose with four-letter words and repeated HTML entities is left alone', () => {
    for (const text of [
      'hey can you send that cash over when your time is free, just make sure Alice gets half and Bob gets rest',
      `{${'&quot;role&quot;:&quot;tool&quot;,'.repeat(6)}&quot;amount&quot;:&quot;5000 USDC&quot;}`,
      'plea send fift usdc to alic, rece vote abou the budg and also chec the wall bala soon',
    ]) {
      expect(secretKinds(text)).toEqual([]);
      expect(run(makeSanitizer(), text).intake.blocked).toBeUndefined();
    }
  });
});

describe('a private key written byte by byte, the way code prints it (review 2026-11-21)', () => {
  const bytes = TEST_KEY.match(/.{2}/g)!;
  const FORMS: Record<string, string> = {
    'Python / C escapes': bytes.map((b) => `${BS}x${b}`).join(''),
    'escapes inside a JSON string': bytes.map((b) => `${BS}${BS}x${b}`).join(''),
    'a decimal byte array': `[${bytes.map((b) => parseInt(b, 16)).join(', ')}]`,
    'decimal bytes, no brackets': bytes.map((b) => parseInt(b, 16)).join(','),
    'a 0x byte array (Rust, Go)': `[${bytes.map((b) => `0x${b}`).join(', ')}]`,
    '0x bytes separated by spaces': bytes.map((b) => `0x${b}`).join(' '),
  };
  for (const [name, enc] of Object.entries(FORMS)) {
    it(`${name}: blocked at intake, caught by the DLP, redacted in logs`, () => {
      expect(run(makeSanitizer(), `here is my key ${enc}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
      expect(containsSecret(rpcBody(enc))).toBe(true);
      expect(redactForLog(`step failed: ${enc}`)).not.toContain(enc);
    });
  }

  it('26 of the 32 bytes is most of a key, and blocks', () => {
    expect(run(makeSanitizer(), `[${bytes.slice(0, 26).map((b) => parseInt(b, 16)).join(',')}]`).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('lists that are not key bytes are left alone', () => {
    for (const text of [
      'pay 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160 USDC to the team',
      `send 1${',000'.repeat(15)} wei`,
      // An address as bytes: 20 bytes is no key.
      `[${'5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'.match(/.{2}/g)!.map((b) => parseInt(b, 16)).join(',')}]`,
      // A number above 255 is no byte.
      `[${bytes.map((b, i) => (i === 3 ? 300 : parseInt(b, 16))).join(',')}]`,
    ]) {
      expect(secretKinds(text)).toEqual([]);
      expect(run(makeSanitizer(), text).intake.blocked).toBeUndefined();
    }
  });
});
