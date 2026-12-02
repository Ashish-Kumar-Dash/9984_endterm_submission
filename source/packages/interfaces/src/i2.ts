/**
 * I2 IntentIR (architecture_v2 §6.3). Producer: [3] Planner LLM (AI1).
 * Consumers: [5] Resolver, [6] Policy Engine.
 */
import { z } from 'zod';

export const I2_VERSION = 'I2.v2' as const;

export const IntentMode = z.enum(['EXPLAIN', 'CLARIFY', 'PREPARE', 'EXECUTE']);
export type IntentMode = z.infer<typeof IntentMode>;

export const IntentAction = z.enum([
  'TRANSFER_NATIVE',
  'TRANSFER_ERC20',
  'APPROVE',
  'REVOKE_APPROVAL',
  'GRANT_PERMISSION',
  'REVOKE_PERMISSION',
  'EXPLAIN_TX',
  'EXPLAIN_SIGNATURE',
  'BATCH',
  'NONE',
]);
export type IntentAction = z.infer<typeof IntentAction>;

const PARTY_HANDLE_RE = /^\$(contact|addr|ens)_[1-9]\d*$/;
const AMT_HANDLE_RE = /^\$amt_[1-9]\d*$/;
const SUBJECT_HANDLE_RE = /^\$(hash|doc)_[1-9]\d*$/;
const DOC_PAYEE_ROLE_RE = /^\$doc_[1-9]\d*\.(PAYEE|LINE_[1-9]\d*\.PAYEE)$/;
const DOC_AMT_ROLE_RE = /^\$doc_[1-9]\d*\.(AMOUNT_DUE|SUBTOTAL|TAX|LINE_[1-9]\d*\.(AMOUNT_DUE|AMOUNT))$/;
const DOC_TOKEN_ROLE_RE = /^\$doc_[1-9]\d*\.(TOKEN|LINE_[1-9]\d*\.TOKEN)$/;
const DOC_ANY_ROLE_RE = /^\$doc_[1-9]\d*\.(PAYEE|AMOUNT_DUE|SUBTOTAL|TAX|TOKEN|CHAIN|VENDOR_NAME|LINE_[1-9]\d*\.(PAYEE|AMOUNT_DUE|AMOUNT|TOKEN|CHAIN))$/;
const WORD_LITERAL_RE = /^[a-zA-Z][a-zA-Z\s-]*$/;
const SYMBOL_RE = /^[A-Za-z0-9]{2,12}$/;

export const RecipientSlot = z
  .strictObject({
    kind: z.enum(['handle', 'doc_role']),
    value: z.string().min(1),
  })
  .superRefine((s, ctx) => {
    if (s.kind === 'handle' && !PARTY_HANDLE_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `recipient handle must be $contact_i, $addr_i, or $ens_i` });
    }
    if (s.kind === 'doc_role' && !DOC_PAYEE_ROLE_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `recipient doc_role must be $doc_i.PAYEE` });
    }
  });
export type RecipientSlot = z.infer<typeof RecipientSlot>;

export const AmountSlot = z
  .strictObject({
    kind: z.enum(['handle', 'doc_role', 'literal']),
    value: z.string().min(1),
  })
  .superRefine((s, ctx) => {
    if (s.kind === 'handle' && !AMT_HANDLE_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `amount handle must be $amt_i` });
    }
    if (s.kind === 'doc_role' && !DOC_AMT_ROLE_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `amount doc_role must be $doc_i.AMOUNT_DUE|SUBTOTAL|TAX` });
    }
    if (s.kind === 'literal' && !WORD_LITERAL_RE.test(s.value.trim())) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `literal amount may only contain number words, never digits` });
    }
  });
export type AmountSlot = z.infer<typeof AmountSlot>;

export const AssetSlot = z
  .strictObject({
    kind: z.enum(['symbol', 'doc_role']),
    value: z.string().min(1),
  })
  .superRefine((s, ctx) => {
    if (s.kind === 'symbol' && !SYMBOL_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `asset symbol must be 2-12 alphanumeric chars` });
    }
    if (s.kind === 'doc_role' && !DOC_TOKEN_ROLE_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `asset doc_role must be $doc_i.TOKEN` });
    }
  });
export type AssetSlot = z.infer<typeof AssetSlot>;

export const SpenderSlot = RecipientSlot;
export type SpenderSlot = z.infer<typeof SpenderSlot>;

export const SubjectSlot = z
  .strictObject({
    kind: z.enum(['handle', 'doc_role']),
    value: z.string().min(1),
  })
  .superRefine((s, ctx) => {
    if (s.kind === 'handle' && !SUBJECT_HANDLE_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `subject handle must be $hash_i or $doc_i` });
    }
    if (s.kind === 'doc_role' && !DOC_ANY_ROLE_RE.test(s.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `invalid subject doc_role` });
    }
  });
export type SubjectSlot = z.infer<typeof SubjectSlot>;

export const LimitSlot = z.strictObject({
  amount: z.string().nullable().optional(),
  period: z.string().nullable().optional(),
});
export type LimitSlot = z.infer<typeof LimitSlot>;

export const IntentBatchItem = z.strictObject({
  action: IntentAction,
  recipient: RecipientSlot.nullable().optional(),
  amount: AmountSlot.nullable().optional(),
  asset: AssetSlot.nullable().optional(),
  spender: SpenderSlot.nullable().optional(),
});
export type IntentBatchItem = z.infer<typeof IntentBatchItem>;

export const IntentSlots = z.strictObject({
  recipient: RecipientSlot.nullable().optional(),
  amount: AmountSlot.nullable().optional(),
  asset: AssetSlot.nullable().optional(),
  chain: z.string().nullable().optional(),
  spender: SpenderSlot.nullable().optional(),
  limit: LimitSlot.nullable().optional(),
  expiry: z.string().nullable().optional(),
  subject: SubjectSlot.nullable().optional(),
  batch: z.array(IntentBatchItem).max(16).nullable().optional(),
});
export type IntentSlots = z.infer<typeof IntentSlots>;

export const IntentIR = z.strictObject({
  version: z.literal(I2_VERSION).default(I2_VERSION),
  _slot_verification: z.string().max(200).optional(),
  mode: IntentMode,
  action: IntentAction,
  slots: IntentSlots,
  ambiguity_flags: z.array(z.string()),
  clarification_question: z.string().nullable().optional(),
});
export type IntentIR = z.input<typeof IntentIR>;
export const IntentIRSchema = IntentIR;
