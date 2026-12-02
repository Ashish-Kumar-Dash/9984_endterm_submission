/** ReminderStore in Vault: encrypted at rest, scoped per chain + account, survives reopen. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Vault } from '../src/index.ts';

const KEY = 'cd'.repeat(32);
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OTHER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

const dirs: string[] = [];
const open: Vault[] = [];
afterEach(() => {
  for (const v of open.splice(0)) v.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function vaultAt(now: () => Date, path?: string) {
  const p = path ?? join((() => { const d = mkdtempSync(join(tmpdir(), 'rem-')); dirs.push(d); return d; })(), 'vault.db');
  const v = new Vault({ path: p, keyHex: KEY, now });
  open.push(v);
  return { v, path: p };
}

describe('reminder store', () => {
  it('persists across Vault reopen, stays encrypted on disk, and isolates chain + account', () => {
    let t = Date.parse('2026-11-28T10:00:00Z');
    const { v, path } = vaultAt(() => new Date((t += 1000)));
    const r1 = v.reminders.create({
      chain_id: 11155111,
      account: ME,
      due_at: '2026-11-29T00:00:00Z',
      timezone: 'UTC',
      due_display: 'Sun, Nov 29, 2026 · 00:00 AM',
      summary: 'Pay Alice 0.05 ETH (SecretCanary)',
      segments: [{ text: 'pay 0.05 ETH to Alice', pasted: false }],
      document_ids: [],
      has_amount: true,
      has_recipient: true,
      counterparty: { kind: 'CONTACT', label: 'Alice', address: ALICE },
    });
    v.reminders.create({
      chain_id: 31337,
      account: ME,
      due_at: '2026-11-28T09:00:00Z',
      timezone: 'UTC',
      due_display: 'Sat, Nov 28, 2026 · 09:00 AM',
      summary: 'Anvil reminder',
      segments: [{ text: 'pay 1 ETH to Bob', pasted: false }],
      has_amount: true,
      has_recipient: true,
    });
    v.reminders.create({
      chain_id: 11155111,
      account: OTHER,
      due_at: '2026-11-28T09:00:00Z',
      timezone: 'UTC',
      due_display: 'Sat, Nov 28, 2026 · 09:00 AM',
      summary: 'Other account reminder',
      segments: [{ text: 'pay 2 ETH to Bob', pasted: false }],
      has_amount: true,
      has_recipient: true,
    });

    v.close();
    open.splice(0);
    expect(readFileSync(path).includes('SecretCanary')).toBe(false);

    const reopened = vaultAt(() => new Date(t), path).v;
    const list = reopened.reminders.list(11155111, ME);
    expect(list).toHaveLength(1);
    expect(list[0]!.reminder_id).toBe(r1.reminder_id);
    expect(list[0]!.segments).toEqual([{ text: 'pay 0.05 ETH to Alice', pasted: false }]);
  });

  it('tracks due queries, snooze, dismiss, triggered/revert, and paid states', () => {
    const now = new Date('2026-11-28T10:00:00Z');
    const { v } = vaultAt(() => now);
    const dueNow = v.reminders.create({
      chain_id: 11155111,
      account: ME,
      due_at: '2026-11-28T09:30:00Z',
      timezone: 'UTC',
      due_display: 'Sat, Nov 28, 2026 · 9:30 AM',
      summary: 'Pay Alice',
      segments: [{ text: 'pay to Alice', pasted: false }],
      has_amount: false,
      has_recipient: true,
    });
    const future = v.reminders.create({
      chain_id: 11155111,
      account: ME,
      due_at: '2026-11-29T00:00:00Z',
      timezone: 'UTC',
      due_display: 'Sun, Nov 29, 2026 · 00:00 AM',
      summary: 'Pay Bob',
      segments: [{ text: 'pay 1 ETH to Bob', pasted: false }],
      has_amount: true,
      has_recipient: true,
    });

    expect(v.reminders.due(11155111, ME, now).map((r) => r.reminder_id)).toEqual([dueNow.reminder_id]);

    v.reminders.markTriggered(dueNow.reminder_id, 'req-1');
    expect(v.reminders.get(dueNow.reminder_id)?.status).toBe('TRIGGERED');

    v.reminders.revertTriggered(dueNow.reminder_id);
    expect(v.reminders.get(dueNow.reminder_id)?.status).toBe('PENDING');

    v.reminders.snooze(dueNow.reminder_id, '2026-11-28T11:00:00Z', 'Sat, Nov 28, 2026 · 11:00 AM');
    expect(v.reminders.due(11155111, ME, now)).toEqual([]);
    expect(v.reminders.due(11155111, ME, new Date('2026-11-28T11:00:00Z')).map((r) => r.reminder_id)).toEqual([dueNow.reminder_id]);

    v.reminders.markPaid(dueNow.reminder_id, `0x${'22'.repeat(32)}`);
    expect(v.reminders.get(dueNow.reminder_id)?.status).toBe('PAID');
    expect(v.reminders.due(11155111, ME, new Date('2026-11-28T12:00:00Z'))).toEqual([]);

    v.reminders.dismiss(future.reminder_id);
    expect(v.reminders.get(future.reminder_id)?.status).toBe('DISMISSED');
  });

  it('updates active reminders and refuses closed ones', () => {
    const now = new Date('2026-11-28T10:00:00Z');
    const { v } = vaultAt(() => now);
    const created = v.reminders.create({
      chain_id: 11155111,
      account: ME,
      due_at: '2026-11-29T00:00:00Z',
      timezone: 'UTC',
      due_display: 'Sun, Nov 29, 2026 · 00:00 AM',
      summary: 'Pay Alice 0.05 ETH',
      segments: [{ text: 'pay 0.05 ETH to Alice', pasted: false }],
      has_amount: true,
      has_recipient: true,
      counterparty: { kind: 'CONTACT', contact_id: 'c1', label: 'Alice', address: ALICE },
    });
    v.reminders.markTriggered(created.reminder_id, 'req-old');

    const updated = v.reminders.update(created.reminder_id, {
      due_at: '2026-11-30T09:30:00Z',
      timezone: 'Asia/Kolkata',
      due_display: 'Mon, Nov 30, 2026 · 3:00 PM',
      summary: 'Pay 0.2 USDC to Bob',
      segments: [{ text: 'pay 0.2 USDC to ', pasted: false }, { text: 'Bob', pasted: true }],
      has_amount: true,
      has_recipient: true,
      counterparty: { kind: 'ADDRESS', label: OTHER, address: OTHER, pasted: true },
    });
    expect(updated?.status).toBe('PENDING');
    expect(updated?.triggered_request_id).toBeNull();
    expect(updated?.summary).toBe('Pay 0.2 USDC to Bob');
    expect(updated?.timezone).toBe('Asia/Kolkata');
    expect(updated?.counterparty).toEqual({ kind: 'ADDRESS', label: OTHER, address: OTHER, pasted: true });

    v.reminders.dismiss(created.reminder_id);
    expect(v.reminders.update(created.reminder_id, {
      due_at: '2026-12-01T00:00:00Z',
      timezone: 'UTC',
      due_display: 'Tue, Dec 1, 2026 · 00:00 AM',
      summary: 'Pay Alice',
      segments: [{ text: 'pay to Alice', pasted: false }],
      has_amount: false,
      has_recipient: true,
    })).toBeNull();
  });
});
