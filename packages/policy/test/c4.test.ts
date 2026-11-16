/** H1's C4 property kit (D-008) run against this engine, plus a comparison with the reference spec. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ACTION_REQUIRES, precedence, type IntentAction, type PolicyInput } from '@acl/interfaces';
import { policyInputArb, referencePolicy, runC4Kit } from '@acl/harness';
import { evaluatePolicy } from '../src/index.ts';

const MODE = (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE;
const RUNS = MODE === 'fuzz' ? 100_000 : 3_000;

const missingRequiredPayload = (pi: PolicyInput) => {
  if (!(pi.action in ACTION_REQUIRES)) return false;
  const req = ACTION_REQUIRES[pi.action as IntentAction];
  return (
    req.slots.some((s) => pi[s] === null) ||
    (req.amount && pi.amount === null) ||
    (req.approval && pi.approval === null) ||
    (req.permission && pi.permission_change === null)
  );
};

/** The documented cases where this engine is stricter than referencePolicy (README + C4 hole fixes). */
const stricterThanReference = (pi: PolicyInput) =>
  missingRequiredPayload(pi) ||
  (pi.action === 'APPROVE' && pi.approval !== null && pi.amount === null) ||
  (pi.amount !== null && pi.token === null) ||
  (pi.amount !== null && pi.token !== null && (pi.action === 'TRANSFER_NATIVE' ? pi.token.address !== 'ETH' : (pi.action === 'TRANSFER_ERC20' || pi.action === 'APPROVE') && pi.token.address === 'ETH')) ||
  (pi.token !== null && pi.token.address !== 'ETH' && !(pi.token.in_registry && pi.token.has_descriptor)) ||
  (pi.path === 'SESSION' && (pi.permission_change !== null || (pi.approval !== null && !pi.approval.spender_seen_before) || [pi.recipient, pi.spender, pi.target, pi.delegate].every((x) => x === null)));

describe(`C4 kit against @acl/policy (${RUNS} inputs)`, () => {
  it('0 violations, no vacuous property, taint-monotone, benign requests reach confirmation', () => {
    const r = runC4Kit(evaluatePolicy, { numRuns: RUNS, seed: 2026 });
    expect(r.violations.map((v) => `${v.property}: ${v.message}`)).toEqual([]);
    expect(r.vacuous, `coverage ${JSON.stringify(r.coverage)}`).toEqual([]);
    expect(r.monotonicity).toBeNull();
    expect(r.liveness).toBeNull();
  }, 300_000);

  it('is never looser than the reference, matches it outside the documented cases, and is deterministic', () => {
    let compared = 0;
    let stricter = 0;
    fc.assert(fc.property(policyInputArb, (pi) => {
      const mine = evaluatePolicy(pi);
      const ref = referencePolicy(pi);
      expect(evaluatePolicy(pi)).toEqual(mine);
      expect(precedence(mine.status)).toBeGreaterThanOrEqual(precedence(ref.status));
      if (stricterThanReference(pi)) { stricter++; return; }
      compared++;
      expect(mine.status).toBe(ref.status);
      expect([...mine.rule_ids].sort()).toEqual([...ref.rule_ids].sort());
    }), { numRuns: RUNS, seed: 2026 });
    expect(compared).toBeGreaterThan(RUNS / 2);
    expect(stricter).toBeGreaterThan(0);
  }, 300_000);
});
