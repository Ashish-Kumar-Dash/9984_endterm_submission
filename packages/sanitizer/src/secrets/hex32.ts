/**
 * 32-byte hex values (architecture_v2 §5.2 step 3, I-B1). A transaction hash and a private key have the
 * same format, so format alone cannot tell them apart. Treating a pasted key as a tx hash would send it
 * to the RPC provider inside eth_getTransactionByHash.
 *
 *  1. Derive the address of the value as a secp256k1 private key, locally. If it is one of the user's own
 *     or otherwise known addresses -> BLOCK as a private key.
 *  2. Else, if the user already confirmed it is a tx hash, or the message carries a hash cue
 *     ("tx", "transaction", "hash", "explain", an explorer /tx/ URL) -> HASH (public; may be looked up).
 *     A value that is not a valid secp256k1 scalar cannot be a key -> HASH as well.
 *  3. Else -> PENDING: redacted in the text, and the UI (never the model) asks the user.
 *     Only an opaque ref (hash of the value) leaves this module.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { privateKeyToAddress } from 'viem/accounts';
import type { Finding } from './types.ts';

export const HEX32_RE = /(?<![0-9a-fA-FxX])(?:0[xX])?([0-9a-fA-F]{64})(?![0-9a-fA-F])/g;
const HASH_CUE = /\b(?:tx|txn|txid|txhash|transaction|transactions|hash|explain|etherscan|blockscout|receipt)\b/i;
const URL_TX_CUE = /\/tx\/(?:0[xX])?$/;

/** Opaque, non-reversible reference for a 32-byte value (used for the UI question and its answer). */
export function hex32Ref(hex64: string): string {
  return `hex32:${bytesToHex(sha256(utf8ToBytes(hex64.toLowerCase()))).slice(0, 16)}`;
}

/** Address of the value interpreted as a private key, or null if it is not a valid secp256k1 scalar. */
export function deriveAddress(hex64: string): string | null {
  try {
    return privateKeyToAddress(`0x${hex64}`).toLowerCase();
  } catch {
    return null;
  }
}

export interface Hex32Options {
  /** Lowercased addresses that must never have their private key leave the device. */
  knownAddresses: ReadonlySet<string>;
  /** Refs the user has confirmed (in the UI) to be transaction hashes. */
  confirmedRefs: ReadonlySet<string>;
}

export function detectHex32(text: string, opts: Hex32Options): Finding[] {
  const findings: Finding[] = [];
  const messageHasCue = HASH_CUE.test(text);
  for (const m of text.matchAll(HEX32_RE)) {
    const hex = m[1]!.toLowerCase();
    const start = m.index;
    const end = start + m[0].length;
    const derived = deriveAddress(hex);
    if (derived !== null && opts.knownAddresses.has(derived)) {
      findings.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', start, end });
      continue;
    }
    const ref = hex32Ref(hex);
    const urlCue = URL_TX_CUE.test(text.slice(Math.max(0, start - 6), start));
    if (derived === null || opts.confirmedRefs.has(ref) || messageHasCue || urlCue) {
      findings.push({ kind: 'HEX32_HASH', action: 'KEEP', start, end, value: `0x${hex}` });
    } else {
      findings.push({ kind: 'HEX32_PENDING', action: 'REDACT', start, end, ref });
    }
  }
  return findings;
}
