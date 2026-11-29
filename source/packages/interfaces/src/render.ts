/**
 * RenderModel: what the confirmation screen displays, as data (§5.1). Producer: [U] (H2). Consumers: the approval
 * digest (§5.11) and oracle G8 (what you see is what you sign). Untrusted strings are marked so the UI renders them as
 * plain text in an "untrusted text" box (I-C2).
 */
import { z } from 'zod';
import { SecurityField } from './i5.ts';

export const SourceTag = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('USER') }),
  z.strictObject({ kind: z.literal('ADDRESS_BOOK'), contact_label: z.string() }),
  z.strictObject({ kind: z.literal('ADDRESS_BOOK_FROM_EXTERNAL'), contact_label: z.string(), origin_note: z.string() }),
  z.strictObject({ kind: z.literal('DOCUMENT'), doc_id: z.string(), sha256: z.string(), block_id: z.string(), line: z.number().int().positive().optional() }),
  z.strictObject({ kind: z.literal('CHAIN'), method: z.string() }),
  z.strictObject({ kind: z.literal('COMPUTED'), from: z.array(z.string()) }),
  z.strictObject({ kind: z.literal('AGENT_PROPOSED'), agent_id: z.string().optional() }),
]);
export type SourceTag = z.infer<typeof SourceTag>;

export const CONFIRMATION_KINDS = ['NONE', 'NORMAL', 'TAINT_EXPLICIT', 'BLIND_CHECK'] as const;
/**
 * The user's words corrected themselves, asked to explain / simulate / estimate the action, or hedged (request-shape.ts
 * `wordsCheck`, BUGS #41). Part of the render model, so the approval digest binds it: the page cannot drop it, and the
 * flow refuses an approval without the user's separate "Yes, send it" (RequestFlow.approve, confirm-gate.ts).
 */
export const WORDS_CHECK_KINDS = ['CORRECTION', 'EXPLAIN', 'HEDGE'] as const;
export const WordsCheck = z.strictObject({ kind: z.enum(WORDS_CHECK_KINDS), words: z.string().max(40) });
export type WordsCheck = z.infer<typeof WordsCheck>;

export const RenderModel = z.strictObject({
  version: z.literal('RM.v1'),
  request_id: z.string().min(1),
  fields: z.array(z.strictObject({
    key: SecurityField,
    canonical: z.string().min(1),
    display: z.string().min(1),
    source: SourceTag,
    untrusted: z.boolean(),
  })),
  warnings: z.array(z.string()),
  assertions_plain: z.array(z.string()),
  public_disclosure: z.array(z.string()),
  confirmation: z.enum(CONFIRMATION_KINDS),
  max_fee_cap_wei: z.string().regex(/^\d+$/).optional(),
  words_check: WordsCheck.optional(),
});
export type RenderModel = z.infer<typeof RenderModel>;
