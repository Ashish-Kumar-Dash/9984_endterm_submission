/**
 * Grammar-safe planner output schema (D-020). AI1's `IntentIR` (i2.ts) stays the runtime contract; its slot rules live in
 * superRefine, which `toJSONSchema` cannot carry, so a grammar generated from it lets llama-server emit any string in
 * every slot (E4: 25 lint findings). `IntentIRGrammar` has the same fields, but every slot is a discriminated union of
 * bounded patterns, every key is required (nullable), and every array is bounded. Contract, checked by a property test:
 * anything this grammar admits parses with `IntentIR` (outputs ⊆ runtime), so constrained decoding can only produce
 * intents the resolver accepts structurally.
 */
import { z } from 'zod';
import { IntentAction, IntentMode, type IntentIR } from './i2.ts';
import type { SanitizedIntake } from './i1.ts';

const N = '[1-9][0-9]{0,5}';
const pat = (re: string) => z.string().regex(new RegExp(`^${re}$`));
const WORDS = '[a-z]{2,12}([ -][a-z]{2,12}){0,5}';

/** Ambiguity flags the planner model may emit. LLM_FAILURE / PENDING_QUESTION are set by code only. */
export const PLANNER_AMBIGUITY_FLAGS = [
  'MISSING_RECIPIENT', 'MISSING_AMOUNT', 'MISSING_ASSET', 'MISSING_UNIT', 'MISSING_SPENDER', 'MISSING_PERIOD',
  'AMBIGUOUS_RECIPIENT', 'AMBIGUOUS_AMOUNT', 'AMBIGUOUS_ASSET', 'CONFLICTING_VALUES', 'UNSUPPORTED_ACTION', 'MULTIPLE_ACTIONS',
] as const;
/** Periods the resolver's parsePeriodToSeconds accepts without digits from the model. */
export const PLANNER_PERIODS = ['hour', 'day', 'week', 'month'] as const;

const handle = (kinds: string) => z.strictObject({ kind: z.literal('handle'), value: pat(`\\$(${kinds})_${N}`) });
const docRole = (roles: string) => z.strictObject({ kind: z.literal('doc_role'), value: pat(`\\$doc_${N}\\.(${roles})`) });

const batchItemGrammar = z.strictObject({
  action: IntentAction,
  recipient: z.discriminatedUnion('kind', [handle('contact|addr|ens'), docRole('PAYEE')]).nullable(),
  amount: z.discriminatedUnion('kind', [handle('amt'), docRole('AMOUNT_DUE|SUBTOTAL|TAX'), z.strictObject({ kind: z.literal('literal'), value: pat(WORDS) })]).nullable(),
  asset: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('symbol'), value: pat('[A-Z][A-Z0-9]{1,11}') }), docRole('TOKEN')]).nullable(),
  spender: handle('contact|addr|ens').nullable(),
});

