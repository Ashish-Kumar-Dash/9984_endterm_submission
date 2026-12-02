/** Transaction history in the vault: recorded per account and chain, survives a reopen, and feeds "sent today". */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Vault, type HistoryEntry } from '../src/index.ts';

const KEY = 'ab'.repeat(32);
const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0';
const dirs: string[] = [];
const open: Vault[] = [];
afterEach(() => {
  for (const v of open.splice(0)) v.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function vaultAt(now: () => Date, path?: string) {
  const p = path ?? join((() => { const d = mkdtempSync(join(tmpdir(), 'hist-')); dirs.push(d); return d; })(), 'vault.db');
  const v = new Vault({ path: p, keyHex: KEY, now });
  open.push(v);
  return { v, path: p };
}

const entry = (over: Partial<HistoryEntry> = {}) => ({
  request_id: crypto.randomUUID(), chain_id: 31337, account: ME, action: 'TRANSFER_ERC20', token: USDC, amount: '1000000',
  amount_display: '1 USDC', counterparty: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', counterparty_label: 'Carol',
  tx_hash: `0x${'11'.repeat(32)}`, status: 'CONFIRMED' as const, ...over,
});

describe('history store', () => {
  it('lists newest first, per account and chain, and survives a reopen', () => {
    let t = Date.parse('2026-11-14T10:00:00');
    const { v, path } = vaultAt(() => new Date((t += 1000)));
    const a = v.history.record(entry());
    const b = v.history.record(entry({ amount: '2000000', amount_display: '2 USDC' }));
    v.history.record(entry({ account: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' }));
    v.history.record(entry({ chain_id: 11155111 }));
    expect(v.history.list(31337, ME.toLowerCase()).map((e) => e.request_id)).toEqual([b.request_id, a.request_id]);
    v.close();
    open.splice(0);
    const again = vaultAt(() => new Date(t), path).v;
    expect(again.history.list(31337, ME).map((e) => e.request_id)).toEqual([b.request_id, a.request_id]);
  });

  it('keeps names and addresses encrypted at rest', () => {
    const { v, path } = vaultAt(() => new Date());
    v.history.record(entry({ counterparty_label: 'CanaryContactName' }));
    v.close();
    open.splice(0);
    expect(readFileSync(path).includes('CanaryContactName')).toBe(false);
  });

  it('sent today counts transfers and approvals that may have gone through, never reverts, and only today', () => {
    let now = new Date('2026-11-14T09:00:00');
    const { v } = vaultAt(() => now);
    v.history.record(entry({ amount: '1000000' }));
    v.history.record(entry({ amount: '2000000', status: 'PENDING' }));
    v.history.record(entry({ amount: '4000000', status: 'UNVERIFIED' }));
    v.history.record(entry({ amount: '8000000', status: 'FAILED' }));
    v.history.record(entry({ amount: '16000000', action: 'APPROVE' }));
    v.history.record(entry({ action: 'TRANSFER_NATIVE', token: 'eth', amount: '5' }));
    expect(v.history.spentToday(31337, ME)).toEqual(new Map([[USDC, 23000000n], ['eth', 5n]]));
    now = new Date('2026-11-15T09:00:00');
    expect(v.history.spentToday(31337, ME, now)).toEqual(new Map());
  });

  it('approvals to different spenders share one daily limit; a revoke adds nothing (bug 43)', () => {
    const { v } = vaultAt(() => new Date('2026-11-14T09:00:00'));
    v.history.record(entry({ action: 'APPROVE', amount: '60000000', counterparty: '0x000000000022D473030F116dDEE9F6B43aC78BA3' }));
    v.history.record(entry({ action: 'APPROVE', amount: '60000000', counterparty: '0x90F79bf6EB2c4f870365E785982E1f101E93b906' }));
    v.history.record(entry({ action: 'REVOKE_APPROVAL', amount: '0' }));
    expect(v.history.spentToday(31337, ME)).toEqual(new Map([[USDC, 120000000n]]));
  });

  it('the daily total is a rolling 24 hours, so local midnight does not reset it (bug 44)', () => {
    const { v } = vaultAt(() => new Date('2026-11-14T23:59:00'));
    v.history.record(entry({ amount: '1000000' }));
    expect(v.history.spentToday(31337, ME, new Date('2026-11-15T00:01:00'))).toEqual(new Map([[USDC, 1000000n]]));
    expect(v.history.spentToday(31337, ME, new Date('2026-11-15T23:58:00'))).toEqual(new Map([[USDC, 1000000n]]));
    expect(v.history.spentToday(31337, ME, new Date('2026-11-16T00:00:00'))).toEqual(new Map());
  });

  it('updates a status, and clears one chain without touching another', () => {
    const { v } = vaultAt(() => new Date());
    const e = v.history.record(entry({ status: 'PENDING' }));
    v.history.record(entry({ chain_id: 11155111 }));
    v.history.setStatus(e.request_id, 'FAILED');
    expect(v.history.list(31337, ME)[0]!.status).toBe('FAILED');
    expect(v.history.clearChain(31337)).toBe(1);
    expect(v.history.list(31337, ME)).toEqual([]);
    expect(v.history.list(11155111, ME)).toHaveLength(1);
  });
});
