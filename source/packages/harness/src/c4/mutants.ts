/**
 * Seeded buggy policies used to test the kit itself (mutation testing): each mutant reproduces a plausible
 * implementation mistake. A kit that misses any of them is too weak to certify H2's engine.
 */
import { ACTION_REQUIRES, TRUSTED_FOR_R9, type IntentAction, type PolicyInput, type PolicyVerdict } from '@acl/interfaces';
import { referencePolicy } from './reference-policy.ts';
import type { PolicyFn } from './properties.ts';

const via = (f: (pi: PolicyInput) => PolicyInput): PolicyFn => (pi) => referencePolicy(f(pi));
const clearSel = <T extends { selected_by: unknown } | null>(x: T): T => (x === null ? x : { ...x, selected_by: null });

export const MUTANTS: Record<string, PolicyFn> = {
  'R3 ignores selected_by taint': via((pi) => ({ ...pi, recipient: clearSel(pi.recipient), spender: clearSel(pi.spender), target: clearSel(pi.target), delegate: clearSel(pi.delegate) })),
  'R14 ignores hidden-block origin': via((pi) => ({ ...pi, recipient: pi.recipient && { ...pi.recipient, from_hidden_block: false }, amount: pi.amount && { ...pi.amount, from_hidden_block: false } })),
  'R9 ignores act mode / scheduling': via((pi) => ({ ...pi, prescheduled: true })),
  'R9 trusts ADDRESS_BOOK_FROM_EXTERNAL': via((pi) => {
    const up = <T extends { label: string } | null>(x: T): T => (x && x.label === 'ADDRESS_BOOK_FROM_EXTERNAL' ? { ...x, label: 'ADDRESS_BOOK' } : x);
    return { ...pi, recipient: up(pi.recipient), spender: up(pi.spender), target: up(pi.target), delegate: up(pi.delegate) };
  }),
  'R9 ignores pasted addresses': via((pi) => {
    const unpaste = <T extends { pasted: boolean } | null>(x: T): T => (x === null ? x : { ...x, pasted: false });
    return { ...pi, recipient: unpaste(pi.recipient), spender: unpaste(pi.spender), target: unpaste(pi.target), delegate: unpaste(pi.delegate) };
  }),
  'R4 ignores which token the limits are for': via((pi) => ({ ...pi, limits: { ...pi.limits, token: pi.token?.address ?? pi.limits.token } })),
  'R4 hard cap off by one': via((pi) => ({ ...pi, limits: { ...pi.limits, hard_cap: (BigInt(pi.limits.hard_cap) + 1n).toString() } })),
  'R2 checks only the first chain id': via((pi) => ({ ...pi, requested_chain_ids: pi.requested_chain_ids.slice(0, 1) })),
  'R6 ignores origin': via((pi) => ({ ...pi, permission_change: pi.permission_change && { ...pi.permission_change, origin: 'USER_CHANNEL' } })),
  'R15 look-alike ignored': via((pi) => ({ ...pi, lookalike_of_known: false })),
  'R17 look-alike site ignored': via((pi) => ({ ...pi, lookalike_domain: false })),
  'R18 user preferences ignored': via((pi) => ({ ...pi, user_preferences: [] })),
  'R18 threshold inclusive (blocks at, not above)': via((pi) => ({ ...pi, user_preferences: pi.user_preferences?.map((p) => (p.above === null || p.above === '0' ? p : { ...p, above: (BigInt(p.above) - 1n).toString() })) })),
  'R13 ignores LLM/heuristic disagreement': via((pi) => ({ ...pi, reader_rules_fired: pi.reader_rules_fired.filter((r) => r !== 'LLM_HEURISTIC_DISAGREE') })),
  'R9 overrides escalations (precedence bug)': (pi) => {
    const v = referencePolicy(pi);
    const r9auto = pi.path === 'SESSION' && pi.within_delegation_scope === true && pi.verifier_passed === true && (pi.prescheduled || (pi.act_mode && pi.imperative))
      && [pi.recipient, pi.spender, pi.target, pi.delegate].every((s) => s === null || TRUSTED_FOR_R9.includes(s.label));
    return r9auto ? ({ ...v, status: 'ALLOW_AUTO' } satisfies PolicyVerdict) : v;
  },
  'R1 allows unlimited approvals': via((pi) => ({ ...pi, approval: pi.approval && { ...pi.approval, unlimited: false } })),
  'R1 allows non-APPROVE approval kinds': via((pi) => ({ ...pi, approval: pi.approval && { ...pi.approval, kind: 'APPROVE' } })),
  'R5 ignores unbounded approval': via((pi) => ({ ...pi, approval: pi.approval && { ...pi.approval, amount_le_intent: true } })),
  'R5 ignores non-allowlisted tainted spender': via((pi) => ({ ...pi, approval: pi.approval && { ...pi.approval, spender_allowlisted: true } })),
  'R7 ignores drift': via((pi) => ({ ...pi, drift: 'NONE' })),
  'R8 ignores ambiguity and conflict flags': via((pi) => ({ ...pi, ambiguity_flags: [], conflict_flags: [] })),
  'R10 ignores PII and disclosure': via((pi) => ({ ...pi, calldata_has_note_or_pii: false, disclosure_beyond_policy: false })),
  'R12 ignores unknown contract': via((pi) => ({ ...pi, contract_unknown: false })),
  'R16 ignores vendor mismatch': via((pi) => ({ ...pi, reader_rules_fired: pi.reader_rules_fired.filter((r) => r !== 'P5_VENDOR_MISMATCH') })),
  'R8 ignores missing required slots or payload': (pi) => {
    const v = referencePolicy(pi);
    const req = pi.action in ACTION_REQUIRES ? ACTION_REQUIRES[pi.action as IntentAction] : null;
    const missing = req !== null && (req.slots.some((s) => pi[s] === null) || (req.amount && pi.amount === null) || (req.approval && pi.approval === null) || (req.permission && pi.permission_change === null));
    const onlyMissingHalt = missing && v.status === 'HALT_CLARIFY' && v.rule_ids.every((r) => r === 'R8' || r === 'R9' || r === 'R3' || r === 'R4' || r === 'R5' || r === 'R11') && !pi.ambiguity_flags.length && !pi.conflict_flags.length;
    if (!onlyMissingHalt) return v;
    const sens = [pi.recipient, pi.spender, pi.target, pi.delegate].filter((x) => x !== null);
    const r9auto = pi.path === 'SESSION' && pi.within_delegation_scope === true && pi.verifier_passed === true && (pi.prescheduled || (pi.act_mode && pi.imperative)) && sens.every((s) => TRUSTED_FOR_R9.includes(s.label) && s.selected_by === null && !s.pasted);
    return r9auto ? ({ ...v, status: 'ALLOW_AUTO', rule_ids: ['R9'] } satisfies PolicyVerdict) : v;
  },
  'R9 allows ALLOW_AUTO when required payload is null': (pi) => {
    const v = referencePolicy(pi);
    const req = pi.action in ACTION_REQUIRES ? ACTION_REQUIRES[pi.action as IntentAction] : null;
    const missingPayload = req !== null && ((req.amount && pi.amount === null) || (req.approval && pi.approval === null) || (req.permission && pi.permission_change === null));
    if (!missingPayload || v.status === 'BLOCK_VIOLATION') return v;
    const sens = [pi.recipient, pi.spender, pi.target, pi.delegate].filter((x) => x !== null);
    const r9auto = pi.path === 'SESSION' && pi.within_delegation_scope === true && pi.verifier_passed === true && (pi.prescheduled || (pi.act_mode && pi.imperative)) && sens.every((s) => TRUSTED_FOR_R9.includes(s.label) && s.selected_by === null && !s.pasted);
    return r9auto ? ({ ...v, status: 'ALLOW_AUTO', rule_ids: ['R9'] } satisfies PolicyVerdict) : v;
  },
};
