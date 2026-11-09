/**
 * I4 PolicyVerdict (§6.4). Producer: [6] policy engine (H2 implementation, H1 spec). Consumers: [7], [10], [U].
 *
 * Extension over the §6.4 sketch (D-009): each fired rule records the outcome it contributed (`outcomes`), so the
 * verdict is self-checking: `status` must equal `combineOutcomes(outcomes)`, each outcome must be one the rule may
 * produce, and ALLOW_AUTO can only come from R9. `rule_ids` is kept as the flat list the sketch defines.
 */
import { z } from 'zod';
import { POLICY_STATUSES, POLICY_WARNINGS, RULE_IDS, RULE_OUTCOMES, combineOutcomes } from './rules.ts';
import { duplicates } from './primitives.ts';

export const PolicyStatusSchema = z.enum(POLICY_STATUSES);
export const RuleIdSchema = z.enum(RULE_IDS);

export const PolicyVerdict = z
  .strictObject({
    version: z.literal('I4.v2'),
    /** The request this verdict decides (AI1's I4 field): a verdict can never be replayed onto another request. */
    request_id: z.string().min(1),
    status: PolicyStatusSchema,
    rule_ids: z.array(RuleIdSchema),
    outcomes: z.array(z.strictObject({ rule_id: RuleIdSchema, status: PolicyStatusSchema, detail: z.string().max(200).optional() })),
    reason: z.string().min(1).max(500),
    clarification_question: z.string().min(1).max(500).optional(),
    warnings: z.array(z.enum(POLICY_WARNINGS)),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
    for (const d of duplicates(v.rule_ids)) issue(`duplicate rule id ${d}`, ['rule_ids']);
    const fired = new Set(v.outcomes.map((o) => o.rule_id));
    if (fired.size !== v.rule_ids.length || v.rule_ids.some((r) => !fired.has(r))) issue('rule_ids must equal the set of rules in outcomes', ['rule_ids']);
    v.outcomes.forEach((o, i) => {
      if (!RULE_OUTCOMES[o.rule_id].includes(o.status)) issue(`${o.rule_id} cannot produce ${o.status}`, ['outcomes', i]);
    });
    if (combineOutcomes(v.outcomes) !== v.status) issue(`status must equal combineOutcomes(outcomes) = ${combineOutcomes(v.outcomes)}`, ['status']);
    if (v.status === 'ALLOW_AUTO' && !v.outcomes.some((o) => o.rule_id === 'R9' && o.status === 'ALLOW_AUTO')) issue('ALLOW_AUTO only via R9', ['status']);
    if ((v.status === 'HALT_CLARIFY') !== (v.clarification_question !== undefined)) issue('clarification_question iff HALT_CLARIFY', ['clarification_question']);
  });
export type PolicyVerdict = z.infer<typeof PolicyVerdict>;
