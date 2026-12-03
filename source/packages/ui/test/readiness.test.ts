// "Can you send Riley 0.001 ETH?" (BUGS #110): the yes-or-no answer, from the resolver's and the policy's read-only checks
// and one balance read. Only a "yes" offers "Initiate payment".
import { describe, expect, it } from 'vitest';
import { readinessOf } from '../src/readiness.ts';

const ETH = { symbol: 'ETH', decimals: 18 };
const resolved = (over: Record<string, unknown> = {}) => ({
  status: 'HALT_CLARIFY',
  clarification_question: 'ability question',
  block_reason: null,
  slots: { amount: { value: 10n ** 15n, decimal: '0.001', unit: 'ETH' }, asset: ETH },
  request_shape: { ability_ready: true },
  ...over,
});
const verdict = (outcomes: Array<{ rule_id: string; status: string; detail?: string }>) => ({ reason: null, clarification_question: null, outcomes });
const OK_VERDICT = verdict([{ rule_id: 'R3', status: 'REQUIRE_CONFIRM' }, { rule_id: 'R8', status: 'HALT_CLARIFY' }, { rule_id: 'R9', status: 'REQUIRE_CONFIRM' }]);
const balance = (wei: bigint | null) => async () => wei;

describe('readinessOf', () => {
  it('yes: nothing stops it and the balance covers the amount', async () => {
    const r = await readinessOf(resolved(), OK_VERDICT, balance(10n ** 18n));
    expect(r?.ready).toBe(true);
    expect(r?.answer).toMatch(/^Yes\./);
  });

  it('no: the balance is less than the amount', async () => {
    const r = await readinessOf(resolved(), OK_VERDICT, balance(10n ** 14n));
    expect(r).toEqual({ ready: false, answer: expect.stringMatching(/^No\. Your balance is 0\.0001 ETH/) });
  });

  it('no: the balance could not be read', async () => {
    expect((await readinessOf(resolved(), OK_VERDICT, balance(null)))?.ready).toBe(false);
  });

  it('no: a setting stops it (over the limit), in the policy\'s words', async () => {
    const r = await readinessOf(resolved(), verdict([{ rule_id: 'R4', status: 'HALT_CLARIFY', detail: 'Amount is over your limit.' }, { rule_id: 'R8', status: 'HALT_CLARIFY' }]), balance(10n ** 18n));
    expect(r).toEqual({ ready: false, answer: 'No. Amount is over your limit.' });
  });

  it('no: the policy blocks it', async () => {
    const r = await readinessOf(resolved(), verdict([{ rule_id: 'R2', status: 'BLOCK_VIOLATION', detail: 'Blocked.' }]), balance(10n ** 18n));
    expect(r).toEqual({ ready: false, answer: 'No. Blocked.' });
  });

  it('no: the resolver has its own question, which is the reason; no balance is read', async () => {
    let read = false;
    const r = await readinessOf(resolved({ request_shape: { ability_ready: false }, clarification_question: 'Please specify the amount for this transaction.' }), OK_VERDICT, async () => { read = true; return 0n; });
    expect(r).toEqual({ ready: false, answer: 'No. Please specify the amount for this transaction.' });
    expect(read).toBe(false);
  });

  it('not asked: no answer at all', async () => {
    expect(await readinessOf(resolved({ request_shape: { reasons: [] } }), OK_VERDICT, balance(0n))).toBeNull();
    expect(await readinessOf(null, null, balance(0n))).toBeNull();
  });
});
