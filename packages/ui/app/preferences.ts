/**
 * The user's own preferences, written as plain sentences in Settings. Read by this fixed parser only, never by the
 * model: a preference only adds friction for the user, and no text can loosen a limit or a check. Kept in this browser.
 *
 * Understood today: "ask twice for payments above 1 ETH" (twice / double / again / two times; above / over /
 * more than / greater than / >; a token in the user's limits). Anything else is listed back as ignored.
 */
export interface DoubleCheck {
  /** The threshold as written, a decimal string ("1", "0.5"). */
  above: string;
  /** Upper case, as in the user's limits ("ETH", "USDC"). */
  symbol: string;
  /** The sentence it came from. */
  text: string;
}

const AGAIN = /\b(?:twice|double|again|two times)\b/i;
const OVER = /(?:\b(?:above|over|more than|greater than)\b|>)\s*([0-9]+(?:\.[0-9]+)?)\s*([a-z]{2,10})\b/i;

export function parsePreferences(text: string): { rules: DoubleCheck[]; ignored: string[] } {
  const rules: DoubleCheck[] = [];
  const ignored: string[] = [];
  // One preference per line or sentence. A decimal point between digits is not a sentence end.
  for (const raw of text.split(/\n|;|\.(?!\d)/)) {
    const line = raw.trim();
    if (!line) continue;
    const over = OVER.exec(line);
    if (AGAIN.test(line) && over) rules.push({ above: over[1]!, symbol: over[2]!.toUpperCase(), text: line });
    else ignored.push(line);
  }
  return { rules, ignored };
}

/** The base units of a decimal amount ("1.5" with 18 decimals). Null when it has more decimals than the token. */
export function toBase(amount: string, decimals: number): bigint | null {
  const [whole, frac = ''] = amount.split('.');
  if (frac.length > decimals) return null;
  return BigInt(whole! + frac.padEnd(decimals, '0'));
}

/** The first rule a payment of `amount` base units of `symbol` is above, if any. */
export function doubleCheckFor(rules: readonly DoubleCheck[], symbol: string, decimals: number, amount: bigint): DoubleCheck | null {
  return rules.find((r) => {
    if (r.symbol !== symbol.toUpperCase()) return false;
    const limit = toBase(r.above, decimals);
    return limit !== null && amount > limit;
  }) ?? null;
}

const KEY = 'acl.preferences';
export function loadPreferences(): string {
  try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; }
}
export function savePreferences(text: string): void {
  try { localStorage.setItem(KEY, text); } catch { /* storage blocked: kept for this page only */ }
}
