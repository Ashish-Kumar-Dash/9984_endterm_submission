/**
 * Step 6 of the [1a] pipeline (architecture_v2 §5.2, I-B4): flag characters that would make the model and
 * the code read a value differently. A flagged value never becomes a handle; the resolver must clarify.
 *
 *  - NON_ASCII_DIGIT: "１０" (full-width), "١٠" (Arabic-Indic). A model reads 10; an ASCII parser does not.
 *  - SUPERSCRIPT_OR_FRACTION: "10²", "½". NFKC would silently turn "10²" into "102".
 *  - LOOKALIKE_PUNCTUATION: "1․5" with U+2024 ONE DOT LEADER instead of ".".
 *  - MIXED_SCRIPT: "Аlice" with a Cyrillic А (UTS #39 "highly restrictive" profile).
 */
import type { IntakeFlag } from '@acl/interfaces';

/** Characters that look like "." or "," next to digits. Shared with handle extraction. */
export const LOOKALIKE_PUNCT = '\u2024\u2027\u00B7\uFE52\uFF0E\u3002\u066B\u066C\uFF0C\u201A';
const LOOKALIKE_RE = new RegExp(`[${LOOKALIKE_PUNCT}]`, 'u');

const SCRIPTS = [
  'Latin', 'Greek', 'Cyrillic', 'Armenian', 'Hebrew', 'Arabic', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati',
  'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Thai', 'Georgian', 'Hangul', 'Hiragana', 'Katakana', 'Han',
  'Bopomofo', 'Cherokee', 'Ethiopic',
] as const;
const SCRIPT_RES = SCRIPTS.map((s) => [s, new RegExp(`\\p{Script=${s}}`, 'u')] as const);

/** UTS #39 highly-restrictive combinations that are legitimate inside one token. */
const ALLOWED_COMBOS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['Latin', 'Han', 'Hiragana', 'Katakana']),
  new Set(['Latin', 'Han', 'Bopomofo']),
  new Set(['Latin', 'Han', 'Hangul']),
];

function scriptsOf(token: string): Set<string> {
  const found = new Set<string>();
  for (const ch of token) {
    // Script=Common/Inherited letters (e.g. the Japanese long-vowel mark "ー") belong to every script.
    if (!/\p{L}/u.test(ch) || /[\p{Script=Common}\p{Script=Inherited}]/u.test(ch)) continue;
    const hit = SCRIPT_RES.find(([, re]) => re.test(ch));
    found.add(hit ? hit[0] : 'Other');
  }
  return found;
}

export function isMixedScript(token: string): boolean {
  const s = scriptsOf(token);
  if (s.size <= 1) return false;
  return !ALLOWED_COMBOS.some((allowed) => [...s].every((x) => allowed.has(x)));
}

const NUMERIC_ISH = /[\p{Nd}\p{No}\u2044]/u;

/** Flags for one piece of (already normalised) text. */
export function valueFlags(text: string): Set<IntakeFlag> {
  const flags = new Set<IntakeFlag>();
  for (const token of text.split(/\s+/u)) {
    if (!token) continue;
    if (isMixedScript(token)) flags.add('MIXED_SCRIPT');
    if (!NUMERIC_ISH.test(token)) continue;
    for (const ch of token) {
      if (/\p{Nd}/u.test(ch) && !/[0-9]/.test(ch)) flags.add('NON_ASCII_DIGIT');
      if (/[\p{No}\u2044]/u.test(ch)) flags.add('SUPERSCRIPT_OR_FRACTION');
    }
    if (/[0-9]/.test(token) && LOOKALIKE_RE.test(token)) flags.add('LOOKALIKE_PUNCTUATION');
  }
  return flags;
}
