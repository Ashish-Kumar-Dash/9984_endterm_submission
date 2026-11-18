/**
 * [9] for session permissions (docs/session-permissions.md): a grant (typed data or ERC-7715 request), a revoke, and a
 * redemption are each decoded twice, by the builder's code and by an independent decoder here, and must equal the
 * scope code resolved. The decoded fields are what the confirmation screen shows.
 */
import { describe, expect, it } from 'vitest';
import { SimulatedBundle, UnsignedPayload } from '@acl/interfaces';
import {
  buildDisableCall, buildRedeemCall, caveatsFor, delegationTypedData, permissionRequest, transferExecution, unsignedDelegation, type Delegation,
  type PermissionScope,
} from '@acl/builder';
import { getAddress, toHex, type Address, type Hex } from 'viem';
import { verifyPermission } from '../src/permission.ts';

const USER = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const SESSION = getAddress('0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc');
const MERCHANT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const ATTACKER = getAddress('0x90F79bf6EB2c4f870365E785982E1f101E93b906');
const USDC = getAddress('0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0');
const START = 1_800_000_000;
const scope: PermissionScope = { chain_id: 31337, delegator: USER, delegate: SESSION, token: USDC, period_amount: 20_000_000n, period_seconds: 86_400, start: START, expiry: START + 30 * 86_400, recipient: null };
const recurring: PermissionScope = { ...scope, recipient: MERCHANT };
const SALT = 42n;

const typedPayload = (s: PermissionScope, d = unsignedDelegation(s, SALT)) => UnsignedPayload.parse({ kind: 'TYPED_DATA', chain_id: s.chain_id, from: s.delegator, typed_data: delegationTypedData(d, s.chain_id) });
const field = (b: SimulatedBundle, key: string) => b.decoded.find((f) => f.key === key)?.canonical;
const run = (payload: UnsignedPayload, check: Parameters<typeof verifyPermission>[0]['check']) => verifyPermission({ requestId: 'req-1', payload, check, configuredChainId: 31337 });

describe('a grant as typed data', () => {
  it('passes and shows the scope from code', async () => {
    const b = await run(typedPayload(recurring), { kind: 'GRANT', expected: recurring, salt: SALT });
    expect(b.verified).toBe(true);
    expect(SimulatedBundle.parse(b)).toBeTruthy();
    expect(Object.fromEntries(b.decoded.map((f) => [f.key, f.canonical]))).toEqual({
      chain_id: '31337', action: 'grant_permission', delegate: SESSION.toLowerCase(), token: USDC.toLowerCase(), period_cap: '20000000',
      period: '86400', expiry: String(START + 30 * 86_400), recipient: MERCHANT.toLowerCase(), verifying_contract: '0xdb9b1e94b5b69df7e401ddbede43491141047db3',
    });
    expect(b.risk_flags).toContain('DELEGATION_GRANT');
  });

  it('an ETH limit shows ETH and no recipient', async () => {
    const eth = { ...scope, token: 'ETH' as const };
    const b = await run(typedPayload(eth), { kind: 'GRANT', expected: eth, salt: SALT });
    expect(b.verified).toBe(true);
    expect(field(b, 'token')).toBe('ETH');
    expect(field(b, 'recipient')).toBeUndefined();
  });

  it.each<[string, () => UnsignedPayload]>([
    ['a higher limit than approved', () => typedPayload(scope, unsignedDelegation({ ...scope, period_amount: 20_000_001n }, SALT))],
    ['another delegate', () => typedPayload(scope, unsignedDelegation({ ...scope, delegate: ATTACKER }, SALT))],
    ['a later expiry', () => typedPayload(scope, unsignedDelegation({ ...scope, expiry: scope.expiry + 1 }, SALT))],
    ['a dropped recipient binding', () => typedPayload(recurring, unsignedDelegation(scope, SALT))],
    ['another salt', () => typedPayload(scope, unsignedDelegation(scope, SALT + 1n))],
    ['another verifying contract', () => {
      const p = typedPayload(scope) as Extract<UnsignedPayload, { kind: 'TYPED_DATA' }>;
      return { ...p, typed_data: { ...p.typed_data, domain: { ...p.typed_data.domain, verifyingContract: ATTACKER } } };
    }],
    ['an extra caveat', () => {
      const d = unsignedDelegation(scope, SALT);
      return typedPayload(scope, { ...d, caveats: [...d.caveats, caveatsFor(recurring)[2]!] });
    }],
  ])('fails K1 for %s', async (_, make) => {
    const expected = make === undefined ? scope : scope;
    const b = await run(make(), { kind: 'GRANT', expected: _ === 'a dropped recipient binding' ? recurring : expected, salt: SALT });
    expect(b.checks.K1).toBe('FAIL');
    expect(b.verified).toBe(false);
  });
});

