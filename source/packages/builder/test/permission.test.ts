/**
 * Session permissions [7] (docs/session-permissions.md): the scope the user approves, the caveats that bound it on
 * chain, and the decode back from caveats to a scope. The on-chain half (real enforcers on Anvil) is
 * permission-anvil.test.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  concatHex, decodeFunctionData, encodeAbiParameters, encodePacked, getAddress, pad, parseAbi, toFunctionSelector, toHex, type Address, type Hex,
} from 'viem';
import {
  DELEGATION_FRAMEWORK, PermissionScopeError, buildDisableCall, buildRedeemCall, caveatsFor, decodePermissionContext, delegationTypedData,
  encodePermissionContext, permissionRequest, scopeFromDelegation, scopeWithin, transferExecution, unsignedDelegation, type Delegation,
  type PermissionScope,
} from '../src/permission.ts';

const E = DELEGATION_FRAMEWORK.contracts;
const USER = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const SESSION = getAddress('0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc');
const MERCHANT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const USDC = getAddress('0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0');
const START = 1_800_000_000;
const DAY = 86_400;

const erc20Limit: PermissionScope = {
  chain_id: 31337, delegator: USER, delegate: SESSION, token: USDC, period_amount: 20_000_000n, period_seconds: DAY,
  start: START, expiry: START + 30 * DAY, recipient: null,
};
const erc20Recurring: PermissionScope = { ...erc20Limit, recipient: MERCHANT, period_seconds: 30 * DAY, expiry: START + 90 * DAY };
const ethLimit: PermissionScope = { ...erc20Limit, token: 'ETH', period_amount: 10n ** 17n };
const ethRecurring: PermissionScope = { ...ethLimit, recipient: MERCHANT };

const word = (n: bigint | number) => pad(toHex(n), { size: 32 });

describe('caveats for a scope', () => {
  it('an ERC-20 spending limit: amount per period, then expiry', () => {
    expect(caveatsFor(erc20Limit)).toEqual([
      { enforcer: E.ERC20PeriodTransferEnforcer, terms: concatHex([USDC.toLowerCase() as Hex, word(20_000_000n), word(DAY), word(START)]), args: '0x' },
      { enforcer: E.TimestampEnforcer, terms: concatHex([pad('0x00', { size: 16 }), pad(toHex(START + 30 * DAY), { size: 16 })]), args: '0x' },
    ]);
    expect((caveatsFor(erc20Limit)[0]!.terms.length - 2) / 2).toBe(116);
  });

  it('an ERC-20 recurring allowance also binds the recipient: calldata bytes 4..36 are the merchant', () => {
    const c = caveatsFor(erc20Recurring);
    expect(c).toHaveLength(3);
    expect(c[2]).toEqual({ enforcer: E.AllowedCalldataEnforcer, terms: concatHex([word(4), pad(MERCHANT.toLowerCase() as Hex, { size: 32 })]), args: '0x' });
  });

  it('an ETH spending limit forbids calldata, so a zero-value call cannot run as the user', () => {
    const c = caveatsFor(ethLimit);
    expect(c.map((x) => x.enforcer)).toEqual([E.NativeTokenPeriodTransferEnforcer, E.TimestampEnforcer, E.ExactCalldataEnforcer]);
    expect(c[0]!.terms).toBe(concatHex([word(10n ** 17n), word(DAY), word(START)]));
    expect(c[2]!.terms).toBe('0x');
  });

  it('an ETH recurring allowance binds the target to the recipient', () => {
    const c = caveatsFor(ethRecurring);
    expect(c.map((x) => x.enforcer)).toEqual([E.NativeTokenPeriodTransferEnforcer, E.TimestampEnforcer, E.ExactCalldataEnforcer, E.AllowedTargetsEnforcer]);
    expect(c[3]!.terms).toBe(MERCHANT.toLowerCase());
  });

  it.each([
    ['a zero amount', { period_amount: 0n }],
    ['a zero period', { period_seconds: 0 }],
    ['an expiry before the start', { expiry: START }],
    ['the session as its own recipient', { recipient: SESSION }],
    ['the user as delegate', { delegate: USER }],
    ['a zero recipient', { recipient: '0x0000000000000000000000000000000000000000' as Address }],
    ['a zero token', { token: '0x0000000000000000000000000000000000000000' as Address }],
    ['an amount above uint256', { period_amount: 2n ** 256n }],
  ])('refuses %s', (_, change) => {
    expect(() => caveatsFor({ ...erc20Limit, ...change })).toThrow(PermissionScopeError);
  });
});

const signed = (s: PermissionScope): Delegation => ({ ...unsignedDelegation(s, 7n), signature: '0x1234' });

describe('decoding a delegation back to its scope', () => {
  it.each([['erc20 limit', erc20Limit], ['erc20 recurring', erc20Recurring], ['eth limit', ethLimit], ['eth recurring', ethRecurring]])('%s round-trips', (_, s) => {
    expect(scopeFromDelegation(signed(s), s.chain_id)).toEqual({ ...s, extra_restrictions: [] });
  });

  const withCaveats = (caveats: Delegation['caveats']): Delegation => ({ ...signed(erc20Limit), caveats });
  const base = caveatsFor(erc20Limit);

  it.each([
    ['an unknown enforcer', [...base, { enforcer: getAddress('0x000000000000000000000000000000000000dEaD'), terms: '0x' as Hex, args: '0x' as Hex }]],
    ['no expiry', [base[0]!]],
    ['no amount limit', [base[1]!]],
    ['two amount limits', [base[0]!, base[0]!, base[1]!]],
    ['a recipient binding at another offset', [...base, { enforcer: E.AllowedCalldataEnforcer, terms: concatHex([word(36), pad(MERCHANT, { size: 32 })]), args: '0x' as Hex }]],
    ['an ETH limit with no calldata restriction', caveatsFor(ethLimit).slice(0, 2)],
    ['a start-time lower bound after the expiry', [base[0]!, { enforcer: E.TimestampEnforcer, terms: concatHex([pad(toHex(START + 31 * DAY), { size: 16 }), pad(toHex(START + 30 * DAY), { size: 16 })]), args: '0x' as Hex }]],
    ['caveat args set by someone', [{ ...base[0]!, args: '0x01' as Hex }, base[1]!]],
  ])('refuses %s', (_, caveats) => {
    expect(() => scopeFromDelegation(withCaveats(caveats as Delegation['caveats']), 31337)).toThrow(PermissionScopeError);
  });

  it('refuses a delegation that is not from the root authority', () => {
    expect(() => scopeFromDelegation({ ...signed(erc20Limit), authority: `0x${'11'.repeat(32)}` }, 31337)).toThrow(PermissionScopeError);
  });

  it('accepts extra caveats that can only narrow it, and lists them', () => {
    const extra = { enforcer: E.ValueLteEnforcer, terms: word(0), args: '0x' as Hex };
    expect(scopeFromDelegation(withCaveats([...base, extra]), 31337).extra_restrictions).toEqual(['ValueLteEnforcer']);
  });

  // BUGS #106: MetaMask's ERC-7715 grant adds a NonceEnforcer caveat (the user's revoke-all nonce), and K6 refused it.
  it('decodes a real MetaMask ERC-7715 grant from Sepolia, NonceEnforcer listed as a narrowing extra', () => {
    const { granted } = JSON.parse(readFileSync(new URL('../fixtures/metamask-erc7715-grant-sepolia.json', import.meta.url), 'utf8'));
    // v1.3.0 NonceEnforcer per MetaMask's documents/Deployments.md, code checked on Sepolia 2026-12-02.
    expect(E.NonceEnforcer).toBe(getAddress('0xDE4f2FAC4B3D87A1d9953Ca5FC09FCa7F366254f'));
    const [d] = decodePermissionContext(granted.context);
    expect(d!.caveats.map((c) => c.enforcer.toLowerCase())).toContain(E.NonceEnforcer.toLowerCase());
    expect(scopeFromDelegation(d!, 11155111)).toEqual({
      chain_id: 11155111, delegator: getAddress(granted.from), delegate: getAddress(granted.to), token: 'ETH', period_amount: 10n ** 15n,
      period_seconds: DAY, start: granted.permission.data.startTime, expiry: granted.rules[0].data.timestamp, recipient: null,
      extra_restrictions: ['NonceEnforcer'],
    });
  });
});

describe('a scope inside the approved one', () => {
  const got = { ...erc20Limit, extra_restrictions: [] };
  it('equal is inside', () => expect(scopeWithin(got, erc20Limit)).toEqual({ ok: true, recipient_onchain: true }));
  it('a smaller amount, shorter expiry or later start is inside', () => {
    expect(scopeWithin({ ...got, period_amount: 1n, expiry: START + DAY, start: START + 10 }, erc20Limit).ok).toBe(true);
  });
  it.each([
    ['a larger amount', { period_amount: 20_000_001n }],
    ['a shorter period (more per day)', { period_seconds: DAY - 1 }],
    ['a later expiry', { expiry: START + 31 * DAY }],
    ['an earlier start', { start: START - 1 }],
    ['another delegate', { delegate: MERCHANT }],
    ['another delegator', { delegator: MERCHANT }],
    ['another token', { token: 'ETH' as const }],
    ['another chain', { chain_id: 1 }],
    ['a recipient where none was asked', { recipient: MERCHANT }],
  ])('%s is not', (_, change) => expect(scopeWithin({ ...got, ...change }, erc20Limit).ok).toBe(false));

  it('a missing on-chain recipient is inside only when the caller accepts off-chain binding (ERC-7715)', () => {
    const noRecipient = { ...erc20Recurring, recipient: null, extra_restrictions: [] };
    expect(scopeWithin(noRecipient, erc20Recurring).ok).toBe(false);
    expect(scopeWithin(noRecipient, erc20Recurring, { allowOffchainRecipient: true })).toEqual({ ok: true, recipient_onchain: false });
  });
});

describe('typed data, context, redeem and revoke', () => {
  const DM = DELEGATION_FRAMEWORK.contracts.DelegationManager;
  it('typed data is DelegationManager v1.3.0 on the scope chain, and caveats carry no args', () => {
    const td = delegationTypedData(unsignedDelegation(erc20Limit, 7n), 31337);
    expect(td.domain).toEqual({ name: 'DelegationManager', version: '1', chainId: 31337, verifyingContract: DM });
    expect(td.primaryType).toBe('Delegation');
    expect(td.types.Caveat).toEqual([{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }]);
    expect(td.message).toMatchObject({ delegate: SESSION, delegator: USER, authority: `0x${'ff'.repeat(32)}`, salt: '7' });
  });

  it('the permission context is abi.encode(Delegation[]) and decodes back', () => {
    const d = signed(erc20Recurring);
    const ctx = encodePermissionContext([d]);
    expect(ctx).toBe(encodeAbiParameters(
      [{ type: 'tuple[]', components: [{ name: 'delegate', type: 'address' }, { name: 'delegator', type: 'address' }, { name: 'authority', type: 'bytes32' }, { name: 'caveats', type: 'tuple[]', components: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }, { name: 'args', type: 'bytes' }] }, { name: 'salt', type: 'uint256' }, { name: 'signature', type: 'bytes' }] }],
      [[d]],
    ));
    expect(decodePermissionContext(ctx)).toEqual([d]);
  });

  it('redeem: one context, single default mode, execution packed as target ++ value ++ calldata', () => {
    const d = signed(erc20Limit);
    const exec = transferExecution(erc20Limit, MERCHANT, 5_000_000n);
    const call = buildRedeemCall(d, exec);
    expect(call.to).toBe(DM);
    expect(call.value).toBe(0n);
    const { functionName, args } = decodeFunctionData({ abi: parseAbi(['function redeemDelegations(bytes[], bytes32[], bytes[])']), data: call.data });
    expect(functionName).toBe('redeemDelegations');
    expect(args).toEqual([[encodePermissionContext([d])], [`0x${'00'.repeat(32)}`], [encodePacked(['address', 'uint256', 'bytes'], [exec.to, exec.value, exec.data])]]);
    expect(exec.to).toBe(USDC);
  });

  it('an ETH transfer execution has the amount as value and no calldata', () => {
    expect(transferExecution(ethLimit, MERCHANT, 5n)).toEqual({ to: MERCHANT, value: 5n, data: '0x' });
  });

  it('revoke calls disableDelegation with the full struct, caveat args included', () => {
    const call = buildDisableCall(signed(erc20Limit));
    expect(call.to).toBe(DM);
    expect(call.data.slice(0, 10)).toBe(toFunctionSelector('disableDelegation((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))'));
  });
});

describe('the ERC-7715 request MetaMask is asked for', () => {
  it('an ERC-20 limit is erc20-token-periodic, not adjustable, with an expiry rule', () => {
    expect(permissionRequest(erc20Limit, 'Automatic payments up to 20 USDC a day')).toEqual({
      method: 'wallet_requestExecutionPermissions',
      params: [{
        chainId: '0x7a69', from: USER, to: SESSION,
        permission: { type: 'erc20-token-periodic', isAdjustmentAllowed: false, data: { tokenAddress: USDC, periodAmount: toHex(20_000_000n), periodDuration: DAY, startTime: START, justification: 'Automatic payments up to 20 USDC a day' } },
        rules: [{ type: 'expiry', data: { timestamp: START + 30 * DAY } }],
      }],
    });
  });
  it('an ETH limit is native-token-periodic', () => {
    expect(permissionRequest(ethLimit, 'x').params[0].permission).toMatchObject({ type: 'native-token-periodic', data: { periodAmount: toHex(10n ** 17n) } });
    expect(permissionRequest(ethLimit, 'x').params[0].permission.data).not.toHaveProperty('tokenAddress');
  });
});
