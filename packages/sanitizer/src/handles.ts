/**
 * Handle extraction (architecture_v2 §5.2 step 5, I-B7). Values the user typed become typed handles so the
 * planner references them instead of re-typing them (a 4B model copying "0.05" or a 40-hex address can
 * corrupt it). Parsing is ASCII-only and strict: anything ambiguous stays as text and raises a flag, and the
 * resolver asks the user.
 *
 * Order (earlier claims win): existing handle tokens, tx hashes, addresses, ENS names, contacts, amounts.
 */
import { ens_normalize } from '@adraffy/ens-normalize';
import type { Handle, IntakeFlag } from '@acl/interfaces';
import { getAddress } from 'viem';
import { LOOKALIKE_PUNCT } from './flags.ts';
import { HEX32_RE } from './secrets/hex32.ts';
import { applyReplacements } from './spans.ts';
import { normaliseWorkingCopy } from './unicode.ts';
import { parseDecimalWith, type Locale } from './numbers.ts';

export interface ContactEntry {
  contact_id: string;
  /** Label as the user saved it, e.g. "Alice". */
  label: string;
  /** Saved address (used for derive-and-match of pasted keys). */
  address: string;
  provenance: 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL';
}

/** Allocates `$kind_n` ids. One allocator per session keeps ids stable across turns (same value, same id). */
export class HandleAllocator {
  readonly #counters = new Map<string, number>();
  readonly #byKey = new Map<string, string>();

  next(prefix: string, dedupeKey?: string): string {
    const key = dedupeKey === undefined ? undefined : `${prefix}|${dedupeKey}`;
    if (key !== undefined) {
      const existing = this.#byKey.get(key);
      if (existing) return existing;
    }
    const n = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, n);
    const id = `$${prefix}_${n}`;
    if (key !== undefined) this.#byKey.set(key, id);
    return id;
  }
}

interface Claim {
  start: number;
  end: number;
  text: string;
  handle?: Handle;
}

