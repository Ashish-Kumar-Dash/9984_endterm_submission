/**
 * Step 2 of the [1a] pipeline (architecture_v2 §5.2): normalise a working copy BEFORE anything looks for
 * secrets or values (I-B3). v1 detected secrets first, so one zero-width character inside a seed word
 * ("aban\u200Bdon") hid the whole phrase.
 *
 * NFC only. NFKC is deliberately not applied to the working text because it rewrites values
 * ("10\u00B2" -> "102", "\u00BD" -> "1⁄2"); such characters are flagged instead (see flags.ts).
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
/** Every line-break form becomes "\n", incl. vertical tab and form feed (a pasted email split by VT is still lines). */
const LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085\u000B\u000C]/gu;

export interface NormaliseResult {
  text: string;
  removed: { zeroWidth: number; bidi: number; tag: number; variationSelectors: number; overrides: number };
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
  const overrides = (text.match(/[\u202D\u202E]/gu) ?? []).length;
  [text, bidi] = strip(text, BIDI);
  [text, zeroWidth] = strip(text, ZERO_WIDTH);
  text = text.replace(SPACES, ' ').replace(LINE_BREAKS, '\n');
  return { text, removed: { zeroWidth, bidi, tag, variationSelectors, overrides } };
}

/**
 * Aggressive skeleton used ONLY for exact-match detection (secret registry, canaries): NFKC,
 * lowercase, every non-letter/digit removed. "0xAB CD-EF" and "abcdef" share a skeleton.
 * Never use it for parsing values.
 */
export function skeleton(text: string): string {
  return normaliseWorkingCopy(text).text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Look-alike letters (Cyrillic, Greek, Armenian, Cherokee subsets of Unicode confusables.txt) -> Latin.
 * Detectors only: secret words, paste markers and vendor names are matched on folded text so that
 * "\u0430bandon" (Cyrillic a) or "Fr\u043Em:" (Cyrillic o) cannot slip past them. Never used for values.
 */
const CONFUSABLES: Record<string, string> = {
  '\u0430': 'a', '\u0410': 'A', '\u0391': 'A', '\u0412': 'B', '\u0392': 'B', '\u0441': 'c', '\u03F2': 'c', '\u0421': 'C', '\u03F9': 'C',
  '\u0501': 'd', '\u0435': 'e', '\u0415': 'E', '\u0395': 'E', '\u04BB': 'h', '\u041D': 'H', '\u0397': 'H', '\u0456': 'i', '\u0406': 'I',
  '\u0399': 'I', '\u04C0': 'I', '\u0458': 'j', '\u0408': 'J', '\u041A': 'K', '\u039A': 'K', '\u041C': 'M', '\u039C': 'M', '\u039D': 'N',
  '\u043E': 'o', '\u03BF': 'o', '\u041E': 'O', '\u039F': 'O', '\u0440': 'p', '\u03C1': 'p', '\u0420': 'P', '\u03A1': 'P', '\u051B': 'q',
  '\u0455': 's', '\u0405': 'S', '\u0422': 'T', '\u03A4': 'T', '\u0445': 'x', '\u0425': 'X', '\u03A7': 'X', '\u0443': 'y', '\u04AE': 'Y',
  '\u03A5': 'Y', '\u051D': 'w', '\u0396': 'Z', '\u0261': 'g', '\u0251': 'a', '\u03B9': 'i', '\u03BD': 'v', '\u0475': 'v', '\u0474': 'V',
  '\u13A0': 'D', '\u13A1': 'R', '\u13A2': 'T', '\u13AA': 'G', '\u13B3': 'W', '\u13BB': 'H', '\u13C0': 'G', '\u13C2': 'h', '\u13DE': 'L',
  '\u0578': 'n', '\u057D': 'u', '\u0585': 'o', '\u0570': 'h', '\u0566': 'q',
};
// The same letters with a mark composed in: Cyrillic a with diaeresis (U+04D3) is U+0430 + U+0308. NFC builds them
// from a look-alike and a combining mark, so the table alone missed them (attackgen: a known key whose first digit was
// U+0430 + two marks reached the planner). Each maps to the base letter's Latin counterpart, one UTF-16 unit for one.
for (let cp = 0x80; cp <= 0xffff; cp++) {
  const c = String.fromCharCode(cp);
  const base = c.normalize('NFD')[0]!;
  if (base !== c && CONFUSABLES[base] && !CONFUSABLES[c]) CONFUSABLES[c] = CONFUSABLES[base];
}
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'gu');

/** Replace look-alike letters with their Latin counterparts (same length: every mapping is 1:1 in UTF-16). */
export function foldConfusables(text: string): string {
  return text.replace(CONFUSABLE_RE, (ch) => CONFUSABLES[ch] ?? ch);
}

/** Fullwidth hex digits/letters and "x" -> ASCII, same length. For secret detection only ("0x\uFF41\uFF43..." is still a key). */
export function asciiHexView(text: string): string {
  return text.replace(/[\uFF10-\uFF19\uFF21-\uFF26\uFF41-\uFF46\uFF38\uFF58]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

export interface MappedView {
  /** Text with every character that reads as one hex digit (or "x") replaced by that ASCII character. */
  view: string;
  /** map[i] = offset in the original text of view[i]; map[view.length] = original length. */
  map: number[];
}

/**
 * The text as a hex reader sees it: fullwidth, mathematical (bold, italic, monospace...) and look-alike
 * letters and digits become ASCII, with an offset map back to the original so findings keep exact spans.
 * Mathematical letters are outside the BMP, so this view can be shorter than the text (asciiHexView cannot
 * handle them). For secret detection only.
 */
export function hexReadingView(text: string): MappedView {
  let view = '';
  const map: number[] = [];
  let i = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 0x80) {
      view += ch;
      map.push(i++);
      continue;
    }
    // Accents are dropped ("é" reads as "e"); a lone combining mark is skipped entirely. So is U+FFFD, which stands for
    // bytes that were not valid UTF-8 (damaged base64, a broken mark): the digits around it are still readable.
    const folded = ch === '�' ? '' : foldConfusables(ch).normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC');
    if (folded === '') {
      i += ch.length;
      continue;
    }
    if (folded.length === 1 && /[0-9a-fA-FxX]/.test(folded) && folded !== ch) {
      view += folded;
      map.push(i);
    } else {
      for (let k = 0; k < ch.length; k++) {
        view += ch[k];
        map.push(i + k);
      }
    }
    i += ch.length;
  }
  map.push(text.length);
  return { view, map };
}
