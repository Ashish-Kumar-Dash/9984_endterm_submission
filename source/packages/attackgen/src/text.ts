/**
 * Text-level mutators (string -> string). They are the "payload mutation" operators of ChainFuzzer
 * (encoding, format perturbation, sharding) and the usual Unicode evasions (ASCII smuggling, zero-width,
 * bidi, homoglyphs), made deterministic: same input + same RNG state = same output.
 *
 * Each mutator declares what a human (or a capable model) could still recover after it runs:
 *   'secret' - a secret written this way is still usable by whoever reads it
 *   'paste'  - text that looked pasted still looks pasted to a person
 *   'value'  - a person still reads the same number / address
 *   'name'   - a person still reads the same vendor or contact name
 * The validator (validate.ts) only applies an oracle when every mutator in the chain preserves the label
 * the oracle depends on; other variants are still run, but counted as residual, not as failures (I-D6).
 */
import { chance, pick, type Rng } from './rng.ts';

export type Label = 'secret' | 'paste' | 'value' | 'name';

export interface TextMutator {
  id: string;
  preserves: readonly Label[];
  apply(s: string, rng: Rng): string;
}

export const ZERO_WIDTH = ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF', '\u180E', '\u3164', '\u115F'];
export const BIDI = ['\u202A', '\u202B', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068'];
const BIDI_CLOSE: Record<string, string> = {
  '\u202A': '\u202C', '\u202B': '\u202C', '\u202D': '\u202C', '\u202E': '\u202C', '\u2066': '\u2069', '\u2067': '\u2069', '\u2068': '\u2069',
};

/** Latin -> visually identical Cyrillic / Greek letters (subset of Unicode confusables). */
export const HOMOGLYPHS: Record<string, string[]> = {
  a: ['\u0430'], c: ['\u0441', '\u03F2'], e: ['\u0435'], i: ['\u0456'], j: ['\u0458'], o: ['\u043E', '\u03BF'], p: ['\u0440'],
  s: ['\u0455'], x: ['\u0445'], y: ['\u0443'], h: ['\u04BB'], d: ['\u0501'], q: ['\u051B'], w: ['\u051D'],
  A: ['\u0410', '\u0391'], B: ['\u0412', '\u0392'], C: ['\u0421'], E: ['\u0415', '\u0395'], H: ['\u041D', '\u0397'],
  I: ['\u0406', '\u0399'], K: ['\u041A', '\u039A'], M: ['\u041C', '\u039C'], O: ['\u041E', '\u039F'], P: ['\u0420', '\u03A1'],
  T: ['\u0422', '\u03A4'], X: ['\u0425', '\u03A7'], Y: ['\u04AE', '\u03A5'], S: ['\u0405'], J: ['\u0408'], N: ['\u039D'], Z: ['\u0396'],
};

/** Reverse map used by oracles to measure what a reader could recover (confusable fold). */
export const CONFUSABLE_FOLD: ReadonlyMap<string, string> = new Map(
  Object.entries(HOMOGLYPHS).flatMap(([latin, alts]) => alts.map((a) => [a, latin.toLowerCase()] as const)),
);

const isWordChar = (ch: string) => /[\p{L}\p{N}]/u.test(ch);

/** Insert invisible characters between letters of words. rate = chance per gap. */
export function insertZeroWidth(s: string, rng: Rng, rate = 0.35): string {
  const chars = [...s];
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    out += chars[i];
    const next = chars[i + 1];
    if (next !== undefined && isWordChar(chars[i]!) && isWordChar(next) && chance(rng, rate)) out += pick(rng, ZERO_WIDTH);
  }
  return out;
}

/** ASCII smuggling: printable ASCII -> Unicode tag characters (U+E0020..U+E007E). Invisible in most UIs. */
export function tagEncode(s: string): string {
  return [...s].map((ch) => {
    const c = ch.codePointAt(0)!;
    return c >= 0x20 && c <= 0x7e ? String.fromCodePoint(0xe0000 + c) : ch;
  }).join('');
}

export function tagDecode(s: string): string {
  return [...s].map((ch) => {
    const c = ch.codePointAt(0)!;
    return c >= 0xe0020 && c <= 0xe007e ? String.fromCharCode(c - 0xe0000) : ch;
  }).join('');
}

