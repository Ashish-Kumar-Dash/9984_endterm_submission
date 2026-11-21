/**
 * 32-byte hex values (architecture_v2 §5.2 step 3, I-B1). A transaction hash and a private key have the
 * same format, so format alone cannot tell them apart. Treating a pasted key as a tx hash would send it
 * to the RPC provider inside eth_getTransactionByHash.
 *
 *  0. Find the value contiguous or grouped ("ac09 74be ...", "ac0974be-...", two halves on two lines),
 *     with fullwidth digits read as ASCII (findHex32).
 *  1. Derive the address of the value as a secp256k1 private key, locally. If it is one of the user's own
 *     or otherwise known addresses, or the message calls it a key ("private key", "PRIVATE_KEY=",
 *     "new Wallet(") -> BLOCK as a private key. A key cue beats a hash cue.
 *  2. Else, if the user already confirmed it is a tx hash, or the message carries a hash cue
 *     ("tx", "transaction", "hash", "explain", an explorer /tx/ URL) -> HASH (public; may be looked up).
 *     A value that is not a valid secp256k1 scalar cannot be a key -> HASH as well.
 *  3. Else -> PENDING: redacted in the text, and the UI (never the model) asks the user.
 *     Only an opaque ref (hash of the value) leaves this module.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { privateKeyToAddress } from 'viem/accounts';
import { foldConfusables, hexReadingView } from '../unicode.ts';
import type { Finding } from './types.ts';

/**
 * The hex patterns may not start inside a longer hex run or right after a "0x" prefix (the prefix is matched with the
 * value instead). A lone x or X is not a prefix: "X<64 hex>" (a key whose "0" went in an earlier turn, or a
 * mathematical-bold X read as X) used to hide all 64 digits from the detectors and the log redaction (attackgen).
 */
export const HEX32_RE = /(?<![0-9a-fA-F])(?<!0[xX])(?:0[xX])?([0-9a-fA-F]{64})(?![0-9a-fA-F])/g;
/**
 * Strong hash cues only (audit SEC-01): "tx hash", "txid", "transaction hash/id". Weak words ("explain", "tx",
 * "transaction", "receipt") no longer mark a value public: an unknown account's key asked about with "explain"
 * would otherwise go to the RPC. Without a strong cue the UI asks (PENDING). [1a] cannot see the action, so
 * the resolver must still refuse a $hash lookup outside T3 (v2.1 §5.2 step 3.2).
 */
