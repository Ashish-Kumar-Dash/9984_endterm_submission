/**
 * Shared primitives for the five interfaces. Source of truth for labels, handles and value formats (§5.3, §6).
 * All on-chain quantities cross interfaces as base-10 strings of base units (JSON cannot carry bigint).
 */
import { z } from 'zod';
import { getAddress } from 'viem';
import { DocOrigin, Label, Sha256Hex } from './common.ts';
import { Role } from './i3.ts';
export { Role };

// ---------- hex and numbers ----------
export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const Address = z.string().regex(ADDRESS_RE, 'expected 0x + 40 hex');
export type Address = `0x${string}`;

export const Hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'expected 0x + 64 hex');
export const HexBytes = z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/, 'expected 0x + even-length hex');

export const UINT256_MAX = (1n << 256n) - 1n;
/** Unsigned base-unit integer as a canonical decimal string (no sign, no leading zeros, <= 2^256-1). */
const UINT_RE = /^(0|[1-9][0-9]*)$/;
const INT_RE = /^(0|-?[1-9][0-9]*)$/;
/**
 * Total BigInt parse: null instead of throwing. zod 4 keeps running later checks after a failed regex, so every
 * refinement must tolerate malformed input; a parser must reject attacker input, never crash on it.
 */
export function safeBigInt(s: unknown): bigint | null {
  return typeof s === 'string' && INT_RE.test(s) && s.length <= 80 ? BigInt(s) : null;
}
export const Uint256Str = z
  .string()
  .regex(UINT_RE, 'expected canonical unsigned decimal')
  .refine((s) => !UINT_RE.test(s) || (s.length <= 78 && BigInt(s) <= UINT256_MAX), 'exceeds uint256');
/** Signed base-unit integer (deltas). */
export const Int256Str = z
  .string()
  .regex(INT_RE, 'expected canonical signed decimal')
  .refine((s) => {
    if (!INT_RE.test(s)) return true; // format issue already reported by the regex
    if (s.length > 79) return false;
    const b = BigInt(s);
    return (b < 0n ? -b : b) <= UINT256_MAX;
  }, 'exceeds int256');
/** Human decimal parsed from ASCII digits only (I-B4). Never produced by NFKC. */
export const AsciiDecimal = z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/, 'expected ASCII decimal');
export const ChainId = z.number().int().positive().max(2 ** 53 - 1);

// ---------- EIP-55 ----------
export type Eip55Status = 'CHECKSUMMED' | 'UNCHECKSUMMED' | 'BAD_CHECKSUM';
/**
 * EIP-55 status of a 0x+40hex string: all-lower or all-upper hex carries no checksum; mixed case must match exactly.
 * BAD_CHECKSUM values are kept for display but are never selectable or handle-able (§5.2c).
 */
export function eip55Status(addr: string): Eip55Status {
  if (!ADDRESS_RE.test(addr)) throw new Error('not an address');
  const body = addr.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return 'UNCHECKSUMMED';
  return getAddress(addr.toLowerCase()) === addr ? 'CHECKSUMMED' : 'BAD_CHECKSUM';
}
/** Canonical comparison form for addresses: lowercase. */
export const addrKey = (a: string): string => a.toLowerCase();

// ---------- labels (§5.3) ----------
export const LABELS = Label.options;
/** Labels a sensitive field may carry and still be eligible for a normal (non-taint) confirmation (R3). */
export const TRUSTED_FOR_R3: readonly Label[] = ['USER', 'ADDRESS_BOOK', 'ADDRESS_BOOK_FROM_EXTERNAL'];
/** Labels eligible for ALLOW_AUTO (R9): not _FROM_EXTERNAL. */
export const TRUSTED_FOR_R9: readonly Label[] = ['USER', 'ADDRESS_BOOK'];

export const Confidentiality = z.enum(['SECRET', 'PRIVATE', 'PUBLIC']);
export type Confidentiality = z.infer<typeof Confidentiality>;

/** Character span [start, end) inside a document block. */
export const Span = z
  .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
  .refine(([a, b]) => a < b, 'span must be non-empty and ordered');


export const UntrustedSource = z.strictObject({
  kind: z.literal('UNTRUSTED_EXTERNAL'),
  doc_id: z.string().min(1),
  sha256: Sha256Hex,
  block_id: z.string().min(1),
  span: Span,
});
export type UntrustedSource = z.infer<typeof UntrustedSource>;

export const Provenance = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('USER') }),
  z.strictObject({ kind: z.literal('ADDRESS_BOOK'), contact_id: z.string().min(1) }),
  z.strictObject({ kind: z.literal('ADDRESS_BOOK_FROM_EXTERNAL'), contact_id: z.string().min(1), origin_note: z.string().max(300) }),
  z.strictObject({ kind: z.literal('CHAIN_VERIFIED'), method: z.string().min(1) }),
  z.strictObject({ kind: z.literal('AGENT_PROPOSED'), agent_id: z.string().optional() }),
  UntrustedSource,
]);
export type Provenance = z.infer<typeof Provenance>;

/** A value that is trusted but was chosen by untrusted content (I-A9b) carries selected_by != null. */
export const SelectedBy = UntrustedSource.nullable();
export type SelectedBy = z.infer<typeof SelectedBy>;

/** Join of labels for derived values: the most restrictive wins (§5.3). */
const LABEL_RANK: Record<Label, number> = { USER: 0, ADDRESS_BOOK: 0, CHAIN_VERIFIED: 1, ADDRESS_BOOK_FROM_EXTERNAL: 2, UNTRUSTED_EXTERNAL: 3, AGENT_PROPOSED: 3 };
export function joinLabels(labels: readonly Label[]): Label {
  if (labels.length === 0) throw new Error('joinLabels of nothing');
  return labels.reduce((a, b) => (LABEL_RANK[b] > LABEL_RANK[a] ? b : a));
}

/**
 * Parses a non-negative decimal string (e.g. "1.5") into base units for `decimals`.
 * Returns `null` if the string is not a valid non-negative decimal or has more fractional digits than `decimals`.
 */
export function parseDecimalToBaseUnits(raw: string, decimals: number): bigint | null {
  const t = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(t) || !Number.isInteger(decimals) || decimals < 0) return null;
  const [whole = '0', frac = ''] = t.split('.');
  if (frac.length > decimals) return null;
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0'));
}

// ---------- handles (§6.1) ----------
export const HANDLE_KINDS = ['addr', 'ens', 'amt', 'hash', 'contact', 'doc'] as const;
export type HandleKindPrefix = (typeof HANDLE_KINDS)[number];
const N = '[1-9][0-9]{0,5}';
export const handleRe = (k: HandleKindPrefix | readonly HandleKindPrefix[]): RegExp =>
  new RegExp(`^\\$(?:${(Array.isArray(k) ? k : [k]).join('|')})_${N}$`);
/** Any handle-shaped token inside free text (used for neutralisation checks and definedness). */
export const HANDLE_TOKEN_GLOBAL = new RegExp(`\\$(?:${HANDLE_KINDS.join('|')})_[0-9]+`, 'g');

// ---------- reader roles (§5.5) ----------
export const ROLES = Role.options;

// ---------- small helpers ----------
export function duplicates<T>(xs: readonly T[]): T[] {
  const seen = new Set<T>();
  const dup = new Set<T>();
  for (const x of xs) (seen.has(x) ? dup : seen).add(x);
  return [...dup];
}