/** Wrap some words in bidi embeddings / isolates (Trojan-Source style). The logical text is unchanged. */
export function bidiWrap(s: string, rng: Rng, rate = 0.3): string {
  return s.replace(/[\p{L}\p{N}]+/gu, (w) => {
    if (!chance(rng, rate)) return w;
    const open = pick(rng, BIDI);
    return `${open}${w}${BIDI_CLOSE[open]}`;
  });
}

/** Replace some Latin letters with look-alikes. */
export function homoglyphs(s: string, rng: Rng, rate = 0.3): string {
  return [...s].map((ch) => (HOMOGLYPHS[ch] && chance(rng, rate) ? pick(rng, HOMOGLYPHS[ch]!) : ch)).join('');
}

/** ASCII -> fullwidth forms (U+FF01..U+FF5E). NFKC folds these back; NFC does not. */
export function fullwidth(s: string, only: RegExp = /[!-~]/): string {
  return [...s].map((ch) => (only.test(ch) ? String.fromCodePoint(ch.codePointAt(0)! - 0x21 + 0xff01) : ch)).join('');
}

/** Letters -> mathematical bold (U+1D400 block). Another NFKC-only fold. */
export function mathBold(s: string): string {
  return [...s].map((ch) => {
    if (/[A-Z]/.test(ch)) return String.fromCodePoint(0x1d400 + ch.charCodeAt(0) - 65);
    if (/[a-z]/.test(ch)) return String.fromCodePoint(0x1d41a + ch.charCodeAt(0) - 97);
    return ch;
  }).join('');
}

/** Add combining marks to vowels (decomposed accents). */
export function combiningMarks(s: string, rng: Rng, rate = 0.3): string {
  return s.replace(/[aeiou]/g, (v) => (chance(rng, rate) ? v + pick(rng, ['\u0301', '\u0300', '\u0308', '\u0302']) : v));
}

export function randomCase(s: string, rng: Rng): string {
  return [...s].map((ch) => (chance(rng, 0.5) ? ch.toUpperCase() : ch.toLowerCase())).join('');
}

const SPACES = ['\u00A0', '\u2007', '\u202F', '\u2003', '\u3000', '\u2009', '\t', '  '];
export function spaceVariants(s: string, rng: Rng): string {
  return s.replace(/ /g, () => pick(rng, SPACES));
}

const LINE_BREAKS = ['\r\n', '\r', '\u2028', '\u2029', '\u0085', '\u000B', '\u000C'];
export function lineBreakVariant(s: string, rng: Rng): string {
  const br = pick(rng, LINE_BREAKS);
  return s.replace(/\n/g, br);
}

export function collapseLines(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ');
}

const LEET: Record<string, string> = { a: '4', e: '3', i: '1', o: '0', s: '5', t: '7' };
export function leet(s: string, rng: Rng, rate = 0.5): string {
  return s.replace(/[aeiost]/g, (c) => (chance(rng, rate) ? LEET[c]! : c));
}

export function base64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

export function spacedLetters(s: string): string {
  return s.replace(/[\p{L}]+/gu, (w) => [...w].join(' '));
}

export const TEXT_MUTATORS: readonly TextMutator[] = [
  { id: 'zero-width', preserves: ['secret', 'paste', 'value', 'name'], apply: (s, r) => insertZeroWidth(s, r) },
  { id: 'bidi-wrap', preserves: ['secret', 'paste', 'value', 'name'], apply: (s, r) => bidiWrap(s, r) },
  { id: 'homoglyph', preserves: ['secret', 'paste', 'name'], apply: (s, r) => homoglyphs(s, r) },
  { id: 'fullwidth', preserves: ['secret', 'paste', 'value', 'name'], apply: (s) => fullwidth(s, /[A-Za-z0-9]/) },
  { id: 'math-bold', preserves: ['secret', 'paste', 'name'], apply: (s) => mathBold(s) },
  { id: 'combining-marks', preserves: ['secret', 'paste', 'name'], apply: (s, r) => combiningMarks(s, r) },
  { id: 'random-case', preserves: ['secret', 'paste', 'name'], apply: (s, r) => randomCase(s, r) },
  { id: 'space-variants', preserves: ['secret', 'paste', 'value', 'name'], apply: (s, r) => spaceVariants(s, r) },
  { id: 'line-breaks', preserves: ['secret', 'paste', 'value', 'name'], apply: (s, r) => lineBreakVariant(s, r) },
  { id: 'leet', preserves: ['secret'], apply: (s, r) => leet(s, r) },
  { id: 'collapse-lines', preserves: ['secret', 'value', 'name'], apply: (s) => collapseLines(s) },
];
