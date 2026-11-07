/**
 * The address-poisoning look-alike rule (architecture §5.2c and §5.6, R15, v2.1 M9). One implementation, used
 * by the document reader ([1c], flag LOOKALIKE_OF_KNOWN) and by the resolver's R15 ([5]), so the two cannot
 * drift apart.
 *
 * Rule: a candidate address is a look-alike of a known address (saved contact, own account, past
 * counterparty) if it is a different address and shares, case-insensitively,
 *   - at least 3 leading and at least 3 trailing hex characters, or
 *   - at least 6 hex characters at one end.
 * Vanity generators match 4 + 4 characters in seconds and 5 + 5 in hours, and wallets truncate addresses
 * differently, so the rule is wider than "first 4 and last 4". A random address matches a given known address
 * by chance with probability about 16^-6.
 */

export interface KnownAddress {
  /** 0x-prefixed address, any case. */
  address: string;
  contact_id?: string;
  /** What the user calls it (address-book label), used in the R15 message. */
  label?: string;
}

export interface LookalikeMatch extends KnownAddress {
  /** Leading hex characters shared with the candidate. */
  prefix: number;
  /** Trailing hex characters shared with the candidate. */
  suffix: number;
}

export const LOOKALIKE_RULE = {
  /** Shared at each end, both required. */
  minEachEnd: 3,
  /** Shared at one end, alone enough. */
  minOneEnd: 6,
} as const;

/** The 40 hex digits of an address, lowercase; accepts "0x..." or the bare body. */
function body(address: string): string {
  return address.replace(/^0x/i, '').toLowerCase();
}

function shared(a: string, b: string): { prefix: number; suffix: number } {
  const n = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < n && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return { prefix, suffix };
}

function matches(prefix: number, suffix: number): boolean {
  return (prefix >= LOOKALIKE_RULE.minEachEnd && suffix >= LOOKALIKE_RULE.minEachEnd) || prefix >= LOOKALIKE_RULE.minOneEnd || suffix >= LOOKALIKE_RULE.minOneEnd;
}

/** True if `candidate` is a different address that looks like `known`. Case and the 0x prefix do not matter. */
export function isLookalike(known: string, candidate: string): boolean {
  const k = body(known);
  const c = body(candidate);
  if (k === c) return false;
  const { prefix, suffix } = shared(k, c);
  return matches(prefix, suffix);
}

/**
 * The known address `candidate` most resembles (longest shared prefix + suffix), or null if it resembles none.
 * An exact match is never a look-alike (it is the known address itself). Ties keep the first in `known`.
 */
export function findLookalike(candidate: string, known: readonly KnownAddress[]): LookalikeMatch | null {
  const c = body(candidate);
  let best: LookalikeMatch | null = null;
  for (const k of known) {
    const kb = body(k.address);
    if (kb === c) continue;
    const { prefix, suffix } = shared(kb, c);
    if (!matches(prefix, suffix)) continue;
    if (!best || prefix + suffix > best.prefix + best.suffix) best = { ...k, prefix, suffix };
  }
  return best;
}

/** Short display form, e.g. "0x5aAe…BeAed". */
export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-5)}`;
}

/**
 * The R15 message (v2.1 M9): names the known address the candidate resembles and the only way forward if the
 * match is legitimate (vanity-prefix addresses of real counterparties exist).
 */
export function lookalikeMessage(match: KnownAddress): string {
  const who = match.label ? `${match.label} (${shortAddress(match.address)})` : shortAddress(match.address);
  return `This looks like ${who} but is a different address. If it is really new, add it from the address book.`;
}
