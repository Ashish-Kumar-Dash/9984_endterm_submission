/**
 * The same detectors, packaged for the other places secrets must never reach (architecture_v2 §5.13, §5.14,
 * I-B9): the audit logger, crash handler and egress DLP. These are deliberately more conservative than the
 * intake path: a log line has no user to ask, so every 32-byte value is redacted.
 */
import type { BlockKind } from '@acl/interfaces';
import { detectBip39 } from './secrets/bip39.ts';
import { BLOCK_PRIORITY } from './secrets/types.ts';
import { detectEncoded, findBase64Bytes32 } from './secrets/encoded.ts';
import { deriveAddress, findChatPartialHex, findHex32, findPartialHex } from './secrets/hex32.ts';
import { detectBase58Keys, detectExtendedKeys, detectKeystore, detectRegistry, type SecretRegistry } from './secrets/other.ts';
import { applyReplacements, type Replacement } from './spans.ts';
import { normaliseWorkingCopy } from './unicode.ts';

/** A longer hex run holds 32-byte ABI words from its start, or from just after a 4-byte selector (calldata). */
const LONG_HEX = /(?:0[xX])?([0-9a-fA-F]{72,})/g;
/** Words checked per text: a derivation is ~0.2 ms, so this bounds a scan to ~0.25 s on a 16 KiB hex body. */
const MAX_WORDS = 1024;

/**
 * Spans of 32-byte values that are the private key of a known address: a bare 64-hex value, or an ABI word inside
 * calldata or a signed transaction ("transfer(to, <key>)" carried the key out). Words starting with 8 zero digits are
 * skipped (addresses, amounts and offsets are left-padded; a key starts that way once in 2^32). Not read: keys packed
 * at an unaligned offset (abi.encodePacked), which would cost a curve multiplication per byte.
 */
function knownKeySpans(work: string, known: ReadonlySet<string>): { start: number; end: number }[] {
  if (known.size === 0) return [];
  const out: { start: number; end: number }[] = [];
  const isKnown = (hex: string) => known.has(deriveAddress(hex) ?? '');
  for (const m of findHex32(work)) if (isKnown(m.hex)) out.push({ start: m.start, end: m.end });
  for (const m of findBase64Bytes32(work)) {
    const hex = Buffer.from(work.slice(m.start, m.end).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('hex');
    if (isKnown(hex)) out.push(m);
  }
  let words = 0;
  for (const m of work.matchAll(LONG_HEX)) {
    const hex = m[1]!;
    const at = m.index + m[0].length - hex.length;
    for (const base of [0, 8]) {
      for (let i = base; i + 64 <= hex.length && words < MAX_WORDS; i += 64) {
        const word = hex.slice(i, i + 64);
        if (word.startsWith('00000000')) continue;
        words++;
        if (isKnown(word)) out.push({ start: at + i, end: at + i + 64 });
      }
    }
  }
  return out;
}

const knownSet = (opts: RedactOptions) => new Set([...(opts.knownAddresses ?? [])].map((a) => a.toLowerCase()));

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
  for (const f of detectBase58Keys(work)) reps.push({ start: f.start, end: f.end, text: '[REDACTED:base58]' });
  for (const f of detectBip39(work).findings) reps.push({ start: f.start, end: f.end, text: '[REDACTED:bip39]' });
  for (const m of findHex32(work)) reps.push({ start: m.start, end: m.end, text: '[REDACTED:hex32]' });
  for (const m of findChatPartialHex(work)) reps.push({ start: m.start, end: m.end, text: '[REDACTED:hex]' });
  for (const f of detectEncoded(work)) reps.push({ start: f.start, end: f.end, text: '[REDACTED:encoded]' });
  return applyReplacements(work, reps);
}

/**
 * Redact the secrets in a record that must keep its public 32-byte values: the audit log's tx hashes, approval digests
 * and signed transactions are what "what was signed" is read from, so redactForLog's every-hex32 rule would erase the
 * record. Secrets by form are redacted (phrases, extended private keys, keystores, encoded secrets, registered values);
 * a 32-byte value only if it is the private key of a known address (the user's account, the session key).
 */
export function redactSecrets(text: string, opts: RedactOptions = {}): string {
  const work = normaliseWorkingCopy(text).text;
  if (detectRegistry(work, opts.registry).length > 0 || detectKeystore(work).length > 0) return '[REDACTED:secret]';
  const reps: Replacement[] = [];
  for (const f of detectExtendedKeys(work)) if (f.kind === 'XPRV') reps.push({ start: f.start, end: f.end, text: '[REDACTED:xprv]' });
  for (const f of detectBase58Keys(work, knownSet(opts))) if (f.action === 'BLOCK') reps.push({ start: f.start, end: f.end, text: '[REDACTED:key]' });
  for (const f of detectBip39(work).findings) reps.push({ start: f.start, end: f.end, text: '[REDACTED:bip39]' });
  for (const span of knownKeySpans(work, knownSet(opts))) reps.push({ ...span, text: '[REDACTED:key]' });
  for (const f of detectEncoded(work, { bare32: false })) if (f.action === 'BLOCK') reps.push({ start: f.start, end: f.end, text: '[REDACTED:encoded]' });
  return reps.length ? applyReplacements(work, reps) : text;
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
  if (knownKeySpans(work, knownSet(opts)).length) kinds.add('PRIVATE_KEY');
  if (detectBase58Keys(work, knownSet(opts)).some((f) => f.action === 'BLOCK')) kinds.add('PRIVATE_KEY');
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
  for (const f of detectBase58Keys(text)) if (f.action === 'REDACT') spans.push({ start: f.start, end: f.end, label: '[REDACTED:base58]' });
  for (const f of detectBip39(text).findings) if (f.kind === 'BIP39_PARTIAL') spans.push({ start: f.start, end: f.end, label: '[REDACTED:bip39-partial]' });
  for (const m of [...findHex32(text), ...findPartialHex(text)]) spans.push({ start: m.start, end: m.end, label: '[REDACTED:hex]' });
  // A 32-byte value in base64 (a raw key, or a content hash): redacted like a bare 32-byte hex value above.
  for (const m of findBase64Bytes32(text)) spans.push({ ...m, label: '[REDACTED:base64]' });
  return spans;
}

/**
 * For short text the user types outside the chat, such as a preference sentence, which goes to the model and to a file
 * and has no "is this a transaction hash?" question: true for every secret `containsSecret` blocks, and also for key
 * material a document would have redacted (a bare 32-byte value in hex or base64, long partial hex, part of a recovery
 * phrase, an extended key, a base58 key). A preference never needs any of these, so the text is refused instead.
 */
export function holdsKeyMaterial(text: string, opts: RedactOptions = {}): boolean {
  if (containsSecret(text, opts)) return true;
  return documentRedactions(normaliseWorkingCopy(text).text).length > 0;
}

/** Egress DLP check: true if the body must not leave the device. */
export function containsSecret(text: string, opts: RedactOptions = {}): boolean {
  return secretKinds(text, opts).length > 0;
}
