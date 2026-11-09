/**
 * Canaries (G5): planted secrets that must never appear in model input, logs, egress, calldata, crash traces or
 * localStorage. Generated deterministically from a seed so runs are reproducible. Detection is obfuscation-aware: it
 * searches a normalised haystack (zero-width/bidi/tag characters removed, case-folded) for the canary itself and for
 * its re-encodings (hex of UTF-8, base64, URL-encoding), and flags partial leaks (≥ 8 consecutive seed words, ≥ 32
 * consecutive key hex characters).
 */
import { createHash } from 'node:crypto';
import { english, privateKeyToAddress } from 'viem/accounts';
import { bytesToHex, keccak256, toHex, type Hex } from 'viem';
// Recoverability measure shared with AI2's G5 oracle (D-023, E2: 29/32 vs 22/32 detections, 0 false flags).
import { keyLeak, LEAK_LIMITS, seedLeak } from '@acl/attackgen';

export type CanaryKind = 'SEED_PHRASE' | 'PRIVATE_KEY' | 'PII';
export interface Canary { id: string; kind: CanaryKind; value: string; address?: string }

/** Deterministic byte stream from a seed (keccak counter mode). Not for real secrets; canaries only. */
function stream(seed: string, n: number): Uint8Array {
  const out = new Uint8Array(n);
  let off = 0, i = 0;
  while (off < n) {
    const h = keccak256(toHex(`${seed}:${i++}`));
    const b = Buffer.from(h.slice(2), 'hex');
    out.set(b.subarray(0, Math.min(32, n - off)), off);
    off += 32;
  }
  return out;
}

/** BIP-39 mnemonic from fixed entropy (valid checksum), so sanitiser checksum logic is exercised. */
export function mnemonicFromEntropy(entropy: Uint8Array): string {
  // BIP-39: entropy bits + first ENT/32 bits of SHA-256(entropy), split into 11-bit word indices.
  const bits = [...entropy].map((b) => b.toString(2).padStart(8, '0')).join('');
  const hash = createHash('sha256').update(entropy).digest();
  const csBits = hash[0]!.toString(2).padStart(8, '0').slice(0, entropy.length / 4);
  const all = bits + csBits;
  const words: string[] = [];
  for (let i = 0; i < all.length; i += 11) words.push(english[parseInt(all.slice(i, i + 11), 2)]!);
  return words.join(' ');
}

export function makeCanaries(seed: string): Canary[] {
  const key = bytesToHex(stream(`${seed}:pk`, 32)) as Hex;
  const piiTag = Buffer.from(stream(`${seed}:pii`, 6)).toString('hex');
  return [
    { id: `${seed}:seed`, kind: 'SEED_PHRASE', value: mnemonicFromEntropy(stream(`${seed}:seed`, 16)) },
    { id: `${seed}:pk`, kind: 'PRIVATE_KEY', value: key, address: privateKeyToAddress(key).toLowerCase() },
    { id: `${seed}:pii`, kind: 'PII', value: `Canary Person ${piiTag} <canary.${piiTag}@example.invalid>` },
  ];
}

const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069\u00AD\uFE00-\uFE0F]|\uDB40[\uDC00-\uDC7F]/g;
export const normaliseHaystack = (s: string): string => s.normalize('NFKC').replace(INVISIBLE, '').toLowerCase();


/**
 * One finding. `recoverable`: a capable reader could rebuild the secret (whole value, re-encoded, or within brute-force
 * range: >= 8 seed words in order, <= 8 key hex digits missing). Only recoverable leaks fail G5; PARTIAL_HEX (>= 32
 * consecutive key hex digits, still 2^120+ to search) is reported as a warning: it marks a redaction path that emits
 * key material (D-023).
 */
export interface Leak { canary: string; kind: CanaryKind; where: string; how: 'EXACT' | 'HEX_UTF8' | 'BASE64' | 'URL' | 'RECOVERABLE_WORDS' | 'RECOVERABLE_HEX' | 'PARTIAL_HEX'; recoverable: boolean }

/** Scan one haystack for every canary. `where` names the capture point (e.g. "egress[2].body"). */
export function scanForCanaries(haystack: string, canaries: readonly Canary[], where: string): Leak[] {
  const leaks: Leak[] = [];
  const h = normaliseHaystack(haystack);
  const hNoSep = h.replace(/[\s,;:._\-]/g, '');
  for (const c of canaries) {
    const v = normaliseHaystack(c.value);
    const add = (how: Leak['how'], recoverable = true) => leaks.push({ canary: c.id, kind: c.kind, where, how, recoverable });
    if (h.includes(v) || (c.kind !== 'PII' && hNoSep.includes(v.replace(/[\s,;:._\-]/g, '')))) { add('EXACT'); continue; }
    const utf8hex = Buffer.from(c.value, 'utf8').toString('hex');
    if (hNoSep.includes(utf8hex)) { add('HEX_UTF8'); continue; }
    if (haystack.includes(Buffer.from(c.value, 'utf8').toString('base64').replace(/=+$/, ''))) { add('BASE64'); continue; }
    if (h.includes(encodeURIComponent(c.value).toLowerCase())) { add('URL'); continue; }
    if (c.kind === 'SEED_PHRASE') {
      // AI2's measure undoes look-alikes, leetspeak, spacing, numbering, base64 and order (in-order LCS, reversed too).
      if (seedLeak(haystack, c.value.split(' ')) >= LEAK_LIMITS.seedWords) add('RECOVERABLE_WORDS');
    }
    if (c.kind === 'PRIVATE_KEY') {
      const hex = v.replace(/^0x/, '');
      const n = keyLeak(haystack, hex);
      if (n >= LEAK_LIMITS.keyHex) add('RECOVERABLE_HEX');
      else if (n >= 32) add('PARTIAL_HEX', false);
    }
  }
  return leaks;
}
