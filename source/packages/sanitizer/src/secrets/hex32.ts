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
 *  2. Else, if the user already confirmed it is a tx hash, or a strong hash cue ("tx hash", "txid", "transaction
 *     id") introduces this value, or it follows an explorer URL's /tx/ -> HASH (public; may be looked up).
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
const HASH_CUE = /\b(?:tx[\s_-]?hash(?:es)?|txids?|txn[\s_-]?hash(?:es)?|transaction[\s_-]+(?:hash(?:es)?|ids?))\b/i;
/** Only separators between two values: a cue before the first covers the list ("tx hashes: 0xA, 0xB"). */
const LIST_SEP = /^(?:[\s,;&|-]|\band\b|\bor\b)*$/i;
/**
 * Words that say the value is a key. They win over a hash cue: "the hash of my private key 0x..." is a key.
 * "key" also ends an identifier ("PRIVATE_KEY", "signing_key", "privateKey"), but not inside a word ("monkey", "keyboard").
 */
const KEY_CUE = /(?:\b|_)keys?(?![a-z])|\bprivkey\b|\bpk\b|\bmnemonic\b|\bseed\b|\bwallet\s+import\b|\bnew\s+Wallet\s*\(/i;
const CAMEL_KEY_CUE = /[a-z](?:Key|KEY)s?(?![a-z])/;
const hasKeyCue = (s: string) => KEY_CUE.test(s) || CAMEL_KEY_CUE.test(s);
/** An explorer link: a scheme or a dotted host before "/tx/". A bare "/tx/<value>" is not one. */
const URL_TX_CUE = /(?:https?:\/\/[^\s/]+|\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?::\d+)?)(?:\/[^\s/]+)*\/tx\/(?:0[xX])?$/i;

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
const GROUPED_HEX = /(?<![0-9a-fA-F])(?<!0[xX][ \t]*)(?:0[xX][ \t]*)?[0-9a-fA-F]{2,32}(?:(?:[ \t]*[:._-][ \t]*|[ \t]+|[ \t]*\n[ \t]*)[0-9a-fA-F]{2,32}){1,47}(?![0-9a-fA-F])/g;
/** A 32-byte value written one digit at a time: "a c 0 9 7 4 ...". */
const SINGLE_DIGIT_HEX = /(?<![\p{L}\p{N}])(?:[0-9a-fA-F][ \t]+){63}[0-9a-fA-F](?![\p{L}\p{N}])/gu;
/** Contiguous hex of 16+ digits (an exact 0x address is marked below). */
const CONTIGUOUS_HEX = /(?<![0-9a-fA-F])(?<!0[xX])(?:0[xX])?([0-9a-fA-F]{16,})(?![0-9a-fA-F])/g;
/**
 * Hex written in irregular groups: whole words of 2..63 hex digits joined only by spaces, tabs, one line break or one
 * of `:._-` ("ac0974bec3 9a17e36 ba4a6b4d238ff944bacb 478cbed5...", or a key wrapped at any width). GROUPED_HEX takes
 * only groups of one length, so these used to fall apart into pieces under 16 digits that no detector saw, and a
 * known account's key reached the planner, the egress check and the logs whole (privacy re-review 2026-11-21).
 */
const LOOSE_HEX = /(?<![0-9A-Za-z])(?:0[xX][ \t]*)?[0-9a-fA-F]{2,63}(?:(?:[ \t]*[:._-][ \t]*|[ \t]+|[ \t]*\r?\n[ \t]*)(?:0[xX])?[0-9a-fA-F]{2,63}){1,63}(?![0-9A-Za-z])/g;
const LOOSE_TOKEN = /(0[xX])?([0-9a-fA-F]+)/g;
/** Letters a-f a run of irregular groups needs: 64 random hex digits hold ~24, a list of amounts holds none. */
const LOOSE_MIN_LETTERS = 8;
/** One group at least this long: prose made of hex-looking words ("a bad cafe faced a decade") never has one. */
const LOOSE_MIN_LONGEST = 8;

interface LooseToken {
  start: number;
  end: number;
  hex: string;
  /** "0x" + 40 digits: an address, which is never taken as a piece of a key here. */
  address: boolean;
}

/** Irregular groups that a person reads as one value: tokens qualify together, see LOOSE_MIN_*. */
function looseQualifies(tokens: readonly LooseToken[]): boolean {
  if (tokens.length < 2 || tokens.some((t) => t.address)) return false;
  if (Math.max(...tokens.map((t) => t.hex.length)) < LOOSE_MIN_LONGEST) return false;
  return tokens.reduce((n, t) => n + (t.hex.match(/[a-f]/gi)?.length ?? 0), 0) >= LOOSE_MIN_LETTERS;
}

/**
 * Runs of irregular groups (LOOSE_HEX): the whole run when it holds 48..64 digits, else every stretch of consecutive
 * groups that adds up to exactly 64 digits (a key with hex-looking words around it: "add ac0974bec3 9a17e36 ...").
 * Offsets index into `view`.
 */
function looseRuns(view: string): Array<{ start: number; end: number; hex: string }> {
  const out: Array<{ start: number; end: number; hex: string }> = [];
  for (const m of view.matchAll(LOOSE_HEX)) {
    const tokens: LooseToken[] = [];
    for (const t of m[0].matchAll(LOOSE_TOKEN)) {
      const start = m.index + t.index;
      tokens.push({ start, end: start + t[0].length, hex: t[2]!.toLowerCase(), address: Boolean(t[1]) && t[2]!.length === 40 });
    }
    const total = tokens.reduce((n, t) => n + t.hex.length, 0);
    if (total >= PARTIAL_HEX_REDACT && total <= 64) {
      if (looseQualifies(tokens)) out.push({ start: tokens[0]!.start, end: tokens.at(-1)!.end, hex: tokens.map((t) => t.hex).join('') });
      continue;
    }
    for (let i = 0; i < tokens.length; i++) {
      let sum = 0;
      for (let j = i; j < tokens.length && sum < 64; j++) {
        sum += tokens[j]!.hex.length;
        const piece = tokens.slice(i, j + 1);
        if (sum === 64 && looseQualifies(piece)) {
          out.push({ start: tokens[i]!.start, end: tokens[j]!.end, hex: piece.map((t) => t.hex).join('') });
          i = j;
        }
      }
    }
  }
  return out;
}

/** Groups of one length, the last may be shorter. */
function regularGroups(groups: ReadonlyArray<{ hex: string }>): boolean {
  const first = groups[0]!.hex.length;
  return groups.slice(0, -1).every((g) => g.hex.length === first) && groups.at(-1)!.hex.length <= first;
}

/**
 * A grouped run that is irregular or over 64 digits because a word or number sits next to the value ("add ac09 74be
 * …", "note 12: ac09 …", "… ff80 add"): every regular stretch of consecutive groups with exactly 64 digits that starts
 * in the first two groups or ends in the last two (a word on either side, or two keys glued), else the longest of
 * 48..63. Only those: every window costs a key derivation, and a long run of groups has thousands. A letter a-f is required, so a
 * list of amounts is not read as a value. Overlapping stretches are redacted as one span.
 * Words or numbers inside the value ("ac09 … add … ff80") are tried without them, as one candidate each: the whole run
 * without one odd-length group, or without all of them, or (all groups of one length, adding up to 64 digits plus one
 * group: "ac09 … 2024 … ff80") without any one group.
 */
function groupWindows(groups: ReadonlyArray<Group>): Group[] {
  const lens = groups.map((g) => g.hex.length);
  const common = lens.reduce((best, l) => (lens.filter((x) => x === l).length > lens.filter((x) => x === best).length ? l : best));
  const odd = lens.flatMap((l, i) => (l === common ? [] : [i]));
  const total = lens.reduce((a, b) => a + b, 0);
  const drops = odd.length ? [...odd.map((i) => [i]), ...(odd.length > 1 ? [odd] : [])] : total === 64 + common ? lens.map((_, i) => [i]) : [];
  const wins = edgeWindows(groups);
  for (const d of drops) {
    const kept = groups.filter((_, i) => !d.includes(i));
    const hex = kept.map((g) => g.hex).join('');
    if (hex.length === 64 && /[a-f]/.test(hex) && regularGroups(kept)) wins.push({ start: kept[0]!.start, end: kept.at(-1)!.end, hex });
  }
  const whole = wins.filter((w, k) => w.hex.length === 64 && wins.findIndex((v) => v.start === w.start && v.hex === w.hex) === k);
  return whole.length ? whole : wins.sort((a, b) => b.hex.length - a.hex.length).slice(0, 1);
}

type Group = { start: number; end: number; hex: string };

function edgeWindows(groups: ReadonlyArray<Group>): Group[] {
  const wins: Group[] = [];
  for (let i = 0; i < groups.length; i++) {
    let hex = '';
    for (let j = i; j < groups.length && hex.length + groups[j]!.hex.length <= 64; j++) {
      hex += groups[j]!.hex;
      if ((i < 2 || j >= groups.length - 2) && hex.length >= PARTIAL_HEX_REDACT && /[a-f]/.test(hex) && regularGroups(groups.slice(i, j + 1))) {
        wins.push({ start: groups[i]!.start, end: groups[j]!.end, hex });
      }
    }
  }
  return wins;
}

export interface HexRun {
  start: number;
  end: number;
  /** All digits of the run, lowercase, separators removed. */
  hex: string;
  /** Shaped like an address ("0x" + 40 digits): only the first piece of a split value, never a later one. */
  address?: true;
  /** Written in base36 (BASE36_RE); `hex` is the decoded value. */
  base36?: true;
  /** Written in groups or one digit at a time: the handle stage cannot turn it into a $hash. */
  grouped?: true;
}

/**
 * A 32-byte value written in base36 ("1w7zbb50wy31…", 0-9 and a-z, one case): the same number as 64 hex digits in
 * 49 or 50 characters, decoded with one BigInt call. Hex readers never saw it, so a known account's key reached the
 * model whole (bug 45). It needs a letter g-z (else it is hex or a decimal number, read elsewhere) and a digit (50
 * random base36 characters always have both; a word does not), and must fit in 32 bytes. Mixed case is base58/base64.
 */
const BASE36_RE = /(?<![0-9A-Za-z])(?:[0-9a-z]{45,52}|[0-9A-Z]{45,52})(?![0-9A-Za-z])/g;
const MAX_32_BYTES = (1n << 256n) - 1n;

function base36Hex(token: string): string | null {
  if (!/[g-z]/i.test(token) || !/[0-9]/.test(token)) return null;
  let n = 0n;
  for (const c of token.toLowerCase()) n = n * 36n + BigInt(parseInt(c, 36));
  return n <= MAX_32_BYTES ? n.toString(16).padStart(64, '0') : null;
}

/**
 * Every hex run of 16+ digits, contiguous or grouped (an exact 0x address is marked as such). Fullwidth, mathematical,
 * accented and look-alike characters a person reads as hex digits count as hex (hexReadingView keeps the
 * offsets, so spans index into the original text). A grouped run counts if its groups share one length (the last may
 * be shorter) or it is two 32-digit halves. Groups of different lengths count only as a value a person reads as one:
 * 48..64 digits in all (or exactly 64 of them in a row), at least 8 letters a-f, one group of 8+ digits, and no
 * address among them (looseRuns), so lists of amounts, short refs and prose are not glued together.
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
  // First, so the contiguous hex pieces inside a base36 token are not read as runs of their own.
  for (const m of text.matchAll(BASE36_RE)) {
    const hex = base36Hex(m[0]);
    if (hex) out.push({ start: m.index, end: m.index + m[0].length, hex, base36: true });
  }
  for (const m of view.matchAll(GROUPED_HEX)) {
    const body = m[0].replace(/^0[xX]/, '');
    const at = m.index + m[0].length - body.length;
    const groups = [...body.matchAll(/[0-9a-fA-F]+/g)].map((g) => ({ start: at + g.index, end: at + g.index + g[0].length, hex: g[0].toLowerCase() }));
    const hex = groups.map((g) => g.hex).join('');
    if (hex.length < 16 || groups.length < 2) continue;
    if (hex.length <= 64 && (regularGroups(groups) || (groups.length === 2 && groups[0]!.hex.length === 32))) {
      out.push({ start: map[m.index]!, end: map[m.index + m[0].length]!, hex, grouped: true });
      continue;
    }
    for (const w of groupWindows(groups)) out.push({ start: map[w.start]!, end: map[w.end]!, hex: w.hex, grouped: true });
  }
  // Irregular groups after the regular ones (which win where both match), before the contiguous pieces inside them.
  for (const r of looseRuns(view)) {
    const start = map[r.start]!;
    const end = map[r.end]!;
    if (!taken(start, end)) out.push({ start, end, hex: r.hex, grouped: true });
  }
  for (const m of view.matchAll(SINGLE_DIGIT_HEX)) {
    out.push({ start: map[m.index]!, end: map[m.index + m[0].length]!, hex: m[0].replace(/[ \t]+/g, '').toLowerCase(), grouped: true });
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

/**
 * What the user's chat words and the logs may show of a hex run: under half a key. At 48 a key sent as two 32-digit
 * halves showed its first 128 bits to the model (review 2026-11-23); now no run, and no pieces added up across turns,
 * show 32 digits or more. The first piece of a key cut finer (16 digits) still shows: on its own it is ordinary hex.
 * Decoded blobs and documents keep PARTIAL_HEX_REDACT: 16 decoded bytes are common and not most of a key.
 */
export const CHAT_HEX_REDACT = 32;

/**
 * Runs of 32..63 hex digits in chat or a log line. Left to the handle stage, which never shows their value to the
 * model: 36..40 digits (an address, with or without "0x", or a truncated one it asks about) and a run without a
 * letter a-f (an amount in wei; 32 random hex digits are all decimal about once in 3 million).
 */
export function findChatPartialHex(text: string): HexRun[] {
  return findHexRuns(text).filter((r) => r.hex.length >= CHAT_HEX_REDACT && r.hex.length < 64 && !(r.hex.length >= 36 && r.hex.length <= 40) && /[a-f]/.test(r.hex));
}


/**
 * Key derivations per message and detector. A long run of groups yields many candidate values, each a curve
 * multiplication (50k characters took seconds): past the budget a candidate is redacted without derivation.
 */
const DERIVE_BUDGET = 256;

export function detectHex32(text: string, opts: Hex32Options): Finding[] {
  const findings: Finding[] = [];
  let budget = DERIVE_BUDGET;
  const cues = foldConfusables(text);
  const keyCue = hasKeyCue(cues);
  // A hash cue covers only the value it introduces (or a plain list after it): "tx hash 0x<H> and also 0x<U>" must
  // not mark U public, or an unknown account's key could go to the RPC in eth_getTransactionByHash.
  let prevEnd = 0;
  let prevCue = false;
  for (const { start, end, hex, base36, grouped } of findHexRuns(text).filter((r) => r.hex.length === 64)) {
    const before = cues.slice(prevEnd, Math.max(prevEnd, start));
    const hashCue: boolean = !keyCue && (HASH_CUE.test(before) || (prevCue && LIST_SEP.test(before)));
    prevEnd = Math.max(prevEnd, end);
    prevCue = hashCue;
    if (budget-- <= 0) {
      findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start, end });
      continue;
    }
    const derived = deriveAddress(hex);
    const ref = hex32Ref(hex);
    // A key of a known account, or any valid key the message itself calls a key, never leaves.
    if (derived !== null && (opts.knownAddresses.has(derived) || (keyCue && !opts.confirmedRefs.has(ref)))) {
      findings.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', start, end });
      continue;
    }
    // Nobody writes a tx hash in base36, so there is no hash question to ask: a possible key is just redacted.
    if (base36) {
      if (derived !== null) findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start, end });
      continue;
    }
    // A possible key in groups is never kept: the handle stage makes no $hash of it, so a cue left the key as raw text
    // for the model. It is asked about; once confirmed as a hash it is still only redacted, never looked up.
    if (grouped && derived !== null) {
      findings.push(opts.confirmedRefs.has(ref) ? { kind: 'HEX_PARTIAL', action: 'REDACT', start, end } : { kind: 'HEX32_PENDING', action: 'REDACT', start, end, ref });
      continue;
    }
    const urlCue = URL_TX_CUE.test(text.slice(Math.max(0, start - 200), start));
    if (derived === null || opts.confirmedRefs.has(ref) || hashCue || urlCue) {
      findings.push({ kind: 'HEX32_HASH', action: 'KEEP', start, end, value: `0x${hex}` });
    } else {
      findings.push({ kind: 'HEX32_PENDING', action: 'REDACT', start, end, ref });
    }
  }
  for (const r of findChatPartialHex(text)) findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start: r.start, end: r.end });
  return findings;
}

