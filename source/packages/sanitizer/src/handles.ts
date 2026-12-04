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
import { extractDateTimeSpans } from './schedule.ts';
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
/** 40 hex characters without the 0x, at least one of them a letter: a 40-digit number (an amount in wei) is not one. */
const BARE_ADDRESS_RE = /(?<![0-9a-zA-Z])(?=[0-9]*[a-fA-F])([0-9a-fA-F]{40})(?![0-9a-zA-Z])/g;
/** 36-39 hex characters: with 0x, or with a letter among them (a long order number is not a cut-off address). */
const TRUNCATED_ADDR_RE = /(?<![0-9a-zA-Z])(?:0x[0-9a-fA-F]{36,39}|(?=[0-9]*[a-fA-F])[0-9a-fA-F]{36,39})(?![0-9a-zA-Z])/g;
/** k / m / b glued to the number ("50k", "1.5M"): "5 m" or "2 b" with a space is not a multiplier. */
const MAG_MULTIPLIER_RE = /^([kKmMbB])(?![\p{L}\p{N}_])/u;
const ENS_RE = /(?<![\p{L}\p{N}_.$-])((?:[\p{L}\p{N}_-]+\.)+eth)(?![\p{L}\p{N}_-])/giu;
/** Characters that may not touch a number for it to be parsed: letters, digits of any script, marks,
 *  "_", "$" (handle tokens) and look-alike decimal points. "." and "," are handled by the parser. */
