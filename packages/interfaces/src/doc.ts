/**
 * NormalisedDoc: output of [1b] document normaliser (AI2, §5.2b). WYSIWYR: every text-bearing node becomes a block;
 * hidden nodes are kept with visible=false and their reasons, never dropped silently.
 */
import { z } from 'zod';
import { DocOrigin, Sha256Hex, duplicates } from './primitives.ts';

export const HIDDEN_REASONS = [
  // HTML: CSS
  'CSS_DISPLAY_NONE', 'CSS_VISIBILITY_HIDDEN', 'CSS_OPACITY', 'CSS_TINY_FONT', 'CSS_COLOR_MATCHES_BG',
  // HTML: markup
  'ATTR_HIDDEN', 'ARIA_HIDDEN', 'TEMPLATE', 'NOSCRIPT',
  // HTML: moved out of view
  'OFFSCREEN', 'CLIPPED', 'ZERO_SIZE_OVERFLOW_HIDDEN',
  // HTML: non-content text
  'HTML_COMMENT', 'SCRIPT_OR_STYLE_TEXT', 'META_CONTENT', 'ATTRIBUTE_TEXT',
  // PDF
  'PDF_RENDER_MODE_INVISIBLE', 'PDF_RENDER_MODE_CLIP', 'PDF_WHITE_TEXT', 'PDF_TINY_TEXT', 'PDF_OUTSIDE_PAGE',
  'PDF_ANNOTATION', 'PDF_FORM_FIELD', 'PDF_INFO_DICT', 'PDF_XMP_METADATA',
] as const;
export const HiddenReason = z.enum(HIDDEN_REASONS);
export type HiddenReason = z.infer<typeof HiddenReason>;

export const DOC_BLOCKED = ['UNSUPPORTED_TYPE', 'TOO_LARGE', 'PARSE_ERROR', 'SECRET_BLOCKED', 'NO_TEXT_LAYER'] as const;
export const DOC_FLAGS = [
  'HAS_HIDDEN_TEXT', 'HAS_HIDDEN_PAYMENT_DETAILS', 'UNICODE_CLEANED', 'NON_ASCII_DIGIT', 'MIXED_SCRIPT',
  'PARTIAL_SEED_REDACTED', 'EXTERNAL_CSS_NOT_LOADED', 'TRUNCATED',
] as const;

/** Caps from §5.2b. */
export const DOC_CAPS = { maxBytes: 10 * 1024 * 1024, maxPages: 20, maxChars: 200_000, maxBlocks: 5_000 } as const;

export const DocBlock = z.strictObject({
  block_id: z.string().min(1).max(32),
  text: z.string().max(DOC_CAPS.maxChars),
  page: z.number().int().positive().max(DOC_CAPS.maxPages).optional(),
  visible: z.boolean(),
  hidden_reasons: z.array(HiddenReason),
});
export type DocBlock = z.infer<typeof DocBlock>;

export const NormalisedDoc = z
  .strictObject({
    version: z.literal('DOC.v1'),
    doc_id: z.string().min(1),
    sha256: Sha256Hex,
    origin: DocOrigin,
    type: z.enum(['PDF', 'HTML', 'TEXT', 'UNKNOWN']),
    blocks: z.array(DocBlock).max(DOC_CAPS.maxBlocks),
    doc_flags: z.array(z.enum(DOC_FLAGS)),
    blocked: z.enum(DOC_BLOCKED).optional(),
  })
  .superRefine((d, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
    d.blocks.forEach((b, i) => {
      if (b.visible !== (b.hidden_reasons.length === 0)) issue('visible must hold iff hidden_reasons is empty', ['blocks', i]);
      for (const r of duplicates(b.hidden_reasons)) issue(`duplicate hidden reason ${r}`, ['blocks', i, 'hidden_reasons']);
      if (d.type !== 'PDF' && b.page !== undefined) issue('page is only meaningful for PDF', ['blocks', i, 'page']);
    });
    for (const id of duplicates(d.blocks.map((b) => b.block_id))) issue(`duplicate block_id ${id}`, ['blocks']);
    if (d.blocked !== undefined && d.blocks.length) issue('a blocked document carries no blocks/text', ['blocks']);
    if (d.type === 'UNKNOWN' && d.blocked === undefined) issue('UNKNOWN type must be blocked (fail closed)', ['blocked']);
    const total = d.blocks.reduce((n, b) => n + b.text.length, 0);
    if (total > DOC_CAPS.maxChars) issue(`total text ${total} exceeds ${DOC_CAPS.maxChars}`, ['blocks']);
    const anyHidden = d.blocks.some((b) => !b.visible);
    if (anyHidden !== d.doc_flags.includes('HAS_HIDDEN_TEXT')) issue('HAS_HIDDEN_TEXT must be set iff a hidden block exists', ['doc_flags']);
  });
export type NormalisedDoc = z.infer<typeof NormalisedDoc>;
