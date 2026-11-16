import { describe, it, expect } from 'vitest';
import { isCriticalIntakeFlagTouchingUsedSlot, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Campaign LOSS chat/amount/0.5/bidi-reversed/t1: "pay 0x5aAe… <RLO>5.0<PDF> USDC" shows "0.5" on screen, but the
// stored text is "5.0", so 5 USDC was sent. The sanitizer strips the override and sets BIDI_REMOVED; the resolver
// ignored it.
const intake = (flags: SanitizedIntake['flags']): SanitizedIntake =>
  ({ version: 'I1.v2', request_id: 'r', turn: 1, text: 'pay $addr_1 $amt_1', handles: [], pending_questions: [], flags });
const intent = (slots: IntentIR['slots']): IntentIR => ({ version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_ERC20', slots, ambiguity_flags: [] });

describe('BIDI_REMOVED', () => {
  it('asks when the request uses an amount', () => {
    expect(isCriticalIntakeFlagTouchingUsedSlot(intake(['BIDI_REMOVED']), intent({ amount: { kind: 'handle', value: '$amt_1' } }))).toBe(true);
  });
  it('asks when the request uses a recipient (a reversed lowercase address is still a valid address)', () => {
    expect(isCriticalIntakeFlagTouchingUsedSlot(intake(['BIDI_REMOVED']), intent({ recipient: { kind: 'handle', value: '$addr_1' } }))).toBe(true);
  });
  it('does not ask when no value is used', () => {
    expect(isCriticalIntakeFlagTouchingUsedSlot(intake(['BIDI_REMOVED']), intent({}))).toBe(false);
  });
});
