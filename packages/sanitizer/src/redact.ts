/**
 * The same detectors, packaged for the other places secrets must never reach (architecture_v2 §5.13, §5.14,
 * I-B9): the audit logger, crash handler and egress DLP. These are deliberately more conservative than the
 * intake path: a log line has no user to ask, so every 32-byte value is redacted.
 */
import { detectBip39 } from './secrets/bip39.ts';
import { deriveAddress, HEX32_RE } from './secrets/hex32.ts';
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
  for (const m of work.matchAll(HEX32_RE)) reps.push({ start: m.index, end: m.index + m[0].length, text: '[REDACTED:hex32]' });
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
 * Egress DLP check: true if the body must not leave the device. Transaction hashes are allowed out (the RPC
 * needs them); a 32-byte value is blocked only if it is the private key of a known address.
 */
export function containsSecret(text: string, opts: RedactOptions = {}): boolean {
  const work = normaliseWorkingCopy(text).text;
  if (detectRegistry(work, opts.registry).length > 0 || detectKeystore(work).length > 0) return true;
  if (detectExtendedKeys(work).some((f) => f.kind === 'XPRV')) return true;
  if (detectBip39(work).findings.some((f) => f.action === 'BLOCK')) return true;
  const known = new Set([...(opts.knownAddresses ?? [])].map((a) => a.toLowerCase()));
  for (const m of work.matchAll(HEX32_RE)) {
    const derived = deriveAddress(m[1]!);
    if (derived !== null && known.has(derived)) return true;
  }
  return false;
}
