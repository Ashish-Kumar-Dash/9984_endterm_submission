/** History entries from what the user approved (src/history.ts), and the list route's receipt refresh. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Vault, type Submission } from '@acl/orchestrator';
import { entriesFor, entryFor, historyRoutes, knownCounterparties, transferOf, type ReceiptCheck } from '../src/history.ts';

const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const CAROL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const USDC = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0';
const HASH = `0x${'ab'.repeat(32)}` as const;
const transferData = `0xa9059cbb${CAROL.slice(2).toLowerCase().padStart(64, '0')}${(1_000_000n).toString(16).padStart(64, '0')}`;

/** Only the parts of a Submission that entryFor reads. */
function approved(over: { action?: string; source?: object; calls?: unknown[] } = {}): Submission {
  return {
    request_id: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
    resolved: { action: over.action ?? 'TRANSFER_ERC20' },
    pending: {
      payload: { kind: 'TX', chain_id: 31337, from: ME, calls: over.calls ?? [{ to: USDC, value: '0', data: transferData }] },
      render_model: {
        fields: [
          { key: 'token', canonical: USDC.toLowerCase(), display: USDC, source: { kind: 'USER' }, untrusted: false },
          { key: 'recipient', canonical: CAROL.toLowerCase(), display: CAROL, source: over.source ?? { kind: 'ADDRESS_BOOK', contact_label: 'Carol' }, untrusted: false },
          { key: 'amount', canonical: '1000000', display: '1 USDC (1000000 base units)', source: { kind: 'USER' }, untrusted: false },
        ],
      },
    },
  } as unknown as Submission;
}
const done = (over: Partial<Submission> = {}) => ({ tx_hash: HASH, post_verified: true, ...over }) as unknown as Submission;
const ctx = (receipt: ReceiptCheck = async () => 'success') => ({ chain_id: 31337, account: ME, receipt });

const dirs: string[] = [];
const vaults: Vault[] = [];
afterEach(() => {
  for (const v of vaults.splice(0)) v.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('history entries', () => {
  it('records what the confirmation screen showed: amount as read, contact name, checksummed address', async () => {
    expect(await entryFor(approved(), done(), ctx())).toMatchObject({
      action: 'TRANSFER_ERC20', token: USDC.toLowerCase(), amount: '1000000', amount_display: '1 USDC',
      counterparty: CAROL, counterparty_label: 'Carol', tx_hash: HASH, status: 'CONFIRMED',
    });
  });

  it('nothing broadcast, nothing recorded', async () => {
    expect(await entryFor(approved(), done({ tx_hash: undefined }), ctx())).toBeNull();
  });

  it('status from the receipt when K6 did not confirm: reverted is FAILED, mined is UNVERIFIED, none is PENDING', async () => {
    const not = done({ post_verified: false });
    expect((await entryFor(approved(), not, ctx(async () => 'reverted')))!.status).toBe('FAILED');
    expect((await entryFor(approved(), not, ctx(async () => 'success')))!.status).toBe('UNVERIFIED');
    expect((await entryFor(approved(), not, ctx(async () => null)))!.status).toBe('PENDING');
  });

  it('only a CONFIRMED send makes its counterparty known (R11, R15): UNVERIFIED, PENDING and FAILED do not', async () => {
    const entries = await Promise.all((['CONFIRMED', 'UNVERIFIED', 'PENDING', 'FAILED'] as const).map(async (status, i) => {
      const e = (await entryFor(approved(), done(), ctx()))!;
      return { ...e, request_id: `r${i}`, counterparty: `0x${String(i + 1).repeat(40)}`, status, created_at: 0 };
    }));
    expect(knownCounterparties(entries, ['TRANSFER_ERC20'])).toEqual([{ label: 'Carol', address: `0x${'1'.repeat(40)}` }]);
    // Filtered by action too: these are token transfers, so none is a past spender (R5).
    expect(knownCounterparties(entries, ['APPROVE'])).toEqual([]);
  });

  it('a typed address keeps no contact name', async () => {
    expect((await entryFor(approved({ source: { kind: 'USER' } }), done(), ctx()))!.counterparty_label).toBeNull();
  });

  it('reads native and ERC-20 transfers from the signed payload, and nothing from an approval', () => {
    expect(transferOf({ calls: [{ to: CAROL, value: '5', data: '0x' }] })).toEqual({ token: 'eth', amount: 5n });
    expect(transferOf({ calls: [{ to: USDC, value: '0', data: transferData }] })).toEqual({ token: USDC.toLowerCase(), amount: 1_000_000n });
    expect(transferOf({ calls: [{ to: USDC, value: '0', data: `0x095ea7b3${'00'.repeat(64)}` }] })).toBeNull();
  });
});

describe('batch history', () => {
  const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const ethCall = { to: ALICE, value: '10000000000000000', data: '0x' };
  const usdcCall = { to: USDC, value: '0', data: transferData };
  /** A sent batch: 0.01 ETH to Alice and 1 USDC to Carol (assertion calls are skipped by batchActions, verifier tests). */
  const batchApproved = (calls: unknown[]) => ({
    request_id: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
    resolved: { action: 'BATCH', slots: { batch: [{ asset: { symbol: 'ETH', decimals: 18 } }, { asset: { symbol: 'USDC', contractAddress: USDC, decimals: 6 } }] } },
    pending: { payload: { kind: 'BATCH', chain_id: 31337, from: ME, calls, atomic_required: true }, render_model: { fields: [] } },
  }) as unknown as Submission;

  it('one entry per action, each with its own token and amount; an approval moves nothing', async () => {
    const entries = await entriesFor(batchApproved([ethCall, usdcCall]), done(), ctx());
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ request_id: '6f9619ff-8b86-4011-b42d-00c04fc964ff:1', action: 'TRANSFER_NATIVE', token: 'eth', amount: '10000000000000000', amount_display: '0.01 ETH', counterparty: ALICE, status: 'CONFIRMED' });
    expect(entries[1]).toMatchObject({ request_id: '6f9619ff-8b86-4011-b42d-00c04fc964ff:2', action: 'TRANSFER_ERC20', token: USDC.toLowerCase(), amount: '1000000', amount_display: '1 USDC', counterparty: CAROL });
    expect(await entriesFor(batchApproved([ethCall]), done({ tx_hash: undefined }), ctx())).toEqual([]);
  });

  it('a sent batch uses up today\'s limit per token, as separate requests would', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ui-hist-batch-'));
    dirs.push(dir);
    const vault = new Vault({ path: join(dir, 'vault.db'), keyHex: 'cd'.repeat(32) });
    vaults.push(vault);
    for (const e of await entriesFor(batchApproved([ethCall, usdcCall]), done(), ctx())) vault.history.record(e);
    const spent = vault.history.spentToday(31337, ME);
    expect(spent.get('eth')).toBe(10_000_000_000_000_000n);
    expect(spent.get(USDC.toLowerCase())).toBe(1_000_000n);
  });

  it('a single request is still the one entry entryFor gives', async () => {
    expect(await entriesFor(approved(), done(), ctx())).toEqual([await entryFor(approved(), done(), ctx())]);
  });
});

