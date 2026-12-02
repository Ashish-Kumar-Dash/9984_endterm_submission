/**
 * Secrets written in a form the main detectors do not read directly, but a model would (attackgen found
 * each of these leaking to the planner): base64 / base64url, letters separated by spaces
 * ("a b a n d o n   a b i l i t y ..."), and leetspeak ("4b4nd0n"). Every hit is a BLOCK: a user does not
 * write a recovery phrase in base64 by accident, and nothing in an encoded secret is worth keeping.
 *
 * The alternate views count a checksum-valid phrase, a partial phrase (BIP39_PARTIAL), a decoded key, or, in decoded
 * base64 only, a text made mostly of list words (isListWordDump), so ordinary text with a few list words cannot trigger
 * them.
 */
import { wordlist as english } from '@scure/bip39/wordlists/english.js';
import { detectBip39, expandWordPrefixes, findThreeLetterPhrases, isJoinedPhrase, isListWordDump, type Bip39Carry, type Bip39Result } from './bip39.ts';
import { findHex32, findPartialHex } from './hex32.ts';
import { detectExtendedKeys, detectKeystore } from './other.ts';
import type { Finding } from './types.ts';

const B64_TOKEN = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/_-]{20,}={0,2}(?![A-Za-z0-9+/=_-])/g;
const ADDRESS_INSIDE = /0x[0-9a-fA-F]{40}/;
const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\n\t]+$/u;
const LEET: Record<string, string> = { '4': 'a', '3': 'e', '1': 'i', '0': 'o', '5': 's', '7': 't', '@': 'a', '$': 's' };

type Block = Extract<Finding, { action: 'BLOCK' }>;

export interface DecodedSegment {
  /** Span of the base64 token in the original text. */
  start: number;
  end: number;
  /** Its decoded, printable UTF-8 text. */
  text: string;
}

/**
 * A base64 token too short for B64_TOKEN: one or two words of a phrase ("YWN0byA=" is "acto "). Read only if it does
 * not look like a word (padding, a digit, "+", "/", or mixed case like "bG9j"; a word in capitals is still a word) and
 * decodes without a broken byte (U+FFFD), so ordinary words are left alone.
 */
const SHORT_B64_TOKEN = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/_-]{6,19}={0,2}(?![A-Za-z0-9+/=_-])/g;
const NOT_A_WORD = /[0-9+/=_-]|[a-z][A-Z]/;
const REPLACEMENT = String.fromCharCode(0xfffd);

