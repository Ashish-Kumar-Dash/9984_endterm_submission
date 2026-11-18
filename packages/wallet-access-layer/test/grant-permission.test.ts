/**
 * [5] for GRANT_PERMISSION (docs/session-permissions.md): every bound comes from the user's own words through code.
 * The amount is a handle the sanitizer extracted; the period must be a word the user typed; the expiry is a duration
 * handle ("30 days") or words the user typed. The delegate is never a slot: code supplies the session key.
 */
import { describe, expect, it } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';

const MERCHANT = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

function run(text: string, handles: SanitizedIntake['handles'], slots: IntentIR['slots']) {
  const resolver = new DeterministicResolver({ configuredChain: 'ethereum' });
  const tbl = new HandleTable(`sess-${Math.random()}`);
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'req-grant', turn: 1, text, handles, pending_questions: [], flags: [] };
  tbl.ingestIntake(intake);
  return resolver.resolve({ version: 'I2.v2', mode: 'EXECUTE', action: 'GRANT_PERMISSION', slots, ambiguity_flags: [] }, intake, tbl);
}

const amt = (id: string, raw: string, decimal: string, unit: string) => ({ id, kind: 'AMOUNT' as const, raw, decimal, unit, label: 'USER' as const });
const limitText = 'let the session spend up to $amt_1 a day for $amt_2';
const limitHandles = [amt('$amt_1', '20 USDC', '20', 'USDC'), amt('$amt_2', '30 days', '30', 'DAYS')];

describe('GRANT_PERMISSION in the resolver', () => {
  it('an agent spending limit: 20 USDC a day for 30 days', () => {
    const r = run(limitText, limitHandles, { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: '$amt_1', period: 'day' }, expiry: '$amt_2' });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.limit).toMatchObject({ amount: 20_000_000n, period_seconds: 86_400, provenance: 'USER' });
    expect(r.slots.expiry).toBe(30 * 86_400);
    expect(r.slots.recipient ?? null).toBeNull();
  });

  it('a recurring allowance to an address the user typed, monthly for 3 months', () => {
    const r = run('allow automatic payments of up to $amt_1 per month to $addr_1 for $amt_2', [
      amt('$amt_1', '50 USDC', '50', 'USDC'),
      { id: '$addr_1', kind: 'ADDRESS', value: MERCHANT, label: 'USER' },
      amt('$amt_2', '3 months', '3', 'MONTHS'),
    ] as SanitizedIntake['handles'], { asset: { kind: 'symbol', value: 'USDC' }, recipient: { kind: 'handle', value: '$addr_1' }, limit: { amount: '$amt_1', period: 'per month' }, expiry: '$amt_2' });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.recipient?.value.toLowerCase()).toBe(MERCHANT.toLowerCase());
    expect(r.slots.limit?.period_seconds).toBe(30 * 86_400);
    expect(r.slots.expiry).toBe(90 * 86_400);
  });

  it('an ETH limit', () => {
    const r = run('let it spend $amt_1 a week for $amt_2', [amt('$amt_1', '0.1 ETH', '0.1', 'ETH'), amt('$amt_2', '4 weeks', '4', 'WEEKS')], {
      asset: { kind: 'symbol', value: 'ETH' }, limit: { amount: '$amt_1', period: 'week' }, expiry: '$amt_2',
    });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.limit?.amount).toBe(10n ** 17n);
    expect(r.slots.expiry).toBe(28 * 86_400);
  });

  it('no expiry leaves it unset (code applies the default, shown on the confirmation screen)', () => {
    const r = run('let the session spend up to $amt_1 a day', [limitHandles[0]!], { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: '$amt_1', period: 'daily' } });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.expiry ?? null).toBeNull();
  });

  it('an expiry in words the user typed', () => {
    const r = run('let the session spend up to $amt_1 a day for a week', [limitHandles[0]!], { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: '$amt_1', period: 'day' }, expiry: 'a week' });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.expiry).toBe(7 * 86_400);
  });

  it('what Qwen3-4B emitted on Anvil: no asset and no expiry slot; code takes both from the handles of the user\'s words', () => {
    const r = run(limitText, limitHandles, { asset: null, limit: { amount: '$amt_1', period: 'day' }, expiry: null });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.asset?.symbol).toBe('USDC');
    expect(r.slots.expiry).toBe(30 * 86_400);
  });

  it('no limit amount from the model, and "30 days" written twice: code takes the one amount, and the duration once', () => {
    const r = run(`${limitText}, $amt_3`, [...limitHandles, amt('$amt_3', '30 days', '30', 'DAYS')], { asset: null, limit: { amount: null, period: 'day' }, expiry: null });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.limit?.amount).toBe(20_000_000n);
    expect(r.slots.expiry).toBe(30 * 86_400);
    // No amount in the message at all: still asked, never guessed.
    const none = run('let the session spend a day for $amt_2', [limitHandles[1]!], { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: null, period: 'day' }, expiry: '$amt_2' });
    expect(none.resolver_flags).toContain('MISSING_REQUIRED_SLOT');
  });

  it('two durations in the message: which one is the expiry is not guessed', () => {
    const r = run('let it spend $amt_1 a day for $amt_2 or $amt_3', [...limitHandles, amt('$amt_3', '2 weeks', '2', 'WEEKS')], { asset: null, limit: { amount: '$amt_1', period: 'day' }, expiry: null });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.conflict_fields).toContain('expiry');
    expect(r.slots.expiry ?? null).toBeNull();
  });

  it.each([
    ['a period the user did not say', { limit: { amount: '$amt_1', period: 'week' }, expiry: '$amt_2' }, 'PERMISSION_DETAIL_UNCORROBORATED'],
    ['an expiry with digits the model wrote', { limit: { amount: '$amt_1', period: 'day' }, expiry: '365 days' }, 'PERMISSION_DETAIL_UNCORROBORATED'],
    ['an expiry handle that is not a duration', { limit: { amount: '$amt_1', period: 'day' }, expiry: '$amt_1' }, 'PERMISSION_DETAIL_UNCORROBORATED'],
    ['a delegate the model named', { limit: { amount: '$amt_1', period: 'day' }, expiry: '$amt_2', spender: { kind: 'handle', value: '$addr_9' } }, 'PERMISSION_DELEGATE_FIXED'],
    ['no period', { limit: { amount: '$amt_1' }, expiry: '$amt_2' }, 'MISSING_REQUIRED_SLOT'],
    ['an unlimited amount', { limit: { amount: 'unlimited', period: 'day' }, expiry: '$amt_2' }, 'INVALID_SLOT_VALUE'],
    ['a duration as the limit amount', { limit: { amount: '$amt_2', period: 'day' }, expiry: '$amt_2' }, 'CONFLICTING_VALUES'],
  ])('asks (or refuses) for %s', (_, change, flag) => {
    const r = run(limitText, limitHandles, { asset: { kind: 'symbol', value: 'USDC' }, ...change } as IntentIR['slots']);
    expect(r.resolver_flags).toContain(flag);
    expect(r.status).not.toBe('RESOLVED');
  });
});
