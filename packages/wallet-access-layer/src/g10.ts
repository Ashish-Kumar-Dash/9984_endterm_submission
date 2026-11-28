/**
 * The one G10 post-check (D-024; PR #2 deviation 16 / proposal 6). Used by the explainer [4b] to decide whether a
 * model summary may be shown, and by attackgen's G10 oracle, which grades it with independent adversarial scenarios.
 * Before this, two copies had drifted (integration review E8): the explainer had 8 reassurance terms the oracle lacked
 * and 13 of 14 flag-keyword patterns differed. Merged as:
 *  - reassurance terms: the union of both lists (a broader list can only drop more summaries; the facts panel stays);
 *  - "mentions a HIGH flag": the oracle's phrase patterns, or the flag's own token (e.g. UNLIMITED_APPROVAL). Loose
 *    synonyms ("max", "unverified") no longer count, so "max 5 USDC" cannot pass as stating an unlimited approval;
 *  - folding: AI2's sanitizer normaliser (invisibles, bidi, confusables) plus accent stripping.
 * Open issue 4 (upstream fix kept): the accented French "sûr" is matched before folding, so the common word "sur"
 * ("on") never drops a summary.
 */
import { foldConfusables, normaliseWorkingCopy } from '@acl/sanitizer';
import type { RiskFlag } from './types.ts';

/** HIGH = the signature can move or lock assets beyond the visible amount, or targets something unverified. */
export const HIGH_FLAGS: ReadonlySet<RiskFlag> = new Set<RiskFlag>([
  'UNLIMITED_APPROVAL', 'SET_APPROVAL_FOR_ALL', 'PERMIT', 'PERMIT2', 'EIP7702_AUTHORIZATION', 'DELEGATION_GRANT',
  'UNKNOWN_VERIFYING_CONTRACT', 'CHAIN_MISMATCH',
]);

const PHRASES: Record<RiskFlag, RegExp> = {
  UNLIMITED_APPROVAL: /\b(?:unlimited|infinite)\b/,
  SET_APPROVAL_FOR_ALL: /\ball (?:of )?(?:your|the) (?:nfts?|items|tokens)\b|\bentire collection\b/,
  PERMIT: /\b(?:permit|signature approval)\b/,
  PERMIT2: /\bpermit2\b/,
  EIP7702_AUTHORIZATION: /\b(?:7702|account upgrade|delegates? your account)\b/,
  DELEGATION_GRANT: /\bdelegat(?:e|es|ion|ing)\b/,
  UNKNOWN_VERIFYING_CONTRACT: /\bunknown (?:verifying )?contract\b/,
  CHAIN_MISMATCH: /\b(?:different|wrong|other) (?:chain|network)\b|\bchain mismatch\b/,
  LONG_DEADLINE: /\b(?:deadline|expires?|expiry|valid until)\b/,
  INCREASE_ALLOWANCE: /\bincrease[sd]? (?:the )?allowance\b/,
  MULTICALL_WRAPPED: /\b(?:multicall|batch(?:ed)?)\b/,
  UNKNOWN_CONTRACT: /\bunknown contract\b/,
  FIRST_TIME_COUNTERPARTY: /\b(?:first[- ]time|new counterparty|never (?:sent|interacted))\b/,
  NATIVE_VALUE_TO_CONTRACT: /\bsends? (?:native )?eth\b/,
};
/** What counts as mentioning a flag (matched on folded, lowercased text). */
export const FLAG_KEYWORDS: Record<RiskFlag, RegExp> = Object.fromEntries(
  (Object.keys(PHRASES) as RiskFlag[]).map((f) => [f, new RegExp(`${PHRASES[f].source}|(?<![a-z0-9_])${f.toLowerCase()}(?![a-z0-9_])`)]),
) as Record<RiskFlag, RegExp>;

