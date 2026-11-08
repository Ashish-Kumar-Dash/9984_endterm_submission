/**
 * I1 SanitizedIntake (§6.1). Producer: [1a] sanitiser (AI2). Consumers: [2], [3], [5], [U].
 * The planner may see `text`, handle ids/kinds, contact display labels and amount units; never ADDRESS/TX_HASH/DOC values.
 */
import { z } from 'zod';
import { Address, AsciiDecimal, DocOrigin, HANDLE_TOKEN_GLOBAL, Hex32, Sha256Hex, duplicates, eip55Status, handleRe } from './primitives.ts';

const id = (k: Parameters<typeof handleRe>[0]) => z.string().regex(handleRe(k));

export const Handle = z.discriminatedUnion('kind', [
  z.strictObject({
    id: id('addr'), kind: z.literal('ADDRESS'), value: Address,
    eip55: z.enum(['CHECKSUMMED', 'UNCHECKSUMMED']), label: z.literal('USER'),
  }),
  z.strictObject({ id: id('ens'), kind: z.literal('ENS'), value: z.string().min(3).max(255), label: z.literal('USER') }),
  z.strictObject({
    id: id('amt'), kind: z.literal('AMOUNT'), raw: z.string().min(1).max(64), decimal: AsciiDecimal,
    unit: z.string().min(1).max(16).optional(), label: z.literal('USER'),
  }),
  z.strictObject({ id: id('hash'), kind: z.literal('TX_HASH'), value: Hex32, label: z.literal('USER') }),
  z.strictObject({
    id: id('contact'), kind: z.literal('CONTACT'), contact_id: z.string().min(1), display_label: z.string().min(1).max(64),
    label: z.enum(['ADDRESS_BOOK', 'ADDRESS_BOOK_FROM_EXTERNAL']),
  }),
  z.strictObject({
    id: id('doc'), kind: z.literal('DOC'), doc_id: z.string().min(1), sha256: Sha256Hex, origin: DocOrigin,
    label: z.literal('UNTRUSTED_EXTERNAL'),
  }),
]);
export type Handle = z.infer<typeof Handle>;

export const BLOCK_KINDS = ['BIP39', 'PRIVATE_KEY', 'XPRV', 'KEYSTORE', 'REGISTRY_SECRET'] as const;
export const I1_FLAGS = [
  'ZERO_WIDTH_REMOVED', 'BIDI_REMOVED', 'TAG_CHARS_REMOVED', 'VARIATION_SELECTORS_REMOVED', 'SOFT_HYPHEN_REMOVED',
  'MIXED_SCRIPT', 'NON_ASCII_DIGIT', 'SUPERSCRIPT_OR_FRACTION', 'LOOKALIKE_PUNCTUATION', 'AMBIGUOUS_NUMBER',
  'BAD_CHECKSUM_ADDRESS', 'ENS_INVALID', 'PASTE_QUARANTINED', 'PARTIAL_SEED_REDACTED', 'XPUB_REDACTED',
  'HEX32_PENDING', 'CROSS_TURN_SECRET', 'HANDLE_TOKEN_NEUTRALISED', 'LENGTH_CAPPED',
] as const;

export const PendingQuestion = z.strictObject({
  kind: z.literal('IS_THIS_A_TX_HASH'),
  /** Opaque reference; must not be reversible to the value (e.g. HMAC with a per-launch key). */
  ref: z.string().regex(/^hex32:[0-9a-f]{64}$/),
  placeholder: z.string().regex(/^\[PENDING_HEX32_[1-9][0-9]{0,5}\]$/),
});

export const MAX_INTAKE_TEXT = 8_000;
const RAW_ADDRESS_IN_TEXT = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const RAW_HEX32_IN_TEXT = /(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/;

export const SanitizedIntakeShape = z.strictObject({
  version: z.literal('I1.v2'),
  request_id: z.string().min(1).max(128),
  turn: z.number().int().nonnegative(),
  text: z.string().max(MAX_INTAKE_TEXT),
  handles: z.array(Handle).max(256),
  blocked: z.strictObject({ kind: z.enum(BLOCK_KINDS), count: z.number().int().positive() }).optional(),
  pending_questions: z.array(PendingQuestion).max(16),
  flags: z.array(z.enum(I1_FLAGS)),
});

export const SanitizedIntake = SanitizedIntakeShape.superRefine((v, ctx) => {
  const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
  if (v.blocked) {
    if (v.text !== '') issue('blocked intake must have empty text', ['text']);
    if (v.handles.length) issue('blocked intake must have no handles', ['handles']);
    if (v.pending_questions.length) issue('blocked intake must have no pending questions', ['pending_questions']);
  }
  const ids = v.handles.map((h) => h.id);
  for (const d of duplicates(ids)) issue(`duplicate handle id ${d}`, ['handles']);
  const defined = new Set(ids);
  for (const tok of v.text.match(HANDLE_TOKEN_GLOBAL) ?? []) {
    if (!defined.has(tok)) issue(`handle token ${tok} in text is not defined (forged or neutralisation missed)`, ['text']);
  }
  // Raw values never reach the planner (I-B1, I-B7): the sanitiser must have replaced them with handles/placeholders.
  if (RAW_ADDRESS_IN_TEXT.test(v.text)) issue('raw address in text; must be an $addr handle', ['text']);
  if (RAW_HEX32_IN_TEXT.test(v.text)) issue('raw 32-byte hex in text; must be $hash or a pending placeholder', ['text']);
  v.handles.forEach((h, i) => {
    if (h.kind === 'ADDRESS' && eip55Status(h.value) !== h.eip55) issue(`eip55 status mismatch for ${h.id}`, ['handles', i, 'eip55']);
  });
  const ph = v.pending_questions.map((q) => q.placeholder);
  for (const d of duplicates(ph)) issue(`duplicate placeholder ${d}`, ['pending_questions']);
  for (const p of ph) if (!v.text.includes(p)) issue(`placeholder ${p} not present in text`, ['pending_questions']);
  if (v.pending_questions.length && !v.flags.includes('HEX32_PENDING')) issue('pending hex32 question requires HEX32_PENDING flag', ['flags']);
});
export type SanitizedIntake = z.infer<typeof SanitizedIntake>;

/** What the planner is allowed to see of an intake (§6.1): ids, kinds, contact labels, amount units. */
export function plannerView(i: SanitizedIntake): { text: string; handles: Array<{ id: string; kind: Handle['kind']; display_label?: string; unit?: string }> } {
  if (i.blocked) throw new Error('blocked intake never reaches the planner');
  return {
    text: i.text,
    handles: i.handles.map((h) =>
      h.kind === 'CONTACT' ? { id: h.id, kind: h.kind, display_label: h.display_label }
        : h.kind === 'AMOUNT' && h.unit !== undefined ? { id: h.id, kind: h.kind, unit: h.unit }
          : { id: h.id, kind: h.kind }),
  };
}
