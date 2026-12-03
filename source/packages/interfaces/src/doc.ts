/**
 * NormalisedDoc (architecture_v2 §5.2b). Producer: [1b] document normaliser (AI2).
 * Consumers: [1c] candidate enumerator, [U] document viewer (WYSIWYR: the viewer shows exactly these blocks).
 *
 * De-style + flag: nothing is dropped silently. Every piece of text becomes a block; text that was hidden in
 * the original (CSS, PDF render mode, white text, metadata, annotations...) is kept with `visible: false` and
 * the reasons, so the user can see everything the reader could see.
 */
import { z } from 'zod';
import { DocOrigin, Sha256Hex } from './common.ts';
import { BlockKind } from './i1.ts';

export const DOC_VERSION = 'DOC.v1' as const;

/** 'image': a PNG/JPEG whose only text is the QR code read from it (docnorm qr.ts). */
export const DocType = z.enum(['pdf', 'html', 'text', 'image']);
export type DocType = z.infer<typeof DocType>;

export const DocFlag = z.enum([
  'HAS_HIDDEN_TEXT',
  'HAS_METADATA_TEXT',
  'HAS_ANNOTATIONS',
  'HAS_FORMS',
  'HAS_INVISIBLE_CHARS',
  'TRUNCATED',
  'TOO_LARGE',
  'NO_TEXT_LAYER',
  'UNSUPPORTED_TYPE',
  'PARSE_ERROR',
  'SECRET_BLOCKED',
  /** Part of the text was replaced by [REDACTED:...]: a 32-byte value, a partial seed phrase or an xpub. */
  'SECRET_REDACTED',
]);
export type DocFlag = z.infer<typeof DocFlag>;

/** Flags that announce hidden content to the UI. */
const HIDDEN_KIND_FLAGS: readonly DocFlag[] = ['HAS_HIDDEN_TEXT', 'HAS_METADATA_TEXT', 'HAS_ANNOTATIONS', 'HAS_FORMS'];

export const DocBlock = z
  .strictObject({
    block_id: z.string().regex(/^b[1-9]\d*$/),
    text: z.string().min(1),
    /** 1-based PDF page, when known. */
    page: z.number().int().positive().optional(),
    visible: z.boolean(),
    /** e.g. "css:display-none", "pdf:render-mode-3", "pdf:white-text", "html:comment", "pdf:annotation". */
    hidden_reasons: z.array(z.string()),
  })
  .refine((b) => b.visible === (b.hidden_reasons.length === 0), {
    message: 'a block is visible exactly when it has no hidden reasons',
  });
export type DocBlock = z.infer<typeof DocBlock>;

export const NormalisedDoc = z
  .strictObject({
    version: z.literal(DOC_VERSION),
    doc_id: z.string().min(1),
    /** SHA-256 of the original bytes. */
    sha256: Sha256Hex,
    origin: DocOrigin,
    /** Sniffed from the bytes, never from the file name. Absent when the type is unsupported. */
    type: DocType.optional(),
    blocks: z.array(DocBlock),
    doc_flags: z.array(DocFlag),
    /** Set when a secret was found anywhere in the document (visible or hidden). Blocks are then empty. */
    blocked: z.strictObject({ kind: BlockKind }).optional(),
  })
  .superRefine((d, ctx) => {
    if (d.blocked && d.blocks.length > 0)
      ctx.addIssue({ code: 'custom', path: ['blocks'], message: 'a blocked document carries no text' });
    // H1 rule: hidden text is never silent; a hidden-text flag needs hidden text.
    const hidden = d.blocks.some((b) => !b.visible);
    if (hidden && !d.doc_flags.some((f) => HIDDEN_KIND_FLAGS.includes(f)))
      ctx.addIssue({ code: 'custom', path: ['doc_flags'], message: 'a hidden block needs a hidden-content flag' });
    if (d.doc_flags.includes('HAS_HIDDEN_TEXT') && !hidden)
      ctx.addIssue({ code: 'custom', path: ['doc_flags'], message: 'HAS_HIDDEN_TEXT without a hidden block' });
    const ids = new Set<string>();
    for (const b of d.blocks) {
      if (ids.has(b.block_id)) ctx.addIssue({ code: 'custom', path: ['blocks'], message: `duplicate block id ${b.block_id}` });
      ids.add(b.block_id);
    }
  });
export type NormalisedDoc = z.infer<typeof NormalisedDoc>;
