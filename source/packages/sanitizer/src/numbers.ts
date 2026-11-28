/**
 * The one ASCII number parser for chat ([1a]) and documents ([1c]) (audit BUG-01: the two layers used to
 * disagree on "1.234", "1,234" and "1.234,56"). Forms valid only one way are evidence for a locale; forms
 * valid both ways ("1.234", "1,234") are resolved by evidence or a locale hint, or reported as ambiguous.
 */

export type Locale = 'US' | 'EU';

export type ParsedNumber =
  | { kind: 'ok'; decimal: string; evidence?: Locale }
  | { kind: 'ambiguous'; us: string; eu: string }
  | { kind: 'invalid' };

const stripGroups = (s: string, sep: string) => s.split(sep).join('');

/** Parse an ASCII number string (spaces between digit groups allowed; documents only, see handles.ts). */
export function parseNumber(raw: string): ParsedNumber {
  const s = raw.replace(/\.{2,}/g, '.').replace(/[ \u00A0\u202F](?=\d{3}(?:\D|$))/g, '');
  if (/^\d+$/.test(s)) return { kind: 'ok', decimal: s };
  if (/^\.\d+$/.test(s)) return { kind: 'ok', decimal: `0${s}`, evidence: 'US' };

  // Exactly one separator kind.
  if (/^\d+\.\d+$/.test(s)) {
    if (/^[1-9]\d{0,2}\.\d{3}$/.test(s)) return { kind: 'ambiguous', us: s, eu: s.replace('.', '') };
    return { kind: 'ok', decimal: s, evidence: 'US' };
  }
  if (/^\d+,\d+$/.test(s)) {
    if (/^[1-9]\d{0,2},\d{3}$/.test(s)) return { kind: 'ambiguous', us: s.replace(',', ''), eu: s.replace(',', '.') };
    return { kind: 'ok', decimal: s.replace(',', '.'), evidence: 'EU' };
  }
  // Grouped forms below need a leading group that does not start with 0, as the two-way forms above do. Nobody groups
  // thousands after a leading zero, so "0.000,5" is not EU 0.5: read the other way it is a mistyped 0.0005, a factor of
  // 1000 apart. Such a form is invalid here, which the chat sanitiser flags AMBIGUOUS_NUMBER and asks about.
  // Repeated thousands separators, no decimals.
  if (/^[1-9]\d{0,2}(,\d{3}){2,}$/.test(s) || /^[1-9]\d?(,\d{2})+,\d{3}$/.test(s)) return { kind: 'ok', decimal: stripGroups(s, ','), evidence: 'US' };
  if (/^[1-9]\d{0,2}(\.\d{3}){2,}$/.test(s)) return { kind: 'ok', decimal: stripGroups(s, '.'), evidence: 'EU' };
  // Both separators: the last one is the decimal point.
  if (/^[1-9]\d{0,2}(,\d{3})+\.\d+$/.test(s) || /^[1-9]\d?(,\d{2})+,\d{3}\.\d+$/.test(s))
    return { kind: 'ok', decimal: stripGroups(s, ','), evidence: 'US' };
  if (/^[1-9]\d{0,2}(\.\d{3})+,\d+$/.test(s)) return { kind: 'ok', decimal: stripGroups(s, '.').replace(',', '.'), evidence: 'EU' };
  return { kind: 'invalid' };
}

/** The decimal string, or null if the form is invalid or ambiguous with no (matching) locale hint. */
export function parseDecimalWith(raw: string, locale?: Locale): string | null {
  const p = parseNumber(raw);
  if (p.kind === 'ok') return p.decimal;
  if (p.kind === 'ambiguous' && locale) return locale === 'US' ? p.us : p.eu;
  return null;
}
