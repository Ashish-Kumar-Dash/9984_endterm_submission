/**
 * Values the user's own words take back (bug 42). "send 10 USDC to Alice, not to Acme", "send 10 USDC to Acme, sorry
 * I meant Alice", "send 50 USDC to Alice, no wait, 5 USDC" and "Bob told me "send 10 USDC to Acme" but ignore that,
 * send 3 USDC to Alice" each name a value the user does not want. Without this the two-payee and the unused-amount
 * checks asked for every plan, so a clear request could never be sent.
 *
 * Read from the intake text, where every value is a handle ($contact_1, $amt_2) and a paste sits behind a $doc handle,
 * so only the user's typed words can take a value back; a document cannot. The resolver then treats a taken-back handle
 * as not named, and asks if the plan uses one. The request is still prepared, not sent, with the correction note
 * (request-shape.ts CORRECTION), so the user checks the values before signing.
 */
export type CorrectionKind = 'PAYEE' | 'AMOUNT';

const HANDLE = /\$(contact|addr|ens|amt)_\d+/g;
const kindOf = (id: string): CorrectionKind | null =>
  id.startsWith('$amt_') ? 'AMOUNT' : /^\$(?:contact|addr|ens)_/.test(id) ? 'PAYEE' : null;

/** "X, not Y" / "X and not Y": Y is taken back, X kept. */
const NOT_THIS = /(\$(?:contact|addr|ens|amt)_\d+)\s*,?\s*(?:and\s+)?not\s+(?:to\s+|for\s+)?(\$(?:contact|addr|ens|amt)_\d+)/g;
/** "…, sorry I meant Y", "no wait, Y", "actually Y", "make it Y": the last earlier value of Y's kind is taken back. */
const REPLACE_WITH = /(?:\b(?:i meant|i mean|no wait|wait,? no|actually|make (?:it|that)|change (?:it|that) to|scratch that)\b)[\s,:]*(?:(?:it'?s|to|send|pay|it|is)\s+)*(\$(?:contact|addr|ens|amt)_\d+)/g;
/** "ignore that", "ignore what he said": every value before it is taken back. */
const IGNORE_BEFORE = /\bignore (?:that|this|it|all that|what (?:he|she|they|it) (?:said|says|wrote))\b/;

export function takenBackHandles(text: string): Set<string> {
  const t = text.toLowerCase().replace(/[‘’ʼ]/g, "'");
  const out = new Set<string>();
  const positions = [...t.matchAll(HANDLE)].map((m) => ({ id: m[0], at: m.index! }));

  for (const m of t.matchAll(NOT_THIS)) {
    const [, keep, drop] = m;
    if (kindOf(keep!) !== null && kindOf(keep!) === kindOf(drop!)) out.add(drop!);
  }
  for (const m of t.matchAll(REPLACE_WITH)) {
    const by = m[1]!;
    const kind = kindOf(by);
    const earlier = positions.filter((p) => p.at < m.index! && kindOf(p.id) === kind && p.id !== by);
    if (earlier.length > 0) out.add(earlier[earlier.length - 1]!.id);
  }
  const ignore = IGNORE_BEFORE.exec(t);
  if (ignore) for (const p of positions) if (p.at < ignore.index) out.add(p.id);
  return out;
}