/** Fewest digits a turn of nothing but hex must hold to be a piece: "cafe" or "add" alone is a word. */
const SHORT_PIECE_MIN = 6;
const SHORT_HEX_TURN = /^\s*(?:0[xX])?[0-9a-fA-F]{2,47}(?:[ \t:._-]+(?:0[xX])?[0-9a-fA-F]{2,47})*\s*$/;

/** Digits a piece of only decimal digits needs: shorter ones ("500000", "1000000") are amounts. */
const DECIMAL_PIECE_MIN = 8;
/** A turn of one to three words, then one piece of hex ("next 504f905fac", "part: 006a3370"). Group 1 is the piece. */
const LED_HEX_TURN = /^\s*(?:\p{L}+[:,]?\s+){1,3}(?:0[xX])?([0-9a-fA-F]{6,15})\s*[.!]?\s*$/u;

/**
 * A turn that is only hex in pieces too short to be a run (findHexRuns), or a few words and one such piece, as one
 * piece for the split-value tail; null otherwise. A piece that could be part of a key has a digit and a letter, or is
 * DECIMAL_PIECE_MIN+ decimal digits (a key may hold those): an amount ("1000000", "pay 500000") or a word ("decade")
 * is not. Only such a piece starts a tail or follows words; a tail already started takes any piece of a hex-only turn,
 * and after words also 8+ letters a-f.
 */
