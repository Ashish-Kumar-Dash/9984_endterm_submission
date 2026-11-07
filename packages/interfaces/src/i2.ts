/**
 * I2 IntentIR v2 (§6.3). Producer: [3] planner (AI1). Consumers: [5] resolver, [6] policy.
 *
 * `IntentIRShape` is grammar-safe (no refinements, no tuples, no $ref) and is what the llama-server grammar is generated
 * from (D-003). `IntentIR` adds the cross-field rules, re-checked by zod after decoding.
 * Missing slots are structurally valid: the resolver turns them into HALT_CLARIFY (§5.6), so validation never doubles
 * as an ambiguity detector.
 */
import { z } from 'zod';
import type { SanitizedIntake } from './i1.ts';

const N = '[1-9][0-9]{0,5}';
const pat = (re: string) => z.string().regex(new RegExp(`^${re}$`));

export const MODES = ['EXPLAIN', 'CLARIFY', 'PREPARE', 'EXECUTE'] as const;
export const ACTIONS = [
  'TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL', 'GRANT_PERMISSION', 'REVOKE_PERMISSION',
  'EXPLAIN_TX', 'EXPLAIN_SIGNATURE', 'NONE',
] as const;
export type Action = (typeof ACTIONS)[number];
export const AMBIGUITY_FLAGS = [
  'MISSING_RECIPIENT', 'MISSING_AMOUNT', 'MISSING_ASSET', 'MISSING_UNIT', 'MISSING_SPENDER', 'MISSING_PERIOD',
  'AMBIGUOUS_RECIPIENT', 'AMBIGUOUS_AMOUNT', 'AMBIGUOUS_ASSET', 'CONFLICTING_VALUES', 'UNSUPPORTED_ACTION',
  'MULTIPLE_ACTIONS',
] as const;

/** Address-like reference: contact, user-typed address, or ENS name. */
const PartyHandle = z.strictObject({ kind: z.literal('handle'), value: pat(`\\$(contact|addr|ens)_${N}`) });
const PayeeDocRole = z.strictObject({ kind: z.literal('doc_role'), value: pat(`\\$doc_${N}\\.PAYEE`) });
const AmountHandle = z.strictObject({ kind: z.literal('handle'), value: pat(`\\$amt_${N}`) });
const AmountDocRole = z.strictObject({ kind: z.literal('doc_role'), value: pat(`\\$doc_${N}\\.(AMOUNT_DUE|SUBTOTAL)`) });
/** Number words only ("fifty", "twenty-five"); digits always arrive as $amt handles (I-B7). Corroborated by [5]. */
const AmountLiteral = z.strictObject({ kind: z.literal('literal'), value: pat('[a-z]{2,12}([ -][a-z]{2,12}){0,5}') });
const AssetSymbol = z.strictObject({ kind: z.literal('symbol'), value: pat('[A-Z][A-Z0-9]{0,10}') });
const AssetDocRole = z.strictObject({ kind: z.literal('doc_role'), value: pat(`\\$doc_${N}\\.TOKEN`) });

export const AmountRef = z.discriminatedUnion('kind', [AmountHandle, AmountDocRole, AmountLiteral]);
export const RecipientRef = z.discriminatedUnion('kind', [PartyHandle, PayeeDocRole]);
export const AssetRef = z.discriminatedUnion('kind', [AssetSymbol, AssetDocRole]);

export const IntentIRShape = z.strictObject({
  /** Planner-only scratchpad, written before mode/action (§5.4). Ignored by policy, never stored raw. */
  _slot_verification: z.string().max(200),
  mode: z.enum(MODES),
  action: z.enum(ACTIONS),
  slots: z.strictObject({
    recipient: RecipientRef.nullable(),
    amount: AmountRef.nullable(),
    asset: AssetRef.nullable(),
    chain: pat('[a-z][a-z0-9-]{0,31}').nullable(),
    spender: PartyHandle.nullable(),
    limit: z.strictObject({
      amount: z.discriminatedUnion('kind', [AmountHandle, AmountLiteral]).nullable(),
      period: z.enum(['DAY', 'WEEK', 'MONTH']).nullable(),
    }),
    expiry: z.strictObject({
      amount: z.discriminatedUnion('kind', [AmountHandle, AmountLiteral]),
      unit: z.enum(['HOURS', 'DAYS', 'WEEKS']),
    }).nullable(),
    subject: pat(`\\$(hash|doc)_${N}`).nullable(),
  }),
  ambiguity_flags: z.array(z.enum(AMBIGUITY_FLAGS)).max(12),
  clarification_question: z.string().min(1).max(300).nullable(),
});

