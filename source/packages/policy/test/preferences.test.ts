import { describe, expect, it } from 'vitest';
import { ADDR, PolicyVerdict, type PolicyInput, type UserPreference } from '@acl/interfaces';
import { PREFERENCE_DETAIL, evaluatePolicy, preferenceMatches } from '../src/index.ts';

const slot = (value: string, label: 'USER' | 'ADDRESS_BOOK' | 'AGENT_PROPOSED' = 'ADDRESS_BOOK') => ({ value, label, selected_by: null, from_hidden_block: false, pasted: false });

/** 0.5 ETH to Alice, per action, inside every limit. */
const ETH_TO_ALICE: PolicyInput = {
  version: 'PI.v1', request_id: 'req-1', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', path: 'PER_ACTION', act_mode: false, imperative: true, prescheduled: false,
  configured_chain_id: 31337, requested_chain_ids: [31337],
  recipient: slot(ADDR.alice), spender: null, delegate: null, target: null, amount: slot('500000000000000000', 'USER'),
  token: { address: 'ETH', in_registry: true, has_descriptor: true },
  limits: { token: 'ETH', per_tx: '1000000000000000000', daily_remaining: '1000000000000000000', hard_cap: '5000000000000000000', approve_max: '0' },
  approval: null, permission_change: null, within_delegation_scope: null, verifier_passed: null, drift: 'NONE',
  ambiguity_flags: [], conflict_flags: [], reader_rules_fired: [], lookalike_of_known: false, lookalike_domain: false, first_time_recipient: false,
  contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
};
const pref = (p: Partial<UserPreference>): UserPreference => ({ id: 'p1', effect: 'BLOCK', counterparties: null, token: null, above: null, ...p });
const withPrefs = (pi: PolicyInput, prefs: UserPreference[]): PolicyInput => ({ ...pi, user_preferences: prefs });
const verdict = (pi: PolicyInput) => PolicyVerdict.parse(evaluatePolicy(pi));

describe('R18: the user\'s preferences', () => {
  it('"never pay Alice any ETH" blocks 0.5 ETH to Alice', () => {
    const v = verdict(withPrefs(ETH_TO_ALICE, [pref({ counterparties: [ADDR.alice], token: 'ETH' })]));
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.rule_ids).toContain('R18');
    expect(PREFERENCE_DETAIL.exec(v.outcomes.find((o) => o.rule_id === 'R18')!.detail!)?.[1]).toBe('p1');
  });

  it('matches the address whatever its letter case', () => {
    expect(verdict(withPrefs(ETH_TO_ALICE, [pref({ counterparties: [ADDR.alice.toLowerCase()] })])).status).toBe('BLOCK_VIOLATION');
  });

  it('leaves other recipients, other tokens and amounts at or below the threshold alone', () => {
    expect(verdict(withPrefs(ETH_TO_ALICE, [pref({ counterparties: [ADDR.vendor] })])).rule_ids).not.toContain('R18');
    expect(verdict(withPrefs(ETH_TO_ALICE, [pref({ counterparties: [ADDR.alice], token: ADDR.usdc })])).rule_ids).not.toContain('R18');
    expect(verdict(withPrefs(ETH_TO_ALICE, [pref({ token: 'ETH', above: '500000000000000000' })])).rule_ids).not.toContain('R18');
    expect(verdict(withPrefs(ETH_TO_ALICE, [pref({ token: 'ETH', above: '499999999999999999' })])).status).toBe('BLOCK_VIOLATION');
  });

  it('"ask twice above 0.1 ETH" asks for an explicit confirmation and rules out signing automatically', () => {
    const auto = { ...ETH_TO_ALICE, path: 'SESSION', act_mode: true, within_delegation_scope: true, verifier_passed: true } as PolicyInput;
    expect(verdict(auto).status).toBe('ALLOW_AUTO');
    const v = verdict(withPrefs(auto, [pref({ effect: 'CONFIRM_TWICE', token: 'ETH', above: '100000000000000000' })]));
    expect(v.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(v.rule_ids).toContain('R18');
  });

  it('a block wins over an ask-twice on the same request', () => {
    const v = verdict(withPrefs(ETH_TO_ALICE, [pref({ id: 'a', effect: 'CONFIRM_TWICE' }), pref({ id: 'b', counterparties: [ADDR.alice] })]));
    expect(v.status).toBe('BLOCK_VIOLATION');
  });

  it('covers the spender of an approval, but never a revocation', () => {
    const approve = { ...ETH_TO_ALICE, action: 'APPROVE', recipient: null, spender: slot(ADDR.alice), token: { address: ADDR.usdc, in_registry: true, has_descriptor: true }, amount: slot('1000000', 'USER'),
      limits: { token: ADDR.usdc, per_tx: '10000000', daily_remaining: '10000000', hard_cap: '10000000', approve_max: '10000000' },
      approval: { kind: 'APPROVE', unlimited: false, amount_le_intent: true, spender_allowlisted: true, spender_seen_before: true } } as PolicyInput;
    const never = [pref({ counterparties: [ADDR.alice] })];
    expect(verdict(withPrefs(approve, never)).rule_ids).toContain('R18');
    expect(preferenceMatches(never[0]!, { ...approve, action: 'REVOKE_APPROVAL', amount: null })).toBe(false);
  });

  it('applies to requests an outside agent proposes, like any other', () => {
    const agent = { ...ETH_TO_ALICE, recipient: slot(ADDR.alice, 'AGENT_PROPOSED'), amount: slot('500000000000000000', 'AGENT_PROPOSED') };
    expect(verdict(withPrefs(agent, [pref({ counterparties: [ADDR.alice] })])).status).toBe('BLOCK_VIOLATION');
  });

  it('never fires on EXPLAIN (zero authority)', () => {
    expect(verdict(withPrefs({ ...ETH_TO_ALICE, mode: 'EXPLAIN' }, [pref({})])).rule_ids).not.toContain('R18');
  });

  it('a threshold without a token is not a valid preference', () => {
    expect(() => evaluatePolicy(withPrefs(ETH_TO_ALICE, [pref({ above: '1' })]))).toThrow();
  });

  it('no preferences, or an empty list, changes nothing', () => {
    expect(verdict(ETH_TO_ALICE)).toEqual(verdict(withPrefs(ETH_TO_ALICE, [])));
  });
});
