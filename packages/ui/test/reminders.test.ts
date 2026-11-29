import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog, Vault } from '@acl/orchestrator';
import { shouldContinueClarification } from '../src/clarification.ts';
import {
  analyzeReminderSegments,
  contactWarningFor,
  mergeReminderPayReply,
  reminderRoutes,
  replaySegmentsForExecution,
  resolveExplicitDateTime,
} from '../src/reminders.ts';

const KEY = 'ef'.repeat(32);
const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
// Anvil's public test mnemonic: real BIP-39 phrase that guards nothing, used to verify secret blocking.
const SEED = 'test test test test test test test test test test test junk';

const dirs: string[] = [];
const vaults: Vault[] = [];
afterEach(() => {
  for (const v of vaults.splice(0)) v.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(now: () => Date) {
  const dir = mkdtempSync(join(tmpdir(), 'rem-ui-'));
  dirs.push(dir);
  const v = new Vault({ path: join(dir, 'vault.db'), keyHex: KEY, now });
  vaults.push(v);
  return v;
}

describe('ui reminder routes & helpers', () => {
  const TZ = 'Asia/Kolkata';
  // 2026-11-28 21:30:27 IST == 2026-11-28T16:00:27.000Z
  const NOW = new Date('2026-11-28T16:00:27.000Z');

  it('resolves explicit UI schedules: date-only uses 00:00 AM, time-only rolls past time to tomorrow', () => {
    const dateOnly = resolveExplicitDateTime({ date: '2026-12-05', timezone: TZ, now: NOW });
    expect(dateOnly.ok).toBe(true);
    if (dateOnly.ok) expect(dateOnly.due_at).toBe('2026-12-04T18:30:00.000Z');

    const dateAndTime = resolveExplicitDateTime({ date: '2026-12-05', time: '14:15', timezone: TZ, now: NOW });
    expect(dateAndTime.ok).toBe(true);
    if (dateAndTime.ok) expect(dateAndTime.due_at).toBe('2026-12-05T08:45:00.000Z');

    const laterToday = resolveExplicitDateTime({ time: '22:15', timezone: TZ, now: NOW });
    expect(laterToday.ok).toBe(true);
    if (laterToday.ok) expect(laterToday.due_at).toBe('2026-11-28T16:45:00.000Z');

    const nextDay = resolveExplicitDateTime({ time: '09:00', timezone: TZ, now: NOW });
    expect(nextDay.ok).toBe(true);
    if (nextDay.ok) expect(nextDay.due_at).toBe('2026-11-29T03:30:00.000Z');
  });

  it('blocks secrets on /api/reminders/create and handles CRUD + pay transitions safely', async () => {
    let clock = new Date('2026-11-28T16:00:27.000Z');
    const vault = setup(() => clock);
    const paidCalls: string[] = [];
    const docs = new Set(['doc-valid']);

    const route = reminderRoutes({
      store: () => vault.reminders,
      chainId: 11155111,
      account: () => ME,
      addressBook: () => [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }],
      knownAddresses: () => [ME],
      hasDocument: (id) => docs.has(id),
      now: () => clock,
      onPay: (r) => {
        paidCalls.push(r.reminder_id);
        vault.reminders.markTriggered(r.reminder_id, 'req-123');
        return { status: 200, body: { request_id: 'req-123', reminder_id: r.reminder_id } };
      },
    });

    // Rejects secret phrases before saving
    const secretAttempt = await route('/api/reminders/create', JSON.stringify({
      note: SEED,
      date: '2026-12-01',
      timezone: TZ,
    }));
    expect(secretAttempt?.status).toBe(400);
    expect((secretAttempt?.body as { error: string }).error).toBe('blocked_secret');
    expect(vault.reminders.list(11155111, ME)).toHaveLength(0);

    // Creates partial reminder without amount ("pay to Alice tomorrow")
    const created = await route('/api/reminders/create', JSON.stringify({
      recipient: 'Alice',
      date: '2026-11-29',
      timezone: TZ,
    }));
    expect(created?.status).toBe(200);
    const createdItem = (created?.body as { reminder: { reminder_id: string; has_amount: boolean; has_recipient: boolean; is_due: boolean } }).reminder;
    expect(createdItem.has_amount).toBe(false);
    expect(createdItem.has_recipient).toBe(true);
    expect(createdItem.is_due).toBe(false);

    // Move clock to 2026-11-29 00:05 IST -> reminder becomes due
    clock = new Date('2026-11-28T18:35:00.000Z');
    const dueList = await route('/api/reminders/list', '{}');
    expect((dueList?.body as { due_count: number }).due_count).toBe(1);

    // Snooze 60 minutes -> no longer due right now
    const snoozed = await route('/api/reminders/snooze', JSON.stringify({ reminder_id: createdItem.reminder_id, minutes: 60 }));
    expect(snoozed?.status).toBe(200);
    expect((snoozed?.body as { due_count: number }).due_count).toBe(0);

    // Advance clock 65 minutes -> due again, pay triggers callback
    clock = new Date(clock.getTime() + 65 * 60_000);
    const payRes = await route('/api/reminders/pay', JSON.stringify({ reminder_id: createdItem.reminder_id }));
    expect(payRes?.status).toBe(200);
    expect(paidCalls).toEqual([createdItem.reminder_id]);

    // Missing attached doc blocks replay cleanly with 404
    const withDoc = await route('/api/reminders/create', JSON.stringify({
      recipient: 'Alice',
      date: '2026-12-10',
      documents: ['00000000-0000-4000-8000-000000000001'],
    }));
    expect(withDoc?.status).toBe(404);
  });

  it('merges amount answers into incomplete reminders while preserving pasted provenance', () => {
    const draft = analyzeReminderSegments(
      [{ text: 'pay to ', pasted: false }, { text: BOB, pasted: true }],
      { addressBook: [], knownAddresses: [ME], documentIds: [] },
    );
    expect(draft.has_recipient).toBe(true);
    expect(draft.has_amount).toBe(false);
    expect(draft.pasted_recipient).toBe(true);

    const merged = mergeReminderPayReply(
      {
        reminder_id: 'r1',
        summary: draft.summary,
        due_display: 'Sun, Nov 29, 2026 · 00:00 AM',
        missing_amount: true,
        missing_recipient: false,
        segments: draft.segments,
        documents: [],
        counterparty: draft.counterparty,
        contact_warning: null,
        question: 'How much?',
      },
      [{ text: '0.05 ETH', pasted: false }],
      { addressBook: [], knownAddresses: [ME], stubMode: true },
    );
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.segments).toEqual([
        { text: 'send 0.05 ETH to ', pasted: false },
        { text: BOB, pasted: true },
      ]);
    }

    // Fallback both stubMode=false and missing amount with named contact "Alice"
    const aliceAsk = analyzeReminderSegments(
      [{ text: 'pay to Alice', pasted: false }],
      { addressBook: [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }], knownAddresses: [ME], documentIds: [] },
    );
    expect(aliceAsk.has_recipient).toBe(true);
    expect(aliceAsk.has_amount).toBe(false);
    const aliceMerged = mergeReminderPayReply(
      {
        reminder_id: 'r2',
        summary: aliceAsk.summary,
        due_display: 'Sun, Nov 29, 2026 · 00:00 AM',
        missing_amount: true,
        missing_recipient: false,
        segments: aliceAsk.segments,
        documents: [],
        counterparty: aliceAsk.counterparty,
        contact_warning: null,
        question: 'How much?',
      },
      [{ text: '0.25 ETH', pasted: false }],
      { addressBook: [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }], knownAddresses: [ME], stubMode: false },
    );
    expect(aliceMerged.ok).toBe(true);
    if (aliceMerged.ok) {
      expect(aliceMerged.segments).toEqual([{ text: 'send 0.25 ETH to Alice', pasted: false }]);
    }

    const completeReplay = replaySegmentsForExecution([{ text: 'pay Alice 0.05 ETH', pasted: false }], { stubMode: true });
    expect(completeReplay).toEqual([{ text: 'send 0.05 ETH to Alice', pasted: false }]);

    // Clean single-line pasted reminder ("remind me tomorrow to pay Alice 0.0001 ETH") preserves pasted provenance across analysis & stub replay
    const pastedAnalysis = analyzeReminderSegments(
      [{ text: 'pay Alice 0.0001 ETH', pasted: true }],
      { addressBook: [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }], knownAddresses: [ME], documentIds: [] },
    );
    expect(pastedAnalysis.summary).toBe('Pay 0.0001 ETH to Alice');
    expect(pastedAnalysis.pasted_recipient).toBe(true);
    expect(replaySegmentsForExecution(pastedAnalysis.segments, { stubMode: true })).toEqual([
      { text: 'send 0.0001 ETH to Alice', pasted: true },
    ]);

    // Merging missing amount into a pasted partial reminder keeps recipient pasted and strips leading verb
    const pastedPartialMerged = mergeReminderPayReply(
      {
        reminder_id: 'r3',
        summary: 'Pay Alice',
        due_display: 'Sun, Nov 29, 2026 · 00:00 AM',
        missing_amount: true,
        missing_recipient: false,
        segments: [{ text: 'pay Alice', pasted: true }],
        documents: [],
        counterparty: { kind: 'CONTACT', contact_id: 'c1', label: 'Alice', address: ALICE, pasted: true },
        contact_warning: null,
        question: 'How much?',
      },
      [{ text: '0.0001 ETH', pasted: false }],
      { addressBook: [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }], knownAddresses: [ME], stubMode: true },
    );
    expect(pastedPartialMerged.ok).toBe(true);
    if (pastedPartialMerged.ok) {
      expect(pastedPartialMerged.segments).toEqual([
        { text: 'send 0.0001 ETH to ', pasted: false },
        { text: 'Alice', pasted: true },
      ]);
    }
  });

  it('detects contact changes since reminder creation', () => {
    const vault = setup(() => NOW);
    const saved = vault.reminders.create({
      chain_id: 11155111,
      account: ME,
      due_at: '2026-11-29T00:00:00Z',
      timezone: TZ,
      due_display: 'Sun, Nov 29, 2026 · 00:00 AM',
      summary: 'Pay Alice',
      segments: [{ text: 'pay to Alice', pasted: false }],
      has_amount: false,
      has_recipient: true,
      counterparty: { kind: 'CONTACT', contact_id: 'c1', label: 'Alice', address: ALICE },
    });

    expect(contactWarningFor(saved, [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }])).toBeNull();
    expect(contactWarningFor({ ...saved, counterparty: { kind: 'CONTACT', contact_id: 'c1', label: 'Alice', address: ALICE, pasted: true } }, [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }])).toBeNull();
    expect(contactWarningFor(saved, [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' }])).toContain('saved from pasted text');
    expect(contactWarningFor(saved, [{ contact_id: 'c1', label: 'Alice', address: BOB, provenance: 'ADDRESS_BOOK' }])).toContain('changed');
    expect(contactWarningFor(saved, [])).toContain('no longer in your Contacts');
  });

  it('updates reminder details and schedule via /api/reminders/update safely', async () => {
    let clock = new Date('2026-11-28T16:00:27.000Z');
    const vault = setup(() => clock);
    const route = reminderRoutes({
      store: () => vault.reminders,
      chainId: 11155111,
      account: () => ME,
      addressBook: () => [
        { contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' },
        { contact_id: 'c2', label: 'Bob', address: BOB, provenance: 'ADDRESS_BOOK' },
      ],
      knownAddresses: () => [ME],
      hasDocument: () => false,
      now: () => clock,
      onPay: () => ({ status: 200, body: { request_id: 'req-pay' } }),
    });

    const created = await route('/api/reminders/create', JSON.stringify({
      recipient: 'Alice',
      recipient_pasted: true,
      amount: '0.01',
      token: 'ETH',
      date: '2026-11-28',
      time: '22:00',
      timezone: TZ,
    }));
    expect(created?.status).toBe(200);
    const item = (created?.body as { reminder: { reminder_id: string; due_at: string; contact_warning: string | null } }).reminder;
    expect(item.contact_warning).toContain('saved from pasted text');

    // Advance clock past due_at; updating only amount preserves due_at and recipient pasted provenance.
    clock = new Date('2026-11-28T17:00:00.000Z');
    const editedAmount = await route('/api/reminders/update', JSON.stringify({
      reminder_id: item.reminder_id,
      recipient: 'Alice',
      amount: '0.25',
      token: 'USDC',
      timezone: TZ,
    }));
    expect(editedAmount?.status).toBe(200);
    const afterAmt = (editedAmount?.body as { reminder: { due_at: string; summary: string; is_due: boolean; counterparty?: { pasted?: boolean } } }).reminder;
    expect(afterAmt.due_at).toBe(item.due_at);
    expect(afterAmt.is_due).toBe(true);
    expect(afterAmt.summary).toContain('0.25 USDC');
    expect(afterAmt.counterparty?.pasted).toBe(true);

    // Rejects secret material before touching existing reminder
    const secretEdit = await route('/api/reminders/update', JSON.stringify({
      reminder_id: item.reminder_id,
      note: SEED,
    }));
    expect(secretEdit?.status).toBe(400);
    expect((secretEdit?.body as { error: string }).error).toBe('blocked_secret');

    // Editing recipient + schedule moves reminder back to upcoming PENDING
    const editedFull = await route('/api/reminders/update', JSON.stringify({
      reminder_id: item.reminder_id,
      recipient: 'Bob',
      recipient_pasted: false,
      amount: '0.5',
      token: 'ETH',
      date: '2026-11-30',
      time: '09:30',
      timezone: TZ,
    }));
    expect(editedFull?.status).toBe(200);
    const afterFull = (editedFull?.body as { reminder: { is_due: boolean; status: string; summary: string; counterparty?: { label: string; pasted?: boolean } } }).reminder;
    expect(afterFull.status).toBe('PENDING');
    expect(afterFull.is_due).toBe(false);
    expect(afterFull.summary).toContain('Bob');
    expect(afterFull.counterparty?.label).toBe('Bob');
    expect(afterFull.counterparty?.pasted).toBeFalsy();

    // Closed reminders cannot be edited
    await route('/api/reminders/dismiss', JSON.stringify({ reminder_id: item.reminder_id }));
    const closedEdit = await route('/api/reminders/update', JSON.stringify({
      reminder_id: item.reminder_id,
      recipient: 'Bob',
      amount: '1',
      token: 'ETH',
    }));
    expect(closedEdit?.status).toBe(409);
  });

  it('treats brand-new commands including "remind me..." as new requests rather than clarification replies', () => {
    expect(shouldContinueClarification('0.05 ETH')).toBe(true);
    expect(shouldContinueClarification('remind me to pay Bob tomorrow')).toBe(false);
    expect(shouldContinueClarification('send 0.05 ETH to Bob')).toBe(false);
  });

  it('writes reminder lifecycle events to a real AuditLog without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rem-audit-'));
    dirs.push(dir);
    const vault = setup(() => NOW);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY, now: () => NOW });
    try {
      const route = reminderRoutes({
        store: () => vault.reminders,
        chainId: 11155111,
        account: () => ME,
        addressBook: () => [{ contact_id: 'c1', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }],
        knownAddresses: () => [ME],
        hasDocument: () => false,
        now: () => NOW,
        onAudit: (event, data) => {
          log.append({ request_id: `reminder:${String(data.reminder_id ?? 'none')}`, event, data });
        },
        onPay: () => ({ status: 200, body: { request_id: 'req-pay' } }),
      });

      log.append({ request_id: 'req-prop', event: 'reminder.proposed', data: { due_at: '2026-11-29T00:00:00Z', has_amount: true, has_recipient: true, doc_count: 0 } });
      const created = await route('/api/reminders/create', JSON.stringify({ recipient: 'Alice', amount: '0.0001 ETH', date: '2026-11-29', timezone: TZ }));
      expect(created?.status).toBe(200);
      const id = (created?.body as { reminder: { reminder_id: string } }).reminder.reminder_id;
      log.append({ request_id: 'req-prop', event: 'reminder.saved', data: { reminder_id: id, due_at: '2026-11-29T00:00:00Z', has_amount: true, has_recipient: true } });
      expect((await route('/api/reminders/update', JSON.stringify({ reminder_id: id, recipient: 'Alice', amount: '0.0002', token: 'ETH', date: '2026-11-30', timezone: TZ })))?.status).toBe(200);
      expect((await route('/api/reminders/snooze', JSON.stringify({ reminder_id: id, minutes: 30 })))?.status).toBe(200);
      log.append({ request_id: 'req-pay', event: 'reminder.pay_started', data: { reminder_id: id, missing_amount: false, missing_recipient: false } });
      expect((await route('/api/reminders/dismiss', JSON.stringify({ reminder_id: id })))?.status).toBe(200);

      expect(log.verify()).toMatchObject({ ok: true, rows: 7 });
    } finally {
      log.close();
    }
  });
});