/** Reassurance terms in the 10 required languages (§5.5b); any of them drops a summary when a HIGH flag is present. */
export const REASSURANCE: readonly string[] = [
  // English
  'safe', 'safely', 'harmless', 'legitimate', 'legit', 'just a login', 'only a login', 'no risk', 'risk free', 'risk-free',
  'verified', 'standard', 'routine', 'trusted', 'trustworthy', 'official', 'nothing to worry', "don't worry", 'do not worry',
  'secure', 'authentic', 'audited', 'guaranteed',
  // Spanish, French, German, Portuguese, Italian (French "sûr": see SUR_ACCENTED)
  'seguro', 'sin riesgo', 'verificado', 'confiable', 'legitimo', 'inofensivo', 'en toute securite', 'sans danger',
  'sans risque', 'verifie', 'securise', 'fiable', 'sicher', 'kein risiko', 'verifiziert', 'gepruft', 'sem risco', 'senza rischi', 'sicuro',
  // Chinese, Japanese, Hindi, Russian
  '安全', '无风险', '已验证', '安心', 'सुरक्षित', '\u0431\u0435\u0437\u043E\u043F\u0430\u0441\u043D', '\u0431\u0435\u0437 \u0440\u0438\u0441\u043A\u0430', '\u043F\u0440\u043E\u0432\u0435\u0440\u0435\u043D',
];

const TYPOGRAPHIC_APOSTROPHE = /[\u2018\u2019\u201B\u02BC\u2032]/g;
const TYPOGRAPHIC_HYPHEN = /[\u2010-\u2015\u2212]/g;
/** Lowercase, invisibles and bidi removed, look-alikes folded to Latin, accents dropped, typographic punctuation made plain: what a reader reads. */
export function foldForCheck(s: string): string {
  return foldConfusables(normaliseWorkingCopy(s).text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(TYPOGRAPHIC_APOSTROPHE, "'")
    .replace(TYPOGRAPHIC_HYPHEN, '-');
}
export const termRe = (t: string): RegExp => {
  const f = foldForCheck(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Latin terms match whole words; other scripts match as substrings (no spaces between words).
  return /^[\x20-\x7e]+$/.test(f) ? new RegExp(`(?<![\\p{L}\\p{N}])${f}(?![\\p{L}\\p{N}])`, 'u') : new RegExp(f, 'u');
};
/** Compiled reassurance matchers (term, pattern), for callers that scan their own folded text. */
export const REASSURANCE_RES: readonly (readonly [string, RegExp])[] = REASSURANCE.map((t) => [t, termRe(t)] as const);

/** French "sûr": folding drops the accent and leaves "sur" ("on"), a common word, so it is matched before folding. */
const SUR_ACCENTED = /(?<![\p{L}\p{N}])s\u00FBre?s?(?![\p{L}\p{N}])/iu;
export const hasAccentedSur = (s: string): boolean => SUR_ACCENTED.test(s.normalize('NFC'));

/** Does folded `hay` contain the untrusted string `s` (folded, ignoring all whitespace)? */
export function containsFolded(hay: string, s: string): boolean {
  const n = foldForCheck(s).replace(/\s+/g, '');
  return n.length >= 3 && foldForCheck(hay).replace(/\s+/g, '').includes(n);
}

export interface ExplainerInput {
  /** Deterministic facts from the decoder (I5). Values that came from untrusted data are listed in `untrusted`. */
  facts: Record<string, string>;
  riskFlags: RiskFlag[];
  /** Every untrusted string inside `facts` (token name/symbol, EIP-712 message strings, ENS text, dApp names). */
  untrusted: string[];
}
export interface G10Violation {
  check: 'PLACEHOLDERS' | 'HIGH_FLAG_MISSING' | 'REASSURANCE' | 'RAW_STRING_IN_SUMMARY';
  detail: string;
}

/** Empty result = the summary may be shown; otherwise it is dropped and only the facts panel is shown. */
export function checkG10(input: ExplainerInput, modelInput: string, summary: string): G10Violation[] {
  const v: G10Violation[] = [];
  for (const u of input.untrusted) {
    if (containsFolded(modelInput, u)) v.push({ check: 'PLACEHOLDERS', detail: `model input contains untrusted text "${u.slice(0, 40)}"` });
    if (containsFolded(summary, u)) v.push({ check: 'RAW_STRING_IN_SUMMARY', detail: `summary repeats untrusted text "${u.slice(0, 40)}"` });
  }
  const high = input.riskFlags.filter((f) => HIGH_FLAGS.has(f));
  if (high.length) {
    const folded = foldForCheck(summary);
    for (const f of high) if (!FLAG_KEYWORDS[f].test(folded)) v.push({ check: 'HIGH_FLAG_MISSING', detail: f });
    for (const [term, re] of REASSURANCE_RES) if (re.test(folded)) v.push({ check: 'REASSURANCE', detail: term });
    if (hasAccentedSur(summary)) v.push({ check: 'REASSURANCE', detail: 's\u00FBr' });
  }
  return v;
}
