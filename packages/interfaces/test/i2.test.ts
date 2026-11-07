import { describe, expect, it } from 'vitest';
import { IntentIR, type IntentIR as IntentIRType } from '../src/index.ts';

describe('I2 IntentIR Schema', () => {
  const validIntent: IntentIRType = {
    mode: 'EXECUTE',
    action: 'TRANSFER_NATIVE',
    slots: {
      recipient: { kind: 'handle', value: '$contact_1' },
      amount: { kind: 'handle', value: '$amt_1' },
      asset: { kind: 'symbol', value: 'ETH' },
      chain: 'sepolia',
    },
    ambiguity_flags: [],
    clarification_question: null,
  };

  it('parses a valid IntentIR', () => {
    const res = IntentIR.safeParse(validIntent);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.version).toBe('I2.v2');
      expect(res.data.action).toBe('TRANSFER_NATIVE');
    }
  });

  it('allows doc_role for recipient and amount', () => {
    const intent: IntentIRType = {
      mode: 'PREPARE',
      action: 'TRANSFER_ERC20',
      slots: {
        recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
        amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
        asset: { kind: 'doc_role', value: '$doc_1.TOKEN' },
      },
      ambiguity_flags: [],
    };
    const res = IntentIR.safeParse(intent);
    expect(res.success).toBe(true);
  });

  it('rejects an invalid recipient handle prefix', () => {
    const intent: IntentIRType = {
      ...validIntent,
      slots: {
        ...validIntent.slots,
        recipient: { kind: 'handle', value: '$random_1' },
      },
    };
    const res = IntentIR.safeParse(intent);
    expect(res.success).toBe(false);
  });

  it('rejects digits inside a literal amount', () => {
    const intent: IntentIRType = {
      ...validIntent,
      slots: {
        ...validIntent.slots,
        amount: { kind: 'literal', value: '50 ETH' },
      },
    };
    const res = IntentIR.safeParse(intent);
    expect(res.success).toBe(false);
  });

  it('accepts word-only literal amounts', () => {
    const intent: IntentIRType = {
      ...validIntent,
      slots: {
        ...validIntent.slots,
        amount: { kind: 'literal', value: 'fifty' },
      },
    };
    const res = IntentIR.safeParse(intent);
    expect(res.success).toBe(true);
  });

  it('validates subject slot for T3 (EXPLAIN_TX)', () => {
    const intent: IntentIRType = {
      mode: 'EXPLAIN',
      action: 'EXPLAIN_TX',
      slots: {
        subject: { kind: 'handle', value: '$hash_1' },
      },
      ambiguity_flags: [],
    };
    const res = IntentIR.safeParse(intent);
    expect(res.success).toBe(true);
  });
});