const NUM_ADJ = `\\p{L}\\p{N}\\p{M}_$${LOOKALIKE_PUNCT}`;
const AMOUNT_RE = new RegExp(`(?<![${NUM_ADJ}.]|\\d,)(\\$\\s?)?(\\.?[0-9][0-9.,]*)`, 'gu');
/** "invoice 90014", "order #12", "PO: 77": a bare number right after one of these names a document, not an amount. */
const ID_CUE = /(?<![\p{L}\p{N}])(?:invoice|inv|number|order|ref|po|no\.|#)\s*[:#.]?\s*$/iu;
const AFTER_NUM_BAD = new RegExp(`^[${NUM_ADJ}]`, 'u');
/**
 * A minus sign right before a number ("send -0.1 ETH", "$-5", "- 3 USDC"). The handle holds the unsigned value and the
 * sign was left in the text for only the model to see, so 0.1 would be sent for "-0.1". Flagged AMBIGUOUS_NUMBER, so
 * the resolver asks. Only a sign that starts a word counts: "2026-11-20" and "0.1-0.2" are digits joined by a hyphen.
 */
export const MINUS_BEFORE = /(?:^|[\s(:=$])[-−–]\s?\$?$/u;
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
/** Shouted English words that must not be mistaken for a ticker ("SEND 5 NOW"). */
const CAPS_STOPWORDS = new Set(['AND', 'THE', 'FOR', 'NOT', 'NOW', 'YOU', 'ALL', 'PAY', 'SEND', 'FROM', 'WITH', 'PLEASE', 'ASAP', 'EACH', 'PER']);
/** Token symbols a mistyped unit is compared with ("eht" for ETH, "udsc" for USDC). */
const TYPO_TARGETS = ['ETH', 'USDC', 'USDT', 'DAI', 'WETH', 'WBTC', 'LINK', 'UNI'] as const;
/** Spelled-out names, for their typos ("etherium", "tehter"). The names themselves are left as they are today. */
const TOKEN_NAMES: Readonly<Record<string, (typeof TYPO_TARGETS)[number]>> = {
  ether: 'ETH', ethereum: 'ETH', tether: 'USDT', chainlink: 'LINK', uniswap: 'UNI',
};
/** Words close to a token or a token name that are something else: fiat codes (the FX path owns "5 USD") and English. */
const NOT_TYPOS = new Set([
  'usd', 'eur', 'gbp', 'inr', 'jpy', 'cad', 'aud', 'chf', 'cny', 'day', 'did', 'die', 'line', 'lint', 'mink', 'pink',
  'sink', 'wink', 'rink', 'unit', 'uno', 'other', 'others', 'either', 'neither', 'eater', 'tethered',
]);

/** Optimal string alignment distance (Damerau-Levenshtein with adjacent swaps), so "eht" is one edit from "eth". */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * The registry token(s) a unit word after a number is probably a typo of, or []. Never a substitution: the handle keeps
 * what was typed and the resolver asks (TYPO_TOKEN_UNIT), with one button per token.
 *   - a symbol one edit away, for words of three or more letters ("eht", "udsc", "wbct");
 *   - a spelled-out name one edit away, or two for a name of seven or more letters ("etherium", "tehter", "chainlnk");
 *   - two tokens equally close are both offered ("seth": ETH or WETH; "usda": USDC or USDT); more is too vague to ask.
 */
export function tokenTyposOf(word: string): string[] {
  const lower = word.toLowerCase();
  if (lower.length < 3 || KNOWN_UNITS.has(lower) || NOT_TYPOS.has(lower) || CAPS_STOPWORDS.has(word.toUpperCase())) return [];
  if (TIME_UNITS[lower] !== undefined || TOKEN_NAMES[lower] !== undefined) return [];
  const hits = new Set<string>(TYPO_TARGETS.filter((t) => editDistance(lower, t.toLowerCase()) === 1));
  if (lower.length >= 4) {
    for (const [name, symbol] of Object.entries(TOKEN_NAMES)) {
      if (editDistance(lower, name) <= (name.length >= 7 ? 2 : 1)) hits.add(symbol);
    }
  }
  return hits.size >= 1 && hits.size <= 2 ? TYPO_TARGETS.filter((t) => hits.has(t)) : [];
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

const SMALL_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS_WORDS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALE_EXP: Readonly<Record<string, number>> = { thousand: 3, million: 6 };
const NUMBER_WORD = `(?:${[...SMALL_WORDS, ...TENS_WORDS, 'hundred', 'thousand', 'million'].join('|')})(?!\\p{L})`;
/** A run of English number words ("one", "twenty-five", "a hundred and ten", "one point five"). "a"/"an" only before a
 *  scale word, so "send Bob a USDC payment" is not a number. */
const NUMBER_WORDS_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_$])(?:an?[\\s-]+(?=(?:hundred|thousand|million)(?!\\p{L})))?(?:point[\\s-]+)?${NUMBER_WORD}(?:[\\s-]+(?:(?:and|point)[\\s-]+)?${NUMBER_WORD})*`,
  'giu',
);
/** A word right before the number words that changes their value ("minus one ETH", "one dot five" read as "five"). */
const WORD_BEFORE_NUMBER = /(?<![\p{L}])(?:minus|negative|dot)[\s-]*$/iu;

/**
 * English number words to an exact decimal string, or null when the words are not one well-formed number ("one two",
 * "twenty thirty", "hundred"). Fractions only with "point" and digit words ("one point five" is 1.5).
 */
export function parseNumberWords(words: string): string | null {
  const tokens = words.toLowerCase().split(/[\s-]+/).filter(Boolean);
  const point = tokens.indexOf('point');
  const intPart = point < 0 ? tokens : tokens.slice(0, point);
  const frac = point < 0 ? [] : tokens.slice(point + 1).map((t) => SMALL_WORDS.indexOf(t));
  if (point >= 0 && (frac.length === 0 || frac.some((d) => d < 0 || d > 9))) return null;
  let total = 0;
  let group = 0;
  let lastScale = Infinity;
  let prev: 'start' | 'a' | 'and' | 'small' | 'tens' | 'hundred' | 'scale' = 'start';
  const afterBreak = () => prev === 'start' || prev === 'hundred' || prev === 'scale' || prev === 'and';
  for (const [i, t] of intPart.entries()) {
    const small = SMALL_WORDS.indexOf(t);
    const tens = TENS_WORDS.indexOf(t);
    if ((t === 'a' || t === 'an') && i === 0) {
      group = 1;
      prev = 'a';
    } else if (t === 'and') {
      if (prev !== 'hundred' && prev !== 'scale') return null;
      prev = 'and';
    } else if (small >= 0) {
      if (!(afterBreak() || (prev === 'tens' && small >= 1 && small <= 9)) || (small === 0 && intPart.length > 1)) return null;
      group += small;
      prev = 'small';
    } else if (tens >= 0) {
      if (!afterBreak()) return null;
      group += (tens + 2) * 10;
      prev = 'tens';
    } else if (t === 'hundred') {
      if ((prev !== 'small' && prev !== 'a') || group < 1 || group > 19) return null;
      group *= 100;
      prev = 'hundred';
    } else if (SCALE_EXP[t] !== undefined) {
      const s = SCALE_EXP[t]!;
      if (prev === 'start' || prev === 'and' || group === 0 || s >= lastScale) return null;
      total += group * 10 ** s;
      group = 0;
      lastScale = s;
      prev = 'scale';
    } else {
      return null;
    }
  }
  if (prev === 'a' || prev === 'and' || (intPart.length === 0 && point < 0)) return null;
  return sciToDecimal(`${total + group}${frac.length ? `.${frac.join('')}` : ''}`, 0);
}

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
  return KNOWN_UNITS.has(w.toLowerCase()) || TIME_UNITS[w.toLowerCase()] !== undefined || (/^[A-Z]{3,10}$/.test(w) && !CAPS_STOPWORDS.has(w)) || tokenTyposOf(w).length > 0;
}

/** Ether with a metric prefix ("milli ether", "milli-eth", "milliether"), and the old names finney and szabo. */
const ETHER_PREFIX_RE = /^\s*(?:(deci|centi|milli|micro)[\s-]?(?:ether|eth)|(finney|szabo))(?![\p{L}\p{N}_])/iu;
const ETHER_PREFIX_EXP: Readonly<Record<string, number>> = { deci: -1, centi: -2, milli: -3, micro: -6, finney: -3, szabo: -6 };
/** A metric prefix not followed by ether ("1 milli USDC", "5 million USDC"): the amount's size is unclear, so ask. */
const OTHER_PREFIX_RE = /^\s*(?:deci|centi|milli|micro|nano|kilo|mega|million|billion)(?![\p{L}\p{N}_])/iu;

/** The unit after a number. `exp` scales the number ("milli ether": -3). AMBIGUOUS: a prefix we cannot apply. */
function unitAfter(rest: string): { unit: string; length: number; suggested?: string[]; exp?: number } | 'AMBIGUOUS' | null {
  if (rest.startsWith('%') && !/^%\p{N}/u.test(rest)) return { unit: '%', length: 1 };
  const pre = ETHER_PREFIX_RE.exec(rest);
  if (pre) return { unit: 'ETH', length: pre[0].length, exp: ETHER_PREFIX_EXP[(pre[1] ?? pre[2])!.toLowerCase()]! };
  if (OTHER_PREFIX_RE.test(rest)) return 'AMBIGUOUS';
  const m = /^(\s*)([A-Za-z][A-Za-z0-9]{0,9})(?![\p{L}\p{N}_])/u.exec(rest);
  if (!m) return null;
  const word = m[2]!;
  const lower = word.toLowerCase();
  const time = TIME_UNITS[lower];
  if (time) return { unit: time, length: m[0].length };
  if (KNOWN_UNITS.has(lower)) return { unit: word.toUpperCase(), length: m[0].length };
  // A token's spelled-out name ("0.5 ether", "20 tether").
  if (TOKEN_NAMES[lower]) return { unit: TOKEN_NAMES[lower], length: m[0].length };
  // A near miss of a token ("eht"): kept as typed, with the token it is probably a typo of, so the resolver can ask.
  const suggested = tokenTyposOf(word);
  if (suggested.length > 0) return { unit: word.toUpperCase(), length: m[0].length, suggested };
  // Any other ALL-CAPS ticker of 3+ characters ("ARB", "MATIC"); the resolver checks it against the registry.
  if (/^[A-Z][A-Z0-9]{2,9}$/.test(word) && !CAPS_STOPWORDS.has(word)) return { unit: word, length: m[0].length };
  return null;
}

/** "to <name>" / "pay <name>": where a recipient's name is typed. One or two words of letters, only looked at, never
 *  consumed, so "to pay Alcie" still finds "pay Alcie". */
const CONTACT_CUE = /(?<![\p{L}\p{N}_$])(?:to|pay)\s+(?=(\p{L}[\p{L}'-]{1,30})(?:\s+(\p{L}[\p{L}'-]{1,30}))?)/giud;
/** Words after "to" / "pay" that are never a mistyped name. */
const CONTACT_STOPWORDS = new Set([
  'me', 'my', 'myself', 'you', 'your', 'him', 'her', 'his', 'them', 'they', 'their', 'our', 'ours', 'us', 'it', 'its',
  'the', 'this', 'that', 'these', 'those', 'all', 'each', 'both', 'every', 'everyone', 'someone', 'anyone', 'and', 'then',
  'send', 'pay', 'back', 'out', 'off', 'for', 'from', 'with', 'wallet', 'address', 'account', 'contact', 'friend', 'same',
  'new', 'old', 'whom', 'who', 'what', 'him', 'mom', 'dad', 'bro',
]);

/**
 * The one saved contact `typed` is probably a typo of, or undefined. One edit for a name of up to five letters, two for
 * a longer one; the same first letter (or the first two swapped); and no other contact as close. A saved name's _ reads
 * as a space, so "Alice Smiht" is a typo of Alice_Smith.
 */
export function contactTypoOf<C extends ContactEntry>(typed: string, book: readonly C[]): C | undefined {
  const lower = typed.normalize('NFC').toLowerCase();
  if (lower.length < 3 || CONTACT_STOPWORDS.has(lower)) return undefined;
  let best: C | undefined;
  let bestDistance = Infinity;
  let tie = false;
  for (const c of book) {
    const label = c.label.normalize('NFC').trim().toLowerCase().replace(/_/g, ' ');
    if (label.length < 3 || label.includes(' ') !== lower.includes(' ')) continue;
    if (label === lower) return undefined; // an exact name is matched by step 4, never "corrected"
    const sameStart = label[0] === lower[0] || (label[0] === lower[1] && label[1] === lower[0]);
    if (!sameStart) continue;
    const d = editDistance(lower, label);
    if (d > (label.length >= 6 ? 2 : 1)) continue;
    if (d < bestDistance) {
      best = c;
      bestDistance = d;
      tie = false;
    } else if (d === bestDistance && best?.contact_id !== c.contact_id) {
      tie = true;
    }
  }
  return tie ? undefined : best;
}

function amountHandle(
  id: string,
  raw: string,
  decimal: string,
  unit: string | undefined,
  suggested: string[] | undefined,
  extra?: { magnitude_multiplier?: string; mixed_currency?: boolean },
): Handle {
  return {
    id,
    kind: 'AMOUNT',
    raw,
    decimal,
    ...(unit !== undefined ? { unit } : {}),
    ...(suggested !== undefined ? { suggested_units: suggested } : {}),
    ...(extra?.magnitude_multiplier !== undefined ? { magnitude_multiplier: extra.magnitude_multiplier } : {}),
    ...(extra?.mixed_currency ? { mixed_currency: true } : {}),
    label: 'USER',
  } as Handle;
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
  /** The pasted segments, normalised: an amount whose text occurs in one is marked pasted. */
  pastedText?: readonly string[];
  /** The user's number format, if known (resolves "1.234" / "1,234"). */
  locale?: Locale;
  /** Offer "Did you mean your contact Alice?" for a near-miss name. Only for a message with nothing pasted in it. */
  suggestContacts?: boolean;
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
  // A sign, not "0.5 - 0.2 ETH": a minus right after another amount subtracts, and the resolver asks about that.
  const signed = (start: number) => MINUS_BEFORE.test(text.slice(Math.max(0, start - 4), start))
    && !claims.some((c) => c.handle?.kind === 'AMOUNT' && /^\s*[-−–]\s*$/u.test(text.slice(c.end, start)));

  /**
   * An amount is pasted when the whole value it was written as occurs in a pasted span: "50 USDC" is not inside
   * "250 USDC" (or "1,250 USDC"), so a typed amount keeps its own mark and R5 asks about the approval it belongs to.
   * A '.' or ',' is a boundary unless it is inside a number: "for 5 USDC." is still a pasted 5 USDC.
   */
  const pastedAmount = (raw: string) => {
    if (!opts.pastedText?.length) return {};
    const whole = new RegExp(`(?<![\\p{L}\\p{N}]|\\p{N}[.,])${escapeRegExp(raw)}(?![\\p{L}\\p{N}]|[.,]\\p{N})`, 'u');
    return opts.pastedText.some((t) => whole.test(t)) ? { pasted: true } : {};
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

  // 2b. Bare 40-character hex address missing 0x prefix.
  for (const m of text.matchAll(BARE_ADDRESS_RE)) {
    const raw = m[0];
    const start = m.index;
    const end = start + raw.length;
    if (!free(start, end)) continue;
    const withPrefix = `0x${raw}`;
    let checksummed: `0x${string}`;
    try {
      checksummed = getAddress(withPrefix.toLowerCase());
    } catch {
      flags.add('BAD_CHECKSUM_ADDRESS');
      claim({ start, end, text: '[INVALID_ADDRESS]' });
      continue;
    }
    let eip55: 'CHECKSUMMED' | 'UNCHECKSUMMED';
    if (raw === raw.toLowerCase() || raw === raw.toUpperCase()) eip55 = 'UNCHECKSUMMED';
    else if (withPrefix === checksummed) eip55 = 'CHECKSUMMED';
    else {
      flags.add('BAD_CHECKSUM_ADDRESS');
      claim({ start, end, text: '[INVALID_ADDRESS]' });
      continue;
    }
    flags.add('ADDRESS_MISSING_0X');
    const id = opts.allocator.next('addr', checksummed.toLowerCase());
    const pasted = opts.pasted?.has(checksummed.toLowerCase()) ?? false;
    claim({ start, end, text: id, handle: { id, kind: 'ADDRESS', value: checksummed, eip55, pasted, missing_0x_prefix: true, label: 'USER' } });
  }

  // 2c. Truncated hex address (36-39 characters, with or without 0x prefix).
  for (const m of text.matchAll(TRUNCATED_ADDR_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!free(start, end)) continue;
    flags.add('TRUNCATED_HEX_ADDRESS');
    claim({ start, end, text: '[TRUNCATED_ADDRESS]' });
  }

  // 3. ENS names (.eth), ENSIP-15 normalised.
  for (const m of text.matchAll(ENS_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!free(start, end)) continue;
    let name: string;
    try {
      name = ens_normalize(m[1]!);
    } catch {
      flags.add('ENS_INVALID');
      claim({ start, end, text: '[INVALID_ENS]' });
      continue;
    }
    const id = opts.allocator.next('ens', name);
    claim({ start, end, text: id, handle: { id, kind: 'ENS', value: name, pasted: opts.pasted?.has(name) ?? false, label: 'USER' } });
  }

  // 4a. A near miss of a saved contact's name right after "to" or "pay" ("send 5 USDC to Alcie"), in typed text only.
  //     The handle names the contact but is marked unconfirmed: the resolver asks "Did you mean your contact Alice?" and
  //     nothing is paid before the answer. Only one contact may be that close, and it must start with the same letter
  //     (or the first two are swapped), so "to Rob" never becomes Bob. Addresses and ENS names are never guessed: a near
  //     miss of a known one stays a look-alike (R15). Two-word names go first: "to Alice Smiht" must ask about Alice
  //     Smith, not be taken as the exact name "Alice" followed by a stray word.
  const contactTypos = (words: 1 | 2) => {
    for (const m of text.matchAll(CONTACT_CUE)) {
      if (words === 2 && m[2] === undefined) continue;
      const at = m.indices!;
      const start = at[1]![0];
      const end = at[words]![1];
      if (!free(start, end)) continue;
      const c = contactTypoOf(text.slice(start, end).replace(/\s+/g, ' '), opts.addressBook);
      if (!c) continue;
      const id = opts.allocator.next('contact', `typo:${c.contact_id}`);
      flags.add('TYPO_CONTACT_NAME');
      claim({ start, end, text: id, handle: { id, kind: 'CONTACT', contact_id: c.contact_id, display_label: c.label.normalize('NFC').trim(), label: c.provenance, typo_suggestion: true } as Handle });
    }
  };
  if (opts.suggestContacts) contactTypos(2);

  // 4. Address-book contacts, longest label first ("Alice_Smith" before "Alice"). Case-insensitive, and an _ in a name
  //    also matches one space (not a line break), so a contact renamed from "John Doe" to John_Doe is still found by its old name.
  const contacts = [...opts.addressBook].sort((a, b) => b.label.length - a.label.length);
  for (const c of contacts) {
    const label = c.label.normalize('NFC').trim();
    if (!label) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegExp(label).replace(/_/g, '(?:_| )')}(?![\\p{L}\\p{N}_])`, 'giu');
    for (const m of text.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!free(start, end)) continue;
      const id = opts.allocator.next('contact', c.contact_id);
      claim({ start, end, text: id, handle: { id, kind: 'CONTACT', contact_id: c.contact_id, display_label: label, label: c.provenance } });
    }
  }

  // 4c. A near miss of a one-word name ("to Alcie"), after exact names have taken theirs.
  if (opts.suggestContacts) contactTypos(1);

  // 4d. Calendar dates and clock times ("2026-12-05", "Dec 5", "10:30 pm") so digits inside them
  //     stay plain text instead of spawning unitless $amt handles or triggering MINUS_BEFORE.
  for (const span of extractDateTimeSpans(text)) {
    claim({ start: span.start, end: span.end, text: text.slice(span.start, span.end) });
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
    if (signed(start)) flags.add('AMBIGUOUS_NUMBER');
    const decimal = sciToDecimal(m[1]!, Number(m[2]));
    if (decimal === null) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: m[0] });
      continue;
    }
    const u = unitAfter(text.slice(end));
    let unit: string | undefined;
    let suggested: string[] | undefined;
    let scaled: string | null = decimal;
    if (u === 'AMBIGUOUS') {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: m[0] });
      continue;
    }
    if (u && free(end, end + u.length)) {
      unit = u.unit;
      suggested = u.suggested;
      end += u.length;
      if (u.exp) scaled = sciToDecimal(decimal, u.exp);
    }
    if (scaled === null) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: text.slice(start, end) });
      continue;
    }
    if (unit === undefined && ID_CUE.test(text.slice(0, start))) continue;
    const raw = text.slice(start, end).trim();
    if (raw.length > MAX_AMOUNT_RAW) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: text.slice(start, end) });
      continue;
    }
    const id = opts.allocator.next('amt');
    if (suggested) flags.add('TYPO_TOKEN_UNIT');
    claim({ start, end, text: id, handle: { ...amountHandle(id, raw, scaled, unit, suggested), ...pastedAmount(raw) } });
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

    // Magnitude multiplier right after number (e.g. 50k, 1.5M, 2b)
    const magMatch = MAG_MULTIPLIER_RE.exec(text.slice(end));
    let magnitudeMultiplier: string | undefined;
    let exp = 0;
    if (magMatch) {
      magnitudeMultiplier = magMatch[1]!;
      const magLower = magnitudeMultiplier.toLowerCase();
      exp = magLower === 'k' ? 3 : magLower === 'm' ? 6 : 9;
      end += magMatch[0].length;
    }

    // Dollar sign right after number if no prefix (e.g. 50$ or 50$ eth).
    // Never consume trailing whitespace (unitAfter consumes spaces before a unit) and never
    // steal a "$" that starts a following number (e.g. "0.05 $ 1,5" or "50$1"), which would
    // otherwise glue the minted $amt_n handle to the following digit ("$amt_11").
    let dollarSuffix = false;
    if (!prefix && !magnitudeMultiplier) {
      const dollarAfter = /^\s*\$(?!\s*\.?\p{N})/u.exec(text.slice(end));
      if (dollarAfter) {
        dollarSuffix = true;
        end += dollarAfter[0].length;
      }
    }

    // "10\u00B2", "1\uFF10", "10x": not a clean number. A known unit glued on ("10USDC") is fine (audit SEC-03).
    if (!magnitudeMultiplier && !dollarSuffix && AFTER_NUM_BAD.test(text.slice(end)) && !(num !== '0' && gluedUnit(text.slice(end)))) continue;
    if (!free(start, end)) continue;
    if (signed(start)) flags.add('AMBIGUOUS_NUMBER');
    let decimal = parseDecimal(num, opts.locale);
    if (decimal === null) {
      flags.add('AMBIGUOUS_NUMBER');
      continue;
    }
    if (magnitudeMultiplier) {
      const expanded = sciToDecimal(decimal, exp);
      if (expanded === null) {
        flags.add('AMBIGUOUS_NUMBER');
        continue;
      }
      decimal = expanded;
      flags.add('MAGNITUDE_MULTIPLIER_EXPANDED');
    }

    let unit: string | undefined = prefix || dollarSuffix ? 'USD' : undefined;
    let suggested: string[] | undefined;
    let mixedCurrency = false;

    const u = unitAfter(text.slice(end));
    if (u === 'AMBIGUOUS') {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: text.slice(start, end) });
      continue;
    }
    if (u && free(end, end + u.length)) {
      if (prefix || dollarSuffix) {
        flags.add('MIXED_CURRENCY_NOTATION');
        mixedCurrency = true;
        unit = 'USD';
        end += u.length;
      } else {
        unit = u.unit;
        suggested = u.suggested;
        end += u.length;
        if (u.exp) {
          const scaled = sciToDecimal(decimal, u.exp);
          if (scaled === null) {
            flags.add('AMBIGUOUS_NUMBER');
            continue;
          }
          decimal = scaled;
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
    if (suggested) flags.add('TYPO_TOKEN_UNIT');
    claim({
      start,
      end,
      text: id,
      handle: {
        ...amountHandle(id, raw, decimal, unit, suggested, {
          magnitude_multiplier: magnitudeMultiplier,
          mixed_currency: mixedCurrency,
        }),
        ...pastedAmount(raw),
      },
    });
  }

  // 5c. Amounts in words ("one ETH", "two hundred fifty USDC", "one milli ether"). Only with a known token (or a near miss
  //     of one) right after, so "no one", "send one to Bob", "one second" and "IN TWO PARTS" (not a ticker) stay text for
  //     the command check to read. Words that are not one clear number are asked about.
  for (const m of text.matchAll(NUMBER_WORDS_RE)) {
    const start = m.index;
    let end = start + m[0].length;
    if (!free(start, end)) continue;
    const u = unitAfter(text.slice(end));
    if (u === null || (u !== 'AMBIGUOUS' && !KNOWN_UNITS.has(u.unit.toLowerCase()) && !u.suggested)) continue;
    const words = parseNumberWords(m[0]);
    const decimal = u === 'AMBIGUOUS' || words === null || WORD_BEFORE_NUMBER.test(text.slice(0, start)) ? null : sciToDecimal(words, u.exp ?? 0);
    if (u === 'AMBIGUOUS' || decimal === null || !free(end, end + u.length)) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: m[0] });
      continue;
    }
    if (signed(start)) flags.add('AMBIGUOUS_NUMBER');
    end += u.length;
    const raw = text.slice(start, end).trim();
    if (raw.length > MAX_AMOUNT_RAW) {
      flags.add('AMBIGUOUS_NUMBER');
      claim({ start, end, text: text.slice(start, end) });
      continue;
    }
    const id = opts.allocator.next('amt');
    if (u.suggested) flags.add('TYPO_TOKEN_UNIT');
    claim({ start, end, text: id, handle: { ...amountHandle(id, raw, decimal, u.unit, u.suggested), ...pastedAmount(raw) } });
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
  return { text: applyReplacements(text, ordered), handles, flags };
}
