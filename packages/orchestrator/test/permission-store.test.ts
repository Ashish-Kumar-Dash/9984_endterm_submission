/** Signed delegations in the vault: one live permission per account and chain, kept across a reopen, revoked by id. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { unsignedDelegation, type PermissionScope } from '@acl/builder';
import { getAddress, type Hex } from 'viem';
import { Vault, type PermissionRecord } from '../src/index.ts';

const KEY = 'cd'.repeat(32);
const ME = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const SESSION = getAddress('0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc');
const USDC = getAddress('0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0');
const START = 1_800_000_000;
const dirs: string[] = [];
const open: Vault[] = [];
afterEach(() => {
  for (const v of open.splice(0)) v.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function vaultAt(path?: string) {
  const p = path ?? join((() => { const d = mkdtempSync(join(tmpdir(), 'perm-')); dirs.push(d); return d; })(), 'vault.db');
  const v = new Vault({ path: p, keyHex: KEY, now: () => new Date('2027-01-15T10:00:00Z') });
  open.push(v);
  return { v, path: p };
}

const scope: PermissionScope = { chain_id: 31337, delegator: ME, delegate: SESSION, token: USDC, period_amount: 20_000_000n, period_seconds: 86_400, start: START, expiry: START + 30 * 86_400, recipient: null };
const record = (over: Partial<PermissionRecord> = {}): Omit<PermissionRecord, 'status' | 'granted_at' | 'id'> => ({
  chain_id: 31337, account: ME, via: 'TYPED_DATA', scope, delegation: { ...unsignedDelegation(scope, 1n), signature: `0x${'22'.repeat(65)}` as Hex }, recipient_onchain: true, request_id: 'req-1', ...over,
});

describe('permission store', () => {
  it('stores a granted delegation, finds it as the live one, and keeps it across a reopen', () => {
    const { v, path } = vaultAt();
    const r = v.permissions.add(record());
    expect(r.status).toBe('ACTIVE');
    expect(r.id).toMatch(/^0x[0-9a-f]{64}$/); // the delegation hash
    expect(v.permissions.active(31337, ME, START + 10)).toEqual(r);
    v.close();
    const again = vaultAt(path).v;
    expect(again.permissions.active(31337, ME, START + 10)).toEqual(r);
    expect(again.permissions.active(31337, ME, START + 10)?.scope.period_amount).toBe(20_000_000n);
  });

  it('a permission past its expiry is not live, and is listed as expired', () => {
    const { v } = vaultAt();
    v.permissions.add(record());
    expect(v.permissions.active(31337, ME, START + 30 * 86_400)).toBeNull();
    expect(v.permissions.list(31337, ME, START + 30 * 86_400)[0]?.status).toBe('EXPIRED');
  });

  it('is per account and chain', () => {
    const { v } = vaultAt();
    v.permissions.add(record());
    expect(v.permissions.active(11155111, ME, START)).toBeNull();
    expect(v.permissions.active(31337, SESSION, START)).toBeNull();
  });

  it('refuses a second live permission for the same token and recipient, but allows different tokens or recipients', () => {
    const { v } = vaultAt();
    const first = v.permissions.add(record());
    expect(() => v.permissions.add(record({ delegation: { ...unsignedDelegation(scope, 2n), signature: '0x01' } }))).toThrow(/already/);

    const ethScope: PermissionScope = { ...scope, token: 'ETH', period_amount: 1_000_000_000_000_000_000n };
    const second = v.permissions.add(record({ scope: ethScope, delegation: { ...unsignedDelegation(ethScope, 3n), signature: '0x01' }, request_id: 'req-2' }));

    const merchantScope: PermissionScope = { ...scope, recipient: getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8') };
    const third = v.permissions.add(record({ scope: merchantScope, delegation: { ...unsignedDelegation(merchantScope, 4n), signature: '0x01' }, request_id: 'req-3' }));

    expect(v.permissions.activeAll(31337, ME, START + 10).map((r) => r.id)).toEqual([third.id, second.id, first.id]);
  });

  it('a revoked permission is no longer live and records the transaction', () => {
    const { v } = vaultAt();
    const r = v.permissions.add(record());
    v.permissions.markRevoked(r.id, `0x${'33'.repeat(32)}`);
    expect(v.permissions.active(31337, ME, START)).toBeNull();
    expect(v.permissions.list(31337, ME, START)[0]).toMatchObject({ status: 'REVOKED', revoke_tx: `0x${'33'.repeat(32)}` });
    // A new one can be granted after a revoke.
    expect(v.permissions.add(record({ delegation: { ...unsignedDelegation(scope, 3n), signature: '0x01' } })).status).toBe('ACTIVE');
  });

  it('the database file does not hold the delegation in the clear', () => {
    const { v, path } = vaultAt();
    v.permissions.add(record());
    v.close();
    expect(readFileSync(path).includes(Buffer.from(SESSION.slice(2).toLowerCase()))).toBe(false);
  });
});
