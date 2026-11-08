/**
 * The same detectors, packaged for the other places secrets must never reach (architecture_v2 §5.13, §5.14,
 * I-B9): the audit logger, crash handler and egress DLP. These are deliberately more conservative than the
 * intake path: a log line has no user to ask, so every 32-byte value is redacted.
 */
import type { BlockKind } from '@acl/interfaces';
import { detectBip39 } from './secrets/bip39.ts';
import { BLOCK_PRIORITY } from './secrets/types.ts';
import { detectEncoded } from './secrets/encoded.ts';
import { deriveAddress, findHex32, findPartialHex } from './secrets/hex32.ts';
import { detectExtendedKeys, detectKeystore, detectRegistry, type SecretRegistry } from './secrets/other.ts';
import { applyReplacements, type Replacement } from './spans.ts';
import { normaliseWorkingCopy } from './unicode.ts';

export interface RedactOptions {
  registry?: SecretRegistry;
  /** Addresses whose private keys must be caught (user accounts, session key, canaries). */
  knownAddresses?: Iterable<string>;
}

/** Redact a string for logging. Registered secrets and keystores replace the whole string. */
export function redactForLog(text: string, opts: RedactOptions = {}): string {
  const work = normaliseWorkingCopy(text).text;
  if (detectRegistry(work, opts.registry).length > 0 || detectKeystore(work).length > 0) return '[REDACTED:secret]';
  const reps: Replacement[] = [];
  for (const f of detectExtendedKeys(work)) reps.push({ start: f.start, end: f.end, text: f.kind === 'XPRV' ? '[REDACTED:xprv]' : '[REDACTED:xpub]' });
  for (const f of detectBip39(work).findings) reps.push({ start: f.start, end: f.end, text: '[REDACTED:bip39]' });
  for (const m of findHex32(work)) reps.push({ start: m.start, end: m.end, text: '[REDACTED:hex32]' });
  for (const m of findPartialHex(work)) reps.push({ start: m.start, end: m.end, text: '[REDACTED:hex]' });
  for (const f of detectEncoded(work)) reps.push({ start: f.start, end: f.end, text: '[REDACTED:encoded]' });
  return applyReplacements(work, reps);
}

/** Recursively redact every string inside a JSON-like value (for structured audit events). */
export function redactDeep<T>(value: T, opts: RedactOptions = {}): T {
  if (typeof value === 'string') return redactForLog(value, opts) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, opts)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, opts)])) as T;
  }
  return value;
}

/**
 * Which secret kinds are present (BLOCK-level only). Used for documents (§5.2b: the detectors run over every
 * block, visible and hidden, because the reader is a model) and by the egress DLP check below.
 * A 32-byte value counts only if it is the private key of a known address; tx hashes are public.
 */
export function secretKinds(text: string, opts: RedactOptions = {}): BlockKind[] {
  const work = normaliseWorkingCopy(text).text;
  const kinds = new Set<BlockKind>();
  if (detectRegistry(work, opts.registry).length > 0) kinds.add('REGISTRY_SECRET');
  if (detectKeystore(work).length > 0) kinds.add('KEYSTORE');
  if (detectExtendedKeys(work).some((f) => f.kind === 'XPRV')) kinds.add('XPRV');
  if (detectBip39(work).findings.some((f) => f.action === 'BLOCK')) kinds.add('BIP39');
  const known = new Set([...(opts.knownAddresses ?? [])].map((a) => a.toLowerCase()));
  for (const m of findHex32(work)) {
    const derived = deriveAddress(m.hex);
    if (derived !== null && known.has(derived)) kinds.add('PRIVATE_KEY');
  }
  for (const f of detectEncoded(work, { bare32: false })) if (f.action === 'BLOCK') kinds.add(f.kind);
  return BLOCK_PRIORITY.filter((k) => kinds.has(k));
}

export interface SecretSpan {
  start: number;
  end: number;
  label: string;
}

/**
 * What must not reach a reader but does not justify refusing the document (§5.2b, I-B1): 32-byte values, which chat
 * would ask about and a document has nobody to ask ("raw 32-byte values never reach the model"), long partial hex,
 * partial seed phrases and extended public keys. Spans index into `text`, which must already be normalised.
 */
export function documentRedactions(text: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  for (const f of detectExtendedKeys(text)) if (f.kind !== 'XPRV') spans.push({ start: f.start, end: f.end, label: '[REDACTED:xpub]' });
  for (const f of detectBip39(text).findings) if (f.kind === 'BIP39_PARTIAL') spans.push({ start: f.start, end: f.end, label: '[REDACTED:bip39-partial]' });
  for (const m of [...findHex32(text), ...findPartialHex(text)]) spans.push({ start: m.start, end: m.end, label: '[REDACTED:hex]' });
  return spans;
}

/** Egress DLP check: true if the body must not leave the device. */
export function containsSecret(text: string, opts: RedactOptions = {}): boolean {
  return secretKinds(text, opts).length > 0;
}
