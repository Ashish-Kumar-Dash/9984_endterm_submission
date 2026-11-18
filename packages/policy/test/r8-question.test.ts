/**
 * README known limit 5: R8's question was one fixed line, "Some details are missing or conflicting. Please provide
 * them.", whatever was missing or conflicting. It now names the value, still in fixed words (never model text).
 */
import { describe, expect, it } from 'vitest';
import { ADDR, type PolicyInput } from '@acl/interfaces';
import { evaluatePolicy } from '../src/index.ts';

const slot = (value: string) => ({ value, label: 'USER' as const, selected_by: null, from_hidden_block: false, pasted: false });
const BASE: PolicyInput = {
  version: 'PI.v1', request_id: 'req-1', mode: 'EXECUTE', action: 'TRANSFER_ERC20', path: 'PER_ACTION', act_mode: false, imperative: true, prescheduled: false,
  configured_chain_id: 11155111, requested_chain_ids: [11155111],
  recipient: slot(ADDR.vendor), spender: null, delegate: null, target: null, amount: slot('10000000'),
  token: { address: ADDR.usdc, in_registry: true, has_descriptor: true },
  limits: { token: ADDR.usdc, per_tx: '100000000', daily_remaining: '80000000', hard_cap: '1000000000', approve_max: '60000000' },
  approval: null, permission_change: null, within_delegation_scope: null, verifier_passed: null, drift: 'NONE',
  ambiguity_flags: [], conflict_flags: [], reader_rules_fired: [], lookalike_of_known: false, lookalike_domain: false, first_time_recipient: false,
  contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
};
const ask = (patch: Partial<PolicyInput>) => {
  const v = evaluatePolicy({ ...BASE, ...patch } as PolicyInput);
  expect(v.status).toBe('HALT_CLARIFY');
  return v.clarification_question!;
};

describe('R8 says which value it asks about', () => {
  it('names a conflict by its field', () => {
    expect(ask({ conflict_flags: ['CONFLICTING_VALUES', 'CONFLICTING_VALUES:recipient'] })).toBe('Please check who to pay: your message names more than one recipient.');
    expect(ask({ conflict_flags: ['CONFLICTING_VALUES', 'CONFLICTING_VALUES:token_action'] })).toContain('the token, which does not fit the kind of transfer');
    expect(ask({ conflict_flags: ['CONFLICTING_VALUES', 'CONFLICTING_VALUES:amount_document'] })).toContain('differs from the document');
  });

  it('names a missing slot', () => {
    expect(ask({ recipient: null })).toBe('Please check who to pay.');
    expect(ask({ amount: null })).toBe('Please check how much.');
  });

  it('names an ambiguity flag, and lists several at once without repeats', () => {
    expect(ask({ ambiguity_flags: ['AMBIGUOUS_NUMBER'] })).toContain('the exact amount');
    const q = ask({ recipient: null, ambiguity_flags: ['CONTACT_AMBIGUOUS', 'RESOLVER_HALT'], conflict_flags: ['CONFLICTING_VALUES', 'CONFLICTING_VALUES:amount', 'CONFLICTING_VALUES:amount'] });
    expect(q).toBe('Please check who to pay; the amount, which cannot be sent exactly in that token; which contact you mean, since more than one matches.');
  });

  it('keeps the general line when nothing more specific is known', () => {
    expect(ask({ conflict_flags: ['CONFLICTING_VALUES'] })).toBe('Some details are missing or conflicting. Please provide them.');
  });

  it('a question from a rule that comes first in the order still wins', () => {
    expect(ask({ drift: 'ONCE', recipient: null })).toBe('A value is different from what you said earlier. Which one should be used?');
  });

  it('clarification_hint never changes Decision outcome and only supplies fallback question text', () => {
    const withoutHint = evaluatePolicy({ ...BASE, ambiguity_flags: ['RESOLVER_HALT'] });
    const withHint = evaluatePolicy({ ...BASE, ambiguity_flags: ['RESOLVER_HALT'], clarification_hint: 'Confirm FX quote?' });
    expect(withHint.status).toBe(withoutHint.status);
    expect(withHint.rule_ids).toEqual(withoutHint.rule_ids);
    expect(withHint.outcomes).toEqual(withoutHint.outcomes);
    expect(withHint.warnings).toEqual(withoutHint.warnings);
    expect(withHint.clarification_question).toBe('Confirm FX quote?');
    // On a non-halting input, clarification_hint has zero effect on status or question.
    const okBase = evaluatePolicy(BASE);
    const okHint = evaluatePolicy({ ...BASE, clarification_hint: 'Ignored hint' });
    expect(okHint).toEqual(okBase);
  });
});
