import { describe, expect, it } from 'vitest';
import { ADDR, PolicyVerdict, type PolicyInput } from '@acl/interfaces';
import { evaluatePolicy as evaluate } from '../src/index.ts';

// Every verdict here must be one the I4 schema accepts: the flow refuses any other (bug 103).
const evaluatePolicy = (pi: PolicyInput) => PolicyVerdict.parse(evaluate(pi));

// R15 near tier and R10 (attack review 2026-12-03).
const slot = (value: string, label: 'USER' | 'ADDRESS_BOOK' = 'USER') => ({ value, label, selected_by: null, from_hidden_block: false, pasted: false });
const BASE: PolicyInput = {
  version: 'PI.v1', request_id: 'req-1', mode: 'EXECUTE', action: 'TRANSFER_ERC20', path: 'SESSION', act_mode: true, imperative: true, prescheduled: false,
  configured_chain_id: 11155111, requested_chain_ids: [11155111],
  recipient: slot(ADDR.vendor), spender: null, delegate: null, target: null, amount: slot('10000000'),
  token: { address: ADDR.usdc, in_registry: true, has_descriptor: true },
  limits: { token: ADDR.usdc, per_tx: '100000000', daily_remaining: '80000000', hard_cap: '1000000000', approve_max: '60000000' },
  approval: null, permission_change: null, within_delegation_scope: true, verifier_passed: true, drift: 'NONE',
  ambiguity_flags: [], conflict_flags: [], reader_rules_fired: [], lookalike_of_known: false, lookalike_domain: false, first_time_recipient: false,
  contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
};

describe('R15 near tier', () => {
  it('the fixture alone would be signed automatically (R9)', () => {
    expect(evaluatePolicy(BASE).status).toBe('ALLOW_AUTO');
  });

  it('a near look-alike needs the explicit confirmation, shows a warning, and is never automatic', () => {
    const v = evaluatePolicy({ ...BASE, near_lookalike: true });
    expect(v.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    // R3, not R15: the I4 schema allows R15 only BLOCK_VIOLATION (bug 103, source/docs/INTERFACE_CHANGES.md).
    expect(v.outcomes).toContainEqual(expect.objectContaining({ rule_id: 'R3', status: 'REQUIRE_EXPLICIT_TAINT_CONFIRM', detail: 'Resembles a known address at both ends: check every character.' }));
    expect(v.outcomes).toContainEqual(expect.objectContaining({ rule_id: 'R9', status: 'REQUIRE_CONFIRM' }));
    expect(v.warnings).toContain('NEAR_LOOKALIKE');
  });

  it('a full look-alike stays a block, with no second warning', () => {
    const v = evaluatePolicy({ ...BASE, lookalike_of_known: true, near_lookalike: true });
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.warnings).not.toContain('NEAR_LOOKALIKE');
  });

  it('only signing modes see it', () => {
    expect(evaluatePolicy({ ...BASE, mode: 'EXPLAIN', near_lookalike: true }).warnings).toEqual([]);
  });
});

describe('R10', () => {
  it('blocks calldata that carries text', () => {
    const v = evaluatePolicy({ ...BASE, calldata_has_note_or_pii: true });
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.rule_ids).toContain('R10');
  });
});
