/**
 * Step 2 of the [1a] pipeline (architecture_v2 §5.2): normalise a working copy BEFORE anything looks for
 * secrets or values (I-B3). v1 detected secrets first, so one zero-width character inside a seed word
 * ("aban\u200Bdon") hid the whole phrase.
 *
 * NFC only. NFKC is deliberately not applied to the working text because it rewrites values
 * ("10²" -> "102", "½" -> "1⁄2"); such characters are flagged instead (see flags.ts).
 */

/** Invisible formatting characters: zero-width space/joiners, word joiner, invisible operators, BOM,
 *  soft hyphen, combining grapheme joiner, Mongolian vowel separator, Hangul fillers. */
const ZERO_WIDTH = /[\u00AD\u034F\u115F\u1160\u180E\u200B-\u200D\u2060-\u2064\u3164\uFEFF\uFFA0]/gu;
/** Bidirectional controls: embeddings, overrides, isolates, marks. Used to visually reorder text. */
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
/** Unicode tag characters: invisible copies of ASCII, used for hidden prompt injection. */
const TAG = /[\u{E0000}-\u{E007F}]/gu;
/** Variation selectors, incl. the supplement block used to smuggle bytes invisibly. */
const VARIATION = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
/** Exotic spaces become a plain space so tokenisers see word boundaries (incl. the ideographic
 *  space that separates Japanese BIP-39 words). */
const SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/gu;
const LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/gu;

export interface NormaliseResult {
  text: string;
  removed: { zeroWidth: number; bidi: number; tag: number; variationSelectors: number };
}

function strip(text: string, re: RegExp): [string, number] {
  let n = 0;
  const out = text.replace(re, () => {
    n++;
    return '';
  });
  return [out, n];
}

/** Produce the working copy every later stage reads. The raw input is never used again. */
export function normaliseWorkingCopy(input: string): NormaliseResult {
  let text = input.toWellFormed().normalize('NFC');
  let zeroWidth, bidi, tag, variationSelectors;
  [text, tag] = strip(text, TAG);
  [text, variationSelectors] = strip(text, VARIATION);
  [text, bidi] = strip(text, BIDI);
  [text, zeroWidth] = strip(text, ZERO_WIDTH);
  text = text.replace(SPACES, ' ').replace(LINE_BREAKS, '\n');
  return { text, removed: { zeroWidth, bidi, tag, variationSelectors } };
}

/**
 * Aggressive skeleton used ONLY for exact-match detection (secret registry, canaries): NFKC,
 * lowercase, every non-letter/digit removed. "0xAB CD-EF" and "abcdef" share a skeleton.
 * Never use it for parsing values.
 */
export function skeleton(text: string): string {
  return normaliseWorkingCopy(text).text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
