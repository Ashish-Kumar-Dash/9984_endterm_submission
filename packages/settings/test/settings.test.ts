import { describe, expect, it } from 'vitest';
import { ADDR, type PolicyStatus } from '@acl/interfaces';
import { evaluatePolicy } from '@acl/policy';
import { toPolicyInput, type PolicyContext, type ResolvedIntentLike } from '@acl/resolver-bridge';
import { DEFAULT_PRIVACY, PrivacySettingError, UserSettings, assertModelProviderAllowed, auditLogOptions, broadcastRoute, policySettings, type PermissionPreset } from '../src/index.ts';

const ETH = { token: 'ETH' as const, symbol: 'ETH', decimals: 18, per_tx: '100', daily: '500', hard_cap: '500', approve_max: '100' };
const USDC = { token: ADDR.usdc, symbol: 'USDC', decimals: 6, per_tx: '100000000', daily: '500000000', hard_cap: '500000000', approve_max: '100000000' };
const settings = (permission: PermissionPreset, over: Partial<UserSettings> = {}): UserSettings => ({
  version: 'US.v1', permission, limits: [{ ...ETH, ...(permission === 'CONFIRM_ABOVE_LIMIT' ? { auto_sign_max: '10' } : {}) }, USDC], privacy: DEFAULT_PRIVACY, preSignSimulation: 'AUTO', ...over,
});

const slot = (value: string, pasted = false) => ({ value, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted });
const transfer = (value: bigint, pasted = false): ResolvedIntentLike => ({
  request_id: 'r1', mode: 'EXECUTE', action: 'TRANSFER_NATIVE',
  slots: { recipient: slot(ADDR.alice, pasted), amount: { provenance: 'USER', selected_by: null, pasted: false, value }, asset: { symbol: 'ETH' }, chain: { chainId: 11155111 } },
  fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
});

/** The verdict a request gets under a preset, with an active delegation and a passed verifier. */
function verdictUnder(s: UserSettings, r: ResolvedIntentLike, delegation: boolean | null = true): PolicyStatus {
  const p = policySettings(s);
  const ctx: PolicyContext = {
    ...p, imperative: true, prescheduled: false, configured_chain_id: 11155111, within_delegation_scope: delegation, verifier_passed: true,
    contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
    tokenHasDescriptor: () => true, spenderAllowlisted: () => false, spenderSeenBefore: () => true,
  };
  return evaluatePolicy(toPolicyInput(r, ctx)).status;
}

describe('presets map onto existing policy inputs', () => {
  it('CONFIRM_ALL is the per-action path with act mode off', () => {
    expect(policySettings(settings('CONFIRM_ALL'))).toMatchObject({ path: 'PER_ACTION', act_mode: false });
  });

  it('both session presets take the session path in act mode', () => {
    for (const p of ['CONFIRM_ABOVE_LIMIT', 'SESSION_AUTO'] as const) expect(policySettings(settings(p))).toMatchObject({ path: 'SESSION', act_mode: true });
  });

  it('only CONFIRM_ABOVE_LIMIT carries an auto-sign threshold, and a token without one auto-signs nothing', () => {
    const above = policySettings(settings('CONFIRM_ABOVE_LIMIT')).limits;
    expect(above[0]?.auto_sign_max).toBe('10');
    expect(above[1]?.auto_sign_max).toBe('0');
    expect(policySettings(settings('SESSION_AUTO')).limits.every((l) => l.auto_sign_max === undefined)).toBe(true);
  });

  it('daily_remaining is the daily limit minus what was sent today, never negative', () => {
    const spent = (t: string) => (t === 'ETH' ? 120n : 9_999_999_999n);
    const [eth, usdc] = policySettings(settings('CONFIRM_ALL'), spent).limits;
    expect(eth?.daily_remaining).toBe('380');
    expect(usdc?.daily_remaining).toBe('0');
  });
});

