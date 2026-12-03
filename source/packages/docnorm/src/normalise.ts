/**
 * [1b] Document normaliser entry point (architecture_v2 §5.2b).
 *
 *   bytes ─▶ size cap ─▶ sha256 ─▶ sandboxed extract (sniffed type) ─▶ Unicode clean per block
 *         ─▶ secret scan over ALL blocks (visible + hidden; the reader is a model) ─▶ char cap ─▶ NormalisedDoc
 *
 * Failures fail closed: an unsupported type, a parser error, a timeout or a secret yields a document with no
 * blocks and a flag explaining why, never a partial guess.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { DOC_VERSION, NormalisedDoc, type DocFlag, type DocOrigin, type DocType } from '@acl/interfaces';
import { documentRedactions, normaliseWorkingCopy, secretKinds, valueFlags, type RedactOptions, type SecretSpan } from '@acl/sanitizer';
import { extract, type ExtractOutcome } from './extract.ts';
import type { RawBlock } from './raw.ts';
import { extractInSandbox, type SandboxLimits } from './sandbox.ts';

export interface DocLimits extends SandboxLimits {
  maxBytes: number;
  maxChars: number;
  maxBlocks: number;
}

export const DEFAULT_LIMITS: DocLimits = {
  maxBytes: 10 * 1024 * 1024,
  maxPages: 20,
  timeoutMs: 10_000,
  memoryMb: 512,
  maxChars: 200_000,
  maxBlocks: 5_000,
};

export interface NormaliseOptions {
  origin: DocOrigin;
  /** Default true. Set false only in tests: parsing then runs in this process without the sandbox. */
  sandbox?: boolean;
  limits?: Partial<DocLimits>;
  /** Registry and known addresses for the secret scan (same as the text sanitiser). */
  secrets?: RedactOptions;
}

export function docIdFor(sha: string): string {
  return `doc-${sha.slice(0, 12)}`;
}

export async function normaliseDocument(bytes: Uint8Array, opts: NormaliseOptions): Promise<NormalisedDoc> {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const sha = bytesToHex(sha256(bytes));
  const base = { version: DOC_VERSION, doc_id: docIdFor(sha), sha256: sha, origin: opts.origin };
  const failed = (flags: DocFlag[], type?: DocType) =>
    NormalisedDoc.parse({ ...base, ...(type ? { type } : {}), blocks: [], doc_flags: flags });

  if (bytes.length > limits.maxBytes) return failed(['TOO_LARGE']);

  let outcome: ExtractOutcome;
  try {
    outcome = opts.sandbox === false ? await extract(bytes, limits) : await extractInSandbox(bytes, limits);
  } catch {
    return failed(['PARSE_ERROR']);
  }
  if ('unsupported' in outcome) return failed(outcome.unsupported === 'image' ? ['UNSUPPORTED_TYPE', 'NO_TEXT_LAYER'] : ['UNSUPPORTED_TYPE']);

  const flags = new Set<DocFlag>(outcome.flags);
  // Unicode clean each block, exactly as the text sanitiser does (zero-width, bidi, tag characters...).
  let blocks: RawBlock[] = [];
  // Spacing can be the disguise ("a b a n d o n  a b o u t"), so the secret check reads the text before it is collapsed.
  const uncollapsed: string[] = [];
  for (const b of outcome.blocks) {
    const n = normaliseWorkingCopy(showRtlOverrides(decomposeLigatures(b.text)));
    const removed = n.removed.zeroWidth + n.removed.bidi + n.removed.tag + n.removed.variationSelectors;
    const vFlags = valueFlags(b.text);
    if (removed > 0 || vFlags.has('MIXED_SCRIPT')) flags.add('HAS_INVISIBLE_CHARS');
    const text = n.text.replace(/[ \t]+/g, ' ').trim();
    if (text) {
      blocks.push({ ...b, text });
      uncollapsed.push(n.text);
    }
  }

  // Secrets anywhere (visible or hidden) block the whole document before it can reach the reader.
  const kinds = secretKinds(uncollapsed.join('\n'), opts.secrets);
  if (kinds.length > 0) {
    return NormalisedDoc.parse({ ...base, type: outcome.type, blocks: [], doc_flags: [...flags, 'SECRET_BLOCKED'], blocked: { kind: kinds[0] } });
  }

  // What the reader must not see but does not justify refusing the document. Searched over all blocks at once:
  // a partial phrase or a grouped value can span blocks.
  const spans = documentRedactions(blocks.map((b) => b.text).join('\n'));
  if (spans.length > 0) {
    blocks = redactBlocks(blocks, spans);
    flags.add('SECRET_REDACTED');
  }

  // Caps.
  if (blocks.length > limits.maxBlocks) {
    blocks = blocks.slice(0, limits.maxBlocks);
    flags.add('TRUNCATED');
  }
  let chars = 0;
  const kept: RawBlock[] = [];
  for (const b of blocks) {
    if (chars + b.text.length > limits.maxChars) {
      flags.add('TRUNCATED');
      break;
    }
    chars += b.text.length;
    kept.push(b);
  }

  const joined = joinWrappedAddresses(kept);
  if (joined.some((b) => b.reasons.length > 0)) flags.add('HAS_HIDDEN_TEXT');
  return NormalisedDoc.parse({
    ...base,
    type: outcome.type,
    blocks: joined.map((b, i) => ({
      block_id: `b${i + 1}`,
      text: b.text,
      ...(b.page !== undefined ? { page: b.page } : {}),
      visible: b.reasons.length === 0,
      hidden_reasons: [...new Set(b.reasons)],
    })),
    doc_flags: [...flags],
  });
}

