/**
 * Remaining secret detectors (architecture_v2 §5.2 step 3):
 *  - extended private keys (xprv/tprv/yprv/zprv/uprv/vprv and SLIP-132 capitals) -> BLOCK,
 *    even with a bad Base58Check checksum (a mistyped xprv is still mostly recoverable);
 *  - extended public keys -> REDACT (an xpub reveals every derived address: PRIVATE, not SECRET);
 *  - Ethereum keystore JSON v3 -> BLOCK;
 *  - the secret registry: exact-match of the session key and planted canaries -> BLOCK (I-B9).
 */
import { skeleton } from '../unicode.ts';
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
