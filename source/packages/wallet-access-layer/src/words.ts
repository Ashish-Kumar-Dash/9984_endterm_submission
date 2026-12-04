/**
 * Deterministic number-word parser for corroborating `kind: 'literal'` slots (§5.3 / §5.5)
 * and verifying user-provided values in cross-turn drift checks.
 */
export const WORD_NUMBERS: Record<string, number> = {
  zero: 0,
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  hundred: 100,
  thousand: 1000,
  half: 0.5,
  quarter: 0.25,
  couple: 2,
  few: 3,
  dozen: 12,
  uno: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  diez: 10,
  cien: 100,
  un: 1,
  deux: 2,
  trois: 3,
  quatre: 4,
  cinq: 5,
  dix: 10,
  cent: 100,
  ein: 1,
  eins: 1,
  zwei: 2,
  drei: 3,
  vier: 4,
  funf: 5,
  fünf: 5,
  zehn: 10,
  hundert: 100,
  point: 0,
  dot: 0,
};

export const UNIT_WORDS = new Set(['zero', 'a', 'an', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'un', 'deux', 'trois', 'quatre', 'cinq', 'ein', 'eins', 'zwei', 'drei', 'vier', 'funf', 'fünf', 'couple', 'few']);
export const TEEN_WORDS = new Set(['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'dozen', 'diez', 'dix', 'zehn']);
export const TENS_WORDS = new Set(['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']);

export const WORD_DIGITS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  oh: 0,
};

/**
 * Deterministic number-word parser for corroborating `kind: 'literal'` slots (§5.3 / §5.5).
 * Enforces valid number-word grammar so invalid sequences like "twenty thirty" are rejected.
 * Supports "point" / "dot" decimals digit-by-digit ("one point five" -> 1.5).
 */
export function parseWordsToNumber(words: string): number | null {
  const tokens = words
    .toLowerCase()
    .replace(/\band\b/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean);

  if (tokens.length === 0) return null;

  // Decimal point / dot handling (digit-by-digit after point)
  const pointIdx = tokens.findIndex((t) => t === 'point' || t === 'dot');
  if (pointIdx !== -1) {
    const intTokens = tokens.slice(0, pointIdx);
    const fracTokens = tokens.slice(pointIdx + 1);
    if (fracTokens.length === 0) return null;

    let intVal = 0;
    if (intTokens.length > 0) {
      const parsedInt = parseWordsToNumber(intTokens.join(' '));
      if (parsedInt === null) return null;
      intVal = parsedInt;
    }

    let fracStr = '';
    for (const ft of fracTokens) {
      const d = WORD_DIGITS[ft];
      if (d === undefined) return null;
      fracStr += String(d);
    }
    return Number(`${intVal}.${fracStr}`);
  }

  if (tokens.length === 1 && WORD_NUMBERS[tokens[0]!] !== undefined) {
    return WORD_NUMBERS[tokens[0]!]!;
  }

  let total = 0;
  let current = 0;
  let lastCategory: 'NONE' | 'UNIT' | 'TEEN' | 'TENS' | 'SCALE' | 'FRAC' = 'NONE';

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const nextTok = tokens[i + 1];
    if ((tok === 'a' || tok === 'an') && (nextTok === 'half' || nextTok === 'quarter')) {
      continue;
    }
    const val = WORD_NUMBERS[tok];
    if (val === undefined) return null;

    if (tok === 'hundred' || tok === 'cien' || tok === 'cent' || tok === 'hundert') {
      if (lastCategory === 'SCALE' || lastCategory === 'FRAC') return null;
      current = (current === 0 ? 1 : current) * 100;
      lastCategory = 'SCALE';
    } else if (tok === 'thousand') {
      if (lastCategory === 'FRAC') return null;
      total += (current === 0 ? 1 : current) * 1000;
      current = 0;
      lastCategory = 'SCALE';
    } else if (val < 1 && val > 0) {
      if (lastCategory === 'FRAC') return null;
      current += val;
      lastCategory = 'FRAC';
    } else if (TENS_WORDS.has(tok)) {
      if (lastCategory === 'TENS' || lastCategory === 'TEEN' || lastCategory === 'UNIT') return null;
      current += val;
      lastCategory = 'TENS';
    } else if (TEEN_WORDS.has(tok)) {
      if (lastCategory === 'TENS' || lastCategory === 'TEEN' || lastCategory === 'UNIT') return null;
      current += val;
      lastCategory = 'TEEN';
    } else if (UNIT_WORDS.has(tok)) {
      if (lastCategory === 'UNIT' || lastCategory === 'TEEN') return null;
      current += val;
      lastCategory = 'UNIT';
    } else {
      current += val;
    }
  }
  return total + current;
}


/** Words that can sit inside one number phrase without being a number themselves ("one hundred and five", "one point five"). */
const PHRASE_JOINERS = new Set(['and', 'point', 'dot']);

/**
 * Every number written in words in `text`, as maximal runs ("one hundred and five" is one phrase), with its value.
 * "a" and "an" are left out: they are numbers only inside a phrase ("a hundred"), and in almost every sentence otherwise.
 * `after` is the word following the phrase, so a caller can tell "two weeks" from "two USDC".
 */
export function numberWordPhrases(text: string): { raw: string; value: number; after: string | undefined }[] {
  const words = [...text.toLowerCase().matchAll(/\p{L}+/gu)].map((m) => m[0]);
  const isNumber = (w: string | undefined) => w !== undefined && w !== 'a' && w !== 'an' && WORD_NUMBERS[w] !== undefined && !PHRASE_JOINERS.has(w);
  const found: { raw: string; value: number; after: string | undefined }[] = [];
  for (let i = 0; i < words.length; i++) {
    if (!isNumber(words[i])) continue;
    let end = i + 1;
    while (end < words.length && (isNumber(words[end]) || (PHRASE_JOINERS.has(words[end]!) && isNumber(words[end + 1])))) end += end < words.length && PHRASE_JOINERS.has(words[end]!) ? 2 : 1;
    const raw = words.slice(i, end).join(' ');
    // A run the grammar rejects ("five five") still names numbers: keep each word, so none is lost.
    const value = parseWordsToNumber(raw);
    if (value !== null) found.push({ raw, value, after: words[end] });
    else for (const w of words.slice(i, end)) if (isNumber(w)) found.push({ raw: w, value: WORD_NUMBERS[w]!, after: undefined });
    i = end - 1;
  }
  return found;
}