describe('history route', () => {
  it('lists the account\'s entries and settles a pending one from its receipt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ui-hist-'));
    dirs.push(dir);
    const vault = new Vault({ path: join(dir, 'vault.db'), keyHex: 'cd'.repeat(32) });
    vaults.push(vault);
    vault.history.record((await entryFor(approved(), done({ post_verified: false }), ctx(async () => null)))!);
    let mined = false;
    const route = historyRoutes(() => vault.history, { chain_id: 31337, account: () => ME, receipt: async () => (mined ? 'success' : null) });
    const first = (await route('/api/history/list'))!.body as { entries: Array<{ status: string; counterparty_label: string }> };
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]).toMatchObject({ status: 'PENDING', counterparty_label: 'Carol' });
    mined = true;
    const second = (await route('/api/history/list'))!.body as { entries: Array<{ status: string }> };
    expect(second.entries[0]!.status).toBe('UNVERIFIED');
    expect(await route('/api/other')).toBeNull();
    const none = historyRoutes(() => vault.history, { chain_id: 31337, account: () => null, receipt: async () => null });
    expect(((await none('/api/history/list'))!.body as { entries: unknown[] }).entries).toEqual([]);
  });

  it('marks a pending entry unchecked while the RPCs refuse the receipt lookup, and clears it once they answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ui-hist-'));
    dirs.push(dir);
    const vault = new Vault({ path: join(dir, 'vault.db'), keyHex: 'cd'.repeat(32) });
    vaults.push(vault);
    vault.history.record((await entryFor(approved(), done({ post_verified: false }), ctx(async () => 'unavailable')))!);
    let answer: 'unavailable' | null = 'unavailable';
    const route = historyRoutes(() => vault.history, { chain_id: 31337, account: () => ME, receipt: async () => answer });
    const refused = (await route('/api/history/list'))!.body as { entries: Array<{ status: string; unchecked: boolean }> };
    expect(refused.entries[0]).toMatchObject({ status: 'PENDING', unchecked: true });
    answer = null; // the node answered: no receipt yet
    const answered = (await route('/api/history/list'))!.body as { entries: Array<{ status: string; unchecked: boolean }> };
    expect(answered.entries[0]).toMatchObject({ status: 'PENDING', unchecked: false });
  });
});