const decode = (tok: string) => Buffer.from(tok.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const readable = (s: string) => s.length >= 2 && PRINTABLE.test(s) && /\p{L}/u.test(s);

/**
 * base64 / base64url tokens that decode to printable text with letters: what a model would read in them. `short` also
 * reads tokens of 8-19 characters (chat only, where a phrase arrives a word at a time).
 */
export function decodedSegments(text: string, short = false): DecodedSegment[] {
  const out: DecodedSegment[] = [];
  for (const m of text.matchAll(B64_TOKEN)) {
    const tok = m[0];
    if (ADDRESS_INSIDE.test(tok)) continue;
    if ((tok.match(/[0-9a-fA-F]/g)?.length ?? 0) / tok.length > 0.95) continue;
    const decoded = decode(tok);
    if (readable(decoded)) out.push({ start: m.index, end: m.index + tok.length, text: decoded });
  }
  if (!short) return out;
  for (const m of text.matchAll(SHORT_B64_TOKEN)) {
    const tok = m[0];
    if (tok.length < 8 || !NOT_A_WORD.test(tok)) continue;
    const decoded = decode(tok);
    if (readable(decoded) && !decoded.includes(REPLACEMENT)) out.push({ start: m.index, end: m.index + tok.length, text: decoded });
  }
  return out;
}

/**
 * detectBip39 over the text plus its decoded base64 segments (appended at the end), so a phrase sent in
 * pieces where some pieces are base64 still forms one run with the cross-turn carry. Hits inside a decoded
 * segment are mapped back onto that segment's base64 token. (attackgen: an 8-way sharded seed with two
 * base64 pieces leaked 8 words.)
 */
export function detectBip39WithDecoded(text: string, carry: Bip39Carry): Bip39Result {
  const segs = decodedSegments(text, true);
  if (!segs.length) return detectBip39(text, carry);
  // A token that decodes cleanly is base64, not words: it becomes spaces (same offsets), so its pieces ("772G", "9g",
  // "9he") are not chatter around the decoded words. Words read as base64 ("abaisser+abandon+...") decode to broken
  // bytes and stay.
  const blank = (t: string, inner: readonly DecodedSegment[]) =>
    inner.reduce((acc, s) => (s.text.includes(REPLACEMENT) ? acc : acc.slice(0, s.start) + ' '.repeat(s.end - s.start) + acc.slice(s.end)), t);
  let combined = blank(text, segs);
  const placed: { from: number; to: number; seg: DecodedSegment }[] = [];
  // base64 inside base64 ("decode this: <base64>", encoded again) is read all the way down (each level is shorter),
  // every level mapped to the outer token (attackgen: three levels hid the middle piece of a sharded phrase).
  for (const s of segs) {
    const inner = decodedSegments(s.text, true);
    for (const i of inner) segs.push({ ...s, text: i.text });
    const from = combined.length + 1;
    combined += '\n' + blank(s.text, inner);
    placed.push({ from, to: combined.length, seg: s });
  }
  const res = detectBip39(combined, carry);
  const findings: Finding[] = [];
  for (const f of res.findings) {
    if (f.end <= text.length) {
      findings.push(f);
      continue;
    }
    if (f.start < text.length) findings.push({ ...f, end: text.length });
    for (const p of placed) if (f.start < p.to && f.end > p.from) findings.push({ ...f, start: p.seg.start, end: p.seg.end });
  }
  return { findings, carry: res.carry };
}

/** BLOCK-level secret kinds in a decoded string. */
function innerKinds(s: string): Block['kind'][] {
  const kinds: Block['kind'][] = [];
  const bip = detectBip39(s).findings;
  if (bip.some((f) => f.action === 'BLOCK' || f.kind === 'BIP39_PARTIAL') || isListWordDump(s)) kinds.push('BIP39');
  if (findHex32(s).length || findPartialHex(s).length) kinds.push('PRIVATE_KEY');
  if (detectExtendedKeys(s).some((f) => f.kind === 'XPRV')) kinds.push('XPRV');
  if (detectKeystore(s).length) kinds.push('KEYSTORE');
  return kinds;
}

// ---- Decoded views: text encodings a model reads through, but the detectors above do not ----
//
// A seed phrase written as "want%20baby%20laugh…" (URL / form encoding), as the hex of its UTF-8 bytes (alone, or as
// an ABI string argument in calldata), as HTML entities or JSON/JS escapes, reversed, or in ROT13 reached the planner
// and passed the egress DLP and the log redactor unchanged (privacy audit 2026-11-19). Each view is decoded and checked
// again. Byte encodings block on a partial phrase too (8 of 12 words leaves ~2^44 guesses) and on a key that appears
// only once decoded; whole-text transforms (reversal, ROT13) block only on a checksum-valid phrase, so prose cannot
// trip them. A view's own encodings are read one level further ("%30%78…" is URL-encoded hex).
//
// Not covered, by design: arbitrary ciphers (a Caesar shift other than 13, a user-chosen substitution). No detector
// can enumerate those; what holds there is that the model has no signing authority and no outbound channel of its own.

interface View {
  text: string;
  /** Decoded from bytes (percent, hex, entities, escapes), not a whole-text transform. */
  bytes: boolean;
  start: number;
  end: number;
  /** A view with word prefixes written out (expandWordPrefixes): how many tokens were prefixes. */
  prefixes?: number;
}

// Raw bytes written out one at a time, the way code prints a key: "\x4c\x08\x83…" (Python, C), "[76, 8, 131, …]"
// (a JSON or JS byte array), "[0x4c, 0x08, …]" (Rust, Go). The escape view above reads "\x4c" as the character "L",
// so a key's bytes became control characters and nothing saw the key (review 2026-11-21). These views turn the bytes
// back into hex, where findHex32 / findPartialHex see 32 bytes (a key) or 24..31 (most of one). 16 bytes is the
// shortest run read: fewer is no key and too close to ordinary lists.
const ESCAPED_BYTES = /(?:\\+x[0-9a-fA-F]{2}){16,}/g;
const BYTE = String.raw`(?:0[xX][0-9a-fA-F]{1,2}|\d{1,3})`;
const BYTE_LIST = new RegExp(String.raw`(?<![\p{L}\p{N}_.])(?:${BYTE}[ \t]*,\s*){15,}${BYTE}(?![\p{L}\p{N}_.])`, 'gu');
const HEX_BYTE_LIST = /(?<![\p{L}\p{N}_.])(?:0[xX][0-9a-fA-F]{2}[\s,]+){15,}0[xX][0-9a-fA-F]{2}(?![\p{L}\p{N}_.])/gu;
/** "1,000,000": a number with thousands separators, not a list of bytes. */
const GROUPED_NUMBER = /^\d{1,3}(?:,\d{3})+$/;
/**
 * At least this many prefixes, written out, before a partial phrase (8+ list words in a run) in that view blocks; a
 * checksum-valid phrase blocks with any number. A quarter of the English list is four letters or shorter and needs no
 * prefix, so 8 abbreviated words hold 5 or more prefixes 86% of the time (8 or more: 8%). Prose does not put five
 * truncated list words inside one run of list words.
 */
const PREFIX_PARTIAL_MIN = 5;

/** The bytes as hex, or null when an item is not a byte (above 255). */
function bytesAsHex(items: readonly string[]): string | null {
  let hex = '';
  for (const item of items) {
    const n = /^0[xX]/.test(item) ? parseInt(item.slice(2), 16) : Number(item);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    hex += n.toString(16).padStart(2, '0');
  }
  return hex;
}

function byteViews(text: string): View[] {
  const out: View[] = [];
  const push = (hex: string | null, start: number, end: number) => {
    if (hex) out.push({ text: hex, bytes: true, start, end });
  };
  for (const m of text.matchAll(ESCAPED_BYTES)) push(bytesAsHex(m[0].match(/x[0-9a-fA-F]{2}/g)!.map((x) => `0${x}`)), m.index, m.index + m[0].length);
  for (const m of text.matchAll(BYTE_LIST)) {
    if (GROUPED_NUMBER.test(m[0])) continue;
    push(bytesAsHex(m[0].split(',').map((s) => s.trim())), m.index, m.index + m[0].length);
  }
  for (const m of text.matchAll(HEX_BYTE_LIST)) push(bytesAsHex(m[0].split(/[\s,]+/).filter(Boolean)), m.index, m.index + m[0].length);
  return out;
}

const PCT = /%[0-9A-Fa-f]{2}/;
const PCT_RUN = /(?:%[0-9A-Fa-f]{2})+/g;
const HEX_RUN = /(?:0[xX])?([0-9a-fA-F]{48,})/g;
const ENTITY = /&#(?:(\d{1,7})|[xX]([0-9a-fA-F]{1,6}));?/g;
// One or more backslashes: inside a JSON body "f" is written "\\u0066".
const ESCAPE = /\\+(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/g;
const JSON_ESCAPE = /\\+([nrtbf"/])/g;
const JSON_ESCAPE_ONE = /\\[nrtbf"/]/;
const JSON_CHARS: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: ' ', f: ' ', '"': '"', '/': '/' };
/** Separators of decoded bytes: controls and broken bytes. A printable piece is what a model would read. */
const NOT_TEXT = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\uFFFD]+/;
/** Whole-text transforms run on chat-sized text only (they are three more phrase scans of the whole input). */
const TRANSFORM_MAX = 16_384;
const VIEW_DEPTH = 2;

const fromCode = (n: number) => (n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : '');
const printablePieces = (s: string) => s.split(NOT_TEXT).filter((p) => p.length >= 16 && /\p{L}{3}/u.test(p));

function decodedViews(text: string, top: boolean): View[] {
  const whole = (t: string, bytes: boolean): View => ({ text: t, bytes, start: 0, end: text.length });
  const out: View[] = [];
  if (PCT.test(text)) {
    const d = text.replace(PCT_RUN, (r) => Buffer.from(r.replace(/%/g, ''), 'hex').toString('utf8'));
    if (d !== text) out.push(whole(d, true));
  }
  if ((text.match(ENTITY)?.length ?? 0) >= 8) out.push(whole(text.replace(ENTITY, (_m, d?: string, x?: string) => fromCode(d ? Number(d) : parseInt(x!, 16))), true));
  // JSON string escapes glue to the next word: a phrase split over lines reads "sausage\nworth" inside a JSON-RPC body,
  // so "worth" became "nworth" and the phrase was lost (canary runtime matrix, SPLIT_CHUNK).
  if (JSON_ESCAPE_ONE.test(text)) out.push(whole(text.replace(JSON_ESCAPE, (_m, c: string) => JSON_CHARS[c] ?? c), true));
  if ((text.match(ESCAPE)?.length ?? 0) >= 8) {
    out.push(whole(text.replace(ESCAPE, (_m, b?: string, u?: string, x?: string) => fromCode(parseInt((b ?? u ?? x)!, 16))), true));
  }
  for (const m of text.matchAll(HEX_RUN)) {
    const hex = m[1]!;
    const start = m.index;
    const end = start + m[0].length;
    // An odd-length run has no byte boundary to trust: read it from both nibbles.
    for (const off of hex.length % 2 ? [0, 1] : [0]) {
      const decoded = Buffer.from(hex.slice(off, off + ((hex.length - off) & ~1)), 'hex').toString('utf8');
      for (const piece of printablePieces(decoded)) out.push({ text: piece, bytes: true, start, end });
    }
  }
  out.push(...byteViews(text));
  if (top && text.length <= TRANSFORM_MAX) for (const t of wordNumberViews(text)) out.push(whole(t, false));
  if (top && text.length <= TRANSFORM_MAX && /\p{L}{3}/u.test(text)) {
    for (const v of expandWordPrefixes(text)) out.push({ ...whole(v.text, false), prefixes: v.expanded });
    out.push(whole([...text].reverse().join(''), false));
    // Word order reversed, split at every non-letter so a word glued to JSON quoting ("data":"word) is still a word.
    out.push(whole(text.split(/([^\p{L}]+)/u).reverse().join(''), false));
    out.push(whole(text.replace(/[a-z]/gi, (c) => String.fromCharCode(((c.toLowerCase().charCodeAt(0) - 97 + 13) % 26) + (c <= 'Z' ? 65 : 97))), false));
  }
  return out;
}

/** A number that may be a word's place in the list: up to 4 digits, alone ("#1019", "1019,"), never part of a decimal. */
const WORD_NUMBER = /(?<![\p{L}\p{N}_.])(#?)(\d{1,4})(?![\p{L}\p{N}_]|\.\d)/gu;
const SEED_CUE = /\b(?:seed|mnemonic|phrase|recovery|backup|bip[\s-]?39|words?)\b/i;

/**
 * A phrase written as the places of its words in the list (bug 45): "#1019 #2029 …", or plain numbers next to a seed
 * word. Each number becomes the English word at that place, counted from 0 and from 1 (wordlist files number lines from
 * 1); the checksum does not depend on the list. Only a checksum-valid phrase blocks (viewKinds), and plain numbers need
 * a cue: 12 numbers of 0..2047 pass the checksum one time in 16, and amounts, ports and years are numbers too.
 * With "#" anywhere, only the "#" numbers are read, so "1. #56 2. #449" keeps its numbering.
 */
function wordNumberViews(text: string): string[] {
  const nums = [...text.matchAll(WORD_NUMBER)];
  const hashed = nums.some((m) => m[1]);
  const read = hashed ? nums.filter((m) => m[1]) : nums;
  if (read.filter((m) => Number(m[2]) <= 2048).length < 12 || (!hashed && !SEED_CUE.test(text))) return [];
  return [0, 1].map((base) => text.replace(WORD_NUMBER, (m, h: string, d: string) => (hashed && !h ? m : (english[Number(d) - base] ?? m))));
}

/** Secrets in a view that the text it came from did not already show (a tx hash survives percent-decoding unchanged). */
function viewKinds(view: View, parent: string): Block['kind'][] {
  const kinds = new Set<Block['kind']>();
  const bip = detectBip39(view.text).findings;
  const partialBlocks = view.bytes || (view.prefixes ?? 0) >= PREFIX_PARTIAL_MIN;
  if (bip.some((f) => f.action === 'BLOCK') || (partialBlocks && bip.some((f) => f.kind === 'BIP39_PARTIAL'))) kinds.add('BIP39');
  if (view.bytes) {
    const seen = parent.toLowerCase();
    const fresh = (s: string) => !seen.includes(s.toLowerCase().replace(/^0x/, ''));
    if ([...findHex32(view.text), ...findPartialHex(view.text)].some((h) => fresh(view.text.slice(h.start, h.end)))) kinds.add('PRIVATE_KEY');
    if (detectExtendedKeys(view.text).some((f) => f.kind === 'XPRV' && fresh(view.text.slice(f.start, f.end)))) kinds.add('XPRV');
    if (detectKeystore(view.text).length && !detectKeystore(parent).length) kinds.add('KEYSTORE');
  }
  return [...kinds];
}

/**
 * Every base64 / base64url run that decodes to exactly 32 bytes: the shape of a raw private key, and of a content hash.
 * Chat blocks these (`bare32`); a document redacts them, as it does a bare 32-byte hex value, so the key never reaches
 * the reader and an integrity hash in an invoice does not refuse the whole document.
 */
export function findBase64Bytes32(text: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(B64_TOKEN)) {
    const tok = m[0];
    if (tok.length !== 43 && tok.length !== 44) continue;
    if ((tok.match(/[0-9a-fA-F]/g)?.length ?? 0) / tok.length > 0.95) continue; // plain hex is findHex32's job
    if (Buffer.from(tok.replace(/-/g, '+').replace(/_/g, '/'), 'base64').length === 32) out.push({ start: m.index, end: m.index + tok.length });
  }
  return out;
}

/** `bare32`: treat any 32-byte base64 value as a key. On for chat; off for documents and DLP, where content
 *  hashes (e.g. Subresource Integrity "sha256-...") are 32-byte base64 values too. */
export function detectEncoded(text: string, opts: { bare32?: boolean } = {}): Finding[] {
  return detectEncodedAt(text, opts, VIEW_DEPTH);
}

function detectEncodedAt(text: string, opts: { bare32?: boolean }, depth: number): Finding[] {
  const out: Finding[] = [];

  // 5. Decoded views (see above), and one more level of encodings inside a byte view.
  if (depth > 0) {
    for (const view of decodedViews(text, depth === VIEW_DEPTH)) {
      const span = { start: view.start, end: view.end };
      const kind = viewKinds(view, text)[0] ?? (view.bytes ? detectEncodedAt(view.text, { bare32: false }, depth - 1).find((f) => f.action === 'BLOCK')?.kind : undefined);
      if (kind) out.push({ kind, action: 'BLOCK', ...span } as Block);
    }
  }

  // 1. base64 / base64url runs.
  for (const m of text.matchAll(B64_TOKEN)) {
    const tok = m[0];
    if (ADDRESS_INSIDE.test(tok)) continue;
    const hexShare = (tok.match(/[0-9a-fA-F]/g)?.length ?? 0) / tok.length;
    if (hexShare > 0.95) continue; // plain hex is findHex32's job
    const bytes = Buffer.from(tok.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const span = { start: m.index, end: m.index + tok.length };
    // A bare 32-byte value in base64 is a key (nobody writes tx hashes in base64).
    if (opts.bare32 !== false && bytes.length === 32 && (tok.length === 43 || tok.length === 44)) {
      out.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', ...span });
      continue;
    }
    if (bytes.length < 16) continue;
    const decoded = bytes.toString('utf8');
    if (!PRINTABLE.test(decoded)) continue;
    const kind = innerKinds(decoded)[0];
    if (kind) out.push({ kind, action: 'BLOCK', ...span });
  }

  // 2. Letter-spaced words: join single letters separated by single spaces; words stay apart on 2+ spaces.
  if ((text.match(/(?:^|\s)\p{L}(?=\s)/gu)?.length ?? 0) >= 24) {
    const despaced = text.replace(/(?<=(?:^|[^\p{L}])\p{L}) (?=\p{L}(?:[^\p{L}]|$))/gu, '');
    if (detectBip39(despaced).findings.some((f) => f.action === 'BLOCK')) out.push({ kind: 'BIP39', action: 'BLOCK', start: 0, end: text.length });
  }

  // 4. Skeleton: a phrase with its separators removed. 12 words of at least 3 letters is 36 letters; 24 of up to 12 is the cap.
  for (const m of text.matchAll(/\p{L}{36,288}/gu)) {
    if (isJoinedPhrase(m[0])) out.push({ kind: 'BIP39', action: 'BLOCK', start: m.index, end: m.index + m[0].length });
  }

  // 6. A phrase cut to three-letter prefixes ("alp dea scr …"): shape alone, see findThreeLetterPhrases.
  for (const s of findThreeLetterPhrases(text)) out.push({ kind: 'BIP39', action: 'BLOCK', ...s });

  // 3. Leetspeak inside words that mix letters and digits (never touches 0x values or plain numbers).
  if (/\p{L}[0-9@$]|[0-9@$]\p{L}/u.test(text)) {
    const unleet = text.replace(/[\p{L}\p{N}@$]+/gu, (w) =>
      /\p{L}/u.test(w) && /[0-9@$]/.test(w) && !/^0x/i.test(w) ? w.replace(/[0-9@$]/g, (d) => LEET[d] ?? d) : w,
    );
    if (unleet !== text && detectBip39(unleet).findings.some((f) => f.action === 'BLOCK')) {
      out.push({ kind: 'BIP39', action: 'BLOCK', start: 0, end: text.length });
    }
  }
  return out;
}