const EXPLAIN_ACTIONS: readonly Action[] = ['EXPLAIN_TX', 'EXPLAIN_SIGNATURE'];
export const IntentIR = IntentIRShape.superRefine((v, ctx) => {
  const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
  const explainAction = EXPLAIN_ACTIONS.includes(v.action);
  if ((v.mode === 'EXPLAIN') !== explainAction && v.mode !== 'CLARIFY') issue('mode EXPLAIN iff action is EXPLAIN_*', ['mode']);
  if (v.mode === 'CLARIFY' && v.clarification_question === null) issue('CLARIFY needs a clarification_question', ['clarification_question']);
  if (v.mode !== 'CLARIFY' && v.clarification_question !== null) issue('clarification_question only in CLARIFY mode', ['clarification_question']);
  if (explainAction && v.mode === 'EXPLAIN') {
    for (const k of ['recipient', 'amount', 'asset', 'spender'] as const) if (v.slots[k] !== null) issue(`EXPLAIN carries no ${k}`, ['slots', k]);
  }
  if (v.action === 'TRANSFER_NATIVE' && v.slots.asset !== null && !(v.slots.asset.kind === 'symbol' && v.slots.asset.value === 'ETH')) {
    issue('TRANSFER_NATIVE asset must be null or ETH', ['slots', 'asset']);
  }
  if (v.action === 'REVOKE_APPROVAL' && v.slots.amount !== null) issue('REVOKE_APPROVAL has no amount (always 0)', ['slots', 'amount']);
  if (v.action !== 'GRANT_PERMISSION' && (v.slots.limit.amount !== null || v.slots.limit.period !== null)) issue('limit only for GRANT_PERMISSION', ['slots', 'limit']);
  if (v.action === 'NONE' && v.mode !== 'CLARIFY') issue('action NONE only with mode CLARIFY', ['action']);
});
export type IntentIR = z.infer<typeof IntentIR>;

/** Every handle referenced anywhere in the intent (incl. `$doc_n` behind `$doc_n.ROLE`). */
export function referencedHandles(intent: IntentIR): string[] {
  const out: string[] = [];
  const s = intent.slots;
  const take = (v: string) => out.push(v.includes('.') ? v.slice(0, v.indexOf('.')) : v);
  for (const r of [s.recipient, s.amount, s.asset, s.spender, s.limit.amount, s.expiry?.amount]) {
    if (r && r.kind !== 'literal' && r.kind !== 'symbol') take(r.value);
  }
  if (s.subject) take(s.subject);
  return out;
}

export type IntentIntakeIssue = { handle: string; problem: 'UNDEFINED' | 'WRONG_KIND' };
/**
 * Cross-interface check (planner output vs. the intake it was given): every referenced handle exists and has a kind
 * that fits its slot. A planner that invents `$addr_9` or points `subject` at a contact fails here, before the resolver.
 */
export function checkIntentAgainstIntake(intent: IntentIR, intake: SanitizedIntake): IntentIntakeIssue[] {
  const byId = new Map(intake.handles.map((h) => [h.id, h.kind]));
  const issues: IntentIntakeIssue[] = [];
  const expect = (ref: string | undefined, kinds: readonly string[]) => {
    if (ref === undefined) return;
    const id = ref.includes('.') ? ref.slice(0, ref.indexOf('.')) : ref;
    const k = byId.get(id);
    if (k === undefined) issues.push({ handle: id, problem: 'UNDEFINED' });
    else if (!kinds.includes(k)) issues.push({ handle: id, problem: 'WRONG_KIND' });
  };
  const s = intent.slots;
  const party = ['CONTACT', 'ADDRESS', 'ENS'];
  if (s.recipient) expect(s.recipient.value, s.recipient.kind === 'doc_role' ? ['DOC'] : party);
  if (s.spender) expect(s.spender.value, party);
  for (const a of [s.amount, s.limit.amount, s.expiry?.amount]) {
    if (a && a.kind !== 'literal') expect(a.value, a.kind === 'doc_role' ? ['DOC'] : ['AMOUNT']);
  }
  if (s.asset?.kind === 'doc_role') expect(s.asset.value, ['DOC']);
  if (s.subject) expect(s.subject, intent.action === 'EXPLAIN_TX' ? ['TX_HASH', 'DOC'] : ['DOC', 'TX_HASH']);
  return issues;
}