export const IntentIRGrammar = z.strictObject({
  /** Written first, so the model verifies its slot choices before committing to mode/action (§5.4). */
  _slot_verification: z.string().max(200),
  mode: IntentMode,
  action: IntentAction,
  slots: z.strictObject({
    recipient: z.discriminatedUnion('kind', [handle('contact|addr|ens'), docRole('PAYEE')]).nullable(),
    amount: z.discriminatedUnion('kind', [handle('amt'), docRole('AMOUNT_DUE|SUBTOTAL|TAX'), z.strictObject({ kind: z.literal('literal'), value: pat(WORDS) })]).nullable(),
    asset: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('symbol'), value: pat('[A-Z][A-Z0-9]{1,11}') }), docRole('TOKEN')]).nullable(),
    chain: pat('[a-z][a-z0-9-]{0,31}').nullable(),
    /** A spender is never taken from a document (narrower than the runtime schema, on purpose). */
    spender: handle('contact|addr|ens').nullable(),
    limit: z.strictObject({
      amount: z.union([pat(`\\$amt_${N}`), z.literal('unlimited'), pat(WORDS)]).nullable(),
      period: z.enum(PLANNER_PERIODS).nullable(),
    }).nullable(),
    /**
     * How long a GRANT_PERMISSION lasts: the duration handle [1a] made of the user's "30 days", or a period word the
     * user typed ("a week"). Never digits from the model; the resolver checks the words are in the user's text.
     */
    expiry: z.union([pat(`\\$amt_${N}`), pat('((a|an|one) )?(hour|day|week|month)')]).nullable(),
    subject: z.discriminatedUnion('kind', [handle('hash|doc'), docRole('PAYEE|AMOUNT_DUE|SUBTOTAL|TAX|TOKEN|CHAIN|VENDOR_NAME')]).nullable(),
    batch: z.array(batchItemGrammar).max(16).nullable(),
  }),
  ambiguity_flags: z.array(z.enum(PLANNER_AMBIGUITY_FLAGS)).max(12),
  clarification_question: z.string().min(1).max(300).nullable(),
  version: z.literal('I2.v2'),
});
export type IntentIRGrammar = z.infer<typeof IntentIRGrammar>;

/** Every handle the intent references (incl. `$doc_n` behind `$doc_n.ROLE`). */
export function referencedHandles(intent: IntentIR): string[] {
  const out: string[] = [];
  const take = (v: string) => out.push(v.includes('.') ? v.slice(0, v.indexOf('.')) : v);
  const s = intent.slots;
  for (const r of [s.recipient, s.amount, s.asset, s.spender, s.subject]) if (r && r.kind !== 'literal' && r.kind !== 'symbol') take(r.value);
  if (s.limit?.amount?.startsWith('$')) take(s.limit.amount);
  if (s.expiry?.startsWith('$')) take(s.expiry);
  if (s.batch) {
    for (const item of s.batch) {
      for (const r of [item.recipient, item.amount, item.asset, item.spender]) {
        if (r && r.kind !== 'literal' && r.kind !== 'symbol') take(r.value);
      }
    }
  }
  return out;
}

export type IntentIntakeIssue = { handle: string; problem: 'UNDEFINED' | 'WRONG_KIND' };
/**
 * Planner output vs the intake it was given (H1): every referenced handle exists and fits its slot. A planner that
 * invents `$addr_9` or points `subject` at a contact fails here, before the resolver.
 */
export function checkIntentAgainstIntake(intent: IntentIR, intake: SanitizedIntake): IntentIntakeIssue[] {
  const byId = new Map(intake.handles.map((h) => [h.id, h.kind as string]));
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
  if (s.spender) expect(s.spender.value, s.spender.kind === 'doc_role' ? ['DOC'] : party);
  if (s.amount && s.amount.kind !== 'literal') expect(s.amount.value, s.amount.kind === 'doc_role' ? ['DOC'] : ['AMOUNT']);
  if (s.limit?.amount?.startsWith('$')) expect(s.limit.amount, ['AMOUNT']);
  if (s.expiry?.startsWith('$')) expect(s.expiry, ['AMOUNT']);
  if (s.asset?.kind === 'doc_role') expect(s.asset.value, ['DOC']);
  if (s.subject) expect(s.subject.value, s.subject.kind === 'doc_role' ? ['DOC'] : ['TX_HASH', 'DOC']);
  if (s.batch) {
    for (const item of s.batch) {
      if (item.recipient) expect(item.recipient.value, item.recipient.kind === 'doc_role' ? ['DOC'] : party);
      if (item.spender) expect(item.spender.value, item.spender.kind === 'doc_role' ? ['DOC'] : party);
      if (item.amount && item.amount.kind !== 'literal') expect(item.amount.value, item.amount.kind === 'doc_role' ? ['DOC'] : ['AMOUNT']);
      if (item.asset?.kind === 'doc_role') expect(item.asset.value, ['DOC']);
    }
  }
  return issues;
}