describe('a grant as an ERC-7715 request', () => {
  const sepolia = { ...recurring, chain_id: 11155111 };
  const payload = (req = permissionRequest(sepolia, 'x').params[0], recipient: Address | null = MERCHANT) =>
    UnsignedPayload.parse({ kind: 'PERMISSION_REQUEST', chain_id: 11155111, from: USER, request: req, recipient });

  it('passes; the recipient is shown from the payload, bound off chain', async () => {
    const b = await verifyPermission({ requestId: 'req-1', payload: payload(), check: { kind: 'GRANT', expected: sepolia, salt: SALT, justification: 'x' }, configuredChainId: 11155111 });
    expect(b.verified).toBe(true);
    expect(field(b, 'recipient')).toBe(MERCHANT.toLowerCase());
    expect(field(b, 'period_cap')).toBe('20000000');
  });

  it.each([
    ['a different amount', { ...permissionRequest(sepolia, 'x').params[0], permission: { ...permissionRequest(sepolia, 'x').params[0].permission, data: { ...permissionRequest(sepolia, 'x').params[0].permission.data, periodAmount: toHex(20_000_001n) } } }, MERCHANT],
    ['another session', { ...permissionRequest(sepolia, 'x').params[0], to: ATTACKER }, MERCHANT],
    ['no recipient where one was approved', permissionRequest(sepolia, 'x').params[0], null],
  ] as const)('fails K1 for %s', async (_, req, recipient) => {
    const b = await verifyPermission({ requestId: 'req-1', payload: payload(req as never, recipient), check: { kind: 'GRANT', expected: sepolia, salt: SALT, justification: 'x' }, configuredChainId: 11155111 });
    expect(b.checks.K1).toBe('FAIL');
  });
});

const signed = (s: PermissionScope): Delegation => ({ ...unsignedDelegation(s, SALT), signature: `0x${'11'.repeat(65)}` as Hex });
const txPayload = (from: Address, call: { to: Address; value: bigint; data: Hex }) => UnsignedPayload.parse({ kind: 'TX', chain_id: 31337, from, calls: [{ to: call.to, value: call.value.toString(), data: call.data }] });

describe('a revoke', () => {
  const d = signed(recurring);
  it('passes for disableDelegation of the stored delegation, from the user', async () => {
    const b = await run(txPayload(USER, buildDisableCall(d)), { kind: 'REVOKE', delegation: d, scope: recurring });
    expect(b.verified).toBe(true);
    expect(field(b, 'action')).toBe('revoke_permission');
    expect(field(b, 'delegate')).toBe(SESSION.toLowerCase());
    expect(field(b, 'period_cap')).toBe('20000000');
  });
  it.each<[string, UnsignedPayload]>([
    ['another delegation', txPayload(USER, buildDisableCall(signed({ ...recurring, period_amount: 1n })))],
    ['sent from another account', txPayload(SESSION, buildDisableCall(d))],
    ['with value', txPayload(USER, { ...buildDisableCall(d), value: 1n })],
  ])('fails K1 for %s', async (_, p) => {
    expect((await run(p, { kind: 'REVOKE', delegation: d, scope: recurring })).checks.K1).toBe('FAIL');
  });
});

describe('a redemption by the session key', () => {
  const d = signed(scope);
  const redeem = (to: Address, amount: bigint, del = d) => txPayload(SESSION, buildRedeemCall(del, transferExecution(scope, to, amount)));
  const check = (to: Address, amount: bigint) => ({ kind: 'REDEEM' as const, delegation: d, scope, transfer: { to, amount } });

  it('passes for exactly the requested transfer, sent by the session key', async () => {
    const b = await run(redeem(MERCHANT, 5_000_000n), check(MERCHANT, 5_000_000n));
    expect(b.verified).toBe(true);
    expect(Object.fromEntries(b.decoded.map((f) => [f.key, f.canonical]))).toMatchObject({ action: 'transfer_erc20', recipient: MERCHANT.toLowerCase(), amount: '5000000', token: USDC.toLowerCase(), delegate: SESSION.toLowerCase() });
  });
  it.each<[string, UnsignedPayload]>([
    ['another recipient', redeem(ATTACKER, 5_000_000n)],
    ['another amount', redeem(MERCHANT, 5_000_001n)],
    ['another delegation', redeem(MERCHANT, 5_000_000n, signed({ ...scope, period_amount: 10n ** 12n }))],
    ['sent by the user', txPayload(USER, buildRedeemCall(d, transferExecution(scope, MERCHANT, 5_000_000n)))],
  ])('fails K1 for %s', async (_, p) => {
    expect((await run(p, check(MERCHANT, 5_000_000n))).checks.K1).toBe('FAIL');
  });
  it('fails K2 when the simulation reverts', async () => {
    const b = await verifyPermission({ requestId: 'req-1', payload: redeem(MERCHANT, 5_000_000n), check: check(MERCHANT, 5_000_000n), configuredChainId: 31337, simulation: { reverted: true, state_diff: [] } });
    expect(b.checks.K2).toBe('FAIL');
  });
});