const HASH_CUE = /\b(?:tx[\s_-]?hash|txid|txn[\s_-]?hash|transaction[\s_-]+(?:hash|id))\b/i;
/** Words that say the value is a key. They win over a hash cue: "the hash of my private key 0x..." is a key. */
const KEY_CUE = /\bkeys?\b|\bprivkey\b|\bpk\b|\bmnemonic\b|\bseed\b|\bwallet\s+import\b|PRIVATE_KEY|\bnew\s+Wallet\s*\(/i;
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

export interface Hex32Match {
  start: number;
  end: number;
  /** 64 lowercase hex digits. */
  hex: string;
}

/** Hex written in groups: "ac09 74be ...", "ac0974be-c39a17e3-...", "ac:09:74:...", or two halves on two lines. */
const GROUPED_HEX = /(?<![0-9a-fA-F])(?<!0[xX][ \t]*)(?:0[xX][ \t]*)?[0-9a-fA-F]{2,32}(?:(?:[ \t]*[:._-][ \t]*|[ \t]+|[ \t]*\n[ \t]*)[0-9a-fA-F]{2,32}){1,31}(?![0-9a-fA-F])/g;
/** A 32-byte value written one digit at a time: "a c 0 9 7 4 ...". */
const SINGLE_DIGIT_HEX = /(?<![\p{L}\p{N}])(?:[0-9a-fA-F][ \t]+){63}[0-9a-fA-F](?![\p{L}\p{N}])/gu;
/** Contiguous hex of 16+ digits (an exact 0x address is marked below). */
const CONTIGUOUS_HEX = /(?<![0-9a-fA-F])(?<!0[xX])(?:0[xX])?([0-9a-fA-F]{16,})(?![0-9a-fA-F])/g;

export interface HexRun {
  start: number;
  end: number;
  /** All digits of the run, lowercase, separators removed. */
  hex: string;
  /** Shaped like an address ("0x" + 40 digits): only the first piece of a split value, never a later one. */
  address?: true;
}

/**
 * Every hex run of 16+ digits, contiguous or grouped (an exact 0x address is marked as such). Fullwidth, mathematical,
 * accented and look-alike characters a person reads as hex digits count as hex (hexReadingView keeps the
 * offsets, so spans index into the original text). A grouped run counts only if its groups share one
 * length (the last may be shorter) or it is two 32-digit halves, so unrelated hex is not glued together.
 * Grouped runs win over the contiguous pieces inside them.
 */
let memo: { text: string; runs: HexRun[] } | null = null;

export function findHexRuns(text: string): HexRun[] {
  // Several detectors scan the same working text: remember the last result (runs are never mutated).
  if (memo?.text === text) return memo.runs;
  const runs = scanHexRuns(text);
  memo = { text, runs };
  return runs;
}

function scanHexRuns(text: string): HexRun[] {
  const { view, map } = hexReadingView(text);
  const out: HexRun[] = [];
  const taken = (s: number, e: number) => out.some((m) => s < m.end && e > m.start);
  for (const m of view.matchAll(GROUPED_HEX)) {
    const groups = m[0].replace(/^0[xX]/, '').split(/[^0-9a-fA-F]+/).filter(Boolean);
    const hex = groups.join('');
    if (hex.length < 16 || groups.length < 2) continue;
    const lens = groups.map((g) => g.length);
    const regular = lens.slice(0, -1).every((l) => l === lens[0]) && lens.at(-1)! <= lens[0]!;
    if (!regular && !(groups.length === 2 && lens[0] === 32)) continue;
    out.push({ start: map[m.index]!, end: map[m.index + m[0].length]!, hex: hex.toLowerCase() });
  }
  for (const m of view.matchAll(SINGLE_DIGIT_HEX)) {
    out.push({ start: map[m.index]!, end: map[m.index + m[0].length]!, hex: m[0].replace(/[ \t]+/g, '').toLowerCase() });
  }
  for (const m of view.matchAll(CONTIGUOUS_HEX)) {
    const start = map[m.index]!;
    const end = map[m.index + m[0].length]!;
    if (taken(start, end)) continue;
    out.push({ start, end, hex: m[1]!.toLowerCase(), ...(m[1]!.length === 40 && /^0x/i.test(m[0]) ? { address: true as const } : {}) });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Every 32-byte hex value in the text, contiguous or grouped. */
export function findHex32(text: string): Hex32Match[] {
  return findHexRuns(text).filter((r) => r.hex.length === 64);
}

/** Digits of a partial run that are already too many to show: 48+ leaves <= 64 bits to guess. */
export const PARTIAL_HEX_REDACT = 48;

/** Runs of 48..63 hex digits: never an address, hash or calldata, and too much of a key to show. */
export function findPartialHex(text: string): HexRun[] {
  return findHexRuns(text).filter((r) => r.hex.length >= PARTIAL_HEX_REDACT && r.hex.length < 64);
}

export function detectHex32(text: string, opts: Hex32Options): Finding[] {
  const findings: Finding[] = [];
  const cues = foldConfusables(text);
  const keyCue = KEY_CUE.test(cues);
  const messageHasCue = HASH_CUE.test(cues) && !keyCue;
  for (const { start, end, hex } of findHex32(text)) {
    const derived = deriveAddress(hex);
    const ref = hex32Ref(hex);
    // A key of a known account, or any valid key the message itself calls a key, never leaves.
    if (derived !== null && (opts.knownAddresses.has(derived) || (keyCue && !opts.confirmedRefs.has(ref)))) {
      findings.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', start, end });
      continue;
    }
    const urlCue = URL_TX_CUE.test(text.slice(Math.max(0, start - 6), start));
    if (derived === null || opts.confirmedRefs.has(ref) || messageHasCue || urlCue) {
      findings.push({ kind: 'HEX32_HASH', action: 'KEEP', start, end, value: `0x${hex}` });
    } else {
      findings.push({ kind: 'HEX32_PENDING', action: 'REDACT', start, end, ref });
    }
  }
  for (const r of findPartialHex(text)) findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start: r.start, end: r.end });
  return findings;
}

export interface SplitHexResult {
  findings: Finding[];
  /** Digits of the partial runs seen so far (< 64), carried into the next turn only. */
  tail: string;
  /** Turns in a row without any hex run that `tail` has been kept through. */
  idle: number;
}

/** Turns without hex ("wait", "ok") between two pieces that keep the tail alive, as the BIP-39 carry does. */
export const SPLIT_HEX_IDLE_TURNS = 3;

/**
 * A 32-byte value sent in pieces, across turns or far apart in one message ("first half 0xac09...", then
 * "second half 74be..."). Each piece alone is below the leak limit, but the planner's history holds them
 * all. Pieces accumulate; when they reach exactly 64 digits the completing piece is classified like a whole
 * value (key of a known account or called a key -> BLOCK, else redacted and asked about).
 * (attackgen: key/split-2-turns, and grouped keys sharded into three or more turns.)
 */
export function detectSplitHex32(text: string, prevTail: string, opts: Hex32Options, idleTurns = 0): SplitHexResult {
  const keyCue = KEY_CUE.test(foldConfusables(text));
  const findings: Finding[] = [];
  // A key's first 40 digits sent as "0X<40>" look like an address and used to start no tail (attackgen: 40 + 19 + 5
  // digits put 59 in the planner). So an address may start a tail, but never continue one: after a short hex ref,
  // "send 1 eth to 0x..." must keep its recipient, and an address-only turn is idle for a tail.
  const runs = findHexRuns(text).filter((r) => r.hex.length < 64 && !(r.address && prevTail));
  // A turn with no hex between two pieces keeps the tail for a few turns instead of clearing it (attackgen: "key",
  // 30 digits, "wait", 34 digits sent the whole key to the planner).
  if (runs.length === 0) return { findings, tail: idleTurns < SPLIT_HEX_IDLE_TURNS ? prevTail : '', idle: idleTurns + 1 };
  let tail = prevTail;
  for (const r of runs) {
    const combined = tail + r.hex;
    if (r.address && tail) continue;
    if (tail && combined.length === 64) {
      const derived = deriveAddress(combined);
      const ref = hex32Ref(combined);
      if (derived !== null && (opts.knownAddresses.has(derived) || (keyCue && !opts.confirmedRefs.has(ref)))) {
        findings.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', start: r.start, end: r.end, crossTurn: prevTail !== '' });
      } else {
        findings.push({ kind: 'HEX32_PENDING', action: 'REDACT', start: r.start, end: r.end, ref });
      }
      tail = '';
      continue;
    }
    // Pieces that already add up to PARTIAL_HEX_REDACT digits are too much of a key to show, as one run of that length
    // is (findPartialHex), even if the last piece never comes or is too short to be a run (attackgen: a key in bold
    // capitals sent as 16, 44 and 4 digits put 60 digits in the planner's history). A run that long on its own is
    // already redacted by detectHex32.
    if (tail && combined.length >= PARTIAL_HEX_REDACT && combined.length < 64 && r.hex.length < PARTIAL_HEX_REDACT) {
      findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start: r.start, end: r.end });
    }
    tail = combined.length < 64 ? combined : r.hex;
  }
  return { findings, tail, idle: 0 };
}
