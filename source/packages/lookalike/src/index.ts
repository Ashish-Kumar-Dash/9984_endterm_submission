/**
 * The address-poisoning look-alike rule (architecture §5.2c and §5.6, R15, v2.1 M9). One implementation, used
 * by the document reader ([1c], flag LOOKALIKE_OF_KNOWN) and by the resolver's R15 ([5]), so the two cannot
 * drift apart.
 *
 * Rule (D-022): a candidate address is a look-alike of a known address (saved contact, own account, past
 * counterparty) if it is a different address and shares, case-insensitively, at least 6 hex characters across its
 * two ends (leading + trailing, in any split: 3+3, 2+4, 6+0, 1+5, ...). Shared leading zeros count for at most 3
 * (LOOKALIKE_RULE.maxSharedLeadingZeros): vanity contracts start with zeros by design.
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
  /** Leading hex characters shared with the candidate (a shared run of leading zeros counts for at most 3). */
  prefix: number;
  /** Trailing hex characters shared with the candidate. */
  suffix: number;
}

export const LOOKALIKE_RULE = {
  /** Leading + trailing hex characters shared with a known address. */
  minShared: 6,
  /**
   * Leading zeros both addresses share count for at most this many characters. Contracts are deployed at vanity
   * addresses that start with zeros (Permit2 0x000000000022D4…, Seaport 0x0000000000000068…), so two unrelated
   * contracts share them by design, and without the cap every zero-prefixed contract looked like Permit2. A copy of a
   * zero-prefixed address still has to match 3 more characters at its ends, which an imitation shown as "0x0000…8BA3"
   * does. Only addresses that start with 4+ zeros are affected (1 in 65,536 at random).
   */
  maxSharedLeadingZeros: 3,
  /**
   * Below `minShared`, a candidate sharing at least this many characters across its ends is a near look-alike: not
   * blocked (a false block stops an honest payment, and at 4 shared characters about 0.8% of new recipients match one
   * of 100 saved addresses by chance), but the confirmation screen names the address it resembles, the user has to
   * tick the explicit "I checked it" confirmation, and it is never signed automatically (R15, R9). A 4+4 poisoned
   * address that a wallet shows as "0x1234…abcd" is caught by `minShared`; this tier covers cheaper ones such as 2+2,
   * 3+1, 3+2 and 4+1, which take 16^4 to 16^5 vanity tries.
   */
  minSharedNear: 4,
} as const;

/** The 40 hex digits of an address, lowercase; accepts "0x..." or the bare body. */
function body(address: string): string {
  return address.replace(/^0x/i, '').toLowerCase();
}

function shared(a: string, b: string): { prefix: number; suffix: number } {
  const n = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < n && a[prefix] === b[prefix]) prefix++;
  let zeros = 0;
  while (zeros < prefix && a[zeros] === '0') zeros++;
  prefix -= Math.max(0, zeros - LOOKALIKE_RULE.maxSharedLeadingZeros);
  let suffix = 0;
  while (suffix < n && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return { prefix, suffix };
}

function matches(prefix: number, suffix: number, min: number = LOOKALIKE_RULE.minShared): boolean {
  return prefix + suffix >= min;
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

/**
 * The known address `candidate` resembles by `LOOKALIKE_RULE.minSharedNear` to `minShared - 1` characters across its
 * ends, or null. Null too when it is a full look-alike (`findLookalike`) or itself one of the known addresses.
 */
export function findNearLookalike(candidate: string, known: readonly KnownAddress[]): LookalikeMatch | null {
  const c = body(candidate);
  if (known.some((k) => body(k.address) === c)) return null;
  if (findLookalike(candidate, known)) return null;
  let best: LookalikeMatch | null = null;
  for (const k of known) {
    const { prefix, suffix } = shared(body(k.address), c);
    if (!matches(prefix, suffix, LOOKALIKE_RULE.minSharedNear)) continue;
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