describe('what each preset does to a request', () => {
  it.each<[PermissionPreset, bigint, PolicyStatus]>([
    ['CONFIRM_ALL', 1n, 'REQUIRE_CONFIRM'],
    ['CONFIRM_ALL', 100n, 'REQUIRE_CONFIRM'],
    ['CONFIRM_ABOVE_LIMIT', 10n, 'ALLOW_AUTO'],
    ['CONFIRM_ABOVE_LIMIT', 11n, 'REQUIRE_CONFIRM'],
    ['SESSION_AUTO', 100n, 'ALLOW_AUTO'],
    ['SESSION_AUTO', 101n, 'HALT_CLARIFY'],
  ])('%s, amount %s: %s', (preset, amount, status) => {
    expect(verdictUnder(settings(preset), transfer(amount))).toBe(status);
  });

  it('the session presets confirm when there is no delegation', () => {
    expect(verdictUnder(settings('SESSION_AUTO'), transfer(1n), null)).toBe('REQUIRE_CONFIRM');
    expect(verdictUnder(settings('CONFIRM_ABOVE_LIMIT'), transfer(1n), false)).toBe('REQUIRE_CONFIRM');
  });

  it('no preset auto-signs a pasted address: it needs the explicit "I checked the recipient" box (R3)', () => {
    expect(verdictUnder(settings('SESSION_AUTO'), transfer(1n, true))).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(verdictUnder(settings('CONFIRM_ABOVE_LIMIT'), transfer(1n, true))).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
  });

  it('limits above the per-transaction limit still stop the request under every preset', () => {
    for (const p of ['CONFIRM_ALL', 'CONFIRM_ABOVE_LIMIT', 'SESSION_AUTO'] as const) expect(verdictUnder(settings(p), transfer(101n))).toBe('HALT_CLARIFY');
  });
});

describe('validation', () => {
  it('accepts the defaults', () => {
    expect(UserSettings.safeParse(settings('CONFIRM_ALL')).success).toBe(true);
  });

  it.each<[string, Partial<UserSettings>]>([
    ['per-transaction above daily', { limits: [{ ...ETH, per_tx: '600' }] }],
    ['daily above the hard cap', { limits: [{ ...ETH, hard_cap: '400' }] }],
    ['auto-sign above per-transaction', { limits: [{ ...ETH, auto_sign_max: '101' }] }],
    ['the same token twice, in any case', { limits: [USDC, { ...USDC, token: ADDR.usdc.toLowerCase() as typeof ADDR.usdc }] }],
    ['no limits at all', { limits: [] }],
    ['a negative amount', { limits: [{ ...ETH, per_tx: '-1' }] }],
    ['Tor without a proxy', { privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' } }],
    ['a Tor proxy that is not on this machine', { privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' }, tor_proxy: 'socks5h://10.0.0.5:9050' }],
  ])('refuses %s', (_, over) => {
    expect(UserSettings.safeParse(settings('CONFIRM_ALL', over)).success).toBe(false);
  });

  it('refuses unknown fields, so a typo cannot silently drop a setting', () => {
    expect(UserSettings.safeParse({ ...settings('CONFIRM_ALL'), auto_sign: true }).success).toBe(false);
  });
});

describe('privacy level', () => {
  it('local model only refuses a provider that leaves the machine', () => {
    expect(() => assertModelProviderAllowed(DEFAULT_PRIVACY, { kind: 'remote', leavesDevice: true })).toThrow(PrivacySettingError);
    expect(() => assertModelProviderAllowed(DEFAULT_PRIVACY, { kind: 'llamacpp', leavesDevice: false })).not.toThrow();
    expect(() => assertModelProviderAllowed({ ...DEFAULT_PRIVACY, model: 'REMOTE_WITH_PREVIEW' }, { kind: 'remote', leavesDevice: true })).not.toThrow();
  });

  it('Tor broadcast goes through the configured proxy', () => {
    expect(broadcastRoute(settings('CONFIRM_ALL', { privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' }, tor_proxy: 'socks5h://127.0.0.1:9050' }))).toEqual({ via: 'tor', proxy: 'socks5h://127.0.0.1:9050' });
    expect(broadcastRoute(settings('CONFIRM_ALL'))).toEqual({ via: 'direct' });
  });

  it('Tor broadcast with no proxy fails closed instead of going direct', () => {
    const s = { ...settings('CONFIRM_ALL'), privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' as const } };
    expect(() => broadcastRoute(s)).toThrow(/refusing to broadcast directly/);
  });

  it('transcript retention sets whether the audit log keeps raw text', () => {
    expect(auditLogOptions(DEFAULT_PRIVACY)).toEqual({ keepRawText: false });
    expect(auditLogOptions({ ...DEFAULT_PRIVACY, transcripts: 'ON' })).toEqual({ keepRawText: true });
  });

  it('the defaults keep everything on this machine and keep no transcripts', () => {
    expect(DEFAULT_PRIVACY).toEqual({ model: 'LOCAL_ONLY', broadcast: 'DIRECT', transcripts: 'OFF' });
  });
});
