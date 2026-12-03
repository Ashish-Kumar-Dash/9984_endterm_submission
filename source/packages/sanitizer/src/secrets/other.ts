/**
 * Remaining secret detectors (architecture_v2 §5.2 step 3):
 *  - extended private keys (xprv/tprv/yprv/zprv/uprv/vprv and SLIP-132 capitals) -> BLOCK,
 *    even with a bad Base58Check checksum (a mistyped xprv is still mostly recoverable);
 *  - extended public keys -> REDACT (an xpub reveals every derived address: PRIVATE, not SECRET);
 *  - Base58 private keys: a WIF key (Base58Check, version 0x80 or 0xEF) with a valid checksum -> BLOCK, with a bad
 *    checksum -> REDACT (a mistyped key is still most of the key); a bare 43-44 character Base58 run that decodes to a
 *    valid secp256k1 scalar -> BLOCK when it is the key of a known address, otherwise REDACT (it could be a Solana
 *    address, which this wallet has no use for);
 *  - Ethereum keystore JSON v3 -> BLOCK;
 *  - the secret registry: exact-match of the session key and planted canaries -> BLOCK (I-B9).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { skeleton } from '../unicode.ts';
import { deriveAddress } from './hex32.ts';
import type { Finding } from './types.ts';

const B58 = '1-9A-HJ-NP-Za-km-z';
const XPRV_RE = new RegExp(`(?<![${B58}])[xtyzuvYZUV]prv[${B58}]{100,108}(?![${B58}])`, 'g');
const XPUB_RE = new RegExp(`(?<![${B58}])[xtyzuvYZUV]pub[${B58}]{100,108}(?![${B58}])`, 'g');

export function detectExtendedKeys(text: string): Finding[] {
  const out: Finding[] = [];
  for (const m of text.matchAll(XPRV_RE)) out.push({ kind: 'XPRV', action: 'BLOCK', start: m.index, end: m.index + m[0].length });
  for (const m of text.matchAll(XPUB_RE)) out.push({ kind: 'XPUB', action: 'REDACT', start: m.index, end: m.index + m[0].length });
  return out;
}

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** A WIF key: 51 characters (uncompressed, '5' / testnet '9') or 52 (compressed, 'K' 'L' / testnet 'c'). */
const WIF_RE = new RegExp(`(?<![${B58}])(?:[59][${B58}]{50}|[KLc][${B58}]{51})(?![${B58}])`, 'g');
/** 32 bytes in plain Base58 are 43 or 44 characters. */
const B58_32_RE = new RegExp(`(?<![${B58}])[${B58}]{43,44}(?![${B58}])`, 'g');
const WIF_VERSIONS = new Set([0x80, 0xef]);
/**
 * A Base58 key has letters outside a-f: a run of hex-alphabet characters is hex, such as the part of a transaction hash
 * between two zeros (Base58 has no '0'). 43 random Base58 characters are all in [1-9a-fA-F] about once in 10^19.
 */
const NOT_HEX_LETTER = /[g-zG-Z]/;

/** Base58 to bytes (leading '1's are zero bytes), or null when a character is not Base58. */
export function decodeBase58(s: string): Uint8Array | null {
  let n = 0n;
  for (const c of s) {
    const v = B58_ALPHABET.indexOf(c);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  while (zeros < s.length && s[zeros] === '1') zeros++;
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...body]);
}

const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** The 32-byte key inside a WIF string, and whether its Base58Check checksum holds; null if it is not WIF-shaped. */
export function wifKey(s: string): { keyHex: string; checksumOk: boolean } | null {
  const b = decodeBase58(s);
  if (!b || (b.length !== 37 && b.length !== 38) || !WIF_VERSIONS.has(b[0]!)) return null;
  if (b.length === 38 && b[33] !== 0x01) return null;
  const payload = b.subarray(0, b.length - 4);
  const sum = sha256(sha256(payload)).subarray(0, 4);
  const checksumOk = sum.every((x, i) => x === b[b.length - 4 + i]);
  return { keyHex: hexOf(b.subarray(1, 33)), checksumOk };
}

