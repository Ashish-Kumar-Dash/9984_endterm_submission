/**
 * Unicode normalization and confusable folding for the wallet access layer.
 * Step 2 of the [1a] pipeline (architecture_v2 §5.2) and Oracle G10 post-checks (§5.5b).
 */

const ZERO_WIDTH = /[\u00AD\u034F\u115F\u1160\u180E\u200B-\u200D\u2060-\u2064\u3164\uFEFF\uFFA0]/gu;
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const TAG = /[\u{E0000}-\u{E007F}]/gu;
const VARIATION = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/gu;
const LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085\u000B\u000C]/gu;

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
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'gu');

export function foldConfusables(text: string): string {
  return text.replace(CONFUSABLE_RE, (ch) => CONFUSABLES[ch] ?? ch);
}

/**
 * Lowercase, invisibles and bidi removed, look-alikes folded to Latin, accents dropped.
 * Essential for Oracle G10 reassurance and string checks.
 */
export function foldForCheck(s: string): string {
  return foldConfusables(normaliseWorkingCopy(s).text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

