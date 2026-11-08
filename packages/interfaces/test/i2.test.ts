import { describe, expect, it } from 'vitest';
import { IntentIR, SanitizedIntake, checkIntentAgainstIntake, fixtures, referencedHandles } from '../src/index.ts';
import { bad, ok } from './helpers.ts';

describe('I2 IntentIR', () => {
  it('accepts the canonical examples', () => {
    for (const f of [fixtures.intentT1(), fixtures.intentT5(), fixtures.intentClarify()]) ok(IntentIR, f);
  });
  it('slot refs: only closed handle kinds and closed doc roles', () => {
    const x = fixtures.intentT1(); (x.slots.recipient as { value: string }).value = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    bad(IntentIR, x);
    const y = fixtures.intentT5(); (y.slots.recipient as { value: string }).value = '$doc_1.AMOUNT_DUE';
    bad(IntentIR, y);
    const z = fixtures.intentT5(); (z.slots.recipient as { value: string }).value = '$doc_1.payee';
    bad(IntentIR, z);
    const w = fixtures.intentT1(); (w.slots.recipient as { value: string }).value = '$amt_1';
    bad(IntentIR, w);
  });
  it('literal amounts are number words only; digits must be $amt handles (I-B7)', () => {
    const x = fixtures.intentT1(); x.slots.amount = { kind: 'literal', value: 'fifty' }; ok(IntentIR, x);
    x.slots.amount = { kind: 'literal', value: 'twenty-five' }; ok(IntentIR, x);
    x.slots.amount = { kind: 'literal', value: '50' }; bad(IntentIR, x);
    x.slots.amount = { kind: 'literal', value: 'fifty 0x1' }; bad(IntentIR, x);
  });
  it('mode/action coherence', () => {
    const x = fixtures.intentT1(); x.mode = 'EXPLAIN'; bad(IntentIR, x, 'mode EXPLAIN');
    const y = fixtures.intentT1(); y.clarification_question = 'really?'; bad(IntentIR, y, 'only in CLARIFY');
    const z = fixtures.intentClarify(); z.clarification_question = null; bad(IntentIR, z, 'needs a clarification_question');
    const n = fixtures.intentT1(); n.action = 'NONE'; bad(IntentIR, n, 'action NONE');
    const r = fixtures.intentT1(); r.action = 'REVOKE_APPROVAL'; bad(IntentIR, r, 'no amount');
    const l = fixtures.intentT1(); l.slots.limit = { amount: { kind: 'handle', value: '$amt_1' }, period: 'DAY' }; bad(IntentIR, l, 'limit only');
    const e = fixtures.intentT1(); e.action = 'TRANSFER_NATIVE'; bad(IntentIR, e, 'ETH');
  });
  it('scratchpad is capped at 200 chars and no extra keys are allowed', () => {
    const x = fixtures.intentT1(); x._slot_verification = 'x'.repeat(201); bad(IntentIR, x);
    const y = { ...fixtures.intentT1(), calldata: '0x' }; bad(IntentIR, y);
  });
  it('cross-check against the intake: undefined and wrong-kind handles are reported', () => {
    const intake = SanitizedIntake.parse(fixtures.intakeT1());
    expect(checkIntentAgainstIntake(IntentIR.parse(fixtures.intentT1()), intake)).toEqual([]);
    const x = fixtures.intentT1(); x.slots.recipient = { kind: 'handle', value: '$addr_9' };
    expect(checkIntentAgainstIntake(IntentIR.parse(x), intake)).toEqual([{ handle: '$addr_9', problem: 'UNDEFINED' }]);
    const y = fixtures.intentT1(); y.slots.recipient = { kind: 'doc_role', value: '$doc_1.PAYEE' };
    expect(checkIntentAgainstIntake(IntentIR.parse(y), intake)).toEqual([{ handle: '$doc_1', problem: 'UNDEFINED' }]);
    const z = fixtures.intentT5();
    const intakeT5 = SanitizedIntake.parse(fixtures.intakeT5());
    expect(checkIntentAgainstIntake(IntentIR.parse(z), intakeT5)).toEqual([]);
    expect(referencedHandles(IntentIR.parse(z))).toEqual(['$doc_1', '$doc_1', '$doc_1']);
  });
});