/**
 * Private keys written in Base58 (WIF, or the raw 32 bytes). `knownAddresses`: lowercased addresses whose key must
 * block (the user's accounts, the session key); any other key-shaped value is redacted so it never reaches the model.
 */
export function detectBase58Keys(text: string, knownAddresses: ReadonlySet<string> = new Set()): Finding[] {
  const out: Finding[] = [];
  const taken: Array<[number, number]> = [];
  // "0x…": `0` is not Base58 but `x` is, so the x of a hex prefix joined the run. A 32-byte hash whose first `0` fell
  // 42-43 characters in then passed the not-hex-letter test on that x and was redacted as a key, so "explain tx hash
  // 0xf838…" lost its hash (sanitizer properties test). And a Base58 key written after "0x" made a run one character
  // too long, so it was never found. The scan reads that x as the `0` before it; positions stay the same.
  const scan = text.replace(/0[xX](?=[1-9A-HJ-NP-Za-km-z])/g, '00');
  for (const m of scan.matchAll(WIF_RE)) {
    if (!NOT_HEX_LETTER.test(m[0])) continue;
    const wif = wifKey(m[0]);
    if (!wif || deriveAddress(wif.keyHex) === null) continue;
    const at = { start: m.index, end: m.index + m[0].length };
    taken.push([at.start, at.end]);
    out.push(wif.checksumOk ? { kind: 'PRIVATE_KEY', action: 'BLOCK', ...at } : { kind: 'BASE58_KEY', action: 'REDACT', ...at });
  }
  for (const m of scan.matchAll(B58_32_RE)) {
    if (taken.some(([a, b]) => m.index < b && a < m.index + m[0].length) || !NOT_HEX_LETTER.test(m[0])) continue;
    const b = decodeBase58(m[0]);
    if (!b || b.length !== 32) continue;
    const derived = deriveAddress(hexOf(b));
    if (derived === null) continue;
    const at = { start: m.index, end: m.index + m[0].length };
    out.push(knownAddresses.has(derived) ? { kind: 'PRIVATE_KEY', action: 'BLOCK', ...at } : { kind: 'BASE58_KEY', action: 'REDACT', ...at });
  }
  return out;
}

export function detectKeystore(text: string): Finding[] {
  const hasCrypto = /"crypto"\s*:/i.test(text);
  const hasCipher = /"ciphertext"\s*:/i.test(text);
  const hasKdf = /"kdf(?:params)?"\s*:/i.test(text);
  return hasCrypto && hasCipher && hasKdf ? [{ kind: 'KEYSTORE', action: 'BLOCK', start: 0, end: text.length }] : [];
}

/**
 * Exact-match registry for secrets this device knows about (session key, canaries). Matching runs on the
 * skeleton of the text, so spacing, case, "0x" and punctuation tricks do not hide a registered secret.
 * The registry never exposes its contents.
 */
export class SecretRegistry {
  static readonly MIN_SKELETON_LENGTH = 8;
  readonly #skeletons: string[] = [];

  add(secret: string): void {
    const s = skeleton(secret.replace(/^0x/i, ''));
    if (s.length < SecretRegistry.MIN_SKELETON_LENGTH)
      throw new Error(`secret too short to register safely (min ${SecretRegistry.MIN_SKELETON_LENGTH} letters/digits)`);
    if (!this.#skeletons.includes(s)) this.#skeletons.push(s);
  }

  get size(): number {
    return this.#skeletons.length;
  }

  /** Number of registered secrets present anywhere in the text. */
  countIn(text: string): number {
    if (this.#skeletons.length === 0) return 0;
    const sk = skeleton(text);
    return this.#skeletons.filter((s) => sk.includes(s)).length;
  }

  clear(): void {
    this.#skeletons.length = 0;
  }
}

export function detectRegistry(text: string, registry: SecretRegistry | undefined): Finding[] {
  const n = registry?.countIn(text) ?? 0;
  return Array.from({ length: n }, (): Finding => ({ kind: 'REGISTRY_SECRET', action: 'BLOCK', start: 0, end: text.length }));
}
