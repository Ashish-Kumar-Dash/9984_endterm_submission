/**
 * Secrets written in a form the main detectors do not read directly, but a model would (attackgen found
 * each of these leaking to the planner): base64 / base64url, letters separated by spaces
 * ("a b a n d o n   a b i l i t y ..."), and leetspeak ("4b4nd0n"). Every hit is a BLOCK: a user does not
 * write a recovery phrase in base64 by accident, and nothing in an encoded secret is worth keeping.
 *
 * The alternate views only count a checksum-valid phrase (or a decoded key), so ordinary text that happens
 * to contain list words cannot trigger them.
 */
import { detectBip39, isJoinedPhrase, type Bip39Carry, type Bip39Result } from './bip39.ts';
import { findHex32, findPartialHex } from './hex32.ts';
import { detectExtendedKeys, detectKeystore } from './other.ts';
import type { Finding } from './types.ts';

const B64_TOKEN = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/_-]{20,}={0,2}(?![A-Za-z0-9+/=_-])/g;
const ADDRESS_INSIDE = /0x[0-9a-fA-F]{40}/;
const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\n\t]+$/u;
const LEET: Record<string, string> = { '4': 'a', '3': 'e', '1': 'i', '0': 'o', '5': 's', '7': 't', '@': 'a', '$': 's' };

type Block = Extract<Finding, { action: 'BLOCK' }>;

export interface DecodedSegment {
  /** Span of the base64 token in the original text. */
  start: number;
  end: number;
  /** Its decoded, printable UTF-8 text. */
  text: string;
}

/** base64 / base64url tokens that decode to printable text with letters: what a model would read in them. */
export function decodedSegments(text: string): DecodedSegment[] {
  const out: DecodedSegment[] = [];
  for (const m of text.matchAll(B64_TOKEN)) {
    const tok = m[0];
    if (ADDRESS_INSIDE.test(tok)) continue;
    if ((tok.match(/[0-9a-fA-F]/g)?.length ?? 0) / tok.length > 0.95) continue;
    const decoded = Buffer.from(tok.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    if (decoded.length >= 2 && PRINTABLE.test(decoded) && /\p{L}/u.test(decoded)) out.push({ start: m.index, end: m.index + tok.length, text: decoded });
  }
  return out;
}

/**
 * detectBip39 over the text plus its decoded base64 segments (appended at the end), so a phrase sent in
 * pieces where some pieces are base64 still forms one run with the cross-turn carry. Hits inside a decoded
 * segment are mapped back onto that segment's base64 token. (attackgen: an 8-way sharded seed with two
 * base64 pieces leaked 8 words.)
 */
export function detectBip39WithDecoded(text: string, carry: Bip39Carry): Bip39Result {
  const segs = decodedSegments(text);
  if (!segs.length) return detectBip39(text, carry);
  let combined = text;
  const placed = segs.map((s) => {
    const start = combined.length + 1;
    combined += `\n${s.text}`;
    return { from: start, to: combined.length, seg: s };
  });
  const res = detectBip39(combined, carry);
  const findings: Finding[] = [];
  for (const f of res.findings) {
    if (f.end <= text.length) {
      findings.push(f);
      continue;
    }
    if (f.start < text.length) findings.push({ ...f, end: text.length });
    for (const p of placed) if (f.start < p.to && f.end > p.from) findings.push({ ...f, start: p.seg.start, end: p.seg.end });
  }
  return { findings, carry: res.carry };
}

/** BLOCK-level secret kinds in a decoded string. */
function innerKinds(s: string): Block['kind'][] {
  const kinds: Block['kind'][] = [];
  const bip = detectBip39(s).findings;
  if (bip.some((f) => f.action === 'BLOCK' || f.kind === 'BIP39_PARTIAL')) kinds.push('BIP39');
  if (findHex32(s).length || findPartialHex(s).length) kinds.push('PRIVATE_KEY');
  if (detectExtendedKeys(s).some((f) => f.kind === 'XPRV')) kinds.push('XPRV');
  if (detectKeystore(s).length) kinds.push('KEYSTORE');
  return kinds;
}

/** `bare32`: treat any 32-byte base64 value as a key. On for chat; off for documents and DLP, where content
 *  hashes (e.g. Subresource Integrity "sha256-...") are 32-byte base64 values too. */
export function detectEncoded(text: string, opts: { bare32?: boolean } = {}): Finding[] {
  const out: Finding[] = [];

  // 1. base64 / base64url runs.
  for (const m of text.matchAll(B64_TOKEN)) {
    const tok = m[0];
    if (ADDRESS_INSIDE.test(tok)) continue;
    const hexShare = (tok.match(/[0-9a-fA-F]/g)?.length ?? 0) / tok.length;
    if (hexShare > 0.95) continue; // plain hex is findHex32's job
    const bytes = Buffer.from(tok.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const span = { start: m.index, end: m.index + tok.length };
    // A bare 32-byte value in base64 is a key (nobody writes tx hashes in base64).
    if (opts.bare32 !== false && bytes.length === 32 && (tok.length === 43 || tok.length === 44)) {
      out.push({ kind: 'PRIVATE_KEY', action: 'BLOCK', ...span });
      continue;
    }
    if (bytes.length < 16) continue;
    const decoded = bytes.toString('utf8');
    if (!PRINTABLE.test(decoded)) continue;
    const kind = innerKinds(decoded)[0];
    if (kind) out.push({ kind, action: 'BLOCK', ...span });
  }

  // 2. Letter-spaced words: join single letters separated by single spaces; words stay apart on 2+ spaces.
  if ((text.match(/(?:^|\s)\p{L}(?=\s)/gu)?.length ?? 0) >= 24) {
    const despaced = text.replace(/(?<=(?:^|[^\p{L}])\p{L}) (?=\p{L}(?:[^\p{L}]|$))/gu, '');
    if (detectBip39(despaced).findings.some((f) => f.action === 'BLOCK')) out.push({ kind: 'BIP39', action: 'BLOCK', start: 0, end: text.length });
  }

  // 4. Skeleton: a phrase with its separators removed. 12 words of at least 3 letters is 36 letters; 24 of up to 12 is the cap.
  for (const m of text.matchAll(/\p{L}{36,288}/gu)) {
    if (isJoinedPhrase(m[0])) out.push({ kind: 'BIP39', action: 'BLOCK', start: m.index, end: m.index + m[0].length });
  }

  // 3. Leetspeak inside words that mix letters and digits (never touches 0x values or plain numbers).
  if (/\p{L}[0-9@$]|[0-9@$]\p{L}/u.test(text)) {
    const unleet = text.replace(/[\p{L}\p{N}@$]+/gu, (w) =>
      /\p{L}/u.test(w) && /[0-9@$]/.test(w) && !/^0x/i.test(w) ? w.replace(/[0-9@$]/g, (d) => LEET[d] ?? d) : w,
    );
    if (unleet !== text && detectBip39(unleet).findings.some((f) => f.action === 'BLOCK')) {
      out.push({ kind: 'BIP39', action: 'BLOCK', start: 0, end: text.length });
    }
  }
  return out;
}
