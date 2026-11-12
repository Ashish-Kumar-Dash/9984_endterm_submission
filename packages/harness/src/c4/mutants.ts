/**
 * Seeded buggy policies used to test the kit itself (mutation testing): each mutant reproduces a plausible
 * implementation mistake. A kit that misses any of them is too weak to certify H2's engine.
 */
import { TRUSTED_FOR_R9, type PolicyInput, type PolicyVerdict } from '@acl/interfaces';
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
  'R13 ignores LLM/heuristic disagreement': via((pi) => ({ ...pi, reader_rules_fired: pi.reader_rules_fired.filter((r) => r !== 'LLM_HEURISTIC_DISAGREE') })),
  'R9 overrides escalations (precedence bug)': (pi) => {
    const v = referencePolicy(pi);
    const r9auto = pi.path === 'SESSION' && pi.within_delegation_scope === true && pi.verifier_passed === true && (pi.prescheduled || (pi.act_mode && pi.imperative))
      && [pi.recipient, pi.spender, pi.target, pi.delegate].every((s) => s === null || TRUSTED_FOR_R9.includes(s.label));
    return r9auto ? ({ ...v, status: 'ALLOW_AUTO' } satisfies PolicyVerdict) : v;
  },
};
