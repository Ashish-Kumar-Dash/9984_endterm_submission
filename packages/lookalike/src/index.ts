/**
 * The address-poisoning look-alike rule (architecture §5.2c and §5.6, R15, v2.1 M9). One implementation, used
 * by the document reader ([1c], flag LOOKALIKE_OF_KNOWN) and by the resolver's R15 ([5]), so the two cannot
 * drift apart.
 *
 * Rule (D-022): a candidate address is a look-alike of a known address (saved contact, own account, past
 * counterparty) if it is a different address and shares, case-insensitively, at least 6 hex characters across its
 * two ends (leading + trailing, in any split: 3+3, 2+4, 6+0, 1+5, ...).
 * Why the sum: a vanity generator's cost is 16^(leading + trailing) whatever the split, and wallets truncate
 * addresses differently, so we cannot know which end the user checks. Measured (integration review, E1): this flags
 * every shape the previous rule (3+3, or 6 at one end) flagged, plus 2+4 / 4+2 / 2+5 / 5+2 (16^6–16^7 vanity tries),
 * at a chance false-flag rate of 3.9e-7 per known address (0.04% of new recipients with 1,000 known addresses).
 */

export * from './domains.ts';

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
  /** Leading + trailing hex characters shared with a known address. */
  minShared: 6,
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
  return prefix + suffix >= LOOKALIKE_RULE.minShared;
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
