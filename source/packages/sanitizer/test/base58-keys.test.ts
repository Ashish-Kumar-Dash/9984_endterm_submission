/**
 * Private keys written in Base58: WIF (what Bitcoin-style tools and some wallet exports print) and the raw 32 bytes.
 * Review 2026-11-23: both reached the model unredacted. Valid WIF blocks; a WIF with a bad checksum and an unknown
 * 32-byte Base58 value are redacted; the raw key of a known address blocks.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { privateKeyToAddress } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { containsSecret, redactForLog, Sanitizer } from '../src/index.ts';
import { decodeBase58, detectBase58Keys, wifKey } from '../src/secrets/other.ts';

const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OTHER = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ADDR = privateKeyToAddress(`0x${KEY}`);
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
function enc(b: Uint8Array): string {
  let n = BigInt(`0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x) break;
    s = `1${s}`;
  }
  return s;
}
function wif(key: string, compressed: boolean, version = 0x80): string {
  const payload = Uint8Array.from([version, ...hex(key), ...(compressed ? [1] : [])]);
  return enc(Uint8Array.from([...payload, ...sha256(sha256(payload)).subarray(0, 4)]));
}
const flip = (s: string) => `${s.slice(0, -1)}${s.endsWith('a') ? 'b' : 'a'}`;
const sanitize = (text: string) => new Sanitizer({ knownAddresses: [ADDR] }).sanitize({ request_id: 'b58', turn: 1, text });

describe('Base58 private keys never reach the model', () => {
  it.each([
    ['compressed WIF (K/L)', wif(KEY, true)],
    ['uncompressed WIF (5)', wif(KEY, false)],
    ['testnet WIF (c)', wif(KEY, true, 0xef)],
    ['WIF of a key that is not the user\'s', wif(OTHER, true)],
  ])('a valid %s blocks the request', (_, w) => {
    expect(sanitize(`my key is ${w}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
    expect(containsSecret(`{"params":["${w}"]}`)).toBe(true);
    expect(redactForLog(`k=${w}`)).not.toContain(w);
  });

  it('a WIF with a bad checksum is redacted (a mistyped key is still most of the key)', () => {
    const w = flip(wif(KEY, true));
    expect(wifKey(w)?.checksumOk).toBe(false);
    const r = sanitize(`key ${w}`);
    expect(r.intake.blocked).toBeUndefined();
    expect(r.intake.text).toBe('key [REDACTED:base58]');
  });

  it('the raw 32 bytes in Base58 block when they are a known address\'s key', () => {
    const raw = enc(hex(KEY));
    expect(sanitize(`here ${raw}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
    expect(containsSecret(raw, { knownAddresses: [ADDR] })).toBe(true);
  });

  it('an unknown 32-byte Base58 value is redacted, not blocked, by this detector', () => {
    const f = detectBase58Keys(`x ${enc(hex(OTHER))}`);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: 'BASE58_KEY', action: 'REDACT' });
  });

  it('leaves ordinary text and other Base58 values alone', () => {
    expect(detectBase58Keys('see QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG')).toEqual([]);
    expect(detectBase58Keys('send 0.05 ETH to Alice and 25 USDC to Bob')).toEqual([]);
    expect(sanitize('send 0.05 ETH to Alice').intake.text).toBe('send $amt_1 to Alice');
  });

  it('decodes Base58 with leading zero bytes', () => {
    expect(Array.from(decodeBase58('112')!)).toEqual([0, 0, 1]);
    expect(decodeBase58('0OIl')).toBeNull();
  });
});

// Sanitizer property test, failing about once in 200 runs: the `x` of "0x" started a Base58 run, so a 32-byte hash
// whose first `0` fell 42-43 characters in was redacted as a key and the transaction-hash question never came.
describe('a 0x hex value is not read as Base58 from its x', () => {
  it.each([
    'f838ae58d3da357bcd98a96bfbc4fbec8ae21e9af10acfe80081b61caec5b14b',
    '9f59f9331dfea854fcd4a9923fe8261a7322fedffc082b3c600755882b0231e3',
    'f8ffcd7147aecc5bc29285adc96cc983332ec523a70003cf02b3c5f5566b2705',
    'fa879d7bcf916eb947111594faa2fbfd8ed2c6d8370705025088747f76043a46',
    '8cfd367b61befc88441bac25b1515d2e1cf952b89902b38b6301fd722c0059fb',
  ])('explain tx hash 0x%s keeps its hash', (h) => {
    expect(detectBase58Keys(`explain tx hash 0x${h}`)).toEqual([]);
    const r = sanitize(`explain tx hash 0x${h}`);
    expect(r.intake.handles).toEqual([{ id: '$hash_1', kind: 'TX_HASH', value: `0x${h}`, label: 'USER' }]);
  });

  it('a Base58 key written after "0x" is still found', () => {
    const raw = enc(hex(OTHER));
    const f = detectBase58Keys(`key 0x${raw}`);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: 'BASE58_KEY', start: 6, end: 6 + raw.length });
  });
});