/** Applies spans over the blocks joined by "\n" to each block they touch. A span across blocks leaves its label in each. */
function redactBlocks(blocks: readonly RawBlock[], spans: readonly SecretSpan[]): RawBlock[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let offset = 0;
  return blocks.map((b) => {
    const from = offset;
    const to = from + b.text.length;
    offset = to + 1;
    let out = '';
    let pos = from;
    for (const s of sorted) {
      if (s.end <= pos || s.start >= to) continue;
      out += b.text.slice(pos - from, Math.max(s.start, pos) - from) + s.label;
      pos = Math.min(s.end, to);
    }
    return { ...b, text: out + b.text.slice(pos - from) };
  });
}

/** A right-to-left override (RLO ... PDF, or to the end of the block) shows its characters in reverse order: "From:
 *  [RLO]dtL seilppuS emcA" reads "From: Acme Supplies Ltd". Reorder it the way a person sees it before the controls
 *  are stripped, so every later stage reads the visible name. The controls stay for the invisible-character flag. */
const showRtlOverrides = (text: string): string =>
  text.replace(/\u202E([^\u202A-\u202E\n]*)/gu, (_, s: string) => `\u202E${[...s].reverse().join('')}`);

const LIGATURES: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

const decomposeLigatures = (text: string): string =>
  text.replace(/[\uFB00-\uFB06]/g, (ch) => LIGATURES[ch] ?? ch);

const INLINE_WRAPPED_ADDR_RE = /(?<![0-9a-zA-Z])(0x[0-9a-fA-F]{4,39})(?:[ \t]*\r?\n[ \t]*| )([0-9a-fA-F]{1,36})(?![0-9a-zA-Z])/g;
const TAIL_ADDR_RE = /(?<![0-9a-zA-Z])(0x[0-9a-fA-F]{4,39})$/;
const HEAD_HEX_RE = /^([0-9a-fA-F]{1,36})(?![0-9a-zA-Z])[ \t]*/;

/** Joins 0x... addresses that wrapped across a single newline inside a visible block or across two adjacent visible blocks on the same page. */
function joinWrappedAddresses(blocks: readonly RawBlock[]): RawBlock[] {
  const out: RawBlock[] = [];
  for (const b of blocks) {
    const cur: RawBlock =
      b.reasons.length === 0
        ? {
            ...b,
            text: b.text.replace(INLINE_WRAPPED_ADDR_RE, (full, prefix: string, suffix: string) =>
              prefix.length - 2 + suffix.length === 40 ? `${prefix}${suffix}` : full,
            ),
          }
        : b;

    const prev = out[out.length - 1];
    if (prev && prev.reasons.length === 0 && cur.reasons.length === 0 && prev.page === cur.page) {
      const tail = TAIL_ADDR_RE.exec(prev.text);
      const head = HEAD_HEX_RE.exec(cur.text);
      if (tail && head && tail[1]!.length - 2 + head[1]!.length === 40) {
        prev.text = `${prev.text}${head[1]!}`;
        const rest = cur.text.slice(head[0].length);
        if (rest.trim().length === 0) continue;
        cur.text = rest;
      }
    }
    out.push(cur);
  }
  return out;
}

/** Convenience for pasted text from the sanitiser's quarantine (origin PASTED). */
export function normalisePastedText(text: string, opts: Omit<NormaliseOptions, 'origin'> = {}): Promise<NormalisedDoc> {
  return normaliseDocument(new TextEncoder().encode(text), { ...opts, origin: 'PASTED' });
}