const EXISTING_HANDLE = /\$(?:addr|ens|amt|hash|contact|doc)_[1-9]\d*/g;
/** I1 AmountHandle.raw max length. */
const MAX_AMOUNT_RAW = 64;
const ADDRESS_RE =/(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g;
const ENS_RE = /(?<![\p{L}\p{N}_.$-])((?:[\p{L}\p{N}_-]+\.)+(?:eth|eh|eht|ethh))(?![\p{L}\p{N}_-])/giu;
/** Characters that may not touch a number for it to be parsed: letters, digits of any script, marks,
 *  "_", "$" (handle tokens) and look-alike decimal points. "." and "," are handled by the parser. */
const NUM_ADJ = `\\p{L}\\p{N}\\p{M}_$${LOOKALIKE_PUNCT}`;
const AMOUNT_RE = new RegExp(`(?<![${NUM_ADJ}.,])(\\$\\s?)?(\\.?[0-9][0-9.,]*)`, 'gu');
/** "invoice 90014", "order #12", "PO: 77": a bare number right after one of these names a document, not an amount. */
const ID_CUE = /(?<![\p{L}\p{N}])(?:invoice|inv|number|order|ref|po|no\.|#)\s*[:#.]?\s*$/iu;
const AFTER_NUM_BAD = new RegExp(`^[${NUM_ADJ}]`, 'u');
/**
 * A minus sign right before a number ("send -0.1 ETH", "$-5", "- 3 USDC"). The handle holds the unsigned value and the
 * sign was left in the text for only the model to see, so 0.1 would be sent for "-0.1". Flagged AMBIGUOUS_NUMBER, so
 * the resolver asks. Only a sign that starts a word counts: "2026-11-20" and "0.1-0.2" are digits joined by a hyphen.
 */
const MINUS_BEFORE = /(?:^|[\s(:=$])[-−–]\s?\$?$/u;
const GROUPED_DIGITS = new RegExp(`(?<![${NUM_ADJ}.,])\\d{1,3}(?:[ '\\u2019]\\d{3})+(?:[.,]\\d+)?(?![${NUM_ADJ}]|[.,]\\d)`, 'gu');
const SCIENTIFIC = new RegExp(`(?<![${NUM_ADJ}.,])(\\d+(?:\\.\\d+)?)[eE]([+-]?\\d{1,3})(?![${NUM_ADJ}]|[.,]\\d)`, 'gu');

/** Exact decimal string for mantissa x 10^exp, or null if the exponent is out of any sensible range. */
export function sciToDecimal(mantissa: string, exp: number): string | null {
  if (!Number.isInteger(exp) || Math.abs(exp) > 36) return null;
  const [int, frac = ''] = mantissa.split('.');
  const digits = int! + frac;
  const point = int!.length + exp;
  let out: string;
  if (point <= 0) out = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  out = out.includes('.') ? out.replace(/\.?0+$/, '') : out;
  return out.replace(/^0+(?=\d)/, '') || '0';
}

const KNOWN_UNITS = new Set(['eth', 'wei', 'gwei', 'usdc', 'usdt', 'dai', 'weth', 'wbtc', 'link', 'uni']);
const CANONICAL_UNITS = ['ETH', 'USDC', 'USDT', 'DAI', 'WBTC', 'WETH', 'LINK', 'UNI'] as const;
/** Shouted English words that must not be mistaken for a ticker ("SEND 5 NOW"). */
const CAPS_STOPWORDS = new Set(['AND', 'THE', 'FOR', 'NOT', 'NOW', 'YOU', 'ALL', 'PAY', 'SEND', 'FROM', 'WITH', 'PLEASE', 'ASAP', 'EACH', 'PER']);
const COMMON_STOPWORDS = new Set([
  'and', 'the', 'for', 'not', 'now', 'you', 'all', 'pay', 'send', 'from', 'with', 'please', 'asap', 'each', 'per',
  'in', 'of', 'to', 'at', 'on', 'or', 'by', 'is', 'it', 'be', 'as', 'do', 'an', 'my', 'me', 'we', 'he', 'so', 'if', 'up', 'out'
]);

export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const la = a.length;
  const lb = b.length;
  const d: number[][] = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) d[i]![0] = i;
  for (let j = 0; j <= lb; j++) d[0]![j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[la]![lb]!;
}

export function findUnitNearMatch(word: string): string | null {
  const lower = word.toLowerCase();
  if (COMMON_STOPWORDS.has(lower) || CAPS_STOPWORDS.has(word.toUpperCase())) return null;
  if (KNOWN_UNITS.has(lower)) return null;
  for (const canonical of CANONICAL_UNITS) {
    const dist = damerauLevenshtein(lower, canonical.toLowerCase());
    if (dist === 1) {
      return canonical;
    }
  }
  return null;
}

const TIME_UNITS: Record<string, string> = {
  s: 'SECONDS', sec: 'SECONDS', secs: 'SECONDS', second: 'SECONDS', seconds: 'SECONDS',
  min: 'MINUTES', mins: 'MINUTES', minute: 'MINUTES', minutes: 'MINUTES',
  h: 'HOURS', hr: 'HOURS', hrs: 'HOURS', hour: 'HOURS', hours: 'HOURS',
  d: 'DAYS', day: 'DAYS', days: 'DAYS',
  w: 'WEEKS', wk: 'WEEKS', wks: 'WEEKS', week: 'WEEKS', weeks: 'WEEKS',
  mo: 'MONTHS', month: 'MONTHS', months: 'MONTHS',
  y: 'YEARS', yr: 'YEARS', yrs: 'YEARS', year: 'YEARS', years: 'YEARS',
};

/**
 * Strict ASCII number parser for chat: the shared parseNumber (same rules as documents, audit BUG-01).
 * "1.234" and "1,234" are ambiguous unless the user's number format is set; null means flag and ask.
 */
export function parseDecimal(num: string, locale?: Locale): string | null {
  return parseDecimalWith(num, locale);
}

/** A unit glued to the number ("10USDC", "5ETH", "30days"): only known units and tickers, never "1st" or "10x". */
function gluedUnit(rest: string): boolean {
  const m = /^([A-Za-z][A-Za-z0-9]{1,9})(?![\p{L}\p{N}_])/u.exec(rest);
  if (!m) return false;
  const w = m[1]!;
  return KNOWN_UNITS.has(w.toLowerCase()) || Boolean(findUnitNearMatch(w)) || TIME_UNITS[w.toLowerCase()] !== undefined || (/^[A-Z]{3,10}$/.test(w) && !CAPS_STOPWORDS.has(w));
}

function unitAfter(rest: string): { unit: string; length: number; typo?: string; suggested?: string } | null {
  if (rest.startsWith('%')) return { unit: '%', length: 1 };
  const m = /^(\s*)([A-Za-z][A-Za-z0-9]{0,9})(?![\p{L}\p{N}_])/u.exec(rest);
  if (!m) return null;
  const word = m[2]!;
  const lower = word.toLowerCase();
  const time = TIME_UNITS[lower];
  if (time) return { unit: time, length: m[0].length };
  if (KNOWN_UNITS.has(lower)) return { unit: word.toUpperCase(), length: m[0].length };
  const suggested = findUnitNearMatch(word);
  if (suggested) return { unit: word, typo: word, suggested, length: m[0].length };
  // Any other ALL-CAPS ticker of 3+ characters ("ARB", "MATIC"); the resolver checks it against the registry.
  if (/^[A-Z][A-Z0-9]{2,9}$/.test(word) && !CAPS_STOPWORDS.has(word)) return { unit: word, length: m[0].length };
  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface ExtractOptions {
  allocator: HandleAllocator;
  addressBook: readonly ContactEntry[];
  /** Lowercase 0x-prefixed tx hashes classified as public by the secret stage. */
  txHashes: ReadonlySet<string>;
  /** Lowercase addresses and normalised ENS names found in the message's pasted segments (pastedValues). */
  pasted?: ReadonlySet<string>;
  /** The user's number format, if known (resolves "1.234" / "1,234"). */
  locale?: Locale;
}

/**
 * Addresses (lowercase) and ENSIP-15 names that occur in a pasted segment, found with the same normalisation
 * and the same patterns as the handle stage, so "pasted" can be decided by value instead of by offsets
 * (offsets do not survive normalisation and redaction). Conservative: a value typed and also pasted in the
 * same message counts as pasted.
 */
export function pastedValues(segment: string): Set<string> {
  const text = normaliseWorkingCopy(segment).text;
  const out = new Set<string>();
  for (const m of text.matchAll(ADDRESS_RE)) out.add(m[0].toLowerCase());
  for (const m of text.matchAll(ENS_RE)) {
    try {
      out.add(ens_normalize(m[1]!));
    } catch {
      // not a valid name: never a handle either
    }
  }
  return out;
}

/**
 * Addresses and ENS names that touch pasted text anywhere in the message, so editing never launders a paste: an
 * address split across a typed and a pasted segment, or a pasted address with one character retyped in the middle,
 * is found in neither segment alone by `pastedValues`, yet it is pasted.
 *
 * Each segment is normalised on its own and the results are joined, so the pasted ranges are exact in the joined
 * text (offsets into the raw message would not survive normalisation). The patterns then run over the joined text,
 * and any match that overlaps a pasted range counts. This adds to `pastedValues` per pasted span; it never removes.
 */
export function pastedValuesAcross(segments: ReadonlyArray<{ text: string; pasted: boolean }>): Set<string> {
  const out = new Set<string>();
  const ranges: Array<[number, number]> = [];
  let joined = '';
  for (const s of segments) {
    const t = normaliseWorkingCopy(s.text).text;
    // A pasted segment that normalises to nothing (an invisible character) still marks the point where it was.
    if (s.pasted && s.text) ranges.push([joined.length, joined.length + t.length]);
    joined += t;
  }
  if (ranges.length === 0) return out;
  const touches = (start: number, end: number) => ranges.some(([a, b]) => (a === b ? start < a && a < end : start < b && a < end));
  for (const m of joined.matchAll(ADDRESS_RE)) if (touches(m.index, m.index + m[0].length)) out.add(m[0].toLowerCase());
  for (const m of joined.matchAll(ENS_RE)) {
    if (!touches(m.index, m.index + m[0].length)) continue;
    try {
      out.add(ens_normalize(m[1]!));
    } catch {
      // not a valid name: never a handle either
    }
  }
  return out;
}

export interface ExtractResult {
  text: string;
  handles: Handle[];
  flags: Set<IntakeFlag>;
}

export function extractHandles(text: string, opts: ExtractOptions): ExtractResult {
  const claims: Claim[] = [];
  const flags = new Set<IntakeFlag>();
  const free = (s: number, e: number) => claims.every((c) => e <= c.start || s >= c.end);
  const claim = (c: Claim) => {
    if (free(c.start, c.end)) claims.push(c);
  };

  // 0. Handle tokens already in the text ($doc_n from the paste stage) are off limits.
  for (const m of text.matchAll(EXISTING_HANDLE)) claim({ start: m.index, end: m.index + m[0].length, text: m[0] });

  // 1. Transaction hashes the secret stage classified as public.
  for (const m of text.matchAll(HEX32_RE)) {
    const value = `0x${m[1]!.toLowerCase()}` as const;
    if (!opts.txHashes.has(value)) continue;
    const id = opts.allocator.next('hash', value);
    claim({ start: m.index, end: m.index + m[0].length, text: id, handle: { id, kind: 'TX_HASH', value, label: 'USER' } });
  }

  // 2. Addresses, with EIP-55 status. A bad checksum never becomes a handle.
  for (const m of text.matchAll(ADDRESS_RE)) {
    const raw = m[0];
    const start = m.index;
    const end = start + raw.length;
    if (!free(start, end)) continue;
    const body = raw.slice(2);
    const checksummed = getAddress(raw.toLowerCase());
    let eip55: 'CHECKSUMMED' | 'UNCHECKSUMMED';
    if (body === body.toLowerCase() || body === body.toUpperCase()) eip55 = 'UNCHECKSUMMED';
    else if (raw === checksummed) eip55 = 'CHECKSUMMED';
    else {
      flags.add('BAD_CHECKSUM_ADDRESS');
      claim({ start, end, text: '[INVALID_ADDRESS]' });
      continue;
    }
    const id = opts.allocator.next('addr', checksummed.toLowerCase());
    const pasted = opts.pasted?.has(checksummed.toLowerCase()) ?? false;
    claim({ start, end, text: id, handle: { id, kind: 'ADDRESS', value: checksummed, eip55, pasted, label: 'USER' } });
  }

  // 3. ENS names (.eth), ENSIP-15 normalised.
  for (const m of text.matchAll(ENS_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!free(start, end)) continue;
    let rawName = m[1]!;
    if (/\.(eh|eht|ethh)$/i.test(rawName)) {
      rawName = rawName.replace(/\.(eh|eht|ethh)$/i, '.eth');
      flags.add('ENS_TLD_REPAIRED');
    }
    let name: string;
    try {
      name = ens_normalize(rawName);
    } catch {
      flags.add('ENS_INVALID');
      claim({ start, end, text: '[INVALID_ENS]' });
      continue;
    }
    const id = opts.allocator.next('ens', name);
    claim({ start, end, text: id, handle: { id, kind: 'ENS', value: name, pasted: opts.pasted?.has(name) ?? false, label: 'USER' } });
  }

  // 4. Address-book contacts, longest label first ("Alice Smith" before "Alice").
  const contacts = [...opts.addressBook].sort((a, b) => b.label.length - a.label.length);
  for (const c of contacts) {
    const label = c.label.normalize('NFC').trim();
    if (!label) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegExp(label)}(?![\\p{L}\\p{N}_])`, 'giu');
    for (const m of text.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!free(start, end)) continue;
      const id = opts.allocator.next('contact', c.contact_id);
      claim({ start, end, text: id, handle: { id, kind: 'CONTACT', contact_id: c.contact_id, display_label: label, label: c.provenance } });
    }
  }

  // 5a. Digits grouped with spaces or apostrophes ("1 250.75", "1'000'000"; thin and no-break spaces are
  //     plain spaces by now). "1 250" may be one number or two, so it is never parsed in pieces: flag it,
  //     keep the text, mint no handle. (attackgen found "1 250.75 ETH" becoming a 250.75 ETH handle.)
  for (const m of text.matchAll(GROUPED_DIGITS)) {
    if (!free(m.index, m.index + m[0].length)) continue;
    flags.add('AMBIGUOUS_NUMBER');
    claim({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }

  // 5b. Scientific notation ("5e-1 ETH", "1e18 wei") is exact, so parse it whole; never as "-1 ETH" or "18 wei".
  for (const m of text.matchAll(SCIENTIFIC)) {
    const start = m.index;
    let end = start + m[0].length;
    if (!free(start, end)) continue;
    if (MINUS_BEFORE.test(text.slice(Math.max(0, start - 4), start))) flags.add('AMBIGUOUS_NUMBER');
    const decimal = sciToDecimal(m[1]!, Number(m[2]));
    if (decimal === null) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: m[0] });
      continue;
    }
    const u = unitAfter(text.slice(end));
    let unit: string | undefined;
    let typoUnit: string | undefined;
    let suggestedUnit: string | undefined;
    if (u && free(end, end + u.length)) {
      unit = u.unit;
      typoUnit = u.typo;
      suggestedUnit = u.suggested;
      end += u.length;
      if (suggestedUnit) {
        flags.add('TYPO_TOKEN_UNIT');
      }
    }
    if (unit === undefined && ID_CUE.test(text.slice(0, start))) continue;
    const raw = text.slice(start, end).trim();
    if (raw.length > MAX_AMOUNT_RAW) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: text.slice(start, end) });
      continue;
    }
    const id = opts.allocator.next('amt');
    claim({
      start,
      end,
      text: id,
      handle:
        unit === undefined
          ? { id, kind: 'AMOUNT', raw, decimal, label: 'USER' }
          : {
              id,
              kind: 'AMOUNT',
              raw,
              decimal,
              unit,
              ...(typoUnit ? { typo_unit: typoUnit } : {}),
              ...(suggestedUnit ? { suggested_unit: suggestedUnit } : {}),
              label: 'USER',
            },
    });
  }

  // 5. Amounts: strict ASCII parsing, optional "$" prefix and unit suffix.
  for (const m of text.matchAll(AMOUNT_RE)) {
    const prefix = m[1] ?? '';
    let num = m[2]!;
    const trailing = /[.,]+$/.exec(num)?.[0].length ?? 0;
    num = num.slice(0, num.length - trailing);
    if (!num) continue;
    const start = m.index;
    let end = start + prefix.length + num.length;
    // "10\u00B2", "1\uFF10", "10x": not a clean number. A known unit glued on ("10USDC") is fine (audit SEC-03).
    if (AFTER_NUM_BAD.test(text.slice(end)) && !(num !== '0' && gluedUnit(text.slice(end)))) continue;
    if (!free(start, end)) continue;
    if (MINUS_BEFORE.test(text.slice(Math.max(0, start - 4), start))) flags.add('AMBIGUOUS_NUMBER');
    const decimal = parseDecimal(num, opts.locale);
    if (decimal === null) {
      flags.add('AMBIGUOUS_NUMBER');
      continue;
    }
    let unit: string | undefined = prefix ? 'USD' : undefined;
    let typoUnit: string | undefined;
    let suggestedUnit: string | undefined;
    if (!prefix) {
      const u = unitAfter(text.slice(end));
      if (u && free(end, end + u.length)) {
        unit = u.unit;
        typoUnit = u.typo;
        suggestedUnit = u.suggested;
        end += u.length;
        if (suggestedUnit) {
          flags.add('TYPO_TOKEN_UNIT');
        }
      }
    }
    if (unit === undefined && ID_CUE.test(text.slice(0, start))) continue;
    const raw = text.slice(start, end).trim();
    // A handle's `raw` is at most 64 characters (I1 AmountHandle): a longer number ("1.000…0 ETH", 70 digits) failed
    // the schema and threw out of sanitize(). Nobody means an amount that long: ask, like any other unclear number.
    if (raw.length > MAX_AMOUNT_RAW) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: text.slice(start, end) });
      continue;
    }
    const id = opts.allocator.next('amt');
    const handle: Handle =
      unit === undefined
        ? { id, kind: 'AMOUNT', raw, decimal, label: 'USER' }
        : {
            id,
            kind: 'AMOUNT',
            raw,
            decimal,
            unit,
            ...(typoUnit ? { typo_unit: typoUnit } : {}),
            ...(suggestedUnit ? { suggested_unit: suggestedUnit } : {}),
            label: 'USER',
          };
    claim({ start, end, text: id, handle });
  }

  const ordered = [...claims].sort((a, b) => a.start - b.start);
  const handles: Handle[] = [];
  const seen = new Set<string>();
  for (const c of ordered) {
    if (c.handle && !seen.has(c.handle.id)) {
      seen.add(c.handle.id);
      handles.push(c.handle);
    }
  }
  const amountHandles = handles.filter((h) => h.kind === 'AMOUNT');
  const payeeHandles = handles.filter((h) => h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS');
  const toClauses = text.match(/\bto\s+([a-zA-Z0-9_.-]+)/gi) ?? [];
  const hasMultiplePayees = payeeHandles.length > 1 || toClauses.length > 1;
  if (amountHandles.length === 2 && !hasMultiplePayees && /(?:\s+and\s+|\s*\+\s*)/i.test(text)) {
    flags.add('AMBIGUOUS_DUAL_AMOUNT');
  }
  return { text: applyReplacements(text, ordered), handles, flags };
}