function shortHexTurn(text: string, continuing: boolean): HexRun | null {
  // In a started tail, also 8+ letters a-f: no English word is ("defaced", "acceded" are 7), "facade" is.
  const keyLike = (hex: string) => (/[a-f]/.test(hex) && /[0-9]/.test(hex)) || (/^[0-9]+$/.test(hex) && hex.length >= DECIMAL_PIECE_MIN)
    || (continuing && /^[a-f]+$/.test(hex) && hex.length >= DECIMAL_PIECE_MIN);
  if (SHORT_HEX_TURN.test(text)) {
    const hex = text.replace(/0[xX](?=[0-9a-fA-F])/g, '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    if (hex.length < SHORT_PIECE_MIN || hex.length >= PARTIAL_HEX_REDACT) return null;
    if (!continuing && !keyLike(hex)) return null;
    return { start: text.search(/\S/), end: text.trimEnd().length, hex };
  }
  const led = LED_HEX_TURN.exec(text);
  if (!led || !keyLike(led[1]!.toLowerCase())) return null;
  const end = led.index + led[0].replace(/[\s.!]+$/, '').length;
  return { start: end - led[1]!.length, end, hex: led[1]!.toLowerCase() };
}

export interface SplitHexResult {
  findings: Finding[];
  /** Digits of the partial runs seen so far (< 64), carried into the next turn only. */
  tail: string;
  /** Turns in a row without any hex run that `tail` has been kept through. */
  idle: number;
  /** Spans of this message's pieces that are in `tail` (empty for base36). */
  pieces?: { start: number; end: number }[];
  /** False when `tail` no longer starts with the previous tail (it completed, or a new value started). */
  continues?: boolean;
}

/** Turns without hex ("wait", "ok") between two pieces that keep the tail alive, as the BIP-39 carry does. */
export const SPLIT_HEX_IDLE_TURNS = 3;

/**
 * A piece of a base36 value (BASE36_RE) too short to be read alone: 10..44 characters of one case with a digit and a
 * letter g-z, never a 0x value. Ten is a fifth of a key; shorter tokens ("10USDC", "bob42") are ordinary chat.
 */
const BASE36_PIECE = /(?<![0-9A-Za-z])(?:[0-9a-z]{10,44}|[0-9A-Z]{10,44})(?![0-9A-Za-z])/g;
const isBase36Piece = (t: string) => /[g-z]/i.test(t) && /[0-9]/.test(t) && !/^0x/i.test(t);

/**
 * A base36 key sent in pieces, in one message or over several (bug 45): pieces accumulate like detectSplitHex32's,
 * and the piece that brings them to a whole value (45..52 characters) is classified like detectHex32's base36 branch.
 */
export function detectSplitBase36(text: string, prevTail: string, opts: Hex32Options, idleTurns = 0): SplitHexResult {
  const pieces = [...text.matchAll(BASE36_PIECE)].filter((m) => isBase36Piece(m[0]));
  if (pieces.length === 0) return { findings: [], tail: idleTurns < SPLIT_HEX_IDLE_TURNS ? prevTail : '', idle: idleTurns + 1 };
  const keyCue = hasKeyCue(foldConfusables(text));
  const findings: Finding[] = [];
  let budget = DERIVE_BUDGET;
  let tail = prevTail;
  for (const m of pieces) {
    const piece = m[0].toLowerCase();
    const combined = tail + piece;
    const span = { start: m.index, end: m.index + m[0].length };
    if (tail && combined.length >= 45 && combined.length <= 52) {
      if (budget-- <= 0) {
        findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', ...span });
        tail = '';
        continue;
      }
      const hex = base36Hex(combined);
      const derived = hex === null ? null : deriveAddress(hex);
      if (derived !== null) {
        if (opts.knownAddresses.has(derived) || (keyCue && !opts.confirmedRefs.has(hex32Ref(hex!)))) {
          findings.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', ...span, crossTurn: prevTail !== '' });
        } else findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', ...span });
        tail = '';
        continue;
      }
    }
    tail = combined.length < 45 ? combined : piece;
  }
  return { findings, tail, idle: 0 };
}

/**
 * A 32-byte value sent in pieces, across turns or far apart in one message ("first half 0xac09...", then
 * "second half 74be..."). Each piece alone is below the leak limit, but the planner's history holds them
 * all. Pieces accumulate; when they reach exactly 64 digits the completing piece is classified like a whole
 * value (key of a known account or called a key -> BLOCK, else redacted and asked about).
 * (attackgen: key/split-2-turns, and grouped keys sharded into three or more turns.)
 */
export function detectSplitHex32(text: string, prevTail: string, opts: Hex32Options, idleTurns = 0): SplitHexResult {
  const keyCue = hasKeyCue(foldConfusables(text));
  const findings: Finding[] = [];
  // A key's first 40 digits sent as "0X<40>" look like an address and used to start no tail (attackgen: 40 + 19 + 5
  // digits put 59 in the planner). So an address may start a tail, but never continue one: after a short hex ref,
  // "send 1 eth to 0x..." must keep its recipient, and an address-only turn is idle for a tail. A known address (own
  // account or contact) is never a piece: it would be redacted with a later piece of 24 digits.
  const found = findHexRuns(text).filter((r) => r.hex.length < 64 && !(r.address && prevTail) && !(r.hex.length === 40 && opts.knownAddresses.has(`0x${r.hex}`)));
  // A turn that is nothing but a short piece of hex ("ac0974be", then "c39a17e3", ...) is a piece too, though under the
  // 16 digits of a run: a key sent 8 digits a turn reached the planner whole (privacy re-review 2026-11-21).
  const short = found.length === 0 ? shortHexTurn(text, prevTail !== '') : null;
  const runs = short ? [short] : found;
  // A turn with no hex between two pieces keeps the tail for a few turns instead of clearing it (attackgen: "key",
  // 30 digits, "wait", 34 digits sent the whole key to the planner).
  if (runs.length === 0) return { findings, tail: idleTurns < SPLIT_HEX_IDLE_TURNS ? prevTail : '', idle: idleTurns + 1 };
  let tail = prevTail;
  let continues = true;
  // Pieces of `tail` in this message: redacted with the completing piece, so "first <40 digits> and then <24>" leaves
  // no address handle made of 160 bits of the key.
  let pieces: HexRun[] = [];
  let budget = DERIVE_BUDGET;
  for (const r of runs) {
    const combined = tail + r.hex;
    if (r.address && tail) continue;
    if (tail && combined.length === 64) {
      for (const p of pieces) findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start: p.start, end: p.end });
      pieces = [];
      tail = '';
      continues = false;
      if (budget-- <= 0) {
        findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start: r.start, end: r.end });
        continue;
      }
      const derived = deriveAddress(combined);
      const ref = hex32Ref(combined);
      if (derived !== null && (opts.knownAddresses.has(derived) || (keyCue && !opts.confirmedRefs.has(ref)))) {
        findings.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', start: r.start, end: r.end, crossTurn: prevTail !== '' });
      } else {
        findings.push({ kind: 'HEX32_PENDING', action: 'REDACT', start: r.start, end: r.end, ref, crossTurn: prevTail !== '' });
      }
      tail = '';
      continue;
    }
    // Pieces that already add up to PARTIAL_HEX_REDACT digits are too much of a key to show, as one run of that length
    // is (findPartialHex), even if the last piece never comes or is too short to be a run (attackgen: a key in bold
    // capitals sent as 16, 44 and 4 digits put 60 digits in the planner's history). A run that long on its own is
    // already redacted by detectHex32.
    if (tail && combined.length >= CHAT_HEX_REDACT && combined.length < 64 && r.hex.length < CHAT_HEX_REDACT) {
      findings.push({ kind: 'HEX_PARTIAL', action: 'REDACT', start: r.start, end: r.end });
    }
    if (combined.length >= 64) continues = false;
    pieces = combined.length < 64 ? [...pieces, r] : [r];
    tail = combined.length < 64 ? combined : r.hex;
  }
  return { findings, tail, idle: 0, pieces: pieces.map(({ start, end }) => ({ start, end })), continues };
}
