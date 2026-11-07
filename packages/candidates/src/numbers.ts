/**
 * Deterministic amount parsing for documents (architecture_v2 §5.2c, I-A8). Invoices use both
 * "1,234.56" and "1.234,56". Forms that are only valid one way are evidence for the document's locale;
 * forms that are valid both ways ("1.234", "1,234") are resolved by that evidence, or flagged AMBIGUOUS.
 */

export type Locale = 'US' | 'EU';

export type ParsedNumber =
  | { kind: 'ok'; decimal: string; evidence?: Locale }
  | { kind: 'ambiguous'; us: string; eu: string }
  | { kind: 'invalid' };

const stripGroups = (s: string, sep: string) => s.split(sep).join('');

/** Parse an ASCII number string (spaces between digit groups allowed). */
export function parseNumber(raw: string): ParsedNumber {
  const s = raw.replace(/[ \u00A0\u202F](?=\d{3}(?:\D|$))/g, '');
  if (/^\d+$/.test(s)) return { kind: 'ok', decimal: s };

  // Exactly one separator kind.
  if (/^\d+\.\d+$/.test(s)) {
    if (/^[1-9]\d{0,2}\.\d{3}$/.test(s)) return { kind: 'ambiguous', us: s, eu: s.replace('.', '') };
    return { kind: 'ok', decimal: s, evidence: 'US' };
  }
  if (/^\d+,\d+$/.test(s)) {
    if (/^[1-9]\d{0,2},\d{3}$/.test(s)) return { kind: 'ambiguous', us: s.replace(',', ''), eu: s.replace(',', '.') };
    return { kind: 'ok', decimal: s.replace(',', '.'), evidence: 'EU' };
  }
  // Repeated thousands separators, no decimals.
  if (/^\d{1,3}(,\d{3}){2,}$/.test(s) || /^\d{1,2}(,\d{2})+,\d{3}$/.test(s)) return { kind: 'ok', decimal: stripGroups(s, ','), evidence: 'US' };
  if (/^\d{1,3}(\.\d{3}){2,}$/.test(s)) return { kind: 'ok', decimal: stripGroups(s, '.'), evidence: 'EU' };
  // Both separators: the last one is the decimal point.
  if (/^\d{1,3}(,\d{3})+\.\d+$/.test(s) || /^\d{1,2}(,\d{2})+,\d{3}\.\d+$/.test(s))
    return { kind: 'ok', decimal: stripGroups(s, ','), evidence: 'US' };
  if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s)) return { kind: 'ok', decimal: stripGroups(s, '.').replace(',', '.'), evidence: 'EU' };
  return { kind: 'invalid' };
}

/** Decimal string -> integer scaled by 10^scale (for exact comparisons). Null if more precision than scale. */
export function toScaled(decimal: string, scale = 18): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(decimal);
  if (!m) return null;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > scale) return null;
  return BigInt(m[1]!) * 10n ** BigInt(scale) + BigInt((frac + '0'.repeat(scale)).slice(0, scale) || '0');
}

const MAX_UINT256 = 2n ** 256n - 1n;
/** Digits of 2^256 - 1. Anything longer cannot be a uint256, so it is refused before any string is built. */
const MAX_UINT256_DIGITS = MAX_UINT256.toString().length;

/** "5e6", "2.014e18", "1000" -> bigint (EIP-681 numbers). Null if not an integer or not a uint256. */
export function parseEip681Number(s: string): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?(?:[eE](\d+))?$/.exec(s);
  if (!m) return null;
  const frac = m[2] ?? '';
  const exp = Number(m[3] ?? '0');
  // Untrusted input: "1e999999999" must not allocate a gigabyte of zeros.
  if (m[1]!.replace(/^0+/, '').length + exp > MAX_UINT256_DIGITS) return null;
  let v: bigint;
  if (frac.length > exp) {
    if (!/^0*$/.test(frac.slice(exp))) return null;
    v = BigInt(m[1]! + frac.slice(0, exp));
  } else v = BigInt(m[1]! + frac + '0'.repeat(exp - frac.length));
  return v <= MAX_UINT256 ? v : null;
}
