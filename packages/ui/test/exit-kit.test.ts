import { describe, expect, it } from 'vitest';
import { DELEGATION_FRAMEWORK, DELEGATION_MANAGER_V13_ABI, delegationHash, unsignedDelegation } from '@acl/builder';
import type { PermissionRecord } from '@acl/orchestrator';
import { decodeFunctionData, getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { revokeKit, sweepRawMatches, sweepValue } from '../src/exit-kit.ts';

/**
 * Leaving this app (README "Leaving this app"): the revoke kit carries, for each live permission, the delegation and
 * the exact disableDelegation transaction, so the user can end it from any wallet; and the session key's gas ETH can be
 * returned to the account.
 */

const USER = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const OTHER = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const SESSION = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const USDC = getAddress('0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8');

function record(over: Partial<PermissionRecord> & { salt?: bigint } = {}): PermissionRecord {
  const scope = { chain_id: 11155111, delegator: over.account ?? USER, delegate: SESSION, token: USDC, period_amount: 20_000_000n, period_seconds: 86_400, start: 1, expiry: 2_000_000_000, recipient: null };
  const delegation = { ...unsignedDelegation(scope, over.salt ?? 7n), signature: `0x${'ab'.repeat(65)}` as Hex };
  return {
    id: delegationHash(delegation),
    chain_id: 11155111,
    account: USER,
    via: 'TYPED_DATA',
    scope,
    delegation,
    recipient_onchain: true,
    asset: { symbol: 'USDC', decimals: 6 },
    request_id: 'r1',
    status: 'ACTIVE',
    granted_at: '2026-11-20T00:00:00.000Z',
    ...over,
  } as PermissionRecord;
}

describe('the revoke kit', () => {
  it('gives each live permission the disableDelegation call for exactly its delegation, from the account', () => {
    const p = record();
    const kit = revokeKit({ chain_id: 11155111, network: 'sepolia', account: USER, permissions: [p], session: { address: SESSION, balance_wei: '5' } });
    expect(kit.permissions).toHaveLength(1);
    const entry = kit.permissions[0]!;
    expect(entry.revoke.from).toBe(USER);
    expect(entry.revoke.to).toBe(DELEGATION_FRAMEWORK.contracts.DelegationManager);
    expect(entry.revoke.value).toBe('0');
    const decoded = decodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, data: entry.revoke.data });
    expect(decoded.functionName).toBe('disableDelegation');
    const d = decoded.args[0] as unknown as PermissionRecord['delegation'];
    expect(delegationHash({ ...d, caveats: [...d.caveats] })).toBe(p.id);
    expect(entry.cast).toContain(entry.revoke.data);
    expect(entry.delegation.salt).toBe('7');
  });

  it('is plain JSON: no bigint, so it saves and reloads as it is', () => {
    const kit = revokeKit({ chain_id: 11155111, network: 'sepolia', account: USER, permissions: [record()], session: null });
    expect(JSON.parse(JSON.stringify(kit))).toEqual(kit);
  });

  it('leaves out revoked and expired permissions, other accounts and other chains', () => {
    const kit = revokeKit({
      chain_id: 11155111,
      network: 'sepolia',
      account: USER,
      permissions: [record({ status: 'REVOKED', salt: 1n }), record({ status: 'EXPIRED', salt: 2n }), record({ account: OTHER, salt: 3n }), record({ chain_id: 31337, salt: 4n }), record({ salt: 5n })],
      session: null,
    });
    expect(kit.permissions.map((p) => p.delegation.salt)).toEqual(['5']);
  });

  it('never carries the session key, only its address', () => {
    const kit = revokeKit({ chain_id: 11155111, network: 'sepolia', account: USER, permissions: [record()], session: { address: SESSION, balance_wei: '5' } });
    expect(Object.keys(kit.session_key!)).toEqual(['address', 'balance_wei', 'note']);
  });
});

describe('returning the session ETH', () => {
  it('sends the balance less a 21,000-gas fee, or nothing when the fee is larger', () => {
    expect(sweepValue(10n ** 16n, 10n ** 9n)).toBe(10n ** 16n - 21_000n * 10n ** 9n);
    expect(sweepValue(21_000n * 10n ** 9n, 10n ** 9n)).toBeNull();
    expect(sweepValue(0n, 1n)).toBeNull();
  });

  it('broadcasts only signed bytes that are exactly that transfer to the account', async () => {
    const key = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const sign = (to: Hex, value: bigint, data: Hex = '0x') => key.signTransaction({ type: 'legacy', chainId: 11155111, to, value, data, nonce: 0, gas: 21_000n, gasPrice: 1n });
    const want = { to: USER, value: 5n, chain_id: 11155111 };
    expect(sweepRawMatches(await sign(USER, 5n), want)).toBe(true);
    expect(sweepRawMatches(await sign(OTHER, 5n), want)).toBe(false);
    expect(sweepRawMatches(await sign(USER, 6n), want)).toBe(false);
    expect(sweepRawMatches(await sign(USER, 5n, '0x01'), want)).toBe(false);
    expect(sweepRawMatches('0xdead', want)).toBe(false);
  });
});
